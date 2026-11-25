---
name: restart-herdr-master
description: 總管（Herdr 總管、Telegram 橋樑，在 Agents workspace 跑 start.sh／start.ps1 的那隻 Claude）被不小心關掉時，從任何專案的 Claude pane 一句話把它重開：在 Agents workspace 開新 tab、跑啟動腳本、處理開機警告畫面、確認 Telegram 外掛接上 bot。總管其實還活著時，先問使用者要不要關掉舊的再開新的。Use this whenever the user says the master/總管 pane was closed, Telegram bot stopped answering, or asks to start/restart the 總管 from another pane. Triggers: "重開總管", "總管被我關掉了", "幫我開總管", "啟動總管", "Telegram 沒反應幫我重開", "restart the herdr master", "bring the telegram master back up". 需要 HERDR_ENV=1。
---

# 重開總管

總管 = 在 `{{AGENTS_DIR}}` 跑啟動腳本（macOS／Linux：`./start.sh`；Windows：`start.ps1`）的 Claude，它載入 Telegram 外掛，是 @{{BOT_USERNAME}} 唯一的 poller。這支 skill 在**別的** pane 執行，負責把它重開。

固定值：

| 名稱 | macOS／Linux | Windows |
| --- | --- | --- |
| AGENTS_DIR | `{{AGENTS_DIR}}` | 同左 |
| TG_DIR | `~/.claude/channels/telegram` | `$env:USERPROFILE\.claude\channels\telegram` |
| 啟動指令 | `cd "{{AGENTS_DIR}}" && ./start.sh` | `powershell -NoProfile -ExecutionPolicy Bypass -File "{{AGENTS_DIR}}/start.ps1"` |

新總管一律**全新開始**（不帶 `--continue`／`--resume`），脈絡靠記憶檔與 CLAUDE.md。

## 步驟

### 1. 確認在 Herdr 裡

環境變數 `HERDR_ENV` 要是 `1`（macOS：`echo $HERDR_ENV`；Windows：`echo $env:HERDR_ENV`）。不是就停下來，告訴使用者「要在 Herdr 的 pane 裡呼叫」，並附手動做法（見文末）。

### 2. 檢查總管是不是其實還活著

兩個訊號都查：

```sh
# macOS／Linux
kill -0 "$(cat ~/.claude/channels/telegram/bot.pid 2>/dev/null)" 2>/dev/null && echo "bot 活著"
```

```powershell
# Windows
$p = Get-Content "$env:USERPROFILE\.claude\channels\telegram\bot.pid" -ErrorAction SilentlyContinue
if ($p -and (Get-Process -Id $p -ErrorAction SilentlyContinue)) { "bot 活著" }
```

```sh
herdr agent list   # 找 cwd 等於 AGENTS_DIR 的 claude pane
```

- **兩個都沒有** → 總管確實不在，跳到步驟 3。
- **任一個有** → 總管可能還在。用 AskUserQuestion 問使用者（附上找到的 pane_id 與 agent_status）：
  1. 不用重開，總管還在（推薦）
  2. 關掉舊的，開新的
  - 選 1：告訴使用者總管的位置（workspace Agents + pane_id），結束。
  - 選 2：`herdr pane close <舊總管 pane_id>`；bot.pid 的程序若還活著就結束它（macOS：`kill <pid>`；Windows：`Stop-Process -Id <pid>`）。確認程序已不在才進步驟 3。

**為什麼一定要先查：** 新總管一啟動，外掛就會接走 bot。兩隻總管同時存在時，舊的那隻會悄悄收不到 Telegram，使用者不會察覺。

### 3. 找或建 Agents workspace，開新 tab

```sh
herdr workspace list   # 找 label == "Agents" 的 workspace_id
```

- 找到 → `herdr tab create --workspace <id> --cwd "{{AGENTS_DIR}}" --label master --no-focus`
- 找不到 → `herdr workspace create --cwd "{{AGENTS_DIR}}" --label Agents --no-focus`

從回傳 JSON 取新 pane 的 pane_id；拿不到就 `herdr pane list --workspace <id>` 找新出現的那個。

### 4. 跑啟動腳本並處理警告畫面

```sh
herdr pane run <pane_id> "<上表的啟動指令>"
herdr pane wait-output <pane_id> --regex "(?i)development|channels|trust" --timeout 30000
herdr pane read <pane_id> --lines 30
```

畫面若是 `--dangerously-load-development-channels` 的警告（或資料夾信任提示），預設選項是 1，送 `herdr pane send-keys <pane_id> enter`。送完再讀一次畫面，有第二個提示就照同樣方式處理，最多兩次。畫面看不懂時不要亂按，把畫面內容回報給使用者。

### 5. 確認外掛接上 bot

```sh
herdr agent wait <pane_id> --until idle --timeout 60000
```

再用步驟 2 的方式確認 `bot.pid` 的程序活著，並看 `plugin.log` 最後 20 行（macOS：`tail -20 ~/.claude/channels/telegram/plugin.log`；Windows：`Get-Content "$env:USERPROFILE\.claude\channels\telegram\plugin.log" -Tail 20`）。程序活著、log 沒有新的錯誤，才算成功。

### 6. 回報

告訴使用者：

- 新總管位置：Agents workspace、tab `master`、pane_id。
- 下一步：到 Telegram 的 Agents topic 傳一句話，有回就代表恢復了。

這支 skill **不**替總管發 Telegram 訊息，也不送任何 prompt 進新總管——它是全新開始，等使用者自己開口。

## 手動做法（skill 不能用時）

1. 在 Herdr 的 Agents workspace 開一個新 pane
2. 輸入上表的啟動指令
3. 警告畫面按 Enter（選 1）
4. 到 Telegram 的 Agents topic 傳一句話確認

## 地雷

- 只能用啟動腳本啟動。直接打 `claude` 不會載入 Telegram 外掛。
- 不要在總管 pane 裡執行這支 skill（總管自己的重啟走 `herdr:handoff-to-new-pane` 或 Telegram 的 /restart）。判斷方式：`HERDR_PANE_ID` 等於 `herdr agent list` 裡 cwd 為 AGENTS_DIR 的那個 pane。
