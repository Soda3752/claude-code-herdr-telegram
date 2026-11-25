/**
 * 查某個 pid 的完整命令列，用來確認 bot.pid 指到的真的是舊的 server.ts。
 *
 * macOS／Linux 用 `ps -p <pid> -o args=`。Windows 沒有 ps，`tasklist` 又不給命令列，
 * 所以改用 PowerShell 的 Get-CimInstance Win32_Process 取 CommandLine。
 * platform 與 exec 可注入，測試不必真的起程序。
 */

import { execFileSync } from 'child_process'

export type ExecSync = (cmd: string, args: string[]) => string

const realExec: ExecSync = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })

/** 回傳 pid 的命令列；查不到（程序不存在、指令失敗）回 undefined。 */
export function processCommandLine(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  exec: ExecSync = realExec,
): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const out = platform === 'win32'
      ? exec('powershell', [
          '-NoProfile', '-NonInteractive', '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ])
      : exec('ps', ['-p', String(pid), '-o', 'args='])
    const line = out.trim()
    return line === '' ? undefined : line
  } catch {
    return undefined
  }
}

/** bot.pid 指到的程序是不是這個外掛的 server.ts。 */
export function isTelegramServer(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  exec: ExecSync = realExec,
): boolean {
  return processCommandLine(pid, platform, exec)?.includes('server.ts') ?? false
}
