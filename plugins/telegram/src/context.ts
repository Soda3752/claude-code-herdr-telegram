/**
 * The shared handle every module receives. Built once by createPlugin();
 * nothing here is a module-level singleton, so tests can build as many
 * isolated plugins as they like.
 */

import type { Bot } from 'grammy'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { AccessStore } from './access.ts'
import type { Log, Paths } from './config.ts'
// --- DEMO-601 ---
import type { HerdrClient } from './commands/herdr.ts'

export type PermissionDetails = { tool_name: string; description: string; input_preview: string }

export type PluginContext = {
  token: string
  paths: Paths
  bot: Bot
  mcp: Server
  access: AccessStore
  /** Used for file downloads (api.telegram.org/file/...). Injected in tests. */
  fetch: typeof fetch
  log: Log
  state: {
    botUsername: string
    shuttingDown: boolean
  }
  /** Stores full permission details for "See more" expansion keyed by request_id. */
  pendingPermissions: Map<string, PermissionDetails>
  // --- DEMO-601 ---
  /** Herdr access for Telegram slash commands. Tests replace it with a fake. */
  herdr: HerdrClient
  /** The coordinator's own pane (HERDR_PANE_ID). Commands refuse to run without it. */
  herdrPaneId: string | undefined
}
