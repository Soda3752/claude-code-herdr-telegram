/**
 * Private-chat topics (DEMO-600): one topic per Herdr workspace.
 *
 * (chat_id, workspace) → message_thread_id lives in STATE_DIR/topics.json,
 * written atomically. The ledger stores the workspace name, never the thread
 * id, so a queued message resolves its thread at send time and a recreated
 * topic never leaves a stale id behind.
 *
 *   no mapping ──createForumTopic ok──▶ mapped (+ seed message, empty topics don't show on phones)
 *   no mapping ──createForumTopic fails──▶ caller sends to the main chat with "[<workspace>] ", nothing saved
 *   mapped ──"thread not found" twice──▶ caller sends to the main chat with the prefix, mapping cleared
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { GrammyError } from 'grammy'
import type { PluginContext } from './context.ts'
import { topicIconFor } from './topicIcon.ts'

export type TopicEntry = { thread_id: number; created_at: string }

type TopicFile = { chats: Record<string, Record<string, TopicEntry>> }

// Bot API caps a topic name at 128 characters.
const MAX_TOPIC_NAME = 128

export function topicsFile(pc: PluginContext): string {
  return join(pc.paths.STATE_DIR, 'topics.json')
}

function load(pc: PluginContext): TopicFile {
  try {
    const parsed = JSON.parse(readFileSync(topicsFile(pc), 'utf8')) as Partial<TopicFile>
    return { chats: parsed.chats ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      pc.log(`telegram channel: topics.json unreadable, starting empty: ${err}\n`)
    }
    return { chats: {} }
  }
}

// Atomic: a crash mid-write leaves the old file, never a truncated one.
function save(pc: PluginContext, file: TopicFile): void {
  const path = topicsFile(pc)
  mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

/** "[my-app] " — marks a topic message that had to go to the main chat. */
export function topicPrefix(workspace: string): string {
  return `[${workspace}] `
}

export function seedText(workspace: string): string {
  return `# ${workspace} 的訊息會出現在這裡`
}

/** Validate a tool's optional `topic` argument. */
export function parseTopic(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('topic must be a non-empty string (Herdr workspace name)')
  return raw.trim()
}

export function getThread(pc: PluginContext, chat_id: string, workspace: string): number | undefined {
  return load(pc).chats[chat_id]?.[workspace]?.thread_id
}

/** Chats that have at least one topic. */
export function topicChats(pc: PluginContext): string[] {
  return Object.keys(load(pc).chats)
}

/** Inbound: which workspace a thread belongs to, if any. */
export function workspaceForThread(pc: PluginContext, chat_id: string, thread_id: number): string | undefined {
  const chat = load(pc).chats[chat_id]
  if (!chat) return undefined
  return Object.entries(chat).find(([, t]) => t.thread_id === thread_id)?.[0]
}

/**
 * Inbound: remember a topic the user created by hand. Telegram never lists a
 * group's topics, but a message in one carries the topic's creation message
 * (reply_to_message.forum_topic_created) unless it replies to something else.
 */
// forum_topic_created keeps the name the topic was created with, so a known
// thread is never renamed from it; only a rename (`renamed`, from
// forum_topic_edited) replaces the existing name.
export function learnThread(pc: PluginContext, chat_id: string, name: string, thread_id: number, renamed = false): void {
  const file = load(pc)
  const chat = (file.chats[chat_id] ??= {})
  if (chat[name]?.thread_id === thread_id) return
  const known = Object.keys(chat).filter(k => chat[k]!.thread_id === thread_id)
  if (known.length && !renamed) return
  for (const k of known) delete chat[k]
  chat[name] = { thread_id, created_at: new Date().toISOString() }
  save(pc, file)
  pc.log(`telegram channel: learned topic "${name}" = thread ${thread_id} in ${chat_id}\n`)
}

/** Drop the mapping, but only if it still points at `thread_id` (a newer topic may have replaced it). */
export function clearThread(pc: PluginContext, chat_id: string, workspace: string, thread_id: number): void {
  const file = load(pc)
  const chat = file.chats[chat_id]
  if (chat?.[workspace]?.thread_id !== thread_id) return
  delete chat[workspace]
  if (Object.keys(chat).length === 0) delete file.chats[chat_id]
  save(pc, file)
}

export function isThreadNotFound(err: unknown): boolean {
  return err instanceof GrammyError && err.description.toLowerCase().includes('thread not found')
}

// One createForumTopic per (chat, workspace) at a time: concurrent first
// sends share the same promise instead of creating two topics.
const creating = new WeakMap<PluginContext, Map<string, Promise<number | undefined>>>()

/**
 * The thread for this workspace, creating the topic on first use. Returns
 * undefined when the topic can't be created (e.g. topics not enabled for the
 * bot's private chats) — the caller falls back to the main chat. Nothing is
 * saved then, so the next send tries again.
 */
export function ensureTopic(pc: PluginContext, chat_id: string, workspace: string): Promise<number | undefined> {
  const existing = getThread(pc, chat_id, workspace)
  if (existing != null) return Promise.resolve(existing)
  let byKey = creating.get(pc)
  if (!byKey) creating.set(pc, (byKey = new Map()))
  const id = JSON.stringify([chat_id, workspace])
  const inflight = byKey.get(id)
  if (inflight) return inflight
  const run = createTopic(pc, chat_id, workspace).finally(() => byKey!.delete(id))
  byKey.set(id, run)
  return run
}

async function createTopic(pc: PluginContext, chat_id: string, workspace: string): Promise<number | undefined> {
  let thread_id: number
  try {
    const icon_custom_emoji_id = await topicIconFor(pc, workspace)
    const topic = await pc.bot.api.createForumTopic(chat_id, workspace.slice(0, MAX_TOPIC_NAME),
      icon_custom_emoji_id ? { icon_custom_emoji_id } : {})
    thread_id = topic.message_thread_id
  } catch (err) {
    pc.log(`telegram channel: createForumTopic "${workspace}" in ${chat_id} failed, sending to the main chat: ${err}\n`)
    return undefined
  }
  const file = load(pc)
  ;(file.chats[chat_id] ??= {})[workspace] = { thread_id, created_at: new Date().toISOString() }
  save(pc, file)
  // Seed: an empty topic doesn't show up on phones. Best effort, silent.
  await pc.bot.api.sendMessage(chat_id, seedText(workspace), { message_thread_id: thread_id, disable_notification: true })
    .catch(err => pc.log(`telegram channel: seed message for topic "${workspace}" failed: ${err}\n`))
  return thread_id
}
