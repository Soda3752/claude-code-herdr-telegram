/**
 * Telegram slash commands that drive the coordinator's own Herdr pane
 * (/status, /model, /effort, /compact, /stop; /new and /restart in DEMO-603).
 * In a topic bound to a project agent they drive that agent's pane instead,
 * and the coordinator-only ones (/new, /restart) are refused.
 *
 * Gate: only allowlisted senders run them — in a DM, or in a configured group
 * (replies land in the topic the command came from). Anyone else falls through
 * to the next handler, so strangers see exactly the original behavior
 * (pairing replies, or the old /status pairing check). Button presses are
 * re-checked against the allowlist on every press.
 */

import type { Context } from 'grammy'
import type { PluginContext } from '../context.ts'
import { COMMANDS } from './registry.ts'
import { CARD_BUTTONS, COORDINATOR_ONLY, expandedCardKeyboard, FOLD, MENU, statusCardKeyboard, TAP } from './keyboard.ts'
import { getBinding } from '../topicBinding.ts'
import { workspaceForThread } from '../topics.ts'
import { rolePaneForTopic } from '../rolePane.ts'
import { CALLBACK_PREFIX, type CallbackRun, type CommandDef, type CommandRun, type ReplyMarkup } from './types.ts'

export { COMMANDS } from './registry.ts'
export { createHerdrCli, type HerdrClient } from './herdr.ts'
export type { CommandDef } from './types.ts'

const NO_PANE = '不在 Herdr pane 裡，無法執行。'
const agentOnlyRefusal = (name: string) => `專案 topic 不支援 /${name}，請到 Agents topic 使用。`

type Target = { pane: string | undefined; agent: boolean; binding?: { workspace: string; nonce: string }; who?: string }

/**
 * The pane a command acts on: the project agent bound to this topic, else the
 * role pane whose tab shares the topic's name (rolePane.ts), else the coordinator.
 */
async function targetPane(pc: PluginContext, ctx: Context): Promise<Target> {
  const chat = ctx.chat?.id
  const thread = ctx.msg?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id
  if (chat != null && thread != null) {
    const workspace = workspaceForThread(pc, String(chat), thread)
    const b = workspace ? getBinding(pc, String(chat), workspace) : undefined
    if (b?.nonce) return { pane: b.pane, agent: true, binding: { workspace: workspace!, nonce: b.nonce } }
    if (workspace && !b) {
      const role = await rolePaneForTopic(pc, workspace).catch(err => {
        pc.log(`telegram channel: role pane lookup for topic ${workspace} failed: ${errText(err)}\n`)
        return undefined
      })
      if (role) return { pane: role, agent: true, who: workspace }
    }
  }
  return { pane: pc.herdrPaneId, agent: false }
}

function allowlistedSender(pc: PluginContext, ctx: Context): string | null {
  const group = pc.access.groupCommandGate(ctx) // configured groups, allowlisted senders only
  if (group) return group.senderId
  const gated = pc.access.dmCommandGate(ctx) // DM, respects dmPolicy
  if (!gated) return null
  return gated.access.allowFrom.includes(gated.senderId) ? gated.senderId : null
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function baseRun(pc: PluginContext, ctx: Context, pane: string, senderId: string, binding?: Target['binding'], who?: string): CommandRun {
  const herdr = pc.herdr
  return {
    pc,
    herdr,
    pane,
    chatId: String(ctx.chat?.id ?? senderId),
    senderId,
    ...(binding ? { binding } : {}),
    ...(who ? { who } : {}),
    async typeSlash(text) {
      await herdr.sendText(pane, text)
      await herdr.sendKeys(pane, ['enter'])
    },
    // ctx.reply keeps message_thread_id, so a command typed in a topic is answered there.
    async reply(text, markup?: ReplyMarkup) {
      await ctx.reply(text, markup ? { reply_markup: markup } : {})
    },
  }
}

function registerOne(pc: PluginContext, def: CommandDef): void {
  if (def.buttonOnly) return
  pc.bot.command(def.name, async (ctx, next) => {
    const senderId = allowlistedSender(pc, ctx)
    if (!senderId) return next()
    const { pane, agent, binding, who } = await targetPane(pc, ctx)
    if (agent && COORDINATOR_ONLY.has(def.name)) {
      await ctx.reply(agentOnlyRefusal(def.name))
      return
    }
    if (!pane && !def.paneless) {
      await ctx.reply(NO_PANE)
      return
    }
    try {
      await def.run(baseRun(pc, ctx, pane ?? '', senderId, binding, who), String(ctx.match ?? ''))
    } catch (err) {
      pc.log(`telegram channel: /${def.name} failed: ${errText(err)}\n`)
      await ctx.reply(`❌ /${def.name} 執行失敗：${errText(err)}`).catch(() => {})
    }
  })
}

export function registerSlashCommands(pc: PluginContext, commands: CommandDef[] = COMMANDS): void {
  for (const def of commands) registerOne(pc, def)

  const byName = new Map(commands.map(c => [c.name, c]))
  const re = new RegExp(`^${CALLBACK_PREFIX}([a-z_]+):(.*)$`, 's')
  pc.bot.callbackQuery(re, async ctx => {
    const answer = (text?: string) => ctx.answerCallbackQuery(text ? { text } : undefined).then(() => {}, () => {})
    const senderId = allowlistedSender(pc, ctx)
    if (!senderId) {
      await answer('沒有權限。')
      return
    }
    const [, name, payload] = ctx.match as RegExpMatchArray
    const { pane, agent, binding, who } = await targetPane(pc, ctx)
    // Status-card Menu / 收合: swap the card's buttons in place.
    if (name === TAP && (payload === MENU || payload === FOLD)) {
      const kb = payload === MENU ? expandedCardKeyboard(agent) : statusCardKeyboard()
      await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {})
      await answer()
      return
    }
    // Status-card button: run the named command as if it had been typed.
    const tapped = name === TAP && CARD_BUTTONS.includes(payload ?? '') ? byName.get(payload!) : undefined
    const def = tapped ?? byName.get(name!)
    if (!def || (!tapped && !def.onCallback)) {
      await answer('這個按鈕已失效。')
      return
    }
    if (agent && COORDINATOR_ONLY.has(def.name)) {
      await answer(agentOnlyRefusal(def.name))
      return
    }
    if (!pane && !def.paneless) {
      await answer(NO_PANE)
      return
    }
    const run: CallbackRun = {
      ...baseRun(pc, ctx, pane ?? '', senderId, binding, who),
      async editMessage(text) { await ctx.editMessageText(text).catch(() => {}) },
      answer,
    }
    try {
      if (tapped) {
        await answer()
        await ctx.editMessageReplyMarkup({ reply_markup: statusCardKeyboard() }).catch(() => {})
        await tapped.run(run, '')
      } else {
        await def.onCallback!(run, payload ?? '')
      }
    } catch (err) {
      pc.log(`telegram channel: ${CALLBACK_PREFIX}${name} failed: ${errText(err)}\n`)
      if (tapped) await ctx.reply(`❌ /${tapped.name} 執行失敗：${errText(err)}`).catch(() => {})
      else await answer(`執行失敗：${errText(err)}`)
    }
  })
}

/** Extra /help lines for allowlisted users. */
export function commandHelp(commands: CommandDef[] = COMMANDS): string {
  return commands
    .filter(c => !c.buttonOnly)
    .map(c => `/${c.name}${c.argsHint ? ` ${c.argsHint}` : ''} — ${c.description}`)
    .join('\n')
}

export function commandMenu(commands: CommandDef[] = COMMANDS): Array<{ command: string; description: string }> {
  return [
    ...commands.filter(c => !c.buttonOnly).map(c => ({ command: c.name, description: c.description })),
    { command: 'help', description: '指令說明' },
  ]
}

/**
 * Called once from main() at startup. Registers the menu per allowlisted DM
 * and per configured group (scope `chat`): that scope outranks the
 * `all_private_chats` menu runPolling sets, so the order of the two calls
 * doesn't matter, and strangers keep the pairing-only menu. Users paired or
 * groups added later see it after the next restart.
 */
export async function registerCommandMenu(pc: PluginContext, commands: CommandDef[] = COMMANDS): Promise<void> {
  const menu = commandMenu(commands)
  const access = pc.access.loadAccess()
  for (const id of [...access.allowFrom, ...Object.keys(access.groups)]) {
    const chatId = Number(id)
    if (!Number.isSafeInteger(chatId)) continue
    await pc.bot.api
      .setMyCommands(menu, { scope: { type: 'chat', chat_id: chatId } })
      .catch(err => { pc.log(`telegram channel: setMyCommands for ${id} failed: ${errText(err)}\n`) })
  }
}
