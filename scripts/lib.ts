/**
 * 安裝輔助腳本共用的小工具：找 repo 根目錄、解析路徑、讀參數、讀 .env。
 * 只用 Node／Bun 內建模組，macOS 與 Windows 都能跑。
 */

import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'

export type Env = Record<string, string | undefined>

/** 往上找含 plugins/telegram 與 start.sh 的資料夾（匯出後的 repo 或 Agents 正本都適用）。 */
export function findRepoRoot(from: string = import.meta.dir): string {
  let dir = resolve(from)
  for (;;) {
    if (existsSync(join(dir, 'plugins', 'telegram')) && existsSync(join(dir, 'start.sh'))) return dir
    const up = dirname(dir)
    if (up === dir) throw new Error(`找不到 repo 根目錄（從 ${from} 往上找不到 plugins/telegram 與 start.sh）`)
    dir = up
  }
}

/** 匯出後模板在根目錄；在 Agents 正本裡則在 kit/ 底下。 */
export function kitPath(root: string, rel: string): string {
  const direct = join(root, rel)
  return existsSync(direct) ? direct : join(root, 'kit', rel)
}

/** Claude 設定目錄：尊重 CLAUDE_CONFIG_DIR，預設 ~/.claude。 */
export function claudeDir(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
}

/** 跟外掛 src/config.ts 同一套規則：TELEGRAM_STATE_DIR 優先。 */
export function stateDir(env: Env = process.env): string {
  return env.TELEGRAM_STATE_DIR ?? join(claudeDir(env), 'channels', 'telegram')
}

/** 讀 KEY=VALUE 格式（容許 CRLF）。檔案不存在回空物件。 */
export function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m) out[m[1]!] = m[2]!
    }
  } catch {}
  return out
}

/** 簡單的參數解析：--key value、--flag、可重複的 key 收成陣列。 */
export function parseArgs(argv: string[]): { flags: Set<string>; values: Map<string, string[]> } {
  const flags = new Set<string>()
  const values = new Map<string, string[]>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) throw new Error(`看不懂的參數：${a}`)
    const eq = a.indexOf('=')
    if (eq > 0) {
      const k = a.slice(2, eq)
      values.set(k, [...(values.get(k) ?? []), a.slice(eq + 1)])
      continue
    }
    const k = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) flags.add(k)
    else {
      values.set(k, [...(values.get(k) ?? []), next])
      i++
    }
  }
  return { flags, values }
}

export function one(values: Map<string, string[]>, key: string): string | undefined {
  return values.get(key)?.at(-1)
}

/** token 格式：數字:35 字左右的英數。只檢查形狀，不打 API。 */
export function looksLikeToken(t: string | undefined): t is string {
  return !!t && /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(t.trim())
}
