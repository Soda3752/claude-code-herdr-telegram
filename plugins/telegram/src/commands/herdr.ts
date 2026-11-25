/**
 * The only door from the plugin to Herdr. Commands never spawn `herdr`
 * themselves — they go through a HerdrClient, so tests inject a fake and no
 * test can ever type into a real pane.
 */

import { execFile } from 'child_process'
import { join } from 'path'

const PANES_PY = join(import.meta.dir, '../../../../tools/herdr-restore/panes.py')

export type HerdrClient = {
  /** Key presses by name (`enter`, `esc`, …) — `herdr agent send-keys`. */
  sendKeys(pane: string, keys: string[]): Promise<void>
  /** Literal text, no Enter — `herdr pane send-text`. */
  sendText(pane: string, text: string): Promise<void>
  /** Bottom N lines of the pane as plain text — `herdr pane read`. */
  readPane(pane: string, lines: number): Promise<string>
  /** Type a prompt into an agent pane and submit it — `herdr agent prompt`. */
  prompt(pane: string, text: string): Promise<void>
  /** Raw JSON of `herdr agent list`. */
  listAgents(): Promise<string>
  /** Raw JSON of `herdr workspace list`. */
  listWorkspaces(): Promise<string>
  /** Raw JSON of `herdr tab list --workspace` (role topics: rolePane.ts). Optional so test fakes can omit it. */
  listTabs?(workspace: string): Promise<string>
  /** New tab in a workspace (not focused); returns its root pane id — `herdr tab create`. */
  createTab(workspace: string, opts: { label: string; cwd?: string }): Promise<string>
  /** Start Claude in a pane at a shell prompt and wait until it takes input — `herdr agent start`. */
  startClaude(pane: string, name: string, args: string[]): Promise<void>
  /**
   * Reopen a topic pane closed from the 復原 Herdr 環境 window, resuming its
   * conversation (`tools/herdr-restore/panes.py reopen <key>`; it also points
   * the topic binding at the new pane). Optional so test fakes can omit it.
   */
  reopenClosed?(key: string): Promise<void>
}

const START_TIMEOUT_MS = 90_000

/** Claude Code's input line when a multi-line prompt was pasted but its Enter got swallowed. */
const STUCK_PASTE = /^\s*❯\s*\[Pasted text/

/** Checks for a stuck prompt, and how many clean checks in a row count as submitted. */
const SUBMIT_CHECKS = 10
const CLEAN_CHECKS = 2
const MAX_PRESSES = 3

/** Herdr agent states that prove Claude took the prompt. */
const BUSY = new Set(['working', 'blocked'])

/**
 * The pane's agent state from `herdr agent list`: true when Claude is working
 * (so the prompt was taken), false when it is not, undefined when the pane is
 * not listed or the list cannot be read.
 */
async function paneBusy(h: Pick<HerdrClient, 'listAgents'>, pane: string): Promise<boolean | undefined> {
  try {
    const agents = JSON.parse(await h.listAgents())?.result?.agents
    const a = Array.isArray(agents) ? agents.find((x: any) => x?.pane_id === pane) : undefined
    return a ? BUSY.has(String(a.agent_status)) : undefined
  } catch {
    return undefined
  }
}

/**
 * Claude Code sometimes drops the Enter that `herdr agent prompt` sends right
 * after a multi-line prompt (e.g. a photo caption plus its local path): the
 * message sits unsent in the input box until someone presses Enter at the
 * computer. It shows there either collapsed as "[Pasted text #N …]" or
 * expanded with its first line on the ❯ line (seen right after an idle
 * compaction). Press Enter again while it is still there.
 *
 * An empty input box is not proof on its own: with a photo, Claude Code can
 * take a few seconds to show the pasted text, so the box looks empty first and
 * the text lands there after the checks have already counted it as sent (the
 * 2026-11-18 DemoShop bug). An empty box only counts as clean once the text
 * was seen and then cleared, or Herdr reports the agent working; if the agent
 * is not listed at all, it counts as before. It takes CLEAN_CHECKS clean looks
 * in a row. Returns the extra presses.
 */
export async function confirmSubmitted(
  h: Pick<HerdrClient, 'readPane' | 'sendKeys'> & Partial<Pick<HerdrClient, 'listAgents'>>,
  pane: string,
  sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
  text?: string,
): Promise<number> {
  const head = text?.split('\n')[0]?.trim().slice(0, 24) ?? ''
  let presses = 0
  let clean = 0
  let seen = false
  for (let i = 0; i < SUBMIT_CHECKS; i++) {
    await sleep(800)
    const screen = await h.readPane(pane, 20).catch(() => '')
    const input = screen.split('\n').reverse().find(l => /^\s*❯/.test(l)) ?? ''
    const stuck = STUCK_PASTE.test(input) || (head !== '' && input.includes(head))
    if (!stuck) {
      const busy = h.listAgents ? await paneBusy(h as Pick<HerdrClient, 'listAgents'>, pane) : undefined
      const proven = seen || busy === true || busy === undefined
      if (!proven) continue
      if (++clean >= CLEAN_CHECKS) return presses
      continue
    }
    seen = true
    clean = 0
    if (presses >= MAX_PRESSES) return presses
    await h.sendKeys(pane, ['enter'])
    presses++
  }
  return presses
}

/** Production client: shells out to `herdr` (HERDR_BIN_PATH overrides PATH lookup). */
export function createHerdrCli(env: NodeJS.ProcessEnv = process.env): HerdrClient {
  const bin = env.HERDR_BIN_PATH || 'herdr'
  const run = (args: string[], timeout = 10_000) =>
    new Promise<string>((resolve, reject) => {
      // Under `bun test` (preload sets this) the real CLI would type into the
      // pane the test runner lives in. Tests must inject a fake HerdrClient.
      if (env.TELEGRAM_TEST_PRELOADED === '1') {
        reject(new Error(`test guard: real herdr call blocked: herdr ${args.slice(0, 2).join(' ')}`))
        return
      }
      execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr).trim() || err.message))
        else resolve(String(stdout))
      })
    })
  const client: HerdrClient = {
    async sendKeys(pane, keys) { await run(['agent', 'send-keys', pane, ...keys]) },
    async sendText(pane, text) { await run(['pane', 'send-text', pane, text]) },
    async prompt(pane, text) {
      await run(['agent', 'prompt', pane, text])
      await confirmSubmitted(client, pane, undefined, text)
    },
    readPane(pane, lines) { return run(['pane', 'read', pane, '--lines', String(lines)]) },
    listAgents() { return run(['agent', 'list']) },
    listWorkspaces() { return run(['workspace', 'list']) },
    listTabs(workspace) { return run(['tab', 'list', '--workspace', workspace]) },
    async createTab(workspace, { label, cwd }) {
      const out = await run(['tab', 'create', '--workspace', workspace, '--label', label, '--no-focus', ...(cwd ? ['--cwd', cwd] : [])])
      const root = JSON.parse(out)?.result?.root_pane
      const pane = typeof root === 'string' ? root : root?.pane_id
      if (!pane) throw new Error(`herdr tab create returned no root pane: ${out.slice(0, 200)}`)
      return pane
    },
    async startClaude(pane, name, args) {
      await run(['agent', 'start', name, '--kind', 'claude', '--pane', pane, '--timeout', String(START_TIMEOUT_MS), '--', ...args], START_TIMEOUT_MS + 10_000)
    },
    reopenClosed(key) {
      return new Promise((resolve, reject) => {
        if (env.TELEGRAM_TEST_PRELOADED === '1') {
          reject(new Error('test guard: real panes.py reopen blocked'))
          return
        }
        execFile('python3', ['-I', PANES_PY, 'reopen', key], { timeout: START_TIMEOUT_MS + 30_000, env },
          (err, stdout, stderr) => (err ? reject(new Error(String(stderr || stdout).trim() || err.message)) : resolve()))
      })
    },
  }
  return client
}
