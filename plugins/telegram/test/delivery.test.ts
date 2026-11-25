/**
 * DEMO-598 delivery layer, live path: what one tool call sends when Telegram
 * fails in different ways. Restart resend lives in ledger.test.ts.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { configureDelivery } from '../src/delivery.ts'
import { createHarness, ALICE, type Harness } from './harness.ts'

let h: Harness
afterEach(async () => { await h?.close() })

const CHAT = String(ALICE.id)

type Entry = { state: string; attempts: number; reason?: string; text: string; message_id?: number; options: Record<string, any> }
function ledger(h: Harness): Entry[] {
  const file = JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'delivery-ledger.json'), 'utf8'))
  return Object.values(file.entries) as Entry[]
}

async function setup(access: Record<string, unknown> = {}) {
  h = await createHarness({ access: { allowFrom: [CHAT], ...access } })
}

describe('delivery: network errors', () => {
  test('network error is retried and the message is delivered', async () => {
    await setup()
    h.fake.failNext('sendMessage', 'network', 2)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi' })

    expect(res).toEqual({ text: 'sent (id: 5000)', isError: false })
    expect(h.fake.calls.map(c => c.outcome)).toEqual(['network', 'network', 'ok'])
    expect(ledger(h)).toMatchObject([{ state: 'delivered', attempts: 3, message_id: 5000, text: 'hi' }])
  })

  test('backoff doubles: base, 2·base, 4·base', async () => {
    await setup()
    const delays: number[] = []
    configureDelivery(h.pc, { baseDelayMs: 100, sleep: async ms => { delays.push(ms) } })
    h.fake.failNext('sendMessage', 'network', 3)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi' })

    expect(res.isError).toBe(false)
    expect(delays).toEqual([100, 200, 400])
  })

  test('network still down after 3 retries → queued: reply reports it as not an error', async () => {
    await setup()
    h.fake.failNext('sendMessage', 'network', 5)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi' })

    expect(res).toEqual({ text: 'queued (network error, will retry): 1 part(s)', isError: false })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(4) // 1 try + 3 retries
    expect(ledger(h)).toMatchObject([{ state: 'pending', reason: 'network', attempts: 4 }])
  })

  test('queued reply with files: files are skipped and reported', async () => {
    await setup()
    mkdirSync(h.paths.INBOX_DIR, { recursive: true })
    const inbox = join(h.paths.INBOX_DIR, 'a.txt')
    writeFileSync(inbox, 'x')
    h.fake.failNext('sendMessage', 'network', 4)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi', files: [inbox] })

    expect(res.isError).toBe(false)
    expect(res.text).toBe('queued (network error, will retry): 1 part(s); 1 attachment(s) NOT sent (attachments are not queued — send only the files again later)')
    expect(h.fake.callsOf('sendDocument')).toHaveLength(0)
  })

  test('queued ask returns its id and a queued note; queued status returns "queued"', async () => {
    await setup()
    h.fake.failNext('sendMessage', 'network', 4)
    const ask = await h.callTool('ask', { chat_id: CHAT, question: 'Q', choices: ['a', 'b'] })
    expect(ask.isError).toBe(false)
    expect(ask.text).toMatch(/^asked \(ask_id: [a-z0-9]{8}, queued \(network error, will retry\)/)

    h.fake.failNext('sendMessage', 'network', 4)
    const st = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p' })
    expect(st).toEqual({ text: 'queued (network error, will retry)', isError: false })

    h.fake.failNext('sendMessage', 'network', 4)
    const fin = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })
    expect(fin).toEqual({ text: 'queued (network error, will retry)', isError: false })
  })
})

describe('delivery: no retry', () => {
  test('timeout is not retried (it may have arrived) and is not left for resend', async () => {
    await setup()
    h.fake.failNext('sendMessage', 'timeout')
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi' })

    expect(res.isError).toBe(true)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    expect(ledger(h)).toMatchObject([{ state: 'failed', reason: 'timeout', attempts: 1 }])
  })

  test('Telegram API errors (chat not found, bot blocked) are not retried', async () => {
    await setup()
    h.fake.failNext('sendMessage', { error_code: 400, description: 'Bad Request: chat not found' })
    const r1 = await h.callTool('reply', { chat_id: CHAT, text: 'a' })
    h.fake.failNext('sendMessage', { error_code: 403, description: 'Forbidden: bot was blocked by the user' })
    const r2 = await h.callTool('reply', { chat_id: CHAT, text: 'b' })

    expect(r1.text).toContain('chat not found')
    expect(r2.text).toContain('bot was blocked')
    expect(h.fake.callsOf('sendMessage')).toHaveLength(2)
    expect(ledger(h).map(e => [e.state, e.reason])).toEqual([['failed', 'api_error'], ['failed', 'api_error']])
  })
})

describe('delivery: multi-chunk reply', () => {
  // Chunk 1 goes through; its handler queues `failure` for the calls after it.
  function failAfterFirst(failure: 'network' | 'timeout', times: number) {
    let queued = false
    h.fake.respond('sendMessage', p => {
      if (!queued) { queued = true; h.fake.failNext('sendMessage', failure, times) }
      return { message_id: 6000, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
    })
  }

  test('chunk 2 times out → "after 1 of 3", chunk 3 never sent and marked aborted', async () => {
    await setup({ textChunkLimit: 2 })
    failAfterFirst('timeout', 1)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'xxyyzz' })

    expect(res.text).toBe("reply failed: reply failed after 1 of 3 chunk(s) sent: Network request for 'sendMessage' failed!")
    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['xx', 'yy'])
    expect(ledger(h).map(e => [e.text, e.state, e.reason ?? null])).toEqual([
      ['xx', 'delivered', null],
      ['yy', 'failed', 'timeout'],
      ['zz', 'failed', 'aborted'],
    ])
  })

  test('chunk 2 network down → chunk 2 and 3 queued (pending), reply reports what got out', async () => {
    await setup({ textChunkLimit: 2 })
    failAfterFirst('network', 4)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'xxyyzz' })

    expect(res).toEqual({ text: 'sent 1 part(s) (ids: 6000); queued (network error, will retry): 2 part(s)', isError: false })
    expect(ledger(h).map(e => [e.text, e.state])).toEqual([['xx', 'delivered'], ['yy', 'pending'], ['zz', 'pending']])
  })

  test('chunk 2 recovers after network retries; all chunks delivered in order', async () => {
    await setup({ textChunkLimit: 2 })
    failAfterFirst('network', 2)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'xxyyzz' })

    expect(res.isError).toBe(false)
    expect(h.fake.calls.map(c => `${c.payload.text}:${c.outcome}`)).toEqual(['xx:ok', 'yy:network', 'yy:network', 'yy:ok', 'zz:ok'])
    expect(ledger(h).map(e => e.state)).toEqual(['delivered', 'delivered', 'delivered'])
  })
})

describe('delivery: what the ledger stores', () => {
  test('every reply chunk, ask and status send is ledgered with its options', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'r', format: 'markdownv2' })
    await h.callTool('ask', { chat_id: CHAT, question: 'Q', choices: ['a', 'b'] })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 's' })

    const entries = ledger(h)
    expect(entries.map(e => e.state)).toEqual(['delivered', 'delivered', 'delivered'])
    expect(entries[0]!.options).toEqual({ parse_mode: 'MarkdownV2', disable_notification: false })
    expect(entries[1]!.options.reply_markup.inline_keyboard[0][0].text).toBe('1')
    expect(entries[2]!.options).toEqual({ disable_notification: false })
  })

  test('attachments and edits are not ledgered', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'a' })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b' }) // edit
    expect(h.fake.callsOf('editMessageText')).toHaveLength(1)
    expect(ledger(h)).toHaveLength(1)
  })
})
