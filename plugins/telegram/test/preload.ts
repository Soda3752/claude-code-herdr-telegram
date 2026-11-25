/**
 * bun test preload (see bunfig.toml). Runs before any test file imports
 * plugin code.
 *
 * 1. TELEGRAM_STATE_DIR → a fresh mkdtemp dir, so resolvePaths() can never
 *    land on the real ~/.claude/channels/telegram (bot.pid, .env, access.json).
 * 2. TELEGRAM_BOT_TOKEN → an obviously fake token.
 * 3. Global fetch to api.telegram.org throws — a last line of defence in case
 *    a test forgets to inject the fake fetch. (grammy itself uses node-fetch,
 *    so the fake bot also gets a throwing client.fetch; see fakeTelegram.ts.)
 */

import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

export const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), 'tg-plugin-test-'))

process.env.TELEGRAM_STATE_DIR = TEST_STATE_ROOT
process.env.TELEGRAM_BOT_TOKEN = '123456789:TEST-FAKE-TOKEN-not-a-real-bot'
delete process.env.TELEGRAM_ACCESS_MODE
process.env.TELEGRAM_TEST_PRELOADED = '1'

const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url.includes('api.telegram.org')) {
    throw new Error(`test guard: real network call to Telegram blocked: ${url}`)
  }
  return realFetch(input, init)
}) as typeof fetch

afterAll(() => {
  rmSync(TEST_STATE_ROOT, { recursive: true, force: true })
})

// --- DEMO-598 --- delivery retries back off without real sleeps in tests.
process.env.TELEGRAM_DELIVERY_BACKOFF_MS = '0'
