import type { ReactionTypeEmoji } from 'grammy/types'
import type { ToolModule } from './types.ts'

export const react: ToolModule = {
  definition: {
    name: 'react',
    description: 'Add an emoji reaction to a Telegram message. Telegram only accepts a fixed whitelist (👍 👎 ❤ 🔥 👀 🎉 etc) — non-whitelisted emoji will be rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        emoji: { type: 'string' },
      },
      required: ['chat_id', 'message_id', 'emoji'],
    },
  },
  async handler(args, pc) {
    pc.access.assertAllowedChat(args.chat_id as string)
    await pc.bot.api.setMessageReaction(args.chat_id as string, Number(args.message_id), [
      { type: 'emoji', emoji: args.emoji as ReactionTypeEmoji['emoji'] },
    ])
    return { content: [{ type: 'text', text: 'reacted' }] }
  },
}
