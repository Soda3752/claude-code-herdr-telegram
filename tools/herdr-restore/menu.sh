#!/usr/bin/env bash
# menu：桌面「復原 Herdr 環境」的選單。只復原／重啟指定的群組或 topic，不必一次全部重來。
#
# 選單：
#   1. 全部復原（原本的行為：只處理 bot 不在線的總管）
#   2. 復原指定群組總管（只處理 bot 不在線的）
#   3. 強制重啟指定群組總管（bot 在線也重開，接回原對話）
#   4. 重啟 Agents 群組的專案 topic（專案 Agent，走 tools/restart-topic-agents）
#   5. 重啟團隊群組的角色 topic（角色 pane，接回原對話）
#
# 實際復原總管的邏輯在 restore.sh，這支只負責選單與「強制重啟」「角色 pane 重啟」。
#
# 用法：
#   menu.sh [--dry-run]                    互動選單
#   menu.sh [--dry-run] run <動作> [對象]   不問確認直接做（GUI 用）
#     動作：all｜restore <總管>｜force <總管>｜close-master <總管>｜topic <workspace>｜role <pane_id>
#           clear-roles <總管>｜close <pane_id>｜reopen <紀錄 key>｜delete <pane_id｜紀錄 key｜topic:<總管>:<topic>>（見 panes.py）
#   --dry-run  只印出會做什麼，不動任何 pane

set -u
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
RESTORE="$HERE/restore.sh"
TOPIC_RESTART="$REPO/tools/restart-topic-agents/restart.ts"
MASTERS_FILE="${HERDR_MASTERS_FILE:-$HOME/.claude/channels/masters.json}"
REGISTRY="${HERDR_MASTER_REGISTRY:-$HOME/.claude/channels/masters}"
BINDINGS="$HOME/.claude/channels/telegram/topic-bindings.json"

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && { DRY_RUN=1; shift; }
DRY_FLAG=()
[ "$DRY_RUN" = 1 ] && DRY_FLAG=(--dry-run)

say() { printf '%s\n' "$*"; }
log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }

# ---------- 共用 ----------

# 讀使用者輸入的編號（空白或逗號分隔），印出合法的編號，一行一個
read_choices() { # $1 = 最大編號
  local max="$1" raw n
  read -r -p "輸入編號（可多選，用空白分隔；直接 Enter 取消）：" raw
  for n in $(tr ',' ' ' <<<"$raw"); do
    if [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ] && [ "$n" -le "$max" ]; then
      echo "$n"
    else
      say "  忽略不認得的編號：$n" >&2
    fi
  done
}

confirm() { # $1 = 問題
  local a
  read -r -p "$1 [y/N] " a
  [[ "$a" =~ ^[Yy]$ ]]
}

master_names() { jq -r '.masters[].name' "$MASTERS_FILE"; }
master_field() { jq -r --arg n "$1" --arg f "$2" '.masters[] | select(.name == $n) | .[$f] // empty' "$MASTERS_FILE"; }

bot_alive() { # $1 = Telegram 狀態目錄
  local pid
  pid=$(cat "$1/bot.pid" 2>/dev/null) || return 1
  [ -n "$pid" ] && ps -o args= -p "$pid" 2>/dev/null | grep -q 'server.ts'
}

workspace_id_by_label() {
  herdr workspace list 2>/dev/null | jq -r --arg l "$1" '.result.workspaces[] | select(.label == $l) | .workspace_id' | head -1
}

# 停掉 pane 前景的程序（claude 收到 TERM 會存好對話再結束），等回到 shell
stop_foreground() { # $1 = pane_id
  local pane="$1" info shell fg
  info=$(herdr pane process-info --pane "$pane" 2>/dev/null)
  shell=$(jq -r '.result.process_info.shell_pid // empty' <<<"$info")
  fg=$(jq -r '.result.process_info.foreground_process_group_id // empty' <<<"$info")
  { [ -z "$fg" ] || [ "$fg" = "$shell" ]; } && return 0
  log "  停掉 pane $pane 裡的程序（pid ${fg}）"
  kill -TERM -- "-$fg" 2>/dev/null || kill -TERM "$fg" 2>/dev/null
  for _ in $(seq 1 20); do
    sleep 1
    fg=$(herdr pane process-info --pane "$pane" 2>/dev/null | jq -r '.result.process_info.foreground_process_group_id // empty')
    { [ -z "$fg" ] || [ "$fg" = "$shell" ]; } && return 0
  done
  log "  還沒停，強制結束"
  kill -KILL -- "-$fg" 2>/dev/null || kill -KILL "$fg" 2>/dev/null
  sleep 2
}

master_pane() { # $1 = 總管名稱；印出它目前的 pane_id
  local reg="$REGISTRY/$1.json" sid="" reg_pane="" panes
  [ -f "$reg" ] && sid=$(jq -r '.session_id // empty' "$reg") && reg_pane=$(jq -r '.pane_id // empty' "$reg")
  if [ -n "$sid" ]; then
    panes=$(herdr agent list 2>/dev/null | jq -r --arg s "$sid" '.result.agents[] | select(.agent_session.value == $s) | .pane_id')
    if [ -n "$reg_pane" ] && grep -qx "$reg_pane" <<<"$panes"; then echo "$reg_pane"; return; fi
    if [ -n "$panes" ]; then head -1 <<<"$panes"; return; fi
  fi
  [ -n "$reg_pane" ] && herdr pane get "$reg_pane" >/dev/null 2>&1 && echo "$reg_pane"
}

# 列出總管讓使用者挑，印出挑中的名稱
pick_masters() {
  local names=() i=1 n state status
  while IFS= read -r n; do names+=("$n"); done < <(master_names)
  say ""
  for n in "${names[@]}"; do
    state=$(master_field "$n" stateDir)
    bot_alive "$state" && status="🟢 在線" || status="⚪ 離線"
    printf '  %2d. %-12s %-16s @%s  %s\n' "$i" "$n" "$(master_field "$n" workspace)" "$(master_field "$n" bot)" "$status"
    i=$((i + 1))
  done
  for i in $(read_choices "${#names[@]}"); do echo "${names[$((i - 1))]}"; done
}

# ---------- 1. 全部復原（跳過休眠中的總管） ----------

CLOSED_FILE="${HERDR_CLOSED_FILE:-$HOME/.claude/channels/herdr-closed.json}"

unmark_master() { [ "$DRY_RUN" = 1 ] || python3 -I "$HERE/panes.py" unmark-master "$1"; }

restore_all() {
  local skip list
  skip=$(jq -r 'to_entries[] | select(.value.kind == "master") | .value.master' "$CLOSED_FILE" 2>/dev/null)
  [ -n "$skip" ] && log "跳過休眠中的總管：$(tr '\n' ' ' <<<"$skip")（要回來請按它自己的「復原」）"
  list=$(jq -r --arg skip "$skip" '($skip | split("\n")) as $s | .masters[] | select(.name as $n | $s | index($n) | not)
         | [.name, .dir, .workspace, .stateDir] | join("|")' "$MASTERS_FILE")
  HERDR_RESTORE_MASTERS="$list" "$RESTORE" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"}
}

# ---------- 2. 復原指定群組 ----------

restore_selected() {
  local picked=() n
  while IFS= read -r n; do [ -n "$n" ] && picked+=("$n"); done < <(pick_masters)
  [ "${#picked[@]}" = 0 ] && { say "沒有選任何群組"; return; }
  for n in "${picked[@]}"; do unmark_master "$n"; "$RESTORE" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} --only "$n"; done
}

# ---------- 3. 強制重啟總管 ----------

force_restart_masters() {
  local picked=() n pane state
  while IFS= read -r n; do [ -n "$n" ] && picked+=("$n"); done < <(pick_masters)
  [ "${#picked[@]}" = 0 ] && { say "沒有選任何群組"; return; }
  say ""
  say "會重啟：${picked[*]}（接回原對話，重啟中約 1 分鐘收不到 Telegram）"
  [[ " ${picked[*]} " == *" agents "* ]] && say "⚠️ 包含 agents（Herdr 總管本身），重啟期間總管會短暫離線"
  [ "$DRY_RUN" = 1 ] || confirm "確定？" || { say "取消"; return; }
  for n in "${picked[@]}"; do unmark_master "$n"; force_restart_one "$n"; done
}

force_restart_one() { # $1 = 總管名稱
  local n="$1" pane state
  log "▶ 強制重啟 $n"
  state=$(master_field "$n" stateDir)
  [ -z "$state" ] && { log "  ❌ 清單裡沒有總管 $n"; return 1; }
  pane=$(master_pane "$n")
  if [ -n "$pane" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      log "  [空跑] 會停掉 pane $pane 的總管，再交給 restore.sh 接回原對話"
    else
      stop_foreground "$pane"
      for _ in $(seq 1 15); do bot_alive "$state" || break; sleep 1; done
      bot_alive "$state" && log "  ⚠️ bot 還在線，restore.sh 會跳過；請到 pane $pane 看畫面"
    fi
  else
    log "  找不到原 pane，交給 restore.sh 開新 tab"
  fi
  "$RESTORE" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} --only "$n"
}

# 用 pane id 重啟一個角色 pane（GUI 用，不問確認）
restart_role_by_pane() { # $1 = pane_id
  local row name sid
  row=$(herdr agent list 2>/dev/null | jq -r --arg p "$1" '.result.agents[] | select(.pane_id == $p) | [(.name // ""), (.agent_session.value // "")] | join("|")' | head -1)
  [ -z "$row" ] && { log "❌ 找不到 pane $1 裡的 agent"; return 1; }
  IFS='|' read -r name sid <<<"$row"
  log "▶ 重啟角色 pane $1（${name:-無名}）"
  restart_role_pane "$1" "$name" "$sid"
}

# ---------- 4. 重啟專案 topic ----------

restart_project_topics() {
  local topics=() t i=1 sel=()
  while IFS= read -r t; do [ -n "$t" ] && topics+=("$t"); done < <(jq -r '.chats[]? | keys[]' "$BINDINGS" 2>/dev/null)
  [ "${#topics[@]}" = 0 ] && { say "沒有綁定 topic 的專案 Agent"; return; }
  say ""
  for t in "${topics[@]}"; do
    printf '  %2d. %s（pane %s）\n' "$i" "$t" "$(jq -r --arg t "$t" '[.chats[]?[$t]? // empty][0].pane' "$BINDINGS")"
    i=$((i + 1))
  done
  for i in $(read_choices "${#topics[@]}"); do sel+=("${topics[$((i - 1))]}"); done
  [ "${#sel[@]}" = 0 ] && { say "沒有選任何 topic"; return; }
  local only
  only=$(IFS=,; echo "${sel[*]}")
  say "會重啟：$only（舊 pane 先寫交接摘要，接班 pane 接手後才關舊的，每個約 2～12 分鐘）"
  [ "$DRY_RUN" = 1 ] || confirm "確定？" || { say "取消"; return; }
  (cd "$REPO" && bun "$TOPIC_RESTART" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} --only "$only")
}

# ---------- 5. 重啟角色 topic ----------

# 印出團隊角色 pane，每行「pane|agent 名|tab 名|團隊 workspace|狀態|session」
list_role_panes() {
  local agents tabs n label ws mpane
  agents=$(herdr agent list 2>/dev/null)
  while IFS= read -r n; do
    [ "$n" = agents ] && continue   # Agents 群組的 topic 是專案 Agent，用選項 4
    label=$(master_field "$n" workspace)
    ws=$(workspace_id_by_label "$label")
    [ -z "$ws" ] && continue
    mpane=$(master_pane "$n")
    tabs=$(herdr tab list --workspace "$ws" 2>/dev/null)
    jq -r --arg ws "$ws" --arg mp "$mpane" --arg label "$label" --argjson tabs "$tabs" '
      ($tabs.result.tabs | map({(.tab_id): .label}) | add) as $tl
      | .result.agents[]
      | select(.workspace_id == $ws and .pane_id != $mp and .agent == "claude")
      | [.pane_id, (.name // ""), ($tl[.tab_id] // "?"), $label, .agent_status, (.agent_session.value // "")]
      | join("|")' <<<"$agents"
  done < <(master_names)
}

restart_role_pane() { # pane 名稱 session
  local pane="$1" name="$2" sid="$3" info args
  info=$(herdr pane process-info --pane "$pane" 2>/dev/null)
  # 沿用原本的啟動參數（權限模式等），拿掉舊的 --resume／--continue，改接回目前的 session
  args=$(jq -r '
    [.result.process_info.foreground_processes[] | select(.argv0 == "claude" or ((.argv[0] // "") | test("(^|/)claude$")))][0].argv // ["claude"]
    | .[1:]
    | reduce .[] as $a ({out: [], skip: false};
        if .skip then .skip = false
        elif ($a == "--resume" or $a == "-r") then .skip = true
        elif ($a == "--continue" or $a == "-c") then .
        else .out += [$a] end)
    | .out | @sh' <<<"$info")
  [ -n "$sid" ] && args="$args --resume '$sid'"
  if [ "$DRY_RUN" = 1 ]; then
    log "  [空跑] 會停掉 pane $pane，再以 claude $args 接回"
    return
  fi
  stop_foreground "$pane"
  if [ -n "$name" ]; then
    eval "herdr agent start '$name' --kind claude --pane '$pane' --timeout 90000 -- $args" >/dev/null 2>&1 \
      && { log "  ✅ $pane 已接回（agent $name）"; return; }
    log "  agent start 失敗，改直接執行 claude"
  fi
  herdr pane run "$pane" "claude $args" >/dev/null && log "  ✅ $pane 已送出 claude $args，請看畫面確認"
}

restart_role_topics() {
  local rows=() r i=1 pane name tab team status sid sel=()
  while IFS= read -r r; do [ -n "$r" ] && rows+=("$r"); done < <(list_role_panes)
  [ "${#rows[@]}" = 0 ] && { say "沒有找到團隊角色 pane"; return; }
  say ""
  for r in "${rows[@]}"; do
    IFS='|' read -r pane name tab team status sid <<<"$r"
    printf '  %2d. %-14s topic「%s」  %-18s %-8s %s\n' "$i" "$team" "$tab" "${name:-（無名）}" "$status" "$pane"
    i=$((i + 1))
  done
  for i in $(read_choices "${#rows[@]}"); do sel+=("${rows[$((i - 1))]}"); done
  [ "${#sel[@]}" = 0 ] && { say "沒有選任何角色"; return; }
  [ "$DRY_RUN" = 1 ] || confirm "重啟 ${#sel[@]} 個角色 pane（接回原對話）？" || { say "取消"; return; }
  for r in "${sel[@]}"; do
    IFS='|' read -r pane name tab team status sid <<<"$r"
    log "▶ ${team}「${tab}」（$pane）"
    if [ "$status" = working ] && [ "$DRY_RUN" = 0 ]; then
      confirm "  它正在工作，重啟會中斷手上的事。還是要重啟？" || { log "  跳過"; continue; }
    fi
    restart_role_pane "$pane" "$name" "$sid"
  done
}

# ---------- 非互動（GUI 用） ----------

if [ "${1:-}" = run ]; then
  action="${2:-}" target="${3:-}"
  case "$action" in
    all) restore_all ;;
    restore) unmark_master "$target"; "$RESTORE" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} --only "$target" ;;
    force) unmark_master "$target"; force_restart_one "$target" ;;
    topic) (cd "$REPO" && bun "$TOPIC_RESTART" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} --only "$target") ;;
    role) restart_role_by_pane "$target" ;;
    close|reopen|delete|close-master|clear-roles) python3 -I "$HERE/panes.py" "$action" "$target" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"} ;;
    *) say "不認得的動作：$action"; exit 2 ;;
  esac
  exit $?
fi

# ---------- 主選單 ----------

say "=== 復原 Herdr 環境$([ "$DRY_RUN" = 1 ] && echo '（空跑）') ==="
say "  1. 全部復原（只處理 bot 不在線的總管）"
say "  2. 復原指定群組總管"
say "  3. 強制重啟指定群組總管（在線也重開）"
say "  4. 重啟 Agents 群組的專案 topic"
say "  5. 重啟團隊群組的角色 topic"
say "  0. 離開"
read -r -p "選擇：" choice
case "$choice" in
  1) restore_all ;;
  2) restore_selected ;;
  3) force_restart_masters ;;
  4) restart_project_topics ;;
  5) restart_role_topics ;;
  *) say "離開" ;;
esac
