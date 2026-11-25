/**
 * Delivery ledger: every outgoing text sendMessage is written here before it
 * is sent, so a crash or restart can't silently lose it.
 *
 *   pending ──send starts──▶ attempting ──Telegram ok──▶ delivered
 *   attempting ──network error──▶ pending (backoff, retry ≤ 3, then queued)
 *   attempting ──timeout / API error──▶ failed (never resent: it may have arrived)
 *   pending | attempting ──every 60s and at startup──▶ resent by redeliverPending()
 *   pending | attempting older than 24h ──▶ failed ('expired')
 *
 * Scope: text sendMessage only. Attachments, edits, deletes and reactions are
 * not ledgered (see README).
 *
 * Lives in STATE_DIR/delivery-ledger.json, written atomically. Finished
 * entries (delivered / failed) are pruned after RETENTION_MS.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { PluginContext } from './context.ts'
import type { AskRecord } from './ask.ts'

export type LedgerState = 'pending' | 'attempting' | 'delivered' | 'failed'

/** Why an entry ended in `failed`. */
export type FailReason =
  | 'api_error' // Telegram rejected it (4xx: chat not found, bot blocked, …)
  | 'timeout' // may have been delivered; not retried, not resent
  | 'aborted' // an earlier chunk of the same reply failed; never attempted
  | 'expired' // still undelivered after EXPIRY_MS
  | 'superseded' // a newer progress message for the same status key exists

/**
 * What a resent message must update once Telegram returns its new message_id.
 * Plain data (JSON) so it survives a restart.
 */
export type Origin =
  | {
      kind: 'ask'
      /** The questionnaire record minus what only exists once posted. */
      ask: Omit<AskRecord, 'status' | 'message_id' | 'topic'>
    }
  | { kind: 'status'; chat_id: string; key: string; final: boolean; replaces?: number }

export type LedgerEntry = {
  id: string
  chat_id: string
  text: string
  /** Telegram sendMessage options as JSON (reply_markup, parse_mode, …). */
  options: Record<string, unknown>
  /** Herdr workspace whose topic this goes to. The thread id is resolved at send time, never stored. */
  topic?: string
  origin?: Origin
  state: LedgerState
  /** Number of send attempts made so far (across restarts). */
  attempts: number
  created_at: string
  updated_at: string
  /** Plugin instance that last touched the entry (diagnostics only). */
  owner: string
  /** Chunks of one reply share a group and are sent in `seq` order. */
  group?: string
  seq?: number
  /** Sent with the "♻️ 可能重複" prefix (a previous attempt may have arrived). */
  recovered?: boolean
  message_id?: number
  last_error?: string
  /** On failed: why. On pending: 'network' = queued after the sync retries ran out. */
  reason?: FailReason | 'network'
}

type LedgerFile = { entries: Record<string, LedgerEntry> }

export const RETENTION_MS = 24 * 60 * 60 * 1000
export const EXPIRY_MS = 24 * 60 * 60 * 1000

export function ledgerFile(pc: PluginContext): string {
  return join(pc.paths.STATE_DIR, 'delivery-ledger.json')
}

export function loadLedger(pc: PluginContext): LedgerFile {
  try {
    const parsed = JSON.parse(readFileSync(ledgerFile(pc), 'utf8')) as Partial<LedgerFile>
    return { entries: parsed.entries ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      pc.log(`telegram channel: delivery-ledger.json unreadable, starting empty: ${err}\n`)
    }
    return { entries: {} }
  }
}

function prune(file: LedgerFile, now: number): void {
  for (const [id, e] of Object.entries(file.entries)) {
    const finished = e.state === 'delivered' || e.state === 'failed'
    if (finished && now - Date.parse(e.updated_at) > RETENTION_MS) delete file.entries[id]
  }
}

// Atomic: a crash mid-write leaves the old file, never a truncated one.
export function saveLedger(pc: PluginContext, file: LedgerFile): void {
  prune(file, Date.now())
  const path = ledgerFile(pc)
  mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * Read-modify-write one entry. Synchronous end to end, so two async senders
 * in the same process can't interleave between load and save.
 */
export function updateEntry(pc: PluginContext, id: string, patch: Partial<LedgerEntry>): LedgerEntry | undefined {
  const file = loadLedger(pc)
  const e = file.entries[id]
  if (!e) return undefined
  Object.assign(e, patch, { updated_at: new Date().toISOString() })
  saveLedger(pc, file)
  return e
}

export function addEntries(pc: PluginContext, entries: LedgerEntry[]): void {
  const file = loadLedger(pc)
  for (const e of entries) file.entries[e.id] = e
  saveLedger(pc, file)
}
