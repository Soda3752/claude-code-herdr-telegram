#!/bin/sh
# 測試用的假 herdr：只回應 pane-report 會呼叫的三個唯讀 list 指令。
# FAKE_HERDR_FAIL=1 時模擬 herdr 失敗。
if [ -n "$FAKE_HERDR_FAIL" ]; then echo "fake herdr: socket unavailable" >&2; exit 1; fi
case "$*" in
  "workspace list")
    echo '{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[{"workspace_id":"w1A","label":"other"},{"workspace_id":"w2X","label":"my-app"}]}}' ;;
  "pane list --workspace w2X")
    echo '{"id":"cli:pane:list","result":{"type":"pane_list","panes":[{"pane_id":"w2X:pA","tab_id":"w2X:t1"},{"pane_id":"w2X:pB","tab_id":"w2X:t8"}]}}' ;;
  "tab list --workspace w2X")
    echo '{"id":"cli:tab:list","result":{"type":"tab_list","tabs":[{"tab_id":"w2X:t1","label":"1"},{"tab_id":"w2X:t8","label":"2"}]}}' ;;
  *) echo "fake herdr: unexpected args: $*" >&2; exit 2 ;;
esac
