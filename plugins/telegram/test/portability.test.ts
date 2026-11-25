/**
 * 跨平台（macOS／Windows）分支：平台與外部指令都用注入的，不真的起程序。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { isAbsolute, join } from 'path'
import { PANE_REPORT, PANE_REPORT_ARG, rolePrompt } from '../src/agentRole.ts'
import { loadEnvFile } from '../src/config.ts'
import { startCommand, startScriptExists, startScriptName } from '../src/commands/restart.ts'
import { isTelegramServer, processCommandLine } from '../src/processInfo.ts'

describe('啟動腳本依平台選擇', () => {
  test('Windows 用 start.ps1，其他用 start.sh', () => {
    expect(startScriptName('win32')).toBe('start.ps1')
    expect(startScriptName('darwin')).toBe('start.sh')
    expect(startScriptName('linux')).toBe('start.sh')
  })

  test('startScriptExists 依平台找對應檔', () => {
    const dir = mkdtempSync(join(tmpdir(), 'startscript-'))
    writeFileSync(join(dir, 'start.ps1'), '')
    expect(startScriptExists(dir, 'win32')).toBe(true)
    expect(startScriptExists(dir, 'darwin')).toBe(false)
  })

  test('Windows 啟動指令不用 &&，用 powershell -File，路徑含空白也加引號', () => {
    const cmd = startCommand('C:\\Users\\Jane Doe\\herdr-telegram-master\\', 'win32')
    expect(cmd).toBe('powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\Jane Doe\\herdr-telegram-master\\start.ps1"')
    expect(cmd).not.toContain('&&')
  })

  test('macOS 啟動指令維持 cd + ./start.sh', () => {
    expect(startCommand('/opt/a b', 'darwin')).toBe(`cd '/opt/a b' && ./start.sh`)
  })
})

describe('舊 poller 檢查', () => {
  test('macOS 用 ps 取命令列', () => {
    const calls: string[] = []
    const exec = (cmd: string, args: string[]) => { calls.push([cmd, ...args].join(' ')); return 'bun server.ts\n' }
    expect(isTelegramServer(123, 'darwin', exec)).toBe(true)
    expect(calls).toEqual(['ps -p 123 -o args='])
  })

  test('Windows 用 PowerShell Get-CimInstance 取命令列', () => {
    const calls: string[][] = []
    const exec = (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return 'C:\\bun.exe server.ts\r\n' }
    expect(isTelegramServer(4567, 'win32', exec)).toBe(true)
    expect(calls[0]![0]).toBe('powershell')
    expect(calls[0]!.at(-1)).toContain('ProcessId=4567')
  })

  test('別的程序、空輸出、指令失敗都不算', () => {
    expect(isTelegramServer(1, 'darwin', () => 'zsh')).toBe(false)
    expect(processCommandLine(9, 'win32', () => '\r\n')).toBeUndefined()
    expect(isTelegramServer(9, 'win32', () => { throw new Error('no powershell') })).toBe(false)
    expect(processCommandLine(-1, 'darwin', () => 'x')).toBeUndefined()
  })
})

describe('路徑與換行', () => {
  test('PANE_REPORT 是本機絕對路徑，不是 URL pathname', () => {
    expect(isAbsolute(PANE_REPORT)).toBe(true)
    expect(PANE_REPORT).not.toContain('%')
    expect(PANE_REPORT.endsWith(join('tools', 'pane-report', 'pane-report.ts'))).toBe(true)
  })

  test('角色 prompt 裡的 pane-report 路徑有加引號', () => {
    expect(PANE_REPORT_ARG).toBe(`"${PANE_REPORT}"`)
    expect(rolePrompt('demo', 'abcd1234')).toContain(`bun ${PANE_REPORT_ARG} say`)
  })

  test('.env 用 CRLF 存檔（Windows 記事本）時 token 不帶 \\r', () => {
    const dir = mkdtempSync(join(tmpdir(), 'envcrlf-'))
    const file = join(dir, '.env')
    writeFileSync(file, 'TELEGRAM_BOT_TOKEN=123:abc\r\nOTHER=x\r\n')
    const env: NodeJS.ProcessEnv = {}
    loadEnvFile(file, env)
    expect(env.TELEGRAM_BOT_TOKEN).toBe('123:abc')
    expect(env.OTHER).toBe('x')
  })
})
