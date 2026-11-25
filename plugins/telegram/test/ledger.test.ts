/**
 * DEMO-598 restart resend: a plugin instance dies with messages undelivered;
 * the next instance (same state dir) resends them via redeliverPending().
 *
 * "Crash mid-send" = make the first harness's sendMessage hang forever, then
 * abandon it. Its ledger entry is left in `attempting`, exactly as a killed
 * process would leave it.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { configureDelivery, redeliverPending, startRedeliveryLoop } from '../src/delivery.ts'
import { createHarness, ALICE, type Harness } from './harness.ts'
import { callbackQuery } from './updates.ts'

let h: Harness
let h2: Harness | undefined
afterEach(async () => { await h?.close(); await h2?.close(); h2 = undefined })

const CHAT = String(ALICE.id)
const HOUR = 60 * 60 * 1000

type Entry = Record<string, any>
const ledgerPath = (h: Harness) => join(h.paths.STATE_DIR, 'delivery-ledger.json')
function ledger(h: Harness): Entry[] {
  return Object.values(JSON.parse(readFileSync(ledgerPath(h), 'utf8')).entries) as Entry[]
}
function writeLedger(h: Harness, entries: Entry[]) {
  writeFileSync(ledgerPath(h), JSON.stringify({ entries: Object.fromEntries(entries.map(e => [e.id, e])) }))
}
function entry(id: string, over: Entry = {}): Entry {
  const at = new Date().toISOString()
  return { id, chat_id: CHAT, text: `msg ${id}`, options: {}, state: 'pending', attempts: 0, created_at: at, updated_at: at, owner: 'dead-instance', ...over }
}

/** Start a tool call whose sendMessage never returns, then "crash" (abandon) the plugin. */
async function crashMidSend(name: string, args: Record<string, unknown>) {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  h.fake.respond('sendMessage', () => new Promise(() => {}))
  void h.callTool(name, args).catch(() => {})
  await h.settle()
}

async function restart() {
  h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
  return h2
}

describe('ledger: restart resend', () => {
  test('crash mid-send → restart resends it with "♻️ 可能重複"', async () => {
    await crashMidSend('reply', { chat_id: CHAT, text: '完工了' })
    expect(ledger(h)).toMatchObject([{ state: 'attempting', text: '完工了' }])

    const r = await restart()
    expect(r.fake.calls).toHaveLength(0) // building the plugin sends nothing
    const result = await redeliverPending(r.pc)

    expect(result).toEqual({ resent: 1, failed: 0, expired: 0, queued: 0 })
    expect(r.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['♻️ 可能重複\n完工了'])
    expect(ledger(r)).toMatchObject([{ state: 'delivered', recovered: true, message_id: 5000 }])
  })

  test('pending (never attempted) is resent without the marker, keeping its options', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    writeLedger(h, [entry('p1', { text: '進度', options: { disable_notification: true, parse_mode: 'MarkdownV2' } })])

    const r = await restart()
    await redeliverPending(r.pc)

    expect(r.fake.callsOf('sendMessage')).toEqual([
      { chat_id: CHAT, text: '進度', disable_notification: true, parse_mode: 'MarkdownV2' },
    ])
  })

  test('older than 24 hours → marked failed, not resent', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const old = new Date(Date.now() - 25 * HOUR).toISOString()
    writeLedger(h, [
      entry('old', { created_at: old, updated_at: old }),
      entry('old2', { state: 'attempting', created_at: old, updated_at: old }),
      entry('fresh', { created_at: new Date(Date.now() - 23 * HOUR).toISOString() }),
    ])

    const r = await restart()
    const result = await redeliverPending(r.pc)

    expect(result).toEqual({ resent: 1, failed: 0, expired: 2, queued: 0 })
    expect(r.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['msg fresh'])
    const byId = Object.fromEntries(ledger(r).map(e => [e.id, e]))
    expect(byId.old).toMatchObject({ state: 'failed', reason: 'expired' })
    expect(byId.old2).toMatchObject({ state: 'failed', reason: 'expired' })
  })

  test('delivered and failed entries are never resent; a second sweep sends nothing', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.callTool('reply', { chat_id: CHAT, text: 'ok' })
    h.fake.failNext('sendMessage', 'timeout')
    await h.callTool('reply', { chat_id: CHAT, text: 'maybe' })
    writeLedger(h, [...ledger(h), entry('p1')])

    const r = await restart()
    await redeliverPending(r.pc)
    await redeliverPending(r.pc)

    expect(r.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['msg p1'])
  })

  test('a send in flight in the new instance is not swept', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.respond('sendMessage', () => new Promise(() => {}))
    void h.callTool('reply', { chat_id: CHAT, text: 'live' }).catch(() => {})
    await h.settle()

    const result = await redeliverPending(h.pc)
    expect(result).toEqual({ resent: 0, failed: 0, expired: 0, queued: 0 })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
  })

  test('resend still follows the retry rules (network retried, timeout → failed)', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const t0 = Date.now() - HOUR
    writeLedger(h, [
      entry('a', { created_at: new Date(t0).toISOString() }),
      entry('b', { created_at: new Date(t0 + 1000).toISOString() }),
    ])
    const r = await restart()
    r.fake.failNext('sendMessage', 'network')
    r.fake.respond('sendMessage', p => {
      if (p.text === 'msg a') r.fake.failNext('sendMessage', 'timeout') // b times out
      return { message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
    })
    const result = await redeliverPending(r.pc)

    expect(result).toEqual({ resent: 1, failed: 1, expired: 0, queued: 0 })
    expect(r.fake.calls.map(c => `${c.payload.text}:${c.outcome}`)).toEqual(['msg a:network', 'msg a:ok', 'msg b:timeout'])
    expect(ledger(r).find(e => e.id === 'b')).toMatchObject({ state: 'failed', reason: 'timeout' })
  })

  test('only undelivered chunks of a long reply are resent', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT], textChunkLimit: 2 } })
    let n = 0
    h.fake.respond('sendMessage', p => {
      if (n++ === 0) return { message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
      return new Promise(() => {}) // crash while sending chunk 2
    })
    void h.callTool('reply', { chat_id: CHAT, text: 'aabbcc' }).catch(() => {})
    await h.settle()

    const r = await restart()
    await redeliverPending(r.pc)

    expect(r.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['♻️ 可能重複\nbb', 'cc'])
  })
})

describe('ledger: resent ask and status', () => {
  test('a resent ask keeps its buttons, and pressing one answers the question', async () => {
    await crashMidSend('ask', { chat_id: CHAT, question: '要部署嗎？', choices: ['要', '不要'], recommended: 1 })
    expect(existsSync(join(h.paths.STATE_DIR, 'asks.json'))).toBe(false)

    const r = await restart()
    await redeliverPending(r.pc)

    const sent = r.fake.lastCall('sendMessage')!
    expect(sent.text).toBe('♻️ 可能重複\n❓ 要部署嗎？\n\n1. 要（推薦）\n2. 不要')
    const keyboard = sent.reply_markup.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>
    expect(keyboard.flat().map(b => b.text)).toEqual(['1', '2', '✏️ 其他', '💬 聊聊這題', '❌ 取消'])
    const data = keyboard[0]![1]!.callback_data

    await r.receive(callbackQuery(ALICE, data, { message_id: 5000, chat_id: ALICE.id }))

    expect(r.channel()).toHaveLength(1)
    expect(r.channel()[0]!.meta).toMatchObject({ kind: 'ask_answer', choice: '2', message_id: '5000' })
    expect(r.fake.lastCall('editMessageText')).toMatchObject({ chat_id: CHAT, message_id: 5000 })
  })

  test('a resent status message becomes the one later calls edit', async () => {
    await crashMidSend('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 1/3' })

    const r = await restart()
    await redeliverPending(r.pc)
    await r.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 2/3' })

    expect(r.fake.callsOf('sendMessage')).toHaveLength(1)
    expect(r.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: '進度 2/3' })
  })

  test('a resent status final deletes the progress message it replaces', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' }) // message 5000
    h.fake.respond('sendMessage', () => new Promise(() => {}))
    void h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true }).catch(() => {})
    await h.settle()

    const r = await restart()
    await redeliverPending(r.pc)

    expect(r.fake.lastCall('sendMessage')).toMatchObject({ text: '♻️ 可能重複\ndone', disable_notification: false })
    expect(r.fake.callsOf('deleteMessage')).toEqual([{ chat_id: CHAT, message_id: 5000 }])
    await r.callTool('status', { chat_id: CHAT, key: 'k', text: 'again' })
    expect(r.fake.callsOf('editMessageText')).toHaveLength(0) // mapping cleared → new message
  })
})

describe('ledger: housekeeping', () => {
  test('finished entries older than 24 hours are pruned on the next write', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const old = new Date(Date.now() - 25 * HOUR).toISOString()
    writeLedger(h, [
      entry('d-old', { state: 'delivered', updated_at: old }),
      entry('f-old', { state: 'failed', updated_at: old }),
      entry('d-new', { state: 'delivered' }),
    ])
    await h.callTool('reply', { chat_id: CHAT, text: 'x' })

    const ids = ledger(h).map(e => e.id)
    expect(ids).not.toContain('d-old')
    expect(ids).not.toContain('f-old')
    expect(ids).toContain('d-new')
    expect(ids).toHaveLength(2)
  })
})

describe('ledger: network outage, background sweep', () => {
  test('retries run out → tool says queued → sweep after recovery sends it exactly once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 4)
    const res = await h.callTool('reply', { chat_id: CHAT, text: '斷網中的訊息' })
    expect(res).toEqual({ text: 'queued (network error, will retry): 1 part(s)', isError: false })

    // Network is back.
    const r1 = await redeliverPending(h.pc)
    const r2 = await redeliverPending(h.pc)

    expect(r1).toEqual({ resent: 1, failed: 0, expired: 0, queued: 0 })
    expect(r2).toEqual({ resent: 0, failed: 0, expired: 0, queued: 0 })
    const ok = h.fake.calls.filter(c => c.outcome === 'ok').map(c => c.payload.text)
    expect(ok).toEqual(['斷網中的訊息']) // no "♻️ 可能重複": a network error means it never arrived
    expect(ledger(h)).toMatchObject([{ state: 'delivered' }])
  })

  test('sweep while still offline: stays pending, stops after the first entry', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 8)
    await h.callTool('reply', { chat_id: CHAT, text: 'a' })
    await h.callTool('reply', { chat_id: CHAT, text: 'b' })
    h.fake.clearCalls()
    h.fake.failNext('sendMessage', 'network', 4)

    const r = await redeliverPending(h.pc)

    expect(r).toEqual({ resent: 0, failed: 0, expired: 0, queued: 1 })
    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['a', 'a', 'a', 'a']) // b not tried
    expect(ledger(h).map(e => e.state)).toEqual(['pending', 'pending'])
  })

  test('queued pending older than 24 hours → failed, not sent', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const old = new Date(Date.now() - 25 * HOUR).toISOString()
    writeLedger(h, [entry('q', { reason: 'network', attempts: 4, created_at: old, updated_at: old, owner: 'x' })])

    const r = await redeliverPending(h.pc)

    expect(r).toEqual({ resent: 0, failed: 0, expired: 1, queued: 0 })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
    expect(ledger(h)).toMatchObject([{ state: 'failed', reason: 'expired' }])
  })

  test('reply chunk 2 hit the outage → sweep sends chunk 2 then 3, in order, once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT], textChunkLimit: 2 } })
    let first = true
    h.fake.respond('sendMessage', p => {
      if (first) { first = false; h.fake.failNext('sendMessage', 'network', 4) }
      return { message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
    })
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'aabbcc' })
    expect(res.text).toBe('sent 1 part(s) (ids: 1); queued (network error, will retry): 2 part(s)')

    await redeliverPending(h.pc)
    await redeliverPending(h.pc)

    const ok = h.fake.calls.filter(c => c.outcome === 'ok').map(c => c.payload.text)
    expect(ok).toEqual(['aa', 'bb', 'cc'])
  })

  test('chunk 2 still offline in the sweep → chunk 3 is not sent ahead of it', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT], textChunkLimit: 2 } })
    let first = true
    h.fake.respond('sendMessage', p => {
      if (first) { first = false; h.fake.failNext('sendMessage', 'network', 8) } // live 4 + sweep 4
      return { message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
    })
    await h.callTool('reply', { chat_id: CHAT, text: 'aabbcc' })
    await redeliverPending(h.pc)
    expect(h.fake.calls.filter(c => c.outcome === 'ok').map(c => c.payload.text)).toEqual(['aa'])

    await redeliverPending(h.pc)
    expect(h.fake.calls.filter(c => c.outcome === 'ok').map(c => c.payload.text)).toEqual(['aa', 'bb', 'cc'])
  })

  test('an entry in its sync retries is not sent by a concurrent sweep', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    let sweepResult: unknown
    configureDelivery(h.pc, {
      sleep: async () => {
        // Mid-backoff: the entry is pending in the ledger but still owned by the tool call.
        sweepResult = await redeliverPending(h.pc)
        await gate
      },
    })
    h.fake.failNext('sendMessage', 'network')
    const call = h.callTool('reply', { chat_id: CHAT, text: 'once' })
    await new Promise(r => setTimeout(r, 20))
    release()
    const res = await call

    expect(sweepResult).toEqual({ resent: 0, failed: 0, expired: 0, queued: 0 })
    expect(res.text).toBe('sent (id: 5000)')
    expect(h.fake.calls.map(c => c.outcome)).toEqual(['network', 'ok'])
  })

  test('queued ask: sweep sends it with buttons and pressing one answers it', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 4)
    const res = await h.callTool('ask', { chat_id: CHAT, question: '要部署嗎？', choices: ['要', '不要'] })
    const id = /ask_id: ([a-z0-9]{8})/.exec(res.text)![1]
    expect(existsSync(join(h.paths.STATE_DIR, 'asks.json'))).toBe(false)

    await redeliverPending(h.pc)
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.text).toBe('❓ 要部署嗎？\n\n1. 要\n2. 不要')
    const mid = 5000 // failed calls don't use up message ids
    await h.receive(callbackQuery(ALICE, `ask:${id}:1`, { message_id: mid, chat_id: ALICE.id }))

    expect(h.channel()).toHaveLength(1)
    expect(h.channel()[0]!.meta).toMatchObject({ kind: 'ask_answer', ask_id: id, choice: '1', message_id: String(mid) })
  })

  test('queued status: sweep maps the key to it, so the next call edits it', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 4)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' })
    await redeliverPending(h.pc)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p2' })

    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: 'p2' })
  })

  test('queued status superseded by a later call for the same key is not sent', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 4)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'old' })
    await new Promise(r => setTimeout(r, 2)) // distinct created_at
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'new' }) // network back: sent, key → 5000
    await redeliverPending(h.pc)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'newer' })

    const ok = h.fake.calls.filter(c => c.outcome === 'ok' && c.method === 'sendMessage').map(c => c.payload.text)
    expect(ok).toEqual(['new'])
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: 'newer' })
  })

  test('queued status final: sweep sends it and deletes the progress message', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' }) // 5000
    h.fake.failNext('sendMessage', 'network', 4)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })
    expect(h.fake.callsOf('deleteMessage')).toHaveLength(0)

    await redeliverPending(h.pc)

    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'done', disable_notification: false })
    expect(h.fake.callsOf('deleteMessage')).toEqual([{ chat_id: CHAT, message_id: 5000 }])
  })

  test('startRedeliveryLoop sweeps on start and then on its interval', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 8) // live 4 + first sweep 4
    await h.callTool('reply', { chat_id: CHAT, text: 'later' })
    const stop = startRedeliveryLoop(h.pc, 15)
    try {
      await new Promise(r => setTimeout(r, 80))
    } finally {
      stop()
    }
    const ok = h.fake.calls.filter(c => c.outcome === 'ok').map(c => c.payload.text)
    expect(ok).toEqual(['later'])
  })
})

describe('ledger: sweep guards', () => {
  test('two overlapping sweeps send each entry once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    writeLedger(h, [entry('a'), entry('b', { created_at: new Date(Date.now() + 1).toISOString() })])
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    let first = true
    h.fake.respond('sendMessage', async p => {
      if (first) { first = false; await gate } // sweep 1 is stuck sending "a"
      return { message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
    })
    const s1 = redeliverPending(h.pc)
    await h.settle()
    const r2 = await redeliverPending(h.pc)
    release()
    const r1 = await s1

    expect(r2).toEqual({ resent: 0, failed: 0, expired: 0, queued: 0 })
    expect(r1.resent).toBe(2)
    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['msg a', 'msg b'])
  })

  test('a queued status does not take over a key now pointing at another message', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'network', 4)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'queued' })
    // Meanwhile the key got mapped elsewhere (e.g. by an entry already pruned from the ledger).
    writeFileSync(join(h.paths.STATE_DIR, 'status-messages.json'),
      JSON.stringify({ chats: { [CHAT]: { k: { message_id: 4242, updated_at: new Date().toISOString() } } } }))

    await redeliverPending(h.pc)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'next' })

    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 4242, text: 'next' })
  })
})
