# 啟動 Herdr 總管（Windows 版，等價於 start.sh）：帶 Telegram channel 的 Claude Code，cwd 固定在這個資料夾
# Telegram 外掛在全域設定是停用的（否則每個新 session 都會搶走 bot），只在這裡為總管啟用
#
# 預設載入 repo 內的 fork 版（plugins/telegram）。退回官方版：
#   $env:TELEGRAM_PLUGIN = "official"; .\start.ps1
# fork 版用 --mcp-config 註冊成名為 telegram 的 MCP server，不用 --plugin-dir：
# --plugin-dir 會讓外掛自己的 .mcp.json 再起一份 server，兩個程序會互搶 bot。
#
# 為什麼 JSON 寫成檔案再傳：Windows PowerShell 5.1 把含雙引號的字串傳給外部程式時不會跳脫，
# 直接傳 JSON 字串會被拆壞。--mcp-config 與 --settings 都接受檔案路徑，寫檔最穩。
# 執行原則被擋時：powershell -ExecutionPolicy Bypass -File .\start.ps1

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$Repo = (Get-Location).Path

# PowerShell 5.1 的 Set-Content -Encoding UTF8 會寫 BOM，JSON.parse 讀到 BOM 會失敗，所以用 .NET 寫
function Write-Utf8NoBom([string]$Path) {
  process { [System.IO.File]::WriteAllText($Path, $_, (New-Object System.Text.UTF8Encoding $false)) }
}

$ConfigDir = Join-Path ([System.IO.Path]::GetTempPath()) 'herdr-telegram-master'
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

if ($env:TELEGRAM_PLUGIN -eq 'official') {
  $SettingsFile = Join-Path $ConfigDir 'official-settings.json'
  @{ enabledPlugins = @{ 'telegram@claude-plugins-official' = $true } } |
    ConvertTo-Json -Depth 5 | Write-Utf8NoBom $SettingsFile
  & claude --settings $SettingsFile `
    --channels plugin:telegram@claude-plugins-official `
    --permission-mode auto @args
  exit $LASTEXITCODE
}

$PluginDir = Join-Path $Repo 'plugins\telegram'
$McpFile = Join-Path $ConfigDir 'mcp.json'
# ConvertTo-Json 會正確跳脫路徑裡的反斜線與引號
@{
  mcpServers = @{
    telegram = @{
      command = 'bun'
      args    = @('run', '--cwd', $PluginDir, '--shell=bun', '--silent', 'start')
    }
  }
} | ConvertTo-Json -Depth 6 | Write-Utf8NoBom $McpFile

& claude --mcp-config $McpFile `
  --dangerously-load-development-channels server:telegram `
  --permission-mode auto @args
exit $LASTEXITCODE
