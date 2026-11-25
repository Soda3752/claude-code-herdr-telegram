#!/usr/bin/env bun
/**
 * Detached helper for the Telegram /restart command (DEMO-603). Started by the
 * plugin right before it types /exit into the coordinator's pane; waits for
 * the pane to drop back to a shell, then types `cd <repo> && ./start.sh`.
 *
 *   bun restart-coordinator.ts --pane w82:p4 --repo /path/to/Agents --state-dir ~/.claude/channels/telegram \
 *     [--timeout-ms 120000] [--interval-ms 1000]
 *
 * HERDR_BIN_PATH overrides the `herdr` binary (tests point it at a fake).
 * Everything is logged to <state-dir>/restart.log. Exit 0 = start.sh typed.
 */

import { execFile } from 'child_process'
import { appendFileSync } from 'fs'
import { join } from 'path'
import { RESTART_LOG_FILE, waitForShellThenStart } from '../src/commands/restart.ts'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const pane = arg('pane')
const repoDir = arg('repo')
const stateDir = arg('state-dir')
if (!pane || !repoDir || !stateDir) {
  process.stderr.write('usage: restart-coordinator.ts --pane <id> --repo <dir> --state-dir <dir>\n')
  process.exit(2)
}

const logFile = join(stateDir, RESTART_LOG_FILE)
const log = (line: string) => {
  try { appendFileSync(logFile, `${new Date().toISOString()} [restart ${process.pid}] ${line}\n`) } catch {}
}

// Under `bun test` only a fake herdr may be used.
if (process.env.TELEGRAM_TEST_PRELOADED === '1' && !process.env.HERDR_BIN_PATH) {
  log('test guard: refusing to run real herdr under bun test')
  process.exit(3)
}

const bin = process.env.HERDR_BIN_PATH || 'herdr'
const herdr = (args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(bin, args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr).trim() || err.message))
      else resolve(String(stdout))
    })
  })

const num = (v: string | undefined) => (v && Number.isFinite(Number(v)) ? Number(v) : undefined)

const result = await waitForShellThenStart(
  { herdr, sleep: ms => new Promise(r => setTimeout(r, ms)), now: Date.now, log },
  { pane, repoDir, timeoutMs: num(arg('timeout-ms')), intervalMs: num(arg('interval-ms')) },
).catch(err => {
  log(`failed: ${err instanceof Error ? err.message : String(err)}`)
  return 'error' as const
})
log(`result: ${result}`)
process.exit(result === 'started' ? 0 : 1)
