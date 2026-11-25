/**
 * One isolated plugin per test: own temp state dir, own FakeTelegram, and a
 * real MCP Client connected over an in-memory transport (so tool calls and
 * channel notifications go through the actual MCP protocol, like Claude Code).
 *
 *   const h = await createHarness({ access: { allowFrom: [String(ALICE.id)] } })
 *   await h.receive(dmText(ALICE, 'hi'))
 *   expect(h.channel()[0].content).toBe('hi')
 *   await h.callTool('reply', { chat_id: String(ALICE.id), text: 'yo' })
 *   expect(h.fake.lastCall('sendMessage')).toMatchObject({ text: 'yo' })
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Update } from 'grammy/types'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { defaultAccess, type Access } from '../src/access.ts'
import { resolvePaths, type Paths } from '../src/config.ts'
import type { PluginContext } from '../src/context.ts'
import { createPlugin } from '../src/plugin.ts'
import { FakeTelegram } from './fakeTelegram.ts'

export const ALICE = { id: 111111111, username: 'alice' } // allowlisted in most tests
export const MALLORY = { id: 999999999, username: 'mallory' } // stranger

export type Notification = { method: string; params?: Record<string, any> }

export type Harness = {
  fake: FakeTelegram
  pc: PluginContext
  client: Client
  paths: Paths
  logs: string[]
  notifications: Notification[]
  /** Deliver one inbound update and let fire-and-forget work settle. */
  receive(update: Update): Promise<void>
  /** params of every notifications/claude/channel received so far. */
  channel(): Array<{ content: string; meta: Record<string, string> }>
  /** params of every notifications/claude/channel/permission received so far. */
  permissions(): Array<{ request_id: string; behavior: string }>
  callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>
  readAccess(): Access
  settle(): Promise<void>
  close(): Promise<void>
}

export async function createHarness(opts: {
  access?: Partial<Access>
  isStatic?: boolean
  // --- DEMO-597 --- reuse another harness's state dir to simulate a plugin restart
  stateDir?: string
} = {}): Promise<Harness> {
  const root = process.env.TELEGRAM_STATE_DIR
  if (process.env.TELEGRAM_TEST_PRELOADED !== '1' || !root) {
    throw new Error('test preload missing — run `bun test` from plugins/telegram (bunfig.toml loads test/preload.ts)')
  }
  const paths = resolvePaths({ TELEGRAM_STATE_DIR: opts.stateDir ?? mkdtempSync(join(root, 'h-')) })
  if (opts.access) {
    writeFileSync(paths.ACCESS_FILE, JSON.stringify({ ...defaultAccess(), ...opts.access }, null, 2))
  }

  const fake = new FakeTelegram()
  const logs: string[] = []
  const pc = createPlugin({
    token: fake.token,
    paths,
    isStatic: opts.isStatic ?? false,
    bot: fake.createBot(),
    fetch: fake.fetch,
    log: m => { logs.push(m) },
    botUsername: fake.botInfo.username,
  })

  const notifications: Notification[] = []
  const client = new Client({ name: 'test-host', version: '0.0.0' })
  client.fallbackNotificationHandler = async n => { notifications.push(n as Notification) }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([pc.mcp.connect(serverSide), client.connect(clientSide)])

  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0))
  }

  return {
    fake,
    pc,
    client,
    paths,
    logs,
    notifications,
    async receive(update) {
      await pc.bot.handleUpdate(update)
      await settle()
    },
    channel() {
      return notifications.filter(n => n.method === 'notifications/claude/channel').map(n => n.params as any)
    },
    permissions() {
      return notifications.filter(n => n.method === 'notifications/claude/channel/permission').map(n => n.params as any)
    },
    async callTool(name, args) {
      const res = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }
      return { text: res.content.map(c => c.text).join('\n'), isError: res.isError === true }
    },
    readAccess() {
      return JSON.parse(readFileSync(paths.ACCESS_FILE, 'utf8')) as Access
    },
    settle,
    async close() {
      await client.close()
    },
  }
}
