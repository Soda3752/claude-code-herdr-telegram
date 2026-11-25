/**
 * /restart plumbing (DEMO-603).
 *
 * The plugin is a child of the coordinator's Claude Code, so it dies the
 * moment Claude exits. /restart therefore starts a detached helper
 * (scripts/restart-coordinator.ts) first and only then types /exit. The
 * helper waits for the pane to drop back to a shell and types
 * the platform's start command (`cd <repo> && ./start.sh`, or start.ps1 on Windows).
 *
 * This module is side-effect free on import: the helper script imports
 * waitForShellThenStart from here, and so do the tests (with a fake herdr).
 */

import { spawn } from 'child_process'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

/** plugins/telegram */
export const PLUGIN_DIR = resolve(import.meta.dir, '../..')
/** Repo root: two levels above plugins/telegram. start.sh lives here. */
export const REPO_DIR = resolve(PLUGIN_DIR, '../..')
export const RESTART_SCRIPT = join(PLUGIN_DIR, 'scripts', 'restart-coordinator.ts')

/** A second /restart within this window of the last one is refused. */
export const RESTART_COOLDOWN_MS = 60_000
export const RESTART_GUARD_FILE = 'restart-guard.json'
export const RESTART_LOG_FILE = 'restart.log'

// --- restart loop guard -----------------------------------------------------

export function lastRestartAt(stateDir: string): number | undefined {
  try {
    const at = JSON.parse(readFileSync(join(stateDir, RESTART_GUARD_FILE), 'utf8')).lastRestartAt
    return typeof at === 'number' ? at : undefined
  } catch {
    return undefined
  }
}

export function recordRestart(stateDir: string, now: number): void {
  writeFileSync(join(stateDir, RESTART_GUARD_FILE), JSON.stringify({ lastRestartAt: now }) + '\n')
}

/** ms left before another /restart is allowed; 0 when allowed. */
export function restartCooldownLeft(stateDir: string, now: number): number {
  const last = lastRestartAt(stateDir)
  if (last === undefined) return 0
  const left = last + RESTART_COOLDOWN_MS - now
  return left > 0 ? left : 0
}

/** 啟動腳本檔名：Windows 用 start.ps1，其他平台用 start.sh。 */
export function startScriptName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'start.ps1' : 'start.sh'
}

export function startScriptExists(repoDir: string, platform: NodeJS.Platform = process.platform): boolean {
  return existsSync(join(repoDir, startScriptName(platform)))
}

// --- spawning the helper ----------------------------------------------------

/** Starts a process that must outlive the plugin. Tests inject a recorder. */
export type Spawner = (cmd: string, args: string[]) => void

/** Production spawner: detached, no stdio, unref'd — survives the plugin's death. */
export function createDetachedSpawner(env: NodeJS.ProcessEnv = process.env): Spawner {
  return (cmd, args) => {
    // Under `bun test` this would really restart the coordinator. Tests must
    // inject a fake Spawner.
    if (env.TELEGRAM_TEST_PRELOADED === '1') {
      throw new Error(`test guard: real spawn blocked: ${cmd} ${args.slice(0, 1).join(' ')}`)
    }
    // windowsHide：Windows 上 detached 會另開一個 console 視窗，藏起來
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {}) // the helper logs its own failures to STATE_DIR
    child.unref()
  }
}

export function restartScriptArgs(o: { script: string; pane: string; repoDir: string; stateDir: string }): string[] {
  return [o.script, '--pane', o.pane, '--repo', o.repoDir, '--state-dir', o.stateDir]
}

// --- the helper's wait loop -------------------------------------------------

export type WaitDeps = {
  /** Runs `herdr <args>` and returns stdout. */
  herdr(args: string[]): Promise<string>
  sleep(ms: number): Promise<void>
  now(): number
  log(line: string): void
}

export type WaitOpts = {
  pane: string
  repoDir: string
  /** Give up (and type nothing) after this long. */
  timeoutMs?: number
  intervalMs?: number
}

export type WaitResult = 'started' | 'timeout' | 'pane-gone'

/** Shell-safe single-quoted string. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 打進 pane 的啟動指令。
 * Windows：pane 的 shell 可能是 PowerShell 5（不支援 &&）或 cmd，所以不用 cd，
 * 直接用 `powershell -File` 執行 start.ps1（腳本自己會切到所在目錄）。雙引號在兩種 shell 都通用，
 * Windows 路徑本身不會含雙引號。
 */
export function startCommand(repoDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const script = `${repoDir.replace(/[\\/]+$/, '')}\\start.ps1`
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}"`
  }
  return `cd ${shQuote(repoDir)} && ./start.sh`
}

/**
 * "Claude has exited" criterion: `herdr pane get <pane>` reports no `claude`
 * agent for the pane. Herdr tags a pane with `agent: "claude"` while Claude
 * Code is its foreground process; a plain shell pane has no `agent` field
 * (and `agent_status: "unknown"`). The criterion must hold on 2 polls in a
 * row, so a momentary blip while Claude is still tearing down can't make us
 * type into a half-closed TUI.
 *
 * Typing only happens after that. Anything else — timeout, the pane
 * vanishing, herdr failing 3 times in a row — ends the loop without typing.
 */
export async function waitForShellThenStart(deps: WaitDeps, opts: WaitOpts): Promise<WaitResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  const intervalMs = opts.intervalMs ?? 1_000
  const STABLE_POLLS = 2
  const MAX_ERRORS = 3
  const deadline = deps.now() + timeoutMs
  let shellPolls = 0
  let errors = 0

  deps.log(`waiting for ${opts.pane} to exit Claude (timeout ${timeoutMs}ms)`)
  while (deps.now() < deadline) {
    await deps.sleep(intervalMs)
    let agent: unknown
    try {
      const out = JSON.parse(await deps.herdr(['pane', 'get', opts.pane]))
      const pane = out?.result?.pane
      if (!pane || typeof pane !== 'object') throw new Error(`unexpected pane get output`)
      agent = pane.agent
      errors = 0
    } catch (err) {
      errors++
      deps.log(`pane get failed (${errors}/${MAX_ERRORS}): ${err instanceof Error ? err.message : String(err)}`)
      if (errors >= MAX_ERRORS) {
        deps.log(`giving up: pane ${opts.pane} unreadable`)
        return 'pane-gone'
      }
      continue
    }
    shellPolls = agent === 'claude' ? 0 : shellPolls + 1
    if (shellPolls >= STABLE_POLLS) {
      const cmd = startCommand(opts.repoDir)
      deps.log(`pane is a shell; typing: ${cmd}`)
      await deps.herdr(['pane', 'send-text', opts.pane, cmd])
      await deps.herdr(['agent', 'send-keys', opts.pane, 'enter'])
      deps.log('start command sent')
      return 'started'
    }
  }
  deps.log(`giving up: Claude still running in ${opts.pane} after ${timeoutMs}ms; typed nothing`)
  return 'timeout'
}
