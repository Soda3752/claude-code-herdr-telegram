/**
 * DEMO-603: /new and /restart ask first, act only on ✅.
 *
 * Safety: every test swaps pc.herdr for FakeHerdr and the restart spawner for
 * a recorder, and points repoDir at a temp dir with a dummy start.sh. The
 * helper-script tests run scripts/restart-coordinator.ts against a fake
 * `herdr` shell script (HERDR_BIN_PATH) in a temp dir — never the real one.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'
import { callbackQuery, dmText } from './updates.ts'
import type { HerdrClient } from '../src/commands/herdr.ts'
import { CONFIRM_TTL_MS, confirmDeps, setConfirmDeps } from '../src/commands/confirm.ts'
import { RESTART_GUARD_FILE, RESTART_LOG_FILE, RESTART_SCRIPT, startCommand } from '../src/commands/restart.ts'

type HerdrCall =
  | { op: 'sendKeys'; pane: string; keys: string[] }
  | { op: 'sendText'; pane: string; text: string }
  | { op: 'readPane'; pane: string; lines: number }

class FakeHerdr implements HerdrClient {
  calls: HerdrCall[] = []
  screen = ''
  readFails = false
  writeFails: string | null = null
  async sendKeys(pane: string, keys: string[]) { this.w(); this.calls.push({ op: 'sendKeys', pane, keys }) }
  async sendText(pane: string, text: string) { this.w(); this.calls.push({ op: 'sendText', pane, text }) }
  async readPane(pane: string, lines: number) {
    this.calls.push({ op: 'readPane', pane, lines })
    if (this.readFails) throw new Error('herdr down')
    return this.screen
  }
  async listAgents() { return '{"result":{"agents":[]}}' }
  async listWorkspaces() { return '{"result":{"workspaces":[]}}' }
  async prompt(pane: string, text: string) { this.w(); this.calls.push({ op: 'sendText', pane, text }) }
  get writes() { return this.calls.filter(c => c.op !== 'readPane') }
  private w() { if (this.writeFails) throw new Error(this.writeFails) }
}

const PANE = 'w5:p2'
const CHAT = String(ALICE.id)
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')
const typed = (text: string): HerdrCall[] => [
  { op: 'sendText', pane: PANE, text },
  { op: 'sendKeys', pane: PANE, keys: ['enter'] },
]

let h: Harness
afterEach(async () => { await h?.close() })

type Spawned = { cmd: string; args: string[] }

async function setup(opts: { startSh?: boolean } = {}) {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  const herdr = new FakeHerdr()
  herdr.screen = fixture('statusline-real.txt')
  h.pc.herdr = herdr
  h.pc.herdrPaneId = PANE
  const repoDir = mkdtempSync(join(h.paths.STATE_DIR, 'repo-'))
  if (opts.startSh !== false) writeFileSync(join(repoDir, 'start.sh'), '#!/bin/sh\n')
  const spawned: Spawned[] = []
  let clock = 1_000_000
  const deps = setConfirmDeps(h.pc, {
    now: () => clock,
    spawn: (cmd, args) => { spawned.push({ cmd, args }) },
    repoDir,
    runtime: '/fake/bun',
    sleep: async () => {},
  })
  return { herdr, spawned, repoDir, deps, tick: (ms: number) => { clock += ms } }
}

/** The ✅/❌ buttons of the last sendMessage. */
function buttons() {
  const kb = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat() as Array<{ text: string; callback_data: string }>
  return { ok: kb.find(b => b.text === '✅ 確定')!.callback_data, no: kb.find(b => b.text === '❌ 取消')!.callback_data, all: kb }
}

const MSG = { message_id: 5000, chat_id: ALICE.id }
const press = (data: string, who = ALICE) => h.receive(callbackQuery(who, data, MSG))
const answers = () => h.fake.callsOf('answerCallbackQuery').map(a => a.text)
const lastEdit = () => h.fake.lastCall('editMessageText')

describe('confirm: the command alone only asks', () => {
  test('/new sends ✅/❌ with context usage and types nothing', async () => {
    const { herdr, spawned } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    expect(herdr.writes).toEqual([])
    expect(spawned).toEqual([])
    const msg = h.fake.lastCall('sendMessage')!
    expect(msg.text).toContain('確定要清空對話嗎？')
    expect(msg.text).toContain('目前上下文用量：120k/1.0M（12%）')
    const b = buttons()
    expect(b.all.map(x => x.text)).toEqual(['✅ 確定', '❌ 取消'])
    expect(b.ok).toMatch(/^cmd:new:[0-9a-f]{8}:ok$/)
    expect(b.no).toBe(b.ok.replace(/:ok$/, ':no'))
    expect(h.channel()).toHaveLength(0)
  })

  test('/restart sends ✅/❌ and neither spawns the helper nor types /exit', async () => {
    const { herdr, spawned } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    expect(herdr.writes).toEqual([])
    expect(spawned).toEqual([])
    expect(h.fake.lastCall('sendMessage')!.text).toContain('重啟總管')
    expect(buttons().ok).toMatch(/^cmd:restart:[0-9a-f]{8}:ok$/)
  })

  test('context usage unreadable → "無法取得", confirm still offered', async () => {
    const { herdr } = await setup()
    herdr.readFails = true
    await h.receive(dmText(ALICE, '/new'))
    expect(h.fake.lastCall('sendMessage')!.text).toContain('目前上下文用量：無法取得')
    expect(buttons().ok).toBeDefined()

    herdr.readFails = false
    herdr.screen = fixture('statusline-shell.txt') // no status line at all
    await h.receive(dmText(ALICE, '/restart'))
    expect(h.fake.lastCall('sendMessage')!.text).toContain('目前上下文用量：無法取得')
  })

  test('each invocation gets its own token', async () => {
    await setup()
    await h.receive(dmText(ALICE, '/new'))
    const first = buttons().ok
    await h.receive(dmText(ALICE, '/new'))
    expect(buttons().ok).not.toBe(first)
  })
})

describe('confirm: ✅ acts', () => {
  test('/new ✅ types /clear + Enter and rewrites the message', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    await press(buttons().ok)
    expect(herdr.writes).toEqual(typed('/clear'))
    expect(lastEdit()).toMatchObject({ ...MSG, text: '✅ 已送出 /clear，總管的對話已清空。' })
    expect(lastEdit()!.reply_markup).toBeUndefined()
  })

  test('/restart ✅ spawns the helper first, then types /exit', async () => {
    const { herdr, spawned, repoDir } = await setup()
    const order: string[] = []
    const origSend = herdr.sendText.bind(herdr)
    herdr.sendText = async (p, t) => { order.push(`type ${t}`); await origSend(p, t) }
    setConfirmDeps(h.pc, { spawn: (cmd, args) => { order.push('spawn'); spawned.push({ cmd, args }) } })

    await h.receive(dmText(ALICE, '/restart'))
    await press(buttons().ok)

    expect(order).toEqual(['spawn', 'type /exit'])
    expect(spawned).toEqual([{
      cmd: '/fake/bun',
      args: [RESTART_SCRIPT, '--pane', PANE, '--repo', repoDir, '--state-dir', h.paths.STATE_DIR],
    }])
    expect(herdr.writes).toEqual(typed('/exit'))
    expect(lastEdit()!.text).toStartWith('♻️ 正在重啟總管')
  })

  test('/restart helper fails to start → /exit is NOT sent', async () => {
    const { herdr } = await setup()
    setConfirmDeps(h.pc, { spawn: () => { throw new Error('spawn ENOENT') } })
    await h.receive(dmText(ALICE, '/restart'))
    await press(buttons().ok)
    expect(herdr.writes).toEqual([])
    expect(lastEdit()!.text).toBe('❌ 重啟腳本啟動失敗，沒有送出 /exit：spawn ENOENT')
    expect(existsSync(join(h.paths.STATE_DIR, RESTART_GUARD_FILE))).toBe(false)
  })

  test('/new ✅ but typing fails → message says so', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    herdr.writeFails = 'pane gone'
    await press(buttons().ok)
    expect(lastEdit()!.text).toBe('❌ /clear 送出失敗：pane gone')
  })

  test('the real detached spawner refuses to run under bun test', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.pc.herdr = new FakeHerdr()
    h.pc.herdrPaneId = PANE
    const repoDir = mkdtempSync(join(h.paths.STATE_DIR, 'repo-'))
    writeFileSync(join(repoDir, 'start.sh'), '')
    setConfirmDeps(h.pc, { repoDir }) // spawn left as the production spawner
    await h.receive(dmText(ALICE, '/restart'))
    await press(buttons().ok)
    expect(lastEdit()!.text).toContain('test guard: real spawn blocked')
    expect((h.pc.herdr as FakeHerdr).writes).toEqual([])
  })
})

describe('confirm: ❌ does nothing', () => {
  for (const cmd of ['new', 'restart']) {
    test(`/${cmd} ❌ types nothing, spawns nothing, rewrites the message`, async () => {
      const { herdr, spawned } = await setup()
      await h.receive(dmText(ALICE, `/${cmd}`))
      await press(buttons().no)
      expect(herdr.writes).toEqual([])
      expect(spawned).toEqual([])
      expect(lastEdit()).toMatchObject({ ...MSG, text: `❌ 已取消 /${cmd}，沒有執行。` })
      expect(answers()).toEqual(['已取消'])
    })
  }
})

describe('confirm: one button acts once', () => {
  test('pressing ✅ twice types /clear once; second press says 已處理', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    const ok = buttons().ok
    await press(ok)
    await press(ok)
    expect(herdr.writes).toEqual(typed('/clear'))
    expect(answers()).toEqual(['已清空', '已處理'])
  })

  test('two concurrent presses on /restart ✅ spawn once and type /exit once', async () => {
    const { herdr, spawned } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    const ok = buttons().ok
    await Promise.all([
      h.pc.bot.handleUpdate(callbackQuery(ALICE, ok, MSG)),
      h.pc.bot.handleUpdate(callbackQuery(ALICE, ok, MSG)),
    ])
    await h.settle()
    expect(spawned).toHaveLength(1)
    expect(herdr.writes).toEqual(typed('/exit'))
  })

  test('❌ then ✅ on the same prompt: the ✅ does nothing', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    const b = buttons()
    await press(b.no)
    await press(b.ok)
    expect(herdr.writes).toEqual([])
    expect(answers()).toEqual(['已取消', '已處理'])
  })

  test('after a plugin restart old buttons answer "已失效" and do nothing', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    const ok = buttons().ok
    await h.close()

    // Fresh plugin instance = what a restart looks like: in-memory tokens are gone.
    await setup()
    const herdr2 = h.pc.herdr as FakeHerdr
    await press(ok)
    expect(herdr.writes).toEqual([])
    expect(herdr2.writes).toEqual([])
    expect(answers()).toEqual(['已失效，請重新下指令'])
  })

  test('a /new token cannot drive /restart', async () => {
    const { herdr, spawned } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    const forged = buttons().ok.replace('cmd:new:', 'cmd:restart:')
    await press(forged)
    expect(spawned).toEqual([])
    expect(herdr.writes).toEqual([])
    expect(answers()).toEqual(['已失效，請重新下指令'])
  })

  test('malformed payload answers 已失效', async () => {
    const { herdr } = await setup()
    await press('cmd:new:zz\n/clear:ok')
    expect(herdr.writes).toEqual([])
    expect(answers()).toEqual(['已失效，請重新下指令'])
  })

  test(`a confirm older than ${CONFIRM_TTL_MS / 60000} minutes expires`, async () => {
    const { herdr, tick } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    tick(CONFIRM_TTL_MS + 1)
    await press(buttons().ok)
    expect(herdr.writes).toEqual([])
    expect(lastEdit()!.text).toBe('⌛ /new 確認已逾時，沒有執行。')
  })
})

describe('confirm: who may press', () => {
  test('stranger pressing ✅: nothing happens, token still usable by the owner', async () => {
    const { herdr, spawned } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    const ok = buttons().ok
    await press(ok, MALLORY)
    expect(spawned).toEqual([])
    expect(herdr.writes).toEqual([])
    expect(answers()).toEqual(['沒有權限。'])
    expect(h.fake.callsOf('editMessageText')).toHaveLength(0)

    await press(ok)
    expect(spawned).toHaveLength(1)
  })

  test('presser removed from the allowlist after the prompt was sent: nothing happens', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(ALICE, '/new'))
    const access = h.readAccess()
    access.allowFrom = []
    h.pc.access.saveAccess(access)
    await press(buttons().ok)
    expect(herdr.writes).toEqual([])
    expect(answers()).toEqual(['沒有權限。'])
  })

  test('stranger typing /new or /restart gets no confirm buttons', async () => {
    const { herdr } = await setup()
    await h.receive(dmText(MALLORY, '/new'))
    await h.receive(dmText(MALLORY, '/restart'))
    expect(herdr.calls).toEqual([])
    for (const m of h.fake.callsOf('sendMessage')) expect(m.reply_markup).toBeUndefined()
  })
})

describe('restart: loop guard and preconditions', () => {
  test('/restart within 60 s of the last restart is refused, no buttons', async () => {
    const { herdr, spawned, tick } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    await press(buttons().ok)
    expect(spawned).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(h.paths.STATE_DIR, RESTART_GUARD_FILE), 'utf8'))).toEqual({ lastRestartAt: 1_000_000 })

    tick(30_000)
    await h.receive(dmText(ALICE, '/restart'))
    const msg = h.fake.lastCall('sendMessage')!
    expect(msg.text).toContain('請 30 秒後再下 /restart')
    expect(msg.reply_markup).toBeUndefined()

    tick(30_001)
    await h.receive(dmText(ALICE, '/restart'))
    expect(buttons().ok).toMatch(/^cmd:restart:/)
    expect(herdr.writes).toEqual(typed('/exit')) // only the first restart typed
  })

  test('guard is re-checked on ✅: two prompts, the second ✅ within 60 s is refused', async () => {
    const { spawned, tick } = await setup()
    await h.receive(dmText(ALICE, '/restart'))
    const first = buttons().ok
    await h.receive(dmText(ALICE, '/restart'))
    const second = buttons().ok
    await press(first)
    tick(5_000)
    await press(second)
    expect(spawned).toHaveLength(1)
    expect(lastEdit()!.text).toContain('請 55 秒後再下 /restart')
  })

  test('no start.sh in the repo dir → refused, nothing spawned', async () => {
    const { spawned, repoDir } = await setup({ startSh: false })
    await h.receive(dmText(ALICE, '/restart'))
    expect(h.fake.lastCall('sendMessage')!.text).toBe(`❌ 找不到 ${repoDir}/start.sh，無法重啟。`)
    expect(spawned).toEqual([])
  })

  test('default repo dir is two levels above plugins/telegram', async () => {
    h = await createHarness()
    const d = confirmDeps(h.pc)
    expect(d.repoDir).toBe(join(import.meta.dir, '..', '..', '..'))
    expect(d.restartScript).toBe(join(import.meta.dir, '..', 'scripts', 'restart-coordinator.ts'))
  })
})

// --- the detached helper, run for real against a fake herdr -----------------

/**
 * Fake `herdr`: `pane get` answers "claude" for the first CLAUDE_POLLS calls,
 * then a shell pane (no agent field). Every invocation is appended to calls.log.
 */
function fakeHerdrBin(dir: string, claudePolls: number | 'forever'): string {
  const bin = join(dir, 'herdr')
  writeFileSync(bin, `#!/bin/bash
echo "$*" >> "${dir}/calls.log"
if [ "$1 $2" = "pane get" ]; then
  n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"
  if [ "${claudePolls}" = forever ] || [ $n -le ${claudePolls === 'forever' ? 0 : claudePolls} ]; then
    echo '{"id":"cli:pane:get","result":{"pane":{"agent":"claude","agent_status":"idle","pane_id":"'"$3"'"},"type":"pane_info"}}'
  else
    echo '{"id":"cli:pane:get","result":{"pane":{"agent_status":"unknown","pane_id":"'"$3"'"},"type":"pane_info"}}'
  fi
fi
`)
  chmodSync(bin, 0o755)
  return bin
}

async function runHelper(dir: string, bin: string, extra: string[] = []) {
  const repo = '/tmp/fake repo/Agents'
  const proc = Bun.spawn([process.execPath, RESTART_SCRIPT, '--pane', 'w9:p9', '--repo', repo, '--state-dir', dir, '--interval-ms', '20', ...extra], {
    env: { ...process.env, HERDR_BIN_PATH: bin },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const code = await proc.exited
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
  const log = readFileSync(join(dir, RESTART_LOG_FILE), 'utf8')
  return { code, calls, log, repo }
}

describe('restart helper script: types ./start.sh only after the pane is a shell', () => {
  test('waits through Claude still running, then types cd <repo> && ./start.sh + Enter', async () => {
    const dir = mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'helper-'))
    const { code, calls, log, repo } = await runHelper(dir, fakeHerdrBin(dir, 3))
    expect(code).toBe(0)
    // 3 polls see claude, then 2 consecutive shell polls, then type.
    expect(calls).toEqual([
      'pane get w9:p9', 'pane get w9:p9', 'pane get w9:p9',
      'pane get w9:p9', 'pane get w9:p9',
      `pane send-text w9:p9 ${startCommand(repo)}`,
      'agent send-keys w9:p9 enter',
    ])
    expect(startCommand(repo)).toBe(`cd '/tmp/fake repo/Agents' && ./start.sh`)
    expect(log).toContain('result: started')
  })

  test('Claude never exits → gives up after the timeout, types nothing, logs to state dir', async () => {
    const dir = mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'helper-'))
    const { code, calls, log } = await runHelper(dir, fakeHerdrBin(dir, 'forever'), ['--timeout-ms', '600'])
    expect(code).toBe(1)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every(c => c === 'pane get w9:p9')).toBe(true)
    expect(log).toContain('giving up: Claude still running in w9:p9')
    expect(log).toContain('result: timeout')
  })

  test('pane unreadable 3 times in a row → gives up, types nothing', async () => {
    const dir = mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'helper-'))
    const bin = join(dir, 'herdr')
    writeFileSync(bin, `#!/bin/bash\necho "$*" >> "${dir}/calls.log"\necho "pane not found" >&2\nexit 1\n`)
    chmodSync(bin, 0o755)
    const { code, calls, log } = await runHelper(dir, bin)
    expect(code).toBe(1)
    expect(calls).toEqual(['pane get w9:p9', 'pane get w9:p9', 'pane get w9:p9'])
    expect(log).toContain('pane not found')
    expect(log).toContain('result: pane-gone')
  })

  test('a single shell blip between claude polls is not enough', async () => {
    const dir = mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'helper-'))
    // claude, shell, claude, claude ... (forever) — a blip must not trigger typing.
    const bin = join(dir, 'herdr')
    writeFileSync(bin, `#!/bin/bash
echo "$*" >> "${dir}/calls.log"
n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"
if [ $n -eq 2 ]; then echo '{"result":{"pane":{"agent_status":"unknown"}}}'
else echo '{"result":{"pane":{"agent":"claude"}}}'; fi
`)
    chmodSync(bin, 0o755)
    const { code, calls } = await runHelper(dir, bin, ['--timeout-ms', '1500'])
    expect(code).toBe(1)
    expect(calls.length).toBeGreaterThanOrEqual(3) // the blip (poll 2) was actually observed
    expect(calls.every(c => c.startsWith('pane get'))).toBe(true)
  })

  test('refuses to use the real herdr under bun test (no HERDR_BIN_PATH)', async () => {
    const dir = mkdtempSync(join(process.env.TELEGRAM_STATE_DIR!, 'helper-'))
    const env = { ...process.env }
    delete env.HERDR_BIN_PATH
    const proc = Bun.spawn([process.execPath, RESTART_SCRIPT, '--pane', 'w9:p9', '--repo', '/x', '--state-dir', dir], { env, stdout: 'ignore', stderr: 'ignore' })
    expect(await proc.exited).toBe(3)
    expect(readFileSync(join(dir, RESTART_LOG_FILE), 'utf8')).toContain('test guard')
  })
})

describe('/clear in a bound topic', () => {
  async function clearIn(binding: { workspace: string; nonce: string } | undefined, herdr: FakeHerdr) {
    const { clearCommand } = await import('../src/commands/confirm.ts')
    const replies: Array<{ text: string; markup?: any }> = []
    const edits: string[] = []
    const r = {
      pc: h.pc, herdr, pane: PANE, chatId: CHAT, senderId: CHAT,
      ...(binding ? { binding } : {}),
      async typeSlash(text: string) { await herdr.sendText(PANE, text); await herdr.sendKeys(PANE, ['enter']) },
      async reply(text: string, markup?: any) { replies.push({ text, markup }) },
      async editMessage(text: string) { edits.push(text) },
      async answer() {},
    }
    await clearCommand.run(r, '')
    const ok = replies[0]!.markup.inline_keyboard.flat().find((b: any) => b.text === '✅ 確定').callback_data as string
    await clearCommand.onCallback!(r, ok.split(':').slice(2).join(':'))
    return edits
  }

  test('re-sends the binding instructions with the nonce after /clear', async () => {
    const { herdr } = await setup()
    const edits = await clearIn({ workspace: 'demo-bot', nonce: 'abcd1234' }, herdr)
    expect(herdr.writes.slice(0, 2)).toEqual(typed('/clear'))
    const sent = herdr.writes[2] as { op: 'sendText'; text: string }
    expect(sent.text.startsWith('[Telegram·abcd1234] ')).toBe(true)
    expect(sent.text).toContain('topic「demo-bot」')
    expect(edits.at(-1)).toContain('重送 topic「demo-bot」的綁定說明')
  })

  test('coordinator /clear sends nothing after /clear', async () => {
    const { herdr } = await setup()
    const edits = await clearIn(undefined, herdr)
    expect(herdr.writes).toEqual(typed('/clear'))
    expect(edits.at(-1)).toBe('✅ 已送出 /clear，總管的對話已清空。')
  })
})
