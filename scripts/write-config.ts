#!/usr/bin/env bun
/**
 * 寫 Telegram 外掛的兩個設定檔到 STATE_DIR（預設 ~/.claude/channels/telegram，尊重 TELEGRAM_STATE_DIR）：
 *   .env          TELEGRAM_BOT_TOKEN=…
 *   access.json   私訊允許名單 + 主群組設定
 *
 * 用法：
 *   bun scripts/write-config.ts --token <token> --user-id <id> [--user-id <id>…]
 *                               [--group-id <-100…>] [--open-group] [--force]
 *
 *   --user-id     可私訊 bot、可在群組下指令的人（Telegram user_id，可重複）
 *   --group-id    主群組 chat_id（開了 Topics 的超級群組）
 *   --open-group  群組裡所有成員都能下指令（預設只有 --user-id 列的人）
 *   --force       覆寫既有設定（舊檔會先備份成 .bak-<時間>）
 *
 * 已存在的 .env／access.json 預設不覆寫，避免蓋掉使用者手改過的設定。
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { looksLikeToken, one, parseArgs, stateDir } from './lib.ts'

export type ConfigInput = {
  token: string
  userIds: string[]
  groupId?: string
  openGroup?: boolean
}

export function buildAccess(c: ConfigInput) {
  const groups: Record<string, unknown> = {}
  if (c.groupId) {
    groups[c.groupId] = {
      // 群組主頻道要 @bot 才會讀；bot 自己建的 topic 裡的訊息算回覆 bot，不必 @
      requireMention: true,
      allowFrom: c.openGroup ? [] : c.userIds,
      membersCanUseCommands: true,
    }
  }
  return { dmPolicy: 'allowlist', allowFrom: c.userIds, groups, pending: {} }
}

export function validate(c: ConfigInput): string[] {
  const errs: string[] = []
  if (!looksLikeToken(c.token)) errs.push('token 格式不對（應像 123456789:AAH…，從 BotFather 複製）')
  if (c.userIds.length === 0) errs.push('至少要一個 --user-id')
  for (const id of c.userIds) if (!/^\d+$/.test(id)) errs.push(`user_id 應為正整數：${id}`)
  if (c.groupId !== undefined && !/^-\d+$/.test(c.groupId)) errs.push(`群組 chat_id 應為負數（通常 -100 開頭）：${c.groupId}`)
  return errs
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** 寫入並回傳實際寫了哪些檔。force=false 時已存在的檔會略過。 */
export function writeConfig(dir: string, c: ConfigInput, force = false): { written: string[]; skipped: string[] } {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const written: string[] = []
  const skipped: string[] = []
  const files: Array<[string, string]> = [
    [join(dir, '.env'), `TELEGRAM_BOT_TOKEN=${c.token.trim()}\n`],
    [join(dir, 'access.json'), JSON.stringify(buildAccess(c), null, 2) + '\n'],
  ]
  for (const [file, body] of files) {
    if (existsSync(file)) {
      if (!force) { skipped.push(file); continue }
      copyFileSync(file, `${file}.bak-${stamp()}`)
    }
    writeFileSync(file, body, { mode: 0o600 })
    // Windows 上 chmod 沒有作用（要靠 NTFS ACL），檔案在使用者目錄下，預設只有本人可讀
    try { chmodSync(file, 0o600) } catch {}
    written.push(file)
  }
  return { written, skipped }
}

if (import.meta.main) {
  try {
    const { flags, values } = parseArgs(process.argv.slice(2))
    const input: ConfigInput = {
      token: one(values, 'token') ?? '',
      userIds: values.get('user-id') ?? [],
      groupId: one(values, 'group-id'),
      openGroup: flags.has('open-group'),
    }
    const errs = validate(input)
    if (errs.length) {
      for (const e of errs) console.error(`❌ ${e}`)
      process.exit(2)
    }
    const dir = stateDir()
    const { written, skipped } = writeConfig(dir, input, flags.has('force'))
    for (const f of written) console.log(`✅ 已寫入 ${f}`)
    for (const f of skipped) console.log(`⏭️  已存在，沒有覆寫：${f}（要覆寫請加 --force）`)
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}
