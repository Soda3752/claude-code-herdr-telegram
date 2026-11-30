import { createHash } from 'node:crypto'
/**
 * Topic ↔ project agent: a workspace topic talks to that workspace's project
 * agent, a Claude pane the plugin opens for it. The coordinator never sees it.
 *
 *   inbound text / photo / document / video / voice / audio / sticker in topic <ws>
 *     ──▶ project agent (opened on first use) ──say──▶ topic
 *     (media are downloaded to the inbox; the agent gets the path)
 *   no project agent, but a tab labeled <ws> in the coordinator's workspace (role
 *     topic, e.g. a team group's「PM」) ──▶ that tab's pane ──pane-report──▶ topic
 *   pane-report from another pane in <ws> ──▶ project agent ──say/block──▶ topic
 *   pane-report from the agent itself ──▶ topic (block choices → buttons, answer back to the agent)
 *   pane-report bind (run in any pane of <ws>) ──▶ open the agent now, it greets in the topic
 *
 * <ws> may name several Herdr workspaces; the agent watches all of them and is
 * opened in the one with the most agents. No workspace with that label, or <ws>
 * is the coordinator's own → the message falls through to the coordinator.
 *
 * (chat_id, workspace) → { agent pane, nonce } lives in STATE_DIR/topic-bindings.json.
 * The nonce marks the user's messages to the agent (see agentRole.ts). Bindings
 * without one predate project agents and are replaced.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { Context } from 'grammy'
import type { ReactionTypeEmoji } from 'grammy/types'
import { blockQuestions, type PaneEvent } from '../../../tools/pane-report/events.ts'
import { attachmentText, bindPrompt, newNonce, roleBrief, rolePanePrompt, rolePrompt, userPrompt } from './agentRole.ts'
import { isMentioned } from './access.ts'
import { postAsk } from './ask.ts'
import { assertAttachment, downloadToInbox, sendFile } from './attachments.ts'
import type { PluginContext } from './context.ts'
import { sendText } from './delivery.ts'
import { PERMISSION_REPLY_RE } from './permissions.ts'
import { needsBrief, rolePaneInfo } from './rolePane.ts'
import { getThread, learnThread, topicChats, workspaceForThread } from './topics.ts'

/** Name that mentionOnlyTopics uses for a forum group's main chat. */
const GENERAL_TOPIC = 'General'

export type Binding = { pane: string; bound_at: string; nonce?: string }
type BindingFile = { chats: Record<string, Record<string, Binding>> }

export const AGENT_TAB_LABEL = 'agent'

export function bindingsFile(pc: PluginContext): string {
  return join(pc.paths.STATE_DIR, 'topic-bindings.json')
}

function load(pc: PluginContext): BindingFile {
  try {
    const parsed = JSON.parse(readFileSync(bindingsFile(pc), 'utf8')) as Partial<BindingFile>
    return { chats: parsed.chats ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      pc.log(`telegram channel: topic-bindings.json unreadable, starting empty: ${err}\n`)
    }
    return { chats: {} }
  }
}

// Atomic: a crash mid-write leaves the old file, never a truncated one.
function save(pc: PluginContext, file: BindingFile): void {
  const path = bindingsFile(pc)
  mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

export function getBinding(pc: PluginContext, chat_id: string, workspace: string): Binding | undefined {
  return load(pc).chats[chat_id]?.[workspace]
}

export function setBinding(pc: PluginContext, chat_id: string, workspace: string, pane: string, nonce?: string): void {
  const file = load(pc)
  ;(file.chats[chat_id] ??= {})[workspace] = { pane, bound_at: new Date().toISOString(), ...(nonce ? { nonce } : {}) }
  save(pc, file)
}

/** `nonce` is absent for role panes: they were not opened by the plugin. */
type AgentRef = { chat_id: string; workspace: string; pane: string; nonce?: string }

function agentBindings(pc: PluginContext): AgentRef[] {
  const out: AgentRef[] = []
  for (const [chat_id, chat] of Object.entries(load(pc).chats)) {
    for (const [workspace, b] of Object.entries(chat)) {
      if (b.nonce) out.push({ chat_id, workspace, pane: b.pane, nonce: b.nonce })
    }
  }
  return out
}

/** Outbound: the topic a project agent pane speaks into, if `pane` is one. */
export function topicForPane(pc: PluginContext, pane: string): AgentRef | undefined {
  return agentBindings(pc).find(a => a.pane === pane)
}

/**
 * Outbound for role panes: a pane in the coordinator's own workspace whose tab
 * is labeled like a known, unbound topic (team group「PM」) speaks into that
 * topic directly, like a project agent. The coordinator never sees it.
 */
export function roleTopicForEvent(pc: PluginContext, ev: PaneEvent): AgentRef | undefined {
  const self = pc.herdrPaneId
  if (!self || ev.pane === self || !ev.tab) return undefined
  if (ev.pane.split(':')[0] !== self.split(':')[0]) return undefined
  for (const chat_id of topicChats(pc)) {
    if (getThread(pc, chat_id, ev.tab) != null && !getBinding(pc, chat_id, ev.tab)) {
      return { chat_id, workspace: ev.tab, pane: ev.pane }
    }
  }
  return undefined
}

/** The project agent watching workspace label `workspace`, if one is bound. */
export function agentForWorkspace(pc: PluginContext, workspace: string): AgentRef | undefined {
  return agentBindings(pc).find(a => a.workspace === workspace)
}

/** Where a `bind` lands: a chat with bindings, else one with topics, else the first allowlisted group. */
export function defaultChat(pc: PluginContext): string | undefined {
  return Object.keys(load(pc).chats)[0] ?? topicChats(pc)[0] ?? Object.keys(pc.access.loadAccess().groups)[0]
}

type Agent = { pane_id?: string; workspace_id?: string; cwd?: string }
type Workspace = { workspace_id?: string; label?: string; worktree?: { checkout_path?: string } }

type Survey = { own: boolean; workspaces: Workspace[]; agents: Agent[] }

/** Herdr workspaces labelled `workspace` and their agents. `own`: the coordinator lives there. */
async function survey(pc: PluginContext, workspace: string): Promise<Survey> {
  const agents: Agent[] = JSON.parse(await pc.herdr.listAgents())?.result?.agents ?? []
  const all: Workspace[] = JSON.parse(await pc.herdr.listWorkspaces())?.result?.workspaces ?? []
  const workspaces = all.filter(w => w.label === workspace)
  const ids = new Set(workspaces.map(w => w.workspace_id))
  const inWs = agents.filter(a => a.pane_id && ids.has(a.workspace_id))
  const own = pc.herdrPaneId != null && inWs.some(a => a.pane_id === pc.herdrPaneId)
  return { own, workspaces, agents: inWs }
}

async function paneAlive(pc: PluginContext, pane: string): Promise<boolean> {
  const agents: Agent[] = JSON.parse(await pc.herdr.listAgents())?.result?.agents ?? []
  return agents.some(a => a.pane_id === pane)
}

/** The workspace with the most agents (first on a tie) and a working directory for the new tab. */
function pickHome(s: Survey): { workspace_id: string; cwd?: string } {
  const count = (id?: string) => s.agents.filter(a => a.workspace_id === id).length
  const home = s.workspaces.reduce((best, w) => (count(w.workspace_id) > count(best.workspace_id) ? w : best))
  const cwd = s.agents.find(a => a.workspace_id === home.workspace_id && a.cwd)?.cwd ?? home.worktree?.checkout_path
  return { workspace_id: home.workspace_id!, ...(cwd ? { cwd } : {}) }
}

/** Herdr agent names: lowercase letter first, then [a-z0-9_-], at most 32 characters. */
export function agentName(workspace: string): string {
  const slug = workspace.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 26).replace(/[-_]+$/, '')
  if (slug) return `${slug}-agent`
  // 全中文等沒有英數字的名稱：用名稱雜湊區分，否則每個都叫 project-agent，第二個起會撞名開不起來
  return `topic-${createHash('sha1').update(workspace).digest('hex').slice(0, 8)}-agent`
}

/**
 * A topic pane closed from the 復原 Herdr 環境 window leaves a record in
 * herdr-closed.json (tools/herdr-restore/panes.py). A message to that topic
 * reopens it with its old conversation instead of opening a fresh agent.
 */
export function closedFile(): string {
  return process.env.HERDR_CLOSED_FILE || join(homedir(), '.claude', 'channels', 'herdr-closed.json')
}

type ClosedRecord = { kind?: string; chat?: string | number; topic?: string; pane?: string }

function closedRecords(): Array<[string, ClosedRecord]> {
  try {
    return Object.entries(JSON.parse(readFileSync(closedFile(), 'utf8')) as Record<string, ClosedRecord>)
  } catch {
    return []
  }
}

/** Sleep record for (chat, topic) — `kind` topic = project agent, role = team role pane. */
function closedKey(chat_id: string, workspace: string, kind: 'topic' | 'role'): string | undefined {
  return closedRecords().find(([, r]) => r.kind === kind && String(r.chat) === chat_id && r.topic === workspace)?.[0]
}

/**
 * The sleep record of a pane that still looks alive: the auto-sleep sweeper
 * (tools/auto-sleep) writes the record before it stops Claude, so a message
 * landing mid-close sees it and wakes the pane instead of typing into a dying one.
 */
function closingKeyForPane(pane: string): string | undefined {
  return closedRecords().find(([, r]) => r.pane === pane)?.[0]
}

/**
 * The pane to deliver to. A pane put to sleep (its record in herdr-closed.json
 * still names this pane id) is woken first and its new pane id returned — so a
 * questionnaire answered after the asker fell asleep still reaches it. When the
 * pane is gone with no record (already woken under a new id), the asker is found
 * again through the topic the question was posted in.
 */
export async function wakeIfAsleep(pc: PluginContext, pane: string, where?: { chat_id: string; thread_id?: number }): Promise<string> {
  const hit = closedRecords().find(([, r]) => r.pane === pane)
  if (hit && pc.herdr.reopenClosed) {
    const [key, r] = hit
    const chat_id = String(r.chat ?? '')
    const topic = r.topic ?? key
    await wakeClosed(pc, chat_id, topic, key)
    const next = r.kind === 'role' ? (await rolePaneInfo(pc, topic))?.pane : getBinding(pc, chat_id, topic)?.pane
    if (!next) throw new Error(`woke ${key} but cannot find its new pane`)
    pc.log(`telegram channel: woke sleeping pane ${pane} → ${next} (${key})\n`)
    return next
  }
  if (!where || where.thread_id == null || (await paneAlive(pc, pane))) return pane
  const topic = workspaceForThread(pc, where.chat_id, where.thread_id)
  if (!topic) return pane
  const next = (await rolePaneOrWake(pc, where.chat_id, topic))?.pane ?? getBinding(pc, where.chat_id, topic)?.pane
  if (!next || next === pane) return pane
  pc.log(`telegram channel: pane ${pane} is gone; topic ${topic} is now ${next}\n`)
  return next
}

/** One wake per sleep record at a time; later callers wait for the same one. */
const waking = new WeakMap<PluginContext, Map<string, Promise<void>>>()

async function wakeClosed(pc: PluginContext, chat_id: string, workspace: string, key: string): Promise<void> {
  let inflight = waking.get(pc)
  if (!inflight) waking.set(pc, (inflight = new Map()))
  const pending = inflight.get(key)
  if (pending) return pending
  const job = (async () => {
    await sendText(pc, { chat_id, topic: workspace, text: `⏰ 正在喚醒「${workspace}」，約 20 秒…` })
      .catch(err => pc.log(`telegram channel: topic ${workspace}: wake notice failed: ${err}\n`))
    // panes.py waits on the shared sleep lock, so a close in progress finishes first
    await pc.herdr.reopenClosed!(key)
  })()
  inflight.set(key, job)
  try {
    await job
  } finally {
    inflight.delete(key)
  }
}

async function reopenClosed(pc: PluginContext, chat_id: string, workspace: string): Promise<Resolution | undefined> {
  const key = closedKey(chat_id, workspace, 'topic')
  if (!key || !pc.herdr.reopenClosed) return undefined
  await wakeClosed(pc, chat_id, workspace, key)
  const b = getBinding(pc, chat_id, workspace)
  if (!b?.nonce || !(await paneAlive(pc, b.pane))) throw new Error(`reopened ${key} but its pane is not running`)
  pc.log(`telegram channel: topic ${workspace}: reopened closed agent ${b.pane}\n`)
  return { kind: 'agent', pane: b.pane, nonce: b.nonce, fresh: false }
}

export type Resolution = { kind: 'agent'; pane: string; nonce: string; fresh: boolean } | { kind: 'none' }

// One spawn per topic at a time: messages arriving mid-spawn wait for it.
const spawning = new WeakMap<PluginContext, Map<string, Promise<Resolution>>>()

/**
 * The project agent for (chat, workspace), opening one if none is alive.
 * Throws when Herdr fails; the caller warns in the topic.
 */
export async function ensureAgent(pc: PluginContext, chat_id: string, workspace: string): Promise<Resolution> {
  let inflight = spawning.get(pc)
  if (!inflight) spawning.set(pc, (inflight = new Map()))
  const key = `${chat_id}\0${workspace}`
  const pending = inflight.get(key)
  // A second caller must not greet or announce again.
  if (pending) return pending.then(r => (r.kind === 'agent' ? { ...r, fresh: false } : r))

  const job = (async (): Promise<Resolution> => {
    // A pane bound by hand to a topic that is not a workspace name (e.g. one
    // pane per person in a shared group) stays bound while it is alive.
    const pinned = getBinding(pc, chat_id, workspace)
    if (pinned?.nonce && (await paneAlive(pc, pinned.pane)) && !closingKeyForPane(pinned.pane)) {
      return { kind: 'agent', pane: pinned.pane, nonce: pinned.nonce, fresh: false }
    }
    const reopened = await reopenClosed(pc, chat_id, workspace)
    if (reopened) return reopened
    const s = await survey(pc, workspace)
    if (s.own || s.workspaces.length === 0) return { kind: 'none' }
    const bound = getBinding(pc, chat_id, workspace)
    if (bound?.nonce && s.agents.some(a => a.pane_id === bound.pane)) {
      return { kind: 'agent', pane: bound.pane, nonce: bound.nonce, fresh: false }
    }
    return spawnAgent(pc, chat_id, workspace, s)
  })()
  inflight.set(key, job)
  try {
    return await job
  } finally {
    inflight.delete(key)
  }
}

async function spawnAgent(pc: PluginContext, chat_id: string, workspace: string, s: Survey): Promise<Resolution> {
  const home = pickHome(s)
  await sendText(pc, { chat_id, topic: workspace, text: `🛠 正在為「${workspace}」開專案 Agent，約 30 秒…` })
    .catch(err => pc.log(`telegram channel: topic ${workspace}: spawn notice failed: ${err}\n`))
  const nonce = newNonce()
  const dir = join(pc.paths.STATE_DIR, 'agents')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const roleFile = join(dir, `${agentName(workspace)}.md`)
  writeFileSync(roleFile, rolePrompt(workspace, nonce), { mode: 0o600 })

  const pane = await pc.herdr.createTab(home.workspace_id, { label: AGENT_TAB_LABEL, ...(home.cwd ? { cwd: home.cwd } : {}) })
  await pc.herdr.startClaude(pane, agentName(workspace), [
    '--append-system-prompt-file', roleFile,
    '--permission-mode', 'auto',
    '--name', `${workspace} agent`,
  ])
  setBinding(pc, chat_id, workspace, pane, nonce)
  pc.log(`telegram channel: topic ${workspace}: project agent ${pane} started in ${home.workspace_id}\n`)
  return { kind: 'agent', pane, nonce, fresh: true }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function forward(pc: PluginContext, chat_id: string, workspace: string, pane: string, text: string, msgId?: number): Promise<void> {
  try {
    await pc.herdr.prompt(pane, text)
  } catch (err) {
    pc.log(`telegram channel: topic ${workspace}: prompt to ${pane} failed: ${err}\n`)
    await sendText(pc, { chat_id, topic: workspace, text: `⚠️ 送不進專案 Agent ${pane}：${errText(err)}` })
      .catch(() => {})
    return
  }
  if (msgId != null) {
    const emoji = (pc.access.loadAccess().ackReaction || '👀') as ReactionTypeEmoji['emoji']
    void pc.bot.api.setMessageReaction(chat_id, msgId, [{ type: 'emoji', emoji }]).catch(() => {})
  }
}

function allowedSender(pc: PluginContext, ctx: Context): boolean {
  if (pc.access.groupCommandGate(ctx)) return true
  const chatType = ctx.chat?.type
  if ((chatType === 'group' || chatType === 'supergroup') && ctx.from) {
    const policy = pc.access.loadAccess().groups[String(ctx.chat!.id)]
    // An explicit empty allowFrom opens the group's topics to every member.
    if (policy && (policy.allowFrom ?? []).length === 0) return true
  }
  const dm = pc.access.dmCommandGate(ctx)
  return dm != null && dm.access.allowFrom.includes(dm.senderId)
}

/** Where a topic message goes, and how its text is wrapped for that pane. */
type Target = { chat_id: string; workspace: string; pane: string; wrap: (text: string) => string }

/**
 * Topic message from an allowlisted sender → its project agent, or else the
 * role pane (tab labeled like the topic in the coordinator's workspace);
 * undefined = not ours, call next().
 */
async function agentForMessage(pc: PluginContext, ctx: Context): Promise<Target | undefined> {
  const msg = ctx.message
  if (!msg?.is_topic_message || !allowedSender(pc, ctx)) return undefined
  const chat_id = String(ctx.chat!.id)
  const workspace = workspaceForThread(pc, chat_id, msg.message_thread_id!)
  if (!workspace) return undefined

  let res: Resolution
  try {
    res = await ensureAgent(pc, chat_id, workspace)
  } catch (err) {
    // Herdr unreachable or the spawn failed: say so, and the coordinator still gets the message.
    pc.log(`telegram channel: topic ${workspace}: no project agent, passing to coordinator: ${err}\n`)
    await sendText(pc, { chat_id, topic: workspace, text: `⚠️ 開不了專案 Agent，這則改交給總管：${errText(err)}` })
      .catch(() => {})
    return undefined
  }
  const from = senderName(ctx)
  if (res.kind === 'agent') {
    const { pane, nonce } = res
    return { chat_id, workspace, pane, wrap: t => userPrompt(nonce, workspace, t, from) }
  }
  const role = await rolePaneOrWake(pc, chat_id, workspace)
  if (!role) return undefined
  // Keyed by topic, not pane: a pane woken from sleep gets a new pane id but keeps its conversation
  const brief = needsBrief(pc, `topic:${workspace}`, role.session) ? `${roleBrief(workspace)}\n\n` : ''
  return { chat_id, workspace, pane: role.pane, wrap: t => brief + rolePanePrompt(workspace, t, from) }
}

/**
 * The role pane for this topic; a sleeping one (record in herdr-closed.json,
 * kind role) is woken first. Undefined = no role pane, the coordinator gets it.
 */
async function rolePaneOrWake(pc: PluginContext, chat_id: string, workspace: string): Promise<{ pane: string; session?: string } | undefined> {
  const lookup = () => rolePaneInfo(pc, workspace).catch(err => {
    pc.log(`telegram channel: topic ${workspace}: role pane lookup failed, passing to coordinator: ${err}\n`)
    return undefined
  })
  const role = await lookup()
  const key = role ? closingKeyForPane(role.pane) : closedKey(chat_id, workspace, 'role')
  if (!key || !pc.herdr.reopenClosed) return role
  try {
    await wakeClosed(pc, chat_id, workspace, key)
  } catch (err) {
    pc.log(`telegram channel: topic ${workspace}: waking role pane failed: ${err}\n`)
    await sendText(pc, { chat_id, topic: workspace, text: `⚠️ 叫不醒「${workspace}」：${errText(err)}` }).catch(() => {})
    return undefined
  }
  return lookup()
}

/** Who wrote it, for groups where several people share a topic. Undefined in private chats. */
function senderName(ctx: Context): string | undefined {
  const t = ctx.chat?.type
  if ((t !== 'group' && t !== 'supergroup') || !ctx.from) return undefined
  const name = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ')
  return `${name || ctx.from.username || '某人'}（${ctx.from.id}）`
}

/**
 * A photo, document, video or voice message in a bound topic: download it, then hand the agent the
 * caption plus the local path. A failed download still reaches the agent, with
 * the reason, so it can ask the user to resend.
 */
async function forwardFile(pc: PluginContext, ctx: Context, file_id: string, fallback: string): Promise<boolean> {
  const target = await agentForMessage(pc, ctx)
  if (!target) return false
  const { chat_id, workspace } = target
  const caption = ctx.message!.caption ?? fallback
  let note: string
  try {
    note = attachmentText(await downloadToInbox(pc, file_id))
  } catch (err) {
    pc.log(`telegram channel: topic ${workspace}: attachment download failed: ${err}\n`)
    note = `（附件下載失敗：${errText(err)}。Telegram 只讓 bot 下載 20MB 以內的檔案）`
  }
  await forward(pc, chat_id, workspace, target.pane, target.wrap(`${caption}\n${note}`), ctx.message!.message_id)
  return true
}

/** Register after registerAsk (its "其他" capture must win) and before registerInboundMessages. */
export function registerTopicBinding(pc: PluginContext): void {
  pc.bot.on('message', async (ctx, next) => {
    const msg = ctx.message
    const chat_id = String(ctx.chat.id)
    const access = pc.access.loadAccess()
    const policy = access.groups[chat_id]
    if (!policy) return next()
    const mentioned = () => isMentioned(ctx, pc.state.botUsername, access.mentionPatterns)
    // The main chat of a forum group is listed as "General".
    if (!msg.is_topic_message || msg.message_thread_id == null) {
      if (policy.mentionOnlyTopics?.includes(GENERAL_TOPIC) && !mentioned()) return
      return next()
    }
    const created = msg.forum_topic_created ?? msg.reply_to_message?.forum_topic_created
    if (created) learnThread(pc, chat_id, created.name, msg.message_thread_id)
    if (msg.forum_topic_edited?.name) learnThread(pc, chat_id, msg.forum_topic_edited.name, msg.message_thread_id, true)
    const name = workspaceForThread(pc, chat_id, msg.message_thread_id)
    if (name && policy.writeOnlyTopics?.includes(name)) return
    if (name && policy.mentionOnlyTopics?.includes(name) && !mentioned()) return
    // A topic whose name was never learned can't be matched against the lists
    // above; in a group that uses mention-only topics, treat it as one.
    if (!name && policy.mentionOnlyTopics?.length) {
      pc.log(`telegram channel: unknown topic thread=${msg.message_thread_id} in ${chat_id}, mentioned=${mentioned()}\n`)
      if (!mentioned()) return
    }
    return next()
  })

  pc.bot.on('message:text', async (ctx, next) => {
    const text = ctx.message.text
    if (!ctx.message.is_topic_message || text.startsWith('/') || PERMISSION_REPLY_RE.test(text)) return next()
    const target = await agentForMessage(pc, ctx)
    if (!target) return next()
    await forward(pc, target.chat_id, target.workspace, target.pane, target.wrap(text), ctx.message.message_id)
  })

  pc.bot.on('message:photo', async (ctx, next) => {
    // Largest size is last in the array.
    const best = ctx.message.photo[ctx.message.photo.length - 1]!
    if (!(await forwardFile(pc, ctx, best.file_id, '（傳了一張照片）'))) return next()
  })

  pc.bot.on('message:document', async (ctx, next) => {
    const name = ctx.message.document.file_name
    if (!(await forwardFile(pc, ctx, ctx.message.document.file_id, `（傳了檔案${name ? `「${name}」` : ''}）`))) return next()
  })

  pc.bot.on('message:video', async (ctx, next) => {
    const name = ctx.message.video.file_name
    if (!(await forwardFile(pc, ctx, ctx.message.video.file_id, `（傳了影片${name ? `「${name}」` : ''}）`))) return next()
  })

  pc.bot.on('message:video_note', async (ctx, next) => {
    if (!(await forwardFile(pc, ctx, ctx.message.video_note.file_id, '（傳了圓形短影片）'))) return next()
  })

  pc.bot.on('message:voice', async (ctx, next) => {
    if (!(await forwardFile(pc, ctx, ctx.message.voice.file_id, '（傳了語音訊息）'))) return next()
  })

  pc.bot.on('message:audio', async (ctx, next) => {
    const a = ctx.message.audio
    const name = a.title ?? a.file_name
    if (!(await forwardFile(pc, ctx, a.file_id, `（傳了音訊${name ? `「${name}」` : ''}）`))) return next()
  })

  pc.bot.on('message:sticker', async (ctx, next) => {
    // A sticker is a reaction, not content to read: pass the emoji, skip the download.
    const target = await agentForMessage(pc, ctx)
    if (!target) return next()
    const emoji = ctx.message.sticker.emoji
    await forward(pc, target.chat_id, target.workspace, target.pane, target.wrap(`（傳了貼圖${emoji ? ` ${emoji}` : ''}）`), ctx.message.message_id)
  })
}

/**
 * `pane-report bind` from a pane in `ev.ws`: open the project agent now and let
 * it greet in the topic. Returns false when there is nothing to bind (no chat,
 * or the coordinator's own workspace) — the caller tells the coordinator.
 */
export async function handleBind(pc: PluginContext, ev: PaneEvent): Promise<boolean> {
  const chat_id = defaultChat(pc)
  if (!chat_id) return false
  let res: Resolution
  try {
    res = await ensureAgent(pc, chat_id, ev.ws)
  } catch (err) {
    pc.log(`telegram channel: bind ${ev.ws}: ${err}\n`)
    await sendText(pc, { chat_id, topic: ev.ws, text: `⚠️ 綁定失敗，開不了專案 Agent：${errText(err)}` })
    return true
  }
  if (res.kind === 'none') return false
  if (res.fresh) {
    await forward(pc, chat_id, ev.ws, res.pane, bindPrompt(res.nonce, ev.ws, ev.pane))
  } else {
    await sendText(pc, { chat_id, topic: ev.ws, text: `🔗 已經綁定，專案 Agent 是 ${res.pane}，直接在這裡傳訊息就好。` })
  }
  return true
}

export function formatForTopic(ev: PaneEvent): string {
  switch (ev.type) {
    case 'say':
      return ev.summary
    case 'bind':
      return `🔗 ${ev.summary}`
    case 'progress':
      return `📈 進度：${ev.summary}`
    case 'block': {
      const lines = [`⛔ 卡住（${ev.block.kind}）：${ev.summary}`]
      if (ev.block.question && !blockQuestions(ev.block).length) lines.push(`問題：${ev.block.question}`)
      return lines.join('\n')
    }
    case 'complete': {
      const c = ev.complete
      return [
        `✅ 完工：${ev.summary}`,
        `改動檔案：${c.changed_files.length ? c.changed_files.join('、') : '無'}`,
        `驗證：${c.verification}`,
        `殘留風險：${c.residual_risk}`,
      ].join('\n')
    }
  }
}

/**
 * Attachments follow the text into the topic. The text is already out, so a
 * bad file is reported in the topic instead of throwing (throwing would hand
 * the whole event to the coordinator and repeat the text).
 */
async function sendEventFiles(pc: PluginContext, chat_id: string, workspace: string, thread: number | undefined, files: string[]): Promise<void> {
  for (const f of files) {
    try {
      assertAttachment(pc, f)
      await sendFile(pc, chat_id, f, { ...(thread != null ? { message_thread_id: thread } : {}), disable_notification: false })
    } catch (err) {
      pc.log(`telegram channel: topic ${workspace}: attachment ${f} not sent: ${err}\n`)
      await sendText(pc, { chat_id, topic: workspace, text: `⚠️ 附件送不出：${f}\n${errText(err)}` }).catch(() => {})
    }
  }
}

/**
 * Send a project agent's event into its topic. Block questions with choices
 * also get ask buttons whose answer is typed back into the agent. Throws when
 * Telegram rejects the message; the caller then hands the event to the
 * coordinator instead.
 */
export async function sendPaneEventToTopic(pc: PluginContext, to: AgentRef, ev: PaneEvent): Promise<void> {
  const { chat_id } = to
  // say --topic posts into another topic of the same chat; it must already be known.
  const workspace = ev.type === 'say' && ev.topic ? ev.topic : to.workspace
  if (workspace !== to.workspace && getThread(pc, chat_id, workspace) == null) {
    throw new Error(`topic「${workspace}」還沒對應到 thread（要先有人在那個 topic 發過言）`)
  }
  const sentText = await sendText(pc, { chat_id, topic: workspace, text: formatForTopic(ev), options: { disable_notification: ev.type === 'progress' } })
  if ((ev.type === 'say' || ev.type === 'complete') && ev.files?.length) {
    await sendEventFiles(pc, chat_id, workspace, sentText?.message_thread_id ?? getThread(pc, chat_id, workspace), ev.files)
  }
  if (ev.type !== 'block') return
  const qs = blockQuestions(ev.block)
  if (!qs.length) return

  // One questionnaire for all of the block's questions; queued behind any
  // questionnaire already open in this topic (see ask.ts).
  await postAsk(pc, {
    chat_id,
    topic: workspace,
    questions: qs.map(q => ({
      question: q.question,
      choices: q.choices,
      ...(q.recommended != null ? { recommended: q.recommended + 1 } : {}),
    })),
    route: { pane: ev.pane, ...(to.nonce ? { nonce: to.nonce } : {}) },
    ...(sentText ? { notice: { message_id: sentText.message_id, summary: ev.summary } } : {}),
  })
}
