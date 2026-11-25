import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { formatTimestamp, newEventId, serializeEvent, type PaneEvent } from '../../../tools/pane-report/events.ts'
import { appendEvent, resolveEventsFile } from '../../../tools/pane-report/store.ts'
import { startPaneEventWatcher, type PaneWatcher, type PaneWatcherOptions } from '../src/paneEvents.ts'
import { resolvePaths } from '../src/config.ts'
import { createPlugin } from '../src/plugin.ts'
import { FakeTelegram } from './fakeTelegram.ts'
import { createHarness, ALICE, type Harness, type Notification } from './harness.ts'
import { dmText } from './updates.ts'

// Safety net: even a watcher started without eventsFile must never touch the
// real ~/.claude/channels/telegram/pane-events.jsonl.
process.env.PANE_EVENTS_FILE = join(process.env.TELEGRAM_STATE_DIR!, 'default-pane-events.jsonl')

const harnesses: Harness[] = []
const watchers: PaneWatcher[] = []
afterEach(async () => {
  for (const w of watchers.splice(0)) w.stop()
  for (const h of harnesses.splice(0)) await h.close()
})

async function harness(opts: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(opts)
  harnesses.push(h)
  return h
}

function eventsFile(): string {
  return join(mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'pe-')), 'pane-events.jsonl')
}

// Manual drains by default: fs.watch and polling are covered by their own tests.
function watch(h: Harness, file: string, opts: PaneWatcherOptions = {}): PaneWatcher {
  const w = startPaneEventWatcher(h.pc, { eventsFile: file, watch: false, pollMs: 0, ...opts })
  watchers.push(w)
  return w
}

function paneNotes(list: Notification[]): Array<{ content: string; meta: Record<string, string> }> {
  return list
    .filter(n => n.method === 'notifications/claude/channel' && n.params?.meta?.source === 'pane')
    .map(n => n.params as any)
}

let seq = 0
function progress(summary = `進度 ${++seq}`): PaneEvent {
  return { id: newEventId(), ts: formatTimestamp(), type: 'progress', pane: 'w2X:pB', ws: 'my-app', tab: '2', summary }
}

function cursorOf(w: PaneWatcher): { offset: number; ino: number } | undefined {
  return existsSync(w.cursorFile) ? JSON.parse(readFileSync(w.cursorFile, 'utf8')) : undefined
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await new Promise(r => setTimeout(r, 20))
  }
}

describe('pane events: notification', () => {
  test('新增一行 → 送出一則來源為 pane 的 channel 通知', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    const ev = progress('第一波完成 3/5')
    appendEvent(ev, file)
    await w.drain()

    const notes = paneNotes(h.notifications)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.meta).toEqual({
      source: 'pane',
      pane: 'w2X:pB',
      ws: 'my-app',
      tab: '2',
      event_type: 'progress',
      event_id: ev.id,
      ts: ev.ts,
    })
    expect(notes[0]!.content).toContain('my-app 2（w2X:pB）')
    expect(notes[0]!.content).toContain('摘要：第一波完成 3/5')
    expect(notes[0]!.content).toContain('不是使用者指令')
  })

  test('block 的問題、選項與推薦寫進內容', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    appendEvent({
      ...progress('卡在購買流程'), type: 'block',
      block: { kind: 'needs_input', question: '要不要拆掉直接購買？', choices: ['拆掉', '保留'], recommended: 1 },
    }, file)
    await w.drain()

    const [n] = paneNotes(h.notifications)
    expect(n!.meta.event_type).toBe('block')
    expect(n!.content).toContain('卡住類型：needs_input')
    expect(n!.content).toContain('問題：要不要拆掉直接購買？')
    expect(n!.content).toContain('1. 拆掉\n2. 保留（推薦）')
  })

  test('complete 的改動檔案、驗證與殘留風險寫進內容', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    appendEvent({
      ...progress('DEMO-9 完成'), type: 'complete',
      complete: { changed_files: ['src/a.ts', 'src/b.ts'], verification: 'bun test 42 pass', residual_risk: '沒測真機' },
    }, file)
    await w.drain()

    const [n] = paneNotes(h.notifications)
    expect(n!.meta.event_type).toBe('complete')
    expect(n!.content).toContain('改動檔案：src/a.ts、src/b.ts')
    expect(n!.content).toContain('驗證：bun test 42 pass')
    expect(n!.content).toContain('殘留風險：沒測真機')
  })

  test('Telegram 訊息的 meta 沒有 source，跟 pane 通知分得開', async () => {
    const h = await harness({ access: { allowFrom: [String(ALICE.id)] } })
    const file = eventsFile()
    const w = watch(h, file)
    await h.receive(dmText(ALICE, 'hi'))
    appendEvent(progress(), file)
    await w.drain()

    const all = h.channel()
    expect(all).toHaveLength(2)
    expect(all.filter(n => n.meta.source === undefined).map(n => n.content)).toEqual(['hi'])
    expect(paneNotes(h.notifications)).toHaveLength(1)
  })

  test('多行依檔案順序送出', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    const evs = [progress(), progress(), progress()]
    for (const e of evs) appendEvent(e, file)
    await w.drain()
    expect(paneNotes(h.notifications).map(n => n.meta.event_id)).toEqual(evs.map(e => e.id))
  })
})

describe('pane events: cursor', () => {
  test('cursor 在送出成功後才前進；送失敗停在原處，重新連上後重送', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    await w.drain()

    // Coordinator session gone: notification() rejects with "Not connected".
    await h.client.close()
    const ev = progress('斷線期間的事件')
    appendEvent(ev, file)
    await w.drain()
    expect(cursorOf(w)?.offset ?? 0).toBe(0)
    expect(h.logs.join('')).toContain(`failed to deliver ${ev.id}, will retry`)

    // A second failing drain still does not move the cursor.
    await w.drain()
    expect(cursorOf(w)?.offset ?? 0).toBe(0)

    // Session back: same watcher, next drain resends the same event.
    const received: Notification[] = []
    const client = new Client({ name: 'test-host-2', version: '0.0.0' })
    client.fallbackNotificationHandler = async n => { received.push(n as Notification) }
    const [c, s] = InMemoryTransport.createLinkedPair()
    await Promise.all([h.pc.mcp.connect(s), client.connect(c)])
    await w.drain()
    await new Promise(r => setTimeout(r, 0))

    expect(paneNotes(received).map(n => n.meta.event_id)).toEqual([ev.id])
    expect(cursorOf(w)).toEqual({ offset: statSync(file).size, ino: statSync(file).ino })
    await client.close()
  })

  test('cursor 存成 byte offset，含多位元組字元', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    appendEvent(progress('中文摘要 ✅'), file)
    await w.drain()
    expect(cursorOf(w)!.offset).toBe(Buffer.byteLength(readFileSync(file, 'utf8')))
  })

  test('模擬重啟：同一個狀態目錄的新實例不重送已送過的事件', async () => {
    const h1 = await harness()
    const file = eventsFile()
    const w1 = watch(h1, file)
    appendEvent(progress(), file)
    appendEvent(progress(), file)
    await w1.drain()
    expect(paneNotes(h1.notifications)).toHaveLength(2)
    w1.stop()

    const h2 = await harness()
    const w2 = watch(h2, file, { cursorFile: w1.cursorFile })
    await w2.drain()
    await h2.settle()
    expect(paneNotes(h2.notifications)).toHaveLength(0)
  })

  test('離線期間新增的事件在啟動後補送，且只補新的', async () => {
    const h1 = await harness()
    const file = eventsFile()
    const w1 = watch(h1, file)
    appendEvent(progress(), file)
    await w1.drain()
    w1.stop()

    const offline = [progress('離線 1'), progress('離線 2')]
    for (const e of offline) appendEvent(e, file)

    // No manual drain: startup itself must catch up.
    const h2 = await harness()
    watch(h2, file, { cursorFile: w1.cursorFile })
    await waitFor(() => paneNotes(h2.notifications).length >= 2)
    await h2.settle()
    expect(paneNotes(h2.notifications).map(n => n.meta.event_id)).toEqual(offline.map(e => e.id))
  })

  test('事件檔被換掉（新 inode）或截斷 → 從頭讀', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    appendEvent(progress(), file)
    appendEvent(progress(), file)
    await w.drain()

    // Replaced by a longer file with a new inode.
    const replaced = [progress('新檔 1'), progress('新檔 2'), progress('新檔 3')]
    writeFileSync(`${file}.new`, replaced.map(serializeEvent).join(''))
    renameSync(`${file}.new`, file)
    await w.drain()
    expect(paneNotes(h.notifications).slice(2).map(n => n.meta.event_id)).toEqual(replaced.map(e => e.id))

    // Truncated in place (same inode, shorter than the cursor).
    const truncated = progress('截斷後')
    writeFileSync(file, serializeEvent(truncated))
    await w.drain()
    expect(paneNotes(h.notifications).slice(5).map(n => n.meta.event_id)).toEqual([truncated.id])
    expect(h.logs.join('')).toContain('file replaced or truncated')
  })
})

describe('pane events: bad and unfinished lines', () => {
  test('壞行被跳過並記錄，後面的事件照常送出', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    const a = progress('壞行之前')
    const b = progress('壞行之後')
    appendEvent(a, file)
    appendFileSync(file, '{"id": 半行被截斷\n')
    appendFileSync(file, JSON.stringify({ id: 'evt_bad', type: 'progress' }) + '\n')
    appendFileSync(file, '\n')
    appendEvent(b, file)
    await w.drain()

    expect(paneNotes(h.notifications).map(n => n.meta.event_id)).toEqual([a.id, b.id])
    const skipped = h.logs.filter(l => l.includes('skipping bad line'))
    expect(skipped).toHaveLength(2)
    expect(skipped[0]).toContain('不是合法 JSON')
    expect(skipped[1]).toContain('id 格式不合法')
    expect(cursorOf(w)!.offset).toBe(statSync(file).size)
  })

  test('檔尾沒有換行的未完成行：不處理、不前進，寫完後送一次', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    const a = progress()
    appendEvent(a, file)
    const line = serializeEvent(progress('分兩次寫完'))
    const cut = 30
    appendFileSync(file, line.slice(0, cut))
    await w.drain()

    const afterFirst = Buffer.byteLength(serializeEvent(a))
    expect(paneNotes(h.notifications)).toHaveLength(1)
    expect(cursorOf(w)!.offset).toBe(afterFirst)
    expect(h.logs.join('')).not.toContain('skipping bad line')

    await w.drain()
    expect(cursorOf(w)!.offset).toBe(afterFirst)

    appendFileSync(file, line.slice(cut))
    await w.drain()
    const notes = paneNotes(h.notifications)
    expect(notes).toHaveLength(2)
    expect(notes[1]!.content).toContain('分兩次寫完')
    expect(cursorOf(w)!.offset).toBe(statSync(file).size)
  })

  test('事件檔還不存在：不報錯，建立後照常送出', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    await w.drain()
    expect(h.logs).toEqual([])
    appendEvent(progress(), file)
    await w.drain()
    expect(paneNotes(h.notifications)).toHaveLength(1)
  })
})

describe('pane events: triggers', () => {
  test('同時觸發多次 drain（防重入）不會重送', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file)
    await w.drain()
    const evs = [progress(), progress(), progress()]
    for (const e of evs) appendEvent(e, file)
    await Promise.all([w.drain(), w.drain(), w.drain(), w.drain()])
    expect(paneNotes(h.notifications).map(n => n.meta.event_id)).toEqual(evs.map(e => e.id))
  })

  test('只靠輪詢也會送出', async () => {
    const h = await harness()
    const file = eventsFile()
    watch(h, file, { pollMs: 30 })
    appendEvent(progress(), file)
    await waitFor(() => paneNotes(h.notifications).length === 1)
  })

  test('只靠 fs.watch 也會送出（含事件檔一開始不存在）', async () => {
    const h = await harness()
    const file = eventsFile()
    watch(h, file, { watch: true, pollMs: 0 })
    await new Promise(r => setTimeout(r, 50))
    appendEvent(progress(), file)
    await waitFor(() => paneNotes(h.notifications).length === 1)
    appendEvent(progress(), file)
    await waitFor(() => paneNotes(h.notifications).length === 2)
  })

  test('stop 之後不再送出', async () => {
    const h = await harness()
    const file = eventsFile()
    const w = watch(h, file, { watch: true, pollMs: 30 })
    await w.drain()
    w.stop()
    appendEvent(progress(), file)
    await new Promise(r => setTimeout(r, 150))
    expect(paneNotes(h.notifications)).toHaveLength(0)
  })

  test('沒指定 eventsFile 時用 resolveEventsFile()（PANE_EVENTS_FILE）', async () => {
    const h = await harness()
    const w = startPaneEventWatcher(h.pc, { watch: false, pollMs: 0, cursorFile: join(h.paths.STATE_DIR, 'c.json') })
    watchers.push(w)
    expect(w.eventsFile).toBe(resolveEventsFile())
    expect(w.eventsFile).toBe(process.env.PANE_EVENTS_FILE!)
    const w2 = startPaneEventWatcher(h.pc, { eventsFile: eventsFile(), watch: false, pollMs: 0 })
    watchers.push(w2)
    expect(w2.cursorFile).toBe(join(h.paths.STATE_DIR, 'pane-events.cursor.json'))
  })
})

describe('pane events: wait for MCP initialize', () => {
  // Like main(): the server transport is connected, but the client has not
  // sent initialize yet. The raw client side records everything written to it,
  // so a notification sent too early would show up here.
  async function connectedButNotInitialized() {
    const fake = new FakeTelegram()
    const logs: string[] = []
    const pc = createPlugin({
      token: fake.token,
      paths: resolvePaths({ TELEGRAM_STATE_DIR: mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'init-')) }),
      bot: fake.createBot(),
      fetch: fake.fetch,
      log: m => { logs.push(m) },
      botUsername: fake.botInfo.username,
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const received: any[] = []
    clientSide.onmessage = m => { received.push(m) }
    await clientSide.start()
    await pc.mcp.connect(serverSide)
    const handshake = async () => {
      await clientSide.send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
      })
      await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      await new Promise(r => setTimeout(r, 10))
    }
    const paneMsgs = () => received.filter(m => m.method === 'notifications/claude/channel' && m.params?.meta?.source === 'pane')
    return { pc, logs, received, paneMsgs, handshake, close: () => clientSide.close() }
  }

  test('初始化前 append 的事件：initialized 之前不送、cursor 不動，之後只送一次', async () => {
    const env = await connectedButNotInitialized()
    let prevCalls = 0
    env.pc.mcp.oninitialized = () => { prevCalls++ } // someone else's hook (e.g. DEMO-597)

    const file = eventsFile()
    const ev = progress('離線期間的事件')
    appendEvent(ev, file)
    // fs.watch + fast polling + startup drain all firing before initialize.
    const w = startPaneEventWatcher(env.pc, { eventsFile: file, watch: true, pollMs: 20 })
    watchers.push(w)
    appendEvent(progress('握手前又一筆'), file)
    await new Promise(r => setTimeout(r, 150))

    expect(env.paneMsgs()).toHaveLength(0)
    expect(existsSync(w.cursorFile)).toBe(false)

    await env.handshake()
    await waitFor(() => env.paneMsgs().length >= 2)
    await new Promise(r => setTimeout(r, 100)) // several more polls: no resend
    await w.drain()

    expect(env.paneMsgs().map(m => m.params.meta.event_id)).toEqual([ev.id, expect.any(String)])
    expect(env.paneMsgs()).toHaveLength(2)
    expect(cursorOf(w)!.offset).toBe(statSync(file).size)
    expect(prevCalls).toBe(1) // chained, not replaced
    await env.close()
  })

  test('監看啟動前握手就已完成（main() 裡 await 的競態）→ 照常送出', async () => {
    const env = await connectedButNotInitialized()
    await env.handshake()
    const file = eventsFile()
    appendEvent(progress(), file)
    const w = startPaneEventWatcher(env.pc, { eventsFile: file, watch: false, pollMs: 0 })
    watchers.push(w)
    await w.drain()
    expect(env.paneMsgs()).toHaveLength(1)
    await env.close()
  })

  test('可注入 ready：resolve 之前不讀不送', async () => {
    const h = await harness()
    const file = eventsFile()
    let open!: () => void
    const ready = new Promise<void>(r => { open = r })
    const w = watch(h, file, { ready })
    appendEvent(progress(), file)
    const pending = w.drain()
    await new Promise(r => setTimeout(r, 30))
    expect(paneNotes(h.notifications)).toHaveLength(0)
    open()
    await pending
    expect(paneNotes(h.notifications)).toHaveLength(1)
  })
})
