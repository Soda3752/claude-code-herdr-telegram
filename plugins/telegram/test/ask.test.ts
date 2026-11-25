import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'
import { callbackQuery, dmText } from './updates.ts'

let h: Harness
let h2: Harness | undefined
afterEach(async () => {
  await h?.close()
  await h2?.close()
  h2 = undefined
})

const CHAT = String(ALICE.id)
const QUESTION = 'my-app 2 要先做哪一個？'
const CHOICES = ['先修登入', '先做匯出', '兩個都暫停']

async function askOnce(h: Harness, extra: Record<string, unknown> = {}) {
  const res = await h.callTool('ask', { chat_id: CHAT, question: QUESTION, choices: CHOICES, recommended: 2, ...extra })
  expect(res.isError).toBe(false)
  const id = /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
  const sent = h.fake.lastCall('sendMessage')!
  return { id, res, sent, messageId: 5000 + h.fake.callsOf('sendMessage').length - 1 }
}

function press(h: Harness, from: typeof ALICE, data: string, messageId: number) {
  return h.receive(callbackQuery(from, data, { message_id: messageId, chat_id: ALICE.id, text: 'x' }))
}

function askAnswers(h: Harness) {
  return h.channel().filter(n => n.meta.kind === 'ask_answer')
}

describe('ask tool: sending', () => {
  test('returns the id immediately; full option text in body, numeric buttons + 其他, rings', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, res, sent } = await askOnce(h)

    expect(id).toMatch(/^[a-z0-9]{8}$/)
    expect(res.text).toContain(`ask_id: ${id}`)
    expect(h.channel()).toHaveLength(0) // non-blocking: nothing answered yet
    expect(sent.chat_id).toBe(CHAT)
    expect(sent.text).toBe(`❓ ${QUESTION}\n\n1. 先修登入\n2. 先做匯出（推薦）\n3. 兩個都暫停`)
    expect(sent.disable_notification).toBe(false)
    expect(sent.reply_markup.inline_keyboard).toEqual([
      [
        { text: '1', callback_data: `ask:${id}:1` },
        { text: '2', callback_data: `ask:${id}:2` },
        { text: '3', callback_data: `ask:${id}:3` },
      ],
      [{ text: '✏️ 其他', callback_data: `ask:${id}:o` }],
      [
        { text: '💬 聊聊這題', callback_data: `ask:${id}:t` },
        { text: '❌ 取消', callback_data: `ask:${id}:c` },
      ],
    ])
  })

  test('every callback_data is ≤ 64 bytes, even with 10 choices and long text', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const choices = Array.from({ length: 10 }, (_, i) => `選項 ${i + 1} ` + '很長的說明'.repeat(30))
    const res = await h.callTool('ask', { chat_id: CHAT, question: 'q'.repeat(500), choices })
    expect(res.isError).toBe(false)
    const buttons = h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.flat()
    expect(buttons).toHaveLength(13)
    for (const b of buttons) expect(Buffer.byteLength(b.callback_data, 'utf8')).toBeLessThanOrEqual(64)
    // 10 numbers → two rows of 5, then 其他, then 聊聊這題 + 取消
    expect(h.fake.lastCall('sendMessage')!.reply_markup.inline_keyboard.map((r: unknown[]) => r.length)).toEqual([5, 5, 1, 2])
  })

  test('the question is persisted to STATE_DIR/asks.json', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id } = await askOnce(h)
    const file = JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'asks.json'), 'utf8'))
    expect(file.asks[id]).toMatchObject({ chat_id: CHAT, message_id: 5000, status: 'pending', choices: CHOICES, recommended: 2 })
    // atomic write leaves no temp files behind
    expect(readdirSync(h.paths.STATE_DIR).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  test.each([
    ['one choice', { choices: ['only'] }, /choices must be 2-10/],
    ['no choices', { choices: [] }, /choices must be 2-10/],
    ['eleven choices', { choices: Array.from({ length: 11 }, (_, i) => `c${i}`) }, /choices must be 2-10/],
    ['empty choice text', { choices: ['a', ' '] }, /choices must be 2-10/],
    ['choices not an array', { choices: 'a,b' }, /choices must be 2-10/],
    ['recommended 0', { recommended: 0 }, /recommended must be an integer between 1 and 3/],
    ['recommended past the end', { recommended: 4 }, /recommended must be an integer between 1 and 3/],
    ['recommended not an integer', { recommended: 1.5 }, /recommended must be an integer between 1 and 3/],
    ['empty question', { question: '' }, /question must be a non-empty string/],
  ])('rejects %s without sending anything', async (_name, override, msg) => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const res = await h.callTool('ask', { chat_id: CHAT, question: QUESTION, choices: CHOICES, ...override })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(msg)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
    expect(existsSync(join(h.paths.STATE_DIR, 'asks.json'))).toBe(false)
  })

  test('refuses a chat that is not allowlisted', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const res = await h.callTool('ask', { chat_id: '424242', question: QUESTION, choices: CHOICES })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not allowlisted')
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
  })

  test('a failed send leaves no orphan question', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('sendMessage', 'timeout') // DEMO-598: network errors are queued now; timeout still fails
    const res = await h.callTool('ask', { chat_id: CHAT, question: QUESTION, choices: CHOICES })
    expect(res.isError).toBe(true)
    expect(existsSync(join(h.paths.STATE_DIR, 'asks.json'))).toBe(false)
  })
})

describe('ask: answering with buttons', () => {
  test('number button → message becomes "✅ 已選 N" without buttons, channel gets the choice', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)

    await press(h, ALICE, `ask:${id}:2`, messageId)

    const edit = h.fake.lastCall('editMessageText')!
    expect(edit).toMatchObject({
      chat_id: CHAT,
      message_id: messageId,
      text: `❓ ${QUESTION}\n\n1. 先修登入\n2. 先做匯出（推薦）\n3. 兩個都暫停\n\n✅ 已選 2`,
    })
    expect(edit.reply_markup).toBeUndefined() // buttons removed
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('✅ 已選 2')

    const answers = askAnswers(h)
    expect(answers).toHaveLength(1)
    expect(answers[0]!.meta).toMatchObject({
      kind: 'ask_answer', ask_id: id, choice: '2', chat_id: CHAT, message_id: String(messageId),
      user: 'alice', user_id: CHAT,
    })
    expect(answers[0]!.meta.text).toBeUndefined()
    expect(answers[0]!.content).toContain('2：先做匯出')
  })

  test('pressing again (same or another number) only says "已處理" — one notification total', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)

    await press(h, ALICE, `ask:${id}:1`, messageId)
    await press(h, ALICE, `ask:${id}:1`, messageId)
    await press(h, ALICE, `ask:${id}:3`, messageId)
    await press(h, ALICE, `ask:${id}:o`, messageId)

    expect(askAnswers(h)).toHaveLength(1)
    expect(askAnswers(h)[0]!.meta.choice).toBe('1')
    expect(h.fake.callsOf('editMessageText')).toHaveLength(1)
    expect(h.fake.callsOf('answerCallbackQuery').slice(1).map(p => p.text)).toEqual(['已處理', '已處理', '已處理'])
  })

  test('stranger presses: no answer, no edit, state unchanged; owner can still answer afterwards', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)

    await press(h, MALLORY, `ask:${id}:1`, messageId)
    await press(h, MALLORY, `ask:${id}:o`, messageId)

    expect(h.channel()).toHaveLength(0)
    expect(h.fake.callsOf('editMessageText')).toHaveLength(0)
    expect(h.fake.callsOf('answerCallbackQuery').map(p => p.text)).toEqual(['無權限', '無權限'])
    const file = JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'asks.json'), 'utf8'))
    expect(file.asks[id].status).toBe('pending')

    await press(h, ALICE, `ask:${id}:3`, messageId)
    expect(askAnswers(h).map(a => a.meta.choice)).toEqual(['3'])
  })

  test('out-of-range number and unknown id are rejected without notifying', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:9`, messageId)
    await press(h, ALICE, `ask:zzzzzzzz:1`, messageId)
    expect(h.channel()).toHaveLength(0)
    expect(h.fake.callsOf('answerCallbackQuery').map(p => p.text)).toEqual(['選項無效', '找不到這個問題'])
  })

  test('a failed edit (message deleted) still delivers the answer exactly once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    h.fake.failNext('editMessageText', { error_code: 400, description: 'Bad Request: message to edit not found' })
    await press(h, ALICE, `ask:${id}:1`, messageId)
    await press(h, ALICE, `ask:${id}:1`, messageId)
    expect(askAnswers(h)).toHaveLength(1)
  })

  test('permission buttons still work alongside ask buttons', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.client.notification({
      method: 'notifications/claude/channel/permission_request',
      params: { request_id: 'abcde', tool_name: 'Bash', description: 'run ls', input_preview: '{}' },
    } as any)
    await h.settle()
    await h.receive(callbackQuery(ALICE, 'perm:allow:abcde', { message_id: 9, chat_id: ALICE.id, text: 'p' }))
    expect(h.permissions()).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
  })
})

describe('ask: ✏️ 其他 → free text', () => {
  test('the next text in the chat becomes the answer and is not relayed as a normal message', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)

    await press(h, ALICE, `ask:${id}:o`, messageId)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('請直接輸入答案')
    // number buttons stay so the user can still change their mind
    expect(h.fake.lastCall('editMessageText')!.reply_markup.inline_keyboard.flat()).toHaveLength(6)
    expect(h.channel()).toHaveLength(0)

    await h.receive(dmText(ALICE, '先修登入，但只修 iOS'))

    const answers = askAnswers(h)
    expect(answers).toHaveLength(1)
    expect(answers[0]!.meta).toMatchObject({ kind: 'ask_answer', ask_id: id, text: '先修登入，但只修 iOS', chat_id: CHAT, user: 'alice' })
    expect(answers[0]!.meta.choice).toBeUndefined()
    expect(h.channel()).toHaveLength(1) // the text was consumed, not also forwarded as chat
    const edit = h.fake.lastCall('editMessageText')!
    expect(edit.text.endsWith('✅ 已回答：先修登入，但只修 iOS')).toBe(true)
    expect(edit.reply_markup).toBeUndefined()

    // only the first text is the answer; the next one is ordinary chat again
    await h.receive(dmText(ALICE, '謝謝'))
    expect(askAnswers(h)).toHaveLength(1)
    expect(h.channel().at(-1)).toMatchObject({ content: '謝謝' })
    expect(h.channel().at(-1)!.meta.kind).toBeUndefined()
  })

  test('slash commands are not taken as the answer', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:o`, messageId)

    // /start: built-in command whose reply doesn't depend on Herdr state (DEMO-601 took over /status).
    await h.receive(dmText(ALICE, '/start'))
    expect(askAnswers(h)).toHaveLength(0)
    expect(h.channel()).toHaveLength(0)
    expect(h.fake.lastCall('sendMessage')!.text.startsWith('This bot bridges Telegram to a Claude Code session.')).toBe(true) // the command handler ran

    await h.receive(dmText(ALICE, '改成其他做法'))
    expect(askAnswers(h).map(a => a.meta.text)).toEqual(['改成其他做法'])
  })

  test('without an open questionnaire, text flows to the normal inbound path', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:1`, messageId)
    await h.receive(dmText(ALICE, '一般訊息'))
    expect(h.channel().at(-1)).toMatchObject({ content: '一般訊息' })
    expect(h.channel().at(-1)!.meta.kind).toBeUndefined()
  })

  test('a number button after 其他 still answers, and later text is ordinary chat', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:o`, messageId)
    await press(h, ALICE, `ask:${id}:2`, messageId)
    await h.receive(dmText(ALICE, '晚點再說'))
    expect(askAnswers(h).map(a => a.meta.choice)).toEqual(['2'])
    expect(h.channel().at(-1)!.content).toBe('晚點再說')
  })

  test('a second ask while one is open waits in the queue, then appears once the first is answered', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const a = await askOnce(h)
    const res = await h.callTool('ask', { chat_id: CHAT, question: '第二題', choices: ['甲', '乙'] })
    const bId = /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
    expect(res.text).toContain(`queued behind ask ${a.id}`)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1) // B is not on screen yet
    await press(h, ALICE, `ask:${bId}:1`, 0)
    expect(askAnswers(h)).toHaveLength(0) // queued buttons don't exist

    await press(h, ALICE, `ask:${a.id}:o`, a.messageId)
    await h.receive(dmText(ALICE, '給 A 的答案'))
    expect(askAnswers(h).map(x => [x.meta.ask_id, x.meta.text])).toEqual([[a.id, '給 A 的答案']])
    const b = h.fake.lastCall('sendMessage')!
    expect(b.text).toBe('❓ 第二題\n\n1. 甲\n2. 乙')
    await press(h, ALICE, `ask:${bId}:2`, 5001)
    expect(askAnswers(h).map(x => [x.meta.ask_id, x.meta.choice])).toEqual([[a.id, undefined], [bId, '2']])
  })

  test('a stranger cannot hijack the pending 其他 with their text', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT], dmPolicy: 'allowlist' } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:o`, messageId)
    await h.receive(dmText(MALLORY, '我來回答'))
    expect(askAnswers(h)).toHaveLength(0)
    await h.receive(dmText(ALICE, '本人回答'))
    expect(askAnswers(h).map(x => x.meta.text)).toEqual(['本人回答'])
  })
})

describe('ask: survives a plugin restart', () => {
  test('a button pressed after restart still answers', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await h.close()

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await press(h2, ALICE, `ask:${id}:3`, messageId)

    expect(askAnswers(h2).map(a => [a.meta.ask_id, a.meta.choice])).toEqual([[id, '3']])
    expect(h2.fake.lastCall('editMessageText')).toMatchObject({ chat_id: CHAT, message_id: messageId })
    expect(h2.fake.lastCall('editMessageText')!.text.endsWith('✅ 已選 3')).toBe(true)
  })

  test('a pending 其他 survives restart, and an answer given before restart stays answered', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const q1 = await askOnce(h)
    const q2 = await askOnce(h)
    await press(h, ALICE, `ask:${q1.id}:1`, q1.messageId)
    await press(h, ALICE, `ask:${q2.id}:o`, q2.messageId)
    await h.close()

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await press(h2, ALICE, `ask:${q1.id}:2`, q1.messageId)
    expect(h2.fake.lastCall('answerCallbackQuery')!.text).toBe('已處理')
    await h2.receive(dmText(ALICE, '重啟後的答案'))
    expect(askAnswers(h2).map(a => [a.meta.ask_id, a.meta.text])).toEqual([[q2.id, '重啟後的答案']])
  })
})

describe('ask: answers that failed to reach the assistant are re-sent', () => {
  test('notification fails (session gone) → after restart the answer is re-sent exactly once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    // Claude Code disconnected: the MCP transport is closed, notification throws.
    await h.close()
    await press(h, ALICE, `ask:${id}:2`, messageId)
    expect(h.logs.join('')).toContain(`failed to deliver ask answer ${id}, will retry`)
    expect(h.fake.lastCall('editMessageText')!.text.endsWith('✅ 已選 2')).toBe(true)
    const stored = JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'asks.json'), 'utf8')).asks[id]
    expect(stored).toMatchObject({ status: 'answered', delivered: false })

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await h2.settle()
    expect(askAnswers(h2).map(a => [a.meta.ask_id, a.meta.choice])).toEqual([[id, '2']])
    expect(JSON.parse(readFileSync(join(h.paths.STATE_DIR, 'asks.json'), 'utf8')).asks[id].delivered).toBe(true)

    // Further ask events and another restart don't send it again.
    await press(h2, ALICE, `ask:${id}:1`, messageId)
    await h2.callTool('ask', { chat_id: CHAT, question: 'q', choices: ['a', 'b'] })
    await h2.settle()
    expect(askAnswers(h2)).toHaveLength(1)
    await h2.close()
    const h3 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await h3.settle()
    expect(askAnswers(h3)).toHaveLength(0)
    await h3.close()
  })

  test('a failed notification is re-sent on the next ask event in the same session', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const a = await askOnce(h)
    const b = await askOnce(h)
    const mcp = h.pc.mcp
    const original = mcp.notification.bind(mcp)
    mcp.notification = async () => { throw new Error('transport hiccup') }
    await press(h, ALICE, `ask:${a.id}:1`, a.messageId)
    mcp.notification = original
    expect(askAnswers(h)).toHaveLength(0)

    await press(h, ALICE, `ask:${b.id}:3`, b.messageId)
    expect(askAnswers(h).map(x => [x.meta.ask_id, x.meta.choice]).sort()).toEqual([[a.id, '1'], [b.id, '3']].sort())
    await press(h, ALICE, `ask:${b.id}:o`, b.messageId)
    expect(askAnswers(h)).toHaveLength(2)
  })
})

describe('ask: several questions in one message', () => {
  const QS = [
    { question: '先做哪個？', choices: ['登入', '匯出'], recommended: 1 },
    { question: '要寫測試嗎？', choices: ['要', '不要'] },
    { question: '誰來驗收？', choices: ['我', 'PM'] },
  ]

  async function askMany(h: Harness) {
    const res = await h.callTool('ask', { chat_id: CHAT, questions: QS })
    expect(res.isError).toBe(false)
    const id = /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
    return { id, messageId: 5000 + h.fake.callsOf('sendMessage').length - 1 }
  }
  const lastEdit = (h: Harness) => h.fake.lastCall('editMessageText')!
  const buttons = (kb: any) => kb.inline_keyboard.flat().map((b: any) => [b.text, b.callback_data])

  test('first screen: "問題 1／3", step-tagged buttons, 其他 but no 上一題', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id } = await askMany(h)
    const sent = h.fake.lastCall('sendMessage')!
    expect(sent.text).toBe('❓ 問題 1／3\n先做哪個？\n\n1. 登入（推薦）\n2. 匯出')
    expect(buttons(sent.reply_markup)).toEqual([
      ['1', `ask:${id}:0-1`], ['2', `ask:${id}:0-2`], ['✏️ 其他', `ask:${id}:0-o`],
      ['💬 聊聊這題', `ask:${id}:0-t`], ['❌ 取消', `ask:${id}:0-c`],
    ])
  })

  test('answer, go back, change, type 其他, review, submit → one notification with every answer', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)

    await press(h, ALICE, `ask:${id}:0-2`, messageId)
    expect(lastEdit(h).message_id).toBe(messageId) // same message, next question
    expect(lastEdit(h).text).toStartWith('❓ 問題 2／3\n要寫測試嗎？')
    expect(buttons(lastEdit(h).reply_markup)).toContainEqual(['⬅️ 上一題', `ask:${id}:1-b`])

    await press(h, ALICE, `ask:${id}:1-b`, messageId)
    expect(lastEdit(h).text).toContain('❓ 問題 1／3')
    expect(lastEdit(h).text).toContain('（目前答案：2. 匯出）')
    await press(h, ALICE, `ask:${id}:0-1`, messageId)
    await press(h, ALICE, `ask:${id}:1-1`, messageId)

    await press(h, ALICE, `ask:${id}:2-o`, messageId)
    expect(lastEdit(h).text).toContain('✏️ 請直接在這裡輸入答案')
    await h.receive(dmText(ALICE, '找客戶驗'))
    expect(lastEdit(h).text).toBe(
      '📋 確認答案（共 3 題）\n\n1. 先做哪個？\n   → 1. 登入\n2. 要寫測試嗎？\n   → 1. 要\n3. 誰來驗收？\n   → ✏️ 找客戶驗\n\n按「✅ 送出」交出答案，或回上一題修改。',
    )
    expect(buttons(lastEdit(h).reply_markup)).toEqual([
      ['⬅️ 上一題', `ask:${id}:3-b`], ['✅ 送出', `ask:${id}:3-s`],
      ['💬 聊聊這題', `ask:${id}:3-t`], ['❌ 取消', `ask:${id}:3-c`],
    ])
    expect(askAnswers(h)).toHaveLength(0) // nothing sent before 送出

    await press(h, ALICE, `ask:${id}:3-s`, messageId)
    const answers = askAnswers(h)
    expect(answers).toHaveLength(1)
    expect(answers[0]!.meta).toMatchObject({ kind: 'ask_answer', ask_id: id, count: '3' })
    expect(JSON.parse(answers[0]!.meta.answers!)).toEqual([{ choice: '1' }, { choice: '1' }, { text: '找客戶驗' }])
    expect(answers[0]!.content).toContain('3. 誰來驗收？\n   → 其他：找客戶驗')
    expect(lastEdit(h).text).toStartWith('✅ 已送出（共 3 題）')
    expect(lastEdit(h).reply_markup).toBeUndefined()

    await press(h, ALICE, `ask:${id}:3-s`, messageId)
    expect(askAnswers(h)).toHaveLength(1) // pressing again: 已處理
  })

  test('back from the review screen returns to the last question', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)
    for (const data of ['0-1', '1-1', '2-2']) await press(h, ALICE, `ask:${id}:${data}`, messageId)
    expect(lastEdit(h).text).toStartWith('📋 確認答案')
    await press(h, ALICE, `ask:${id}:3-b`, messageId)
    expect(lastEdit(h).text).toStartWith('❓ 問題 3／3')
    expect(lastEdit(h).text).toContain('（目前答案：2. PM）')
  })

  test('a stale button (double tap on a screen that moved on) changes nothing', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)
    await press(h, ALICE, `ask:${id}:0-1`, messageId)
    const edits = h.fake.callsOf('editMessageText').length
    await press(h, ALICE, `ask:${id}:0-2`, messageId) // still the step-0 button
    expect(h.fake.callsOf('editMessageText')).toHaveLength(edits)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('畫面已更新，請按最新的按鈕')
    await press(h, ALICE, `ask:${id}:1-s`, messageId) // submit is only on the review screen
    expect(askAnswers(h)).toHaveLength(0)
  })

  test('questions with one entry behaves like the single-question form', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const res = await h.callTool('ask', { chat_id: CHAT, questions: [{ question: QUESTION, choices: CHOICES, recommended: 2 }] })
    const id = /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
    expect(h.fake.lastCall('sendMessage')!.text).toBe(`❓ ${QUESTION}\n\n1. 先修登入\n2. 先做匯出（推薦）\n3. 兩個都暫停`)
    await press(h, ALICE, `ask:${id}:3`, 5000)
    expect(askAnswers(h)[0]!.meta.choice).toBe('3')
  })

  test.each([
    [{ questions: [] }, /questions must be an array of 1-4/],
    [{ questions: Array(5).fill({ question: 'q', choices: ['a', 'b'] }) }, /questions must be an array of 1-4/],
    [{ questions: [{ question: 'q', choices: ['a', 'b'] }], question: 'x', choices: ['a', 'b'] }, /not both/],
    [{ questions: [{ question: 'q', choices: ['a', 'b'] }, { question: 'q2', choices: ['a'] }] }, /questions\[1\]\.choices/],
  ])('rejects bad questions %#', async (extra, err) => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const res = await h.callTool('ask', { chat_id: CHAT, ...extra })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(err)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
  })

  test('a questionnaire after a multi-question one waits until 送出', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)
    const res = await h.callTool('ask', { chat_id: CHAT, question: '下一份', choices: ['a', 'b'] })
    expect(res.text).toContain(`queued behind ask ${id}`)
    for (const data of ['0-1', '1-1', '2-1']) await press(h, ALICE, `ask:${id}:${data}`, messageId)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1) // reviewing still counts as open
    await press(h, ALICE, `ask:${id}:3-s`, messageId)
    expect(h.fake.lastCall('sendMessage')!.text).toStartWith('❓ 下一份')
  })
})

describe('ask: a stale open questionnaire does not block the thread', () => {
  function age(h: Harness, id: string, minutes: number) {
    const path = join(h.paths.STATE_DIR, 'asks.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    file.asks[id].touched_at = new Date(Date.now() - minutes * 60_000).toISOString()
    writeFileSync(path, JSON.stringify(file))
  }

  test('untouched 30 min: the next ask expires it (buttons removed) and goes up right away', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const a = await askOnce(h)
    age(h, a.id, 31)
    const res = await h.callTool('ask', { chat_id: CHAT, question: '新問題', choices: ['a', 'b'] })
    expect(res.text).toContain('message_id:') // posted, not queued
    const edit = h.fake.callsOf('editMessageText').find(e => e.message_id === a.messageId)!
    expect(edit.text).toEndWith('⌛ 已過期（有新的問題取代，這份不用回答了）')
    expect(edit.reply_markup).toBeUndefined()
    await press(h, ALICE, `ask:${a.id}:1`, a.messageId)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('這份問卷已過期')
    expect(askAnswers(h)).toHaveLength(0)
  })

  test('touched 29 min ago: still open, the next ask queues', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const a = await askOnce(h)
    age(h, a.id, 29)
    const res = await h.callTool('ask', { chat_id: CHAT, question: '新問題', choices: ['a', 'b'] })
    expect(res.text).toContain(`queued behind ask ${a.id}`)
  })

  test('open one goes stale with another already queued: the queued one goes up, the new one waits behind it', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const a = await askOnce(h)
    const b = await h.callTool('ask', { chat_id: CHAT, question: 'B', choices: ['a', 'b'] })
    const bId = /ask_id: ([a-z0-9]+)/.exec(b.text)![1]!
    age(h, a.id, 45)
    const c = await h.callTool('ask', { chat_id: CHAT, question: 'C', choices: ['a', 'b'] })
    expect(c.text).toContain(`queued behind ask ${bId}`)
    expect(h.fake.lastCall('sendMessage')!.text).toStartWith('❓ B')
  })
})

describe('ask: ❌ 取消 / 💬 聊聊這題 / typing instead of pressing', () => {
  const QS = [
    { question: '先做哪個？', choices: ['登入', '匯出'] },
    { question: '要寫測試嗎？', choices: ['要', '不要'] },
  ]
  async function askMany(h: Harness) {
    const res = await h.callTool('ask', { chat_id: CHAT, questions: QS })
    const id = /ask_id: ([a-z0-9]+)/.exec(res.text)![1]!
    return { id, messageId: 5000 + h.fake.callsOf('sendMessage').length - 1 }
  }

  test('❌ 取消 → buttons removed, assistant told not to ask again', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:c`, messageId)

    const edit = h.fake.lastCall('editMessageText')!
    expect(edit.text).toEndWith('❌ 已取消')
    expect(edit.reply_markup).toBeUndefined()
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('已取消')
    const [a] = askAnswers(h)
    expect(a!.meta).toMatchObject({ kind: 'ask_answer', ask_id: id, outcome: 'cancelled', user: 'alice' })
    expect(a!.meta.choice).toBeUndefined()
    expect(a!.content).toContain('取消')
    expect(a!.content).toContain(`問題：${QUESTION}`)

    await press(h, ALICE, `ask:${id}:1`, messageId)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('已處理')
    expect(askAnswers(h)).toHaveLength(1)
  })

  test('💬 聊聊這題 → closed, assistant notified, the next text is ordinary chat', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await press(h, ALICE, `ask:${id}:t`, messageId)

    expect(h.fake.lastCall('editMessageText')!.text).toEndWith('💬 改成討論：請直接輸入你想說的')
    expect(askAnswers(h).map(a => a.meta.outcome)).toEqual(['chat'])
    expect(askAnswers(h)[0]!.meta.typed).toBeUndefined()

    await h.receive(dmText(ALICE, '登入其實要先問後端'))
    expect(askAnswers(h)).toHaveLength(1)
    expect(h.channel().at(-1)).toMatchObject({ content: '登入其實要先問後端' })
    expect(h.channel().at(-1)!.meta.kind).toBeUndefined()
  })

  test('typing without pressing anything = 聊聊這題 carrying the text, consumed once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id } = await askOnce(h)
    await h.receive(dmText(ALICE, '先等等，我想問別的'))

    expect(h.channel()).toHaveLength(1) // not also relayed as chat
    const [a] = askAnswers(h)
    expect(a!.meta).toMatchObject({ ask_id: id, outcome: 'chat', typed: '先等等，我想問別的' })
    expect(a!.content).toContain('直接輸入：「先等等，我想問別的」')
    expect(a!.content).toContain(`問題：${QUESTION}`)
    const edit = h.fake.lastCall('editMessageText')!
    expect(edit.text).toEndWith('💬 改成討論：先等等，我想問別的')
    expect(edit.reply_markup).toBeUndefined()

    await h.receive(dmText(ALICE, '第二句'))
    expect(askAnswers(h)).toHaveLength(1)
    expect(h.channel().at(-1)).toMatchObject({ content: '第二句' })
  })

  test('a stranger typing does not close the questionnaire', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT], dmPolicy: 'allowlist' } })
    await askOnce(h)
    await h.receive(dmText(MALLORY, '亂入'))
    expect(askAnswers(h)).toHaveLength(0)
  })

  test('half-way through several questions: answered ones are reported, the rest 未答', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)
    await press(h, ALICE, `ask:${id}:0-2`, messageId)
    await press(h, ALICE, `ask:${id}:1-c`, messageId)

    const [a] = askAnswers(h)
    expect(a!.meta).toMatchObject({ outcome: 'cancelled', count: '2' })
    expect(JSON.parse(a!.meta.answers!)).toEqual([{ choice: '2' }, null])
    expect(a!.content).toContain('1. 先做哪個？\n   → 選了 2：匯出')
    expect(a!.content).toContain('2. 要寫測試嗎？\n   → （未答）')
    expect(h.fake.lastCall('editMessageText')!.text).toStartWith('📋 問卷（共 2 題）')
  })

  test('a stale 取消 button (screen moved on) changes nothing', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askMany(h)
    await press(h, ALICE, `ask:${id}:0-1`, messageId)
    await press(h, ALICE, `ask:${id}:0-c`, messageId)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('畫面已更新，請按最新的按鈕')
    expect(askAnswers(h)).toHaveLength(0)
  })

  test('closing releases the next queued questionnaire', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    const { id, messageId } = await askOnce(h)
    await h.callTool('ask', { chat_id: CHAT, question: '第二題', choices: ['甲', '乙'] })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    await press(h, ALICE, `ask:${id}:c`, messageId)
    expect(h.fake.lastCall('sendMessage')!.text).toStartWith('❓ 第二題')
  })
})
