import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { userTag } from '../../../plugins/telegram/src/agentRole.ts'
import type { HerdrClient } from '../../../plugins/telegram/src/commands/herdr.ts'
import { bindingsPath, restartAll, type Deps, type Options } from '../restart.ts'

const CHAT = '-100'

class FakeHerdr implements HerdrClient {
  agents: Array<Record<string, string>> = []
  prompts: Array<{ pane: string; text: string; boundTo?: string }> = []
  tabs: Array<{ workspace: string; label: string; cwd?: string; pane: string }> = []
  starts: Array<{ pane: string; name: string; args: string[] }> = []
  closed: string[] = []
  /** 舊 pane 收到交接請求時要不要寫檔。 */
  writesHandoff = true
  startFails: string | null = null
  /** 每次 listAgents 時把這些 pane 的忙碌倒數減一，歸零變 idle。 */
  busyTicks: Record<string, number> = {}
  constructor(private stateDir: string) {}
  async sendKeys() { throw new Error('must not send keys') }
  async sendText() { throw new Error('must not send text') }
  async readPane() { return '' }
  async listWorkspaces() { return JSON.stringify({ result: { workspaces: [] } }) }
  async listAgents() {
    for (const a of this.agents) {
      const left = this.busyTicks[a.pane_id!]
      if (left != null) {
        a.agent_status = left > 0 ? 'working' : 'idle'
        this.busyTicks[a.pane_id!] = left - 1
      }
    }
    return JSON.stringify({ result: { agents: this.agents } })
  }
  async prompt(pane: string, text: string) {
    const ws = Object.values(JSON.parse(readFileSync(bindingsPath(this.stateDir), 'utf8')).chats[CHAT]) as any[]
    this.prompts.push({ pane, text, boundTo: ws.map(b => b.pane).join(',') })
    const m = text.match(/寫到 (\S+\.handoff\.md)/)
    if (m && this.writesHandoff) writeFileSync(m[1]!, `# 交接\n${pane} 的脈絡\n`)
  }
  async createTab(workspace: string, opts: { label: string; cwd?: string }) {
    const pane = `${workspace}:pN${this.tabs.length}`
    this.tabs.push({ workspace, ...opts, pane })
    return pane
  }
  async startClaude(pane: string, name: string, args: string[]) {
    if (this.startFails) throw new Error(this.startFails)
    this.starts.push({ pane, name, args })
    this.agents.push({ pane_id: pane, workspace_id: pane.split(':')[0]!, agent_status: 'idle' })
  }
}

let dir: string
let herdr: FakeHerdr
let clock: number
let deps: Deps
const opts: Options = { busyWaitMs: 60_000, handoffWaitMs: 30_000, pollMs: 5000 }

function bind(map: Record<string, { pane: string; nonce?: string }>) {
  const chat: Record<string, unknown> = {}
  for (const [ws, b] of Object.entries(map)) chat[ws] = { ...b, bound_at: '2026-10-10T00:00:00.000Z' }
  writeFileSync(bindingsPath(dir), JSON.stringify({ chats: { [CHAT]: chat } }))
}
function bindings() {
  return JSON.parse(readFileSync(bindingsPath(dir), 'utf8')).chats[CHAT]
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restart-topic-'))
  herdr = new FakeHerdr(dir)
  clock = Date.parse('2026-10-10T12:00:00Z')
  deps = {
    herdr,
    closePane: async p => { herdr.closed.push(p) },
    stateDir: dir,
    sleep: async ms => { clock += ms },
    now: () => clock,
    log: () => {},
  }
  herdr.agents = [
    { pane_id: 'w1:p1', workspace_id: 'w1', cwd: '/proj/a', agent_status: 'idle' },
    { pane_id: 'w2:p1', workspace_id: 'w2', cwd: '/proj/b', agent_status: 'done' },
  ]
  bind({ alpha: { pane: 'w1:p1', nonce: 'aaaa1111' }, beta: { pane: 'w2:p1', nonce: 'bbbb2222' } })
})

describe('restartAll', () => {
  test('交接摘要 → 接班 pane 帶新版角色檔 → 改綁定 → 關舊 pane', async () => {
    const out = await restartAll(deps, opts)
    expect(out.map(o => o.result)).toEqual(['restarted', 'restarted'])

    const role = readFileSync(join(dir, 'agents', 'alpha-agent.md'), 'utf8')
    expect(role).toContain(userTag('aaaa1111'))
    expect(role).toContain('附件（已下載到本機')

    const start = herdr.starts.find(s => s.pane.startsWith('w1:'))!
    expect(start.args).toEqual(['--append-system-prompt-file', join(dir, 'agents', 'alpha-agent.md'), '--permission-mode', 'auto', '--name', 'alpha agent'])
    expect(herdr.tabs.find(t => t.workspace === 'w1')).toMatchObject({ label: 'agent', cwd: '/proj/a' })

    expect(bindings().alpha).toMatchObject({ pane: start.pane, nonce: 'aaaa1111' })
    expect(herdr.closed.sort()).toEqual(['w1:p1', 'w2:p1'])

    const [ask, takeover] = herdr.prompts.filter(p => p.text.includes(userTag('aaaa1111')))
    expect(ask!.pane).toBe('w1:p1')
    expect(takeover!.pane).toBe(start.pane)
    expect(takeover!.text).toContain('alpha-agent.handoff.md')
    // 接班 pane 收到指示時綁定已指向它，它的 say 才會進 topic。
    expect(takeover!.boundTo).toContain(start.pane)
  })

  test('--only 只動指定的 topic', async () => {
    const out = await restartAll(deps, { ...opts, only: ['beta'] })
    expect(out.map(o => o.workspace)).toEqual(['beta'])
    expect(bindings().alpha.pane).toBe('w1:p1')
  })

  test('--fresh 不請舊 pane 寫摘要', async () => {
    await restartAll(deps, { ...opts, only: ['alpha'], fresh: true })
    expect(herdr.prompts.some(p => p.pane === 'w1:p1')).toBe(false)
    expect(herdr.prompts.at(-1)!.text).toContain('沒有留交接摘要')
    expect(herdr.closed).toEqual(['w1:p1'])
  })

  test('忙碌中的 pane 等它停下再重啟', async () => {
    herdr.busyTicks['w1:p1'] = 3
    const [o] = await restartAll(deps, { ...opts, only: ['alpha'] })
    expect(o!.result).toBe('restarted')
  })

  test('一直忙到逾時就跳過，什麼都不動', async () => {
    herdr.busyTicks['w1:p1'] = 1000
    const [o] = await restartAll(deps, { ...opts, only: ['alpha'] })
    expect(o!.result).toBe('skipped')
    expect(herdr.prompts).toEqual([])
    expect(herdr.closed).toEqual([])
    expect(bindings().alpha.pane).toBe('w1:p1')
  })

  test('沒寫出交接摘要 → 失敗，舊 pane 與綁定保留', async () => {
    herdr.writesHandoff = false
    const [o] = await restartAll(deps, { ...opts, only: ['alpha'] })
    expect(o!.result).toBe('failed')
    expect(herdr.tabs).toEqual([])
    expect(herdr.closed).toEqual([])
    expect(bindings().alpha.pane).toBe('w1:p1')
  })

  test('舊的交接摘要不算數，要這次寫的', async () => {
    herdr.writesHandoff = false
    const file = join(dir, 'agents', 'alpha-agent.handoff.md')
    await restartAll(deps, { ...opts, only: ['alpha'], dryRun: true })
    require('fs').mkdirSync(join(dir, 'agents'), { recursive: true })
    writeFileSync(file, 'old')
    require('fs').utimesSync(file, new Date(clock - 3_600_000), new Date(clock - 3_600_000))
    const [o] = await restartAll(deps, { ...opts, only: ['alpha'] })
    expect(o!.result).toBe('failed')
  })

  test('接班 pane 起不來 → 失敗，舊 pane 與綁定保留', async () => {
    herdr.startFails = 'claude not found'
    const [o] = await restartAll(deps, { ...opts, only: ['alpha'] })
    expect(o!.result).toBe('failed')
    expect(o!.note).toContain('claude not found')
    expect(herdr.closed).toEqual([])
    expect(bindings().alpha.pane).toBe('w1:p1')
  })

  test('舊 pane 已不在、或舊式綁定沒有 nonce → 跳過', async () => {
    bind({ gone: { pane: 'w9:p9', nonce: 'cccc3333' }, legacy: { pane: 'w1:p1' } })
    const out = await restartAll(deps, opts)
    expect(out.map(o => o.result)).toEqual(['skipped', 'skipped'])
    expect(herdr.prompts).toEqual([])
  })

  test('dry-run 不寫檔、不送訊息', async () => {
    const out = await restartAll(deps, { ...opts, dryRun: true })
    expect(out.every(o => o.result === 'skipped' && o.note.startsWith('dry-run'))).toBe(true)
    expect(existsSync(join(dir, 'agents'))).toBe(false)
    expect(herdr.prompts).toEqual([])
  })
})
