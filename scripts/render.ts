#!/usr/bin/env bun
/**
 * 把範本裡的佔位符換成這台電腦的值，產出：
 *   <repo>/CLAUDE.md                 ← CLAUDE.template.md
 *   <skills-out>/<skill>/…           ← skills/ 底下每支 skill（預設 ~/.claude/skills）
 *
 * 佔位符：{{AGENTS_DIR}}（repo 絕對路徑，一律用 / 分隔，Windows 也通用）、
 *         {{BOT_USERNAME}}（不含 @）、{{MAIN_CHAT_ID}}（主群組 chat_id）
 *
 * 用法：
 *   bun scripts/render.ts --bot-username <name> --chat-id <-100…>
 *                         [--agents-dir <路徑>] [--claude-md <輸出路徑>] [--skills-out <資料夾>]
 *
 * 目標 skill 資料夾已存在時，先整包移到 <claude 設定目錄>/skills-backup/<名稱>-<時間>/
 * （不放在 skills/ 底下，否則備份會被當成重複的 skill 載入）。
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { join, relative, resolve } from 'path'
import { claudeDir, findRepoRoot, kitPath, one, parseArgs } from './lib.ts'

export type Vars = { AGENTS_DIR: string; BOT_USERNAME: string; MAIN_CHAT_ID: string }

const PLACEHOLDER = /\{\{([A-Z_]+)\}\}/g

export function normalizeDir(p: string): string {
  return resolve(p).replace(/\\/g, '/')
}

export function fill(text: string, vars: Vars): string {
  return text.replace(PLACEHOLDER, (whole, key: string) => (key in vars ? vars[key as keyof Vars] : whole))
}

export function leftovers(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map(m => m[0])
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === '.DS_Store') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

export type RenderResult = { claudeMd: string; skills: string[]; backups: string[]; leftovers: string[] }

export function render(o: {
  root: string
  vars: Vars
  claudeMdOut: string
  skillsOut: string
  backupDir: string
}): RenderResult {
  const problems: string[] = []
  const tpl = readFileSync(kitPath(o.root, 'CLAUDE.template.md'), 'utf8')
  const md = fill(tpl, o.vars)
  problems.push(...leftovers(md).map(l => `${o.claudeMdOut}: ${l}`))
  writeFileSync(o.claudeMdOut, md)

  const srcSkills = kitPath(o.root, 'skills')
  const skills: string[] = []
  const backups: string[] = []
  mkdirSync(o.skillsOut, { recursive: true })
  for (const name of readdirSync(srcSkills)) {
    const src = join(srcSkills, name)
    if (!statSync(src).isDirectory()) continue
    const dest = join(o.skillsOut, name)
    if (existsSync(dest)) {
      mkdirSync(o.backupDir, { recursive: true })
      const bak = join(o.backupDir, `${name}-${stamp()}`)
      renameSync(dest, bak)
      backups.push(bak)
    }
    for (const file of walk(src)) {
      const out = join(dest, relative(src, file))
      mkdirSync(resolve(out, '..'), { recursive: true })
      if (/\.(md|txt|ts|sh|ps1|json|ya?ml)$/i.test(file)) {
        const filled = fill(readFileSync(file, 'utf8'), o.vars)
        problems.push(...leftovers(filled).map(l => `${out}: ${l}`))
        writeFileSync(out, filled)
      } else {
        cpSync(file, out)
      }
    }
    skills.push(dest)
  }
  return { claudeMd: o.claudeMdOut, skills, backups, leftovers: problems }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs(process.argv.slice(2))
    const root = findRepoRoot()
    const bot = (one(values, 'bot-username') ?? '').replace(/^@/, '')
    const chat = one(values, 'chat-id') ?? ''
    if (!/^[A-Za-z0-9_]{5,}$/.test(bot)) throw new Error('--bot-username 必填（不含 @，例如 my_master_bot）')
    if (!/^-\d+$/.test(chat)) throw new Error('--chat-id 必填，群組 chat_id 為負數（通常 -100 開頭）')
    const vars: Vars = { AGENTS_DIR: normalizeDir(one(values, 'agents-dir') ?? root), BOT_USERNAME: bot, MAIN_CHAT_ID: chat }
    const cdir = claudeDir()
    const r = render({
      root,
      vars,
      claudeMdOut: one(values, 'claude-md') ?? join(root, 'CLAUDE.md'),
      skillsOut: one(values, 'skills-out') ?? join(cdir, 'skills'),
      backupDir: join(cdir, 'skills-backup'),
    })
    console.log(`✅ CLAUDE.md：${r.claudeMd}`)
    for (const s of r.skills) console.log(`✅ skill：${s}`)
    for (const b of r.backups) console.log(`📦 原有同名 skill 已備份到 ${b}`)
    if (r.leftovers.length) {
      for (const l of r.leftovers) console.error(`❌ 還有沒替換的佔位符 ${l}`)
      process.exit(1)
    }
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}
