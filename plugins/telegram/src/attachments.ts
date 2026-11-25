/**
 * Files in and out of Telegram, shared by the reply tool, download_attachment
 * and the topic ↔ project agent routing.
 */

import { InputFile } from 'grammy'
import type { Message } from 'grammy/types'
import { mkdirSync, statSync, writeFileSync } from 'fs'
import { extname, join } from 'path'
import { MAX_ATTACHMENT_BYTES, PHOTO_EXTS } from './config.ts'
import type { PluginContext } from './context.ts'
import { fileUrl } from './telegram.ts'

/** Throws when `path` is channel state, missing, or over 50MB. */
export function assertAttachment(pc: PluginContext, path: string): void {
  pc.access.assertSendable(path)
  const st = statSync(path)
  if (st.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`file too large: ${path} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 50MB)`)
  }
}

export type FileOptions = {
  message_thread_id?: number
  reply_parameters?: { message_id: number }
  disable_notification?: boolean
}

/** Images go as photos (inline preview), everything else as documents. */
export async function sendFile(pc: PluginContext, chat_id: string, path: string, opts: FileOptions = {}): Promise<Message> {
  const input = new InputFile(path)
  return PHOTO_EXTS.has(extname(path).toLowerCase())
    ? pc.bot.api.sendPhoto(chat_id, input, opts)
    : pc.bot.api.sendDocument(chat_id, input, opts)
}

/**
 * Download a Telegram file into the inbox and return its local path.
 * Telegram caps bot downloads at 20MB.
 */
export async function downloadToInbox(pc: PluginContext, file_id: string): Promise<string> {
  const file = await pc.bot.api.getFile(file_id)
  if (!file.file_path) throw new Error('Telegram returned no file_path — file may have expired')
  const res = await pc.fetch(fileUrl(pc.token, file.file_path))
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  // file_path is from Telegram (trusted), but strip to safe chars anyway
  // so nothing downstream can be tricked by an unexpected extension.
  const rawExt = file.file_path.includes('.') ? file.file_path.split('.').pop()! : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const uniqueId = (file.file_unique_id ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'dl'
  const path = join(pc.paths.INBOX_DIR, `${Date.now()}-${uniqueId}.${ext}`)
  mkdirSync(pc.paths.INBOX_DIR, { recursive: true })
  writeFileSync(path, buf)
  return path
}
