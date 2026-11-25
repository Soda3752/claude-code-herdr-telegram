/**
 * After each turn that answered on Telegram, send a silent status card (model,
 * context, session / weekly usage) to where the last answer went.
 *
 * Two kinds of turns are watched, each keyed by its own pane:
 *   - the coordinator, after the reply tool sent something
 *   - a topic's project agent, after its say / block / complete reached the
 *     topic (its Menu acts on the agent: commands/index.ts targetPane)
 *
 * "Turn ended" = Herdr reports the pane as not `working` on two polls in a row
 * (one poll can land in a gap between tool calls). Nothing is polled until an
 * answer has been sent, so idle panes cost no herdr calls.
 */

import type { PluginContext } from './context.ts'
import { STATUS_READ_LINES } from './commands/registry.ts'
import { formatStatusCard, parseStatus } from './commands/statusline.ts'
import { statusCardKeyboard } from './commands/keyboard.ts'
import { sendText } from './delivery.ts'
import { rolePaneForTopic } from './rolePane.ts'
import { getBinding } from './topicBinding.ts'

export const TURN_POLL_MS = 3000
/** Consecutive non-working polls before the turn counts as over. */
export const IDLE_POLLS = 2

type Target = { chat_id: string; topic?: string }
type Watch = { target: Target; idlePolls: number }
type State = { watches: Map<string, Watch>; busy: boolean }

const states = new WeakMap<PluginContext, State>()

function state(pc: PluginContext): State {
  let s = states.get(pc)
  if (!s) { s = { watches: new Map(), busy: false }; states.set(pc, s) }
  return s
}

function watch(pc: PluginContext, pane: string, chat_id: string, topic: string | undefined): void {
  state(pc).watches.set(pane, { target: { chat_id, ...(topic ? { topic } : {}) }, idlePolls: 0 })
}

/** Called by the reply tool after a successful send: the card follows this turn. */
export function noteTurnReply(pc: PluginContext, chat_id: string, topic?: string): void {
  if (pc.herdrPaneId) watch(pc, pc.herdrPaneId, chat_id, topic)
}

/** Called after a project agent's say / block / complete reached its topic. */
export function noteAgentTurn(pc: PluginContext, pane: string, chat_id: string, topic: string): void {
  watch(pc, pane, chat_id, topic)
}

function statuses(agentsJson: string): Map<string, string | undefined> {
  const agents: Array<{ pane_id?: string; agent_status?: string }> = JSON.parse(agentsJson)?.result?.agents ?? []
  return new Map(agents.filter(a => a.pane_id).map(a => [a.pane_id!, a.agent_status]))
}

/**
 * The coordinator relayed a role pane's words into the role's topic: show that
 * role pane's numbers, not the coordinator's. Bound topics are watched by their
 * own agent pane already (noteAgentTurn).
 */
async function cardPane(pc: PluginContext, pane: string, w: Watch): Promise<string> {
  const topic = w.target.topic
  if (pane !== pc.herdrPaneId || !topic || getBinding(pc, w.target.chat_id, topic)) return pane
  return (await rolePaneForTopic(pc, topic).catch(() => undefined)) ?? pane
}

async function sendCard(pc: PluginContext, watched: string, w: Watch): Promise<void> {
  const pane = await cardPane(pc, watched, w)
  const parsed = parseStatus(await pc.herdr.readPane(pane, STATUS_READ_LINES))
  if (!parsed.ok) {
    pc.log(`telegram channel: turn status card skipped for ${pane}: status line unreadable\n`)
    return
  }
  await sendText(pc, {
    chat_id: w.target.chat_id,
    text: formatStatusCard(pane, parsed),
    ...(w.target.topic ? { topic: w.target.topic } : {}),
    options: { disable_notification: true, reply_markup: statusCardKeyboard() },
  })
}

/** One poll. Exported for tests; the timer in startTurnStatusWatcher calls it. */
export async function checkTurnEnd(pc: PluginContext): Promise<void> {
  const s = state(pc)
  if (s.watches.size === 0 || s.busy) return
  s.busy = true
  try {
    const status = statuses(await pc.herdr.listAgents())
    for (const [pane, w] of [...s.watches]) {
      if (status.get(pane) === 'working') { w.idlePolls = 0; continue }
      if (++w.idlePolls < IDLE_POLLS) continue
      s.watches.delete(pane)
      try {
        await sendCard(pc, pane, w)
      } catch (err) {
        pc.log(`telegram channel: turn status card failed for ${pane}: ${err instanceof Error ? err.message : String(err)}\n`)
      }
    }
  } catch (err) {
    pc.log(`telegram channel: turn status card failed: ${err instanceof Error ? err.message : String(err)}\n`)
  } finally {
    s.busy = false
  }
}

/** Starts the poll timer (unref'd). Returns a stop function. */
export function startTurnStatusWatcher(pc: PluginContext, intervalMs = TURN_POLL_MS): () => void {
  const timer = setInterval(() => { void checkTurnEnd(pc) }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
