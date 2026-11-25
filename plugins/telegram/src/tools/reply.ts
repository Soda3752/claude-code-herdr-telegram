import { assertAttachment, sendFile } from '../attachments.ts'
import { MAX_CHUNK_LIMIT } from '../config.ts'
import { chunk } from '../telegram.ts'
import type { ToolModule } from './types.ts'
import { DeliveryError, sendTexts } from '../delivery.ts'
import { parseTopic } from '../topics.ts'
import { noteTurnReply } from '../turnStatus.ts'

export const reply: ToolModule = {
  definition: {
    name: 'reply',
    description:
      'Reply on Telegram. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or documents.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        text: { type: 'string' },
        reply_to: {
          type: 'string',
          description: 'Message ID to thread under. Use message_id from the inbound <channel> block.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute file paths to attach. Images send as photos (inline preview); other types as documents. Max 50MB each.',
        },
        format: {
          type: 'string',
          enum: ['text', 'markdownv2'],
          description: "Rendering mode. 'markdownv2' enables Telegram formatting (bold, italic, code, links). Caller must escape special chars per MarkdownV2 rules. Default: 'text' (plain, no escaping needed).",
        },
        topic: {
          type: 'string',
          description: 'Herdr workspace name (e.g. "my-app"). Sends into that workspace\'s private-chat topic, created on first use. Omit to send to the main chat. When the inbound <channel> tag has a topic attribute, pass the same value back here.',
        },
      },
      required: ['chat_id', 'text'],
    },
  },
  async handler(args, pc) {
    const { access: store } = pc
    const chat_id = args.chat_id as string
    const text = args.text as string
    const reply_to = args.reply_to != null ? Number(args.reply_to) : undefined
    const files = (args.files as string[] | undefined) ?? []
    const format = (args.format as string | undefined) ?? 'text'
    const parseMode = format === 'markdownv2' ? 'MarkdownV2' as const : undefined
    // Every send rings; there are no silent levels.
    const notify = { disable_notification: false }
    const topic = parseTopic(args.topic)

    store.assertAllowedChat(chat_id)

    for (const f of files) assertAttachment(pc, f)

    const access = store.loadAccess()
    const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
    const mode = access.chunkMode ?? 'length'
    const replyMode = access.replyToMode ?? 'first'
    const chunks = chunk(text, limit, mode)
    const sentIds: number[] = []
    let queuedParts = 0
    let textThread: number | undefined

    try {
      // Text chunks go through the delivery ledger (retry + restart resend).
      const { sent, queued } = await sendTexts(pc, chunks.map((c, i) => {
        const shouldReplyTo =
          reply_to != null &&
          replyMode !== 'off' &&
          (replyMode === 'all' || i === 0)
        return {
          chat_id,
          text: c,
          ...(topic ? { topic } : {}),
          options: {
            ...(shouldReplyTo ? { reply_parameters: { message_id: reply_to } } : {}),
            ...(parseMode ? { parse_mode: parseMode } : {}),
            ...notify,
          },
        }
      }))
      sentIds.push(...sent.map(m => m.message_id))
      textThread = sent.at(-1)?.message_thread_id
      queuedParts = queued
    } catch (err) {
      if (err instanceof DeliveryError) sentIds.push(...err.sentIds)
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(
        `reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`,
      )
    }

    // Network down: the remaining text is queued and goes out automatically.
    // Report success so the caller doesn't resend (that would duplicate).
    // Attachments aren't queued, so they're skipped and reported instead.
    if (queuedParts > 0) {
      const head = sentIds.length > 0 ? `sent ${sentIds.length} part(s) (ids: ${sentIds.join(', ')}); ` : ''
      const filesNote = files.length > 0
        ? `; ${files.length} attachment(s) NOT sent (attachments are not queued — send only the files again later)`
        : ''
      return { content: [{ type: 'text', text: `${head}queued (network error, will retry): ${queuedParts} part(s)${filesNote}` }] }
    }

    // Files go as separate messages (Telegram doesn't mix text+file in one
    // sendMessage call). Thread under reply_to if present. With a topic they
    // follow the text into whatever thread it actually landed in.
    const thread = topic ? textThread : undefined
    for (const f of files) {
      const sent = await sendFile(pc, chat_id, f, {
        ...(reply_to != null && replyMode !== 'off' ? { reply_parameters: { message_id: reply_to } } : {}),
        ...(thread != null ? { message_thread_id: thread } : {}),
        ...notify,
      })
      sentIds.push(sent.message_id)
    }

    noteTurnReply(pc, chat_id, topic)
    const result =
      sentIds.length === 1
        ? `sent (id: ${sentIds[0]})`
        : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
    return { content: [{ type: 'text', text: result }] }
  },
}
