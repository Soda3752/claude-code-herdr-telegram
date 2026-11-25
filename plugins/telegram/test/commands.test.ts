/**
 * DEMO-601: Telegram slash commands acting on the coordinator's own pane.
 *
 * Every test swaps pc.herdr for FakeHerdr right after createHarness(), so no
 * test can reach the real `herdr` binary (and createHerdrCli refuses to run
 * under the test preload anyway — see the "test guard" test below).
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'
import { callbackQuery, dmText, groupText } from './updates.ts'
import type { HerdrClient } from '../src/commands/herdr.ts'
import { HANDOFF_DOC, handoffReadPrompt, handoffWritePrompt, lastHandoff, setConfirmDeps } from '../src/commands/confirm.ts'
import { registerCommandMenu } from '../src/commands/index.ts'
import { usageBar } from '../src/commands/statusline.ts'

type HerdrCall =
  | { op: 'sendKeys'; pane: string; keys: string[] }
  | { op: 'sendText'; pane: string; text: string }
  | { op: 'readPane'; pane: string; lines: number }

class FakeHerdr implements HerdrClient {
  calls: HerdrCall[] = []
  screen = ''
  failWith: string | null = null
  async sendKeys(pane: string, keys: string[]) { this.check(); this.calls.push({ op: 'sendKeys', pane, keys }) }
  async sendText(pane: string, text: string) { this.check(); this.calls.push({ op: 'sendText', pane, text }) }
  async readPane(pane: string, lines: number) { this.check(); this.calls.push({ op: 'readPane', pane, lines }); return this.screen }
  agentsJson = '{"result":{"agents":[]}}'
  workspacesJson = '{"result":{"workspaces":[]}}'
  async listAgents() { this.check(); return this.agentsJson }
  async listWorkspaces() { this.check(); return this.workspacesJson }
  async prompt(pane: string, text: string) { this.check(); this.calls.push({ op: 'sendText', pane, text }) }
  /** Writes into the pane (reads excluded). */
  get writes() { return this.calls.filter(c => c.op !== 'readPane') }
  private check() { if (this.failWith) throw new Error(this.failWith) }
}

const PANE = 'w5:p2'
const CHAT = String(ALICE.id)
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')

let h: Harness
afterEach(async () => { await h?.close() })

async function setup(opts: { pane?: string | null; access?: Record<string, unknown> } = {}) {
  h = await createHarness({ access: { allowFrom: [CHAT], ...opts.access } })
  const herdr = new FakeHerdr()
  h.pc.herdr = herdr
  h.pc.herdrPaneId = opts.pane === null ? undefined : (opts.pane ?? PANE)
  return herdr
}

const lastText = () => h.fake.lastCall('sendMessage')!.text as string

/** Slash command typed into the pane = text then Enter, on our pane only. */
function typed(text: string): HerdrCall[] {
  return [
    { op: 'sendText', pane: PANE, text },
    { op: 'sendKeys', pane: PANE, keys: ['enter'] },
  ]
}

describe('commands: each command hits our pane with the right keys', () => {
  test('/compact types /compact + Enter', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/compact'))
    expect(herdr.calls).toEqual(typed('/compact'))
    expect(lastText()).toBe('✅ 已送出 /compact')
    expect(h.channel()).toHaveLength(0) // intercepted, not forwarded to Claude
  })

  test('/stop presses Esc only', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/stop'))
    expect(herdr.calls).toEqual([{ op: 'sendKeys', pane: PANE, keys: ['esc'] }])
    expect(lastText()).toBe('✅ 已按下 Esc')
    expect(h.channel()).toHaveLength(0)
  })

  test('/model with a name switches directly', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model sonnet'))
    expect(herdr.calls).toEqual(typed('/model sonnet'))
    expect(lastText()).toBe('✅ 已送出 /model sonnet')
  })

  test('/model accepts a full model id', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model claude-opus-5-5[1m]'))
    expect(herdr.calls).toEqual(typed('/model claude-opus-5-5[1m]'))
  })

  test('/effort with a level switches directly (case-insensitive)', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/effort HIGH'))
    expect(herdr.calls).toEqual(typed('/effort high'))
  })

  test('/effort with an unknown level sends nothing', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/effort turbo'))
    expect(herdr.calls).toEqual([])
    expect(lastText()).toStartWith('❌ 不支援的思考程度「turbo」')
  })

  test('/model refuses arguments that could inject extra input', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model opus; rm -rf ~'))
    await h.receive(dmText(ALICE, '/model opus\n/clear'))
    expect(herdr.calls).toEqual([])
    expect(h.fake.callsOf('sendMessage').every(p => String(p.text).startsWith('❌'))).toBe(true)
  })

  test('/model@botname form also works', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, `/model@${h.pc.state.botUsername} haiku`))
    expect(herdr.calls).toEqual(typed('/model haiku'))
  })
})

describe('commands: buttons', () => {
  test('/model without a name shows model buttons and types nothing', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model'))
    expect(herdr.calls).toEqual([])
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.text).toBe('選擇模型：')
    const data = sent.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)
    expect(data).toEqual(['cmd:model:default', 'cmd:model:opus', 'cmd:model:sonnet', 'cmd:model:haiku', 'cmd:model:fable'])
  })

  test('pressing a model button switches and rewrites the message', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model'))
    const msgId = 5000 // first sendMessage id from FakeTelegram
    await h.receive(callbackQuery(ALICE, 'cmd:model:opus', { message_id: msgId, chat_id: ALICE.id, text: '選擇模型：' }))
    expect(herdr.calls).toEqual(typed('/model opus'))
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '已切換：opus' })
    const edit = h.fake.lastCall('editMessageText')!
    expect(edit).toMatchObject({ chat_id: ALICE.id, message_id: msgId, text: '✅ 已送出 /model opus' })
    expect(edit.reply_markup).toBeUndefined() // keyboard removed
  })

  test('/effort without a level shows the five levels; pressing one switches', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/effort'))
    const data = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)
    expect(data).toEqual(['cmd:effort:low', 'cmd:effort:medium', 'cmd:effort:high', 'cmd:effort:xhigh', 'cmd:effort:max'])
    await h.receive(callbackQuery(ALICE, 'cmd:effort:xhigh', { message_id: 5000, chat_id: ALICE.id }))
    expect(herdr.calls).toEqual(typed('/effort xhigh'))
  })

  test('a forged button value outside the choices types nothing', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:model:opus\n/clear', { message_id: 5000, chat_id: ALICE.id }))
    expect(herdr.calls).toEqual([])
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '這個選項已失效' })
  })

  test('stranger pressing a command button: nothing typed, told not authorized', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(MALLORY, 'cmd:model:opus', { message_id: 5000, chat_id: ALICE.id }))
    expect(herdr.calls).toEqual([])
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '沒有權限。' })
    expect(h.fake.callsOf('editMessageText')).toHaveLength(0)
  })

  test('presser is re-checked on press: removed from allowlist after the buttons were sent', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/model'))
    const access = h.readAccess()
    access.allowFrom = []
    h.pc.access.saveAccess(access)
    await h.receive(callbackQuery(ALICE, 'cmd:model:opus', { message_id: 5000, chat_id: ALICE.id }))
    expect(herdr.calls).toEqual([])
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '沒有權限。' })
  })

  // permissions.ts answers every unknown callback_data without calling next(),
  // so the cmd: handler must be registered before it (it lives in
  // registerCommands, which plugin.ts runs before registerPermissionCallbacks).
  test('a cmd: press is received by the command handler, answered exactly once', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:effort:low', { message_id: 5000, chat_id: ALICE.id }))
    expect(herdr.calls).toEqual(typed('/effort low'))
    expect(h.fake.callsOf('answerCallbackQuery')).toEqual([
      expect.objectContaining({ text: '已切換：low' }),
    ])
  })

  test('cmd: buttons do not reach the permission handler, perm: buttons still do', async () => {
    await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:model:opus', { message_id: 5000, chat_id: ALICE.id }))
    expect(h.permissions()).toHaveLength(0)
    await h.receive(callbackQuery(ALICE, 'perm:allow:abcde', { message_id: 5001, chat_id: ALICE.id, text: 'perm' }))
    expect(h.permissions()).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
  })
})

describe('commands: /status reads the status line', () => {
  test('usage bar turns yellow from 50% and red from 80%', () => {
    expect(usageBar(20)).toBe('🟩🟩⬜⬜⬜⬜⬜⬜⬜⬜')
    expect(usageBar(50)).toBe('🟨🟨🟨🟨🟨⬜⬜⬜⬜⬜')
    expect(usageBar(80)).toBe('🟥🟥🟥🟥🟥🟥🟥🟥⬜⬜')
    expect(usageBar(100)).toBe('🟥🟥🟥🟥🟥🟥🟥🟥🟥🟥')
  })

  test('parses model, context usage, effort and "working" from a real Claude Code status line', async () => {
    const herdr = await setup()
    herdr.screen = fixture('statusline-real.txt')
    await h.receive(dmText(ALICE, '/status'))
    expect(herdr.calls).toEqual([{ op: 'readPane', pane: PANE, lines: 15 }])
    expect(lastText()).toBe([
      '🤖 Opus 5.5 · 思考 medium',
      '',
      '🧠 上下文　12%　· 120k / 1.0M',
      '🟩⬜⬜⬜⬜⬜⬜⬜⬜⬜',
      '',
      '🔋 會話用量　16%　· 3 小時 10 分後重置',
      '🟩🟩⬜⬜⬜⬜⬜⬜⬜⬜',
      '',
      '📅 週用量　3%',
      '⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜',
      '',
      '⏳ 工作中（Doodling… (45s · ↓ 3.6k tokens)）',
    ].join('\n'))
    expect(h.channel()).toHaveLength(0)
  })

  test('no spinner line → idle, no activity row', async () => {
    const herdr = await setup()
    herdr.screen = fixture('statusline-idle.txt')
    await h.receive(dmText(ALICE, '/status'))
    expect(lastText()).not.toContain('閒置')
    expect(lastText()).not.toContain('工作中')
    expect(lastText()).toContain('🤖 Opus 5.5')
  })

  test('unparseable screen → raw bottom lines, not an error', async () => {
    const herdr = await setup()
    herdr.screen = fixture('statusline-shell.txt')
    await h.receive(dmText(ALICE, '/status'))
    const text = lastText()
    expect(text).toStartWith(`總管（${PANE}）的狀態列讀不懂，以下是畫面底部：`)
    expect(text).toContain('user@mac Agents % ls')
    expect(text).not.toContain('❌')
  })

  test('/status sends no keys into the pane', async () => {
    const herdr = await setup()
    herdr.screen = fixture('statusline-real.txt')
    await h.receive(dmText(ALICE, '/status'))
    expect(herdr.writes).toEqual([])
  })
})

describe('commands: who may run them', () => {
  test('stranger: nothing typed, original pairing reply unchanged', async () => {
    const herdr = await setup()
    for (const cmd of ['/model opus', '/effort high', '/compact', '/stop', '/status', '/new', '/restart']) {
      await h.receive(dmText(MALLORY, cmd))
    }
    expect(herdr.calls).toEqual([])
    const texts = h.fake.callsOf('sendMessage').map(p => String(p.text))
    // /status keeps the old pairing-state reply; the rest fall through to the
    // gate, which (pairing policy) answers with a pairing code like any DM.
    expect(texts.some(t => t.startsWith('Pairing required') || t.startsWith('Still pending'))).toBe(true)
    expect(texts.every(t => !t.startsWith('✅') && !t.startsWith('總管') && !t.includes('下一版'))).toBe(true)
    expect(h.channel()).toHaveLength(0)
  })

  test('stranger under allowlist policy: completely silent', async () => {
    const herdr = await setup({ access: { dmPolicy: 'allowlist' } })
    await h.receive(dmText(MALLORY, '/stop'))
    await h.receive(dmText(MALLORY, '/status'))
    expect(herdr.calls).toEqual([])
    expect(h.fake.calls).toHaveLength(0)
  })

  test('allowlisted user in a configured group: executed, answered in the same topic', async () => {
    const GROUP = -100123
    const herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: true, allowFrom: [] } } } })
    await h.receive(groupText(GROUP, ALICE, '/stop', {
      entities: [{ type: 'bot_command', offset: 0, length: 5 }],
      message_thread_id: 24,
      is_topic_message: true,
    }))
    expect(herdr.calls).toEqual([{ op: 'sendKeys', pane: PANE, keys: ['esc'] }])
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.chat_id).toBe(GROUP)
    expect(sent.message_thread_id).toBe(24)
    expect(h.channel()).toHaveLength(0)
  })

  test('role topic (no binding, same-name tab in our workspace): /status and /stop act on the role pane', async () => {
    const GROUP = -100123
    const ROLE = 'w5:p9'
    const herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: true, allowFrom: [] } } } })
    writeFileSync(join(h.paths.STATE_DIR, 'topics.json'), JSON.stringify({ chats: { [String(GROUP)]: { 'APP專案PM': { thread_id: 25, created_at: '2026-10-18T07:10:24.792Z' } } } }))
    Object.assign(herdr, {
      async listTabs(ws: string) { return JSON.stringify({ result: { tabs: ws === 'w5' ? [{ tab_id: 'w5:t9', label: 'APP專案PM' }] : [] } }) },
    })
    herdr.agentsJson = JSON.stringify({ result: { agents: [{ pane_id: PANE, tab_id: 'w5:t1' }, { pane_id: ROLE, tab_id: 'w5:t9' }] } })
    herdr.screen = fixture('statusline-idle.txt')
    const inTopic = (text: string) => groupText(GROUP, ALICE, text, {
      entities: [{ type: 'bot_command', offset: 0, length: text.length }],
      message_thread_id: 25,
      is_topic_message: true,
    })

    await h.receive(inTopic('/status'))
    expect(herdr.calls).toEqual([{ op: 'readPane', pane: ROLE, lines: 15 }])
    herdr.calls = []
    await h.receive(inTopic('/stop'))
    expect(herdr.calls).toEqual([{ op: 'sendKeys', pane: ROLE, keys: ['esc'] }])
    herdr.calls = []
    await h.receive(inTopic('/restart'))
    expect(herdr.writes).toEqual([]) // coordinator-only, refused in a role topic
  })

  test('group: stranger, unknown group, or group allowFrom excluding the sender — not executed', async () => {
    const GROUP = -100123
    const stop = { entities: [{ type: 'bot_command', offset: 0, length: 5 }] }
    let herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: false, allowFrom: [] } } } })
    await h.receive(groupText(GROUP, MALLORY, '/stop', stop))
    await h.receive(groupText(-100999, ALICE, '/stop', stop))
    expect(herdr.calls).toEqual([])
    await h.close()
    herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: false, allowFrom: ['222'] } } } })
    await h.receive(groupText(GROUP, ALICE, '/stop', stop))
    expect(herdr.calls).toEqual([])
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
  })

  test('group: /help lists the coordinator commands for allowlisted senders', async () => {
    const GROUP = -100123
    await setup({ access: { groups: { [String(GROUP)]: { requireMention: true, allowFrom: [] } } } })
    await h.receive(groupText(GROUP, ALICE, '/help', { entities: [{ type: 'bot_command', offset: 0, length: 5 }] }))
    expect(lastText()).toContain('/panes')
    expect(lastText()).not.toContain('/keyboard')
  })

  test('no HERDR_PANE_ID: replies "not in a Herdr pane" and sends nothing', async () => {
    const herdr = await setup({ pane: null })
    for (const cmd of ['/compact', '/stop', '/model opus', '/status']) {
      await h.receive(dmText(ALICE, cmd))
    }
    expect(herdr.calls).toEqual([])
    const texts = h.fake.callsOf('sendMessage').map(p => p.text)
    expect(texts).toEqual(Array(4).fill('不在 Herdr pane 裡，無法執行。'))
  })

  test('herdr failure is reported to the chat', async () => {
    const herdr = await setup()
    herdr.failWith = 'pane w5:p2 not found'
    await h.receive(dmText(ALICE, '/compact'))
    expect(lastText()).toBe('❌ /compact 執行失敗：pane w5:p2 not found')
  })

  test('test guard: the real herdr CLI refuses to run under bun test', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } }) // pc.herdr left as the real CLI client
    h.pc.herdrPaneId = 'w0:p0-never-used'
    await h.receive(dmText(ALICE, '/stop'))
    expect(lastText()).toBe('❌ /stop 執行失敗：test guard: real herdr call blocked: herdr agent send-keys')
  })
})

describe('commands: /panes', () => {
  const AGENTS = JSON.stringify({ result: { agents: [
    { pane_id: 'w2X:p8', workspace_id: 'w2X', agent_status: 'idle', terminal_title_stripped: '賣場頁面 Bug 修正' },
    { pane_id: 'w8D:p1', workspace_id: 'w8D', agent_status: 'blocked', name: 'ios-gap' },
    { pane_id: 'w82:p7', workspace_id: 'w82', agent_status: 'working', terminal_title_stripped: '總管' },
  ] } })
  const WORKSPACES = JSON.stringify({ result: { workspaces: [
    { workspace_id: 'w2X', label: 'my-app' },
    { workspace_id: 'w82', label: 'Agents' },
  ] } })

  test('lists every pane, blocked first, with workspace label and status; never writes', async () => {
    const herdr = await setup()
    herdr.agentsJson = AGENTS
    herdr.workspacesJson = WORKSPACES
    await h.receive(dmText(ALICE, '/panes'))
    expect(lastText()).toBe([
      '共 3 個 pane：等你決定 1、工作中 1、閒置 1',
      '圖例：⚠️ 等你決定　⏳ 工作中　✅ 已完成　💤 閒置',
      '',
      '⚠️ w8D · ios-gap（w8D:p1）等你決定',
      '⏳ Agents（w82:p7）工作中',
      '　└ 總管',
      '💤 my-app（w2X:p8）閒置',
      '　└ 賣場頁面 Bug 修正',
    ].join('\n'))
    expect(herdr.writes).toEqual([])
  })

  test('works without HERDR_PANE_ID', async () => {
    await setup({ pane: null })
    await h.receive(dmText(ALICE, '/panes'))
    expect(lastText()).toBe('目前沒有任何 agent pane。')
  })
})

describe('commands: status card buttons', () => {
  const MENU_DATA = [['cmd:tap:menu']]
  const EXPANDED_DATA = [
    ['cmd:tap:status', 'cmd:tap:panes'],
    ['cmd:tap:stop', 'cmd:tap:compact'],
    ['cmd:tap:handoff', 'cmd:tap:clear'],
    ['cmd:tap:fold'],
  ]
  const CARD = { message_id: 5000, chat_id: ALICE.id }
  const markupData = (call: any) => call.reply_markup.inline_keyboard.map((row: any[]) => row.map(b => b.callback_data))

  test('/status carries one folded Menu button', async () => {
    const herdr = await setup()
    herdr.screen = fixture('statusline-idle.txt')
    await h.receive(dmText(ALICE, '/status'))
    const kb = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard
    expect(kb.map((row: any[]) => row.map(b => b.callback_data))).toEqual(MENU_DATA)
    expect(kb.map((row: any[]) => row.map(b => b.text))).toEqual([['☰ Menu']])
  })

  test('Menu unfolds the buttons in place, without /new or /restart; 收合 folds them back', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:menu', CARD))
    const open = h.fake.lastCall('editMessageReplyMarkup')!
    expect(open.message_id).toBe(5000)
    expect(markupData(open)).toEqual(EXPANDED_DATA)
    expect(open.reply_markup.inline_keyboard.flat().map((b: any) => b.text))
      .toEqual(['📊 狀態', '🗂 pane 清單', '⏹ 中斷', '🗜 壓縮', '🔁 交接', '🧹 清空', '▲ 收合'])

    await h.receive(callbackQuery(ALICE, 'cmd:tap:fold', CARD))
    expect(markupData(h.fake.lastCall('editMessageReplyMarkup')!)).toEqual(MENU_DATA)
    expect(herdr.calls).toEqual([])
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
  })

  test('pressing /stop folds the card, then presses Esc as if typed', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:stop', CARD))
    expect(herdr.calls).toEqual([{ op: 'sendKeys', pane: PANE, keys: ['esc'] }])
    expect(lastText()).toBe('✅ 已按下 Esc')
    expect(markupData(h.fake.lastCall('editMessageReplyMarkup')!)).toEqual(MENU_DATA)
    expect(h.fake.callsOf('answerCallbackQuery')).toHaveLength(1)
  })

  test('pressing /compact types /compact + Enter', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:compact', CARD))
    expect(herdr.calls).toEqual(typed('/compact'))
  })

  test('pressing /handoff asks first; ✅ writes the doc, waits, /clear, then rereads it', async () => {
    const herdr = await setup()
    const cwd = mkdtempSync(join(tmpdir(), 'handoff-'))
    const doc = join(cwd, HANDOFF_DOC)
    herdr.agentsJson = JSON.stringify({ result: { agents: [{ pane_id: PANE, cwd, agent_status: 'idle' }] } })
    const prompts: string[] = []
    herdr.prompt = async (_pane: string, text: string) => {
      prompts.push(text)
      herdr.calls.push({ op: 'sendText', pane: PANE, text })
      if (text.includes('寫成交接文件')) writeFileSync(doc, '# 交接')
    }
    setConfirmDeps(h.pc, { sleep: async () => {} })

    await h.receive(callbackQuery(ALICE, 'cmd:tap:handoff', CARD))
    expect(lastText()).toContain('確定要交接嗎？')
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[0].callback_data
    expect(ok).toMatch(/^cmd:handoff:[0-9a-f]{8}:ok$/)
    expect(herdr.writes).toEqual([])

    await h.receive(callbackQuery(ALICE, ok, { message_id: 5001, chat_id: ALICE.id }))
    await lastHandoff(h.pc)
    expect(herdr.writes).toEqual([
      { op: 'sendText', pane: PANE, text: handoffWritePrompt(doc) },
      ...typed('/clear'),
      { op: 'sendText', pane: PANE, text: handoffReadPrompt(doc) },
    ])
    expect(existsSync(doc)).toBe(true)
    expect(lastText()).toBe(`✅ /handoff 完成：已清空對話，總管正在重讀 ${doc}。`)
  })

  test('/handoff never clears when the doc is not written in time', async () => {
    const herdr = await setup()
    const cwd = mkdtempSync(join(tmpdir(), 'handoff-'))
    herdr.agentsJson = JSON.stringify({ result: { agents: [{ pane_id: PANE, cwd, agent_status: 'idle' }] } })
    let t = 0
    setConfirmDeps(h.pc, { sleep: async () => {}, now: () => (t += 60_000) })

    await h.receive(callbackQuery(ALICE, 'cmd:tap:handoff', CARD))
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[0].callback_data
    await h.receive(callbackQuery(ALICE, ok, { message_id: 5001, chat_id: ALICE.id }))
    await lastHandoff(h.pc)
    expect(herdr.writes.map((c: any) => c.text)).toEqual([handoffWritePrompt(join(cwd, HANDOFF_DOC))])
    expect(lastText()).toContain('❌ /handoff 沒有完成')
    expect(lastText()).toContain('對話沒有清空')
  })

  test('/handoff stops before typing anything when the pane cwd is unknown', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:handoff', CARD))
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[0].callback_data
    await h.receive(callbackQuery(ALICE, ok, { message_id: 5001, chat_id: ALICE.id }))
    await lastHandoff(h.pc)
    expect(herdr.writes).toEqual([])
    expect(lastText()).toContain('找不到 pane w5:p2 的工作目錄')
  })

  test('/handoff ❌ cancels without typing anything', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:handoff', CARD))
    const no = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[1].callback_data
    await h.receive(callbackQuery(ALICE, no, { message_id: 5001, chat_id: ALICE.id }))
    expect(herdr.calls.filter((c: any) => c.op !== 'readPane')).toEqual([])
    expect(h.fake.lastCall('editMessageText')!.text).toContain('已取消 /handoff')
  })

  test('pressing /clear asks first; ✅ types /clear', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:clear', CARD))
    expect(lastText()).toContain('確定要清空對話嗎？')
    const ok = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[0].callback_data
    expect(ok).toMatch(/^cmd:clear:[0-9a-f]{8}:ok$/)
    expect(herdr.calls.filter((c: any) => c.op !== 'readPane')).toEqual([])

    await h.receive(callbackQuery(ALICE, ok, { message_id: 5001, chat_id: ALICE.id }))
    expect(herdr.calls.filter((c: any) => c.op !== 'readPane')).toEqual(typed('/clear'))
    expect(h.fake.lastCall('editMessageText')!.text).toBe('✅ 已送出 /clear，總管的對話已清空。')
  })

  test('/clear ❌ cancels without typing anything', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:clear', CARD))
    const no = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()[1].callback_data
    await h.receive(callbackQuery(ALICE, no, { message_id: 5001, chat_id: ALICE.id }))
    expect(herdr.calls.filter((c: any) => c.op !== 'readPane')).toEqual([])
    expect(h.fake.lastCall('editMessageText')!.text).toContain('已取消 /clear')
  })

  test('typed /clear also asks first', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/clear'))
    expect(lastText()).toContain('確定要清空對話嗎？')
    expect(herdr.calls.filter((c: any) => c.op !== 'readPane')).toEqual([])
  })

  test('/handoff is button-only: not a typed command, not in /help', async () => {
    const herdr = await setup()
    await h.receive(dmText(ALICE, '/handoff'))
    expect(herdr.calls).toEqual([])
    await h.receive(dmText(ALICE, '/help'))
    expect(lastText()).not.toContain('/handoff')
  })

  test('a stranger pressing a card button does nothing', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(MALLORY, 'cmd:tap:stop', { message_id: 5000, chat_id: MALLORY.id }))
    await h.receive(callbackQuery(MALLORY, 'cmd:tap:menu', { message_id: 5000, chat_id: MALLORY.id }))
    expect(herdr.calls).toEqual([])
    expect(h.fake.callsOf('editMessageReplyMarkup')).toHaveLength(0)
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '沒有權限。' })
  })

  describe('in a group', () => {
    const GROUP = -100777
    const GROUP_CARD = { message_id: 5000, chat_id: GROUP, chat_type: 'supergroup' as const }

    test('a group member off the global allowlist is refused by default', async () => {
      const herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: false, allowFrom: [] } } } })
      await h.receive(callbackQuery(MALLORY, 'cmd:tap:menu', GROUP_CARD))
      expect(h.fake.callsOf('editMessageReplyMarkup')).toHaveLength(0)
      expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '沒有權限。' })
      expect(herdr.calls).toEqual([])
    })

    test('membersCanUseCommands lets any group member open Menu and press buttons', async () => {
      const herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: false, allowFrom: [], membersCanUseCommands: true } } } })
      await h.receive(callbackQuery(MALLORY, 'cmd:tap:menu', GROUP_CARD))
      expect(markupData(h.fake.lastCall('editMessageReplyMarkup')!)).toEqual(EXPANDED_DATA)
      await h.receive(callbackQuery(MALLORY, 'cmd:tap:stop', GROUP_CARD))
      expect(herdr.calls).toEqual([{ op: 'sendKeys', pane: PANE, keys: ['esc'] }])
    })

    test('membersCanUseCommands still honours the group allowFrom', async () => {
      const herdr = await setup({ access: { groups: { [String(GROUP)]: { requireMention: false, allowFrom: [CHAT], membersCanUseCommands: true } } } })
      await h.receive(callbackQuery(MALLORY, 'cmd:tap:stop', GROUP_CARD))
      expect(herdr.calls).toEqual([])
      expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '沒有權限。' })
    })

    test('a stranger in an unconfigured group is refused even with the flag elsewhere', async () => {
      const herdr = await setup({ access: { groups: { '-100888': { requireMention: false, allowFrom: [], membersCanUseCommands: true } } } })
      await h.receive(callbackQuery(MALLORY, 'cmd:tap:stop', GROUP_CARD))
      expect(herdr.calls).toEqual([])
    })
  })

  test('a forged tap outside the card buttons runs nothing', async () => {
    const herdr = await setup()
    await h.receive(callbackQuery(ALICE, 'cmd:tap:restart', CARD))
    await h.receive(callbackQuery(ALICE, 'cmd:tap:new', CARD))
    expect(herdr.calls).toEqual([])
    expect(h.fake.lastCall('answerCallbackQuery')).toMatchObject({ text: '這個按鈕已失效。' })
  })

  test('/keyboard is gone', async () => {
    await setup()
    await h.receive(dmText(ALICE, '/help'))
    expect(lastText()).not.toContain('/keyboard')
  })
})

describe('commands: /help', () => {
  test('allowlisted user sees the coordinator commands', async () => {
    await setup()
    await h.receive(dmText(ALICE, '/help'))
    const text = lastText()
    for (const c of ['/status', '/panes', '/model [名稱]', '/effort [程度]', '/compact', '/stop', '/new', '/restart']) {
      expect(text).toContain(c)
    }
    expect(text).toContain('總管指令')
  })

  test('stranger gets the original help text only', async () => {
    await setup()
    await h.receive(dmText(MALLORY, '/help'))
    expect(lastText()).not.toContain('總管指令')
    expect(lastText()).toEndWith('/status — check your pairing state')
  })
})

describe('commands: startup menu (setMyCommands)', () => {
  test('registers all nine commands + help, per allowlisted DM and configured group, in Traditional Chinese', async () => {
    await setup({ access: { allowFrom: [CHAT, '222'], groups: { '-100123': { requireMention: true, allowFrom: [] } } } })
    await registerCommandMenu(h.pc)
    const calls = h.fake.callsOf('setMyCommands')
    expect(calls.map(c => c.scope)).toEqual([
      { type: 'chat', chat_id: ALICE.id },
      { type: 'chat', chat_id: 222 },
      { type: 'chat', chat_id: -100123 },
    ])
    const names = calls[0]!.commands.map((c: any) => c.command)
    expect(names).toEqual(['status', 'panes', 'model', 'effort', 'compact', 'stop', 'new', 'clear', 'restart', 'help'])
    for (const c of calls[0]!.commands) expect(c.description).toMatch(/[一-鿿]/)
  })

  test('a failing setMyCommands is logged, not thrown', async () => {
    await setup()
    h.fake.failNext('setMyCommands', 'network')
    await registerCommandMenu(h.pc)
    expect(h.logs.some(l => l.includes('setMyCommands for') && l.includes('failed'))).toBe(true)
  })

  test('server.ts main() calls registerCommandMenu at startup', () => {
    // main() must never run under test; check the wiring statically.
    const src = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')
    const mainBody = src.slice(src.indexOf('export async function main()'))
    expect(mainBody).toContain('void registerCommandMenu(pc)')
  })
})

describe('confirmSubmitted', () => {
  const { confirmSubmitted } = require('../src/commands/herdr.ts') as typeof import('../src/commands/herdr.ts')
  const noSleep = async () => {}
  const box = (line: string) => `⏺ 上一則回覆\n─────\n${line}\n─────\n  模型: Opus`

  test('presses Enter while the pasted prompt is stuck in the input box', async () => {
    const h = new FakeHerdr()
    const screens = [box('❯ [Pasted text #1 +3 lines]'), box('❯ ')]
    h.readPane = async () => screens.shift() ?? box('❯ ')
    expect(await confirmSubmitted(h, 'w1:p1', noSleep)).toBe(1)
    expect(h.calls).toEqual([{ op: 'sendKeys', pane: 'w1:p1', keys: ['enter'] }])
  })

  test('does nothing when the prompt was submitted', async () => {
    const h = new FakeHerdr()
    h.screen = `❯ [Pasted text #1 +3 lines]\n⏺ 處理中\n${box('❯ ')}`
    expect(await confirmSubmitted(h, 'w1:p1', noSleep)).toBe(0)
    expect(h.calls.filter(c => c.op === 'sendKeys')).toEqual([])
  })

  test('expanded prompt (first line on the ❯ line, e.g. after an idle compaction) also counts as stuck', async () => {
    const h = new FakeHerdr()
    const text = '[Telegram·37355bc1] 「Soda」在 topic「Soda 窗口」說：\n第二張\n附件：/tmp/a.jpg'
    const screens = [box('❯ [Telegram·37355bc1] 「Soda」在 topic「Soda 窗口」說：\n  第二張'), box('❯ ')]
    h.readPane = async () => screens.shift() ?? box('❯ ')
    expect(await confirmSubmitted(h, 'w1:p1', noSleep, text)).toBe(1)
  })

  test('text that shows up late in the input box is still caught (one clean look is not enough)', async () => {
    const h = new FakeHerdr()
    const screens = [box('❯ '), box('❯ [Pasted text #1 +3 lines]'), box('❯ ')]
    h.readPane = async () => screens.shift() ?? box('❯ ')
    expect(await confirmSubmitted(h, 'w1:p1', noSleep)).toBe(1)
  })

  test('the same text earlier in the history does not count: only the last ❯ line is the input box', async () => {
    const h = new FakeHerdr()
    const text = '[Telegram·1] 你好\n第二行'
    h.screen = `❯ [Telegram·1] 你好\n  第二行\n⏺ 處理中\n${box('❯ ')}`
    expect(await confirmSubmitted(h, 'w1:p1', noSleep, text)).toBe(0)
  })

  test('photo prompt that shows up late is caught even after two empty looks (agent still idle)', async () => {
    const h = new FakeHerdr()
    h.agentsJson = '{"result":{"agents":[{"pane_id":"w1:p1","agent_status":"idle"}]}}'
    const text = '[Telegram] 「Soda」在 topic「設計師」說：\n這裡的按鈕\n附件：/tmp/a.jpg'
    const screens = [box('❯ '), box('❯ '), box('❯ '), box('❯ [Telegram] 「Soda」在 topic「設計師」說：'), box('❯ ')]
    h.readPane = async () => {
      const s = screens.shift() ?? box('❯ ')
      if (s.includes('❯ \n') && screens.length === 0) h.agentsJson = '{"result":{"agents":[{"pane_id":"w1:p1","agent_status":"working"}]}}'
      return s
    }
    expect(await confirmSubmitted(h, 'w1:p1', noSleep, text)).toBe(1)
  })

  test('an empty box with the agent working counts as sent without pressing', async () => {
    const h = new FakeHerdr()
    h.agentsJson = '{"result":{"agents":[{"pane_id":"w1:p1","agent_status":"working"}]}}'
    h.screen = box('❯ ')
    expect(await confirmSubmitted(h, 'w1:p1', noSleep)).toBe(0)
    expect(h.calls.filter(c => c.op === 'sendKeys')).toEqual([])
  })

  test('gives up after three presses', async () => {
    const h = new FakeHerdr()
    h.screen = box('❯ [Pasted text #1 +3 lines]')
    expect(await confirmSubmitted(h, 'w1:p1', noSleep)).toBe(3)
  })
})
