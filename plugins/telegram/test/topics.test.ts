/**
 * DEMO-600 private-chat topics: one Herdr workspace = one topic.
 * Outbound routing (reply / ask / status), thread-not-found fallback,
 * createForumTopic failure, restart, queued resend, inbound meta.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { configureDelivery, redeliverPending } from '../src/delivery.ts'
import { createHarness, ALICE, type Harness } from './harness.ts'
import { callbackQuery, dmText } from './updates.ts'

let h: Harness
let h2: Harness | undefined
afterEach(async () => { await h?.close(); await h2?.close(); h2 = undefined })

const CHAT = String(ALICE.id)
const SEED = '# my-app 的訊息會出現在這裡'

async function setup() {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
}

function topics(x: Harness): Record<string, Record<string, { thread_id: number }>> {
  try {
    return JSON.parse(readFileSync(join(x.paths.STATE_DIR, 'topics.json'), 'utf8')).chats
  } catch {
    return {}
  }
}

function inTopic(thread: number) {
  return { message_thread_id: thread, is_topic_message: true }
}

describe('topic: creation and routing', () => {
  test('first send to a workspace creates the topic, seeds it, then sends into it', async () => {
    await setup()
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'my-app' })

    expect(res.isError).toBe(false)
    expect(h.fake.calls.map(c => c.method)).toEqual(['getForumTopicIconStickers', 'createForumTopic', 'sendMessage', 'sendMessage'])
    expect(h.fake.lastCall('createForumTopic')).toMatchObject({ chat_id: CHAT, name: 'my-app' })
    const [seed, msg] = h.fake.callsOf('sendMessage')
    expect(seed).toMatchObject({ text: SEED, message_thread_id: 900 })
    expect(msg).toMatchObject({ text: 'hi', message_thread_id: 900 })
    expect(topics(h)[CHAT]!['my-app']!.thread_id).toBe(900)
  })

  test('second send reuses the stored thread: no new topic, no seed', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    const before = h.fake.calls.length
    await h.callTool('reply', { chat_id: CHAT, text: 'two', topic: 'my-app' })

    const after = h.fake.calls.slice(before)
    expect(after.map(c => c.method)).toEqual(['sendMessage'])
    expect(after[0]!.payload).toMatchObject({ text: 'two', message_thread_id: 900 })
    expect(h.fake.callsOf('createForumTopic')).toHaveLength(1)
  })

  test('different workspaces get different topics; no topic → main chat untouched', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'a', topic: 'my-app' })
    await h.callTool('reply', { chat_id: CHAT, text: 'b', topic: 'demo-orders' })
    await h.callTool('reply', { chat_id: CHAT, text: 'c' })

    const byText = Object.fromEntries(h.fake.callsOf('sendMessage').map(p => [p.text, p.message_thread_id]))
    expect(byText).toMatchObject({ a: 900, b: 901 })
    expect('c' in byText && byText.c === undefined).toBe(true)
    expect(h.fake.callsOf('createForumTopic').map(p => p.name)).toEqual(['my-app', 'demo-orders'])
  })

  test('the mapping survives a restart', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'before', topic: 'my-app' })
    await h.close()

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await h2.callTool('reply', { chat_id: CHAT, text: 'after', topic: 'my-app' })
    expect(h2.fake.callsOf('createForumTopic')).toHaveLength(0)
    expect(h2.fake.callsOf('sendMessage')).toMatchObject([{ text: 'after', message_thread_id: 900 }])
  })

  test('two concurrent first sends to one workspace create only one topic', async () => {
    await setup()
    const [a, b, c] = await Promise.all([
      h.callTool('reply', { chat_id: CHAT, text: 'x', topic: 'my-app' }),
      h.callTool('reply', { chat_id: CHAT, text: 'y', topic: 'my-app' }),
      h.callTool('status', { chat_id: CHAT, key: 'k', text: 'z', topic: 'my-app' }),
    ])
    expect([a, b, c].map(r => r.isError)).toEqual([false, false, false])
    expect(h.fake.callsOf('createForumTopic')).toHaveLength(1)
    const sends = h.fake.callsOf('sendMessage')
    expect(sends.filter(p => p.text === SEED)).toHaveLength(1)
    expect(sends.map(p => p.message_thread_id)).toEqual([900, 900, 900, 900])
  })

  test('reply attachments follow the text into the topic', async () => {
    await setup()
    const dir = join(h.paths.STATE_DIR, '..', 'outbox-' + Math.random().toString(36).slice(2))
    mkdirSync(dir)
    const txt = join(dir, 'b.txt'); writeFileSync(txt, 'txt')
    await h.callTool('reply', { chat_id: CHAT, text: 'see file', files: [txt], topic: 'my-app' })
    expect(h.fake.lastCall('sendDocument')).toMatchObject({ message_thread_id: 900 })
  })

  test('an empty topic is rejected before anything is sent', async () => {
    await setup()
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'x', topic: '  ' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('topic must be a non-empty string')
    expect(h.fake.calls).toHaveLength(0)
  })

  test('reply, ask and status all advertise the optional topic parameter', async () => {
    await setup()
    const { tools } = await h.client.listTools()
    for (const name of ['reply', 'ask', 'status']) {
      const t = tools.find(t => t.name === name)!
      expect((t.inputSchema.properties as Record<string, unknown>).topic).toBeDefined()
      expect(t.inputSchema.required).not.toContain('topic')
    }
  })
})

describe('topic: failures', () => {
  test('thread not found once → retried on the same thread, mapping kept', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    h.fake.failNext('sendMessage', 'thread_not_found')
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'two', topic: 'my-app' })

    expect(res.isError).toBe(false)
    const tail = h.fake.calls.slice(-2)
    expect(tail.map(c => [c.outcome, c.payload.message_thread_id, c.payload.text]))
      .toEqual([['api_error', 900, 'two'], ['ok', 900, 'two']])
    expect(topics(h)[CHAT]!['my-app']!.thread_id).toBe(900)
  })

  test('thread not found twice → main chat with "[my-app] ", mapping cleared, next send recreates', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    h.fake.failNext('sendMessage', 'thread_not_found', 2)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'two', topic: 'my-app' })

    expect(res.isError).toBe(false)
    const tail = h.fake.callsOf('sendMessage').slice(-3)
    expect(tail.map(p => p.message_thread_id)).toEqual([900, 900, undefined])
    expect(tail[2]!.text).toBe('[my-app] two')
    expect(topics(h)[CHAT]?.['my-app']).toBeUndefined()

    await h.callTool('reply', { chat_id: CHAT, text: 'three', topic: 'my-app' })
    expect(h.fake.callsOf('createForumTopic')).toHaveLength(2)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'three', message_thread_id: 901 })
    expect(topics(h)[CHAT]!['my-app']!.thread_id).toBe(901)
  })

  test('thread not found is not a network retry: no backoff, one ledger attempt', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    const delays: number[] = []
    configureDelivery(h.pc, { baseDelayMs: 100, sleep: async ms => { delays.push(ms) } })
    h.fake.failNext('sendMessage', 'thread_not_found', 2)
    await h.callTool('reply', { chat_id: CHAT, text: 'two', topic: 'my-app' })

    expect(delays).toEqual([])
    const ledger = Object.values(JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'delivery-ledger.json'), 'utf8')).entries) as any[]
    expect(ledger.find(e => e.text === 'two')).toMatchObject({ state: 'delivered', attempts: 1, topic: 'my-app' })
  })

  test('createForumTopic fails → main chat with "[my-app] ", nothing saved, next send tries again', async () => {
    await setup()
    h.fake.failNext('createForumTopic', { error_code: 400, description: 'Bad Request: the chat is not a forum' })
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'my-app' })

    expect(res.isError).toBe(false)
    expect(h.fake.callsOf('sendMessage')).toEqual([expect.objectContaining({ text: '[my-app] hi' })])
    expect(h.fake.lastCall('sendMessage')!.message_thread_id).toBeUndefined()
    expect(topics(h)[CHAT]?.['my-app']).toBeUndefined()
    expect(h.logs.join('')).toContain('createForumTopic "my-app"')

    await h.callTool('reply', { chat_id: CHAT, text: 'again', topic: 'my-app' })
    expect(h.fake.callsOf('createForumTopic')).toHaveLength(2)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'again', message_thread_id: 900 })
  })

  test('a queued message is resent into the same topic', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    h.fake.failNext('sendMessage', 'network', 4)
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'later', topic: 'my-app' })
    expect(res.text).toBe('queued (network error, will retry): 1 part(s)')

    // The ledger keeps the workspace name, not a thread id.
    const raw = readFileSync(join(h.paths.STATE_DIR, 'delivery-ledger.json'), 'utf8')
    const entry = (Object.values(JSON.parse(raw).entries) as any[]).find(e => e.text === 'later')
    expect(entry.topic).toBe('my-app')
    expect(entry.options.message_thread_id).toBeUndefined()

    const r = await redeliverPending(h.pc)
    expect(r.resent).toBe(1)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'later', message_thread_id: 900 })
  })

  test('a queued message whose topic was deleted meanwhile lands in the recreated topic', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'one', topic: 'my-app' })
    h.fake.failNext('sendMessage', 'network', 4)
    await h.callTool('reply', { chat_id: CHAT, text: 'later', topic: 'my-app' })
    // Meanwhile another send finds the topic gone and drops the mapping.
    h.fake.failNext('sendMessage', 'thread_not_found', 2)
    await h.callTool('reply', { chat_id: CHAT, text: 'gone', topic: 'my-app' })

    await redeliverPending(h.pc)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'later', message_thread_id: 901 })
  })
})

describe('topic: inbound', () => {
  test('a message inside a workspace topic carries topic=<workspace>', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'my-app' })
    await h.receive(dmText(ALICE, '繼續', inTopic(900)))
    expect(h.channel()[0]!.meta).toMatchObject({ topic: 'my-app', chat_id: CHAT })
  })

  test('main chat and unknown threads carry no topic', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'my-app' })
    await h.receive(dmText(ALICE, 'main'))
    await h.receive(dmText(ALICE, 'unknown', inTopic(777)))
    // A plain reply carries message_thread_id too, but isn't a topic message.
    await h.receive(dmText(ALICE, 'not topic', { message_thread_id: 900 }))
    const metas = h.channel().map(n => n.meta)
    expect(metas).toHaveLength(3)
    for (const m of metas) expect(m.topic).toBeUndefined()
  })

  test('mapping survives a restart for inbound too', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'my-app' })
    await h.close()
    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await h2.receive(dmText(ALICE, '繼續', inTopic(900)))
    expect(h2.channel()[0]!.meta.topic).toBe('my-app')
  })
})

describe('topic: ask', () => {
  const choices = ['A', 'B']

  async function askInTopic() {
    const res = await h.callTool('ask', { chat_id: CHAT, question: 'Q?', choices, topic: 'my-app' })
    expect(res.isError).toBe(false)
    return /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
  }

  test('sent into the topic; "其他" then text inside the topic is the answer', async () => {
    await setup()
    const id = await askInTopic()
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.message_thread_id).toBe(900)
    const messageId = 5000 + h.fake.callsOf('sendMessage').length - 1

    await h.receive(callbackQuery(ALICE, `ask:${id}:o`, { message_id: messageId, chat_id: ALICE.id, text: 'x' }))
    // Text in the main chat is not the answer: it goes through as ordinary chat.
    await h.receive(dmText(ALICE, 'main chat text'))
    await h.receive(dmText(ALICE, '只修 iOS', inTopic(900)))

    const answers = h.channel().filter(n => n.meta.kind === 'ask_answer')
    expect(answers).toHaveLength(1)
    expect(answers[0]!.meta).toMatchObject({ ask_id: id, text: '只修 iOS' })
    expect(h.channel().filter(n => n.meta.kind !== 'ask_answer').map(n => n.content)).toEqual(['main chat text'])
  })

  test('queued ask resent into the topic: "其他" text inside the topic still answers it', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'warm up', topic: 'my-app' })
    h.fake.failNext('sendMessage', 'network', 4)
    const id = await askInTopic()
    await redeliverPending(h.pc)
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.message_thread_id).toBe(900)
    const messageId = 5000 + h.fake.calls.filter(c => c.method === 'sendMessage' && c.outcome === 'ok').length - 1

    await h.receive(callbackQuery(ALICE, `ask:${id}:o`, { message_id: messageId, chat_id: ALICE.id, text: 'x' }))
    await h.receive(dmText(ALICE, '改做 B', inTopic(900)))
    const answers = h.channel().filter(n => n.meta.kind === 'ask_answer')
    expect(answers.map(a => a.meta)).toMatchObject([{ ask_id: id, text: '改做 B' }])
  })

  test('ask that fell back to the main chat takes its "其他" text from the main chat', async () => {
    await setup()
    h.fake.failNext('createForumTopic', { error_code: 400, description: 'Bad Request: the chat is not a forum' })
    const id = await askInTopic()
    expect(h.fake.lastCall('sendMessage')!.text.startsWith('[my-app] ')).toBe(true)
    await h.receive(callbackQuery(ALICE, `ask:${id}:o`, { message_id: 5000, chat_id: ALICE.id, text: 'x' }))
    await h.receive(dmText(ALICE, '主聊天回答'))
    expect(h.channel().filter(n => n.meta.kind === 'ask_answer').map(a => a.meta.text)).toEqual(['主聊天回答'])
  })
})

describe('topic: status', () => {
  test('same key in the same topic edits; same key in another topic or no topic is a separate message', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'jp 1', topic: 'my-app' })
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'ro 1', topic: 'demo-orders' })
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'main 1' })
    const sendsBefore = h.fake.callsOf('sendMessage').filter(p => !p.text.startsWith('# '))
    expect(sendsBefore.map(p => [p.text, p.message_thread_id])).toEqual([['jp 1', 900], ['ro 1', 901], ['main 1', undefined]])

    const jpId = h.fake.calls.find(c => c.method === 'sendMessage' && c.payload.text === 'jp 1')!
    const jpMessageId = 5000 + h.fake.callsOf('sendMessage').indexOf(jpId.payload)
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'jp 2', topic: 'my-app' })
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: jpMessageId, text: 'jp 2' })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(5) // 2 seeds + 3 progress, no new send
  })

  test('final in a topic goes into the topic and deletes that topic\'s progress message only', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'main', })
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'jp', topic: 'my-app' })
    const res = await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'jp done', topic: 'my-app', final: true })
    expect(res.isError).toBe(false)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'jp done', message_thread_id: 900 })
    // main 5000, seed 5001, jp 5002 → only 5002 deleted
    expect(h.fake.callsOf('deleteMessage').map(p => p.message_id)).toEqual([5002])
    await h.callTool('status', { chat_id: CHAT, key: 'build', text: 'main 2' })
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: 'main 2' })
  })
})
