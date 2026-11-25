/**
 * Role topics: a topic with no binding whose name matches a tab label in the
 * coordinator's own workspace (DemoShop: topic「APP專案PM」↔ tab「APP專案PM」).
 * Messages there go straight to that tab's pane, its pane-reports go straight
 * back to the topic (topicBinding.ts), and the status card, /status and the
 * Menu buttons act on that pane instead of the coordinator.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { PluginContext } from './context.ts'

/** The agent pane in the coordinator's workspace whose tab is labeled `topic`, if any. */
export async function rolePaneForTopic(pc: PluginContext, topic: string): Promise<string | undefined> {
  return (await rolePaneInfo(pc, topic))?.pane
}

/** Same lookup, plus the Claude session running in that pane (changes after /clear). */
export async function rolePaneInfo(pc: PluginContext, topic: string): Promise<{ pane: string; session?: string } | undefined> {
  const self = pc.herdrPaneId
  if (!self || !pc.herdr.listTabs) return undefined
  const workspace = self.split(':')[0]!
  const tabs: Array<{ tab_id?: string; label?: string }> = JSON.parse(await pc.herdr.listTabs(workspace))?.result?.tabs ?? []
  const tab = tabs.find(t => t.label === topic)
  if (!tab?.tab_id) return undefined
  const agents: Array<{ pane_id?: string; tab_id?: string; agent_session?: { value?: string } }> =
    JSON.parse(await pc.herdr.listAgents())?.result?.agents ?? []
  const a = agents.find(a => a.tab_id === tab.tab_id && a.pane_id && a.pane_id !== self)
  if (!a?.pane_id) return undefined
  return { pane: a.pane_id, ...(a.agent_session?.value ? { session: a.agent_session.value } : {}) }
}

const BRIEFED_FILE = 'role-briefed.json'

/**
 * True the first time `pane` is reached in this Claude session (or ever, when
 * the session is unknown); records it so later messages skip the brief.
 */
export function needsBrief(pc: PluginContext, pane: string, session: string | undefined): boolean {
  const path = join(pc.paths.STATE_DIR, BRIEFED_FILE)
  let seen: Record<string, string> = {}
  try { seen = JSON.parse(readFileSync(path, 'utf8')) } catch {}
  const key = session ?? '?'
  if (seen[pane] === key) return false
  seen[pane] = key
  try {
    mkdirSync(pc.paths.STATE_DIR, { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(seen, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    pc.log(`telegram channel: role brief state not saved: ${err}\n`)
  }
  return true
}
