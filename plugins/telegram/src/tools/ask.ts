import { flushUndelivered, MAX_QUESTIONS, postAsk, type AskQuestion } from '../ask.ts'
import type { ToolModule } from './types.ts'
import { parseTopic } from '../topics.ts'

const MIN_CHOICES = 2
const MAX_CHOICES = 10

const choicesSchema = {
  type: 'array',
  items: { type: 'string' },
  minItems: MIN_CHOICES,
  maxItems: MAX_CHOICES,
  description: 'Full option texts, shown in the message body. Buttons only show the numbers 1..N.',
}
const recommendedSchema = {
  type: 'integer',
  minimum: 1,
  description: '1-based index of the recommended choice; it gets a "（推薦）" suffix.',
}

function validQuestion(raw: unknown, label: string): AskQuestion {
  const q = (raw ?? {}) as Record<string, unknown>
  const { question, choices, recommended } = q
  if (typeof question !== 'string' || question.trim() === '') throw new Error(`${label}question must be a non-empty string`)
  if (
    !Array.isArray(choices) ||
    choices.length < MIN_CHOICES ||
    choices.length > MAX_CHOICES ||
    !choices.every(c => typeof c === 'string' && c.trim() !== '')
  ) {
    throw new Error(`${label}choices must be ${MIN_CHOICES}-${MAX_CHOICES} non-empty strings`)
  }
  if (
    recommended != null &&
    (typeof recommended !== 'number' || !Number.isInteger(recommended) || recommended < 1 || recommended > choices.length)
  ) {
    throw new Error(`${label}recommended must be an integer between 1 and ${choices.length}`)
  }
  return { question, choices: choices as string[], ...(recommended != null ? { recommended: recommended as number } : {}) }
}

export const ask: ToolModule = {
  definition: {
    name: 'ask',
    description:
      'Ask the user 1–4 multiple-choice questions in ONE message (like AskUserQuestion): numeric buttons, "✏️ 其他" (free text) and "⬅️ 上一題"; ' +
      'the same message steps to the next question, and with several questions a review screen with "✅ 送出" comes last. ' +
      'Put every question you have into one call (`questions`), never one call per question. ' +
      'Returns the ask_id immediately — do NOT wait. Only one questionnaire is open per chat/topic: a new one asked meanwhile is queued and posted automatically after the open one is answered (do not resend). ' +
      'The answer arrives later as a channel notification with meta kind="ask_answer" and ask_id. One question: choice (1-based button number, as a string) or text. ' +
      'Several questions: count and answers (JSON array, one {choice} or {text} per question, in order); the content lists every question with its answer. ' +
      'meta.outcome tells what happened: "answered", "cancelled" (user pressed ❌ 取消 — do not ask again) or "chat" (user pressed 💬 聊聊這題, or typed a message instead of pressing a button — that text is in meta.typed). ' +
      'For cancelled/chat with several questions, answers has null for every unanswered question. On "chat", respond to the user first and ask again only if still needed. ' +
      'Questions never expire and survive plugin restarts. Always rings.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          description: `1–${MAX_QUESTIONS} questions, asked in order in one message. Use this instead of question/choices.`,
          items: {
            type: 'object',
            properties: { question: { type: 'string' }, choices: choicesSchema, recommended: recommendedSchema },
            required: ['question', 'choices'],
          },
        },
        question: { type: 'string', description: 'Single-question shorthand (with choices). Do not combine with questions.' },
        choices: choicesSchema,
        recommended: recommendedSchema,
        topic: {
          type: 'string',
          description: 'Herdr workspace name (e.g. "my-app"). Sends into that workspace\'s private-chat topic, created on first use. Omit to send to the main chat. When the inbound <channel> tag has a topic attribute, pass the same value back here.',
        },
      },
      required: ['chat_id'],
    },
  },
  async handler(args, pc) {
    const chat_id = args.chat_id
    if (typeof chat_id !== 'string' || chat_id === '') throw new Error('chat_id must be a non-empty string')

    let questions: AskQuestion[]
    if (args.questions != null) {
      if (args.question != null || args.choices != null) throw new Error('pass either questions or question/choices, not both')
      const raw = args.questions
      if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_QUESTIONS) {
        throw new Error(`questions must be an array of 1-${MAX_QUESTIONS} questions`)
      }
      questions = raw.map((q, i) => validQuestion(q, raw.length > 1 ? `questions[${i}].` : ''))
    } else {
      questions = [validQuestion(args, '')]
    }

    const topic = parseTopic(args.topic)
    pc.access.assertAllowedChat(chat_id)
    void flushUndelivered(pc)

    const res = await postAsk(pc, { chat_id, ...(topic ? { topic } : {}), questions })
    const tail = `Don't wait — the answer arrives later as a channel notification with kind="ask_answer" ask_id="${res.id}".`
    const text =
      res.kind === 'sent'
        ? `asked (ask_id: ${res.id}, message_id: ${res.message_id}). ${tail}`
        : res.kind === 'queued'
          ? `asked (ask_id: ${res.id}, queued behind ask ${res.behind} — it is posted automatically once that one is answered; do not resend). ${tail}`
          : `asked (ask_id: ${res.id}, queued (network error, will retry) — the question is sent automatically when the network recovers; do not resend). ${tail}`
    return { content: [{ type: 'text', text }] }
  },
}
