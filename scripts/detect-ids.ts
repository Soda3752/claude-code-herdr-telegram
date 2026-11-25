#!/usr/bin/env bun
/**
 * 用 bot token 查出設定 access.json 需要的 id：
 *   - bot 自己的 username（getMe）
 *   - 最近傳訊息給 bot 的人的 user_id，以及訊息所在的群組 chat_id（getUpdates）
 *
 * ⚠️ 必須在總管（start.sh／start.ps1）還沒啟動時執行：Telegram 一個 token 只允許一個 getUpdates，
 * 總管在跑時這裡會拿到 409 Conflict，也可能把總管該收的訊息讀走。
 * 這支腳本不帶 offset，不會確認（消耗）任何訊息。
 *
 * 用法：
 *   bun scripts/detect-ids.ts [--token <token>] [--json]
 * token 沒給就讀 TELEGRAM_BOT_TOKEN 環境變數，再讀 STATE_DIR/.env。
 */

import { join } from 'path'
import { looksLikeToken, one, parseArgs, readEnvFile, stateDir } from './lib.ts'

type TgUser = { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string }
type TgChat = { id: number; type: string; title?: string; username?: string; is_forum?: boolean }
type TgMessage = { from?: TgUser; chat: TgChat; text?: string; date: number }
type TgUpdate = { update_id: number; message?: TgMessage; edited_message?: TgMessage; my_chat_member?: { chat: TgChat; from: TgUser } }

export type Detected = {
  bot: { id: number; username: string }
  users: Array<{ id: number; name: string; username?: string }>
  groups: Array<{ id: number; title: string; type: string; is_forum: boolean }>
}

async function call<T>(token: string, method: string, fetchImpl: typeof fetch): Promise<T> {
  let res: Response
  try {
    res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`)
  } catch (err) {
    throw new Error(`連不上 Telegram（${method}）：${err instanceof Error ? err.message : err}`)
  }
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number }
  if (!body.ok) {
    const code = body.error_code ?? res.status
    if (code === 401) throw new Error('token 無效（401 Unauthorized）：請回 BotFather 重新複製 token')
    if (code === 409) throw new Error('409 Conflict：總管或其他程式正在用這個 bot 收訊息。請先關掉總管再跑這支腳本')
    throw new Error(`Telegram ${method} 失敗（${code}）：${body.description ?? '沒有說明'}`)
  }
  return body.result as T
}

export async function detect(token: string, fetchImpl: typeof fetch = fetch): Promise<Detected> {
  const me = await call<TgUser>(token, 'getMe', fetchImpl)
  const updates = await call<TgUpdate[]>(token, 'getUpdates', fetchImpl)
  const users = new Map<number, Detected['users'][number]>()
  const groups = new Map<number, Detected['groups'][number]>()
  for (const u of updates) {
    const m = u.message ?? u.edited_message
    const chat = m?.chat ?? u.my_chat_member?.chat
    const from = m?.from ?? u.my_chat_member?.from
    if (from && !from.is_bot) {
      users.set(from.id, {
        id: from.id,
        name: [from.first_name, from.last_name].filter(Boolean).join(' ') || '(無名稱)',
        ...(from.username ? { username: from.username } : {}),
      })
    }
    if (chat && (chat.type === 'group' || chat.type === 'supergroup')) {
      groups.set(chat.id, { id: chat.id, title: chat.title ?? '(無標題)', type: chat.type, is_forum: !!chat.is_forum })
    }
  }
  return { bot: { id: me.id, username: me.username ?? '' }, users: [...users.values()], groups: [...groups.values()] }
}

export function format(d: Detected): string {
  const lines = [`bot：@${d.bot.username}（id ${d.bot.id}）`, '', '最近傳訊息的人（user_id）：']
  if (d.users.length === 0) lines.push('  （沒有。請用自己的帳號私訊 bot 一句話，再跑一次）')
  for (const u of d.users) lines.push(`  ${u.id}  ${u.name}${u.username ? ` @${u.username}` : ''}`)
  lines.push('', '群組（chat_id）：')
  if (d.groups.length === 0) lines.push('  （沒有。請把 bot 加進群組、設為管理員，在群組裡 @bot 說一句話，再跑一次）')
  for (const g of d.groups) {
    const warn = g.is_forum ? '' : '  ⚠️ 沒開 Topics：群組設定 → 開啟「主題（Topics）」後再跑一次'
    lines.push(`  ${g.id}  ${g.title}（${g.type}）${warn}`)
  }
  return lines.join('\n')
}

if (import.meta.main) {
  try {
    const { flags, values } = parseArgs(process.argv.slice(2))
    const token = one(values, 'token') ?? process.env.TELEGRAM_BOT_TOKEN ?? readEnvFile(join(stateDir(), '.env')).TELEGRAM_BOT_TOKEN
    if (!looksLikeToken(token)) {
      console.error('沒有可用的 token：用 --token 帶入，或先跑 write-config.ts 寫進 .env。格式像 123456789:AAH...')
      process.exit(2)
    }
    const d = await detect(token.trim())
    console.log(flags.has('json') ? JSON.stringify(d, null, 2) : format(d))
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}
