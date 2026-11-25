/**
 * Inbound: bot commands and incoming messages → gate → channel notification.
 */

import type { Context } from 'grammy'
import type { ReactionTypeEmoji } from 'grammy/types'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { PluginContext } from './context.ts'
import { PERMISSION_REPLY_RE } from './permissions.ts'
import { fileUrl } from './telegram.ts'
import { commandHelp, registerSlashCommands } from './commands/index.ts'
import { workspaceForThread } from './topics.ts'

export type AttachmentMeta = {
  kind: string
  file_id: string
  size?: number
  mime?: string
  name?: string
}

// Filenames and titles are uploader-controlled. They land inside the <channel>
// notification — delimiter chars would let the uploader break out of the tag
// or forge a second meta entry.
export function safeName(s: string | undefined): string | undefined {
  return s?.replace(/[<>\[\]\r\n;]/g, '_')
}

// Pairing commands are DM-only. Responding in groups would: (1) leak pairing
// codes via /status to other group members, (2) confirm bot presence in
// non-allowlisted groups, (3) spam channels the operator never approved.
// Silent drop matches the gate's behavior for unrecognized groups. The
// coordinator commands (and /help listing them) also answer in configured
// groups, for allowlisted senders only — see groupCommandGate.
//
// Must be registered before registerInboundMessages: commands are also
// message:text updates, and the command handler stops the chain on a match.
export function registerCommands(pc: PluginContext): void {
  const { bot, access: store } = pc

  // Slash commands for the coordinator's pane (DEMO-601). Registered first so
  // an allowlisted /status gets the coordinator status; everyone else falls
  // through to the pairing /status below.
  registerSlashCommands(pc)

  bot.command('start', async ctx => {
    if (!store.dmCommandGate(ctx)) return
    await ctx.reply(
      `This bot bridges Telegram to a Claude Code session.\n\n` +
      `To pair:\n` +
      `1. DM me anything — you'll get a 6-char code\n` +
      `2. In Claude Code: /telegram:access pair <code>\n\n` +
      `After that, DMs here reach that session.`
    )
  })

  bot.command('help', async ctx => {
    if (store.groupCommandGate(ctx)) {
      await ctx.reply(`總管指令（只作用在總管自己的 pane）：\n${commandHelp()}`)
      return
    }
    const gated = store.dmCommandGate(ctx)
    if (!gated) return
    const paired = gated.access.allowFrom.includes(gated.senderId)
    await ctx.reply(
      `Messages you send here route to a paired Claude Code session. ` +
      `Text and photos are forwarded; replies and reactions come back.\n\n` +
      `/start — pairing instructions\n` +
      `/status — check your pairing state` +
      (paired ? `\n\n總管指令（只作用在總管自己的 pane）：\n${commandHelp()}` : '')
    )
  })

  bot.command('status', async ctx => {
    const gated = store.dmCommandGate(ctx)
    if (!gated) return
    const { access, senderId } = gated

    if (access.allowFrom.includes(senderId)) {
      const name = ctx.from!.username ? `@${ctx.from!.username}` : senderId
      await ctx.reply(`Paired as ${name}.`)
      return
    }

    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        await ctx.reply(
          `Pending pairing — run in Claude Code:\n\n/telegram:access pair ${code}`
        )
        return
      }
    }

    await ctx.reply(`Not paired. Send me a message to get a pairing code.`)
  })
}

export function registerInboundMessages(pc: PluginContext): void {
  const { bot, paths, token, log } = pc
  const INBOX_DIR = paths.INBOX_DIR

  bot.on('message:text', async ctx => {
    await handleInbound(pc, ctx, ctx.message.text, undefined)
  })

  bot.on('message:photo', async ctx => {
    const caption = ctx.message.caption ?? '(photo)'
    // Defer download until after the gate approves — any user can send photos,
    // and we don't want to burn API quota or fill the inbox for dropped messages.
    await handleInbound(pc, ctx, caption, async () => {
      // Largest size is last in the array.
      const photos = ctx.message.photo
      const best = photos[photos.length - 1]
      try {
        const file = await ctx.api.getFile(best.file_id)
        if (!file.file_path) return undefined
        const url = fileUrl(token, file.file_path)
        const res = await pc.fetch(url)
        const buf = Buffer.from(await res.arrayBuffer())
        const ext = file.file_path.split('.').pop() ?? 'jpg'
        const path = join(INBOX_DIR, `${Date.now()}-${best.file_unique_id}.${ext}`)
        mkdirSync(INBOX_DIR, { recursive: true })
        writeFileSync(path, buf)
        return path
      } catch (err) {
        log(`telegram channel: photo download failed: ${err}\n`)
        return undefined
      }
    })
  })

  bot.on('message:document', async ctx => {
    const doc = ctx.message.document
    const name = safeName(doc.file_name)
    const text = ctx.message.caption ?? `(document: ${name ?? 'file'})`
    await handleInbound(pc, ctx, text, undefined, {
      kind: 'document',
      file_id: doc.file_id,
      size: doc.file_size,
      mime: doc.mime_type,
      name,
    })
  })

  bot.on('message:voice', async ctx => {
    const voice = ctx.message.voice
    const text = ctx.message.caption ?? '(voice message)'
    await handleInbound(pc, ctx, text, undefined, {
      kind: 'voice',
      file_id: voice.file_id,
      size: voice.file_size,
      mime: voice.mime_type,
    })
  })

  bot.on('message:audio', async ctx => {
    const audio = ctx.message.audio
    const name = safeName(audio.file_name)
    const text = ctx.message.caption ?? `(audio: ${safeName(audio.title) ?? name ?? 'audio'})`
    await handleInbound(pc, ctx, text, undefined, {
      kind: 'audio',
      file_id: audio.file_id,
      size: audio.file_size,
      mime: audio.mime_type,
      name,
    })
  })

  bot.on('message:video', async ctx => {
    const video = ctx.message.video
    const text = ctx.message.caption ?? '(video)'
    await handleInbound(pc, ctx, text, undefined, {
      kind: 'video',
      file_id: video.file_id,
      size: video.file_size,
      mime: video.mime_type,
      name: safeName(video.file_name),
    })
  })

  bot.on('message:video_note', async ctx => {
    const vn = ctx.message.video_note
    await handleInbound(pc, ctx, '(video note)', undefined, {
      kind: 'video_note',
      file_id: vn.file_id,
      size: vn.file_size,
    })
  })

  bot.on('message:sticker', async ctx => {
    const sticker = ctx.message.sticker
    const emoji = sticker.emoji ? ` ${sticker.emoji}` : ''
    await handleInbound(pc, ctx, `(sticker${emoji})`, undefined, {
      kind: 'sticker',
      file_id: sticker.file_id,
      size: sticker.file_size,
    })
  })
}

export async function handleInbound(
  pc: PluginContext,
  ctx: Context,
  text: string,
  downloadImage: (() => Promise<string | undefined>) | undefined,
  attachment?: AttachmentMeta,
): Promise<void> {
  const { bot, mcp, access: store, log } = pc
  const result = store.gate(ctx)

  if (result.action === 'drop') return

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    await ctx.reply(
      `${lead} — run in Claude Code:\n\n/telegram:access pair ${result.code}`,
    )
    return
  }

  const access = result.access
  const from = ctx.from!
  const chat_id = String(ctx.chat!.id)
  const msgId = ctx.message?.message_id

  // Permission-reply intercept: if this looks like "yes xxxxx" for a
  // pending permission request, emit the structured event instead of
  // relaying as chat. The sender is already gate()-approved at this point
  // (non-allowlisted senders were dropped above), so we trust the reply.
  const permMatch = PERMISSION_REPLY_RE.exec(text)
  if (permMatch) {
    void mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: {
        request_id: permMatch[2]!.toLowerCase(),
        behavior: permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny',
      },
    })
    if (msgId != null) {
      const emoji = permMatch[1]!.toLowerCase().startsWith('y') ? '✅' : '❌'
      void bot.api.setMessageReaction(chat_id, msgId, [
        { type: 'emoji', emoji: emoji as ReactionTypeEmoji['emoji'] },
      ]).catch(() => {})
    }
    return
  }

  // Typing indicator — signals "processing" until we reply (or ~5s elapses).
  void bot.api.sendChatAction(chat_id, 'typing').catch(() => {})

  // Ack reaction — lets the user know we're processing. Fire-and-forget.
  // Telegram only accepts a fixed emoji whitelist — if the user configures
  // something outside that set the API rejects it and we swallow.
  if (access.ackReaction && msgId != null) {
    void bot.api
      .setMessageReaction(chat_id, msgId, [
        { type: 'emoji', emoji: access.ackReaction as ReactionTypeEmoji['emoji'] },
      ])
      .catch(() => {})
  }

  const imagePath = downloadImage ? await downloadImage() : undefined
  // Sent inside a workspace topic (DEMO-600): tell the assistant which workspace.
  const thread = ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined
  const topic = thread != null ? workspaceForThread(pc, chat_id, thread) : undefined

  // image_path goes in meta only — an in-content "[image attached — read: PATH]"
  // annotation is forgeable by any allowlisted sender typing that string.
  mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: text,
      meta: {
        chat_id,
        ...(msgId != null ? { message_id: String(msgId) } : {}),
        user: from.username ?? String(from.id),
        user_id: String(from.id),
        ts: new Date((ctx.message?.date ?? 0) * 1000).toISOString(),
        ...(imagePath ? { image_path: imagePath } : {}),
        ...(topic ? { topic } : {}),
        ...(attachment ? {
          attachment_kind: attachment.kind,
          attachment_file_id: attachment.file_id,
          ...(attachment.size != null ? { attachment_size: String(attachment.size) } : {}),
          ...(attachment.mime ? { attachment_mime: attachment.mime } : {}),
          ...(attachment.name ? { attachment_name: attachment.name } : {}),
        } : {}),
      },
    },
  }).catch(err => {
    log(`telegram channel: failed to deliver inbound to Claude: ${err}\n`)
  })
}
