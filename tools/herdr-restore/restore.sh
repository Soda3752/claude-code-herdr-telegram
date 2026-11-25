#!/usr/bin/env bash
# restore：重開機後把 Herdr 環境復原到「所有總管都接上 Telegram」（總管、支付專案、DemoShop、DemoTeam）。
#
# Herdr 重開時會在每個 pane 打 `claude --resume <id>`，對話接得回來，
# 但不會帶 start.sh 的 --mcp-config／channel 參數，總管就收不到 Telegram。
# 這支腳本：
#   1. Herdr 沒在跑就用 iTerm 開起來，等它把 pane 復原
#   2. 對每隻總管：bot 已在線就跳過；否則找到它原本的 pane（靠 record-master.sh 的登記），
#      停掉裡面的普通 claude，改跑 `./start.sh --resume <原 session>`
#   3. 處理開機警告畫面，確認 bot 接上
#
# 用法：restore.sh [--dry-run] [--only <名稱>]
#
# 總管清單讀 ~/.claude/channels/masters.json（唯一來源，由 tools/fleet/fleet.ts 管理）。
#
# 環境變數（測試用）：
#   HERDR_MASTERS_FILE      總管清單路徑，預設 ~/.claude/channels/masters.json
#   HERDR_RESTORE_MASTERS   直接給總管清單，每行「名稱|資料夾|workspace 標籤|Telegram 狀態目錄」，優先於清單檔
#   HERDR_MASTER_REGISTRY   登記目錄，預設 ~/.claude/channels/masters
#   HERDR_RESTORE_BOT_TIMEOUT  等 bot 接上的秒數，預設 90

set -u
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

MASTERS_FILE="${HERDR_MASTERS_FILE:-$HOME/.claude/channels/masters.json}"
if [ -n "${HERDR_RESTORE_MASTERS:-}" ]; then
  MASTERS="$HERDR_RESTORE_MASTERS"
elif ! MASTERS=$(jq -er '.masters[] | [.name, .dir, .workspace, .stateDir] | join("|")' "$MASTERS_FILE" 2>/dev/null); then
  echo "❌ 讀不到總管清單 $MASTERS_FILE（要有 .masters 陣列）"
  exit 1
fi
REGISTRY="${HERDR_MASTER_REGISTRY:-$HOME/.claude/channels/masters}"
BOT_TIMEOUT="${HERDR_RESTORE_BOT_TIMEOUT:-90}"

DRY_RUN=0
ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --only) ONLY="${2:-}"; shift ;;
    *) echo "不認得的參數：$1"; exit 2 ;;
  esac
  shift
done

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
SUMMARY=()

# ---------- Herdr ----------

herdr_running() { herdr status server 2>/dev/null | grep -q 'status: running'; }

ensure_herdr() {
  if herdr_running; then
    log "Herdr 已在執行"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    log "[空跑] Herdr 沒在執行，會用 iTerm 開啟"
    return 1
  fi
  log "Herdr 沒在執行，用 iTerm 開啟⋯"
  osascript >/dev/null <<'OSA'
tell application "iTerm"
  activate
  set w to (create window with default profile)
  tell current session of w to write text "herdr"
end tell
OSA
  for _ in $(seq 1 60); do
    herdr_running && break
    sleep 1
  done
  if ! herdr_running; then
    log "❌ 等了 60 秒 Herdr 還沒起來，請手動在 iTerm 執行 herdr 後再跑一次"
    exit 1
  fi
  # 給 Herdr 時間把每個 pane 的 claude --resume 打進去
  log "Herdr 已啟動，等 pane 復原（20 秒）⋯"
  sleep 20
}

# ---------- 判斷 ----------

bot_alive() { # $1 = Telegram 狀態目錄
  local pid
  pid=$(cat "$1/bot.pid" 2>/dev/null) || return 1
  [ -n "$pid" ] && ps -o args= -p "$pid" 2>/dev/null | grep -q 'server.ts'
}

# 找總管原本的 pane：先比對登記的 session（同 session 多個 pane 時優先登記的 pane_id），
# 再看登記的 pane_id 是否還在。印出 pane_id，找不到印空字串。
find_pane() { # $1 = session_id, $2 = 登記的 pane_id
  local sid="$1" reg_pane="$2" agents panes
  agents=$(herdr agent list 2>/dev/null)
  if [ -n "$sid" ]; then
    panes=$(jq -r --arg s "$sid" '.result.agents[] | select(.agent_session.value == $s) | .pane_id' <<<"$agents")
    if [ -n "$reg_pane" ] && grep -qx "$reg_pane" <<<"$panes"; then echo "$reg_pane"; return; fi
    if [ -n "$panes" ]; then head -1 <<<"$panes"; return; fi
  fi
  if [ -n "$reg_pane" ] && herdr pane get "$reg_pane" >/dev/null 2>&1; then echo "$reg_pane"; return; fi
  echo ""
}

workspace_id_by_label() { # $1 = 標籤
  herdr workspace list 2>/dev/null | jq -r --arg l "$1" '.result.workspaces[] | select(.label == $l) | .workspace_id' | head -1
}

# 停掉 pane 前景的程序（復原出來的普通 claude），等回到 shell
stop_foreground() { # $1 = pane_id
  local pane="$1" info shell fg
  info=$(herdr pane process-info --pane "$pane" 2>/dev/null)
  shell=$(jq -r '.result.process_info.shell_pid // empty' <<<"$info")
  fg=$(jq -r '.result.process_info.foreground_process_group_id // empty' <<<"$info")
  [ -z "$fg" ] || [ "$fg" = "$shell" ] && return 0
  log "  停掉 pane 裡的程序（pid ${fg}）"
  kill -TERM "$fg" 2>/dev/null
  for _ in $(seq 1 15); do
    sleep 1
    fg=$(herdr pane process-info --pane "$pane" 2>/dev/null | jq -r '.result.process_info.foreground_process_group_id // empty')
    [ -z "$fg" ] || [ "$fg" = "$shell" ] && return 0
  done
  log "  還沒停，強制結束"
  kill -KILL "$fg" 2>/dev/null
  sleep 2
}

# 開機警告畫面：
#   - 新資料夾的信任提示：游標預設停在「No, exit」，要先往下移到「Yes, I trust this folder」再按 Enter
#   - development channels 警告：預設選項 1 就是要的，按 Enter
answer_prompts() { # $1 = pane_id
  local pane="$1" screen last=""
  for _ in 1 2 3 4 5 6; do
    sleep 3
    screen=$(herdr pane read "$pane" --source visible 2>/dev/null)
    # 按過之後畫面沒變，代表提示已經處理掉、只是文字還留在畫面上，不再重按
    [ "$screen" = "$last" ] && continue
    if grep -qE '❯ *(No, exit|[0-9]+\. *No)' <<<"$screen" && grep -qi 'trust this folder' <<<"$screen"; then
      log "  信任這個資料夾（↓ Enter）"
      herdr pane send-keys "$pane" down >/dev/null 2>&1
      herdr pane send-keys "$pane" enter >/dev/null 2>&1
      sleep 1
      last=$(herdr pane read "$pane" --source visible 2>/dev/null)
    elif grep -qiE 'local development|trust (this|the) folder|Enter to confirm' <<<"$screen"; then
      log "  回答開機提示（Enter）"
      herdr pane send-keys "$pane" enter >/dev/null 2>&1
      sleep 1
      last=$(herdr pane read "$pane" --source visible 2>/dev/null)
    fi
  done
}

# ---------- 每隻總管 ----------

restore_master() { # 名稱 資料夾 workspace標籤 狀態目錄
  local name="$1" dir="$2" label="$3" state="$4"
  local reg="$REGISTRY/$name.json" sid="" reg_pane="" pane ws cmd
  log "▶ ${name}（${label}）"

  if bot_alive "$state"; then
    log "  bot 已在線，跳過"
    SUMMARY+=("✅ ${name}：已在線，沒動")
    return
  fi

  if [ -f "$reg" ]; then
    sid=$(jq -r '.session_id // empty' "$reg")
    reg_pane=$(jq -r '.pane_id // empty' "$reg")
  fi
  [ -n "$sid" ] && log "  登記的 session：$sid" || log "  沒有登記的 session，會開新對話"

  pane=$(find_pane "$sid" "$reg_pane")
  cmd="cd '$dir' && ./start.sh${sid:+ --resume $sid}"

  if [ "$DRY_RUN" = 1 ]; then
    if [ -n "$pane" ]; then
      log "  [空跑] 會在 pane $pane 停掉現有程序，執行：$cmd"
    else
      log "  [空跑] 找不到原 pane，會在 workspace「${label}」開新 tab，執行：$cmd"
    fi
    SUMMARY+=("🔸 ${name}：空跑，未動作")
    return
  fi

  if [ -n "$pane" ]; then
    log "  找到原 pane：$pane"
    stop_foreground "$pane"
  else
    ws=$(workspace_id_by_label "$label")
    if [ -z "$ws" ]; then
      log "  建立 workspace「${label}」"
      ws=$(herdr workspace create --cwd "$dir" --label "$label" --no-focus | jq -r '.result.workspace.workspace_id // .result.workspace_id // empty')
    fi
    log "  在 workspace $ws 開新 tab"
    pane=$(herdr tab create --workspace "$ws" --cwd "$dir" --label 總管 | jq -r '.. | .pane_id? // empty' | head -1)
    if [ -z "$pane" ]; then
      log "  ❌ 開不出 pane"
      SUMMARY+=("❌ ${name}：開不出 pane，請手動在 $dir 執行 ./start.sh")
      return
    fi
    sleep 2
  fi

  log "  執行：$cmd"
  herdr pane run "$pane" "$cmd" >/dev/null
  answer_prompts "$pane"

  log "  等 bot 接上（最多 ${BOT_TIMEOUT} 秒）⋯"
  for _ in $(seq 1 "$BOT_TIMEOUT"); do
    bot_alive "$state" && break
    sleep 1
  done
  if bot_alive "$state"; then
    SUMMARY+=("✅ ${name}：已接上 Telegram（pane ${pane}）")
  else
    SUMMARY+=("❌ ${name}：bot 沒接上，去 pane $pane 看畫面")
    herdr pane read "$pane" --source visible --lines 15 2>/dev/null | sed 's/^/    │ /'
  fi
}

# ---------- 主流程 ----------

log "=== Herdr 環境復原$([ "$DRY_RUN" = 1 ] && echo '（空跑）') ==="
ensure_herdr || true

while IFS='|' read -r name dir label state; do
  [ -z "$name" ] && continue
  [ -n "$ONLY" ] && [ "$ONLY" != "$name" ] && continue
  restore_master "$name" "$dir" "$label" "$state"
done <<<"$MASTERS"

echo
log "=== 結果 ==="
for line in "${SUMMARY[@]}"; do echo "  $line"; done
