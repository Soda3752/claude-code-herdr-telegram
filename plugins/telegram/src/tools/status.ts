import { GrammyError } from 'grammy'
import {
  clearStatusMessage,
  getStatusMessage,
  serializeStatus,
  setStatusMessage,
} from '../statusMessages.ts'
import type { ToolModule } from './types.ts'
import { sendText } from '../delivery.ts'
import { parseTopic } from '../topics.ts'

// Telegram caps a message at 4096 UTF-16 code units (= JS string length).
const MAX_STATUS_LENGTH = 4096
const ELLIPSIS = '…'
const QUEUED_TEXT = 'queued (network error, will retry)'

/** Truncate instead of splitting: a split would leave two messages for one key. */
export function fitStatusText(text: string): string {
  if (text.length <= MAX_STATUS_LENGTH) return text
  let cut = MAX_STATUS_LENGTH - ELLIPSIS.length
  // Don't leave half of a surrogate pair at the cut.
  const last = text.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return text.slice(0, cut) + ELLIPSIS
}

/**
 * How an editMessageText failure is handled:
 *   'unchanged' — same text as before; the edit is a no-op, treat as success.
 *   'gone'      — the message was deleted or can no longer be edited; send a new one.
 *   'fail'      — anything else (network, timeout, other API errors): report the
 *                 error and do NOT send a new message, which could duplicate it.
 */
function classifyEditError(err: unknown): 'unchanged' | 'gone' | 'fail' {
  if (!(err instanceof GrammyError)) return 'fail'
  const d = err.description.toLowerCase()
  if (d.includes('message is not modified')) return 'unchanged'
  if (
    d.includes('message to edit not found') ||
    d.includes("message can't be edited") ||
    d.includes('message_id_invalid') ||
    d.includes('message not found')
  ) return 'gone'
  return 'fail'
}

export const status: ToolModule = {
  definition: {
    name: 'status',
    description:
      'Show progress for one ongoing task as a single Telegram message that is edited in place. The first call for a key sends a message; later calls with the same chat_id + key edit that same message (survives plugin restarts). Pass final: true when the task is done: a NEW message is sent (so the phone rings) and the progress message is deleted. Text over 4096 characters is truncated with "…".',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        key: {
          type: 'string',
          description: 'Stable id for the task, e.g. "my-app-2". Same key in the same chat and topic = same message; the same key in another topic is a separate message.',
        },
        text: { type: 'string' },
        final: {
          type: 'boolean',
          description: 'true when the task is finished: send a new message and delete the progress message. Default false.',
        },
        topic: {
          type: 'string',
          description: 'Herdr workspace name (e.g. "my-app"). Sends into that workspace\'s private-chat topic, created on first use. Omit to send to the main chat. When the inbound <channel> tag has a topic attribute, pass the same value back here.',
        },
      },
      required: ['chat_id', 'key', 'text'],
    },
  },
  async handler(args, pc) {
    const chat_id = args.chat_id as string
    const rawKey = args.key
    const rawText = args.text
    const final = args.final === true
    if (typeof rawKey !== 'string' || rawKey === '') throw new Error('key must be a non-empty string')
    const topic = parseTopic(args.topic)
    // The topic is part of the key: same key in two topics = two messages.
    // Without a topic the stored key is unchanged, so existing mappings keep working.
    const key = topic ? `${rawKey}\u0000topic:${topic}` : rawKey
    const route = topic ? { topic } : {}
    if (typeof rawText !== 'string' || rawText === '') throw new Error('text must be a non-empty string')
    if (args.final != null && typeof args.final !== 'boolean') throw new Error('final must be a boolean')
    pc.access.assertAllowedChat(chat_id)
    const text = fitStatusText(rawText)
    // New messages ring; edits never do.
    const notify = { disable_notification: false }

    return serializeStatus(pc, chat_id, key, async () => {
      const existing = getStatusMessage(pc, chat_id, key)

      if (final) {
        const sent = await sendText(pc, {
          chat_id, text, options: { ...notify }, ...route,
          origin: { kind: 'status', chat_id, key, final: true, ...(existing != null ? { replaces: existing } : {}) },
        })
        // Queued: the sweep sends it and then deletes the progress message.
        if (!sent) return { content: [{ type: 'text', text: QUEUED_TEXT }] }
        if (existing != null) {
          try {
            await pc.bot.api.deleteMessage(chat_id, existing)
          } catch (err) {
            pc.log(`telegram channel: status ${rawKey}: could not delete progress message ${existing}: ${err}\n`)
          }
          clearStatusMessage(pc, chat_id, key)
        }
        return { content: [{ type: 'text', text: `final sent (id: ${sent.message_id})` }] }
      }

      if (existing != null) {
        try {
          await pc.bot.api.editMessageText(chat_id, existing, text)
          setStatusMessage(pc, chat_id, key, existing)
          return { content: [{ type: 'text', text: `edited (id: ${existing})` }] }
        } catch (err) {
          const kind = classifyEditError(err)
          if (kind === 'unchanged') {
            return { content: [{ type: 'text', text: `unchanged (id: ${existing})` }] }
          }
          if (kind === 'fail') throw err
          pc.log(`telegram channel: status ${rawKey}: message ${existing} not editable, sending a new one: ${err}\n`)
        }
      }

      const sent = await sendText(pc, {
        chat_id, text, options: { ...notify }, ...route,
        origin: { kind: 'status', chat_id, key, final: false, ...(existing != null ? { replaces: existing } : {}) },
      })
      // Queued: the sweep sends it and then maps the key to it.
      if (!sent) return { content: [{ type: 'text', text: QUEUED_TEXT }] }
      setStatusMessage(pc, chat_id, key, sent.message_id)
      return { content: [{ type: 'text', text: `sent (id: ${sent.message_id})` }] }
    })
  },
}
