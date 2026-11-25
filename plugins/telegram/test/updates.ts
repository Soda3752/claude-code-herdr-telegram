/**
 * Builders for inbound Telegram updates. Feed them to `h.receive(update)`.
 * Text starting with "/" gets a bot_command entity so grammy's bot.command()
 * matches it like a real client message.
 */

import type { Update, MessageEntity } from 'grammy/types'

let updateId = 1
let messageId = 100

type From = { id: number; username?: string; first_name?: string }

function user(from: From) {
  return { id: from.id, is_bot: false, first_name: from.first_name ?? 'User', ...(from.username ? { username: from.username } : {}) }
}

function baseMessage(chat: { id: number; type: 'private' | 'group' | 'supergroup' }, from: From, extra: Record<string, unknown>) {
  return {
    message_id: messageId++,
    date: 1760000000,
    chat: chat.type === 'private'
      ? { id: chat.id, type: 'private', first_name: from.first_name ?? 'User' }
      : { id: chat.id, type: chat.type, title: 'Group' },
    from: user(from),
    ...extra,
  }
}

function commandEntities(text: string): MessageEntity[] | undefined {
  const m = /^\/\S+/.exec(text)
  return m ? [{ type: 'bot_command', offset: 0, length: m[0].length }] : undefined
}

export function dmText(from: From, text: string, extra: Record<string, unknown> = {}): Update {
  const entities = commandEntities(text)
  return {
    update_id: updateId++,
    message: baseMessage({ id: from.id, type: 'private' }, from, { text, ...(entities ? { entities } : {}), ...extra }),
  } as Update
}

export function groupText(chatId: number, from: From, text: string, extra: Record<string, unknown> = {}): Update {
  return {
    update_id: updateId++,
    message: baseMessage({ id: chatId, type: 'supergroup' }, from, { text, ...extra }),
  } as Update
}

export function dmPhoto(from: From, photo: { file_id: string; file_unique_id: string; caption?: string }, extra: Record<string, unknown> = {}): Update {
  return {
    update_id: updateId++,
    message: baseMessage({ id: from.id, type: 'private' }, from, {
      photo: [
        { file_id: 'small-' + photo.file_id, file_unique_id: 'small', width: 90, height: 90 },
        { file_id: photo.file_id, file_unique_id: photo.file_unique_id, width: 1280, height: 1280 },
      ],
      ...(photo.caption ? { caption: photo.caption } : {}),
      ...extra,
    }),
  } as Update
}

export function dmDocument(
  from: From,
  doc: { file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string; file_size?: number; caption?: string },
  extra: Record<string, unknown> = {},
): Update {
  const { caption, ...document } = doc
  return {
    update_id: updateId++,
    message: baseMessage({ id: from.id, type: 'private' }, from, {
      document: { file_unique_id: 'doc-uniq', ...document },
      ...(caption ? { caption } : {}),
      ...extra,
    }),
  } as Update
}

export function callbackQuery(
  from: From,
  data: string,
  message?: { message_id: number; chat_id: number; text?: string; thread_id?: number; chat_type?: 'private' | 'supergroup' },
): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cbq-${updateId}`,
      from: user(from),
      chat_instance: 'ci',
      data,
      ...(message ? {
        message: {
          message_id: message.message_id,
          date: 1760000000,
          chat: message.chat_type === 'supergroup'
            ? { id: message.chat_id, type: 'supergroup', title: 'Group', is_forum: true }
            : { id: message.chat_id, type: 'private', first_name: 'User' },
          ...(message.text ? { text: message.text } : {}),
          ...(message.thread_id != null ? { message_thread_id: message.thread_id, is_topic_message: true } : {}),
        },
      } : {}),
    },
  } as Update
}

/** Any other private-chat message (video, voice, sticker…): `fields` holds its media field(s). */
export function dmMessage(from: From, fields: Record<string, unknown>, extra: Record<string, unknown> = {}): Update {
  return {
    update_id: updateId++,
    message: baseMessage({ id: from.id, type: 'private' }, from, { ...fields, ...extra }),
  } as Update
}
