import { afterEach, describe, expect, test } from 'bun:test'
import { InputFile } from 'grammy'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHarness, ALICE, type Harness } from './harness.ts'

let h: Harness
afterEach(async () => { await h?.close() })

const CHAT = String(ALICE.id)
const allowAlice = { allowFrom: [CHAT] }

describe('tools/list', () => {
  test('exposes the four original tools in order', async () => {
    h = await createHarness({ access: allowAlice })
    const { tools } = await h.client.listTools()
    expect(tools.map(t => t.name)).toEqual(['reply', 'react', 'download_attachment', 'edit_message', 'ask', 'status'])  // DEMO-597: ask; DEMO-599: status
    expect(tools[0]!.inputSchema.required).toEqual(['chat_id', 'text'])
  })

  test('unknown tool is an error result', async () => {
    h = await createHarness({ access: allowAlice })
    expect(await h.callTool('nope', {})).toEqual({ text: 'unknown tool: nope', isError: true })
  })
})

describe('reply', () => {
  test('sends one sendMessage with the text and returns its id', async () => {
    h = await createHarness({ access: allowAlice })
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'hello' })
    expect(h.fake.callsOf('sendMessage')).toEqual([{ chat_id: CHAT, text: 'hello', disable_notification: false }])
    expect(res).toEqual({ text: 'sent (id: 5000)', isError: false })
  })

  test('reply_to threads the first chunk only (default replyToMode=first); markdownv2 sets parse_mode', async () => {
    h = await createHarness({ access: { ...allowAlice, textChunkLimit: 5 } })
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'abcdefghij', reply_to: '42', format: 'markdownv2' })
    expect(h.fake.callsOf('sendMessage')).toEqual([
      { chat_id: CHAT, text: 'abcde', reply_parameters: { message_id: 42 }, parse_mode: 'MarkdownV2', disable_notification: false },
      { chat_id: CHAT, text: 'fghij', parse_mode: 'MarkdownV2', disable_notification: false },
    ])
    expect(res.text).toBe('sent 2 parts (ids: 5000, 5001)')
  })

  test('chunkMode=newline splits on paragraph boundaries', async () => {
    h = await createHarness({ access: { ...allowAlice, textChunkLimit: 12, chunkMode: 'newline' } })
    await h.callTool('reply', { chat_id: CHAT, text: 'para one\n\npara two!' })
    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['para one', 'para two!'])
  })

  test('refuses chats that are not allowlisted, without calling Telegram', async () => {
    h = await createHarness({ access: allowAlice })
    const res = await h.callTool('reply', { chat_id: '424242', text: 'x' })
    expect(res).toEqual({ text: 'reply failed: chat 424242 is not allowlisted — add via /telegram:access', isError: true })
    expect(h.fake.calls).toHaveLength(0)
  })

  test('files: images go as sendPhoto, others as sendDocument, after the text', async () => {
    h = await createHarness({ access: allowAlice })
    const dir = join(h.paths.STATE_DIR, '..', 'outbox-' + Date.now())
    mkdirSync(dir)
    const png = join(dir, 'a.PNG'); writeFileSync(png, 'png')
    const txt = join(dir, 'b.txt'); writeFileSync(txt, 'txt')
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'see files', files: [png, txt], reply_to: '7' })

    expect(h.fake.calls.map(c => c.method)).toEqual(['sendMessage', 'sendPhoto', 'sendDocument'])
    const photo = h.fake.lastCall('sendPhoto')!
    expect(photo.photo).toBeInstanceOf(InputFile)
    expect(photo.reply_parameters).toEqual({ message_id: 7 })
    expect(h.fake.lastCall('sendDocument')!.document).toBeInstanceOf(InputFile)
    expect(res.text).toBe('sent 3 parts (ids: 5000, 5001, 5002)')
  })

  test('refuses to send the plugin state dir (e.g. .env), allows inbox', async () => {
    h = await createHarness({ access: allowAlice })
    writeFileSync(join(h.paths.STATE_DIR, '.env'), 'TELEGRAM_BOT_TOKEN=fake')
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'x', files: [h.paths.ENV_FILE] })
    expect(res.isError).toBe(true)
    expect(res.text).toStartWith('reply failed: refusing to send channel state:')
    expect(h.fake.calls).toHaveLength(0)

    mkdirSync(h.paths.INBOX_DIR, { recursive: true })
    const inboxFile = join(h.paths.INBOX_DIR, 'ok.txt'); writeFileSync(inboxFile, 'ok')
    expect((await h.callTool('reply', { chat_id: CHAT, text: 'x', files: [inboxFile] })).isError).toBe(false)
  })

  test('network failure mid-send reports how many chunks got out', async () => {
    h = await createHarness({ access: { ...allowAlice, textChunkLimit: 3 } })
    h.fake.respond('sendMessage', p => ({ message_id: 1, date: 0, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }))
    h.fake.failNext('sendMessage', 'timeout') // DEMO-598: network errors are queued now; timeout still fails
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'abcdef' })
    expect(res).toEqual({
      text: "reply failed: reply failed after 0 of 2 chunk(s) sent: Network request for 'sendMessage' failed!",
      isError: true,
    })
  })

  test('Telegram API errors surface their description (thread not found)', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.failNext('sendMessage', 'thread_not_found')
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'x' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Bad Request: message thread not found')
    expect(h.fake.calls[0]!.outcome).toBe('api_error')
  })
})

describe('react', () => {
  test('calls setMessageReaction with numeric message id and the emoji', async () => {
    h = await createHarness({ access: allowAlice })
    const res = await h.callTool('react', { chat_id: CHAT, message_id: '55', emoji: '👍' })
    expect(h.fake.callsOf('setMessageReaction')).toEqual([
      { chat_id: CHAT, message_id: 55, reaction: [{ type: 'emoji', emoji: '👍' }] },
    ])
    expect(res).toEqual({ text: 'reacted', isError: false })
  })

  test('not allowlisted → error, no call', async () => {
    h = await createHarness({ access: allowAlice })
    expect((await h.callTool('react', { chat_id: '1', message_id: '1', emoji: '👍' })).isError).toBe(true)
    expect(h.fake.calls).toHaveLength(0)
  })
})

describe('edit_message', () => {
  test('calls editMessageText and returns the edited id', async () => {
    h = await createHarness({ access: allowAlice })
    const res = await h.callTool('edit_message', { chat_id: CHAT, message_id: '77', text: 'updated' })
    expect(h.fake.callsOf('editMessageText')).toEqual([{ chat_id: CHAT, message_id: 77, text: 'updated' }])
    expect(res).toEqual({ text: 'edited (id: 77)', isError: false })
  })

  test('markdownv2 sets parse_mode', async () => {
    h = await createHarness({ access: allowAlice })
    await h.callTool('edit_message', { chat_id: CHAT, message_id: '77', text: '*b*', format: 'markdownv2' })
    expect(h.fake.lastCall('editMessageText')).toEqual({ chat_id: CHAT, message_id: 77, text: '*b*', parse_mode: 'MarkdownV2' })
  })

  test('timeout surfaces as a failed tool call', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.failNext('editMessageText', 'timeout')
    const res = await h.callTool('edit_message', { chat_id: CHAT, message_id: '77', text: 'x' })
    expect(res).toEqual({ text: "edit_message failed: Network request for 'editMessageText' failed!", isError: true })
    expect(h.fake.calls[0]!.outcome).toBe('timeout')
  })
})

describe('download_attachment', () => {
  test('getFile → download from the file URL → written into inbox with a safe name', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.addFile('F1', { file_path: 'documents/report.p!d@f', file_unique_id: 'u/n..iq', content: 'PDFBYTES' })
    const res = await h.callTool('download_attachment', { file_id: 'F1' })

    expect(h.fake.callsOf('getFile')).toEqual([{ file_id: 'F1' }])
    expect(h.fake.downloads).toEqual([`https://api.telegram.org/file/bot${h.fake.token}/documents/report.p!d@f`])
    expect(res.isError).toBe(false)
    expect(res.text).toStartWith(h.paths.INBOX_DIR + '/')
    expect(res.text).toEndWith('-uniq.pdf')
    expect(readFileSync(res.text, 'utf8')).toBe('PDFBYTES')
  })

  test('HTTP error from the file server is reported', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.addFile('F2', { file_path: 'x.bin', file_unique_id: 'u', content: '' })
    h.fake.respond('getFile', () => ({ file_id: 'F2', file_unique_id: 'u', file_path: 'missing.bin' }))
    const res = await h.callTool('download_attachment', { file_id: 'F2' })
    expect(res).toEqual({ text: 'download_attachment failed: download failed: HTTP 404', isError: true })
  })

  test('no file_path → expired message', async () => {
    h = await createHarness({ access: allowAlice })
    h.fake.respond('getFile', () => ({ file_id: 'F3', file_unique_id: 'u' }))
    const res = await h.callTool('download_attachment', { file_id: 'F3' })
    expect(res.text).toBe('download_attachment failed: Telegram returned no file_path — file may have expired')
  })
})
