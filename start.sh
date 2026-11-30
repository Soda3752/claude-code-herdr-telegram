#!/usr/bin/env bash
# 啟動 Herdr 總管：帶 Telegram channel 的 Claude Code，cwd 固定在這個資料夾
# Telegram 外掛在全域設定是停用的（否則每個新 session 都會搶走 bot），只在這裡為總管啟用
#
# 預設載入 repo 內的 fork 版（plugins/telegram）。退回官方版：TELEGRAM_PLUGIN=official ./start.sh
# fork 版用 --mcp-config 註冊成名為 telegram 的 MCP server，不用 --plugin-dir：
# --plugin-dir 會讓外掛自己的 .mcp.json 再起一份 server，兩個程序會互搶 bot。
cd "$(dirname "$0")" || exit 1
REPO="$(pwd)"

if [ "${TELEGRAM_PLUGIN:-fork}" = "official" ]; then
  exec claude \
    --settings '{"enabledPlugins":{"telegram@claude-plugins-official":true}}' \
    --channels plugin:telegram@claude-plugins-official \
    --dangerously-skip-permissions "$@"
fi

# record-master hook 靠這個名稱登記 session，重開機後 restore.sh 才接得回原對話
export HERDR_MASTER_NAME=agents

# 閒置 topic pane 自動休眠的常駐程式（已在跑就會自己結束）。設定：~/.claude/channels/auto-sleep.json
nohup python3 -I "$REPO/tools/auto-sleep/sweeper.py" --loop >/dev/null 2>>"$HOME/.claude/channels/auto-sleep.err" &
disown 2>/dev/null

FORK_MCP=$(cat <<EOF
{"mcpServers":{"telegram":{"command":"bun","args":["run","--cwd","$REPO/plugins/telegram","--shell=bun","--silent","start"]}}}
EOF
)
exec claude \
  --mcp-config "$FORK_MCP" \
  --dangerously-load-development-channels server:telegram \
  --dangerously-skip-permissions "$@"
