/**
 * The fake itself. Later tickets rely on these failure shapes matching what
 * grammy produces for real failures.
 */

import { describe, expect, test } from 'bun:test'
import { GrammyError, HttpError } from 'grammy'
import { FakeTelegram } from './fakeTelegram.ts'

describe('FakeTelegram', () => {
  test('records calls and hands out increasing message ids', async () => {
    const fake = new FakeTelegram()
    const bot = fake.createBot()
    const a = await bot.api.sendMessage(1, 'a', { message_thread_id: 12 })
    const b = await bot.api.sendMessage(1, 'b')
    expect([a.message_id, b.message_id]).toEqual([5000, 5001])
    expect(a.message_thread_id).toBe(12)
    expect(fake.callsOf('sendMessage')).toEqual([
      { chat_id: 1, text: 'a', message_thread_id: 12 },
      { chat_id: 1, text: 'b' },
    ])
    expect(await bot.api.deleteMessage(1, a.message_id)).toBe(true)
    expect(fake.lastCall('deleteMessage')).toEqual({ chat_id: 1, message_id: 5000 })
  })

  test('network failure is an HttpError, once', async () => {
    const fake = new FakeTelegram().failNext('sendMessage', 'network')
    const bot = fake.createBot()
    const err = await bot.api.sendMessage(1, 'x').catch(e => e)
    expect(err).toBeInstanceOf(HttpError)
    expect(err.message).toBe("Network request for 'sendMessage' failed!")
    expect((await bot.api.sendMessage(1, 'y')).text).toBe('y')
    expect(fake.calls.map(c => c.outcome)).toEqual(['network', 'ok'])
  })

  test('timeout is an HttpError wrapping grammy\'s timeout message', async () => {
    const fake = new FakeTelegram().failNext('editMessageText', 'timeout')
    const err = await fake.createBot().api.editMessageText(1, 2, 'x').catch(e => e)
    expect(err).toBeInstanceOf(HttpError)
    expect(String(err.error.message)).toBe("Request to 'editMessageText' timed out after 500 seconds")
    expect(fake.calls[0]!.outcome).toBe('timeout')
  })

  test('thread not found and custom API errors are GrammyErrors', async () => {
    const fake = new FakeTelegram()
      .failNext('sendMessage', 'thread_not_found')
      .failNext('deleteMessage', { error_code: 400, description: 'Bad Request: message to delete not found' })
    const bot = fake.createBot()
    const e1 = await bot.api.sendMessage(1, 'x', { message_thread_id: 3 }).catch(e => e)
    expect(e1).toBeInstanceOf(GrammyError)
    expect(e1.error_code).toBe(400)
    expect(e1.description).toBe('Bad Request: message thread not found')
    const e2 = await bot.api.deleteMessage(1, 2).catch(e => e)
    expect(e2.description).toBe('Bad Request: message to delete not found')
  })

  test('createForumTopic returns a thread id; getFile unknown id fails', async () => {
    const fake = new FakeTelegram()
    const bot = fake.createBot()
    expect((await bot.api.createForumTopic(1, 'my-app')).message_thread_id).toBe(900)
    expect(await bot.api.getFile('nope').catch(e => e.description)).toBe('Bad Request: invalid file_id')
  })

  test('bypassing the transformer would hit the refusing client.fetch, never the network', async () => {
    const fake = new FakeTelegram()
    const bot = fake.createBot()
    // grammy's raw transport uses clientConfig.fetch; without the transformer
    // that's what would run. Call it directly rather than via grammy so this
    // test itself can never reach the network.
    const guard = (bot as any).clientConfig?.fetch
    expect(typeof guard).toBe('function')
    const err = await guard('https://api.telegram.org/botX/getMe').catch((e: Error) => e)
    expect(String(err)).toContain('test guard: grammy tried a real network call')
  })
})
