/**
 * Tool registry + MCP dispatch. To add a tool: create a ToolModule file and
 * append it to TOOLS. Order here is the order tools/list returns.
 */

import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { PluginContext } from '../context.ts'
import type { ToolModule } from './types.ts'
import { reply } from './reply.ts'
import { react } from './react.ts'
import { downloadAttachment } from './downloadAttachment.ts'
import { editMessage } from './editMessage.ts'
// --- DEMO-597 ---
import { ask } from './ask.ts'
// --- DEMO-599 ---
import { status } from './status.ts'

export const TOOLS: ToolModule[] = [reply, react, downloadAttachment, editMessage, /* DEMO-597 */ ask, /* DEMO-599 */ status]

export function registerTools(pc: PluginContext, tools: ToolModule[] = TOOLS): void {
  const byName = new Map(tools.map(t => [t.definition.name, t]))

  pc.mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(t => t.definition),
  }))

  pc.mcp.setRequestHandler(CallToolRequestSchema, async req => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    const tool = byName.get(req.params.name)
    if (!tool) {
      return {
        content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }],
        isError: true,
      }
    }
    try {
      return await tool.handler(args, pc)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
        isError: true,
      }
    }
  })
}
