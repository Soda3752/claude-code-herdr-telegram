/**
 * Pane `handoff` events → the same-pane /handoff flow, no confirm step.
 *
 * The context-usage Stop hook (hooks/context-handoff.ts) sends `pane-report
 * handoff` once its session passes the threshold. The pane keeps its id, so
 * topic bindings and a wave's `herdr agent wait` on it stay valid.
 *
 * Messages go to the pane's own topic when it is a topic's bound pane, else to
 * the topic named after its workspace when one is known, else to the
 * coordinator's workspace topic, else to the main chat.
 */

import type { HandoffEvent } from '../../../tools/pane-report/events.ts'
import { confirmDeps, runHandoff, type HandoffRun } from './commands/confirm.ts'
import type { PluginContext } from './context.ts'
import { sendText } from './delivery.ts'
import { defaultChat, topicForPane } from './topicBinding.ts'
import { getThread } from './topics.ts'

/** The hook fires while the turn is still ending: wait this long for the pane to go idle. */
export const IDLE_WAIT_MS = 2 * 60_000
const IDLE_POLL_MS = 2_000

const running = new WeakMap<PluginContext, Map<string, Promise<void>>>()

function runs(pc: PluginContext): Map<string, Promise<void>> {
  let m = running.get(pc)
  if (!m) running.set(pc, (m = new Map()))
  return m
}

/** Tests: the detached handoff started for `pane`. */
export function paneHandoffRun(pc: PluginContext, pane: string): Promise<void> | undefined {
  return runs(pc).get(pane)
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function ownWorkspace(pc: PluginContext): Promise<string | undefined> {
  if (!pc.herdrPaneId) return undefined
  try {
    const agents = JSON.parse(await pc.herdr.listAgents())?.result?.agents
    const own = Array.isArray(agents) ? agents.find((a: any) => a?.pane_id === pc.herdrPaneId) : undefined
    if (!own?.workspace_id) return undefined
    const wss = JSON.parse(await pc.herdr.listWorkspaces())?.result?.workspaces
    const ws = Array.isArray(wss) ? wss.find((w: any) => w?.workspace_id === own.workspace_id) : undefined
    return typeof ws?.label === 'string' ? ws.label : undefined
  } catch {
    return undefined
  }
}

/** Where this pane's handoff messages go. undefined: no chat configured at all. */
async function destination(pc: PluginContext, ev: HandoffEvent): Promise<{ chat_id: string; topic?: string } | undefined> {
  const bound = topicForPane(pc, ev.pane)
  if (bound) return { chat_id: bound.chat_id, topic: bound.workspace }
  const chat_id = defaultChat(pc)
  if (!chat_id) return undefined
  if (getThread(pc, chat_id, ev.ws) != null) return { chat_id, topic: ev.ws }
  const own = await ownWorkspace(pc)
  if (own && getThread(pc, chat_id, own) != null) return { chat_id, topic: own }
  return { chat_id }
}

async function waitIdle(pc: PluginContext, pane: string): Promise<void> {
  const d = confirmDeps(pc)
  const startedAt = d.now()
  while (d.now() - startedAt < IDLE_WAIT_MS) {
    try {
      const agents = JSON.parse(await pc.herdr.listAgents())?.result?.agents
      const a = Array.isArray(agents) ? agents.find((x: any) => x?.pane_id === pane) : undefined
      if (!a || a.agent_status === 'idle' || a.agent_status === 'done') return
    } catch {
      return
    }
    await d.sleep(IDLE_POLL_MS)
  }
}

/** Starts the handoff detached and returns true; a second event for a pane already handing off is dropped. */
export function handlePaneHandoff(pc: PluginContext, ev: HandoffEvent): boolean {
  const m = runs(pc)
  if (m.has(ev.pane)) {
    pc.log(`telegram channel: handoff for ${ev.pane} already running, ignoring ${ev.id}\n`)
    return true
  }
  const label = `${ev.ws} ${ev.tab}（${ev.pane}）`
  const run = (async () => {
    const to = await destination(pc, ev)
    const say = async (text: string) => {
      if (!to) return
      await sendText(pc, { chat_id: to.chat_id, topic: to.topic, text })
    }
    const bound = topicForPane(pc, ev.pane)
    const r: HandoffRun = {
      pc,
      herdr: pc.herdr,
      pane: ev.pane,
      who: ev.pane === pc.herdrPaneId ? '總管' : 'pane',
      ...(bound ? { binding: { workspace: bound.workspace, nonce: bound.nonce } } : {}),
      async typeSlash(text) {
        await pc.herdr.sendText(ev.pane, text)
        await pc.herdr.sendKeys(ev.pane, ['enter'])
      },
      reply: text => say(`${label}：${text}`),
      editMessage: text => say(`${label}：${text}`),
    }
    await say(`🔁 ${label} 自動交接：${ev.summary}`)
    await waitIdle(pc, ev.pane)
    await runHandoff(r)
  })()
    .catch(async err => {
      pc.log(`telegram channel: auto handoff for ${ev.pane} failed: ${errText(err)}\n`)
    })
    .finally(() => { m.delete(ev.pane) })
  m.set(ev.pane, run)
  return true
}
