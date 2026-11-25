/**
 * Commands that can't be undone (/new, /restart) ask first (DEMO-603).
 *
 * run() only sends "✅ 確定／❌ 取消" buttons plus the current context usage.
 * Each invocation gets a short random token in its callback_data
 * (`cmd:<name>:<token>:ok|no`). Tokens live in memory only, on purpose: after
 * a plugin restart every old button answers "已失效" — pressing a stale
 * /restart confirm after a restart must not restart again. A token is marked
 * used before the first await, so a double press acts once.
 *
 * The presser is re-checked against the allowlist by the framework
 * (commands/index.ts) before onCallback runs.
 */

import { randomBytes } from 'crypto'
import { InlineKeyboard } from 'grammy'
import { mkdirSync, statSync } from 'fs'
import { dirname, join } from 'path'
import type { PluginContext } from '../context.ts'
import {
  createDetachedSpawner,
  recordRestart,
  REPO_DIR,
  RESTART_COOLDOWN_MS,
  RESTART_SCRIPT,
  restartCooldownLeft,
  restartScriptArgs,
  startScriptExists,
  startScriptName,
} from './restart.ts'
import { attachPrompt } from '../agentRole.ts'
import { parseStatus } from './statusline.ts'
import { callbackData, type CallbackRun, type CommandDef, type CommandRun, type ConfirmDeps } from './types.ts'

/** Unanswered confirms expire after this long. */
export const CONFIRM_TTL_MS = 5 * 60_000
const STATUS_READ_LINES = 15
const PAYLOAD_RE = /^([0-9a-f]{8}):(ok|no)$/

type Store = { pending: Map<string, { command: string; createdAt: number }>; used: Set<string> }

const stores = new WeakMap<PluginContext, Store>()
const depsByPlugin = new WeakMap<PluginContext, ConfirmDeps>()

function store(pc: PluginContext): Store {
  let s = stores.get(pc)
  if (!s) stores.set(pc, (s = { pending: new Map(), used: new Set() }))
  return s
}

export function confirmDeps(pc: PluginContext): ConfirmDeps {
  let d = depsByPlugin.get(pc)
  if (!d) {
    d = {
      now: Date.now,
      spawn: createDetachedSpawner(),
      repoDir: REPO_DIR,
      restartScript: RESTART_SCRIPT,
      runtime: process.execPath,
      sleep: ms => new Promise(r => setTimeout(r, ms)),
    }
    depsByPlugin.set(pc, d)
  }
  return d
}

/** Tests: swap the clock, the spawner, the repo dir. */
export function setConfirmDeps(pc: PluginContext, patch: Partial<ConfirmDeps>): ConfirmDeps {
  const d = { ...confirmDeps(pc), ...patch }
  depsByPlugin.set(pc, d)
  return d
}

async function contextUsage(r: CommandRun): Promise<string> {
  try {
    const s = parseStatus(await r.herdr.readPane(r.pane, STATUS_READ_LINES))
    return s.ok && s.context ? s.context : '無法取得'
  } catch {
    return '無法取得'
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type ConfirmSpec = {
  name: string
  description: string
  buttonOnly?: boolean
  /** Question shown above the buttons. */
  question: string
  /** Returns a refusal message, or null to go ahead. Checked on the command and again on ✅. */
  refuse?(r: CommandRun): string | null
  onConfirm(r: CallbackRun): Promise<void>
}

export function confirmCommand(spec: ConfirmSpec): CommandDef {
  const { name } = spec
  return {
    name,
    description: spec.description,
    buttonOnly: spec.buttonOnly,
    async run(r) {
      const refusal = spec.refuse?.(r)
      if (refusal) {
        await r.reply(refusal)
        return
      }
      const usage = await contextUsage(r)
      const token = randomBytes(4).toString('hex')
      store(r.pc).pending.set(token, { command: name, createdAt: confirmDeps(r.pc).now() })
      const kb = new InlineKeyboard()
        .text('✅ 確定', callbackData(name, `${token}:ok`))
        .text('❌ 取消', callbackData(name, `${token}:no`))
      await r.reply(`${spec.question}\n目前上下文用量：${usage}`, kb)
    },
    async onCallback(r, payload) {
      const m = PAYLOAD_RE.exec(payload)
      if (!m) {
        await r.answer('已失效，請重新下指令')
        return
      }
      const [, token, choice] = m as unknown as [string, string, 'ok' | 'no']
      const s = store(r.pc)
      if (s.used.has(token)) {
        await r.answer('已處理')
        return
      }
      const entry = s.pending.get(token)
      if (!entry || entry.command !== name) {
        await r.answer('已失效，請重新下指令')
        return
      }
      // Claim the token before any await: a second press now sees "已處理".
      s.pending.delete(token)
      s.used.add(token)

      if (confirmDeps(r.pc).now() - entry.createdAt > CONFIRM_TTL_MS) {
        await r.answer('已逾時，請重新下指令')
        await r.editMessage(`⌛ /${name} 確認已逾時，沒有執行。`)
        return
      }
      if (choice === 'no') {
        await r.answer('已取消')
        await r.editMessage(`❌ 已取消 /${name}，沒有執行。`)
        return
      }
      const refusal = spec.refuse?.(r)
      if (refusal) {
        await r.answer('沒有執行')
        await r.editMessage(refusal)
        return
      }
      await spec.onConfirm(r)
    },
  }
}

const CLEAR_QUESTION = '確定要清空對話嗎？這會送出 /clear，清掉後無法復原。'

/** Time /clear needs before the pane takes the next prompt. */
const CLEAR_SETTLE_MS = 2_000

async function sendClear(r: CallbackRun): Promise<void> {
  try {
    await r.typeSlash('/clear')
  } catch (err) {
    await r.answer('送出失敗')
    await r.editMessage(`❌ /clear 送出失敗：${errText(err)}`)
    return
  }
  if (!r.binding) {
    await r.answer('已清空')
    await r.editMessage(`✅ 已送出 /clear，${r.who ?? '總管'}的對話已清空。`)
    return
  }
  // A pane bound by hand to a topic knows its nonce and how to answer only
  // from its conversation; /clear wipes that, so tell it again.
  const { workspace, nonce } = r.binding
  try {
    await confirmDeps(r.pc).sleep(CLEAR_SETTLE_MS)
    await r.herdr.prompt(r.pane, attachPrompt(nonce, workspace))
  } catch (err) {
    await r.answer('已清空')
    await r.editMessage(`⚠️ 已清空 pane 的對話，但重送 topic「${workspace}」的綁定說明失敗：${errText(err)}`)
    return
  }
  await r.answer('已清空')
  await r.editMessage(`✅ 已清空 pane 的對話，並重送 topic「${workspace}」的綁定說明，它會在這裡發「已綁定」。`)
}

export const newCommand = confirmCommand({
  name: 'new',
  description: '清空總管的對話（需確認）',
  question: CLEAR_QUESTION,
  onConfirm: sendClear,
})

/** Same as /new, under the name people expect; also a status-card Menu button. */
export const clearCommand = confirmCommand({
  name: 'clear',
  description: '清空總管的對話，等同 /clear（需確認）',
  question: CLEAR_QUESTION,
  onConfirm: sendClear,
})

function cooldownRefusal(pc: PluginContext): string | null {
  const left = restartCooldownLeft(pc.paths.STATE_DIR, confirmDeps(pc).now())
  if (!left) return null
  return `⏳ 總管剛在 ${RESTART_COOLDOWN_MS / 1000} 秒內重啟過，為避免重啟迴圈先不執行。請 ${Math.ceil(left / 1000)} 秒後再下 /restart。`
}

export const restartCommand = confirmCommand({
  name: 'restart',
  description: '重啟總管（需確認）',
  question: `確定要重啟總管嗎？總管會先結束（/exit），再自動執行 ${startScriptName()} 重新上線，期間大約一分鐘收不到訊息。`,
  refuse(r) {
    const d = confirmDeps(r.pc)
    if (!startScriptExists(d.repoDir)) return `❌ 找不到 ${join(d.repoDir, startScriptName())}，無法重啟。`
    return cooldownRefusal(r.pc)
  },
  async onConfirm(r) {
    const d = confirmDeps(r.pc)
    const stateDir = r.pc.paths.STATE_DIR
    // 1. Helper first: once /exit lands, this plugin is gone.
    try {
      d.spawn(d.runtime, restartScriptArgs({ script: d.restartScript, pane: r.pane, repoDir: d.repoDir, stateDir }))
    } catch (err) {
      r.pc.log(`telegram channel: restart helper failed to start: ${errText(err)}\n`)
      await r.answer('重啟失敗')
      await r.editMessage(`❌ 重啟腳本啟動失敗，沒有送出 /exit：${errText(err)}`)
      return
    }
    recordRestart(stateDir, d.now())
    // 2. Tell the user while we still can.
    await r.answer('重啟中')
    await r.editMessage(`♻️ 正在重啟總管：已送出 /exit，總管結束後會自動執行 ${startScriptName()} 重新上線。`)
    // 3. Then exit. If this fails the helper times out without typing anything.
    try {
      await r.typeSlash('/exit')
    } catch (err) {
      await r.editMessage(`❌ /exit 送出失敗，總管沒有重啟：${errText(err)}`)
    }
  },
})

// /handoff: same pane, fresh context. The pane writes a handoff doc, then
// /clear, then it reads the doc back. Runs detached: the bot handles updates
// one at a time, and waiting minutes for the doc here would stall every chat.

/** Handoff doc, relative to the pane's cwd. */
export const HANDOFF_DOC = join('.claude', 'handoff', 'LATEST.md')
/** Give up (and leave the conversation alone) if the doc isn't written by then. */
export const HANDOFF_TIMEOUT_MS = 10 * 60_000
const HANDOFF_POLL_MS = 3_000

export function handoffWritePrompt(path: string): string {
  return `請把目前手上的工作寫成交接文件，存到 ${path}（覆蓋舊檔）。這份文件會在 /clear 之後給你自己重讀接手，要能只靠它繼續工作。

內容包含：目標、已完成（含驗證結果）、還沒做、目前卡在哪、關鍵檔案路徑、使用者偏好、還在等誰回覆。全部繁體中文。

寫完只回一句「交接文件已寫好」，不要做別的事。`
}

export function handoffReadPrompt(path: string): string {
  return `你剛被 /clear。請先讀 ${path}，照裡面的脈絡接手之前的工作。讀完先用三到五行說你接到了什麼、下一步是什麼，然後直接接著做下一步，不要停下來問「要不要開始」。只有文件裡寫明正在等使用者決定的事，才停下來等。`
}

type PaneInfo = { cwd: string; status: string }

async function paneInfo(r: Pick<CommandRun, 'herdr' | 'pane'>): Promise<PaneInfo | null> {
  const agents = JSON.parse(await r.herdr.listAgents())?.result?.agents
  const a = Array.isArray(agents) ? agents.find((x: any) => x?.pane_id === r.pane) : undefined
  return a && typeof a.cwd === 'string' ? { cwd: a.cwd, status: String(a.agent_status ?? '') } : null
}

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

const handoffRuns = new WeakMap<PluginContext, Promise<void>>()

/** Tests: the detached handoff started by the last ✅. */
export function lastHandoff(pc: PluginContext): Promise<void> | undefined {
  return handoffRuns.get(pc)
}

/** What runHandoff needs: a Telegram button press, or a pane's `handoff` event (paneHandoff.ts). */
export type HandoffRun = Pick<CallbackRun, 'pc' | 'herdr' | 'pane' | 'binding' | 'typeSlash' | 'reply' | 'editMessage'> & {
  /** How messages name the pane. Defaults to 'pane' for a topic's bound pane, else '總管'. */
  who?: string
}

export async function runHandoff(r: HandoffRun): Promise<void> {
  const d = confirmDeps(r.pc)
  const who = r.who ?? (r.binding ? 'pane' : '總管')
  const fail = (text: string) => r.reply(`❌ /handoff 沒有完成：${text}\n對話沒有清空。`)

  const info = await paneInfo(r).catch(() => null)
  if (!info) {
    await fail(`在 herdr agent list 找不到 pane ${r.pane} 的工作目錄。`)
    return
  }
  const path = join(info.cwd, HANDOFF_DOC)
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {}
  const before = mtime(path)
  const startedAt = d.now()

  await r.herdr.prompt(r.pane, handoffWritePrompt(path))
  await r.editMessage(`📝 已請${who}寫交接文件：${path}\n寫完會自動 /clear 並重讀。`)

  // Written means the doc's mtime moved; done means the pane is idle again
  // (/clear typed while it is still answering would cut it off).
  for (;;) {
    await d.sleep(HANDOFF_POLL_MS)
    const written = mtime(path) > before
    const now = await paneInfo(r).catch(() => null)
    if (written && now && (now.status === 'idle' || now.status === 'done')) break
    if (d.now() - startedAt > HANDOFF_TIMEOUT_MS) {
      await fail(written
        ? `交接文件已寫好，但${who}在 ${HANDOFF_TIMEOUT_MS / 60_000} 分鐘內沒有停下來（狀態：${now?.status || '不明'}）。`
        : `${HANDOFF_TIMEOUT_MS / 60_000} 分鐘內沒有寫出 ${path}。`)
      return
    }
  }

  await r.typeSlash('/clear')
  await d.sleep(CLEAR_SETTLE_MS)
  const read = handoffReadPrompt(path)
  // A topic's bound pane loses its nonce with /clear: resend the binding too.
  await r.herdr.prompt(r.pane, r.binding ? `${read}\n\n${attachPrompt(r.binding.nonce, r.binding.workspace)}` : read)
  await r.reply(r.binding
    ? `✅ /handoff 完成：已清空對話，pane 正在重讀 ${path}，並重送 topic「${r.binding.workspace}」的綁定說明。`
    : `✅ /handoff 完成：已清空對話，${who}正在重讀 ${path}。`)
}

export const handoffCommand = confirmCommand({
  name: 'handoff',
  description: '寫交接文件後清空對話，再重讀接手（需確認）',
  buttonOnly: true,
  question: '確定要交接嗎？會先請它寫交接文件（.claude/handoff/LATEST.md），寫完自動 /clear，再叫它重讀接手。',
  async onConfirm(r) {
    await r.answer('交接中')
    const run = runHandoff(r).catch(async err => {
      r.pc.log(`telegram channel: /handoff failed: ${errText(err)}\n`)
      await r.reply(`❌ /handoff 執行失敗：${errText(err)}`).catch(() => {})
    })
    handoffRuns.set(r.pc, run)
  },
})
