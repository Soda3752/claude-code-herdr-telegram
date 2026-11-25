/**
 * Wires the modules into one plugin instance. No process-level side effects:
 * no env loading, no pid file, no signal handlers, no polling, no transport.
 * Those live in server.ts main(). Tests call createPlugin() with a fake bot.
 */

import type { Bot } from 'grammy'
import { createAccessStore } from './access.ts'
import { stderrLog, type Log, type Paths } from './config.ts'
import type { PluginContext } from './context.ts'
import { registerCommands, registerInboundMessages } from './inbound.ts'
import { createMcpServer } from './mcp.ts'
import { registerPermissionCallbacks, registerPermissionRequests } from './permissions.ts'
import { createBot } from './telegram.ts'
import { registerTools } from './tools/index.ts'
// --- DEMO-601 ---
import { createHerdrCli, type HerdrClient } from './commands/index.ts'
// --- DEMO-597 ---
import { registerAsk } from './ask.ts'
import { registerTopicBinding } from './topicBinding.ts'

export type PluginOptions = {
  token: string
  paths: Paths
  isStatic?: boolean
  /** Inject a pre-built bot (tests install a fake-Telegram transformer on it). */
  bot?: Bot
  /** Inject the fetch used for file downloads. Defaults to global fetch. */
  fetch?: typeof fetch
  log?: Log
  /** Normally learned from getMe when polling starts; tests can preset it. */
  botUsername?: string
  // --- DEMO-601 ---
  herdr?: HerdrClient
  /** Defaults to process.env.HERDR_PANE_ID. */
  herdrPaneId?: string
}

export function createPlugin(opts: PluginOptions): PluginContext {
  const log = opts.log ?? stderrLog
  const state = { botUsername: opts.botUsername ?? '', shuttingDown: false }
  const bot = opts.bot ?? createBot(opts.token)
  const access = createAccessStore({
    paths: opts.paths,
    isStatic: opts.isStatic ?? false,
    log,
    getBotUsername: () => state.botUsername,
  })
  const mcp = createMcpServer()

  const pc: PluginContext = {
    token: opts.token,
    paths: opts.paths,
    bot,
    mcp,
    access,
    fetch: opts.fetch ?? ((input, init) => fetch(input, init)),
    log,
    state,
    pendingPermissions: new Map(),
    // --- DEMO-601 ---
    herdr: opts.herdr ?? createHerdrCli(),
    herdrPaneId: opts.herdrPaneId ?? (process.env.HERDR_PANE_ID || undefined),
  }

  registerPermissionRequests(pc)
  registerTools(pc)
  // --- DEMO-597 --- ask buttons + "其他" text capture. Must precede commands,
  // permission callbacks and inbound text: it passes non-ask updates to next().
  registerAsk(pc)
  // Bound workspace topics go straight to their pane. After ask (its "其他"
  // capture wins), before permission callbacks (they swallow unknown data).
  registerTopicBinding(pc)
  // Order matters: commands before plain message:text handlers.
  registerCommands(pc)
  registerPermissionCallbacks(pc)
  registerInboundMessages(pc)

  // Without this, any throw in a message handler stops polling permanently
  // (grammy's default error handler calls bot.stop() and rethrows).
  bot.catch(err => {
    log(`telegram channel: handler error (polling continues): ${err.error}\n`)
  })

  return pc
}
