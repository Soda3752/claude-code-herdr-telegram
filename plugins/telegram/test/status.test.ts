import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { createHarness, ALICE, MALLORY, type Harness } from './harness.ts'

let h: Harness
let h2: Harness | undefined
afterEach(async () => {
  await h?.close()
  await h2?.close()
  h2 = undefined
})

const CHAT = String(ALICE.id)
const CHAT_B = '222222222'

const GONE = { error_code: 400, description: 'Bad Request: message to edit not found' }
const CANT_EDIT = { error_code: 400, description: "Bad Request: message can't be edited" }
const NOT_MODIFIED = {
  error_code: 400,
  description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
}

async function setup(allow: string[] = [CHAT]) {
  h = await createHarness({ access: { allowFrom: allow } })
  return h
}

function mapFile(hh: Harness) {
  return JSON.parse(readFileSync(join(hh.paths.STATE_DIR, 'status-messages.json'), 'utf8'))
}

describe('status: in-place progress', () => {
  test('first call sends a silent message; second call with the same key edits it', async () => {
    await setup()
    const r1 = await h.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 1/3' })
    const r2 = await h.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 2/3' })

    expect(r1).toEqual({ text: 'sent (id: 5000)', isError: false })
    expect(r2).toEqual({ text: 'edited (id: 5000)', isError: false })
    const sends = h.fake.callsOf('sendMessage')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ chat_id: CHAT, text: '進度 1/3', disable_notification: false })
    expect(h.fake.callsOf('editMessageText')).toEqual([
      expect.objectContaining({ chat_id: CHAT, message_id: 5000, text: '進度 2/3' }),
    ])
  })

  test('different keys each get their own message', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'a', text: 'a1' })
    await h.callTool('status', { chat_id: CHAT, key: 'b', text: 'b1' })
    await h.callTool('status', { chat_id: CHAT, key: 'a', text: 'a2' })
    await h.callTool('status', { chat_id: CHAT, key: 'b', text: 'b2' })

    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['a1', 'b1'])
    expect(h.fake.callsOf('editMessageText').map(p => [p.message_id, p.text])).toEqual([
      [5000, 'a2'],
      [5001, 'b2'],
    ])
  })

  test('the same key in two chats does not interfere', async () => {
    await setup([CHAT, CHAT_B])
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'alice 1' })
    await h.callTool('status', { chat_id: CHAT_B, key: 'k', text: 'b 1' })
    await h.callTool('status', { chat_id: CHAT_B, key: 'k', text: 'b 2' })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'alice 2' })

    expect(h.fake.callsOf('sendMessage').map(p => [p.chat_id, p.text])).toEqual([
      [CHAT, 'alice 1'],
      [CHAT_B, 'b 1'],
    ])
    expect(h.fake.callsOf('editMessageText').map(p => [p.chat_id, p.message_id, p.text])).toEqual([
      [CHAT_B, 5001, 'b 2'],
      [CHAT, 5000, 'alice 2'],
    ])

    // final in one chat leaves the other chat's mapping alone
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'alice done', final: true })
    await h.callTool('status', { chat_id: CHAT_B, key: 'k', text: 'b 3' })
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ chat_id: CHAT_B, message_id: 5001, text: 'b 3' })
  })

  test('concurrent first calls for one key send once and edit once', async () => {
    await setup()
    await Promise.all([
      h.callTool('status', { chat_id: CHAT, key: 'k', text: 'one' }),
      h.callTool('status', { chat_id: CHAT, key: 'k', text: 'two' }),
    ])
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    expect(h.fake.callsOf('editMessageText')).toHaveLength(1)
  })
})

describe('status: final', () => {
  test('final sends a new ringing message, then deletes the progress message', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: '進度 2/3' })
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: '✅ 完成', final: true })

    expect(res).toEqual({ text: 'final sent (id: 5001)', isError: false })
    const sends = h.fake.callsOf('sendMessage')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ chat_id: CHAT, text: '✅ 完成', disable_notification: false })
    expect(h.fake.callsOf('deleteMessage')).toEqual([{ chat_id: CHAT, message_id: 5000 }])
    // send happens before delete
    const order = h.fake.calls.map(c => c.method).filter(m => m === 'sendMessage' || m === 'deleteMessage')
    expect(order).toEqual(['sendMessage', 'sendMessage', 'deleteMessage'])
    expect(mapFile(h).chats).toEqual({})
  })

  test('after final the same key starts a fresh progress message', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'next round' })

    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['p1', 'done', 'next round'])
    expect(h.fake.callsOf('editMessageText')).toHaveLength(0)
  })

  test('progress and final sends both ring', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'a', text: 'done a', final: true })
    await h.callTool('status', { chat_id: CHAT, key: 'c', text: 'progress c' })

    expect(h.fake.callsOf('sendMessage').map(p => p.disable_notification)).toEqual([false, false])
  })

  test('final with no earlier progress message just sends', async () => {
    await setup()
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })
    expect(res.isError).toBe(false)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    expect(h.fake.callsOf('deleteMessage')).toHaveLength(0)
  })

  test('a failed delete is only logged; the call still succeeds and the mapping is cleared', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' })
    h.fake.failNext('deleteMessage', { error_code: 400, description: "Bad Request: message can't be deleted" })
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })

    expect(res).toEqual({ text: 'final sent (id: 5001)', isError: false })
    expect(h.logs.join('')).toContain("could not delete progress message 5000")
    expect(mapFile(h).chats).toEqual({})
  })

  test('a failed final send keeps the progress message and its mapping', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' })
    h.fake.failNext('sendMessage', 'timeout') // DEMO-598: network errors are queued now; timeout still fails
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })

    expect(res.isError).toBe(true)
    expect(h.fake.callsOf('deleteMessage')).toHaveLength(0)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p2' })
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: 'p2' })
  })
})

describe('status: restart', () => {
  test('after a plugin restart the same key still edits the same message', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 1/3' })
    await h.close()

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    const res = await h2.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 2/3' })

    expect(res).toEqual({ text: 'edited (id: 5000)', isError: false })
    expect(h2.fake.callsOf('sendMessage')).toHaveLength(0)
    expect(h2.fake.lastCall('editMessageText')).toMatchObject({ chat_id: CHAT, message_id: 5000, text: '進度 2/3' })
  })

  test('final after a restart deletes the message sent before the restart', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'p1' })
    await h.close()

    h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
    await h2.callTool('status', { chat_id: CHAT, key: 'k', text: 'done', final: true })
    expect(h2.fake.callsOf('deleteMessage')).toEqual([{ chat_id: CHAT, message_id: 5000 }])
  })
})

describe('status: edit failures', () => {
  for (const [name, failure] of [['message to edit not found', GONE], ["message can't be edited", CANT_EDIT]] as const) {
    test(`"${name}" → sends a new message and remaps the key`, async () => {
      await setup()
      await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'a' })
      h.fake.failNext('editMessageText', failure)
      const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b' })

      expect(res).toEqual({ text: 'sent (id: 5001)', isError: false })
      expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['a', 'b'])

      // the next update edits the replacement, not the dead one
      await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'c' })
      expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5001, text: 'c' })
    })
  }

  test('"message is not modified" counts as success and sends nothing new', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'same' })
    h.fake.failNext('editMessageText', NOT_MODIFIED)
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'same' })

    expect(res).toEqual({ text: 'unchanged (id: 5000)', isError: false })
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'later' })
    expect(h.fake.lastCall('editMessageText')).toMatchObject({ message_id: 5000, text: 'later' })
  })

  for (const failure of ['network', 'timeout'] as const) {
    test(`${failure} error on edit returns an error and does not send a new message`, async () => {
      await setup()
      await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'a' })
      h.fake.failNext('editMessageText', failure)
      const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b' })

      expect(res.isError).toBe(true)
      expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
      expect(h.fake.calls.filter(c => c.method === 'editMessageText')).toHaveLength(1) // no retry
      expect(mapFile(h).chats[CHAT].k.message_id).toBe(5000)
    })
  }

  test('an unrecognised API error on edit returns an error and does not send', async () => {
    await setup()
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'a' })
    h.fake.failNext('editMessageText', { error_code: 429, description: 'Too Many Requests: retry after 5' })
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b' })

    expect(res.isError).toBe(true)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
  })
})

describe('status: input', () => {
  test('a chat not on the allowlist is refused and nothing is sent', async () => {
    await setup()
    const res = await h.callTool('status', { chat_id: String(MALLORY.id), key: 'k', text: 'x' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not allowlisted')
    expect(h.fake.calls).toHaveLength(0)
  })

  test('invalid arguments are refused before anything is sent or written', async () => {
    await setup()
    const bad = [
      { chat_id: CHAT, key: '', text: 'x' },
      { chat_id: CHAT, text: 'x' },
      { chat_id: CHAT, key: 'k', text: '' },
      { chat_id: CHAT, key: 'k', text: 'x', final: 'yes' },
    ]
    for (const args of bad) {
      expect((await h.callTool('status', args)).isError).toBe(true)
    }
    expect(h.fake.calls).toHaveLength(0)
    expect(existsSync(join(h.paths.STATE_DIR, 'status-messages.json'))).toBe(false)
  })

  test('null final means "not set"', async () => {
    await setup()
    const res = await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'x', final: null })
    expect(res.isError).toBe(false)
    expect(h.fake.lastCall('sendMessage')).toMatchObject({ disable_notification: false })
  })

  test('text over 4096 characters is truncated with "…", on send and on edit', async () => {
    await setup()
    const long = 'a'.repeat(5000)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: long })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b'.repeat(4097) })

    const sent = h.fake.lastCall('sendMessage')!.text as string
    expect(sent).toHaveLength(4096)
    expect(sent.endsWith('a…')).toBe(true)
    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    const edited = h.fake.lastCall('editMessageText')!.text as string
    expect(edited).toHaveLength(4096)
    expect(edited.endsWith('b…')).toBe(true)
  })

  test('exactly 4096 characters is sent unchanged', async () => {
    await setup()
    const text = 'x'.repeat(4096)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text })
    expect(h.fake.lastCall('sendMessage')!.text).toBe(text)
  })

  test('truncation never splits a surrogate pair', async () => {
    await setup()
    // 4094 'a' + emoji (2 code units) puts the emoji across the cut at 4095
    const text = 'a'.repeat(4094) + '😀'.repeat(5)
    await h.callTool('status', { chat_id: CHAT, key: 'k', text })
    const sent = h.fake.lastCall('sendMessage')!.text as string
    expect(sent).toBe('a'.repeat(4094) + '…')
  })
})
