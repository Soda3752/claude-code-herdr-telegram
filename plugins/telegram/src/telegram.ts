/**
 * Telegram network layer: bot construction, message chunking, file URLs,
 * and the long-polling loop.
 *
 * Every Telegram API call in this plugin goes through `bot.api` (or ctx.api,
 * which inherits bot.api's transformers), so tests swap the whole network by
 * installing one grammy transformer — see test/fakeTelegram.ts.
 */

import { Bot, GrammyError, type BotConfig, type Context } from 'grammy'
import type { Log } from './config.ts'

export function createBot(token: string, config?: BotConfig<Context>): Bot {
  return new Bot(token, config)
}

export function fileUrl(token: string, filePath: string): string {
  return `https://api.telegram.org/file/bot${token}/${filePath}`
}

// Telegram caps messages at 4096 chars. Split long replies, preferring
// paragraph boundaries when chunkMode is 'newline'.
export function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      // Prefer the last double-newline (paragraph), then single newline,
      // then space. Fall back to hard cut.
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

export const BOT_COMMANDS = [
  { command: 'start', description: 'Welcome and setup guide' },
  { command: 'help', description: 'What this bot can do' },
  { command: 'status', description: 'Check your pairing status' },
]

// Retry polling with backoff on any error. Previously only 409 was retried —
// a single ETIMEDOUT/ECONNRESET/DNS failure rejected bot.start(), the catch
// returned, and polling stopped permanently while the process stayed alive
// (MCP stdin keeps it running). Outbound tools kept working but the bot was
// deaf to inbound messages until a full restart.
export async function runPolling(opts: {
  bot: Bot
  log: Log
  isShuttingDown: () => boolean
  onUsername: (username: string) => void
}): Promise<void> {
  const { bot, log, isShuttingDown, onUsername } = opts
  for (let attempt = 1; ; attempt++) {
    try {
      await bot.start({
        onStart: info => {
          attempt = 0
          onUsername(info.username)
          log(`telegram channel: polling as @${info.username}\n`)
          void bot.api.setMyCommands(
            BOT_COMMANDS,
            { scope: { type: 'all_private_chats' } },
          ).catch(() => {})
        },
      })
      return // bot.stop() was called — clean exit from the loop
    } catch (err) {
      if (isShuttingDown()) return
      // bot.stop() mid-setup rejects with grammy's "Aborted delay" — expected, not an error.
      if (err instanceof Error && err.message === 'Aborted delay') return
      const is409 = err instanceof GrammyError && err.error_code === 409
      if (is409 && attempt >= 8) {
        log(
          `telegram channel: 409 Conflict persists after ${attempt} attempts — ` +
          `another poller is holding the bot token (stray 'bun server.ts' process or a second session). Exiting.\n`,
        )
        return
      }
      const delay = Math.min(1000 * attempt, 15000)
      const detail = is409
        ? `409 Conflict${attempt === 1 ? ' — another instance is polling (zombie session, or a second Claude Code running?)' : ''}`
        : `polling error: ${err}`
      log(`telegram channel: ${detail}, retrying in ${delay / 1000}s\n`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
}
