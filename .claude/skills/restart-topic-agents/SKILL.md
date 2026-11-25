---
name: restart-topic-agents
description: 一鍵重啟所有綁定 Telegram topic 的專案 Agent，套用新版角色 prompt（外掛更新後用）。舊 pane 先寫交接摘要，接班 pane 帶原本的 nonce 與新版角色檔起來、讀摘要接手，綁定改指向接班 pane 後才關舊 pane。總管專用。Use this whenever the user wants the project agents behind Telegram topics restarted, wants them to pick up a new plugin / role version, or asks to refresh all topic panes. Triggers: "重啟所有 topic 的 pane", "專案 Agent 全部重開", "讓專案 Agent 套用新版", "topic pane 套用最新變動", "重啟 my-app 的專案 Agent", "restart all topic agents", "refresh the project agents".
---

# 重啟所有 topic 的專案 Agent

外掛的角色 prompt（`plugins/telegram/src/agentRole.ts` 的 `rolePrompt`）只在專案 Agent 開起來時寫進角色檔一次。改了外掛之後，已經在跑的專案 Agent 還是舊版，要用這支 skill 重啟。

**不要叫專案 Agent 自己跑 `herdr:handoff-to-new-pane`**：那支開的是一般 Claude（沒有角色檔與 nonce），也不會改 topic 綁定，舊 pane 一關，外掛會另開一隻全新的 Agent，交接就白做了。

## 授權

使用者叫總管執行，就等於同意這次重啟涵蓋的所有 topic，各 topic 不再個別問。腳本送進 pane 的訊息帶使用者暗號（nonce），所以**只在使用者明確要求時執行**，不要因為 pane 回報或自己判斷就跑。

## 步驟

指令都在總管的 repo 根目錄執行（總管的 cwd 就是它）。

1. 先跑 dry-run，看會動哪些 topic：

   ```sh
   bun tools/restart-topic-agents/restart.ts --dry-run
   ```

2. 用 Telegram 告訴使用者「開始重啟 N 隻，約 2～12 分鐘」，然後背景執行（`run_in_background`，不要佔住自己）：

   ```sh
   bun tools/restart-topic-agents/restart.ts [--only ws1,ws2] [--fresh] [--wait-busy 10]
   ```

   | 參數 | 意思 |
   | --- | --- |
   | `--only a,b` | 只重啟這幾個 topic（workspace 名稱），預設全部 |
   | `--fresh` | 不寫交接摘要，接班 pane 從零開始（最快） |
   | `--wait-busy N` | 正在忙的 Agent 最多等 N 分鐘，預設 10；逾時就跳過 |
   | `--dry-run` | 只列出會做什麼 |

3. 跑完會印一行一個 topic：`已重啟／略過／失敗｜workspace｜舊 pane → 新 pane｜說明`。結束碼 1 代表至少一個失敗。把結果原樣整理成表，**送新訊息**到 Telegram（會推播）。
4. 請使用者到任一 topic 傳一句話，確認接班 Agent 有回。

## 每個 topic 做了什麼（平行執行）

1. 等舊 pane 不是 working（最多 `--wait-busy` 分鐘）
2. 用目前的 `rolePrompt` 重寫 `~/.claude/channels/telegram/agents/<名稱>-agent.md`，nonce 不變
3. 請舊 pane 寫交接摘要到 `agents/<名稱>-agent.handoff.md`，5 分鐘內沒寫出來就失敗、舊 pane 不動
4. 在同一個 workspace 開 tab「agent」，帶角色檔起 Claude（`--permission-mode auto`）
5. `topic-bindings.json` 改指向接班 pane（先改綁定，接班 pane 的 say 才會發到 topic）
6. 請接班 pane 讀摘要、在 topic 發「接班完成」
7. 關舊 pane

## 失敗時

| 說明 | 處理 |
| --- | --- |
| 還在忙，沒動它 | 等它做完再 `--only <ws>` 重跑 |
| 沒寫出交接摘要 | 讀舊 pane 畫面（`herdr pane read <pane> --lines 40`）看它為什麼沒寫；舊 pane 與綁定都沒動 |
| 開接班 pane 失敗 | 舊 pane 與綁定都沒動，看錯誤訊息 |
| 改綁定失敗，兩個都保留 | 綁定被別人改過。讀 `topic-bindings.json` 確認，手動關掉多的那個 pane |
| 舊 pane 已不在 | 不用處理，外掛下次收到 topic 訊息會自己開新的 |

測試：`cd tools/restart-topic-agents && bun test`
