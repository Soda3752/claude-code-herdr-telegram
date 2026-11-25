---
name: install-herdr-master
description: 在這台電腦從零安裝 Herdr 總管（Telegram 橋樑）：檢查並引導安裝 herdr／bun／claude／git，裝 herdr 的 Claude hook 與相關 skills，引導使用者用 BotFather 開 bot、建開啟 Topics 的群組，自動抓 user_id 與群組 id，寫好 Telegram 設定，產生 CLAUDE.md，最後在 Herdr 啟動總管並發測試訊息。macOS 與 Windows 都適用。Use this whenever the user, inside this repo, asks to install, set up, or repair the master. Triggers: "幫我安裝", "安裝總管", "開始安裝", "設定這個 repo", "重新設定 telegram", "install", "set this up", "help me install".
---

# 安裝 Herdr 總管

你在 `herdr-telegram-master` repo 的根目錄。照下面 8 步依序做，**一步沒過不要往下**。每步開始前用一句話告訴使用者「第 N 步（共 8 步）：在做什麼」。

需要使用者提供資料或動手的地方（開 bot、建群組、傳訊息），用 AskUserQuestion 問或明確請他做完再回覆，不要猜。

先判斷平台，後面指令照平台選：

- macOS／Linux：shell 是 zsh／bash
- Windows：shell 是 PowerShell。`&&` 在 PowerShell 5 不能用，指令分開跑

下文 `<repo>` 指本 repo 的絕對路徑（用 `pwd` 取得）。

## 第 1 步：檢查必要工具（herdr 一定要先有）

```sh
bun scripts/doctor.ts
```

沒有 bun 時 doctor 跑不起來，先單獨檢查：`bun --version`。

逐一確認 `herdr`、`bun`、`claude`、`git`。缺哪個就給使用者對應的安裝指令，請他裝完回覆你，再重跑檢查：

| 工具 | macOS | Windows（PowerShell） |
| --- | --- | --- |
| herdr | `curl -fsSL https://herdr.dev/install.sh \| sh` 或 `brew install herdr` | `powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 \| iex"` |
| bun | `curl -fsSL https://bun.sh/install \| bash` | `powershell -c "irm bun.sh/install.ps1 \| iex"` |
| claude | `curl -fsSL https://claude.ai/install.sh \| bash` | `irm https://claude.ai/install.ps1 \| iex` |
| git | `xcode-select --install` | `winget install Git.Git` |

- **herdr 沒裝好就停在這一步**，整套系統都建立在 herdr 上。Windows 若被端點防護擋下，請使用者看 https://herdr.dev/docs/windows-beta/ 。
- 裝完新工具後，終端機可能要重開才找得到指令（PATH 更新）。請使用者重開 herdr 再叫你繼續。
- 確認目前在 Herdr 的 pane 裡：環境變數 `HERDR_ENV` 是 `1`（macOS `echo $HERDR_ENV`；Windows `echo $env:HERDR_ENV`）。不是的話，請使用者先開 herdr、在 herdr 裡 `cd <repo>` 再開 claude。

## 第 2 步：安裝 herdr 的 Claude hook

```sh
herdr integration install claude
```

這會在 Claude 設定裡加一個 hook，讓 herdr 知道每個 pane 的 Claude 是 working／idle／blocked。沒有它，總管判斷 pane 狀態會不準。裝完請使用者**重開這個 claude**（hook 只對新 session 生效），重開後說「繼續安裝」，你從第 3 步接著做。

## 第 3 步：安裝相依 skills

1. herdr 官方 skill（教 Claude 操作 herdr）：

   ```sh
   npx skills add herdrdev/herdr -g
   ```

   沒有 npx（沒裝 Node）時，手動複製：

   ```sh
   git clone --depth 1 https://github.com/herdrdev/herdr.git <暫存資料夾>/herdr-src
   ```

   再把 `<暫存資料夾>/herdr-src/skills/herdr` 整個資料夾複製到 `~/.claude/skills/herdr`（Windows：`$env:USERPROFILE\.claude\skills\herdr`）。

2. soda-skills 的 herdr plugin（handoff-to-new-pane、create-herdr-wave-agent；Telegram 的 /handoff 會用到）：

   ```sh
   claude plugin marketplace add Soda3752/skills
   claude plugin install herdr@soda-skills
   ```

## 第 4 步：建立 Telegram bot，寫入 token

請使用者照做（一次講完）：

1. Telegram 搜尋 **@BotFather** → 傳 `/newbot`
2. 取顯示名稱，再取 username（必須以 `bot` 結尾，例如 `jane_master_bot`）
3. BotFather 回傳的 token（像 `123456789:AAH...`）貼給你
4. 再對 BotFather 傳 `/setprivacy` → 選剛建的 bot → `Disable`（讓 bot 在群組看得到訊息）

拿到 token 後先別寫檔，進第 5 步一起寫。**token 是機密**：不要寫進 repo 裡的任何檔案、不要 commit。

## 第 5 步：建群組，抓 id，寫設定

1. 請使用者：
   - 用自己的帳號**私訊**剛建的 bot，傳任意一句話（例如 `hi`）
   - 建一個新群組，把 bot 加進去
   - 群組設定 → 開啟「主題（Topics）」
   - 把 bot 設成**管理員**，並勾選「管理主題（Manage Topics）」權限
   - 在群組裡傳一句 `@<bot username> hi`
2. 抓 id（**這時總管還沒啟動**，所以可以安全地讀 getUpdates）：

   ```sh
   bun scripts/detect-ids.ts --token <token>
   ```

   輸出會列出 bot username、傳過訊息的人的 user_id、群組的 chat_id。
   - 群組顯示「沒開 Topics」→ 請使用者開好後在群組再傳一句，重跑。
   - 群組 id 從 `-100` 開頭；開 Topics 後 id 可能改變，以最新一次輸出為準。
   - 列表空的 → 請使用者再傳一次訊息後重跑。
3. 跟使用者確認哪個 user_id 是他本人（可以有多人），以及要用哪個群組。再問一題：群組裡其他成員能不能下指令？
   1. 只有我（推薦）
   2. 群組所有成員都可以
4. 寫設定：

   ```sh
   bun scripts/write-config.ts --token <token> --user-id <id> --group-id <群組 id>
   ```

   選「所有成員都可以」就加 `--open-group`。輸出說「已存在，沒有覆寫」時，代表這台之前裝過，問使用者要不要加 `--force` 覆寫（舊檔會自動備份）。

## 第 6 步：產生 CLAUDE.md 與安裝本 repo 的 skills

```sh
bun scripts/render.ts --bot-username <bot username，不含 @> --chat-id <群組 id>
```

會做兩件事：
- 用 `CLAUDE.template.md` 產生 `<repo>/CLAUDE.md`（總管的角色說明）
- 把 `skills/` 底下的 skill（bind-telegram-topic、restart-herdr-master、herdr-task-split）填好路徑後裝到 `~/.claude/skills/`。已有同名 skill 會先備份到 `~/.claude/skills-backup/`

輸出有「還有沒替換的佔位符」就停下來回報，不要往下。

## 第 7 步：確認官方 telegram 外掛沒有全域啟用

```sh
bun scripts/doctor.ts
```

這時應該全部必要項目通過。特別看 `telegram:official-disabled`：官方 telegram 外掛如果在全域啟用，每個新開的 claude 都會去搶 bot，總管會收不到訊息。沒過就照 doctor 給的修法，把 `~/.claude/settings.json` 裡 `enabledPlugins["telegram@claude-plugins-official"]` 改成 `false`（改之前先給使用者看要改哪一行，取得同意）。

## 第 8 步：在 Herdr 啟動總管

總管必須跑在 **label 叫 `Agents` 的 workspace**（bind-telegram-topic 靠這個名字認出總管、不讓它被綁定）。

1. 找或建 workspace：

   ```sh
   herdr workspace list
   ```

   有 label `Agents` 的就用它的 id：`herdr tab create --workspace <id> --cwd "<repo>" --label master --no-focus`；沒有就 `herdr workspace create --cwd "<repo>" --label Agents --no-focus`。從回傳 JSON 取新 pane 的 pane_id。

2. 在新 pane 跑啟動腳本：

   | 平台 | 指令 |
   | --- | --- |
   | macOS／Linux | `herdr pane run <pane_id> "./start.sh"` |
   | Windows | `herdr pane run <pane_id> "powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1"` |

3. 處理開機提示：

   ```sh
   herdr pane wait-output <pane_id> --regex "(?i)development|channels|trust" --timeout 30000
   herdr pane read <pane_id> --lines 30
   ```

   出現 `--dangerously-load-development-channels` 警告或資料夾信任提示時，預設選項是 1，送 `herdr pane send-keys <pane_id> enter`。最多處理兩個提示；畫面看不懂就把畫面內容給使用者看，不要亂按。

4. 等它就緒後檢查外掛有沒有接上 bot：`<STATE_DIR>/bot.pid` 存在、`plugin.log` 最後幾行沒有錯誤（STATE_DIR 預設 `~/.claude/channels/telegram`，Windows `$env:USERPROFILE\.claude\channels\telegram`）。

5. 請使用者在 Telegram 私訊 bot 傳「你好」，總管應該回覆。再請他在群組 `@bot` 說一句話確認群組也通。

## 收尾回報

用一張表告訴使用者：

| 項目 | 結果 |
| --- | --- |
| herdr／bun／claude／git | 版本 |
| bot | @username |
| 主群組 | 名稱與 chat_id |
| 總管位置 | workspace Agents、tab master、pane_id |
| 測試訊息 | 有回／沒回 |

再給三個日常用法：

1. 總管被關掉 → 在任何 herdr 裡的 claude 說「重開總管」
2. 讓某個專案能從 Telegram 管 → 在那個專案的 claude 說「綁 telegram topic」
3. 外掛更新後 → 在 Telegram 對總管說「重啟所有 topic 的專案 Agent」

## 出錯時

| 症狀 | 原因與處理 |
| --- | --- |
| detect-ids 回 409 Conflict | 總管或其他程式正在用這個 bot 收訊息。先關掉總管再跑 |
| detect-ids 回 401 | token 錯，請使用者回 BotFather 用 `/token` 重新取得 |
| 總管起來了但 Telegram 沒回 | 看 `plugin.log`；確認 access.json 的 allowFrom 有使用者的 user_id；確認官方外掛沒有全域啟用 |
| 群組裡沒反應 | bot 不是管理員、privacy 沒關、或主頻道訊息沒有 @bot |
| topic 建不出來 | 群組沒開 Topics，或 bot 沒有「管理主題」權限 |
| Windows 上 start.ps1 被擋 | 用 `powershell -ExecutionPolicy Bypass -File .\start.ps1` 執行 |
