# 外掛測試：後續票怎麼寫

## 怎麼跑

標準入口是**在 `plugins/telegram/` 裡面跑**：

```bash
cd plugins/telegram
bun test
```

不要在 repo 根目錄跑 `bun test`。preload 寫在 `plugins/telegram/bunfig.toml`，只有 cwd 在這裡才會載入。少了 preload，`createHarness()` 會直接丟錯，不會往下跑。

## 安全網（三層）

| 層 | 做什麼 | 在哪 |
|---|---|---|
| 1. import 無副作用 | 讀 `.env`、寫 `bot.pid`、殺舊程序、polling 都只在 `main()` 裡。`main()` 只在 `server.ts` 是進入點時執行 | `server.ts` 最後一行 |
| 2. preload | 任何測試載入前，`TELEGRAM_STATE_DIR` 指到 `mktemp` 目錄，`TELEGRAM_BOT_TOKEN` 設成假的；全域 `fetch` 打 `api.telegram.org` 直接丟錯 | `test/preload.ts` |
| 3. 假 bot | grammy transformer 攔下全部 API 呼叫；grammy 底層的 `client.fetch` 換成會丟錯的守門函式 | `test/fakeTelegram.ts` |

`test/import-safety.test.ts` 每次都會驗第 1 層：import 全部模組後，signal handler 數量不變、暫存目錄沒有 `bot.pid`、真的 `~/.claude/channels/telegram/bot.pid` 內容與 mtime 不變且程序存活。

**絕對不要在測試裡呼叫 `main()`。** 它會用 node-fetch 對 Telegram 開 polling，第 2 層擋不到。

## 測試工具

| 檔案 | 用途 |
|---|---|
| `test/harness.ts` | `createHarness()`：一個測試一個獨立外掛。自己的暫存狀態目錄、自己的 `FakeTelegram`、一個真的 MCP `Client` 透過 in-memory transport 連上外掛 |
| `test/fakeTelegram.ts` | 假 Telegram：記錄每次呼叫（method + payload + 成功與否），可設定下一次失敗 |
| `test/updates.ts` | 產生入站 update：`dmText`、`groupText`、`dmPhoto`、`dmDocument`、`callbackQuery` |

### harness 提供的東西

| 成員 | 說明 |
|---|---|
| `h.receive(update)` | 送一則入站 update 進外掛，並等 fire-and-forget 的呼叫跑完 |
| `h.channel()` | 收到的 `notifications/claude/channel`（`{ content, meta }`） |
| `h.permissions()` | 收到的 `notifications/claude/channel/permission` |
| `h.notifications` | 收到的全部 MCP 通知（原始） |
| `h.callTool(name, args)` | 走真的 MCP 協定呼叫工具，回 `{ text, isError }` |
| `h.fake` | 這個測試的 `FakeTelegram` |
| `h.paths` | 這個測試的狀態路徑（`STATE_DIR`、`ACCESS_FILE`、`INBOX_DIR`…） |
| `h.readAccess()` | 讀目前的 access.json |
| `h.logs` | 外掛寫到 stderr 的訊息 |
| `h.pc` | 外掛本體（`PluginContext`）。只在需要直接呼叫像 `checkApprovals(h.pc)` 這種排程函式時使用 |

### FakeTelegram 提供的東西

| 成員 | 說明 |
|---|---|
| `fake.calls` | 全部呼叫：`{ method, payload, outcome }`，`outcome` 是 `ok`／`network`／`timeout`／`api_error` |
| `fake.callsOf('sendMessage')` | 某個 method 的 payload 清單 |
| `fake.lastCall('editMessageText')` | 最後一次的 payload |
| `fake.failNext(method, failure, times?)` | 下 N 次失敗。`'network'`、`'timeout'`、`'thread_not_found'`，或 `{ error_code, description }` |
| `fake.respond(method, payload => result)` | 換掉預設回傳值 |
| `fake.addFile(file_id, { file_path, file_unique_id, content })` | 讓 `getFile` 與下載能找到檔案 |
| `fake.downloads` | 被下載的檔案網址 |

失敗的形狀與 grammy 真實失敗一致：

| failure | 丟出 | 訊息 |
|---|---|---|
| `'network'` | `HttpError` | `Network request for '<method>' failed!`（`.error` 是 `TypeError('fetch failed')`） |
| `'timeout'` | `HttpError` | 同上，`.error.message` 是 `Request to '<method>' timed out after 500 seconds` |
| `'thread_not_found'` | `GrammyError` | `error_code` 400，`description` 是 `Bad Request: message thread not found` |

失敗的呼叫一樣會記進 `fake.calls`，所以「timeout 不重試」這種規則可以用呼叫次數驗證。

預設回傳：`sendMessage`／`sendPhoto`／`sendDocument` 回訊息物件，`message_id` 從 5000 遞增；`editMessageText` 回帶原 `message_id` 的訊息；`createForumTopic` 回 `message_thread_id`（從 900 遞增）；`getFile` 查 `addFile` 註冊的檔案；其他 method 一律回 `true`。

## 只測外部行為

規格書〈測試決策〉：**只測外部行為，不測內部函式。** 一個測試就是：

1. 準備狀態（access.json、假 Telegram 的失敗設定）
2. 送進一則入站 update，或呼叫一次工具
3. 檢查發出的 Telegram 呼叫與 channel 通知

## 範例：新工具的測試（以 DEMO-599 `status` 為例）

先在 `src/tools/` 加一個 `status.ts`，匯出 `ToolModule`，再到 `src/tools/index.ts` 的 `TOOLS` 加一行。測試：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { createHarness, ALICE, type Harness } from './harness.ts'

let h: Harness
afterEach(async () => { await h?.close() })

const CHAT = String(ALICE.id)

describe('status', () => {
  test('同一個 key 第二次呼叫改成編輯同一則', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })

    await h.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 1/3' })
    await h.callTool('status', { chat_id: CHAT, key: 'my-app-2', text: '進度 2/3' })

    expect(h.fake.callsOf('sendMessage')).toHaveLength(1)
    expect(h.fake.lastCall('editMessageText')).toMatchObject({
      chat_id: CHAT,
      message_id: 5000, // 第一則 sendMessage 拿到的 id
      text: '進度 2/3',
    })
  })

  test('原訊息被刪掉時（編輯失敗）改送新訊息', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'a' })
    h.fake.failNext('editMessageText', { error_code: 400, description: 'Bad Request: message to edit not found' })
    await h.callTool('status', { chat_id: CHAT, key: 'k', text: 'b' })
    expect(h.fake.callsOf('sendMessage').map(p => p.text)).toEqual(['a', 'b'])
  })
})
```

## 範例：入站行為的測試（以 DEMO-600 topic 為例）

```ts
import { dmText } from './updates.ts'

test('topic 裡的訊息帶上 workspace 名稱', async () => {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  // 準備 topic 對應檔（實際檔名依 DEMO-600 的設計）
  // ...
  await h.receive(dmText(ALICE, '繼續', { message_thread_id: 901, is_topic_message: true }))
  expect(h.channel()[0]!.meta).toMatchObject({ topic: 'my-app' })
})

test('thread 不存在時退回主聊天', async () => {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  h.fake.failNext('sendMessage', 'thread_not_found')
  await h.callTool('reply', { chat_id: CHAT, text: 'x', topic: 'my-app' })
  const sends = h.fake.callsOf('sendMessage')
  expect(sends[0]!.message_thread_id).toBeDefined()
  expect(sends[1]!.message_thread_id).toBeUndefined()
})
```

## 範例：模擬「重啟」

外掛重啟 = 同一個狀態目錄、新的外掛實例。目前 harness 每次都開新目錄；需要重啟情境的票（DEMO-597、598、599、602）可以在 `createHarness` 加一個 `stateDir` 選項，讓第二個 harness 沿用第一個的 `h.paths.STATE_DIR`。這是刻意留給第一個需要它的票加，避免現在就猜介面。

## 新增程式碼的規則

- 新模組頂層只放宣告。要排程、要讀檔、要連線的東西，寫成函式，由 `createPlugin()` 註冊或由 `main()` 呼叫。
- 需要 Telegram 就用 `pc.bot.api`（或 handler 裡的 `ctx.api`）；需要下載檔案就用 `pc.fetch`。不要自己 `new Bot` 或直接呼叫全域 `fetch`，否則假物件攔不到。
- 狀態檔路徑一律從 `pc.paths` 推出來（例如 `join(pc.paths.STATE_DIR, 'ledger.json')`），測試才會落在暫存目錄。

<!-- --- DEMO-597 --- -->
## 模擬外掛重啟：`createHarness({ stateDir })`（DEMO-597 加入）

`stateDir` 讓新的 harness 沿用既有的狀態目錄，等於「同一個狀態目錄、新的外掛實例」。新 harness 有自己的 `FakeTelegram` 與 MCP client，記憶體裡的東西全部重來，只有寫在檔案裡的狀態留下來。

```ts
let h: Harness
let h2: Harness | undefined
afterEach(async () => { await h?.close(); await h2?.close(); h2 = undefined })

test('重啟後按鈕仍可回答', async () => {
  h = await createHarness({ access: { allowFrom: [CHAT] } })
  // ...在 h 上建立要跨重啟的狀態（呼叫工具、送入站 update）
  await h.close()

  // access.json 已在目錄裡，不必再傳 access（傳了會覆寫）
  h2 = await createHarness({ stateDir: h.paths.STATE_DIR })
  await h2.receive(callbackQuery(ALICE, 'ask:…:1', { message_id: 5000, chat_id: ALICE.id }))
  expect(h2.channel()).toHaveLength(1)
})
```

注意：

- 斷言要看 `h2.fake`／`h2.channel()`，不是 `h`。兩個 harness 的 Telegram 呼叫與通知各記各的。
- `h2.fake` 的 `message_id` 一樣從 5000 起算，與 `h` 送出的 id 會重疊；要對原訊息斷言時，用重啟前記下的 id。
- 範例見 `test/ask.test.ts` 的 `ask: survives a plugin restart`。

<!-- --- DEMO-602 --- -->
## 範例：pane 事件檔（DEMO-602）

`test/paneEvents.test.ts`。事件檔一律用暫存檔（`startPaneEventWatcher(h.pc, { eventsFile, watch: false, pollMs: 0 })`，再手動 `await w.drain()`），不讀寫真的 `~/.claude/channels/telegram/pane-events.jsonl`。模擬重啟不改 harness：開第二個 harness，`cursorFile` 傳第一個 watcher 的 `w1.cursorFile`。模擬總管斷線：`await h.client.close()` 後 `mcp.notification()` 會 reject（`Not connected`），再用新的 `InMemoryTransport` 把 `h.pc.mcp` 接回去。

<!-- --- DEMO-598 --- -->
## 範例：遞送帳本與重啟補送（DEMO-598）

`test/delivery.test.ts`（即時送出的重試規則）、`test/ledger.test.ts`（重啟補送）。

- 「送到一半當機」：`h.fake.respond('sendMessage', () => new Promise(() => {}))` 讓送出永遠不回，`void h.callTool(...)` 後放著不管。帳本會停在 `attempting`，跟程序被殺掉時一樣。
- 重啟：`createHarness({ stateDir: h.paths.STATE_DIR })`，再直接呼叫 `redeliverPending(h2.pc)`。**不要呼叫 `main()`。**
- 單次 `failNext('sendMessage', 'network')` 會被重試吃掉；給 4 次（1 次＋3 次重試）工具會回 queued（不是錯誤）。要讓工具真的失敗，用 `'timeout'` 或 API 錯誤。
- 背景掃描：直接 `await redeliverPending(h.pc)`；要測計時器用 `startRedeliveryLoop(h.pc, 15)`，結束記得呼叫回傳的 stop。

<!-- --- DEMO-600 --- -->
## 範例：私聊 topic（DEMO-600）

`test/topics.test.ts`。`FakeTelegram` 的 `createForumTopic` 從 900 起配 thread id；第一次送到某 workspace 會先多一則種子訊息（也吃掉一個 `message_id`），算 id 時要算進去。topic 裡的入站訊息用 `dmText(ALICE, '…', { message_thread_id: 900, is_topic_message: true })`。模擬 topic 被刪：`failNext('sendMessage', 'thread_not_found', 2)`（1 次會被同 thread 重試吃掉）。模擬私聊不支援 topic：`failNext('createForumTopic', { error_code: 400, description: '…' })`。
