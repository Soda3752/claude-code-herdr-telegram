/**
 * Turns the bottom of a Claude Code pane into a short status summary.
 *
 * The status line is user-configurable, so parsing is best-effort: labels in
 * Chinese or English, separators that are powerline glyphs (private-use
 * codepoints) and NBSPs. When nothing recognizable is found the caller gets
 * the raw bottom lines instead of an error.
 */

export type PaneStatus =
  | {
      ok: true
      model?: string
      /** "120k/1.0M（12%）" — kept for /new and /restart confirm text. */
      context?: string
      contextUsed?: string
      contextTotal?: string
      contextPct?: number
      effort?: string
      /** Session (5-hour) usage percent and the time until it resets, e.g. "3 小時 10 分". */
      sessionPct?: number
      sessionReset?: string
      weeklyPct?: number
      working: boolean
      activity?: string
    }
  | { ok: false; raw: string }

const RAW_TAIL_LINES = 8

function normalize(line: string): string {
  return line
    .replace(/ /g, ' ')
    // Powerline / Nerd Font separators live in the private-use area.
    .replace(/[-│|]/g, ' │ ')
}

function field(lines: string[], labels: string[]): string | undefined {
  const re = new RegExp(`(?:${labels.join('|')})\\s*[:：]\\s*([^│]+)`, 'i')
  for (const l of lines) {
    const m = re.exec(l)
    if (m) return m[1]!.trim().replace(/\s{2,}/g, ' ')
  }
  return undefined
}

// "120k/1.0M (12%)" anywhere on a line.
const USAGE_RE = /(\d+(?:\.\d+)?[kKmM]?)\s*\/\s*(\d+(?:\.\d+)?[kKmM]?)\s*\(\s*(\d+(?:\.\d+)?)%\s*\)/
// Claude Code's working indicator: spinner glyph + verb + ellipsis, e.g. "✻ Doodling… (45s · ↓ 3.6k tokens)".
const WORKING_RE = /^\s*[✻✽✶✳✢✺·*]\s+(\S.*?….*)$/

export function parseStatus(screen: string): PaneStatus {
  const rawLines = screen.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.trim() !== '')
  const lines = rawLines.map(normalize)

  const model = field(lines, ['模型', 'model'])
  const effort = field(lines, ['思考', 'effort'])
  let context: string | undefined
  let contextUsed: string | undefined
  let contextTotal: string | undefined
  let contextPct: number | undefined
  for (const l of lines) {
    const m = USAGE_RE.exec(l)
    if (m) {
      context = `${m[1]}/${m[2]}（${m[3]}%）`
      contextUsed = m[1]; contextTotal = m[2]; contextPct = Number(m[3])
      break
    }
  }
  // ccstatusline-zh 新版把「会话」改名「时段」，兩種都認
  const sessionPct = percent(field(lines, ['会话', '會話', '时段', '時段', 'session']))
  const sessionReset = resetText(field(lines, ['重置', 'reset']))
  const weeklyPct = percent(field(lines, ['周用量', '週用量', 'weekly']))

  if (!model && !context) {
    return { ok: false, raw: rawLines.slice(-RAW_TAIL_LINES).join('\n') }
  }

  let activity: string | undefined
  for (const l of lines) {
    const m = WORKING_RE.exec(l)
    if (m) { activity = m[1]!.trim(); break }
  }
  return {
    ok: true, model, context, contextUsed, contextTotal, contextPct, effort,
    sessionPct, sessionReset, weeklyPct, working: activity !== undefined || /esc to interrupt/i.test(screen), activity }
}

function percent(v: string | undefined): number | undefined {
  const m = v && /(\d+(?:\.\d+)?)\s*%/.exec(v)
  return m ? Number(m[1]) : undefined
}

// "3时 10分" / "2天 4时" → "3 小時 10 分" / "2 天 4 小時".
function resetText(v: string | undefined): string | undefined {
  if (!v) return undefined
  return v
    .replace(/(\d+)\s*[天d]/g, '$1 天 ')
    .replace(/(\d+)\s*(?:时|時|h)/g, '$1 小時 ')
    .replace(/(\d+)\s*(?:分|m)(?!s)/g, '$1 分 ')
    .replace(/\s+/g, ' ')
    .trim()
}

const BAR_CELLS = 10

/** "🟩🟩⬜⬜⬜⬜⬜⬜⬜⬜" for 20%; filled cells turn 🟨 from 50% and 🟥 from 80%. */
export function usageBar(pct: number): string {
  const filled = Math.max(0, Math.min(BAR_CELLS, Math.round(pct / (100 / BAR_CELLS))))
  const cell = pct >= 80 ? '🟥' : pct >= 50 ? '🟨' : '🟩'
  return cell.repeat(filled) + '⬜'.repeat(BAR_CELLS - filled)
}

const pctText = (n: number) => `${Math.round(n)}%`

/**
 * The status card: /status, and the silent card sent after each turn that
 * answered on Telegram (turnStatus.ts). Rows the status line doesn't show are left out.
 */
export function formatStatusCard(pane: string, s: PaneStatus): string {
  if (!s.ok) return formatStatus(pane, s)
  const model = [s.model ?? '讀不到', ...(s.effort ? [`思考 ${s.effort}`] : [])].join(' · ')
  // One block per metric — "label　pct　· detail" over its bar — separated by a blank line.
  const blocks = [`🤖 ${model}`]
  const metric = (label: string, pct: number, detail?: string) =>
    `${label}　${pctText(pct)}${detail ? `　· ${detail}` : ''}\n${usageBar(pct)}`
  blocks.push(s.contextPct !== undefined
    ? metric('🧠 上下文', s.contextPct, `${s.contextUsed} / ${s.contextTotal}`)
    : '🧠 上下文　讀不到')
  if (s.sessionPct !== undefined) {
    blocks.push(metric('🔋 會話用量', s.sessionPct, s.sessionReset && `${s.sessionReset}後重置`))
  }
  if (s.weeklyPct !== undefined) blocks.push(metric('📅 週用量', s.weeklyPct))
  if (s.working) blocks.push(`⏳ 工作中${s.activity ? `（${s.activity}）` : ''}`)
  return blocks.join('\n\n')
}

export function formatStatus(pane: string, s: PaneStatus): string {
  if (!s.ok) {
    return `總管（${pane}）的狀態列讀不懂，以下是畫面底部：\n\n${s.raw || '（畫面是空的）'}`
  }
  const rows = [`總管狀態（${pane}）`]
  rows.push(`模型：${s.model ?? '讀不到'}`)
  rows.push(`上下文：${s.context ?? '讀不到'}`)
  if (s.effort) rows.push(`思考：${s.effort}`)
  rows.push(`狀態：${s.working ? `工作中${s.activity ? `（${s.activity}）` : ''}` : '閒置'}`)
  return rows.join('\n')
}
