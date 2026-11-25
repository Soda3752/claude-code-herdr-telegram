/**
 * status: (chat_id, key) → message_id map for in-place progress messages.
 *
 * Lives in STATE_DIR/status-messages.json so a restarted plugin keeps editing
 * the same message. Keyed per chat: the same key in two chats is two entries.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { PluginContext } from './context.ts'

export type StatusEntry = { message_id: number; updated_at: string }

type StatusFile = { chats: Record<string, Record<string, StatusEntry>> }

export function statusFile(pc: PluginContext): string {
  return join(pc.paths.STATE_DIR, 'status-messages.json')
}

function load(pc: PluginContext): StatusFile {
  try {
    const parsed = JSON.parse(readFileSync(statusFile(pc), 'utf8')) as Partial<StatusFile>
    return { chats: parsed.chats ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      pc.log(`telegram channel: status-messages.json unreadable, starting empty: ${err}\n`)
    }
    return { chats: {} }
  }
}

// Atomic: a crash mid-write leaves the old file, never a truncated one.
function save(pc: PluginContext, file: StatusFile): void {
  const path = statusFile(pc)
  mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

export function getStatusMessage(pc: PluginContext, chat_id: string, key: string): number | undefined {
  return load(pc).chats[chat_id]?.[key]?.message_id
}

export function setStatusMessage(pc: PluginContext, chat_id: string, key: string, message_id: number): void {
  const file = load(pc)
  const chat = (file.chats[chat_id] ??= {})
  chat[key] = { message_id, updated_at: new Date().toISOString() }
  save(pc, file)
}

export function clearStatusMessage(pc: PluginContext, chat_id: string, key: string): void {
  const file = load(pc)
  const chat = file.chats[chat_id]
  if (!chat || !(key in chat)) return
  delete chat[key]
  if (Object.keys(chat).length === 0) delete file.chats[chat_id]
  save(pc, file)
}

// Calls for the same (chat_id, key) run one at a time, so two concurrent
// first calls can't both send a new message.
const queues = new WeakMap<PluginContext, Map<string, Promise<unknown>>>()

export function serializeStatus<T>(pc: PluginContext, chat_id: string, key: string, fn: () => Promise<T>): Promise<T> {
  let byKey = queues.get(pc)
  if (!byKey) queues.set(pc, (byKey = new Map()))
  const id = JSON.stringify([chat_id, key])
  const prev = byKey.get(id) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => {})
  byKey.set(id, tail)
  tail.then(() => { if (byKey!.get(id) === tail) byKey!.delete(id) })
  return run
}
