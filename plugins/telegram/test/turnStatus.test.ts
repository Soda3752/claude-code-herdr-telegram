/**
 * Silent status card after each coordinator turn that answered on Telegram.
 * The timer is never started here: tests drive checkTurnEnd() poll by poll.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createHarness, ALICE, type Harness } from './harness.ts'
import type { HerdrClient } from '../src/commands/herdr.ts'
import { checkTurnEnd, IDLE_POLLS, noteAgentTurn } from '../src/turnStatus.ts'

const PANE = 'w82:p8'
const AGENT = 'w8D:p4'
const CHAT = String(ALICE.id)
const screen = readFileSync(join(import.meta.dir, 'fixtures', 'statusline-idle.txt'), 'utf8')

class FakeHerdr implements HerdrClient {
  status = 'working'
  agentStatus = 'working'
  screen = screen
  listCalls = 0
  failWith: string | null = null
  async sendKeys() { throw new Error('must not type into the pane') }
  async sendText() { throw new Error('must not type into the pane') }
  async readPane() { return this.screen }
  async listAgents() {
    this.listCalls++
    if (this.failWith) throw new Error(this.failWith)
    return JSON.stringify({ result: { agents: [
      { pane_id: 'w2X:p8', agent_status: 'idle' },
      { pane_id: PANE, agent_status: this.status },
      { pane_id: AGENT, agent_status: this.agentStatus },
    ] } })
  }
  async listWorkspaces() { return '{"result":{"workspaces":[]}}' }
  async prompt() { throw new Error('must not type into the pane') }
}

let h: Harness
afterEach(async () => { await h?.close() })

async function setup() {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  const herdr = new FakeHerdr()
  h.pc.herdr = herdr
  h.pc.herdrPaneId = PANE
  return herdr
}

const sends = () => h.fake.callsOf('sendMessage')
const polls = async (n: number) => { for (let i = 0; i < n; i++) await checkTurnEnd(h.pc) }

describe('turn status card', () => {
  test('no reply this turn → no herdr calls, no card', async () => {
    const herdr = await setup()
    herdr.status = 'idle'
    await polls(5)
    expect(herdr.listCalls).toBe(0)
    expect(sends()).toHaveLength(0)
  })

  test('reply, then pane goes idle for two polls → one silent card in the same chat', async () => {
    const herdr = await setup()
    await h.callTool('reply', { chat_id: CHAT, text: '做完了' })
    h.fake.clearCalls()

    await polls(3) // still working
    expect(sends()).toHaveLength(0)

    herdr.status = 'idle'
    await polls(IDLE_POLLS - 1)
    expect(sends()).toHaveLength(0) // one idle poll can be a gap between tool calls

    await polls(1)
    expect(sends()).toHaveLength(1)
    const card = sends()[0]!
    expect(String(card.chat_id)).toBe(CHAT)
    expect(card.disable_notification).toBe(true)
    expect(card.text).toStartWith('🤖 Opus 5.5')
    expect(card.text).toContain('🔋 會話用量　16%　· 3 小時 10 分後重置')
    expect(card.text).toContain('📅 週用量　3%')
    expect(card.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data))
      .toEqual(['cmd:tap:menu'])

    await polls(5) // one card per turn
    expect(sends()).toHaveLength(1)
  })

  test('working again between idle polls resets the count', async () => {
    const herdr = await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'x' })
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(1)
    herdr.status = 'working'
    await polls(1)
    herdr.status = 'idle'
    await polls(1)
    expect(sends()).toHaveLength(0)
    await polls(1)
    expect(sends()).toHaveLength(1)
  })

  test('card follows the reply into its topic', async () => {
    const herdr = await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'x', topic: 'Agents' })
    const thread = h.fake.lastCall('sendMessage')!.message_thread_id
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(IDLE_POLLS)
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.message_thread_id).toBe(thread)
  })

  test('unreadable status line → no card, logged', async () => {
    const herdr = await setup()
    herdr.screen = 'user@mac Agents % ls\n'
    await h.callTool('reply', { chat_id: CHAT, text: 'x' })
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(IDLE_POLLS)
    expect(sends()).toHaveLength(0)
    expect(h.logs.join('')).toContain('status line unreadable')
  })

  test('herdr failure is logged, not thrown', async () => {
    const herdr = await setup()
    herdr.failWith = 'herdr not running'
    await h.callTool('reply', { chat_id: CHAT, text: 'x' })
    h.fake.clearCalls()
    await polls(1)
    expect(sends()).toHaveLength(0)
    expect(h.logs.join('')).toContain('turn status card failed: herdr not running')
  })

  test('no pane id → never polls', async () => {
    const herdr = await setup()
    h.pc.herdrPaneId = undefined
    await h.callTool('reply', { chat_id: CHAT, text: 'x' })
    herdr.status = 'idle'
    await polls(3)
    expect(herdr.listCalls).toBe(0)
  })

  const cards = () => sends().filter(m => String(m.text).startsWith('🤖'))

  test('project agent turn → card in its topic once the agent pane stops', async () => {
    const herdr = await setup()
    herdr.status = 'idle' // the coordinator is idle but has no turn to report
    noteAgentTurn(h.pc, AGENT, CHAT, 'demo-shop')
    await polls(3)
    expect(cards()).toHaveLength(0)

    herdr.agentStatus = 'idle'
    await polls(IDLE_POLLS)
    expect(cards()).toHaveLength(1)
    expect(cards()[0]!.text).toStartWith('🤖 Opus 5.5')
    expect(cards()[0]!.disable_notification).toBe(true)
    await polls(5)
    expect(cards()).toHaveLength(1)
  })

  test('coordinator and agent turns are tracked separately', async () => {
    const herdr = await setup()
    await h.callTool('reply', { chat_id: CHAT, text: 'x', topic: 'Agents' })
    noteAgentTurn(h.pc, AGENT, CHAT, 'demo-shop')
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(IDLE_POLLS)
    expect(cards()).toHaveLength(1) // coordinator's card only
    herdr.agentStatus = 'idle'
    await polls(IDLE_POLLS)
    expect(cards()).toHaveLength(2)
    expect(cards()[1]!.message_thread_id).not.toBe(cards()[0]!.message_thread_id)
  })
})

describe('role topic (no binding, topic name = a tab label in the coordinator workspace)', () => {
  const ROLE = 'w82:p30'
  class RoleHerdr extends FakeHerdr {
    reads: string[] = []
    async readPane(pane: string) {
      this.reads.push(pane)
      return pane === ROLE ? this.screen.replace('16.0%', '61.0%') : this.screen
    }
    async listTabs(workspace: string) {
      expect(workspace).toBe('w82')
      return JSON.stringify({ result: { tabs: [{ tab_id: 'w82:t1', label: '總管' }, { tab_id: 'w82:t9', label: 'APP專案PM' }] } })
    }
    async listAgents() {
      const base = JSON.parse(await super.listAgents())
      base.result.agents[1].tab_id = 'w82:t1'
      base.result.agents.push({ pane_id: ROLE, tab_id: 'w82:t9', agent_status: 'idle' })
      return JSON.stringify(base)
    }
  }

  async function roleSetup() {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const herdr = new RoleHerdr()
    h.pc.herdr = herdr
    h.pc.herdrPaneId = PANE
    return herdr
  }

  test('coordinator relays into the role topic → card shows the role pane', async () => {
    const herdr = await roleSetup()
    await h.callTool('reply', { chat_id: CHAT, text: '轉達 PM 的話', topic: 'APP專案PM' })
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(IDLE_POLLS)
    expect(sends()).toHaveLength(1)
    expect(herdr.reads).toEqual([ROLE])
    expect(sends()[0]!.text).toContain('61%')
  })

  test('topic with no matching tab → coordinator card as before', async () => {
    const herdr = await roleSetup()
    await h.callTool('reply', { chat_id: CHAT, text: 'x', topic: 'Agents' })
    h.fake.clearCalls()
    herdr.status = 'idle'
    await polls(IDLE_POLLS)
    expect(herdr.reads).toEqual([PANE])
  })
})
