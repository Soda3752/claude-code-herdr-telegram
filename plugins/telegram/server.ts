#!/usr/bin/env bun
/**
 * Telegram channel for Claude Code.
 *
 * Self-contained MCP server with full access control: pairing, allowlists,
 * group support with mention-triggering. State lives in
 * ~/.claude/channels/telegram/access.json — managed by the /telegram:access skill.
 *
 * Telegram's Bot API has no history or search. Reply-only tools.
 *
 * Fork of claude-plugins-official/telegram 0.0.7, split into src/ modules.
 * This file is assembly + main() only. Every process-level side effect (.env
 * loading, bot.pid takeover, signal handlers, stdio transport, polling) happens
 * inside main(), which runs only when this file is the entry point — importing
 * it is inert.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import { checkApprovals } from './src/approvals.ts'
import { loadEnvFile, resolvePaths, teeLog, type Paths } from './src/config.ts'
import { createPlugin } from './src/plugin.ts'
import { isTelegramServer } from './src/processInfo.ts'
import { runPolling } from './src/telegram.ts'
// --- DEMO-601 ---
import { registerCommandMenu } from './src/commands/index.ts'

// Telegram allows exactly one getUpdates consumer per token. If a previous
// session crashed (SIGKILL, terminal closed) its server.ts grandchild can
// survive as an orphan and hold the slot forever, so every new session sees
// 409 Conflict. Kill any stale holder before we start polling.
function replaceStalePoller(paths: Paths): void {
  const { STATE_DIR, PID_FILE } = paths
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  try {
    const stale = parseInt(readFileSync(PID_FILE, 'utf8'), 10)
    if (stale > 1 && stale !== process.pid) {
      process.kill(stale, 0)
      // PID files race with OS PID recycling — verify the holder is actually a
      // server.ts process before SIGTERM. Otherwise a recycled PID can point at
      // our own bun-run wrapper (kills our stdin → immediate self-shutdown) or
      // an unrelated user process.
      if (isTelegramServer(stale)) {
        process.stderr.write(`telegram channel: replacing stale poller pid=${stale}\n`)
        process.kill(stale, 'SIGTERM')
      }
    }
  } catch {}
  writeFileSync(PID_FILE, String(process.pid))
}

export async function main(): Promise<void> {
  const paths = resolvePaths(process.env)
  loadEnvFile(paths.ENV_FILE, process.env)

  const TOKEN = process.env.TELEGRAM_BOT_TOKEN
  const STATIC = process.env.TELEGRAM_ACCESS_MODE === 'static'

  if (!TOKEN) {
    process.stderr.write(
      `telegram channel: TELEGRAM_BOT_TOKEN required\n` +
      `  set in ${paths.ENV_FILE}\n` +
      `  format: TELEGRAM_BOT_TOKEN=123456789:AAH...\n`,
    )
    process.exit(1)
  }

  replaceStalePoller(paths)

  // Last-resort safety net — without these the process dies silently on any
  // unhandled promise rejection. With them it logs and keeps serving tools.
  process.on('unhandledRejection', err => {
    process.stderr.write(`telegram channel: unhandled rejection: ${err}\n`)
  })
  process.on('uncaughtException', err => {
    process.stderr.write(`telegram channel: uncaught exception: ${err}\n`)
  })

  // Also written to STATE_DIR/plugin.log: Claude Code doesn't keep our stderr.
  const log = teeLog(join(paths.STATE_DIR, 'plugin.log'))
  const pc = createPlugin({ token: TOKEN, paths, isStatic: STATIC, log })
  const { bot, mcp, state } = pc

  if (!STATIC) setInterval(() => checkApprovals(pc), 5000).unref()

  await mcp.connect(new StdioServerTransport())

  // When Claude Code closes the MCP connection, stdin gets EOF. Without this
  // the bot keeps polling forever as a zombie, holding the token and blocking
  // the next session with 409 Conflict.
  function shutdown(): void {
    if (state.shuttingDown) return
    state.shuttingDown = true
    process.stderr.write('telegram channel: shutting down\n')
    try {
      if (parseInt(readFileSync(paths.PID_FILE, 'utf8'), 10) === process.pid) rmSync(paths.PID_FILE)
    } catch {}
    // bot.stop() signals the poll loop to end; the current getUpdates request
    // may take up to its long-poll timeout to return. Force-exit after 2s.
    setTimeout(() => process.exit(0), 2000)
    void Promise.resolve(bot.stop()).finally(() => process.exit(0))
  }
  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  // Windows 沒有 SIGHUP；註冊它在 Windows 上無害但永遠不會觸發，靠 stdin EOF 與看門狗收尾。
  if (process.platform !== 'win32') process.on('SIGHUP', shutdown)

  // Orphan watchdog: belt-and-suspenders for the stdin 'end'/'close' handlers
  // above. Stdin is the MCP transport pipe inherited straight from the CLI; the
  // kernel closes it on any CLI death (clean, crash, SIGKILL, OOM) regardless of
  // intermediate wrappers. A ppid-change check used to live here but it
  // false-fires when the bun-run/shell wrapper exits or execs during normal
  // startup and we get reparented to init.
  setInterval(() => {
    if (process.stdin.destroyed || process.stdin.readableEnded) shutdown()
  }, 5000).unref()

  // --- DEMO-601 --- per-chat command menu for allowlisted DMs
  void registerCommandMenu(pc)

  void runPolling({
    bot,
    log,
    isShuttingDown: () => state.shuttingDown,
    onUsername: name => { state.botUsername = name },
  })

  // --- DEMO-602 --- pane event file → channel notifications (after mcp.connect).
  const { startPaneEventWatcher } = await import('./src/paneEvents.ts')
  startPaneEventWatcher(pc)

  // --- DEMO-598 --- send undelivered text now (left by the previous instance)
  // and every 60s (queued during a network outage). Timer is unref'd.
  const { startRedeliveryLoop } = await import('./src/delivery.ts')
  startRedeliveryLoop(pc)

  // Silent status card after each turn that answered on Telegram. Timer is unref'd.
  const { startTurnStatusWatcher } = await import('./src/turnStatus.ts')
  startTurnStatusWatcher(pc)
}

if (import.meta.main) await main()
