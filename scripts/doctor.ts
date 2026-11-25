#!/usr/bin/env bun
/**
 * 檢查這台電腦是否已具備跑 Herdr 總管的所有條件，逐項列出 ✅／❌ 與修法。
 * 唯讀：不改任何檔案、不打 Telegram API。
 *
 * 用法：bun scripts/doctor.ts [--json]
 * 結束碼：必要項目全過 0，否則 1。
 */

import { execFileSync } from 'child_process'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { claudeDir, type Env, findRepoRoot, kitPath, looksLikeToken, parseArgs, readEnvFile, stateDir } from './lib.ts'

export type Check = { id: string; ok: boolean; required: boolean; detail: string; fix?: string }

type Deps = {
  env: Env
  platform: NodeJS.Platform
  which(cmd: string): string | null
  version(cmd: string): string | undefined
  root: string
}

function readJson(file: string): any {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

const HERDR_INSTALL: Record<string, string> = {
  win32: 'powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"',
  default: 'curl -fsSL https://herdr.dev/install.sh | sh   （或 brew install herdr）',
}
const BUN_INSTALL: Record<string, string> = {
  win32: 'powershell -c "irm bun.sh/install.ps1 | iex"',
  default: 'curl -fsSL https://bun.sh/install | bash',
}

function pick(m: Record<string, string>, p: NodeJS.Platform): string {
  return m[p] ?? m.default!
}

export function runChecks(d: Deps): Check[] {
  const checks: Check[] = []
  const add = (c: Check) => checks.push(c)
  const cdir = claudeDir(d.env)
  const sdir = stateDir(d.env)

  // 1. 外部 CLI
  for (const [cmd, required, fix] of [
    ['herdr', true, pick(HERDR_INSTALL, d.platform)],
    ['bun', true, pick(BUN_INSTALL, d.platform)],
    ['claude', true, d.platform === 'win32' ? 'powershell -c "irm https://claude.ai/install.ps1 | iex"' : 'curl -fsSL https://claude.ai/install.sh | bash'],
    ['git', true, d.platform === 'win32' ? 'winget install Git.Git' : 'xcode-select --install'],
  ] as const) {
    const path = d.which(cmd)
    add({ id: `cli:${cmd}`, ok: !!path, required, detail: path ? `${path}${d.version(cmd) ? `（${d.version(cmd)}）` : ''}` : '找不到', ...(path ? {} : { fix }) })
  }

  // 2. herdr 的 Claude hook（agent 狀態判斷靠它）
  const settings = readJson(join(cdir, 'settings.json')) ?? {}
  const hookOk = JSON.stringify(settings.hooks ?? {}).includes('herdr')
  add({ id: 'herdr:hook', ok: hookOk, required: true, detail: hookOk ? 'settings.json 有 herdr hook' : 'settings.json 沒有 herdr hook', ...(hookOk ? {} : { fix: 'herdr integration install claude' }) })

  // 3. 官方 telegram 外掛不能是啟用狀態（會跟總管搶 bot）
  const official = settings.enabledPlugins?.['telegram@claude-plugins-official'] === true
  add({ id: 'telegram:official-disabled', ok: !official, required: true, detail: official ? '官方 telegram 外掛在全域啟用中' : '官方 telegram 外掛未全域啟用', ...(official ? { fix: `把 ${join(cdir, 'settings.json')} 的 enabledPlugins["telegram@claude-plugins-official"] 改成 false` } : {}) })

  // 4. skills
  const skillsDir = join(cdir, 'skills')
  const herdrSkill = existsSync(join(skillsDir, 'herdr', 'SKILL.md'))
  add({ id: 'skill:herdr', ok: herdrSkill, required: true, detail: herdrSkill ? '已安裝' : '沒有 ~/.claude/skills/herdr', ...(herdrSkill ? {} : { fix: 'npx skills add herdrdev/herdr -g（或見 install skill 的手動做法）' }) })
  const installed = readJson(join(cdir, 'plugins', 'installed_plugins.json'))
  const sodaHerdr = !!(installed?.plugins ?? installed ?? {})['herdr@soda-skills']
  add({ id: 'plugin:herdr@soda-skills', ok: sodaHerdr, required: false, detail: sodaHerdr ? '已安裝' : '未安裝（handoff-to-new-pane、create-herdr-wave-agent 會不能用）', ...(sodaHerdr ? {} : { fix: 'claude plugin marketplace add Soda3752/skills && claude plugin install herdr@soda-skills' }) })

  let kitSkills: string[] = []
  try { kitSkills = readdirSync(kitPath(d.root, 'skills')).filter(n => existsSync(join(kitPath(d.root, 'skills'), n, 'SKILL.md'))) } catch {}
  for (const name of kitSkills) {
    const file = join(skillsDir, name, 'SKILL.md')
    const body = existsSync(file) ? readFileSync(file, 'utf8') : undefined
    const ok = !!body && !/\{\{[A-Z_]+\}\}/.test(body)
    add({ id: `skill:${name}`, ok, required: true, detail: !body ? '未安裝' : ok ? '已安裝' : '已安裝但還有佔位符', ...(ok ? {} : { fix: 'bun scripts/render.ts --bot-username <bot> --chat-id <群組 id>' }) })
  }

  // 5. Telegram 設定
  const token = d.env.TELEGRAM_BOT_TOKEN ?? readEnvFile(join(sdir, '.env')).TELEGRAM_BOT_TOKEN
  add({ id: 'telegram:token', ok: looksLikeToken(token), required: true, detail: looksLikeToken(token) ? `${join(sdir, '.env')} 有 token` : `${join(sdir, '.env')} 沒有有效 token`, ...(looksLikeToken(token) ? {} : { fix: 'bun scripts/write-config.ts --token <token> --user-id <id> --group-id <群組 id>' }) })
  const access = readJson(join(sdir, 'access.json'))
  const accessOk = !!access && Array.isArray(access.allowFrom) && access.allowFrom.length > 0
  add({ id: 'telegram:access', ok: accessOk, required: true, detail: accessOk ? `允許名單 ${access.allowFrom.length} 人` : 'access.json 不存在或允許名單是空的', ...(accessOk ? {} : { fix: 'bun scripts/write-config.ts …' }) })
  const groups = Object.keys(access?.groups ?? {})
  add({ id: 'telegram:group', ok: groups.length > 0, required: false, detail: groups.length ? `群組 ${groups.join(', ')}` : '沒有設定群組（只能私訊，不能用 topic）', ...(groups.length ? {} : { fix: 'write-config.ts 加 --group-id' }) })

  // 6. CLAUDE.md 已渲染
  const md = join(d.root, 'CLAUDE.md')
  const mdBody = existsSync(md) ? readFileSync(md, 'utf8') : undefined
  const mdOk = !!mdBody && !/\{\{[A-Z_]+\}\}/.test(mdBody)
  add({ id: 'claude-md', ok: mdOk, required: true, detail: !mdBody ? '沒有 CLAUDE.md' : mdOk ? '已產生' : '還有佔位符', ...(mdOk ? {} : { fix: 'bun scripts/render.ts …' }) })

  // 7. 啟動腳本
  const start = d.platform === 'win32' ? 'start.ps1' : 'start.sh'
  const startOk = existsSync(join(d.root, start))
  add({ id: 'start-script', ok: startOk, required: true, detail: startOk ? start : `沒有 ${start}` })

  return checks
}

export function format(checks: Check[]): string {
  return checks.map(c => {
    const mark = c.ok ? '✅' : c.required ? '❌' : '⚠️ '
    return `${mark} ${c.id}：${c.detail}${!c.ok && c.fix ? `\n     修法：${c.fix}` : ''}`
  }).join('\n')
}

function version(cmd: string): string | undefined {
  try {
    return execFileSync(cmd, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true }).trim().split(/\r?\n/)[0]
  } catch { return undefined }
}

if (import.meta.main) {
  const { flags } = parseArgs(process.argv.slice(2))
  const checks = runChecks({ env: process.env, platform: process.platform, which: c => Bun.which(c), version, root: findRepoRoot() })
  console.log(flags.has('json') ? JSON.stringify(checks, null, 2) : format(checks))
  const failed = checks.filter(c => c.required && !c.ok)
  if (!flags.has('json')) console.log(failed.length ? `\n${failed.length} 個必要項目未通過` : '\n全部必要項目通過')
  process.exit(failed.length ? 1 : 0)
}
