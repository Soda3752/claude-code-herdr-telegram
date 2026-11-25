/**
 * Shape of one Telegram slash command that acts on the coordinator's own pane.
 * To add a command: write a CommandDef and append it to COMMANDS in
 * registry.ts. The framework handles gating, the pane lookup, button routing
 * and the setMyCommands menu.
 */

import type { InlineKeyboard, Keyboard } from 'grammy'
import type { ReplyKeyboardRemove } from 'grammy/types'

/** Inline buttons, a reply keyboard under the input box, or removing that keyboard. */
export type ReplyMarkup = InlineKeyboard | Keyboard | ReplyKeyboardRemove
import type { PluginContext } from '../context.ts'
import type { HerdrClient } from './herdr.ts'

export type CommandRun = {
  pc: PluginContext
  herdr: HerdrClient
  /** The coordinator's own pane (HERDR_PANE_ID). Always set — the framework refuses to run without it. */
  pane: string
  chatId: string
  senderId: string
  /** Set when the pane is a topic's bound pane (the command came from that topic), not the coordinator. */
  binding?: { workspace: string; nonce: string }
  /** How replies name the pane when it is not the coordinator, e.g. a role topic's tab label. */
  who?: string
  /** Type `/slash args` into the pane and press Enter. */
  typeSlash(text: string): Promise<void>
  /** Send a message to the chat this command came from. */
  reply(text: string, markup?: ReplyMarkup): Promise<void>
}

export type CallbackRun = CommandRun & {
  /** Replace the text of the message holding the pressed button (and drop its keyboard). */
  editMessage(text: string): Promise<void>
  /** Toast shown on the pressing client. */
  answer(text?: string): Promise<void>
}

export type CommandDef = {
  name: string
  /** 繁中, shown in the Telegram command menu and /help. */
  description: string
  /** Shown after the name in /help, e.g. "[名稱]". */
  argsHint?: string
  /** Set when the command needs no pane (e.g. a placeholder reply). */
  paneless?: boolean
  /** Reachable only from a status-card button: no typed /name, not in the menu or /help. */
  buttonOnly?: boolean
  run(r: CommandRun, args: string): Promise<void>
  /**
   * Button presses with callback_data `cmd:<name>:<payload>` land here, after
   * the presser has been re-checked against the allowlist. Commands that need
   * a confirm step (DEMO-603 /new, /restart) send ✅/❌ buttons from run() and
   * act here.
   */
  onCallback?(r: CallbackRun, payload: string): Promise<void>
}

/** callback_data prefix for every command button. Distinct from `perm:` and `ask:`. */
export const CALLBACK_PREFIX = 'cmd:'

export function callbackData(command: string, payload: string): string {
  return `${CALLBACK_PREFIX}${command}:${payload}`
}

// --- DEMO-603 ---
/** Swappable dependencies of the /new and /restart confirm flow. Tests replace them per plugin. */
export type ConfirmDeps = {
  now(): number
  /** Starts the detached restart helper. Must never really run under test. */
  spawn(cmd: string, args: string[]): void
  /** Repo root holding start.sh. */
  repoDir: string
  /** Path of scripts/restart-coordinator.ts. */
  restartScript: string
  /** Runtime that executes the helper (bun). */
  runtime: string
  /** Pause between steps (e.g. letting /clear finish). Tests make it instant. */
  sleep(ms: number): Promise<void>
}
