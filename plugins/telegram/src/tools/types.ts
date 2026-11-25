/**
 * One MCP tool = one module exporting a ToolModule. Add a tool by creating a
 * file next to this one and listing it in index.ts.
 */

import type { PluginContext } from '../context.ts'

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export type ToolDefinition = {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

export type ToolModule = {
  definition: ToolDefinition
  /** Throw to report failure — the dispatcher turns it into `<name> failed: <msg>`. */
  handler: (args: Record<string, unknown>, pc: PluginContext) => Promise<ToolResult>
}
