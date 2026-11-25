# Telegram（Herdr 總管 fork 版）

> **Fork 來源**：官方 `claude-plugins-official/telegram` **0.0.7**（本機路徑 `~/.claude/plugins/cache/claude-plugins-official/telegram/0.0.7`），授權 Apache-2.0，原 `LICENSE` 保留在本目錄。
> 官方之後的更新**不會自動合併**，要手動搬。
> 本段以下的 "Telegram" 原文是官方 README，保留供參考；fork 專屬的說明都在本段。

## 這個 fork 改了什麼

行為與官方 0.0.7 相同。只改程式形狀，讓後續票可以平行修改：

| 檔案 | 負責 |
|---|---|
| `server.ts` | 只剩 `main()`：讀 `.env`、接管 `bot.pid`、signal handler、stdio transport、polling。**只在它是進入點時執行**，被 import 不會有任何副作用 |
| `src/plugin.ts` | `createPlugin()`：把下面各模組組起來，沒有程序層級的副作用 |
| `src/config.ts` | 狀態路徑（`resolvePaths`）、`.env` 載入、上限常數 |
| `src/access.ts` | 存取控制：access.json、配對、允許名單、群組 mention、對外送出前的檢查 |
| `src/telegram.ts` | Telegram 網路層：建 bot、訊息切段、檔案網址、polling 重試迴圈 |
| `src/inbound.ts` | 入站處理：`/start`、`/help`、`/status`，各類訊息 → channel 通知 |
| `src/permissions.ts` | 權限中繼：permission_request 按鈕、按鈕回呼、「yes xxxxx」文字回覆 |
| `src/approvals.ts` | 配對核准後送「Paired!」 |
| `src/mcp.ts` | MCP server 與給 Claude 的 instructions |
| `src/tools/*.ts` | 一個工具一個檔：`reply`、`react`、`download_attachment`、`edit_message`。新增工具：加一個檔，在 `src/tools/index.ts` 的 `TOOLS` 加一行 |
| `test/` | 測試與共用測試工具，說明見 [`test/README.md`](./test/README.md) |

## 測試

```bash
cd plugins/telegram
bun test
```

標準入口是 `plugins/telegram/` 目錄內。不要在 repo 根目錄跑，preload 不會載入。

## 名稱

`.claude-plugin/plugin.json` 的 `name` 從 `telegram` 改成 **`herdr-telegram`**，避免與已安裝的官方版同名衝突。影響：

- skill 的呼叫名稱變成 `/herdr-telegram:access`、`/herdr-telegram:configure`。skill 內文與錯誤訊息仍寫 `/telegram:access`（行為與官方一致，沒改字串）。
- `.mcp.json` 裡的 MCP server 名稱仍是 `telegram`，所以 channel 通知仍是 `<channel source="telegram" …>`。
- 狀態目錄不變，仍是 `~/.claude/channels/telegram/`（與官方版共用 access.json、`.env`、`bot.pid`）。所以**官方版與 fork 版絕不能同時載入**：後啟動的會殺掉先啟動的。

## 切換到 fork 版的方式（未實測）

**這張票沒有改 `start.sh`、沒有實際啟動過 fork 版。** 下面是草案，由使用者決定切換時實測。

目前的 `start.sh`：

```bash
exec claude --channels plugin:telegram@claude-plugins-official --permission-mode auto "$@"
```

草案 A（先試）：用開發用 channel 參數載入 fork 版的 MCP server

```bash
exec claude \
  --plugin-dir "$(pwd)/plugins/telegram" \
  --dangerously-load-development-channels server:telegram \
  --permission-mode auto "$@"
```

草案 B（若 A 的 server 名稱對不上）：改用 plugin 形式的名稱

```bash
exec claude \
  --plugin-dir "$(pwd)/plugins/telegram" \
  --dangerously-load-development-channels plugin:herdr-telegram@<marketplace> \
  --permission-mode auto "$@"
```

已知與未知：

| 項目 | 狀態 | 來源 |
|---|---|---|
| `--plugin-dir <path>` 存在 | 已確認 | `claude --help` |
| `--channels` 能否接受 `--plugin-dir` 載入的 fork 版 | **未實測**，由使用者決定切換時實測 | 文件只寫 `plugin:<name>@<marketplace>`，且 `--channels` 只收 allowlist 內的外掛（預設只有 `claude-plugins-official`），推測不行 |
| `--dangerously-load-development-channels` | 未實測 | 文件 channels-reference；不在 `claude --help` 裡；只在互動模式有效；啟動時有全螢幕警告要選「I am using this for local development」 |
| fork 版 MCP server 在 channel 參數裡該寫 `server:telegram` 還是其他 scoped 名稱 | **未知** | 文件沒寫。切換時先用 `/mcp` 看實際名稱 |
| 官方版要保持停用 | 必須 | 兩者共用 `bot.pid`，同時載入會互殺 |

切換時的檢查順序：

1. 確認官方版沒被任何設定啟用（全域設定維持停用）。
2. 改 `start.sh` 成草案 A，啟動後在總管 session 裡用 `/mcp` 看 server 名稱。
3. `ps -p $(cat ~/.claude/channels/telegram/bot.pid) -o args=` 應該顯示 fork 目錄下的 `server.ts`，不是 `plugins/cache` 裡的。
4. fork 版只能由總管載入：不要裝成全域啟用，wave 的實作 pane 不能加 `--plugin-dir` 指向它。

參考文件：<https://code.claude.com/docs/en/channels>、<https://code.claude.com/docs/en/channels-reference>

---

# Telegram

Connect a Telegram bot to your Claude Code with an MCP server.

The MCP server logs into Telegram as a bot and provides tools to Claude to reply, react, or edit messages. When you message the bot, the server forwards the message to your Claude Code session.

## Prerequisites

- [Bun](https://bun.sh) — the MCP server runs on Bun. Install with `curl -fsSL https://bun.sh/install | bash`.

## Quick Setup
> Default pairing flow for a single-user DM bot. See [ACCESS.md](./ACCESS.md) for groups and multi-user setups.

**1. Create a bot with BotFather.**

Open a chat with [@BotFather](https://t.me/BotFather) on Telegram and send `/newbot`. BotFather asks for two things:

- **Name** — the display name shown in chat headers (anything, can contain spaces)
- **Username** — a unique handle ending in `bot` (e.g. `my_assistant_bot`). This becomes your bot's link: `t.me/my_assistant_bot`.

BotFather replies with a token that looks like `123456789:AAHfiqksKZ8...` — that's the whole token, copy it including the leading number and colon.

**2. Install the plugin.**

These are Claude Code commands — run `claude` to start a session first.

Install the plugin:
```
/plugin install telegram@claude-plugins-official
```

**3. Give the server the token.**

```
/telegram:configure 123456789:AAHfiqksKZ8...
```

Writes `TELEGRAM_BOT_TOKEN=...` to `~/.claude/channels/telegram/.env`. You can also write that file by hand, or set the variable in your shell environment — shell takes precedence.

> To run multiple bots on one machine (different tokens, separate allowlists), point `TELEGRAM_STATE_DIR` at a different directory per instance.

**4. Relaunch with the channel flag.**

The server won't connect without this — exit your session and start a new one:

```sh
claude --channels plugin:telegram@claude-plugins-official
```

**5. Pair.**

With Claude Code running from the previous step, DM your bot on Telegram — it replies with a 6-character pairing code. If the bot doesn't respond, make sure your session is running with `--channels`. In your Claude Code session:

```
/telegram:access pair <code>
```

Your next DM reaches the assistant.

> Unlike Discord, there's no server invite step — Telegram bots accept DMs immediately. Pairing handles the user-ID lookup so you never touch numeric IDs.

**6. Lock it down.**

Pairing is for capturing IDs. Once you're in, switch to `allowlist` so strangers don't get pairing-code replies. Ask Claude to do it, or `/telegram:access policy allowlist` directly.

## Access control

See **[ACCESS.md](./ACCESS.md)** for DM policies, groups, mention detection, delivery config, skill commands, and the `access.json` schema.

Quick reference: IDs are **numeric user IDs** (get yours from [@userinfobot](https://t.me/userinfobot)). Default policy is `pairing`. `ackReaction` only accepts Telegram's fixed emoji whitelist.

## Tools exposed to the assistant

| Tool | Purpose |
| --- | --- |
| `reply` | Send to a chat. Takes `chat_id` + `text`, optionally `reply_to` (message ID) for native threading and `files` (absolute paths) for attachments. Images (`.jpg`/`.png`/`.gif`/`.webp`) send as photos with inline preview; other types send as documents. Max 50MB each. Auto-chunks text; files send as separate messages after the text. Returns the sent message ID(s). |
| `react` | Add an emoji reaction to a message by ID. **Only Telegram's fixed whitelist** is accepted (👍 👎 ❤ 🔥 👀 etc). |
| `edit_message` | Edit a message the bot previously sent. Useful for "working…" → result progress updates. Only works on the bot's own messages. |

Inbound messages trigger a typing indicator automatically — Telegram shows
"botname is typing…" while the assistant works on a response.

## Photos

Inbound photos are downloaded to `~/.claude/channels/telegram/inbox/` and the
local path is included in the `<channel>` notification so the assistant can
`Read` it. Telegram compresses photos — if you need the original file, send it
as a document instead (long-press → Send as File).

## No history or search

Telegram's Bot API exposes **neither** message history nor search. The bot
only sees messages as they arrive — no `fetch_messages` tool exists. If the
assistant needs earlier context, it will ask you to paste or summarize.

This also means there's no `download_attachment` tool for historical messages
— photos are downloaded eagerly on arrival since there's no way to fetch them
later.

<!-- --- DEMO-596／DEMO-604 --- -->
### 通知

`reply`、`ask`、`status` 送出的新訊息一律會響（`disable_notification: false`）。DEMO-596 曾加入 `level` 參數做靜音分級，DEMO-604 依使用者決定移除。

<!-- --- DEMO-597 --- -->
## `ask`：不阻塞的選擇題（給總管）

`ask(chat_id, question, choices, recommended?)` 送出一則選擇題：選項全文寫在本文、推薦的選項加「（推薦）」，按鈕只標數字 1..N，接著「✏️ 其他」，最後一列「💬 聊聊這題」「❌ 取消」。一律會響。

- **送出後立刻回傳**：`asked (ask_id: k3j9x2ab, message_id: 5012) …`。不要等答案，繼續處理別的 pane。
- `choices` 2 到 10 個非空字串；`recommended` 是 1-based 整數，必須落在 1..choices 數量之間。不符合時工具回錯誤、不送訊息。
- **問題不過期**：待答問題存在 `STATE_DIR/asks.json`（原子寫入），外掛重啟後按鈕仍有效。

**怎麼辨識答案**：答案以一般的 channel 通知回來，`meta.kind` 是 `ask_answer`：

| meta | 內容 |
| --- | --- |
| `kind` | 固定 `ask_answer`（一般聊天訊息沒有這個欄位） |
| `ask_id` | 送出時拿到的 id，用它對回是哪個 pane 的問題 |
| `outcome` | `answered`（答了）、`cancelled`（按「❌ 取消」，不要再追問）、`chat`（按「💬 聊聊這題」，或沒按按鈕直接打字） |
| `typed` | `chat` 且使用者是直接打字時才有：他打的那段文字 |
| `choice` | 按數字按鈕時才有：1-based 按鈕號碼（字串，例如 `"2"`），與訊息本文的編號一致 |
| `text` | 按「✏️ 其他」後才有：使用者在同一個聊天打的下一則文字 |
| `chat_id`、`message_id` | 問題訊息所在聊天與訊息 id |
| `user`、`user_id`、`ts` | 誰在什麼時候回答 |

`content` 是可讀的摘要，例如 `[ask k3j9x2ab] 使用者選了 2：先做匯出`。

行為細節：每題只會產生一次 `ask_answer`，重複按只會提示「已處理」；不在 `allowFrom` 的人按下無效、不改寫訊息。按「✏️ 其他」後，下一則**非斜線指令**的文字就是答案，不會再當一般訊息轉給總管；同一個聊天同時只有最後按「其他」的那一題在等文字。

問卷開著時（沒按「其他」）使用者直接打字，視同按了「💬 聊聊這題」：問卷關閉、按鈕移除，那段文字放進 `typed` 隨 `ask_answer` 送出，**不會**再當一般訊息轉送一次。按「💬 聊聊這題」按鈕則只關閉問卷，使用者的下一則訊息照一般訊息送達。多題問卷做到一半取消或聊聊時，已答的題目照樣回報，未答的在 `answers` 裡是 `null`、本文標「（未答）」。專案 Agent 的 block 問卷同樣適用，結果帶暗號送回該 pane。

送達保證：答案通知送失敗時（例如總管斷線），紀錄留 `delivered: false`。外掛下次與總管完成 MCP 初始化時，以及下一次任何 ask 事件時（呼叫 `ask`、按 ask 按鈕、回答「其他」），都會補送；送成功才標 `delivered: true`。極少數情況下（通知已送出但標記前程序當掉）會重送一次，總管用 `ask_id` 去重即可。

<!-- --- DEMO-599 --- -->
## `status`：原地更新的進度訊息（給總管）

`status(chat_id, key, text, final?)` 讓同一件事的進度只佔一則訊息。

- 同一個聊天、同一個 `key` 第一次呼叫送新訊息（會響），之後都編輯同一則。編輯不會推播。
- `final: true`：另送一則新訊息（會響），送成功後才刪掉原本的進度訊息並清掉對應。刪除失敗只記 log。之後同一個 key 會重新開一則進度訊息。
- 對應存在 `STATE_DIR/status-messages.json`（原子寫入），以 (chat_id, key) 為鍵，外掛重啟後仍編輯同一則。
- 文字超過 4096 字時截斷並在尾端加「…」，不分段。

編輯失敗的處理：

| Telegram 回應 | 處理 |
| --- | --- |
| `message is not modified` | 視為成功，回 `unchanged (id: N)`，不送新訊息 |
| `message to edit not found`、`message can't be edited`、`MESSAGE_ID_INVALID`、`message not found` | 改送新訊息並更新對應 |
| 網路錯誤、timeout、其他 API 錯誤（例如 429） | 回錯誤，不送新訊息（避免重複），對應不變 |

<!-- --- DEMO-603 --- -->
### 需確認的指令（`/new`、`/restart`）

兩個指令都先回「✅ 確定／❌ 取消」按鈕與目前上下文用量，按 ✅ 才執行。確認流程在 `src/commands/confirm.ts`：每次下指令產生一個 8 碼 token（`cmd:<指令>:<token>:ok|no`），只存在記憶體。外掛重啟後舊按鈕一律回「已失效，請重新下指令」；同一顆按鈕第二次按回「已處理」；5 分鐘沒按就逾時。

- `/new`：送出 `/clear`。
- `/restart`：先啟動脫離外掛的 `scripts/restart-coordinator.ts`（detached、不接 stdio、unref），再送出 `/exit`。腳本每秒查一次 `herdr pane get <pane>`，連續 2 次沒有 `claude` agent 才打 `cd <repo> && ./start.sh` + Enter；120 秒逾時或 pane 連續 3 次讀不到就放棄、什麼都不打。紀錄寫在 `<STATE_DIR>/restart.log`。repo 路徑取外掛目錄往上兩層，找不到 `start.sh` 就拒絕。
- 重啟迴圈防護：`<STATE_DIR>/restart-guard.json` 記上次重啟時間，60 秒內再 `/restart` 直接拒絕（下指令時與按 ✅ 時各檢查一次）。

<!-- --- DEMO-598 --- -->
## 遞送帳本與重啟補送

`reply`、`ask`、`status` 送出的**文字訊息**一律走集中送出層 `src/delivery.ts`（`sendText`／`sendTexts`），先寫進帳本 `STATE_DIR/delivery-ledger.json`（原子寫入）再送。

| 狀態 | 意思 |
| --- | --- |
| `pending` | 已記帳、還沒送，或網路錯誤後排隊（`reason: network`），等背景掃描補送 |
| `attempting` | 正在送 |
| `delivered` | Telegram 回成功，記下 `message_id` |
| `failed` | 不再送。`reason`：`api_error`、`timeout`、`aborted`（同一則 reply 前面的段落 timeout／API 錯誤，這段沒送）、`expired`、`superseded`（同一個 status key 已有更新的進度訊息） |

錯誤處理：

| 錯誤 | 處理 |
| --- | --- |
| 網路錯誤（`HttpError`，非 timeout） | 指數退避 1 秒、2 秒、4 秒，最多重試 3 次；仍失敗就留在 `pending` 排隊，工具**不回錯誤**，回 queued（見下表），由背景掃描補送，24 小時內送不出才標 `failed` |
| timeout | **不重試、不補送**，標 `failed`（`reason: timeout`）。訊息可能已送達，重送會重複 |
| Telegram API 錯誤（`GrammyError`，例如 chat not found、bot blocked） | 不重試，標 `failed` |

網路排隊時工具的回傳（不是錯誤，總管不要自己重送）：

| 工具 | 回傳 |
| --- | --- |
| `reply` | `queued (network error, will retry): N part(s)`；前面已送出的段落會寫成 `sent K part(s) (ids: …); queued …`。附檔不排隊，這時不送，回傳尾端會註明 `N attachment(s) NOT sent` |
| `ask` | `asked (ask_id: X, queued (network error, will retry) — …)`。補送成功後才寫進 `asks.json`，按鈕送達後即有效 |
| `status` | `queued (network error, will retry)` |

補送：`server.ts` 的 `main()` 尾端呼叫 `startRedeliveryLoop(pc)`，啟動時掃一次，之後每 60 秒掃一次（`setInterval` + `unref`）。`createPlugin()` 不會自動補送。同一時間只會有一輪掃描；本程序正在同步重試的紀錄（in-flight）掃描不碰。掃描遇到網路仍不通就停在那筆，等下一輪。

- `pending`：照原樣補送（保留 `reply_markup`、`parse_mode`、`disable_notification` 等選項）。
- `attempting`（上次送到一半當機）：開頭加「♻️ 可能重複」再送。
- 建立超過 24 小時的：標 `failed`（`reason: expired`），不補送。
- 長 reply 每段各一筆（同一個 `group`，依 `seq` 排序），只補送沒送達的段落，照順序送；前一段還沒送出時後面的段落不會先送。
- 排隊中的 status 進度訊息，若同一個 key 之後已有更新的進度訊息，標 `superseded` 不送。
- 補送的 `ask` 仍帶按鈕，並把新的 `message_id` 寫進 `asks.json`（不存在就建立該題），按鈕照常有效。
- 補送的 `status` 進度訊息會成為該 key 的對應（只在對應仍空著或仍指向它取代的舊訊息時）；補送的 `final` 會刪掉它取代的進度訊息並清掉對應。

清理：`delivered`／`failed` 的紀錄在最後更新超過 24 小時後，於下一次寫入帳本時刪除。

**不進帳本的範圍**：附檔（`sendPhoto`／`sendDocument`）、`editMessageText`、`deleteMessage`、react、權限確認訊息（`permissions.ts`）、配對成功通知（`approvals.ts`）、斜線指令的回覆。理由：附檔重送要保存本機檔案路徑，檔案可能已經不在；編輯與刪除是冪等或沒有「可能重複」的語意。

擴充：送出選項以物件傳入（`OutgoingText.options`，就是 grammy `sendMessage` 的第三個參數），之後的 topic 路由與 thread-not-found 回退加在 `delivery.ts` 的 `attempt()` 裡即可，不必改呼叫端。

測試：`test/preload.ts` 把 `TELEGRAM_DELIVERY_BACKOFF_MS` 設成 0，測試不真的等待；要檢查退避時間用 `configureDelivery(h.pc, { baseDelayMs, sleep })`。

<!-- --- DEMO-600 --- -->
## 私聊 topic 分流：一個 Herdr workspace 一個 topic

`reply`、`ask`、`status` 都有選填的 `topic`（填 workspace 名稱，例如 `my-app`）。不填就送主聊天，行為與之前完全相同。

| 情況 | 外掛怎麼做 |
| --- | --- |
| 第一次送到某個 workspace | `createForumTopic`（名稱 = workspace；圖示依名稱關鍵字從 `getForumTopicIconStickers` 的官方圖示挑，對不到就隨機，清單抓不到就不帶圖示），送一則靜音種子訊息「# <workspace> 的訊息會出現在這裡」，對應存進 `STATE_DIR/topics.json`（原子寫入，鍵是 chat_id + workspace） |
| 已有對應 | 直接帶 `message_thread_id` 送出 |
| 同一個 workspace 同時兩個首次送出 | 程序內鎖，只建一個 topic，兩則都進同一個 topic |
| `createForumTopic` 失敗（例如 bot 沒開私聊 topic） | 記 log，改送主聊天，開頭加 `[<workspace>] `。不存對應，下次送出再試建立 |
| 送出回 `thread not found`（topic 被刪） | 先用同一個 thread 重試一次；仍失敗就改送主聊天加 `[<workspace>] `，並清掉對應，下次需要時重建 |

- 帳本存 workspace 名稱，不存 thread_id。排隊的訊息補送時重新解析，所以 topic 被重建後也會進新的 topic。
- `thread not found` 是 Telegram API 錯誤，在單次送出裡處理，不算網路重試、不退避、帳本 `attempts` 只加 1。
- `reply` 的附檔跟著文字進同一個 thread（文字退回主聊天時附檔也在主聊天）。
- `status` 的 key 對應把 topic 納入：同 key 不同 topic（或沒有 topic）是不同訊息。沒有 topic 的對應鍵不變，舊的 `status-messages.json` 照常可用。
- `ask` 記下題目實際送進的 thread，所以在 topic 裡按「✏️ 其他」後，要在同一個 topic 裡回文字；退回主聊天的題目就在主聊天回。
- 入站：使用者在 topic 裡傳的訊息（`is_topic_message` 且 thread 反查得到 workspace），channel 通知的 meta 帶 `topic="<workspace>"`。反查不到就不帶。總管回覆時把同一個值填進 `topic`。
- 不做：群組或論壇群組的 topic；pane 事件通知（`paneEvents.ts`）的 topic。
