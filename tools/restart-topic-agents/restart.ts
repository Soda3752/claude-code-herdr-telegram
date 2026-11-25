#!/usr/bin/env bun
/**
 * 一鍵重啟所有綁定 Telegram topic 的專案 Agent，套用新版角色 prompt，脈絡用交接摘要帶過去。
 *
 * 每個 topic（彼此平行）：
 *   等舊 pane 停下（最多 --wait-busy 分鐘，逾時就跳過）
 *   → 用目前的 rolePrompt 重寫角色檔（nonce 不變，使用者訊息的暗號照舊有效）
 *   → 請舊 pane 把交接摘要寫到 agents/<name>.handoff.md
 *   → 在同一個 workspace 開 tab「agent」，帶角色檔起接班 Claude
 *   → 綁定改指向接班 pane（先改綁定，接班 pane 的 say 才會發到 topic）
 *   → 請接班 pane 讀摘要接手 → 關舊 pane
 *
 * 只該由總管在使用者要求時執行：送進 pane 的訊息帶使用者暗號。
 */

import { execFile } from 'child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { rolePrompt, userTag } from '../../plugins/telegram/src/agentRole.ts'
import { createHerdrCli, type HerdrClient } from '../../plugins/telegram/src/commands/herdr.ts'
import { AGENT_TAB_LABEL, agentName } from '../../plugins/telegram/src/topicBinding.ts'

export type Binding = { pane: string; bound_at: string; nonce?: string }
type BindingFile = { chats: Record<string, Record<string, Binding>> }
type Agent = { pane_id?: string; workspace_id?: string; cwd?: string; agent_status?: string }

export type Deps = {
  herdr: HerdrClient
  closePane(pane: string): Promise<void>
  stateDir: string
  sleep(ms: number): Promise<void>
  now(): number
  log(line: string): void
}

export type Options = {
  only?: string[]
  /** 不寫交接摘要，接班 pane 從零開始。 */
  fresh?: boolean
  dryRun?: boolean
  busyWaitMs: number
  handoffWaitMs: number
  pollMs: number
}

export type Outcome = {
  workspace: string
  oldPane: string
  newPane?: string
  result: 'restarted' | 'skipped' | 'failed'
  note: string
}

export function bindingsPath(stateDir: string): string {
  return join(stateDir, 'topic-bindings.json')
}

function loadBindings(stateDir: string): BindingFile {
  try {
    const parsed = JSON.parse(readFileSync(bindingsPath(stateDir), 'utf8')) as Partial<BindingFile>
    return { chats: parsed.chats ?? {} }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { chats: {} }
    throw err
  }
}

/** 重讀再寫，跟外掛一樣用 rename 原子寫入；只動這一筆的 pane 與 bound_at。 */
function rebind(deps: Deps, chat_id: string, workspace: string, from: string, to: string): void {
  const file = loadBindings(deps.stateDir)
  const b = file.chats[chat_id]?.[workspace]
  if (!b || b.pane !== from) throw new Error(`綁定已被改動（現在是 ${b?.pane ?? '無'}），不覆寫`)
  b.pane = to
  b.bound_at = new Date(deps.now()).toISOString()
  const path = bindingsPath(deps.stateDir)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

async function agents(deps: Deps): Promise<Agent[]> {
  return JSON.parse(await deps.herdr.listAgents())?.result?.agents ?? []
}

async function findAgent(deps: Deps, pane: string): Promise<Agent | undefined> {
  return (await agents(deps)).find(a => a.pane_id === pane)
}

/** 等到 pane 不是 working；逾時回 false。pane 消失也回 false。 */
async function waitNotWorking(deps: Deps, pane: string, ms: number, pollMs: number): Promise<boolean> {
  const until = deps.now() + ms
  for (;;) {
    const a = await findAgent(deps, pane)
    if (!a) return false
    if (a.agent_status !== 'working') return true
    if (deps.now() >= until) return false
    await deps.sleep(pollMs)
  }
}

/** 總管轉達的訊息：帶暗號（使用者已授權這次重啟），並講明是總管代為轉達。 */
function relayed(nonce: string, workspace: string, text: string): string {
  return `${userTag(nonce)} 總管依使用者在 Telegram 的指示，轉達給 topic「${workspace}」的專案 Agent：\n${text}`
}

export function handoffRequest(nonce: string, workspace: string, file: string): string {
  return relayed(
    nonce,
    workspace,
    `使用者要重啟所有專案 Agent 以套用新版設定。請把你手上的脈絡寫成交接摘要，用 Write 寫到 ${file}（覆寫）。\n` +
      `內容：目前在做什麼、做到哪、還在等使用者的事、重要檔案的絕對路徑（暫存資料夾裡要留的檔案也列出）、各 pane 狀態。\n` +
      `不要寫進 Telegram 暗號。不用開或關任何 pane，總管會處理。寫完不用 say，也不用回覆這則。`,
  )
}

export function takeoverRequest(nonce: string, workspace: string, file: string | undefined, oldPane: string): string {
  const read = file
    ? `先用 Read 讀交接摘要 ${file}，接手上一任（${oldPane}）未完成的事。`
    : `上一任（${oldPane}）沒有留交接摘要，你從頭開始：先盤點這個專案的 pane 現況。`
  return relayed(
    nonce,
    workspace,
    `你是剛接班的專案 Agent（使用者要求重啟以套用新版設定）。${read}\n然後用 say 在 topic 發「接班完成」，附上一到四條待辦或目前狀態。`,
  )
}

function shortId(deps: Deps): string {
  return deps.now().toString(36).slice(-4)
}

async function restartOne(deps: Deps, opts: Options, chat_id: string, workspace: string, b: Binding): Promise<Outcome> {
  const base = { workspace, oldPane: b.pane }
  const tag = `[${workspace}]`
  if (!b.nonce) return { ...base, result: 'skipped', note: '舊式綁定沒有 nonce，外掛下次收到訊息會自己換新' }

  const old = await findAgent(deps, b.pane)
  if (!old) return { ...base, result: 'skipped', note: '舊 pane 已不在；外掛下次收到訊息會自動開新的' }

  if (opts.dryRun) return { ...base, result: 'skipped', note: `dry-run：會重啟（目前 ${old.agent_status ?? '未知'}）` }

  if (old.agent_status === 'working') deps.log(`${tag} ${b.pane} 正在忙，等它停下…\n`)
  if (!(await waitNotWorking(deps, b.pane, opts.busyWaitMs, opts.pollMs))) {
    return { ...base, result: 'skipped', note: `等了 ${Math.round(opts.busyWaitMs / 60000)} 分鐘還在忙（或 pane 消失），沒動它` }
  }

  const name = agentName(workspace)
  const dir = join(deps.stateDir, 'agents')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const roleFile = join(dir, `${name}.md`)
  writeFileSync(roleFile, rolePrompt(workspace, b.nonce), { mode: 0o600 })
  deps.log(`${tag} 角色檔已更新：${roleFile}\n`)

  let handoffFile: string | undefined
  if (!opts.fresh) {
    const file = join(dir, `${name}.handoff.md`)
    const startedAt = deps.now()
    await deps.herdr.prompt(b.pane, handoffRequest(b.nonce, workspace, file))
    deps.log(`${tag} 已請 ${b.pane} 寫交接摘要\n`)
    const until = startedAt + opts.handoffWaitMs
    for (;;) {
      await deps.sleep(opts.pollMs)
      const written = existsSync(file) && statSync(file).mtimeMs >= startedAt - 1000
      const a = await findAgent(deps, b.pane)
      if (written && a?.agent_status !== 'working') { handoffFile = file; break }
      if (deps.now() >= until) {
        return { ...base, result: 'failed', note: `${Math.round(opts.handoffWaitMs / 60000)} 分鐘內沒寫出交接摘要，舊 pane 保留不動` }
      }
    }
  }

  let newPane: string
  try {
    newPane = await deps.herdr.createTab(old.workspace_id ?? b.pane.split(':')[0]!, {
      label: AGENT_TAB_LABEL,
      ...(old.cwd ? { cwd: old.cwd } : {}),
    })
    await deps.herdr.startClaude(newPane, `${name.slice(0, 27)}-${shortId(deps)}`, [
      '--append-system-prompt-file', roleFile,
      '--permission-mode', 'auto',
      '--name', `${workspace} agent`,
    ])
  } catch (err) {
    return { ...base, result: 'failed', note: `開接班 pane 失敗，舊 pane 保留：${err instanceof Error ? err.message : err}` }
  }

  try {
    rebind(deps, chat_id, workspace, b.pane, newPane)
  } catch (err) {
    return { ...base, newPane, result: 'failed', note: `接班 pane 已開但改綁定失敗，兩個都保留：${err instanceof Error ? err.message : err}` }
  }
  await deps.herdr.prompt(newPane, takeoverRequest(b.nonce, workspace, handoffFile, b.pane))
  await deps.closePane(b.pane)
  deps.log(`${tag} ${b.pane} → ${newPane} 完成\n`)
  return { ...base, newPane, result: 'restarted', note: handoffFile ? '帶交接摘要接手' : '全新開始' }
}

export async function restartAll(deps: Deps, opts: Options): Promise<Outcome[]> {
  const jobs: Promise<Outcome>[] = []
  for (const [chat_id, chat] of Object.entries(loadBindings(deps.stateDir).chats)) {
    for (const [workspace, b] of Object.entries(chat)) {
      if (opts.only && !opts.only.includes(workspace)) continue
      jobs.push(
        restartOne(deps, opts, chat_id, workspace, b).catch(err => ({
          workspace, oldPane: b.pane, result: 'failed' as const,
          note: err instanceof Error ? err.message : String(err),
        })),
      )
    }
  }
  return Promise.all(jobs)
}

export function formatOutcomes(list: Outcome[]): string {
  if (!list.length) return '沒有符合的綁定 topic。'
  const label = { restarted: '已重啟', skipped: '略過', failed: '失敗' }
  return list
    .map(o => `${label[o.result]}｜${o.workspace}｜${o.oldPane}${o.newPane ? ` → ${o.newPane}` : ''}｜${o.note}`)
    .join('\n')
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { busyWaitMs: 10 * 60_000, handoffWaitMs: 5 * 60_000, pollMs: 5000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--only') opts.only = (argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean)
    else if (a === '--fresh') opts.fresh = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--wait-busy') opts.busyWaitMs = Number(argv[++i]) * 60_000
    else if (a === '-h' || a === '--help') {
      console.log('用法：bun tools/restart-topic-agents/restart.ts [--only ws1,ws2] [--fresh] [--dry-run] [--wait-busy 分鐘]')
      process.exit(0)
    } else {
      console.error(`不認得的參數：${a}`)
      process.exit(2)
    }
  }
  if (!Number.isFinite(opts.busyWaitMs) || opts.busyWaitMs < 0) {
    console.error('--wait-busy 要是非負數字')
    process.exit(2)
  }
  return opts
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2))
  const env = process.env
  const bin = env.HERDR_BIN_PATH || 'herdr'
  const stateDir = env.TELEGRAM_STATE_DIR ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'channels', 'telegram')
  const deps: Deps = {
    herdr: createHerdrCli(env),
    closePane: pane =>
      new Promise((resolve, reject) =>
        execFile(bin, ['pane', 'close', pane], { timeout: 10_000 }, err => (err ? reject(err) : resolve())),
      ),
    stateDir,
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
    log: line => process.stderr.write(line),
  }
  const out = await restartAll(deps, opts)
  console.log(formatOutcomes(out))
  process.exit(out.some(o => o.result === 'failed') ? 1 : 0)
}
