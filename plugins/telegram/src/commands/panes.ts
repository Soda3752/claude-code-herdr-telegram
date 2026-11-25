/**
 * /panes: every Herdr agent pane with its workspace, title and status.
 * Read-only — it never types into any pane.
 */

import type { CommandDef } from './types.ts'

type Agent = {
  pane_id?: string
  workspace_id?: string
  agent_status?: string
  name?: string
  terminal_title_stripped?: string
}

type Workspace = { workspace_id?: string; label?: string }

const STATUS_ICON: Record<string, string> = {
  blocked: '⚠️',
  working: '⏳',
  done: '✅',
  idle: '💤',
}

const STATUS_TEXT: Record<string, string> = {
  blocked: '等你決定',
  working: '工作中',
  done: '已完成',
  idle: '閒置',
}

const LEGEND = '圖例：' + Object.keys(STATUS_TEXT).map(s => `${STATUS_ICON[s]} ${STATUS_TEXT[s]}`).join('　')

// Blocked first: those are the panes waiting on a person.
const STATUS_ORDER = ['blocked', 'working', 'done', 'idle']

function rank(status: string): number {
  const i = STATUS_ORDER.indexOf(status)
  return i === -1 ? STATUS_ORDER.length : i
}

export function formatPanes(agentsJson: string, workspacesJson: string): string {
  const agents: Agent[] = JSON.parse(agentsJson)?.result?.agents ?? []
  const workspaces: Workspace[] = JSON.parse(workspacesJson)?.result?.workspaces ?? []
  if (agents.length === 0) return '目前沒有任何 agent pane。'

  const label = new Map(workspaces.map(w => [w.workspace_id, w.label]))
  const counts = new Map<string, number>()
  const lines = [...agents]
    .sort((a, b) => rank(a.agent_status ?? '') - rank(b.agent_status ?? ''))
    .map(a => {
      const status = a.agent_status ?? 'unknown'
      counts.set(status, (counts.get(status) ?? 0) + 1)
      const ws = label.get(a.workspace_id) ?? a.workspace_id ?? '?'
      const head = `${STATUS_ICON[status] ?? '❔'} ${ws}${a.name ? ` · ${a.name}` : ''}（${a.pane_id ?? '?'}）${STATUS_TEXT[status] ?? status}`
      // The terminal title is what the agent says it's working on.
      const doing = a.terminal_title_stripped
      return doing && doing !== a.name ? `${head}\n　└ ${doing}` : head
    })

  const summary = [...counts.entries()]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([s, n]) => `${STATUS_TEXT[s] ?? s} ${n}`)
    .join('、')
  return `共 ${agents.length} 個 pane：${summary}\n${LEGEND}\n\n${lines.join('\n')}`
}

export const panesCommand: CommandDef = {
  name: 'panes',
  description: '列出所有 pane 的名稱和狀態',
  paneless: true,
  async run(r) {
    const [agents, workspaces] = await Promise.all([r.herdr.listAgents(), r.herdr.listWorkspaces()])
    await r.reply(formatPanes(agents, workspaces))
  },
}
