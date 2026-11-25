import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { checkApprovals } from '../src/approvals.ts'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'
import { callbackQuery } from './updates.ts'

let h: Harness
afterEach(async () => { await h?.close() })

const CHAT = String(ALICE.id)

async function requestPermission(h: Harness, request_id = 'abcde') {
  await h.client.notification({
    method: 'notifications/claude/channel/permission_request',
    params: { request_id, tool_name: 'Bash', description: 'run ls', input_preview: '{"command":"ls"}' },
  } as any)
  await h.settle()
}

describe('permission relay', () => {
  test('permission_request → button message to every allowlisted DM', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT, '222'] } })
    await requestPermission(h)
    const sends = h.fake.callsOf('sendMessage')
    expect(sends.map(s => s.chat_id)).toEqual([CHAT, '222'])
    expect(sends[0]!.text).toBe('🔐 Permission: Bash')
    expect(sends[0]!.reply_markup.inline_keyboard).toEqual([[
      { text: 'See more', callback_data: 'perm:more:abcde' },
      { text: '✅ Allow', callback_data: 'perm:allow:abcde' },
      { text: '❌ Deny', callback_data: 'perm:deny:abcde' },
    ]])
  })

  test('Allow button → permission notification, outcome written into the message', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await requestPermission(h)
    await h.receive(callbackQuery(ALICE, 'perm:allow:abcde', { message_id: 9, chat_id: ALICE.id, text: '🔐 Permission: Bash' }))
    expect(h.permissions()).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('✅ Allowed')
    expect(h.fake.lastCall('editMessageText')).toMatchObject({
      chat_id: ALICE.id, message_id: 9, text: '🔐 Permission: Bash\n\n✅ Allowed',
    })
  })

  test('See more expands details with pretty JSON', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await requestPermission(h)
    await h.receive(callbackQuery(ALICE, 'perm:more:abcde', { message_id: 9, chat_id: ALICE.id, text: 'x' }))
    expect(h.fake.lastCall('editMessageText')!.text).toBe(
      '🔐 Permission: Bash\n\ntool_name: Bash\ndescription: run ls\ninput_preview:\n{\n  "command": "ls"\n}',
    )
    expect(h.permissions()).toHaveLength(0)
  })

  test('stranger pressing a button is refused', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await requestPermission(h)
    await h.receive(callbackQuery(MALLORY, 'perm:allow:abcde'))
    expect(h.permissions()).toHaveLength(0)
    expect(h.fake.lastCall('answerCallbackQuery')!.text).toBe('Not authorized.')
  })
})

describe('pairing approvals', () => {
  test('approved/<id> → "Paired!" message, file removed', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    mkdirSync(h.paths.APPROVED_DIR, { recursive: true })
    writeFileSync(join(h.paths.APPROVED_DIR, '333'), '')
    checkApprovals(h.pc)
    await h.settle()
    expect(h.fake.callsOf('sendMessage')).toEqual([{ chat_id: '333', text: 'Paired! Say hi to Claude.' }])
    expect(existsSync(join(h.paths.APPROVED_DIR, '333'))).toBe(false)
  })

  test('failed confirm is logged and the file is still removed', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    mkdirSync(h.paths.APPROVED_DIR, { recursive: true })
    writeFileSync(join(h.paths.APPROVED_DIR, '444'), '')
    h.fake.failNext('sendMessage', 'network')
    checkApprovals(h.pc)
    await h.settle()
    expect(existsSync(join(h.paths.APPROVED_DIR, '444'))).toBe(false)
    expect(h.logs.join('')).toContain('failed to send approval confirm')
  })
})
