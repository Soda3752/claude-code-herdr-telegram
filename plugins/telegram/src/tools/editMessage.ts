import type { ToolModule } from './types.ts'

export const editMessage: ToolModule = {
  definition: {
    name: 'edit_message',
    description: 'Edit a message the bot previously sent. Useful for interim progress updates. Edits don\'t trigger push notifications — send a new reply when a long task completes so the user\'s device pings.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        text: { type: 'string' },
        format: {
          type: 'string',
          enum: ['text', 'markdownv2'],
          description: "Rendering mode. 'markdownv2' enables Telegram formatting (bold, italic, code, links). Caller must escape special chars per MarkdownV2 rules. Default: 'text' (plain, no escaping needed).",
        },
      },
      required: ['chat_id', 'message_id', 'text'],
    },
  },
  async handler(args, pc) {
    pc.access.assertAllowedChat(args.chat_id as string)
    const editFormat = (args.format as string | undefined) ?? 'text'
    const editParseMode = editFormat === 'markdownv2' ? 'MarkdownV2' as const : undefined
    const edited = await pc.bot.api.editMessageText(
      args.chat_id as string,
      Number(args.message_id),
      args.text as string,
      ...(editParseMode ? [{ parse_mode: editParseMode }] : []),
    )
    const id = typeof edited === 'object' ? edited.message_id : args.message_id
    return { content: [{ type: 'text', text: `edited (id: ${id})` }] }
  },
}
