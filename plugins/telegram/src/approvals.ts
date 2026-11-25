/**
 * The /telegram:access skill drops a file at approved/<senderId> when it pairs
 * someone. Poll for it, send confirmation, clean up. For Telegram DMs,
 * chatId == senderId, so we can send directly without stashing chatId.
 *
 * main() schedules checkApprovals every 5s (non-static mode only); tests call
 * it directly.
 */

import { readdirSync, rmSync } from 'fs'
import { join } from 'path'
import type { PluginContext } from './context.ts'

export function checkApprovals(pc: PluginContext): void {
  const { paths, bot, log } = pc
  let files: string[]
  try {
    files = readdirSync(paths.APPROVED_DIR)
  } catch {
    return
  }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(paths.APPROVED_DIR, senderId)
    void bot.api.sendMessage(senderId, "Paired! Say hi to Claude.").then(
      () => rmSync(file, { force: true }),
      err => {
        log(`telegram channel: failed to send approval confirm: ${err}\n`)
        // Remove anyway — don't loop on a broken send.
        rmSync(file, { force: true })
      },
    )
  }
}
