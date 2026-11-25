/**
 * Quick-command buttons attached under every status card (the per-turn card
 * and /status). The card starts folded to a single "☰ Menu" button; pressing
 * it unfolds the command buttons in place, "▲ 收合" folds them back, and
 * pressing a command folds the card before running it. A press runs the
 * command exactly as if it had been typed, after the same allowlist re-check
 * every button press gets. /new and /restart are left out on purpose — too
 * easy to hit by accident; /handoff and /clear ask ✅/❌ first.
 */

import { InlineKeyboard } from 'grammy'
import { callbackData } from './types.ts'

/** Pseudo-command name in callback_data: `cmd:tap:<command>`. */
export const TAP = 'tap'
/** Tap payloads that only fold/unfold the card. */
export const MENU = 'menu'
export const FOLD = 'fold'

export const CARD_BUTTON_ROWS = [
  ['status', 'panes'],
  ['stop', 'compact'],
  ['handoff', 'clear'],
]

export const CARD_BUTTONS = CARD_BUTTON_ROWS.flat()

/** Button text per command; the press still runs `/<name>`. */
const BUTTON_LABEL: Record<string, string> = {
  status: '📊 狀態',
  panes: '🗂 pane 清單',
  stop: '⏹ 中斷',
  compact: '🗜 壓縮',
  handoff: '🔁 交接',
  clear: '🧹 清空',
}

/** Folded card: one Menu button. */
export function statusCardKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('☰ Menu', callbackData(TAP, MENU))
}

/** Card buttons that only make sense for the coordinator (hidden in a project topic). */
export const COORDINATOR_ONLY = new Set(['new', 'restart'])

/** Unfolded card: every command button, plus 收合 on its own last row. `agent`: drop coordinator-only buttons. */
export function expandedCardKeyboard(agent = false): InlineKeyboard {
  const kb = new InlineKeyboard()
  const rows = CARD_BUTTON_ROWS
    .map(row => row.filter(name => !(agent && COORDINATOR_ONLY.has(name))))
    .filter(row => row.length > 0)
  rows.forEach((row, i) => {
    if (i > 0) kb.row()
    for (const name of row) kb.text(BUTTON_LABEL[name] ?? `/${name}`, callbackData(TAP, name))
  })
  return kb.row().text('▲ 收合', callbackData(TAP, FOLD))
}
