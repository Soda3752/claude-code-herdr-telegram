/**
 * State paths and static limits.
 *
 * Pure: importing this module touches nothing on disk. Paths are computed from
 * an env object so tests can point everything at a temp dir.
 */

import { appendFileSync, readFileSync, chmodSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export type Paths = {
  STATE_DIR: string
  ACCESS_FILE: string
  APPROVED_DIR: string
  ENV_FILE: string
  INBOX_DIR: string
  PID_FILE: string
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const STATE_DIR = env.TELEGRAM_STATE_DIR
    ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'channels', 'telegram')
  return {
    STATE_DIR,
    ACCESS_FILE: join(STATE_DIR, 'access.json'),
    APPROVED_DIR: join(STATE_DIR, 'approved'),
    ENV_FILE: join(STATE_DIR, '.env'),
    INBOX_DIR: join(STATE_DIR, 'inbox'),
    PID_FILE: join(STATE_DIR, 'bot.pid'),
  }
}

// Load ~/.claude/channels/telegram/.env into process.env. Real env wins.
// Plugin-spawned servers don't get an env block — this is where the token lives.
// Only main() calls this.
export function loadEnvFile(envFile: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    // Token is a credential — lock to owner. No-op on Windows (would need ACLs).
    chmodSync(envFile, 0o600)
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m && env[m[1]] === undefined) env[m[1]] = m[2]
    }
  } catch {}
}

export const MAX_CHUNK_LIMIT = 4096
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

// .jpg/.jpeg/.png/.gif/.webp go as photos (Telegram compresses + shows inline);
// everything else goes as documents (raw file, no compression).
export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])

export type Log = (msg: string) => void
export const stderrLog: Log = msg => { process.stderr.write(msg) }

/**
 * stderr plus an append-only file. Claude Code doesn't keep an MCP server's
 * stderr, so without the file a failure like createForumTopic is invisible.
 */
export function teeLog(file: string): Log {
  return msg => {
    process.stderr.write(msg)
    try {
      appendFileSync(file, `${new Date().toISOString()} ${msg}`, { mode: 0o600 })
    } catch {
      // Logging must never take the plugin down.
    }
  }
}
