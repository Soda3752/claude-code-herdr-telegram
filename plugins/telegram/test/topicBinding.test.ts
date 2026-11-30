/**
 * Topic ↔ project agent: a workspace topic talks to a Claude pane the plugin
 * opens for that workspace. Inbound text → the agent (opened on first use);
 * the agent's own events → the topic; other panes' events → the agent;
 * `bind` → open the agent now. The coordinator sees none of it.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { formatTimestamp, newEventId, type PaneEvent } from '../../../tools/pane-report/events.ts'
import { appendEvent } from '../../../tools/pane-report/store.ts'
import { roleBrief, rolePanePrompt, userTag } from '../src/agentRole.ts'
import { HANDOFF_DOC, handoffReadPrompt, handoffWritePrompt, lastHandoff, setConfirmDeps } from '../src/commands/confirm.ts'
import type { HerdrClient } from '../src/commands/herdr.ts'
import { startPaneEventWatcher, type PaneWatcher } from '../src/paneEvents.ts'
import { agentName, bindingsFile, setBinding } from '../src/topicBinding.ts'
import { createHarness, ALICE, type Harness } from './harness.ts'
import { callbackQuery, dmDocument, dmMessage, dmPhoto, dmText } from './updates.ts'

process.env.PANE_EVENTS_FILE = join(process.env.TELEGRAM_STATE_DIR!, 'default-pane-events.jsonl')

const CHAT = String(ALICE.id)
const COORD = 'w82:pD'
const THREAD = 900 // first thread the fake hands out
const WS = 'demo-shop'

class FakeHerdr implements HerdrClient {
  prompts: Array<{ pane: string; text: string }> = []
  agents: Array<Record<string, string>> = []
  workspaces: Array<Record<string, string>> = []
  tabs: Array<{ workspace: string; label: string; cwd?: string; pane: string }> = []
  starts: Array<{ pane: string; name: string; args: string[] }> = []
  promptFails: string | null = null
  startFails: string | null = null
  startDelay = 0
  reopenClosed?: (key: string) => Promise<void>
  async sendKeys() { throw new Error('must not send keys') }
  async sendText() { throw new Error('must not send text') }
  async readPane() { return '' }
  async listAgents() { return JSON.stringify({ result: { agents: this.agents } }) }
  async listWorkspaces() { return JSON.stringify({ result: { workspaces: this.workspaces } }) }
  async prompt(pane: string, text: string) {
    if (this.promptFails) throw new Error(this.promptFails)
    this.prompts.push({ pane, text })
  }
  async createTab(workspace: string, opts: { label: string; cwd?: string }) {
    const pane = `${workspace}:pA${this.tabs.length}`
    this.tabs.push({ workspace, ...opts, pane })
    return pane
  }
  async startClaude(pane: string, name: string, args: string[]) {
    if (this.startDelay) await new Promise(r => setTimeout(r, this.startDelay))
    if (this.startFails) throw new Error(this.startFails)
    this.starts.push({ pane, name, args })
    this.agents.push({ pane_id: pane, workspace_id: pane.split(':')[0]!, agent_status: 'idle' })
  }
}

let h: Harness
let herdr: FakeHerdr
const watchers: PaneWatcher[] = []
afterEach(async () => {
  for (const w of watchers.splice(0)) w.stop()
  await h?.close()
})

/** demo-shop: one or more workspaces with that label; Agents holds the coordinator. */
async function setup(paneIds: string[][] = [['w8D:p1']]) {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  herdr = new FakeHerdr()
  herdr.workspaces = [{ workspace_id: 'w82', label: 'Agents' }]
  herdr.agents = [{ pane_id: COORD, workspace_id: 'w82', agent_status: 'working' }]
  paneIds.forEach((panes, i) => {
    const ws = `wP${i}`
    herdr.workspaces.push({ workspace_id: ws, label: WS })
    for (const p of panes) herdr.agents.push({ pane_id: p, workspace_id: ws, agent_status: 'idle', cwd: `/proj/${ws}` })
  })
  h.pc.herdr = herdr
  h.pc.herdrPaneId = COORD
  // Creates both topics: demo-shop → 900, Agents → 901.
  await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: WS })
  await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'Agents' })
}

function inTopic(thread: number) {
  return { message_thread_id: thread, is_topic_message: true }
}

function bindings(): Record<string, Record<string, { pane: string; nonce?: string }>> {
  try {
    return JSON.parse(readFileSync(bindingsFile(h.pc), 'utf8')).chats
  } catch {
    return {}
  }
}

function sentTexts(): string[] {
  return h.fake.callsOf('sendMessage').map(p => String(p.text))
}

/** Bind an already-running agent pane in workspace wP0. */
function bindAgent(pane = 'wP0:pA', nonce = 'n0nce123') {
  herdr.agents.push({ pane_id: pane, workspace_id: 'wP0', agent_status: 'idle' })
  setBinding(h.pc, CHAT, WS, pane, nonce)
  return { pane, nonce }
}

describe('topic binding: inbound', () => {
  test('no agent yet: opens one in the busiest workspace, then the text goes in with the nonce', async () => {
    await setup([['w31:pF'], ['w8D:p1', 'w8D:p2']])
    await h.receive(dmText(ALICE, '目前狀態？', inTopic(THREAD)))

    expect(herdr.tabs).toEqual([{ workspace: 'wP1', label: 'agent', cwd: '/proj/wP1', pane: 'wP1:pA0' }])
    const start = herdr.starts[0]!
    expect(start.pane).toBe('wP1:pA0')
    expect(start.name).toBe('demo-shop-agent') // Herdr: lowercase, [a-z0-9_-], ≤32
    expect(start.args).toContain('--append-system-prompt-file')
    expect(start.args).toContain('auto')
    const nonce = bindings()[CHAT]![WS]!.nonce!
    expect(nonce).toMatch(/^[0-9a-f]{8}$/)
    const role = readFileSync(start.args[start.args.indexOf('--append-system-prompt-file') + 1]!, 'utf8')
    expect(role).toContain(userTag(nonce))
    expect(role).toContain('pane-report.ts" say --text')

    expect(bindings()[CHAT]![WS]!.pane).toBe('wP1:pA0')
    expect(herdr.prompts).toEqual([{ pane: 'wP1:pA0', text: expect.stringContaining(`${userTag(nonce)} 使用者在 topic「${WS}」說：\n目前狀態？`) }])
    expect(sentTexts().some(t => t.includes('正在為「demo-shop」開專案 Agent'))).toBe(true)
    expect(h.fake.callsOf('setMessageReaction')).toHaveLength(1)
    expect(h.channel()).toHaveLength(0)
  })

  test('live agent: no new tab, text goes straight in', async () => {
    await setup()
    const a = bindAgent()
    await h.receive(dmText(ALICE, '繼續做 DEMO-608', inTopic(THREAD)))
    expect(herdr.tabs).toHaveLength(0)
    expect(herdr.prompts).toEqual([{ pane: a.pane, text: `${userTag(a.nonce)} 使用者在 topic「${WS}」說：\n繼續做 DEMO-608` }])
    expect(h.channel()).toHaveLength(0)
  })

  test('closed from the 復原 window → reopened with its old conversation, not a fresh agent', async () => {
    await setup()
    setBinding(h.pc, CHAT, WS, 'wP0:p9', 'cafe1234') // closed: pane gone
    const file = join(mkdtempSync(join(tmpdir(), 'closed-')), 'herdr-closed.json')
    writeFileSync(file, JSON.stringify({ [`agents:${WS}`]: { kind: 'topic', chat: CHAT, topic: WS } }))
    process.env.HERDR_CLOSED_FILE = file
    const reopened: string[] = []
    herdr.reopenClosed = async (key: string) => {
      reopened.push(key)
      herdr.agents.push({ pane_id: 'wP0:pR', workspace_id: 'wP0', agent_status: 'idle' })
      setBinding(h.pc, CHAT, WS, 'wP0:pR', 'cafe1234')
    }
    try {
      await h.receive(dmText(ALICE, '接著做', inTopic(THREAD)))
    } finally {
      delete process.env.HERDR_CLOSED_FILE
    }
    expect(reopened).toEqual([`agents:${WS}`])
    expect(herdr.tabs).toHaveLength(0)
    expect(herdr.starts).toHaveLength(0)
    expect(herdr.prompts).toEqual([{ pane: 'wP0:pR', text: `${userTag('cafe1234')} 使用者在 topic「${WS}」說：\n接著做` }])
    expect(sentTexts().some(t => t.includes('正在喚醒「demo-shop」'))).toBe(true)
  })

  test('agent pane gone, or a binding from before project agents → a new agent', async () => {
    await setup()
    setBinding(h.pc, CHAT, WS, 'w8D:p1') // pre-agent binding: no nonce
    await h.receive(dmText(ALICE, 'a', inTopic(THREAD)))
    expect(herdr.tabs).toHaveLength(1)
    setBinding(h.pc, CHAT, WS, 'wP0:p9', 'deadbeef') // gone
    await h.receive(dmText(ALICE, 'b', inTopic(THREAD)))
    expect(herdr.tabs).toHaveLength(2)
    expect(bindings()[CHAT]![WS]!.pane).toBe('wP0:pA1')
  })

  test('two messages during one spawn open a single agent and both arrive', async () => {
    await setup()
    herdr.startDelay = 30
    await Promise.all([
      h.receive(dmText(ALICE, '一', inTopic(THREAD))),
      h.receive(dmText(ALICE, '二', inTopic(THREAD))),
    ])
    expect(herdr.tabs).toHaveLength(1)
    expect(herdr.prompts.map(p => p.text.split('\n')[1]).sort()).toEqual(['一', '二'])
  })

  test('spawn fails → warning in the topic and the coordinator gets the message', async () => {
    await setup()
    herdr.startFails = 'claude not found'
    await h.receive(dmText(ALICE, 'hi', inTopic(THREAD)))
    expect(sentTexts().at(-1)).toContain('開不了專案 Agent')
    expect(h.channel()).toHaveLength(1)
    expect(bindings()[CHAT]?.[WS]).toBeUndefined()
  })

  test("the coordinator's own workspace topic still reaches the coordinator", async () => {
    await setup()
    await h.receive(dmText(ALICE, '總管你好', inTopic(THREAD + 1)))
    expect(herdr.tabs).toHaveLength(0)
    expect(h.channel()[0]!.meta.topic).toBe('Agents')
  })

  test('no Herdr workspace with that label → coordinator, nothing opened', async () => {
    await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: '快速買手' }) // thread 902
    await h.receive(dmText(ALICE, '目前狀態？', inTopic(THREAD + 2)))
    expect(herdr.tabs).toHaveLength(0)
    expect(h.channel()).toHaveLength(1)
  })

  test('main chat and unknown threads are not forwarded', async () => {
    await setup()
    await h.receive(dmText(ALICE, 'main'))
    await h.receive(dmText(ALICE, 'unknown', inTopic(777)))
    expect(herdr.prompts).toHaveLength(0)
    expect(h.channel()).toHaveLength(2)
  })

  test('prompt fails → a warning lands in the topic', async () => {
    await setup()
    bindAgent()
    herdr.promptFails = 'pane gone'
    await h.receive(dmText(ALICE, 'hi', inTopic(THREAD)))
    expect(sentTexts().at(-1)).toContain('送不進專案 Agent')
    expect(h.channel()).toHaveLength(0)
  })

  test('photo in the topic: downloaded, the agent gets caption + path, the coordinator nothing', async () => {
    await setup()
    const a = bindAgent()
    h.fake.addFile('ph-big', { file_path: 'photos/file_7.jpg', file_unique_id: 'uniqPH', content: 'JPEGDATA' })
    await h.receive(dmPhoto(ALICE, { file_id: 'ph-big', file_unique_id: 'uniqPH', caption: '這樣正常嗎' }, inTopic(THREAD)))
    expect(herdr.prompts).toHaveLength(1)
    const text = herdr.prompts[0]!.text
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(text).toStartWith(`${userTag(a.nonce)} 使用者在 topic「${WS}」說：\n這樣正常嗎\n附件（已下載到本機，用 Read 讀）：`)
    const path = text.split('：').at(-1)!
    expect(path).toMatch(/uniqPH\.jpg$/)
    expect(readFileSync(path, 'utf8')).toBe('JPEGDATA')
    expect(h.channel()).toHaveLength(0)
  })

  test('document without caption: a placeholder names the file', async () => {
    await setup()
    const a = bindAgent()
    h.fake.addFile('doc1', { file_path: 'documents/spec.pdf', file_unique_id: 'uniqDoc', content: 'PDF' })
    await h.receive(dmDocument(ALICE, { file_id: 'doc1', file_unique_id: 'uniqDoc', file_name: 'spec.pdf' }, inTopic(THREAD)))
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(herdr.prompts[0]!.text).toContain('（傳了檔案「spec.pdf」）\n附件（已下載到本機，用 Read 讀）：')
    expect(h.channel()).toHaveLength(0)
  })

  test('download fails: the agent still hears about it, with the reason', async () => {
    await setup()
    bindAgent()
    await h.receive(dmPhoto(ALICE, { file_id: 'missing', file_unique_id: 'x' }, inTopic(THREAD)))
    expect(herdr.prompts[0]!.text).toContain('（傳了一張照片）\n（附件下載失敗：')
    expect(h.channel()).toHaveLength(0)
  })

  test('photos in the main chat or the Agents topic still go to the coordinator', async () => {
    await setup()
    bindAgent()
    h.fake.addFile('ph-big', { file_path: 'photos/file_7.jpg', file_unique_id: 'uniqPH', content: 'JPEGDATA' })
    await h.receive(dmPhoto(ALICE, { file_id: 'ph-big', file_unique_id: 'uniqPH' }))
    await h.receive(dmPhoto(ALICE, { file_id: 'ph-big', file_unique_id: 'uniqPH' }, inTopic(THREAD + 1)))
    expect(herdr.prompts).toHaveLength(0)
    expect(h.channel()).toHaveLength(2)
    expect(h.channel()[1]!.meta.topic).toBe('Agents')
    expect(h.channel()[1]!.meta.image_path).toBeDefined()
  })

  test('video, voice and audio in the topic: downloaded and sent to the agent', async () => {
    await setup()
    const a = bindAgent()
    h.fake.addFile('vid1', { file_path: 'videos/clip.mp4', file_unique_id: 'uniqVid', content: 'MP4' })
    h.fake.addFile('voi1', { file_path: 'voice/v.oga', file_unique_id: 'uniqVoi', content: 'OGG' })
    h.fake.addFile('aud1', { file_path: 'music/a.mp3', file_unique_id: 'uniqAud', content: 'MP3' })
    await h.receive(dmMessage(ALICE, { video: { file_id: 'vid1', file_unique_id: 'uniqVid', width: 1, height: 1, duration: 3, file_name: 'swing.mp4' } }, inTopic(THREAD)))
    await h.receive(dmMessage(ALICE, { voice: { file_id: 'voi1', file_unique_id: 'uniqVoi', duration: 2 } }, inTopic(THREAD)))
    await h.receive(dmMessage(ALICE, { audio: { file_id: 'aud1', file_unique_id: 'uniqAud', duration: 2, title: '錄音' }, caption: '聽聽看' }, inTopic(THREAD)))
    expect(herdr.prompts.map(p => p.pane)).toEqual([a.pane, a.pane, a.pane])
    expect(herdr.prompts[0]!.text).toContain('（傳了影片「swing.mp4」）\n附件（已下載到本機，用 Read 讀）：')
    expect(herdr.prompts[0]!.text).toMatch(/uniqVid\.mp4$/)
    expect(herdr.prompts[1]!.text).toContain('（傳了語音訊息）\n附件')
    expect(herdr.prompts[2]!.text).toContain('聽聽看\n附件')
    expect(h.channel()).toHaveLength(0)
  })

  test('sticker in the topic: the agent gets the emoji, nothing downloaded', async () => {
    await setup()
    const a = bindAgent()
    await h.receive(dmMessage(ALICE, { sticker: { file_id: 'stk', file_unique_id: 'u', type: 'regular', width: 1, height: 1, is_animated: false, is_video: false, emoji: '👍' } }, inTopic(THREAD)))
    expect(herdr.prompts).toEqual([{ pane: a.pane, text: `${userTag(a.nonce)} 使用者在 topic「${WS}」說：\n（傳了貼圖 👍）` }])
    expect(h.channel()).toHaveLength(0)
  })

  test('videos outside a bound topic still go to the coordinator', async () => {
    await setup()
    bindAgent()
    await h.receive(dmMessage(ALICE, { video: { file_id: 'v', file_unique_id: 'u', width: 1, height: 1, duration: 1 } }, inTopic(THREAD + 1)))
    expect(herdr.prompts).toHaveLength(0)
    expect(h.channel()).toHaveLength(1)
    expect(h.channel()[0]!.meta.attachment_kind).toBe('video')
  })

  test('strangers in the topic are not forwarded', async () => {
    await setup()
    await h.receive(dmText({ id: 999999999, username: 'mallory' }, 'hi', inTopic(THREAD)))
    expect(herdr.prompts).toHaveLength(0)
    expect(herdr.tabs).toHaveLength(0)
  })
})

test('agent names fit Herdr rules', () => {
  expect(agentName('my-app')).toBe('my-app-agent')
  expect(agentName('快速買手')).toMatch(/^topic-[0-9a-f]{8}-agent$/)
  expect(agentName('履歷寫手')).not.toBe(agentName('週報統計員'))
  expect(agentName('履歷寫手')).toBe(agentName('履歷寫手'))
  expect(agentName('2026 Very Long Workspace Name For Testing')).toMatch(/^[a-z][a-z0-9_-]{0,31}$/)
})

describe('topic binding: pane events', () => {
  const noticeEdits = () => h.fake.callsOf('editMessageText').filter(c => String(c.text).startsWith('✅ 已完成提問'))
  function watch(): string {
    const file = join(mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'tb-')), 'pane-events.jsonl')
    watchers.push(startPaneEventWatcher(h.pc, { eventsFile: file, watch: false, pollMs: 0, ready: Promise.resolve() }))
    return file
  }
  function ev(type: PaneEvent['type'], pane: string, extra: Record<string, unknown> = {}): PaneEvent {
    return { id: newEventId(), ts: formatTimestamp(), type, pane, ws: WS, tab: '1', summary: `${type} 內容`, ...extra } as PaneEvent
  }

  test("the agent's say / complete go to the topic, not the coordinator", async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('say', a.pane), file)
    appendEvent(ev('complete', a.pane, { complete: { changed_files: [], verification: 'ok', residual_risk: '無' } }), file)
    await watchers[0]!.drain()
    const sent = h.fake.callsOf('sendMessage').slice(-2)
    expect(sent.map(p => p.text)).toEqual(['say 內容', expect.stringContaining('✅ 完工：complete 內容')])
    for (const p of sent) expect(p.message_thread_id).toBe(THREAD)
    expect(h.channel()).toHaveLength(0)
  })

  test("the agent's say --file: text, then images as photos and others as documents, in the topic", async () => {
    await setup()
    const a = bindAgent()
    const dir = mkdtempSync(join(tmpdir(), 'tb-files-'))
    const png = join(dir, 'home.png')
    const pdf = join(dir, 'spec.pdf')
    writeFileSync(png, 'png')
    writeFileSync(pdf, 'pdf')
    const file = watch()
    appendEvent(ev('say', a.pane, { files: [png, pdf] }), file)
    await watchers[0]!.drain()
    expect(h.fake.lastCall('sendMessage')!.text).toBe('say 內容')
    expect(h.fake.callsOf('sendPhoto')).toHaveLength(1)
    expect(h.fake.callsOf('sendPhoto')[0]!.message_thread_id).toBe(THREAD)
    expect(h.fake.callsOf('sendDocument')).toHaveLength(1)
    expect(h.fake.callsOf('sendDocument')[0]!.message_thread_id).toBe(THREAD)
    expect(h.channel()).toHaveLength(0)
  })

  test('a missing attachment is reported in the topic; the text is not repeated to the coordinator', async () => {
    await setup()
    const a = bindAgent()
    const gone = join(tmpdir(), 'tb-definitely-missing.png')
    expect(existsSync(gone)).toBe(false)
    const file = watch()
    appendEvent(ev('complete', a.pane, { complete: { changed_files: [], verification: 'ok', residual_risk: '無' }, files: [gone] }), file)
    await watchers[0]!.drain()
    expect(sentTexts().at(-1)).toContain(`⚠️ 附件送不出：${gone}`)
    expect(h.fake.callsOf('sendPhoto')).toHaveLength(0)
    expect(h.channel()).toHaveLength(0)
  })

  test("another pane's attachments reach the agent as paths", async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('say', 'w8D:p1', { files: ['/tmp/shot.png'] }), file)
    await watchers[0]!.drain()
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(herdr.prompts[0]!.text).toContain('附件：/tmp/shot.png')
    expect(h.fake.callsOf('sendPhoto')).toHaveLength(0)
  })

  test('other panes in the workspace report to the agent, without the nonce', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('progress', 'w8D:p1'), file)
    await watchers[0]!.drain()
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(herdr.prompts[0]!.text).toContain('[pane 回報]')
    expect(herdr.prompts[0]!.text).not.toContain(a.nonce)
    expect(h.channel()).toHaveLength(0)
  })

  test('agent unreachable → the report falls back to the coordinator', async () => {
    await setup()
    bindAgent()
    herdr.promptFails = 'pane gone'
    const file = watch()
    appendEvent(ev('progress', 'w8D:p1'), file)
    await watchers[0]!.drain()
    expect(h.channel()[0]!.meta.source).toBe('pane')
  })

  test('workspaces without an agent still report to the coordinator', async () => {
    await setup()
    const file = watch()
    appendEvent(ev('say', 'w8D:p1'), file)
    await watchers[0]!.drain()
    expect(h.channel()[0]!.meta.source).toBe('pane')
    expect(h.channel()[0]!.content).toContain('訊息：say 內容')
  })

  test("the agent's block choices become buttons; the answer goes back with the nonce", async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'], recommended: 0 } }), file)
    await watchers[0]!.drain()
    const askMsg = h.fake.lastCall('sendMessage')!
    expect(askMsg.text).toContain('1. 拆（推薦）')
    expect(askMsg.message_thread_id).toBe(THREAD)
    const data = askMsg.reply_markup.inline_keyboard[0][1].callback_data as string
    await h.receive(callbackQuery(ALICE, data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(herdr.prompts[0]!.text).toStartWith(`${userTag(a.nonce)} 使用者在 Telegram 回答你的問題`)
    expect(herdr.prompts[0]!.text).toContain('答案：2. 留')
    expect(h.channel()).toHaveLength(0)
    expect(noticeEdits()).toHaveLength(1)
  })

  test('asker fell asleep before the answer → woken first, the answer goes to its new pane', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'] } }), file)
    await watchers[0]!.drain()
    const askMsg = h.fake.lastCall('sendMessage')!
    // auto-sleep closes the pane while the question is open
    const closed = join(mkdtempSync(join(tmpdir(), 'closed-')), 'herdr-closed.json')
    writeFileSync(closed, JSON.stringify({ [`agents:${WS}`]: { kind: 'topic', chat: CHAT, topic: WS, pane: a.pane } }))
    process.env.HERDR_CLOSED_FILE = closed
    const reopened: string[] = []
    herdr.reopenClosed = async (key: string) => {
      reopened.push(key)
      writeFileSync(closed, '{}')
      herdr.agents.push({ pane_id: 'wP0:pR', workspace_id: 'wP0', agent_status: 'idle' })
      setBinding(h.pc, CHAT, WS, 'wP0:pR', a.nonce)
    }
    try {
      const data = askMsg.reply_markup.inline_keyboard[0][1].callback_data as string
      await h.receive(callbackQuery(ALICE, data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    } finally {
      delete process.env.HERDR_CLOSED_FILE
    }
    expect(reopened).toEqual([`agents:${WS}`])
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe('wP0:pR')
    expect(herdr.prompts[0]!.text).toContain('答案：2. 留')
    expect(sentTexts().some(t => t.includes('正在喚醒'))).toBe(true)
  })

  test('asker already woken under a new pane id → the answer is routed through its topic', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'] } }), file)
    await watchers[0]!.drain()
    const askMsg = h.fake.lastCall('sendMessage')!
    herdr.agents = herdr.agents.filter(x => x.pane_id !== a.pane)
    herdr.agents.push({ pane_id: 'wP0:pS', workspace_id: 'wP0', agent_status: 'idle' })
    setBinding(h.pc, CHAT, WS, 'wP0:pS', a.nonce)
    const data = askMsg.reply_markup.inline_keyboard[0][0].callback_data as string
    await h.receive(callbackQuery(ALICE, data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe('wP0:pS')
    expect(herdr.prompts[0]!.text).toContain('答案：1. 拆')
  })

  test("❌ 取消 on the agent's block question goes back to the pane with the nonce", async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'] } }), file)
    await watchers[0]!.drain()
    const askMsg = h.fake.lastCall('sendMessage')!
    const cancel = (askMsg.reply_markup.inline_keyboard.flat() as Array<{ text: string; callback_data: string }>).find(b => b.text === '❌ 取消')!
    await h.receive(callbackQuery(ALICE, cancel.callback_data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe(a.pane)
    expect(herdr.prompts[0]!.text).toStartWith(`${userTag(a.nonce)} 使用者在 Telegram 取消了你的問題`)
    expect(herdr.prompts[0]!.text).toContain('問題：要拆嗎？\n答案：（未答）')
    expect(h.channel()).toHaveLength(0)
    expect(noticeEdits()).toHaveLength(1)
  })

  test('typing in the topic while the agent\'s question is open goes to the pane once, as 聊聊這題', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'] } }), file)
    await watchers[0]!.drain()
    await h.receive(dmText(ALICE, '先說明為什麼要拆', inTopic(THREAD)))
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.text).toStartWith(`${userTag(a.nonce)} 使用者沒有按選項，直接在 Telegram 回覆：「先說明為什麼要拆」`)
    expect(h.channel()).toHaveLength(0)
  })

  test('the ⛔ notice stays until the questionnaire is answered', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { summary: '要不要 push', block: { kind: 'needs_input', question: '要 push 嗎？', choices: ['要', '不要'] } }), file)
    await watchers[0]!.drain()
    const notice = h.fake.callsOf('sendMessage').find(c => String(c.text).startsWith('⛔'))!
    expect(notice).toBeDefined()
    expect(noticeEdits()).toHaveLength(0)
    const askMsg = h.fake.lastCall('sendMessage')!
    const data = askMsg.reply_markup.inline_keyboard[0][0].callback_data as string
    await h.receive(callbackQuery(ALICE, data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    const edits = noticeEdits()
    expect(edits).toHaveLength(1)
    expect(edits[0]!.text).toBe('✅ 已完成提問：要不要 push')
    expect(edits[0]!.message_id).not.toBe(askMsg.message_id ?? 1)
  })

  test("a multi-question block becomes one questionnaire; all answers go back in one message", async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('block', a.pane, { block: { kind: 'needs_input', questions: [
      { question: '放哪裡？', choices: ['本機', '線上'], recommended: 1 },
      { question: '做到哪？', choices: ['先規劃', '直接做'] },
    ] } }), file)
    await watchers[0]!.drain()
    const asks = h.fake.callsOf('sendMessage').filter(c => c.reply_markup?.inline_keyboard)
    expect(asks).toHaveLength(1)
    const askMsg = asks[0]!
    expect(askMsg.text).toContain('放哪裡？')
    const msg = { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }
    const button = (n: number) => {
      const markup = h.fake.callsOf('editMessageText').at(-1)?.reply_markup ?? askMsg.reply_markup
      return markup.inline_keyboard[0][n].callback_data as string
    }
    await h.receive(callbackQuery(ALICE, button(1), msg))
    expect(herdr.prompts).toHaveLength(0)
    await h.receive(callbackQuery(ALICE, button(0), msg))
    expect(herdr.prompts).toHaveLength(0)
    const submit = (h.fake.callsOf('editMessageText').at(-1)!.reply_markup.inline_keyboard.flat() as Array<{ text: string; callback_data: string }>)
      .find(b => b.text.includes('送出'))!
    await h.receive(callbackQuery(ALICE, submit.callback_data, msg))
    expect(herdr.prompts).toHaveLength(1)
    const text = herdr.prompts[0]!.text
    expect(text).toStartWith(`${userTag(a.nonce)} 使用者在 Telegram 回答你的問題（共 2 題，已全部答完）`)
    expect(text).toContain('1. 問題：放哪裡？\n   答案：2. 線上')
    expect(text).toContain('2. 問題：做到哪？\n   答案：1. 先規劃')
    expect(h.channel()).toHaveLength(0)
    expect(noticeEdits()).toHaveLength(1)
  })

  test('bind opens the agent and asks it to greet; the coordinator sees nothing', async () => {
    await setup()
    const file = watch()
    appendEvent(ev('bind', 'w8D:p1', { summary: '要求綁定 Telegram topic' }), file)
    await watchers[0]!.drain()
    expect(herdr.tabs).toHaveLength(1)
    const b = bindings()[CHAT]![WS]!
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe(b.pane)
    expect(herdr.prompts[0]!.text).toStartWith(userTag(b.nonce!))
    expect(herdr.prompts[0]!.text).toContain('已綁定')
    expect(h.channel()).toHaveLength(0)
  })

  test('bind with an agent already running just says so in the topic', async () => {
    await setup()
    const a = bindAgent()
    const file = watch()
    appendEvent(ev('bind', 'w8D:p1', { summary: '要求綁定 Telegram topic' }), file)
    await watchers[0]!.drain()
    expect(herdr.tabs).toHaveLength(0)
    expect(sentTexts().at(-1)).toContain(`已經綁定，專案 Agent 是 ${a.pane}`)
  })

  test("bind from the coordinator's own workspace goes to the coordinator", async () => {
    await setup()
    const file = watch()
    appendEvent({ ...ev('bind', COORD), ws: 'Agents' } as PaneEvent, file)
    await watchers[0]!.drain()
    expect(herdr.tabs).toHaveLength(0)
    expect(h.channel()[0]!.meta.event_type).toBe('bind')
  })
})

describe('topic binding: commands and card buttons', () => {
  const AGENTS_THREAD = THREAD + 1
  const cmd = (text: string, thread: number) =>
    dmText(ALICE, text, { ...inTopic(thread), entities: [{ type: 'bot_command', offset: 0, length: text.length }] })
  const tap = (data: string, thread: number) =>
    callbackQuery(ALICE, data, { message_id: 50, chat_id: ALICE.id, thread_id: thread })

  async function setupKeys() {
    await setup()
    const keys: Array<{ pane: string; keys: string[] }> = []
    herdr.sendKeys = (async (pane: string, k: string[]) => { keys.push({ pane, keys: k }) }) as any
    return keys
  }

  test('/stop in a bound topic presses Esc in the project agent, not the coordinator', async () => {
    const keys = await setupKeys()
    const { pane } = bindAgent()
    await h.receive(cmd('/stop', THREAD))
    expect(keys).toEqual([{ pane, keys: ['esc'] }])
  })

  test('/stop in the Agents topic still acts on the coordinator', async () => {
    const keys = await setupKeys()
    bindAgent()
    await h.receive(cmd('/stop', AGENTS_THREAD))
    expect(keys).toEqual([{ pane: COORD, keys: ['esc'] }])
  })

  test('/new and /restart are refused in a bound topic (/handoff is button-only)', async () => {
    const keys = await setupKeys()
    bindAgent()
    h.fake.clearCalls()
    for (const c of ['/new', '/restart']) await h.receive(cmd(c, THREAD))
    expect(keys).toEqual([])
    expect(sentTexts()).toEqual([
      '專案 topic 不支援 /new，請到 Agents topic 使用。',
      '專案 topic 不支援 /restart，請到 Agents topic 使用。',
    ])
  })

  test('card Menu in a bound topic: /handoff and /clear, both acting on the agent', async () => {
    const keys = await setupKeys()
    const { pane } = bindAgent()
    await h.receive(tap('cmd:tap:menu', THREAD))
    const kb = h.fake.lastCall('editMessageReplyMarkup')!.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)
    expect(kb).toEqual(['cmd:tap:status', 'cmd:tap:panes', 'cmd:tap:stop', 'cmd:tap:compact', 'cmd:tap:handoff', 'cmd:tap:clear', 'cmd:tap:fold'])
    await h.receive(tap('cmd:tap:stop', THREAD))
    expect(keys).toEqual([{ pane, keys: ['esc'] }])
    h.fake.clearCalls()
    await h.receive(tap('cmd:tap:clear', THREAD))
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()
      .map((b: any) => b.callback_data).find((d: string) => d.endsWith(':ok'))
    expect(ok).toMatch(/^cmd:clear:[0-9a-f]{8}:ok$/)
  })

  test('/handoff in a bound topic rereads the doc and resends the binding to the agent', async () => {
    await setupKeys()
    const { pane, nonce } = bindAgent()
    const cwd = mkdtempSync(join(tmpdir(), 'handoff-'))
    const doc = join(cwd, HANDOFF_DOC)
    herdr.agents.find(a => a.pane_id === pane)!.cwd = cwd
    const typedText: string[] = []
    herdr.sendText = (async (_p: string, t: string) => { typedText.push(t) }) as any
    const realPrompt = herdr.prompt.bind(herdr)
    herdr.prompt = async (p: string, t: string) => {
      await realPrompt(p, t)
      if (t.includes('寫成交接文件')) writeFileSync(doc, '# 交接')
    }
    setConfirmDeps(h.pc, { sleep: async () => {} })

    h.fake.clearCalls()
    await h.receive(tap('cmd:tap:handoff', THREAD))
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()
      .map((b: any) => b.callback_data).find((d: string) => d.endsWith(':ok'))
    await h.receive(tap(ok, THREAD))
    await lastHandoff(h.pc)

    expect(typedText).toEqual(['/clear'])
    expect(herdr.prompts.map(p => p.pane)).toEqual([pane, pane])
    expect(herdr.prompts[0]!.text).toBe(handoffWritePrompt(doc))
    expect(herdr.prompts[1]!.text).toContain(handoffReadPrompt(doc))
    expect(herdr.prompts[1]!.text).toContain(userTag(nonce))
    expect(sentTexts().at(-1)).toContain('重送 topic「demo-shop」的綁定說明')
  })

  test('/clear typed in a bound topic asks first instead of being refused', async () => {
    await setupKeys()
    bindAgent()
    h.fake.clearCalls()
    await h.receive(cmd('/clear', THREAD))
    expect(sentTexts()).not.toContain('專案 topic 不支援 /clear，請到 Agents topic 使用。')
    expect(sentTexts().at(-1)).toContain('確定要清空對話嗎')
  })

  test('card Menu in the Agents topic has /handoff too', async () => {
    await setupKeys()
    bindAgent()
    await h.receive(tap('cmd:tap:menu', AGENTS_THREAD))
    const kb = h.fake.lastCall('editMessageReplyMarkup')!.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)
    expect(kb).toContain('cmd:tap:handoff')
    expect(kb).toContain('cmd:tap:clear')
  })
})

describe('role topics (team groups): straight to the tab of the same name', () => {
  const ROLE = 'w82:p30'
  class RoleHerdr extends FakeHerdr {
    async listTabs(workspace: string) {
      expect(workspace).toBe('w82')
      return JSON.stringify({ result: { tabs: [{ tab_id: 'w82:t1', label: '總管' }, { tab_id: 'w82:t9', label: 'PM' }] } })
    }
    async listAgents() {
      const base = JSON.parse(await super.listAgents())
      for (const a of base.result.agents) if (a.pane_id === COORD) a.tab_id = 'w82:t1'
      base.result.agents.push({ pane_id: ROLE, tab_id: 'w82:t9', workspace_id: 'w82', agent_status: 'idle' })
      return JSON.stringify(base)
    }
  }

  async function roleSetup() {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    herdr = new RoleHerdr()
    herdr.workspaces = [{ workspace_id: 'w82', label: '超級團隊' }]
    herdr.agents = [{ pane_id: COORD, workspace_id: 'w82', agent_status: 'working' }]
    h.pc.herdr = herdr
    h.pc.herdrPaneId = COORD
    // PM → 900, 研究 → 901 (no tab of that name)
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: 'PM' })
    await h.callTool('reply', { chat_id: CHAT, text: 'hi', topic: '研究' })
  }

  test('text in a role topic goes to the role pane, not the coordinator, and opens no agent', async () => {
    await roleSetup()
    await h.receive(dmText(ALICE, '這週先做登入頁', inTopic(THREAD)))
    expect(herdr.prompts).toEqual([{ pane: ROLE, text: `${roleBrief('PM')}\n\n${rolePanePrompt('PM', '這週先做登入頁')}` }])
    expect(herdr.prompts[0]!.text).toContain('pane-report')
    expect(herdr.tabs).toHaveLength(0)
    expect(h.channel()).toHaveLength(0)
  })

  test('the how-to-reply brief comes once per session; later messages look like a project agent\'s', async () => {
    await roleSetup()
    await h.receive(dmText(ALICE, '第一則', inTopic(THREAD)))
    await h.receive(dmText(ALICE, '第二則', inTopic(THREAD)))
    expect(herdr.prompts[0]!.text).toStartWith(roleBrief('PM'))
    expect(herdr.prompts[1]!.text).toBe(rolePanePrompt('PM', '第二則'))
    expect(herdr.prompts[1]!.text).toStartWith('[Telegram] ')
    expect(herdr.prompts[1]!.text).not.toContain('pane-report')
  })

  test('a photo in a role topic is downloaded and handed to the role pane', async () => {
    await roleSetup()
    h.fake.addFile('ph', { file_path: 'photos/f.jpg', file_unique_id: 'uniqR', content: 'J' })
    await h.receive(dmPhoto(ALICE, { file_id: 'ph', file_unique_id: 'uniqR', caption: '參考這張' }, inTopic(THREAD)))
    expect(herdr.prompts[0]!.pane).toBe(ROLE)
    expect(herdr.prompts[0]!.text).toContain('參考這張\n附件（已下載到本機，用 Read 讀）：')
  })

  test('a topic with no tab of its name still goes to the coordinator', async () => {
    await roleSetup()
    await h.receive(dmText(ALICE, 'hello', inTopic(THREAD + 1)))
    expect(herdr.prompts).toHaveLength(0)
    expect(h.channel()).toHaveLength(1)
    expect(h.channel()[0]!.meta.topic).toBe('研究')
  })

  function sleepRecords(records: Record<string, unknown>): string {
    const file = join(mkdtempSync(join(tmpdir(), 'closed-role-')), 'herdr-closed.json')
    writeFileSync(file, JSON.stringify(records))
    process.env.HERDR_CLOSED_FILE = file
    return file
  }

  test('a sleeping role pane is woken by a message in its topic, then gets the message', async () => {
    await roleSetup()
    let asleep = true
    const base = herdr.listAgents.bind(herdr)
    herdr.listAgents = async () => {
      const j = JSON.parse(await base())
      if (asleep) j.result.agents = j.result.agents.filter((a: { pane_id: string }) => a.pane_id !== ROLE)
      return JSON.stringify(j)
    }
    const file = sleepRecords({ '超級團隊:PM': { kind: 'role', chat: Number(CHAT), topic: 'PM', pane: 'w82:pOLD' } })
    const reopened: string[] = []
    herdr.reopenClosed = async (key: string) => {
      reopened.push(key)
      writeFileSync(file, '{}')
      asleep = false
    }
    try {
      await Promise.all([
        h.receive(dmText(ALICE, '醒醒', inTopic(THREAD))),
        h.receive(dmText(ALICE, '第二則', inTopic(THREAD))),
      ])
    } finally {
      delete process.env.HERDR_CLOSED_FILE
    }
    expect(reopened).toEqual(['超級團隊:PM']) // two messages, one wake
    expect(herdr.prompts.map(p => p.pane)).toEqual([ROLE, ROLE])
    expect(sentTexts().filter(t => t.includes('正在喚醒「PM」'))).toHaveLength(1)
    expect(h.channel()).toHaveLength(0)
  })

  test('a role pane being put to sleep right now is woken instead of typed into', async () => {
    await roleSetup()
    const file = sleepRecords({ '超級團隊:PM': { kind: 'role', chat: CHAT, topic: 'PM', pane: ROLE, closing: true } })
    const reopened: string[] = []
    herdr.reopenClosed = async (key: string) => {
      reopened.push(key)
      writeFileSync(file, '{}')
    }
    try {
      await h.receive(dmText(ALICE, '在嗎', inTopic(THREAD)))
    } finally {
      delete process.env.HERDR_CLOSED_FILE
    }
    expect(reopened).toEqual(['超級團隊:PM'])
    expect(herdr.prompts.map(p => p.pane)).toEqual([ROLE])
  })

  test('waking a role pane fails → warning in the topic, nothing typed', async () => {
    await roleSetup()
    const base = herdr.listAgents.bind(herdr)
    herdr.listAgents = async () => {
      const j = JSON.parse(await base())
      j.result.agents = j.result.agents.filter((a: { pane_id: string }) => a.pane_id !== ROLE)
      return JSON.stringify(j)
    }
    sleepRecords({ '超級團隊:PM': { kind: 'role', chat: CHAT, topic: 'PM', pane: 'w82:pOLD' } })
    herdr.reopenClosed = async () => { throw new Error('沒有準備好') }
    try {
      await h.receive(dmText(ALICE, '在嗎', inTopic(THREAD)))
    } finally {
      delete process.env.HERDR_CLOSED_FILE
    }
    expect(herdr.prompts).toHaveLength(0)
    expect(sentTexts().at(-1)).toContain('叫不醒「PM」')
  })

  function roleWatch(): string {
    const file = join(mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'tb-role-')), 'pane-events.jsonl')
    watchers.push(startPaneEventWatcher(h.pc, { eventsFile: file, watch: false, pollMs: 0, ready: Promise.resolve() }))
    return file
  }
  function roleEv(type: PaneEvent['type'], pane: string, tab: string, extra: Record<string, unknown> = {}): PaneEvent {
    return { id: newEventId(), ts: formatTimestamp(), type, pane, ws: '超級團隊', tab, summary: `${type} 內容`, ...extra } as PaneEvent
  }

  test("a role pane's say / complete go straight to its topic, not the coordinator", async () => {
    await roleSetup()
    const file = roleWatch()
    appendEvent(roleEv('say', ROLE, 'PM'), file)
    appendEvent(roleEv('complete', ROLE, 'PM', { complete: { changed_files: [], verification: 'ok', residual_risk: '無' } }), file)
    await watchers.at(-1)!.drain()
    const sent = h.fake.callsOf('sendMessage').slice(-2)
    expect(sent.map(p => p.text)).toEqual(['say 內容', expect.stringContaining('✅ 完工：complete 內容')])
    for (const p of sent) expect(p.message_thread_id).toBe(THREAD)
    expect(h.channel()).toHaveLength(0)
  })

  test("a role pane's block choices become buttons; the answer goes back to the role pane", async () => {
    await roleSetup()
    const file = roleWatch()
    appendEvent(roleEv('block', ROLE, 'PM', { block: { kind: 'needs_input', question: '要拆嗎？', choices: ['拆', '留'], recommended: 0 } }), file)
    await watchers.at(-1)!.drain()
    const askMsg = h.fake.lastCall('sendMessage')!
    expect(askMsg.text).toContain('1. 拆（推薦）')
    expect(askMsg.message_thread_id).toBe(THREAD)
    const data = askMsg.reply_markup.inline_keyboard[0][1].callback_data as string
    await h.receive(callbackQuery(ALICE, data, { message_id: askMsg.message_id ?? 1, chat_id: ALICE.id }))
    expect(herdr.prompts).toHaveLength(1)
    expect(herdr.prompts[0]!.pane).toBe(ROLE)
    expect(herdr.prompts[0]!.text).toStartWith('（使用者在 Telegram 回答你的問題）')
    expect(herdr.prompts[0]!.text).toContain('答案：2. 留')
    expect(h.channel()).toHaveLength(0)
  })

  test('the coordinator, panes of other workspaces and tabs with no topic still report to the coordinator', async () => {
    await roleSetup()
    const file = roleWatch()
    appendEvent(roleEv('say', COORD, 'PM'), file)
    appendEvent(roleEv('say', 'w99:p1', 'PM'), file)
    appendEvent(roleEv('say', ROLE, '設計師'), file)
    await watchers.at(-1)!.drain()
    expect(h.channel()).toHaveLength(3)
    expect(h.channel().every(n => n.meta.source === 'pane')).toBe(true)
  })
})
