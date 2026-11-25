/**
 * Command table. Order here is the order of the Telegram command menu.
 * Every command acts on the coordinator's own pane (or, like /panes, on no
 * pane at all) — except in a topic bound to a project agent, where it acts on
 * that agent's pane (commands/index.ts targetPane).
 */

import { InlineKeyboard } from 'grammy'
import { formatStatusCard, parseStatus } from './statusline.ts'
import { clearCommand, handoffCommand, newCommand, restartCommand } from './confirm.ts'
import { statusCardKeyboard } from './keyboard.ts'
import { panesCommand } from './panes.ts'
import { callbackData, type CallbackRun, type CommandDef, type CommandRun } from './types.ts'

// Values typed into the pane. A newline or control char here would submit
// whatever follows as a prompt, so arguments are held to a tight charset.
const SAFE_ARG_RE = /^[A-Za-z0-9._\-\[\]]{1,64}$/

export const MODEL_CHOICES = ['default', 'opus', 'sonnet', 'haiku', 'fable']
export const EFFORT_CHOICES = ['low', 'medium', 'high', 'xhigh', 'max']

export const STATUS_READ_LINES = 15

function choiceKeyboard(command: string, choices: string[]): InlineKeyboard {
  const kb = new InlineKeyboard()
  choices.forEach((c, i) => {
    kb.text(c, callbackData(command, c))
    if (i % 3 === 2) kb.row()
  })
  return kb
}

/** /model and /effort: arg → type it; no arg → buttons; button → type it. */
function switcher(opts: {
  name: string
  description: string
  argsHint: string
  label: string
  choices: string[]
  /** Free-form values allowed (model names), or only the listed choices (effort). */
  freeForm: boolean
}): CommandDef {
  const { name, label, choices, freeForm } = opts
  const valid = (v: string) => (freeForm ? SAFE_ARG_RE.test(v) : choices.includes(v.toLowerCase()))
  return {
    name,
    description: opts.description,
    argsHint: opts.argsHint,
    async run(r: CommandRun, args: string) {
      const value = args.trim()
      if (!value) {
        await r.reply(`選擇${label}：`, choiceKeyboard(name, choices))
        return
      }
      if (!valid(value)) {
        await r.reply(`❌ 不支援的${label}「${value}」。可用：${choices.join('、')}${freeForm ? '，或其他英數字名稱' : ''}`)
        return
      }
      await r.typeSlash(`/${name} ${freeForm ? value : value.toLowerCase()}`)
      await r.reply(`✅ 已送出 /${name} ${value}`)
    },
    async onCallback(r: CallbackRun, payload: string) {
      if (!choices.includes(payload)) {
        await r.answer('這個選項已失效')
        return
      }
      await r.typeSlash(`/${name} ${payload}`)
      await r.answer(`已切換：${payload}`)
      await r.editMessage(`✅ 已送出 /${name} ${payload}`)
    },
  }
}

export const COMMANDS: CommandDef[] = [
  {
    name: 'status',
    description: '總管目前的模型、上下文用量、工作狀態',
    async run(r) {
      const screen = await r.herdr.readPane(r.pane, STATUS_READ_LINES)
      await r.reply(formatStatusCard(r.pane, parseStatus(screen)), statusCardKeyboard())
    },
  },
  panesCommand,
  switcher({ name: 'model', description: '切換總管的模型（不帶名稱會出按鈕）', argsHint: '[名稱]', label: '模型', choices: MODEL_CHOICES, freeForm: true }),
  switcher({ name: 'effort', description: '切換總管的思考程度（不帶程度會出按鈕）', argsHint: '[程度]', label: '思考程度', choices: EFFORT_CHOICES, freeForm: false }),
  {
    name: 'compact',
    description: '壓縮總管的上下文',
    async run(r) {
      await r.typeSlash('/compact')
      await r.reply('✅ 已送出 /compact')
    },
  },
  {
    name: 'stop',
    description: '中斷總管目前的工作（按 Esc）',
    async run(r) {
      await r.herdr.sendKeys(r.pane, ['esc'])
      await r.reply('✅ 已按下 Esc')
    },
  },
  newCommand,
  clearCommand,
  restartCommand,
  handoffCommand,
]
