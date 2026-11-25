import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'
import { dmText, dmPhoto, dmDocument, groupText } from './updates.ts'

let h: Harness
afterEach(async () => { await h?.close() })

const allowAlice = { allowFrom: [String(ALICE.id)] }

describe('inbound: allowlisted DM', () => {
  test('text becomes a channel notification with chat/message/user meta', async () => {
    h = await createHarness({ access: allowAlice })
    const update = dmText(ALICE, 'hello claude')
    await h.receive(update)

    const [n] = h.channel()
    expect(h.channel()).toHaveLength(1)
    expect(n!.content).toBe('hello claude')
    expect(n!.meta).toEqual({
      chat_id: String(ALICE.id),
      message_id: String(update.message!.message_id),
      user: 'alice',
      user_id: String(ALICE.id),
      ts: new Date(1760000000 * 1000).toISOString(),
    })
    // typing indicator, no reply text sent back
    expect(h.fake.callsOf('sendChatAction')).toEqual([{ chat_id: String(ALICE.id), action: 'typing' }])
    expect(h.fake.callsOf('sendMessage')).toHaveLength(0)
  })

  test('user without username falls back to numeric id', async () => {
    h = await createHarness({ access: { allowFrom: ['222'] } })
    await h.receive(dmText({ id: 222 }, 'hi'))
    expect(h.channel()[0]!.meta.user).toBe('222')
  })

  test('ackReaction configured → reacts to the inbound message', async () => {
    h = await createHarness({ access: { ...allowAlice, ackReaction: '👀' } })
    const update = dmText(ALICE, 'ping')
    await h.receive(update)
    expect(h.fake.callsOf('setMessageReaction')).toEqual([{
      chat_id: String(ALICE.id),
      message_id: update.message!.message_id,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    }])
  })

  test('"yes abcde" is a permission reply, not chat', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmText(ALICE, 'YES AbCdE'))
    expect(h.channel()).toHaveLength(0)
    expect(h.permissions()).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
    expect(h.fake.lastCall('setMessageReaction')!.reaction).toEqual([{ type: 'emoji', emoji: '✅' }])

    await h.receive(dmText(ALICE, 'n qwert'))
    expect(h.permissions()[1]).toEqual({ request_id: 'qwert', behavior: 'deny' })
  })

  test('photo is downloaded into inbox only after the gate, path goes in meta', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.addFile('ph-big', { file_path: 'photos/file_7.jpg', file_unique_id: 'uniqPH', content: 'JPEGDATA' })
    await h.receive(dmPhoto(ALICE, { file_id: 'ph-big', file_unique_id: 'uniqPH', caption: 'look' }))

    expect(h.fake.callsOf('getFile')).toEqual([{ file_id: 'ph-big' }])
    expect(h.fake.downloads).toEqual([`https://api.telegram.org/file/bot${h.fake.token}/photos/file_7.jpg`])
    const [n] = h.channel()
    expect(n!.content).toBe('look')
    expect(n!.meta.image_path).toStartWith(h.paths.INBOX_DIR)
    expect(n!.meta.image_path).toEndWith('-uniqPH.jpg')
    expect(readFileSync(n!.meta.image_path!, 'utf8')).toBe('JPEGDATA')
  })

  test('document → attachment meta, uploader-controlled name sanitised', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmDocument(ALICE, {
      file_id: 'doc1', file_name: 'evil"]<x>;\nname.pdf', mime_type: 'application/pdf', file_size: 1234,
    }))
    const [n] = h.channel()
    expect(n!.content).toBe('(document: evil"__x___name.pdf)')
    expect(n!.meta).toMatchObject({
      attachment_kind: 'document',
      attachment_file_id: 'doc1',
      attachment_size: '1234',
      attachment_mime: 'application/pdf',
      attachment_name: 'evil"__x___name.pdf',
    })
    expect(h.fake.callsOf('getFile')).toHaveLength(0) // not downloaded until asked
  })
})

describe('inbound: strangers and pairing', () => {
  test('stranger DM gets a pairing code, nothing reaches Claude', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmText(MALLORY, 'let me in'))

    expect(h.channel()).toHaveLength(0)
    const sends = h.fake.callsOf('sendMessage')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.chat_id).toBe(MALLORY.id)
    const m = /^Pairing required — run in Claude Code:\n\n\/telegram:access pair ([0-9a-f]{6})$/.exec(sends[0]!.text)
    expect(m).not.toBeNull()

    const code = m![1]!
    const pending = h.readAccess().pending[code]!
    expect(pending).toMatchObject({ senderId: String(MALLORY.id), chatId: String(MALLORY.id), replies: 1 })
    expect(pending.expiresAt - pending.createdAt).toBe(60 * 60 * 1000)
  })

  test('second message re-sends the same code, third is silent', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmText(MALLORY, '1'))
    await h.receive(dmText(MALLORY, '2'))
    await h.receive(dmText(MALLORY, '3'))
    const texts = h.fake.callsOf('sendMessage').map(p => p.text as string)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toStartWith('Still pending — run in Claude Code:')
    expect(texts[1]!.slice(-6)).toBe(texts[0]!.slice(-6))
  })

  test('pending is capped at 3 senders', async () => {
    h = await createHarness({ access: allowAlice })
    for (const id of [1, 2, 3, 4]) await h.receive(dmText({ id }, 'hi'))
    expect(h.fake.callsOf('sendMessage')).toHaveLength(3)
    expect(Object.keys(h.readAccess().pending)).toHaveLength(3)
  })

  test('allowlist policy drops strangers silently', async () => {
    h = await createHarness({ access: { ...allowAlice, dmPolicy: 'allowlist' } })
    await h.receive(dmText(MALLORY, 'hi'))
    expect(h.fake.calls).toHaveLength(0)
    expect(h.channel()).toHaveLength(0)
  })

  test('static mode downgrades pairing to allowlist and never writes access.json', async () => {
    h = await createHarness({ access: allowAlice, isStatic: true })
    const before = readFileSync(h.paths.ACCESS_FILE, 'utf8')
    await h.receive(dmText(MALLORY, 'hi'))
    expect(h.fake.calls).toHaveLength(0)
    expect(readFileSync(h.paths.ACCESS_FILE, 'utf8')).toBe(before)
    expect(h.logs.join('')).toContain('static mode — dmPolicy "pairing" downgraded to "allowlist"')
  })

  test('corrupt access.json is moved aside and treated as default', async () => {
    h = await createHarness()
    await Bun.write(h.paths.ACCESS_FILE, '{not json')
    await h.receive(dmText(MALLORY, 'hi'))
    expect(h.logs.join('')).toContain('access.json is corrupt, moved aside')
    expect(h.fake.lastCall('sendMessage')!.text).toStartWith('Pairing required')
  })
})

describe('inbound: groups', () => {
  const GROUP = -100123

  test('unknown group is dropped', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(groupText(GROUP, ALICE, 'hi @herdr_test_bot'))
    expect(h.channel()).toHaveLength(0)
  })

  test('configured group requires a mention by default', async () => {
    h = await createHarness({ access: { ...allowAlice, groups: { [String(GROUP)]: { requireMention: true, allowFrom: [] } } } })
    await h.receive(groupText(GROUP, ALICE, 'no mention'))
    expect(h.channel()).toHaveLength(0)
    await h.receive(groupText(GROUP, ALICE, 'hey @herdr_test_bot do it', {
      entities: [{ type: 'mention', offset: 4, length: 15 }],
    }))
    expect(h.channel()).toHaveLength(1)
    expect(h.channel()[0]!.meta.chat_id).toBe(String(GROUP))
  })
})

describe('inbound: commands', () => {
  // DEMO-601: a paired user's /status now reports the coordinator pane
  // (test/commands.test.ts); strangers keep the pairing-state reply.
  test('/status for an unpaired stranger', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmText(MALLORY, '/status'))
    expect(h.fake.lastCall('sendMessage')!.text).toBe('Not paired. Send me a message to get a pairing code.')
    expect(h.channel()).toHaveLength(0)
  })

  test('/start in pairing mode answers strangers without creating a code', async () => {
    h = await createHarness({ access: allowAlice })
    await h.receive(dmText(MALLORY, '/start'))
    expect(h.fake.lastCall('sendMessage')!.text).toStartWith('This bot bridges Telegram to a Claude Code session.')
    expect(existsSync(h.paths.ACCESS_FILE) && Object.keys(h.readAccess().pending)).toEqual([])
  })

  test('/help is silent for strangers under allowlist policy', async () => {
    h = await createHarness({ access: { ...allowAlice, dmPolicy: 'allowlist' } })
    await h.receive(dmText(MALLORY, '/help'))
    expect(h.fake.calls).toHaveLength(0)
  })
})
