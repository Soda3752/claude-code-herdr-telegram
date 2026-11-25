#!/usr/bin/env bash
# 桌面雙擊用：開「復原 Herdr 環境」視窗（群組卡片，可單獨復原／重啟總管與 topic pane）。
# 視窗開不起來時退回終端機選單 menu.sh。總管名單讀 ~/.claude/channels/masters.json。
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
DIR="$(cd "$(dirname "$0")" && pwd)"
if command -v uv >/dev/null && uv run --script "$DIR/gui.py"; then
  exit 0
fi
echo "視窗開不起來，改用終端機選單"
"$DIR/menu.sh"
echo
read -r -p "按 Enter 關閉視窗⋯" _
