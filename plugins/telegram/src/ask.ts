/**
 * ask: non-blocking multiple-choice questionnaires with numeric buttons.
 *
 * The ask tool sends 1–4 questions and returns the id immediately; the answers
 * come back later as one channel notification (meta.kind = 'ask_answer').
 * Pending questionnaires live in STATE_DIR/asks.json, so buttons keep working
 * after a plugin restart — questions never expire.
 *
 * One question (unchanged from the original single-question ask):
 *   pending ──number button──▶ answered
 *   pending ──✏️ other──▶ awaiting_text ──next text in that chat──▶ answered
 *
 * Several questions share one message, edited in place:
 *   pending(step i) ──number / ✏️ text──▶ pending(step i+1) … ──last answer──▶ reviewing
 *   pending(step i) ──⬅️──▶ pending(step i-1)        reviewing ──⬅️──▶ pending(last step)
 *   reviewing ──✅ 送出──▶ answered (one notification with every answer)
 *
 *   answered ──any button──▶ answered ("已處理", no second notification)
 *
 * Every open screen also has "❌ 取消" and "💬 聊聊這題" (like AskUserQuestion's
 * "chat about this"). Both close the questionnaire and notify whoever asked,
 * with the answers given so far (the rest are 未答):
 *   open ──❌──▶ cancelled                 (don't ask again)
 *   open ──💬──▶ chat                      (the user's next message is the discussion)
 *   pending / reviewing ──plain text──▶ chat, carrying that text
 * Plain text while open is consumed here, so it isn't also relayed as chat.
 *
 * Only one questionnaire is open per chat + thread. A new one asked while
 * another is open is stored as `queued` and posted when the open one is done,
 * so the user never has two sets of buttons to keep track of. An open one
 * nobody has touched for STALE_MS (the user answered by typing instead) is
 * expired when a new one arrives, so it can't block the thread forever:
 *   open ──untouched 30 min + new ask──▶ expired (buttons removed, "⌛ 已過期")
 *
 * Delivery to the assistant is tracked separately (`delivered`): an answer
 * whose channel notification failed stays `delivered: false` and is re-sent
 * when the MCP session (re)initializes and on the next ask-related event.
 */

import { randomBytes } from 'crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { InlineKeyboard, type Context } from 'grammy'
import type { Message } from 'grammy/types'
import { answerPrompt, closedPrompt } from './agentRole.ts'
import type { PluginContext } from './context.ts'
import { sendText } from './delivery.ts'
import { getThread } from './topics.ts'
import { wakeIfAsleep } from './topicBinding.ts'

export type AskStatus = 'queued' | 'pending' | 'awaiting_text' | 'reviewing' | 'answered' | 'cancelled' | 'chat' | 'expired'

export type AskQuestion = {
  question: string
  choices: string[]
  /** 1-based, matches the button label. */
  recommended?: number
}

export type AskAnswer = { choice?: number; text?: string; user: string; user_id: string; at: string }

export type AskRoute = { pane: string; nonce?: string }

export type AskRecord = {
  id: string
  chat_id: string
  /** 0 while queued (not posted yet). */
  message_id: number
  /** Thread the question was sent into, if any (forum topics). */
  thread_id?: number
  /** The first (or only) question. */
  question: string
  choices: string[]
  recommended?: number
  /** Every question, when there are two or more. */
  questions?: AskQuestion[]
  /** Multi-question: the question on screen (0-based). */
  step?: number
  /** Multi-question: answers so far, by question index. */
  answers?: Array<AskAnswer | null>
  /** Queued: the workspace topic to post into once the open questionnaire is done. */
  topic?: string
  status: AskStatus
  created_at: string
  /** Last state change (posted, answered a step, went back, pressed 其他). Absent = created_at. */
  touched_at?: string
  /** Set when "✏️ 其他" was pressed; the next text in this chat+thread is the answer. */
  awaiting_since?: string
  /** Single-question answer. */
  answer?: AskAnswer
  /** cancelled / chat: who closed it and when; `text` when they typed instead of pressing a button. */
  closed?: AskAnswer
  /** false until the ask_answer notification reached the assistant. Absent on pre-tracking records = delivered. */
  delivered?: boolean
  /**
   * Set when a project agent's block question was posted into its topic: the
   * answer is typed into that pane instead of notifying the assistant. `nonce`
   * marks the answer as the user's (see agentRole.ts).
   */
  route?: AskRoute
  /**
   * The "⛔ 卡住" notice posted just before a block questionnaire. Once the
   * questionnaire is answered it is rewritten to "✅ 已完成提問" so the topic
   * stops looking stuck.
   */
  notice?: AskNotice
}

export type AskNotice = { message_id: number; summary: string }

type AskFile = { asks: Record<string, AskRecord> }

// Telegram caps callback_data at 64 bytes. `ask:<8>:<step>-<n|o|b|s>` stays ≤ 18.
export const ASK_ID_RE = /^[a-z0-9]{8}$/
const CALLBACK_RE = /^ask:([a-z0-9]{8}):(?:(\d)-)?(\d{1,2}|o|b|s|c|t)$/
export const OTHER_LABEL = '✏️ 其他'
export const BACK_LABEL = '⬅️ 上一題'
export const SUBMIT_LABEL = '✅ 送出'
export const CANCEL_LABEL = '❌ 取消'
export const CHAT_LABEL = '💬 聊聊這題'
export const MAX_QUESTIONS = 4
const BUTTONS_PER_ROW = 5
const OPEN: AskStatus[] = ['pending', 'awaiting_text', 'reviewing']
/** Closed with something to tell whoever asked. */
const DELIVERABLE: AskStatus[] = ['answered', 'cancelled', 'chat']
/** An open questionnaire untouched this long is expired by the next one in its thread. */
export const STALE_MS = 30 * 60 * 1000
export const EXPIRED_NOTE = '⌛ 已過期（有新的問題取代，這份不用回答了）'

export function askFile(pc: PluginContext): string {
  return join(pc.paths.STATE_DIR, 'asks.json')
}

export function loadAsks(pc: PluginContext): AskFile {
  try {
    const parsed = JSON.parse(readFileSync(askFile(pc), 'utf8')) as Partial<AskFile>
    return { asks: parsed.asks ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      pc.log(`telegram channel: asks.json unreadable, starting empty: ${err}\n`)
    }
    return { asks: {} }
  }
}

// Atomic: a crash mid-write leaves the old file, never a truncated one.
export function saveAsks(pc: PluginContext, file: AskFile): void {
  const path = askFile(pc)
  mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

export function newAskId(existing: Record<string, unknown>): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    const id = Array.from(randomBytes(8), b => alphabet[b % alphabet.length]).join('')
    if (!(id in existing)) return id
  }
}

export function questionsOf(r: Pick<AskRecord, 'question' | 'choices' | 'recommended' | 'questions'>): AskQuestion[] {
  return r.questions?.length
    ? r.questions
    : [{ question: r.question, choices: r.choices, ...(r.recommended != null ? { recommended: r.recommended } : {}) }]
}

function isMulti(r: AskRecord): boolean {
  return questionsOf(r).length > 1
}

// ---- rendering ----

function choiceLines(q: AskQuestion): string {
  return q.choices.map((c, i) => `${i + 1}. ${c}${q.recommended === i + 1 ? '（推薦）' : ''}`).join('\n')
}

export function askText(q: AskQuestion): string {
  return `❓ ${q.question}\n\n${choiceLines(q)}`
}

export function askKeyboard(id: string, count: number): InlineKeyboard {
  const kb = new InlineKeyboard()
  for (let n = 1; n <= count; n++) {
    kb.text(String(n), `ask:${id}:${n}`)
    if (n % BUTTONS_PER_ROW === 0 && n < count) kb.row()
  }
  return kb.row().text(OTHER_LABEL, `ask:${id}:o`).row().text(CHAT_LABEL, `ask:${id}:t`).text(CANCEL_LABEL, `ask:${id}:c`)
}

function closeRow(kb: InlineKeyboard, id: string, step: number): InlineKeyboard {
  return kb.row().text(CHAT_LABEL, `ask:${id}:${step}-t`).text(CANCEL_LABEL, `ask:${id}:${step}-c`)
}

function clip(text: string): string {
  return text.length > 200 ? text.slice(0, 200) + '…' : text
}

function answerLabel(q: AskQuestion, a: AskAnswer): string {
  return a.choice != null ? `${a.choice}. ${q.choices[a.choice - 1]}` : `✏️ ${clip(a.text!)}`
}

function summaryLines(r: AskRecord): string {
  return questionsOf(r)
    .map((q, i) => {
      const a = r.answers?.[i]
      return `${i + 1}. ${q.question}\n   → ${a ? answerLabel(q, a) : '（未答）'}`
    })
    .join('\n')
}

/** Text + buttons for a multi-question record in its current state. */
function multiView(r: AskRecord): { text: string; keyboard?: InlineKeyboard } {
  const qs = questionsOf(r)
  if (r.status === 'answered') return { text: `✅ 已送出（共 ${qs.length} 題）\n\n${summaryLines(r)}` }
  if (r.status === 'reviewing') {
    const kb = new InlineKeyboard()
      .text(BACK_LABEL, `ask:${r.id}:${qs.length}-b`)
      .text(SUBMIT_LABEL, `ask:${r.id}:${qs.length}-s`)
    closeRow(kb, r.id, qs.length)
    return { text: `📋 確認答案（共 ${qs.length} 題）\n\n${summaryLines(r)}\n\n按「${SUBMIT_LABEL}」交出答案，或回上一題修改。`, keyboard: kb }
  }
  const step = r.step ?? 0
  const q = qs[step]!
  const prev = r.answers?.[step]
  const lines = [`❓ 問題 ${step + 1}／${qs.length}`, q.question, '', choiceLines(q)]
  if (prev) lines.push('', `（目前答案：${answerLabel(q, prev)}）`)
  if (r.status === 'awaiting_text') lines.push('', '✏️ 請直接在這裡輸入答案')
  const kb = new InlineKeyboard()
  for (let n = 1; n <= q.choices.length; n++) {
    kb.text(String(n), `ask:${r.id}:${step}-${n}`)
    if (n % BUTTONS_PER_ROW === 0 && n < q.choices.length) kb.row()
  }
  kb.row()
  if (step > 0) kb.text(BACK_LABEL, `ask:${r.id}:${step}-b`)
  kb.text(OTHER_LABEL, `ask:${r.id}:${step}-o`)
  closeRow(kb, r.id, step)
  return { text: lines.join('\n'), keyboard: kb }
}

/** The first message of a questionnaire. */
function firstView(r: AskRecord): { text: string; keyboard: InlineKeyboard } {
  if (!isMulti(r)) return { text: askText(questionsOf(r)[0]!), keyboard: askKeyboard(r.id, r.choices.length) }
  const v = multiView(r)
  return { text: v.text, keyboard: v.keyboard! }
}

async function redraw(pc: PluginContext, r: AskRecord): Promise<void> {
  const v = multiView(r)
  await pc.bot.api.editMessageText(r.chat_id, r.message_id, v.text, v.keyboard ? { reply_markup: v.keyboard } : {}).catch(err => {
    pc.log(`telegram channel: ask ${r.id} edit failed: ${err}\n`)
  })
}

// ---- posting and the per-thread queue ----

function samePlace(r: AskRecord, chat_id: string, thread: number | undefined, topic: string | undefined): boolean {
  if (r.chat_id !== chat_id) return false
  return r.status === 'queued' ? r.topic === topic : r.thread_id === thread
}

export type PostAskInput = {
  chat_id: string
  topic?: string
  questions: AskQuestion[]
  route?: AskRoute
  notice?: AskNotice
}

export type PostAskResult =
  | { kind: 'sent'; id: string; message_id: number }
  | { kind: 'queued'; id: string; behind: string }
  /** Network down: the ledger sends it later and writes the record then. */
  | { kind: 'deferred'; id: string }

/**
 * Post a questionnaire, or queue it behind the one already open in the same
 * chat + thread. Throws when Telegram rejects the message (nothing is saved).
 */
export async function postAsk(pc: PluginContext, input: PostAskInput): Promise<PostAskResult> {
  const file = loadAsks(pc)
  const id = newAskId(file.asks)
  const [first, ...rest] = input.questions
  if (!first) throw new Error('postAsk needs at least one question')
  const record: AskRecord = {
    id,
    chat_id: input.chat_id,
    message_id: 0,
    ...first,
    ...(rest.length ? { questions: input.questions, step: 0, answers: input.questions.map(() => null) } : {}),
    ...(input.topic ? { topic: input.topic } : {}),
    ...(input.route ? { route: input.route } : {}),
    ...(input.notice ? { notice: input.notice } : {}),
    status: 'queued',
    created_at: new Date().toISOString(),
  }

  const thread = input.topic ? getThread(pc, input.chat_id, input.topic) : undefined
  const here = (r: AskRecord) => samePlace(r, input.chat_id, thread, input.topic)
  const stale = Object.values(file.asks).filter(r => OPEN.includes(r.status) && here(r) && isStale(r))
  if (stale.length) await expire(pc, stale)

  const fresh = loadAsks(pc)
  const open = Object.values(fresh.asks).find(r => OPEN.includes(r.status) && here(r))
  const queued = Object.values(fresh.asks)
    .filter(r => r.status === 'queued' && here(r))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
  if (!open && !queued.length) return sendNow(pc, record)

  fresh.asks[id] = record
  saveAsks(pc, fresh)
  // The open one just expired: the oldest queued one goes up now, this one waits behind it.
  if (!open) await sendNow(pc, queued[0]!).catch(err => pc.log(`telegram channel: queued ask ${queued[0]!.id} could not be posted: ${err}\n`))
  return { kind: 'queued', id, behind: (open ?? queued[0]!).id }
}

function isStale(r: AskRecord, now = Date.now()): boolean {
  return now - Date.parse(r.touched_at ?? r.created_at) >= STALE_MS
}

/** Mark open questionnaires expired and strip their buttons. No answer is delivered. */
export async function expire(pc: PluginContext, records: AskRecord[]): Promise<void> {
  const file = loadAsks(pc)
  const now = new Date().toISOString()
  const done: AskRecord[] = []
  for (const r of records) {
    const cur = file.asks[r.id]
    if (!cur || !OPEN.includes(cur.status)) continue
    cur.status = 'expired'
    cur.touched_at = now
    delete cur.awaiting_since
    done.push(cur)
  }
  if (!done.length) return
  saveAsks(pc, file)
  for (const r of done) {
    const body = isMulti(r) ? `📋 問卷（共 ${questionsOf(r).length} 題）\n\n${summaryLines(r)}` : askText(questionsOf(r)[0]!)
    // No reply_markup → Telegram removes the buttons.
    await pc.bot.api.editMessageText(r.chat_id, r.message_id, `${body}\n\n${EXPIRED_NOTE}`).catch(err => {
      pc.log(`telegram channel: ask ${r.id} expire edit failed: ${err}\n`)
    })
  }
}

async function sendNow(pc: PluginContext, record: AskRecord): Promise<PostAskResult> {
  const { text, keyboard } = firstView(record)
  const { status: _s, message_id: _m, topic, ...originAsk } = record
  let sent: Message.TextMessage | undefined
  try {
    sent = await sendText(pc, {
      chat_id: record.chat_id,
      text,
      ...(topic ? { topic } : {}),
      options: { reply_markup: keyboard, disable_notification: false },
      // A restart resend writes this record with the new message_id.
      origin: { kind: 'ask', ask: originAsk },
    })
  } catch (err) {
    // A queued record that can't be posted would block its thread forever.
    const file = loadAsks(pc)
    if (file.asks[record.id]?.status === 'queued') {
      delete file.asks[record.id]
      saveAsks(pc, file)
    }
    throw err
  }
  // Re-read after the await so a button press handled meanwhile isn't
  // overwritten by a stale copy.
  const file = loadAsks(pc)
  if (!sent) {
    // The ledger creates the record once it is delivered; drop the queued copy.
    if (file.asks[record.id]) {
      delete file.asks[record.id]
      saveAsks(pc, file)
    }
    return { kind: 'deferred', id: record.id }
  }
  // "✏️ 其他" text is matched by chat + thread: record where it really landed.
  const { topic: _t, ...posted } = record
  file.asks[record.id] = {
    ...posted,
    message_id: sent.message_id,
    ...(sent.message_thread_id != null ? { thread_id: sent.message_thread_id } : {}),
    status: 'pending',
    touched_at: new Date().toISOString(),
  }
  saveAsks(pc, file)
  return { kind: 'sent', id: record.id, message_id: sent.message_id }
}

/** After a questionnaire closes, post the oldest one queued behind it. */
async function releaseQueue(pc: PluginContext, done: AskRecord): Promise<void> {
  const file = loadAsks(pc)
  if (Object.values(file.asks).some(r => OPEN.includes(r.status) && r.chat_id === done.chat_id && r.thread_id === done.thread_id)) return
  const next = Object.values(file.asks)
    .filter(r => r.status === 'queued' && r.chat_id === done.chat_id &&
      (r.topic ? getThread(pc, r.chat_id, r.topic) : undefined) === done.thread_id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  if (!next) return
  try {
    await sendNow(pc, next)
  } catch (err) {
    pc.log(`telegram channel: queued ask ${next.id} could not be posted: ${err}\n`)
    await releaseQueue(pc, done)
  }
}

// ---- answering ----

// The global allowlist, or — inside a configured group — the group's own
// allowFrom (an explicit empty list opens the group to every member, the same
// rule topic messages follow).
function isAllowedSender(pc: PluginContext, ctx: Context): boolean {
  if (ctx.from == null) return false
  const sender = String(ctx.from.id)
  const access = pc.access.loadAccess()
  if (access.allowFrom.includes(sender)) return true
  const chat = ctx.chat ?? ctx.callbackQuery?.message?.chat
  if (chat?.type !== 'group' && chat?.type !== 'supergroup') return false
  const policy = access.groups[String(chat.id)]
  if (!policy) return false
  const groupAllowFrom = policy.allowFrom ?? []
  return groupAllowFrom.length === 0 || groupAllowFrom.includes(sender)
}

function senderName(ctx: Context): { user: string; user_id: string } {
  const from = ctx.from!
  return { user: from.username ?? String(from.id), user_id: String(from.id) }
}

function pickedText(q: AskQuestion, a: AskAnswer): string {
  return a.choice != null ? `${a.choice}. ${q.choices[a.choice - 1]}` : a.text!
}

/**
 * The asking pane, woken first if auto-sleep put it to sleep meanwhile. A new
 * pane id is saved on the record, so a failed prompt retries the live pane.
 */
async function routePane(pc: PluginContext, r: AskRecord): Promise<string> {
  const pane = await wakeIfAsleep(pc, r.route!.pane, { chat_id: r.chat_id, thread_id: r.thread_id })
  if (pane !== r.route!.pane) {
    r.route = { ...r.route!, pane }
    const file = loadAsks(pc)
    const fresh = file.asks[r.id]
    if (fresh?.route) {
      fresh.route = { ...fresh.route, pane }
      saveAsks(pc, file)
    }
  }
  return pane
}

async function deliverAnswer(pc: PluginContext, r: AskRecord): Promise<boolean> {
  if (r.status === 'cancelled' || r.status === 'chat') return deliverClosed(pc, r)
  const qs = questionsOf(r)
  const answers = isMulti(r) ? r.answers!.map(a => a!) : [r.answer!]
  const last = answers[answers.length - 1]!
  if (r.route) {
    const text = answerPrompt(r.route.nonce, qs.map((q, i) => ({ question: q.question, picked: pickedText(q, answers[i]!) })))
    try {
      await pc.herdr.prompt(await routePane(pc, r), text)
    } catch (err) {
      pc.log(`telegram channel: failed to send ask answer ${r.id} to pane ${r.route.pane}, will retry: ${err}\n`)
      return false
    }
    return true
  }
  let content: string
  let fields: Record<string, string>
  if (!isMulti(r)) {
    const a = answers[0]!
    content = a.choice != null
      ? `[ask ${r.id}] 使用者選了 ${a.choice}：${r.choices[a.choice - 1]}\n問題：${r.question}`
      : `[ask ${r.id}] 使用者選「其他」並回答：${a.text}\n問題：${r.question}`
    // Channel meta values are strings; choice is the 1-based button number.
    fields = { outcome: 'answered', ...(a.choice != null ? { choice: String(a.choice) } : { text: a.text! }) }
  } else {
    const lines = qs.map((q, i) => {
      const a = answers[i]!
      return `${i + 1}. ${q.question}\n   → ${a.choice != null ? `選了 ${a.choice}：${q.choices[a.choice - 1]}` : `其他：${a.text}`}`
    })
    content = `[ask ${r.id}] 使用者答完 ${qs.length} 題：\n${lines.join('\n')}`
    fields = {
      outcome: 'answered',
      count: String(qs.length),
      // One entry per question: { choice: "<1-based>" } or { text: "<free text>" }.
      answers: JSON.stringify(answers.map(a => (a.choice != null ? { choice: String(a.choice) } : { text: a.text }))),
    }
  }
  return notifyAssistant(pc, r, content, fields, last)
}

async function notifyAssistant(pc: PluginContext, r: AskRecord, content: string, fields: Record<string, string>, by: AskAnswer): Promise<boolean> {
  try {
    await pc.mcp.notification({
      method: 'notifications/claude/channel',
      params: {
        content,
        meta: {
          kind: 'ask_answer',
          ask_id: r.id,
          ...fields,
          chat_id: r.chat_id,
          message_id: String(r.message_id),
          user: by.user,
          user_id: by.user_id,
          ts: by.at,
        },
      },
    })
  } catch (err) {
    pc.log(`telegram channel: failed to deliver ask answer ${r.id}, will retry: ${err}\n`)
    return false
  }
  return true
}

/** Answers given before the questionnaire was closed, null where unanswered. */
function givenAnswers(r: AskRecord): Array<AskAnswer | null> {
  return isMulti(r) ? questionsOf(r).map((_, i) => r.answers?.[i] ?? null) : [null]
}

async function deliverClosed(pc: PluginContext, r: AskRecord): Promise<boolean> {
  const qs = questionsOf(r)
  const outcome = r.status as 'cancelled' | 'chat'
  const by = r.closed!
  const given = givenAnswers(r)
  if (r.route) {
    const text = closedPrompt(
      r.route.nonce,
      outcome,
      qs.map((q, i) => ({ question: q.question, ...(given[i] ? { picked: pickedText(q, given[i]!) } : {}) })),
      by.text,
    )
    try {
      await pc.herdr.prompt(await routePane(pc, r), text)
    } catch (err) {
      pc.log(`telegram channel: failed to send closed ask ${r.id} to pane ${r.route.pane}, will retry: ${err}\n`)
      return false
    }
    return true
  }
  const head =
    outcome === 'cancelled'
      ? `[ask ${r.id}] 使用者取消了這份問卷，不要再追問。`
      : by.text != null
        ? `[ask ${r.id}] 使用者沒有按選項，直接輸入：「${by.text}」\n問卷已關閉，視為想先討論這題。先回應他，再決定要不要重問。`
        : `[ask ${r.id}] 使用者按了「${CHAT_LABEL}」，問卷已關閉。他的下一則訊息是討論內容，先回應他，再決定要不要重問。`
  const body = isMulti(r)
    ? qs.map((q, i) => {
        const a = given[i]
        const label = !a ? '（未答）' : a.choice != null ? `選了 ${a.choice}：${q.choices[a.choice - 1]}` : `其他：${a.text}`
        return `${i + 1}. ${q.question}\n   → ${label}`
      }).join('\n')
    : `問題：${r.question}`
  const fields: Record<string, string> = {
    outcome,
    ...(by.text != null ? { typed: by.text } : {}),
    ...(isMulti(r)
      ? {
          count: String(qs.length),
          // One entry per question: { choice } / { text }, or null when unanswered.
          answers: JSON.stringify(given.map(a => (!a ? null : a.choice != null ? { choice: String(a.choice) } : { text: a.text }))),
        }
      : {}),
  }
  return notifyAssistant(pc, r, `${head}\n${body}`, fields, by)
}

// Ids whose notification is in flight, so overlapping flushes can't double-send.
const inFlight = new WeakMap<PluginContext, Set<string>>()

async function deliverAndMark(pc: PluginContext, id: string): Promise<void> {
  const busy = inFlight.get(pc) ?? new Set<string>()
  inFlight.set(pc, busy)
  if (busy.has(id)) return
  const r = loadAsks(pc).asks[id]
  if (!r || !DELIVERABLE.includes(r.status) || r.delivered !== false) return
  busy.add(id)
  try {
    if (!(await deliverAnswer(pc, r))) return
    // Re-read: other asks may have changed while we awaited.
    const file = loadAsks(pc)
    const fresh = file.asks[id]
    if (fresh) {
      fresh.delivered = true
      saveAsks(pc, file)
    }
  } finally {
    busy.delete(id)
  }
}

/** Re-send every answered-but-undelivered ask_answer. Safe to call anytime. */
export async function flushUndelivered(pc: PluginContext): Promise<void> {
  const pending = Object.values(loadAsks(pc).asks)
    .filter(r => DELIVERABLE.includes(r.status) && r.delivered === false)
    .map(r => r.id)
  for (const id of pending) await deliverAndMark(pc, id)
}

export function noticeDoneText(summary: string): string {
  return `✅ 已完成提問：${summary}`
}

/** Rewrite the block notice that preceded this questionnaire. Best effort. */
async function closeNotice(pc: PluginContext, r: AskRecord): Promise<void> {
  if (!r.notice) return
  await pc.bot.api.editMessageText(r.chat_id, r.notice.message_id, noticeDoneText(r.notice.summary)).catch(err => {
    pc.log(`telegram channel: ask ${r.id} notice edit failed: ${err}\n`)
  })
}

// Persist first, then rewrite the message, then notify — so a crash or a
// failed edit can never produce a second notification for the same question.
async function resolveAsk(pc: PluginContext, file: AskFile, r: AskRecord, answer: AskAnswer): Promise<void> {
  r.status = 'answered'
  r.answer = answer
  r.delivered = false
  delete r.awaiting_since
  saveAsks(pc, file)
  const outcome = answer.choice != null ? `✅ 已選 ${answer.choice}` : `✅ 已回答：${clip(answer.text!)}`
  // No reply_markup → Telegram removes the buttons.
  await pc.bot.api.editMessageText(r.chat_id, r.message_id, `${askText(questionsOf(r)[0]!)}\n\n${outcome}`).catch(err => {
    pc.log(`telegram channel: ask ${r.id} edit failed: ${err}\n`)
  })
  await closeNotice(pc, r)
  await deliverAndMark(pc, r.id)
  await releaseQueue(pc, r)
}

/** Record the answer to the question on screen: one question resolves, several move on. */
async function answerStep(pc: PluginContext, file: AskFile, r: AskRecord, answer: AskAnswer): Promise<void> {
  if (!isMulti(r)) return resolveAsk(pc, file, r, answer)
  const step = r.step ?? 0
  r.answers ??= questionsOf(r).map(() => null)
  r.answers[step] = answer
  r.touched_at = answer.at
  delete r.awaiting_since
  if (step + 1 >= questionsOf(r).length) r.status = 'reviewing'
  else {
    r.step = step + 1
    r.status = 'pending'
  }
  saveAsks(pc, file)
  await redraw(pc, r)
}

async function submit(pc: PluginContext, file: AskFile, r: AskRecord): Promise<void> {
  r.status = 'answered'
  r.delivered = false
  saveAsks(pc, file)
  await redraw(pc, r)
  await closeNotice(pc, r)
  await deliverAndMark(pc, r.id)
  await releaseQueue(pc, r)
}

/** "❌ 取消" / "💬 聊聊這題" / plain text while open: close without an answer. */
async function closeAsk(pc: PluginContext, file: AskFile, r: AskRecord, outcome: 'cancelled' | 'chat', by: AskAnswer): Promise<void> {
  r.status = outcome
  r.closed = by
  r.delivered = false
  r.touched_at = by.at
  delete r.awaiting_since
  saveAsks(pc, file)
  const body = isMulti(r) ? `📋 問卷（共 ${questionsOf(r).length} 題）\n\n${summaryLines(r)}` : askText(questionsOf(r)[0]!)
  const note =
    outcome === 'cancelled' ? '❌ 已取消' : by.text != null ? `💬 改成討論：${clip(by.text)}` : '💬 改成討論：請直接輸入你想說的'
  // No reply_markup → Telegram removes the buttons.
  await pc.bot.api.editMessageText(r.chat_id, r.message_id, `${body}\n\n${note}`).catch(err => {
    pc.log(`telegram channel: ask ${r.id} close edit failed: ${err}\n`)
  })
  await closeNotice(pc, r)
  await deliverAndMark(pc, r.id)
  await releaseQueue(pc, r)
}

/**
 * Register before registerCommands / registerPermissionCallbacks /
 * registerInboundMessages: both handlers here pass anything that isn't theirs
 * to next(), while the permission callback handler swallows unknown data.
 */
export function registerAsk(pc: PluginContext): void {
  const { bot, mcp } = pc

  // Startup redelivery: notifications need a connected, initialized session,
  // which only exists after main() connects the transport. Chain any handler
  // already installed instead of replacing it.
  const prevInitialized = mcp.oninitialized
  mcp.oninitialized = () => {
    prevInitialized?.()
    void flushUndelivered(pc)
  }

  bot.on('callback_query:data', async (ctx, next) => {
    const m = CALLBACK_RE.exec(ctx.callbackQuery.data)
    if (!m) return next()
    const [, id, stepTag, pick] = m
    void flushUndelivered(pc)

    // Strangers: no state change, no edit.
    if (!isAllowedSender(pc, ctx)) {
      await ctx.answerCallbackQuery({ text: '無權限' }).catch(() => {})
      return
    }
    const file = loadAsks(pc)
    const r = file.asks[id!]
    if (!r || r.status === 'queued') {
      await ctx.answerCallbackQuery({ text: '找不到這個問題' }).catch(() => {})
      return
    }
    if (DELIVERABLE.includes(r.status)) {
      await ctx.answerCallbackQuery({ text: '已處理' }).catch(() => {})
      return
    }
    if (r.status === 'expired') {
      await ctx.answerCallbackQuery({ text: '這份問卷已過期' }).catch(() => {})
      return
    }

    const multi = isMulti(r)
    const count = questionsOf(r).length
    if (multi) {
      // A double tap lands on a screen that has already moved on.
      const onScreen = r.status === 'reviewing' ? count : r.step ?? 0
      if (stepTag == null || Number(stepTag) !== onScreen) {
        await ctx.answerCallbackQuery({ text: '畫面已更新，請按最新的按鈕' }).catch(() => {})
        return
      }
    }

    const at = new Date().toISOString()
    if (pick === 'c' || pick === 't') {
      await closeAsk(pc, file, r, pick === 'c' ? 'cancelled' : 'chat', { ...senderName(ctx), at })
      await ctx.answerCallbackQuery({ text: pick === 'c' ? '已取消' : '請直接輸入你想說的' }).catch(() => {})
      return
    }
    if (pick === 'b' || pick === 's') {
      if (!multi) {
        await ctx.answerCallbackQuery({ text: '選項無效' }).catch(() => {})
        return
      }
      if (pick === 's') {
        if (r.status !== 'reviewing') {
          await ctx.answerCallbackQuery({ text: '還有題目沒答' }).catch(() => {})
          return
        }
        await submit(pc, file, r)
        await ctx.answerCallbackQuery({ text: '✅ 已送出' }).catch(() => {})
        return
      }
      if (r.status === 'reviewing') r.step = count - 1
      else r.step = Math.max(0, (r.step ?? 0) - 1)
      r.status = 'pending'
      r.touched_at = at
      delete r.awaiting_since
      saveAsks(pc, file)
      await ctx.answerCallbackQuery({ text: '回到上一題' }).catch(() => {})
      await redraw(pc, r)
      return
    }

    if (pick === 'o') {
      if (r.status === 'reviewing') {
        await ctx.answerCallbackQuery({ text: '選項無效' }).catch(() => {})
        return
      }
      // One question per chat+thread waits for text; the latest "其他" wins
      // and earlier ones go back to plain pending (buttons still work).
      for (const other of Object.values(file.asks)) {
        if (other.status === 'awaiting_text' && other.chat_id === r.chat_id && other.thread_id === r.thread_id) {
          other.status = 'pending'
          delete other.awaiting_since
        }
      }
      r.status = 'awaiting_text'
      r.awaiting_since = at
      r.touched_at = at
      saveAsks(pc, file)
      await ctx.answerCallbackQuery({ text: '請直接輸入答案' }).catch(() => {})
      if (multi) return redraw(pc, r)
      // Keep the number buttons: the user can still change their mind.
      await pc.bot.api.editMessageText(r.chat_id, r.message_id, `${askText(questionsOf(r)[0]!)}\n\n✏️ 請直接在這裡輸入答案`, {
        reply_markup: askKeyboard(r.id, r.choices.length),
      }).catch(() => {})
      return
    }

    const choice = Number(pick)
    const q = questionsOf(r)[multi ? r.step ?? 0 : 0]!
    if (r.status === 'reviewing' || choice < 1 || choice > q.choices.length) {
      await ctx.answerCallbackQuery({ text: '選項無效' }).catch(() => {})
      return
    }
    // answerStep saves before its first await; answering the callback first
    // would let a concurrent update write between our load and save.
    await answerStep(pc, file, r, { choice, ...senderName(ctx), at })
    await ctx.answerCallbackQuery({ text: `✅ 已選 ${choice}` }).catch(() => {})
  })

  // Plain text in the chat (and thread) of an open questionnaire: after
  // "✏️ 其他" it answers the question on screen; otherwise it closes the
  // questionnaire as "💬 聊聊這題" carrying the text. Either way it is consumed.
  // Slash commands and chats without an open questionnaire fall through.
  bot.on('message:text', async (ctx, next) => {
    const text = ctx.message.text
    if (text.startsWith('/') || !isAllowedSender(pc, ctx)) return next()
    const chat_id = String(ctx.chat.id)
    // Non-forum replies also carry message_thread_id; only real topics count.
    const thread_id = ctx.message.is_topic_message ? ctx.message.message_thread_id : undefined
    const file = loadAsks(pc)
    const here = Object.values(file.asks).filter(r => OPEN.includes(r.status) && r.chat_id === chat_id && r.thread_id === thread_id)
    const r = here.find(r => r.status === 'awaiting_text') ?? here[0]
    if (!r) return next()
    void flushUndelivered(pc)
    const by = { text, ...senderName(ctx), at: new Date().toISOString() }
    if (r.status === 'awaiting_text') await answerStep(pc, file, r, by)
    else await closeAsk(pc, file, r, 'chat', by)
  })
}
