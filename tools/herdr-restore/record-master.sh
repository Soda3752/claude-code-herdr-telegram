#!/usr/bin/env bash
# record-master：Claude Code 的 SessionStart hook。
# 總管（start.sh 帶 HERDR_MASTER_NAME 起來的 Claude）每次開新 session（啟動、resume、/clear、compact）
# 都把 session_id 與所在 pane 記到 <登記目錄>/<名稱>.json。重開機後 restore.sh 靠它找回要接的對話。
#
# 不是總管（沒有 HERDR_MASTER_NAME）就什麼都不做。永遠 exit 0，不擋 session 啟動。
#
# 環境變數：
#   HERDR_MASTER_NAME      總管名稱（agents／payteam／demoshop），由各自的 start.sh 設定
#   HERDR_MASTER_REGISTRY  登記目錄，預設 ~/.claude/channels/masters

input=$(cat)
[ -n "$HERDR_MASTER_NAME" ] || exit 0

sid=$(jq -r '.session_id // empty' <<<"$input" 2>/dev/null)
[ -n "$sid" ] || exit 0

dir="${HERDR_MASTER_REGISTRY:-$HOME/.claude/channels/masters}"
mkdir -p "$dir" || exit 0

tmp="$dir/.$HERDR_MASTER_NAME.json.tmp"
jq -n \
  --arg name "$HERDR_MASTER_NAME" \
  --arg session_id "$sid" \
  --arg source "$(jq -r '.source // empty' <<<"$input" 2>/dev/null)" \
  --arg cwd "$PWD" \
  --arg pane_id "${HERDR_PANE_ID:-}" \
  --arg workspace_id "${HERDR_WORKSPACE_ID:-}" \
  --arg updated_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{name:$name, session_id:$session_id, source:$source, cwd:$cwd, pane_id:$pane_id, workspace_id:$workspace_id, updated_at:$updated_at}' \
  >"$tmp" 2>/dev/null && mv "$tmp" "$dir/$HERDR_MASTER_NAME.json"

exit 0
