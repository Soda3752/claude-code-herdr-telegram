---
name: bind-telegram-topic
description: 把目前這個 Herdr workspace（專案）綁上一個同名的 Telegram topic：Herdr 總管的 Telegram 外掛會在這個 workspace 開一隻「專案 Agent」pane，建立同名 topic，Agent 在 topic 發「已綁定」。之後使用者在那個 topic 打字會直接送到專案 Agent，這個專案所有 pane 的 pane-report 回報也先送專案 Agent，由它整理後發到 topic。Use this whenever the user, inside a Herdr pane of some project, wants that project reachable from Telegram, wants a Telegram topic for this project, or wants a project agent to watch the project's panes. Triggers: "綁 telegram topic", "這個專案綁上 topic", "幫這個專案開 telegram topic", "開專案 Agent", "讓我在 telegram 管這個專案", "bind this project to telegram", "create a telegram topic for this workspace". 需要 HERDR_ENV=1，且總管（Agents workspace 的 ./start.sh）正在執行。
---

# 綁定 Telegram topic

在目前的 Herdr pane 執行一行指令即可，其餘由總管的 Telegram 外掛完成。

## 步驟

1. 確認在 Herdr pane 裡：環境變數 `HERDR_PANE_ID` 要有值（例如 `w8D:p1`）。沒有值就停下來，告訴使用者「要在 Herdr 的 pane 裡呼叫」。
   - macOS／Linux：`echo $HERDR_PANE_ID`
   - Windows PowerShell：`echo $env:HERDR_PANE_ID`
2. 執行：

   ```sh
   bun "{{AGENTS_DIR}}/tools/pane-report/pane-report.ts" bind
   ```

   結束碼不是 0 時照 stderr 回報，不要重試超過一次：
   - `3`：不在 Herdr pane，或 herdr 查不到這個 pane
   - `2`：參數錯（`bind` 不收任何參數）
   - `1`：寫不進事件檔
3. 成功後告訴使用者這三件事，然後**回到原本的工作**（這個 pane 不會變成專案 Agent）：
   - topic 名稱就是這個 workspace 的名稱（`herdr workspace list` 裡的 label）。
   - 約 30 秒內，Telegram 會出現同名 topic，專案 Agent 會在裡面發「已綁定」。
   - 之後要回報給使用者，照常用 `pane-report progress／block／complete`。回報會先送專案 Agent，再由它轉到 topic。

## 會發生什麼（給你判斷用，不必轉述）

- 外掛在這個 workspace 名稱底下、agent 最多的那個 workspace 開新 tab `agent`，起一隻 Claude（`--permission-mode auto`），角色寫在它的系統提示裡。
- 已經有活著的專案 Agent 時不會再開，外掛只在 topic 說「已經綁定」。
- 總管自己的 workspace（Agents）不能綁定，`bind` 會變成一般回報送給總管。
- 30 秒後 topic 沒出現時，請使用者查 `~/.claude/channels/telegram/plugin.log`（Windows：`%USERPROFILE%\.claude\channels\telegram\plugin.log`），或在 Agents topic 問總管。
