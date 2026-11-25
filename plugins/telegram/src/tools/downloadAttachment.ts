import { downloadToInbox } from '../attachments.ts'
import type { ToolModule } from './types.ts'

export const downloadAttachment: ToolModule = {
  definition: {
    name: 'download_attachment',
    description: 'Download a file attachment from a Telegram message to the local inbox. Use when the inbound <channel> meta shows attachment_file_id. Returns the local file path ready to Read. Telegram caps bot downloads at 20MB.',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: 'The attachment_file_id from inbound meta' },
      },
      required: ['file_id'],
    },
  },
  async handler(args, pc) {
    const path = await downloadToInbox(pc, args.file_id as string)
    return { content: [{ type: 'text', text: path }] }
  },
}
