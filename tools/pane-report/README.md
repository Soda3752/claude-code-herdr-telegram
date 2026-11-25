# pane-report

託管中的 pane 回報給總管的 CLI。驗證參數後，把一行 JSON 附加到 pane 事件檔；Telegram 外掛（DEMO-602）監看這個檔，再喚醒總管。

- 只能在 Herdr pane 裡執行：pane_id 取自 `HERDR_PANE_ID`，workspace 名稱與 tab 標籤用 `herdr` 查詢自動補上。
- 這支 CLI 是事件檔唯一的寫入者，只附加、不修改。
- 零外部依賴，直接用 bun 執行：`bun tools/pane-report/pane-report.ts …`，或 `tools/pane-report/pane-report.ts …`（有 shebang 與執行權限）。

## 子指令

每個子指令都要 `--summary`（`-s`），一句話講發生什麼事。

### progress：回報進度

```sh
pane-report progress --summary "第二波 3 張票開工，預計 40 分鐘"
```

### block：卡住了

`--kind` 必填，四選一（沿用 Hermes 的分型）：

| kind | 意思 |
| --- | --- |
| `dependency` | 等另一張票／另一個 pane 做完 |
| `needs_input` | 需要使用者決定或回答 |
| `capability` | 硬牆：沒權限、缺憑證、agent 做不到的動作 |
| `transient` | 暫時性失敗，可能自己會好 |

`needs_input` 必須有 `--question` 與至少兩個 `--choice`；`--recommended` 是推薦選項的 0-based 索引（選填，要在範圍內）。

```sh
pane-report block --kind needs_input \
  --summary "購買流程要使用者決定" \
  --question "要不要拆掉直接購買？" \
  --choice "拆掉" --choice "保留" --recommended 0
```

一次問多題（2–4 題）：重複 `--question`，每題的 `--choice`、`--recommended` 緊接在自己的 `--question` 後面。事件裡改存成 `block.questions`，外掛把它合成一份問卷，使用者在同一個對話窗逐題點完，答案一次送回。

```sh
pane-report block --kind needs_input --summary "設定頁要決定 2 件事" \
  --question "放哪裡？" --choice "本機" --choice "線上" --recommended 1 \
  --question "做到哪？" --choice "先規劃" --choice "直接做"
```

其他三種 kind 的問題與選項是選填：

```sh
pane-report block --kind dependency --summary "等 DEMO-594 合併後才能接外掛"
```

### complete：完工

`--verification` 與 `--residual-risk` 必填（沒有風險就寫「無」），`--changed-file` 可重複、可省略。

```sh
pane-report complete --summary "DEMO-595 完成" \
  --changed-file tools/pane-report/pane-report.ts \
  --changed-file tools/pane-report/events.ts \
  --verification "bun test 43 pass / 0 fail" \
  --residual-risk "未在 Linux 實測併發寫入"
```

### say：直接對使用者說話

專案 Agent 用 `say` 對使用者說話：外掛把原文發到它的 topic，不經總管。其他 pane 的 `say` 會先送給專案 Agent；workspace 沒有專案 Agent 時送給總管。訊息全文存在事件的 `summary` 欄位。

### --file：附檔給使用者（say、complete）

`say` 與 `complete` 可以加 `--file`（可重複），相對路徑會轉成絕對路徑，檔案必須存在、每個最大 50MB。外掛把文字發到 topic 後，接著發附件：`.jpg .jpeg .png .gif .webp` 顯示成相片，其他當檔案。附件送不出時，topic 會出現「⚠️ 附件送不出」，不會整則改交總管。事件裡存在 `files` 欄位（絕對路徑陣列）。

```sh
pane-report say --text "首頁桌面版與手機版" --file shots/home-1280.png --file shots/home-390.png
```

```sh
pane-report say --text "DEMO-605 驗完了，上傳 3 次都回 201"
```

### bind：替這個專案綁上 Telegram topic

不用參數。外掛收到後，在這個 workspace 開一個專案 Agent pane（新 tab `agent`），綁上與 workspace 同名的 Telegram topic（第一次會自動建立），Agent 會在 topic 發「已綁定」。已經有專案 Agent 時，外掛只在 topic 說「已經綁定」。之後這個 workspace 所有 pane 的回報都先送專案 Agent，總管看不到。

```sh
pane-report bind
```

## 結束碼

| 碼 | 意思 | 事件檔 |
| --- | --- | --- |
| 0 | 寫入成功，stdout 印 `{"ok":true,"id":"evt_…","file":"…"}` | 多一行 |
| 2 | 參數或格式錯誤，stderr 列出所有錯誤 | 不變 |
| 3 | 不在 Herdr pane 裡，或 herdr 查詢失敗 | 不變 |
| 1 | 寫檔失敗 | 不變（或該行不完整時報錯） |

## 事件格式

一行一個 JSON 物件（JSONL）：

```json
{"id":"evt_01M4HRBEFP5BX6X0G1A4DW2MFM","ts":"2026-10-10T09:55:28.886+08:00","type":"block","pane":"w2X:pB","ws":"my-app","tab":"2","summary":"購買流程要使用者決定","block":{"kind":"needs_input","question":"要不要拆掉直接購買？","choices":["拆掉","保留"],"recommended":0}}
```

- `id`：`evt_` 加 26 碼 ULID，字串排序等於時間排序。
- `ts`：含時區的 ISO-8601。
- `block` 只在 `type=block` 時出現，`complete` 只在 `type=complete` 時出現；`block` 裡沒給的欄位整個省略。

## 環境變數

| 變數 | 用途 |
| --- | --- |
| `PANE_EVENTS_FILE` | 事件檔路徑，沒設時依 pane 所在資料夾查路由表，都沒對到才用 `~/.claude/channels/telegram/pane-events.jsonl`；目錄不存在會自動建立 |
| `PANE_ROUTES_FILE` | 路由表路徑，預設 `~/.claude/channels/pane-routes.json`，格式 `{"routes":[{"workspace":"DemoTeam","eventsFile":"…"},{"cwd":"/abs/dir","eventsFile":"…"}]}`。先比 workspace 名稱（完全相同），對不到再看 cwd 落在哪個資料夾底下（多筆符合取最長）。存在的原因：Herdr 重開機復原 pane 時不會帶回 `PANE_EVENTS_FILE` |
| `PANE_REPORT_HERDR` | herdr 執行檔路徑（測試用假腳本）；未設定時用 Herdr 注入的 `HERDR_BIN_PATH`，再不然用 PATH 上的 `herdr` |
| `HERDR_PANE_ID` | Herdr 注入；沒有就報錯 |

## 給讀取端（DEMO-602）的模組

```ts
import { parseEventLine, validateEvent, type PaneEvent } from "./tools/pane-report/events.ts";
import { resolveEventsFile } from "./tools/pane-report/store.ts";

const r = parseEventLine(line); // 壞行回 { ok: false, errors }，不丟例外
if (r.ok) handle(r.event);
```

## 併發寫入

每行先組成一個 buffer，用 `O_APPEND` 開檔後一次 `write(2)` 寫出。測試：4 個程序各寫 300 行（每行約 64KB）、2 個程序各寫 3000 行、20 個 CLI 同時啟動，全部沒有壞行。把寫入改成分兩次 write 時，同一組測試抓到數百行壞行，代表測試有鑑別力。

## 測試

```sh
bun test tools/pane-report
```
