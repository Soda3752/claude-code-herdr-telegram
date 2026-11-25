/**
 * 安裝輔助腳本的單元測試：全部寫在暫存資料夾，不碰真實的 ~/.claude，不打 Telegram。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { detect, format as formatIds } from '../detect-ids.ts'
import { runChecks } from '../doctor.ts'
import { findRepoRoot, parseArgs } from '../lib.ts'
import { fill, leftovers, normalizeDir, render } from '../render.ts'
import { buildAccess, validate, writeConfig } from '../write-config.ts'

const TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghijklmn'
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))

describe('render', () => {
  test('換掉已知佔位符，未知的留著並被找出來', () => {
    const out = fill('a {{AGENTS_DIR}} b {{BOT_USERNAME}} c {{MAIN_CHAT_ID}} d {{NOPE}}', { AGENTS_DIR: '/x', BOT_USERNAME: 'b', MAIN_CHAT_ID: '-1' })
    expect(out).toBe('a /x b b c -1 d {{NOPE}}')
    expect(leftovers(out)).toEqual(['{{NOPE}}'])
  })

  test('路徑一律用 / 分隔', () => {
    expect(normalizeDir('/a/b/../c')).toBe('/a/c')
  })

  test('產出 CLAUDE.md 與 skills，既有同名 skill 移到備份區', () => {
    const root = findRepoRoot(import.meta.dir)
    const out = tmp('render-')
    const skillsOut = join(out, 'skills')
    mkdirSync(join(skillsOut, 'bind-telegram-topic'), { recursive: true })
    writeFileSync(join(skillsOut, 'bind-telegram-topic', 'SKILL.md'), 'old')
    const r = render({
      root,
      vars: { AGENTS_DIR: '/opt/kit', BOT_USERNAME: 'demo_bot', MAIN_CHAT_ID: '-100123' },
      claudeMdOut: join(out, 'CLAUDE.md'),
      skillsOut,
      backupDir: join(out, 'skills-backup'),
    })
    expect(r.leftovers).toEqual([])
    const md = readFileSync(join(out, 'CLAUDE.md'), 'utf8')
    expect(md).toContain('@demo_bot')
    expect(md).toContain('-100123')
    expect(readFileSync(join(skillsOut, 'bind-telegram-topic', 'SKILL.md'), 'utf8')).toContain('"/opt/kit/tools/pane-report/pane-report.ts" bind')
    expect(readFileSync(join(skillsOut, 'restart-herdr-master', 'SKILL.md'), 'utf8')).toContain('@demo_bot')
    expect(existsSync(join(skillsOut, 'herdr-task-split', 'references', 'herdr-runtime.md'))).toBe(true)
    expect(r.backups).toHaveLength(1)
    expect(readFileSync(join(r.backups[0]!, 'SKILL.md'), 'utf8')).toBe('old')
  })
})

describe('write-config', () => {
  test('access.json：群組預設只允許列出的人，--open-group 開放全員', () => {
    expect(buildAccess({ token: TOKEN, userIds: ['42'], groupId: '-1009' }).groups['-1009']).toEqual({ requireMention: true, allowFrom: ['42'], membersCanUseCommands: true })
    expect((buildAccess({ token: TOKEN, userIds: ['42'], groupId: '-1009', openGroup: true }).groups['-1009'] as any).allowFrom).toEqual([])
  })

  test('驗證 token、user_id、群組 id', () => {
    expect(validate({ token: 'bad', userIds: [], groupId: '100' })).toHaveLength(3)
    expect(validate({ token: TOKEN, userIds: ['42'], groupId: '-100' })).toEqual([])
  })

  test('預設不覆寫，--force 時先備份', () => {
    const dir = tmp('cfg-')
    const first = writeConfig(dir, { token: TOKEN, userIds: ['42'] })
    expect(first.written).toHaveLength(2)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`)
    const again = writeConfig(dir, { token: TOKEN, userIds: ['7'] })
    expect(again.skipped).toHaveLength(2)
    writeConfig(dir, { token: TOKEN, userIds: ['7'] }, true)
    expect(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8')).allowFrom).toEqual(['7'])
  })
})

describe('detect-ids', () => {
  const fakeFetch = (routes: Record<string, unknown>) =>
    (async (url: string) => {
      const method = String(url).split('/').at(-1)!
      return new Response(JSON.stringify(routes[method]))
    }) as unknown as typeof fetch

  test('從 getUpdates 收集 user 與群組，沒開 Topics 會警告', async () => {
    const d = await detect(TOKEN, fakeFetch({
      getMe: { ok: true, result: { id: 1, is_bot: true, username: 'demo_bot' } },
      getUpdates: { ok: true, result: [
        { update_id: 1, message: { date: 0, from: { id: 42, first_name: 'Jane' }, chat: { id: 42, type: 'private' } } },
        { update_id: 2, message: { date: 0, from: { id: 42, first_name: 'Jane' }, chat: { id: -1009, type: 'supergroup', title: 'Ops', is_forum: false } } },
      ] },
    }))
    expect(d.users).toEqual([{ id: 42, name: 'Jane' }])
    expect(d.groups).toEqual([{ id: -1009, title: 'Ops', type: 'supergroup', is_forum: false }])
    expect(formatIds(d)).toContain('沒開 Topics')
  })

  test('401 與 409 給可讀的錯誤', async () => {
    await expect(detect(TOKEN, fakeFetch({ getMe: { ok: false, error_code: 401 } }))).rejects.toThrow('token 無效')
    await expect(detect(TOKEN, fakeFetch({ getMe: { ok: true, result: { id: 1 } }, getUpdates: { ok: false, error_code: 409 } }))).rejects.toThrow('409')
  })
})

describe('doctor', () => {
  test('全新環境：列出缺的項目與修法；Windows 給 PowerShell 指令', () => {
    const cdir = tmp('doctor-')
    const checks = runChecks({
      env: { CLAUDE_CONFIG_DIR: cdir },
      platform: 'win32',
      which: () => null,
      version: () => undefined,
      root: findRepoRoot(import.meta.dir),
    })
    const herdr = checks.find(c => c.id === 'cli:herdr')!
    expect(herdr.ok).toBe(false)
    expect(herdr.fix).toContain('install.ps1')
    expect(checks.find(c => c.id === 'telegram:token')!.ok).toBe(false)
    expect(checks.find(c => c.id === 'skill:bind-telegram-topic')!.ok).toBe(false)
  })

  test('官方 telegram 外掛全域啟用時要報錯', () => {
    const cdir = tmp('doctor-')
    writeFileSync(join(cdir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'telegram@claude-plugins-official': true } }))
    const checks = runChecks({ env: { CLAUDE_CONFIG_DIR: cdir }, platform: 'darwin', which: () => '/bin/x', version: () => '1', root: findRepoRoot(import.meta.dir) })
    expect(checks.find(c => c.id === 'telegram:official-disabled')!.ok).toBe(false)
  })
})

describe('parseArgs', () => {
  test('支援 --k v、--k=v、重複值與旗標', () => {
    const { flags, values } = parseArgs(['--user-id', '1', '--user-id=2', '--force', '--token', 't'])
    expect(values.get('user-id')).toEqual(['1', '2'])
    expect(flags.has('force')).toBe(true)
    expect(values.get('token')).toEqual(['t'])
  })
})
