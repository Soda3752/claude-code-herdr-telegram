/**
 * Importing any plugin module — including server.ts — must have zero process
 * side effects. The original server.ts read .env, wrote bot.pid, SIGTERMed the
 * previous poller and started polling at module top level; on this machine that
 * previous poller is the coordinator's live bot.
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { resolvePaths } from '../src/config.ts'

const REAL_PID_FILE = join(homedir(), '.claude', 'channels', 'telegram', 'bot.pid')
const WATCHED_EVENTS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'unhandledRejection', 'uncaughtException'] as const

function snapshotRealPid() {
  if (!existsSync(REAL_PID_FILE)) return null
  return { content: readFileSync(REAL_PID_FILE, 'utf8'), mtimeMs: statSync(REAL_PID_FILE).mtimeMs }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

describe('import safety', () => {
  test('preload points state at a temp dir, never the real one', () => {
    const paths = resolvePaths(process.env)
    expect(paths.STATE_DIR).toBe(process.env.TELEGRAM_STATE_DIR!)
    expect(paths.STATE_DIR).not.toContain(join(homedir(), '.claude'))
    expect(process.env.TELEGRAM_BOT_TOKEN).toContain('TEST-FAKE-TOKEN')
  })

  test('importing server.ts and every src module has no side effects', async () => {
    const before = snapshotRealPid()
    const listenersBefore = WATCHED_EVENTS.map(e => process.listenerCount(e))
    const stdinBefore = process.stdin.listenerCount('end') + process.stdin.listenerCount('close')
    const tempBefore = readdirSync(process.env.TELEGRAM_STATE_DIR!)

    const server = await import('../server.ts')
    await import('../src/plugin.ts')
    await import('../src/inbound.ts')
    await import('../src/tools/index.ts')
    await import('../src/permissions.ts')
    await import('../src/approvals.ts')
    await import('../src/telegram.ts')
    await import('../src/access.ts')
    await import('../src/mcp.ts')
    expect(typeof server.main).toBe('function')

    // No signal / crash handlers installed, stdin untouched.
    expect(WATCHED_EVENTS.map(e => process.listenerCount(e))).toEqual(listenersBefore)
    expect(process.stdin.listenerCount('end') + process.stdin.listenerCount('close')).toBe(stdinBefore)

    // Nothing written into the (temp) state dir: no bot.pid, no access.json.
    expect(readdirSync(process.env.TELEGRAM_STATE_DIR!)).toEqual(tempBefore)
    expect(existsSync(join(process.env.TELEGRAM_STATE_DIR!, 'bot.pid'))).toBe(false)

    // The real bot.pid is byte-for-byte unchanged and its owner is still alive.
    const after = snapshotRealPid()
    expect(after).toEqual(before)
    if (before) {
      const pid = parseInt(before.content, 10)
      expect(isAlive(pid)).toBe(true)
      console.log(`[import-safety] real bot.pid=${pid} unchanged (mtime ${before.mtimeMs}), process alive`)
    }
  })
})
