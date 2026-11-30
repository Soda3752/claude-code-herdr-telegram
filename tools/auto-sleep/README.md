# 自動休眠（閒置 topic pane）

閒置超過 30 分鐘的 topic pane（專案 Agent、團隊角色 pane）會被自動休眠：正常結束 Claude、釋放記憶體，紀錄存在 `~/.claude/channels/herdr-closed.json`。
有人找它時自動接回原對話（`claude --resume`）。全程程式判斷，不經 LLM。總管不會被休眠。

## 怎麼喚醒

| 觸發 | 誰處理 |
| --- | --- |
| 使用者在它的 Telegram topic 打字 | Telegram 外掛（`plugins/telegram/src/topicBinding.ts`）先喚醒再送訊息 |
| 使用者回答它睡前問的按鈕題 | Telegram 外掛（`ask.ts`）先喚醒，再把答案送進新 pane |
| 別的 pane 找它 | `bun tools/pane-report/pane-report.ts wake-send --to <topic> --text <話>` |

休眠完成時在該 topic 發一行「💤「名稱」閒置超過 30 分鐘，已自動休眠…」（手動休眠寫「已手動休眠」）。
喚醒時在該 topic 發一行「⏰ 正在喚醒…」，實測約 7–20 秒。

## 什麼時候休眠

全部成立才休眠：

1. 是 topic pane，不在 `neverSleep` 白名單
2. Herdr 狀態 `idle` 或 `done`，狀態計數（`state_change_seq`）、session、pane 都沒變
3. 已維持 `idleMinutes` 分鐘，對話紀錄檔也這麼久沒寫入
4. 沒有背景 bash／Monitor 在跑
5. 沒有用按鈕問、使用者還沒回答的題目（各總管的 `asks.json`）。一直沒答就一直不睡

真的關之前 `panes.py close --auto` 會拿共用鎖再查一次；Claude 20 秒內沒正常結束就放棄這輪，不強制殺。

## 設定

平常直接在復原視窗（`tools/herdr-restore/gui.py`）操作：上方切換「觀察中／啟用／關閉」與門檻分鐘，每個 pane 的 🔒 切換永不休眠，名稱下方顯示「閒置 24/30 分」。

設定檔 `~/.claude/channels/auto-sleep.json`：

```json
{ "mode": "observe", "idleMinutes": 30, "neverSleep": ["demoshop:QA"] }
```

- `mode`：`observe` 觀察（只把「本來會休眠」寫進 `~/.claude/channels/auto-sleep.log`，不關 pane）、`on` 啟用、`off` 關閉。舊版 `"enabled": true/false` 仍認得。
- `neverSleep` 的格式是「總管名稱:topic 名稱」。
- 改完下一輪（60 秒內）生效，不用重啟。

## 常駐程式

`sweeper.py --loop` 由總管的 `start.sh` 在背景帶起，同一時間只會有一個（鎖檔 `~/.claude/channels/auto-sleep.pid`）。
不用 launchd：launchd 起的 python 讀不到 `~/Desktop`（macOS 隱私權限）。

```sh
python3 -I tools/auto-sleep/sweeper.py --report   # 觀察期間「本來會休眠」的摘要
kill $(cat ~/.claude/channels/auto-sleep.pid)     # 停掉常駐
```

## 已知限制

- session 裡用 CronCreate 建的排程偵測不到，休眠後排程會中斷。
- 正在被關的瞬間（約 2 秒）若外掛剛好送訊息，外掛會看到「關閉中」紀錄改走喚醒；但 `herdr agent prompt` 已經送出的那一刻無法攔截。
