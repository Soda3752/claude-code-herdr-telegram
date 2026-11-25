/**
 * Central send layer for outgoing text messages. Every tool's text
 * sendMessage goes through here so it is ledgered (see ledger.ts), retried on
 * network errors, and resent after a restart.
 *
 * Send options travel as one object (`SendOptions`), never positional args,
 * so later features (topic routing, thread-not-found fallback) can add fields
 * without touching every caller.
 *
 * Error policy:
 *   network error (HttpError, not a timeout) → back off base·2ⁿ, retry ≤ 3 times;
 *                                               still down → stays pending (queued), the
 *                                               background sweep sends it, expires after 24h
 *   timeout                                   → failed, no retry, no resend: it may have arrived
 *   Telegram API error (GrammyError)          → failed, no retry
 *
 * Topic routing (DEMO-600) sits inside one send, below the policy above:
 * "thread not found" is an API error, not a network one — retried once on the
 * same thread, then the message goes to the main chat with "[<workspace>] "
 * and the mapping is cleared. It never counts as a network retry.
 */

import { randomBytes } from 'crypto'
import { GrammyError, HttpError, type Api } from 'grammy'
import type { Message } from 'grammy/types'
import { loadAsks, saveAsks } from './ask.ts'
import type { PluginContext } from './context.ts'
import { addEntries, EXPIRY_MS, loadLedger, updateEntry, type LedgerEntry, type Origin } from './ledger.ts'
import { clearStatusMessage, getStatusMessage, setStatusMessage } from './statusMessages.ts'
import { clearThread, ensureTopic, isThreadNotFound, topicPrefix } from './topics.ts'

export type SendOptions = NonNullable<Parameters<Api['sendMessage']>[2]>

export type OutgoingText = {
  chat_id: string
  text: string
  options?: SendOptions
  /** Herdr workspace name: send into that private-chat topic (resolved at send time, see topics.ts). */
  topic?: string
  /** What to update if this message is resent after a restart. */
  origin?: Origin
}

export const MAX_RETRIES = 3
export const RECOVERED_PREFIX = '♻️ 可能重複\n'

export type DeliveryConfig = {
  /** First backoff delay; doubles per retry. Env TELEGRAM_DELIVERY_BACKOFF_MS, default 1000. */
  baseDelayMs: number
  sleep: (ms: number) => Promise<void>
}

const configs = new WeakMap<PluginContext, Partial<DeliveryConfig>>()
const instances = new WeakMap<PluginContext, string>()

/** Override backoff timing for one plugin instance (tests). */
export function configureDelivery(pc: PluginContext, cfg: Partial<DeliveryConfig>): void {
  configs.set(pc, { ...configs.get(pc), ...cfg })
}

function config(pc: PluginContext): DeliveryConfig {
  const raw = process.env.TELEGRAM_DELIVERY_BACKOFF_MS
  const envBase = raw ? Number(raw) : NaN
  return {
    baseDelayMs: Number.isFinite(envBase) && envBase >= 0 ? envBase : 1000,
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    ...configs.get(pc),
  }
}

/** Identifies this plugin instance in ledger entries it owns. */
function instanceId(pc: PluginContext): string {
  let id = instances.get(pc)
  if (!id) instances.set(pc, (id = `${process.pid}-${randomBytes(4).toString('hex')}`))
  return id
}

function classify(err: unknown): 'network' | 'timeout' | 'api_error' {
  if (err instanceof GrammyError) return 'api_error'
  if (err instanceof HttpError) {
    const inner = err.error instanceof Error ? err.error : undefined
    const text = `${err.message} ${inner?.name ?? ''} ${inner?.message ?? ''}`.toLowerCase()
    return text.includes('timed out') || text.includes('timeout') ? 'timeout' : 'network'
  }
  // Unknown throwables: don't retry — we can't tell whether the message left.
  return 'api_error'
}

/** Thrown by sendTexts when one message fails; earlier ones were delivered. */
export class DeliveryError extends Error {
  constructor(readonly cause: unknown, readonly sentIds: number[]) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'DeliveryError'
  }
}

function toEntry(pc: PluginContext, m: OutgoingText, group?: { id: string; seq: number }): LedgerEntry {
  const now = new Date().toISOString()
  return {
    id: randomBytes(8).toString('hex'),
    chat_id: m.chat_id,
    text: m.text,
    // JSON copy: InlineKeyboard instances become plain { inline_keyboard }.
    options: JSON.parse(JSON.stringify(m.options ?? {})) as Record<string, unknown>,
    ...(m.topic ? { topic: m.topic } : {}),
    ...(m.origin ? { origin: m.origin } : {}),
    ...(group ? { group: group.id, seq: group.seq } : {}),
    state: 'pending',
    attempts: 0,
    created_at: now,
    updated_at: now,
    owner: instanceId(pc),
  }
}

/**
 * Entries this instance is sending (or is about to send, for the later chunks
 * of a reply) right now. The background sweep skips them, so a sync retry and
 * a sweep can never send the same entry twice.
 */
const inFlight = new WeakMap<PluginContext, Set<string>>()
function busy(pc: PluginContext): Set<string> {
  let set = inFlight.get(pc)
  if (!set) inFlight.set(pc, (set = new Set()))
  return set
}

/** Network errors outlasted the sync retries: the entry stays pending for the sweep. */
const QUEUED = Symbol('queued')

/**
 * Send one ledgered entry with the retry policy. `options` is what the live
 * caller passed (kept as-is so tests see the same object shapes); a resend
 * uses the JSON copy from the ledger. Returns QUEUED when every retry hit a
 * network error; throws on timeout / API error (entry → failed).
 */
async function attempt(pc: PluginContext, id: string, options?: SendOptions): Promise<Message.TextMessage | typeof QUEUED> {
  const cfg = config(pc)
  for (let n = 0; ; n++) {
    const e = loadLedger(pc).entries[id]
    if (!e) throw new Error(`delivery ledger entry ${id} vanished`)
    updateEntry(pc, id, { state: 'attempting', attempts: e.attempts + 1, owner: instanceId(pc) })
    try {
      const sent = await sendRouted(pc, e, (options ?? e.options) as SendOptions)
      updateEntry(pc, id, { state: 'delivered', message_id: sent.message_id, last_error: undefined, reason: undefined })
      return sent
    } catch (err) {
      const kind = classify(err)
      const last_error = String(err instanceof Error ? err.message : err).slice(0, 500)
      if (kind === 'network') {
        // A network error means Telegram never got it: back to pending, no marker.
        updateEntry(pc, id, { state: 'pending', last_error, reason: 'network' })
        if (n >= MAX_RETRIES) return QUEUED
        await cfg.sleep(cfg.baseDelayMs * 2 ** n)
        continue
      }
      updateEntry(pc, id, { state: 'failed', last_error, reason: kind })
      throw err
    }
  }
}

/**
 * One sendMessage, routed to the entry's topic. Network / timeout / other API
 * errors propagate to attempt(); only "thread not found" is handled here.
 */
async function sendRouted(pc: PluginContext, e: LedgerEntry, options: SendOptions): Promise<Message.TextMessage> {
  const lead = e.recovered ? RECOVERED_PREFIX : ''
  if (!e.topic) return pc.bot.api.sendMessage(e.chat_id, lead + e.text, options)
  const toMain = () => pc.bot.api.sendMessage(e.chat_id, lead + topicPrefix(e.topic!) + e.text, options)
  const thread = await ensureTopic(pc, e.chat_id, e.topic)
  if (thread == null) return toMain()
  for (let tries = 0; ; tries++) {
    try {
      return await pc.bot.api.sendMessage(e.chat_id, lead + e.text, { ...options, message_thread_id: thread })
    } catch (err) {
      if (!isThreadNotFound(err)) throw err
      if (tries >= 1) break
      pc.log(`telegram channel: topic "${e.topic}" thread ${thread} not found, retrying once\n`)
    }
  }
  pc.log(`telegram channel: topic "${e.topic}" thread ${thread} gone, sending to the main chat and forgetting it\n`)
  clearThread(pc, e.chat_id, e.topic, thread)
  return toMain()
}

/**
 * Send one text message through the ledger. Returns the sent message, or
 * undefined when the network stayed down through the retries — the message
 * is queued and the background sweep sends it later. Throws the original
 * error on timeout / Telegram API errors.
 */
export async function sendText(pc: PluginContext, m: OutgoingText): Promise<Message.TextMessage | undefined> {
  const entry = toEntry(pc, m)
  addEntries(pc, [entry])
  busy(pc).add(entry.id)
  try {
    const sent = await attempt(pc, entry.id, m.options)
    return sent === QUEUED ? undefined : sent
  } finally {
    busy(pc).delete(entry.id)
  }
}

export type BatchResult = {
  sent: Message.TextMessage[]
  /** Messages left pending (network down); the sweep sends them in order. */
  queued: number
}

/**
 * Send several messages in order (e.g. the chunks of one reply). All are
 * ledgered up front as one group, so a crash or an outage midway resends only
 * the ones not yet delivered, in order.
 *   network down → this and later chunks stay pending (queued), returned in `queued`
 *   timeout / API error → later chunks marked failed ('aborted'), DeliveryError thrown
 */
export async function sendTexts(pc: PluginContext, msgs: OutgoingText[]): Promise<BatchResult> {
  const group = randomBytes(6).toString('hex')
  const entries = msgs.map((m, seq) => toEntry(pc, m, { id: group, seq }))
  addEntries(pc, entries)
  const ids = entries.map(e => e.id)
  for (const id of ids) busy(pc).add(id)
  const sent: Message.TextMessage[] = []
  try {
    for (let i = 0; i < entries.length; i++) {
      let r: Message.TextMessage | typeof QUEUED
      try {
        r = await attempt(pc, entries[i]!.id, msgs[i]!.options)
      } catch (err) {
        for (const rest of entries.slice(i + 1)) {
          updateEntry(pc, rest.id, { state: 'failed', reason: 'aborted' })
        }
        throw new DeliveryError(err, sent.map(s => s.message_id))
      }
      if (r === QUEUED) return { sent, queued: entries.length - i }
      sent.push(r)
    }
    return { sent, queued: 0 }
  } finally {
    for (const id of ids) busy(pc).delete(id)
  }
}

/** After a deferred send, point ask buttons / status edits at the new message. */
async function applyOrigin(pc: PluginContext, e: LedgerEntry, sent: Message.TextMessage): Promise<void> {
  const origin = e.origin!
  const message_id = sent.message_id
  if (origin.kind === 'ask') {
    const file = loadAsks(pc)
    const existing = file.asks[origin.ask.id]
    // The thread it actually landed in ("其他" text is matched by thread).
    const thread = sent.message_thread_id != null ? { thread_id: sent.message_thread_id } : {}
    if (existing) Object.assign(existing, { message_id, ...thread })
    else file.asks[origin.ask.id] = { ...origin.ask, message_id, ...thread, status: 'pending' }
    saveAsks(pc, file)
    return
  }
  const current = getStatusMessage(pc, origin.chat_id, origin.key)
  if (!origin.final) {
    // Only claim the key if nothing newer took it meanwhile.
    if (current == null || current === origin.replaces) setStatusMessage(pc, origin.chat_id, origin.key, message_id)
    return
  }
  if (origin.replaces != null && current === origin.replaces) {
    await pc.bot.api.deleteMessage(origin.chat_id, origin.replaces).catch(err => {
      pc.log(`telegram channel: status ${origin.key}: could not delete progress message ${origin.replaces}: ${err}\n`)
    })
    clearStatusMessage(pc, origin.chat_id, origin.key)
  }
}

/** A queued progress message is stale once a newer one exists for the same chat + key. */
function isSuperseded(e: LedgerEntry, all: LedgerEntry[]): boolean {
  const o = e.origin
  if (o?.kind !== 'status' || o.final) return false
  return all.some(x =>
    x !== e && x.origin?.kind === 'status' && x.origin.chat_id === o.chat_id && x.origin.key === o.key &&
    x.created_at > e.created_at && x.state !== 'failed')
}

export type RedeliveryResult = { resent: number; failed: number; expired: number; queued: number }

const sweeping = new WeakSet<PluginContext>()

/**
 * Send what is still undelivered: entries a previous instance left behind,
 * and entries this instance queued because the network was down. Runs at
 * startup and every 60s (startRedeliveryLoop, from server.ts main()); never
 * from createPlugin(), so building a plugin in tests sends nothing.
 *
 *   pending    → sent as is
 *   attempting → sent with "♻️ 可能重複" (a crash may have come after Telegram got it)
 *   older than 24h → failed ('expired'), not sent
 *   in flight in this instance → skipped
 * Chunks of one reply go in order; if one can't be sent, the later ones wait.
 * A network failure ends the sweep (still down — the next sweep retries).
 */
export async function redeliverPending(pc: PluginContext): Promise<RedeliveryResult> {
  const result: RedeliveryResult = { resent: 0, failed: 0, expired: 0, queued: 0 }
  if (sweeping.has(pc)) return result
  sweeping.add(pc)
  try {
    const now = Date.now()
    const all = Object.values(loadLedger(pc).entries)
    const candidates = all
      .filter(e => (e.state === 'pending' || e.state === 'attempting') && !busy(pc).has(e.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || (a.seq ?? 0) - (b.seq ?? 0))
    const blockedGroups = new Set<string>()
    const blocked = (e: LedgerEntry) => e.group != null && blockedGroups.has(e.group)

    for (const e of candidates) {
      if (now - Date.parse(e.created_at) > EXPIRY_MS) {
        updateEntry(pc, e.id, { state: 'failed', reason: 'expired' })
        result.expired++
        continue
      }
      if (blocked(e)) {
        updateEntry(pc, e.id, { state: 'failed', reason: 'aborted' })
        result.failed++
        continue
      }
      if (isSuperseded(e, all)) {
        updateEntry(pc, e.id, { state: 'failed', reason: 'superseded' })
        continue
      }
      // Re-read: an earlier send in this loop may have taken a while.
      const fresh = loadLedger(pc).entries[e.id]
      if (!fresh || (fresh.state !== 'pending' && fresh.state !== 'attempting') || busy(pc).has(e.id)) continue
      // A ledgered 'attempting' that isn't in flight here was cut off by a crash.
      updateEntry(pc, e.id, { owner: instanceId(pc), ...(e.state === 'attempting' ? { recovered: true } : {}) })
      busy(pc).add(e.id)
      try {
        const sent = await attempt(pc, e.id)
        if (sent === QUEUED) {
          result.queued++
          break
        }
        result.resent++
        if (e.origin) await applyOrigin(pc, e, sent)
      } catch (err) {
        result.failed++
        if (e.group != null) blockedGroups.add(e.group)
        pc.log(`telegram channel: redelivery of ${e.id} failed: ${err}\n`)
      } finally {
        busy(pc).delete(e.id)
      }
    }
    if (candidates.length > 0) {
      pc.log(`telegram channel: redelivery: ${result.resent} resent, ${result.queued} still queued, ${result.failed} failed, ${result.expired} expired\n`)
    }
    return result
  } finally {
    sweeping.delete(pc)
  }
}

export const SWEEP_INTERVAL_MS = 60_000

/**
 * Sweep once now, then every `intervalMs`. The timer is unref'd so it never
 * keeps the process alive. Returns a stop function. Call from main() only.
 */
export function startRedeliveryLoop(pc: PluginContext, intervalMs = SWEEP_INTERVAL_MS): () => void {
  const run = () => {
    void redeliverPending(pc).catch(err => pc.log(`telegram channel: redelivery sweep failed: ${err}\n`))
  }
  run()
  const timer = setInterval(run, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
