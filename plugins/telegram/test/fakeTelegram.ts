/**
 * Fake Telegram Bot API for tests. Shared by every ticket — import it, don't
 * copy it.
 *
 * How it plugs in: grammy lets you install an API "transformer" that sees every
 * call (method + payload) before it hits the network. FakeTelegram's
 * transformer never calls through: it records the call and returns a canned
 * result. ctx.reply / ctx.answerCallbackQuery / ctx.editMessageText use ctx.api,
 * which inherits bot.api's transformers, so they are captured too.
 *
 * Failures are produced in exactly the shape grammy produces for real ones:
 *   - 'network'          → HttpError("Network request for '<m>' failed!"), .error = TypeError('fetch failed')
 *   - 'timeout'          → HttpError("Network request for '<m>' failed!"), .error = Error("Request to '<m>' timed out after 500 seconds")
 *   - 'thread_not_found' → GrammyError 400 "Bad Request: message thread not found"
 *   - { error_code, description } → GrammyError with those values
 * The failed call is still recorded (outcome != 'ok'), so "timeout means the
 * message may have been delivered" logic can be asserted.
 */

import { Bot, HttpError } from 'grammy'
import type { UserFromGetMe } from 'grammy/types'

export const FAKE_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '123456789:TEST-FAKE-TOKEN-not-a-real-bot'

export type Failure =
  | 'network'
  | 'timeout'
  | 'thread_not_found'
  | { error_code: number; description: string }

export type ApiCall = {
  method: string
  payload: Record<string, any>
  outcome: 'ok' | 'network' | 'timeout' | 'api_error'
}

export type FakeFile = { file_path?: string; file_unique_id: string; content: Uint8Array | string; file_size?: number }

type Handler = (payload: Record<string, any>) => unknown

// grammy's own transport is node-fetch, not globalThis.fetch. Give the fake
// bot a client.fetch that refuses everything: if the transformer were ever
// bypassed, the test fails loudly instead of reaching api.telegram.org.
const refuseNetwork = (async (url: unknown) => {
  throw new Error(`test guard: grammy tried a real network call: ${String(url)}`)
}) as unknown as typeof fetch

export class FakeTelegram {
  readonly botInfo: UserFromGetMe = {
    id: 7000000001,
    is_bot: true,
    first_name: 'Test Bot',
    username: 'herdr_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as UserFromGetMe

  /** Every API call, in order, including failed ones. */
  readonly calls: ApiCall[] = []
  /** Every file-download URL fetched via `fake.fetch`. */
  readonly downloads: string[] = []

  private nextMessageId = 5000
  private nextThreadId = 900
  private failures = new Map<string, Failure[]>()
  private overrides = new Map<string, Handler>()
  private files = new Map<string, FakeFile>()

  constructor(readonly token: string = FAKE_TOKEN) {}

  /** A grammy Bot wired to this fake. Pass it to createPlugin({ bot }). */
  createBot(): Bot {
    const bot = new Bot(this.token, {
      botInfo: this.botInfo,
      client: { fetch: refuseNetwork as any },
    })
    bot.api.config.use(this.transformer)
    return bot
  }

  /** Make the next `times` calls to `method` fail. */
  failNext(method: string, failure: Failure, times = 1): this {
    const q = this.failures.get(method) ?? []
    for (let i = 0; i < times; i++) q.push(failure)
    this.failures.set(method, q)
    return this
  }

  /** Replace the default result for a method. Return value becomes `result`. */
  respond(method: string, handler: Handler): this {
    this.overrides.set(method, handler)
    return this
  }

  /** Register a file for getFile + download. */
  addFile(file_id: string, file: FakeFile): this {
    this.files.set(file_id, file)
    return this
  }

  /** Successful-or-not calls to one method, payloads only. */
  callsOf(method: string): Record<string, any>[] {
    return this.calls.filter(c => c.method === method).map(c => c.payload)
  }

  lastCall(method: string): Record<string, any> | undefined {
    const all = this.callsOf(method)
    return all[all.length - 1]
  }

  /** Forget recorded calls (keeps files, overrides and queued failures). */
  clearCalls(): void {
    this.calls.length = 0
    this.downloads.length = 0
  }

  /**
   * Stand-in for fetch() on https://api.telegram.org/file/bot<token>/<path>.
   * Pass as createPlugin({ fetch: fake.fetch }). Unknown paths → 404.
   */
  readonly fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    this.downloads.push(url)
    const prefix = `https://api.telegram.org/file/bot${this.token}/`
    if (!url.startsWith(prefix)) return new Response('not found', { status: 404 })
    const path = url.slice(prefix.length)
    for (const f of this.files.values()) {
      if (f.file_path === path) return new Response(f.content, { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  private readonly transformer = async (_prev: unknown, method: string, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, any>
    const queued = this.failures.get(method)
    const failure = queued?.shift()
    if (failure) {
      if (failure === 'network') {
        this.calls.push({ method, payload: p, outcome: 'network' })
        throw new HttpError(`Network request for '${method}' failed!`, new TypeError('fetch failed'))
      }
      if (failure === 'timeout') {
        this.calls.push({ method, payload: p, outcome: 'timeout' })
        throw new HttpError(
          `Network request for '${method}' failed!`,
          new Error(`Request to '${method}' timed out after 500 seconds`),
        )
      }
      this.calls.push({ method, payload: p, outcome: 'api_error' })
      const { error_code, description } = failure === 'thread_not_found'
        ? { error_code: 400, description: 'Bad Request: message thread not found' }
        : failure
      // grammy turns { ok: false } into a GrammyError itself.
      return { ok: false, error_code, description } as any
    }

    this.calls.push({ method, payload: p, outcome: 'ok' })
    const override = this.overrides.get(method)
    if (override) return { ok: true, result: override(p) } as any
    const result = this.defaultResult(method, p)
    if (result instanceof Error) {
      this.calls[this.calls.length - 1]!.outcome = 'api_error'
      return { ok: false, error_code: 400, description: result.message } as any
    }
    return { ok: true, result } as any
  }

  private message(p: Record<string, any>, extra: Record<string, unknown> = {}) {
    return {
      message_id: this.nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: Number(p.chat_id), type: 'private' },
      from: { id: this.botInfo.id, is_bot: true, first_name: this.botInfo.first_name, username: this.botInfo.username },
      ...(p.message_thread_id != null ? { message_thread_id: p.message_thread_id } : {}),
      ...extra,
    }
  }

  private defaultResult(method: string, p: Record<string, any>): unknown {
    switch (method) {
      case 'getMe':
        return this.botInfo
      case 'sendMessage':
        return this.message(p, { text: p.text })
      case 'sendPhoto':
        return this.message(p, { photo: [{ file_id: 'sent-photo', file_unique_id: 'sp', width: 1, height: 1 }] })
      case 'sendDocument':
        return this.message(p, { document: { file_id: 'sent-doc', file_unique_id: 'sd' } })
      case 'editMessageText':
        return { ...this.message(p, { text: p.text }), message_id: Number(p.message_id) }
      case 'getFile': {
        const f = this.files.get(p.file_id)
        if (!f) return new Error('Bad Request: invalid file_id')
        return { file_id: p.file_id, file_unique_id: f.file_unique_id, file_size: f.file_size, file_path: f.file_path }
      }
      case 'createForumTopic':
        return { message_thread_id: this.nextThreadId++, name: p.name, icon_color: 0x6fb9f0 }
      case 'getForumTopicIconStickers':
        return [
          { emoji: '🤖', custom_emoji_id: 'icon-bot' },
          { emoji: '💻', custom_emoji_id: 'icon-laptop' },
          { emoji: '🔥', custom_emoji_id: 'icon-fire' },
        ]
      default:
        // deleteMessage, setMessageReaction, sendChatAction, answerCallbackQuery,
        // setMyCommands, ... all return `true` in the real API.
        return true
    }
  }
}
