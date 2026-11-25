---
name: herdr-task-split
description: "把一個可拆分的單次任務拆成互相獨立的子任務，每個子任務一個 git worktree + 一個 Herdr 的 Claude Code pane 平行實作，主控 Agent 只做拆法判斷、派工、審碼把關、rebase + fast-forward 序列整合。與 herdr-claude-wave 同一套骨架，但**沒有票券系統**——不推狀態、不寫票券註解、不做下游解鎖，規格由主控 Agent 自己寫進派工指令。Use this whenever a one-off task is big enough to split into independent pieces and the user wants them worked in parallel in visible, attachable panes — or whenever you yourself judge the task splittable and no ticket system is involved. Triggers: \"這個任務可以拆\", \"拆開平行做\", \"開幾個 pane 同時做\", \"用 herdr 派給 claude 做這件事\", \"這件事分頭進行\", \"開 pane 平行實作\", \"多開幾個 agent 一起做這個任務\", \"split this task across panes\", \"parallelize this with herdr panes\", \"spin up claude panes for these subtasks\", \"work these pieces at the same time\"。需要 HERDR_ENV=1。有 Linear 票就改用 herdr-claude-wave；有 Jira 票用對應的 jira 流程；不需要可見 pane、只要內建 Agent tool 就用 parallel-wave；要無人監督清空整個看板用 parallel-loop。"
---

# Herdr Task Split —— 單次任務的並行派工

一波 = 一批互相獨立的子任務，各自在專屬 worktree 裡由一個 Claude Code pane 做完，全部回收整合完才考慮下一波。

**你不寫業務程式碼。** 你做四件 pane 做不好的事：判斷怎麼拆、把專案的隱性知識與規格寫進派工指令、逐一審碼把關、序列整合進 base 分支。

## 選這個還是選別的

| 情境 | 用哪個 |
| --- | --- |
| **單次任務**，沒有票，要看得見／能 attach／能中途插話 | **本 skill** |
| 有 Linear 票要跑 | `linear-flow:herdr-claude-wave` |
| 實作者要換成 Codex（異質模型、天然對抗性） | `linear-flow:herdr-codex-wave`（有票）／本 skill 第 3 步的 `--kind codex`（無票） |
| 不需要可見 pane，用內建 Agent tool 就好 | `linear-flow:parallel-wave` |
| 要無人監督清空整個看板 | `linear-flow:parallel-loop` |

**與 `herdr-claude-wave` 的唯一實質差異：沒有票。** 因此：

- **規格的權威來源是你**，不是票。pane 沒有 `get_issue` 可以讀，所以**規格必須完整寫進派工指令**——這是本 skill 最容易做壞的一件事（見第 3 步）。
- **不推任何票券狀態、不寫實作紀錄註解、不做下游解鎖。** 交付物是「合進 base 分支的 commit」加「一段收工回報」。
- **沒有上一波的解鎖註解可讀**，跨波複利要靠你自己在派工指令裡傳遞（見第 5 步收尾）。

其餘骨架與 `herdr-claude-wave` 相同，那些是實戰換來的，照做。

---

## 0. 一次性環境檢查

```bash
echo "$HERDR_ENV"                       # 必須是 1，否則整個 skill 不適用，改用內建 Agent tool
claude --version
herdr integration status | grep claude
```

**`claude: not installed` 的話先跑 `herdr integration install claude`。** 它寫入 `~/.claude/hooks/herdr-agent-state.sh`，讓 Herdr 認得 Claude pane 的 `working` / `idle` / `blocked` 轉換。沒裝的症狀是 `agent_status` 永遠停在 `unknown`，你只能輪詢 `herdr agent read` 讀畫面尾端猜完工——而 Claude 思考久一點就會被誤判成做完了。裝了之後 `herdr agent wait` 才可靠。**它會改使用者的 `~/.claude/` 設定，先徵得同意。**

---

## 1. 判斷要不要拆，以及怎麼拆

### 硬條件：子任務之間不能有依賴

**後一步要吃前一步的產出就不能同波。** 判斷方式是問「B 開工時，A 的產出必須已經存在嗎」——是的話 B 進下一波。

典型的隱性依賴：型別／schema 定義（下游全部要吃）、共用 helper、路由表註冊、設定檔的鍵。**這些一律自己先做完或排第一波單獨做**，不要跟消費它的子任務同波。

### 軟條件：主要改動的檔案不能重疊

列出每個子任務預期會碰的檔，交集越大越不該同波：

| 交集 | 判斷 |
| --- | --- |
| 無交集 | 直接同波 |
| 只交在 append-only 的檔（樣式表尾段、清單、資源檔） | 可同波，但要下衝突紀律（見第 3 步） |
| 交在同一個函式或同一個類別 | 不要同波，串行做 |

### 值不值得拆

| 拆 | 不拆 |
| --- | --- |
| 每個子任務大到值得一個獨立 context（要讀多個檔、要跑建置） | 一兩個檔的小改，你自己做更快 |
| 子任務彼此無依賴且檔案幾乎不重疊 | 全部集中在同一兩個檔 |
| 規格已經明確到可以寫成一份自足的指令 | 規格還在浮動——先跟使用者談清楚再拆 |

**pane 是可見的，所以波次大小的上限是「使用者還看得過來幾個」，不只是機器負載。三到四個是實務上的舒適上限。**

### 拆完先問過

**用 `AskUserQuestion` 一次問完拆法、波次範圍與其他待決事項**，附推薦選項。單次任務沒有票當契約，**拆錯的成本全部落在整合階段**，先問一輪比事後重做便宜。

---

## 2. 開工前置：四件事，第四件最容易漏

**1. 確認 base 分支狀態。** `git status --short`。有未預期改動就問使用者要保留、自己處理、還是由你 stash。**保留是常見選擇，那就在整合時做 stash dance**（見第 5 步）。

**2. 跑一次基準線驗證，當對照組。** 這一步省的時間最多，而且價值不只是暖快取：

> **專案文件宣稱的閘門狀態經常與現實脫節。** 實測過的案例：某專案的設定檔寫「13 支驗證腳本全部通過、全部免 server」，實際在乾淨的 base 分支上有 4 支是紅的——2 支的輸入檔已經從 repo 消失、2 支需要 dev server 在跑。若照文件把全部閘門掛上，**每個 pane 都會撞到不是自己造成的紅燈，白燒一整輪去追不存在的 bug。**

所以：在主 repo 跑一次完整閘門（指令從專案 `CLAUDE.md` 的「常用指令」取），記下哪些本來就紅、真因是什麼。**派工指令裡只列當下實際會綠的那幾條**，並明講排除了哪幾條、理由是什麼、不要去修。

**把這件事寫進記憶**——它是專案級事實，下次不必再測一遍。

**3. 建 worktree。** 一個子任務一個，分支名 `feat/<短描述>`（或照專案慣例），worktree 目錄名用簡短代號。

**4. 補齊所有未進版控的檔案。** worktree 只帶 tracked 檔案，`.gitignore` 的一律不繼承。**別只信任何一份清單**，實查：

```bash
git status --short --ignored=no   # 看有哪些 ?? 檔是 agent 需要的
```

**Claude pane 特有的空洞：worktree 裡沒有專案層的 `.claude/` 與 `CLAUDE.md`。** 多數專案整個 `.claude/` 都在 `.gitignore` 裡，而 `CLAUDE.md` / `CLAUDE.local.md` 也常常還沒 commit。後果是四件事一起消失，而且**都不會有錯誤訊息**：

| 消失的東西 | 症狀 |
| --- | --- |
| `CLAUDE.md` / `CLAUDE.local.md` | pane 在**完全沒有專案指令**下工作——包括「改任何 symbol 前先跑影響分析」「UI 文字一律繁中」這種硬規則 |
| 專案層 skill（`.claude/skills/`） | pane 回 `Unknown command: /xxx`，而 `herdr agent prompt --wait` 只給你一個看不出原因的 `agent_prompt_stalled` |
| 專案層 `.mcp.json` | pane 讀不到 gitnexus / context7 等專案 MCP |
| `.claude/settings.local.json` | 權限白名單消失，`--permission-mode auto` 之外的指令全部撞 `blocked` |

複製清單至少涵蓋這幾項（`$MAIN` = 主 repo，`$WT` = worktree）：

```bash
for f in CLAUDE.md CLAUDE.local.md .mcp.json .claude local.properties .env .dev.vars node_modules; do
  [ -e "$MAIN/$f" ] && { cp -Rc "$MAIN/$f" "$WT/$f" 2>/dev/null || cp -R "$MAIN/$f" "$WT/$f"; }
done
ls -d "$WT/.claude" "$WT/CLAUDE.md" 2>&1    # 派工前實查，不要用猜的
```

> 複製整個 `.claude/` 是刻意的：settings、skills、report 都在裡面，逐項挑反而容易漏。副作用是 pane 會看到主 repo 的報告與狀態檔——唯讀性質的參考資料，無害。**唯一要注意的是別讓 pane 在 worktree 的 `.claude/` 裡寫東西然後以為主 repo 也有**，指令裡要明講產出只寫 `RESULT.md`。

`node_modules` 用 `cp -Rc`（APFS clonefile）幾乎瞬間完成，比 `npm ci` 快非常多。**`.gitnexus/` 不要複製**——它是 analyze 的產物且每個 worktree 索引獨立，需要的話在 worktree 裡跑一次 PATH 上的 `gitnexus analyze`（不要用 `node .gitnexus/run.cjs`，那個檔在新 worktree 裡不存在）。

複製完實跑一次輕量指令（`npx tsc --noEmit`、`./gradlew help`）確認工具鏈可用——比讓 pane 撞牆再回報便宜。

---

## 3. 派工

一個子任務一個 workspace，cwd 指向它的 worktree：

```bash
herdr workspace create --cwd "<worktree 絕對路徑>" --label "<短標籤>" --no-focus
# 從回傳 JSON 取 result.root_pane.pane_id
herdr agent start <label> --kind claude --pane <pane_id> \
  -- --permission-mode auto --add-dir "<主 repo 絕對路徑>"
herdr agent prompt <label> "$(cat <prompt 檔>)"
```

**所有 pane 在同一則訊息裡起完並派工**，才是真的平行。

### 規格：本 skill 唯一比 wave 版更難的地方

有票的時候，票是唯一權威，pane 自己讀，主控 Agent 省 context。**這裡沒有票**，所以：

- **規格要完整寫進派工指令**，包含你和使用者談定的每一個決策。指令裡的規格就是唯一權威。
- **驗收條件要寫成可逐條核對的清單並編號**（`AC1` / `AC2` …）。沒有編號的話 pane 的 `RESULT.md` 會寫成一段散文，你無法逐條對帳。
- **規格如果還講不清楚，就不要派工。** 回第 1 步跟使用者談完。派一份含糊的規格出去，pane 會自己補完缺口，而它補的版本你要到整合時才看見。
- 規格較長時**寫成一份 Markdown 檔放在主 repo**（例如 `.claude/report/<date>/task-spec.md`），指令裡指路過去，並靠 `--add-dir` 讓 pane 讀得到。這樣多個 pane 共享同一份規格，不會出現各自解讀。

### `--permission-mode auto`

分類器自動放行低風險指令，白名單在 worktree 的 `.claude/settings.local.json`（第 2 步複製過去的那份），兩層都沒接住時 Herdr 會回報 `blocked`，由你在第 4 步處理。

**不要預設用 `--dangerously-skip-permissions`。** 它確實讓 pane 不會停下來，但也讓「rm -rf 打錯路徑」「push 到 origin」這類動作零關卡，而 pane 的 cwd 旁邊就是使用者的主 repo。**只有使用者明確要求時才升級**，合理的升級情境是：worktree 完全離線、或白名單反覆撞牆已經拖慢整波。升級了就在收工回報裡講明白。

### `--add-dir <主 repo>`

Claude Code 的工具存取限於 cwd 及其子目錄，而規格文件、reference 專案、報告經常在主 repo 的 gitignore 目錄裡——不加這個旗標，pane 讀不到，然後它會自己編一套規格。

加了之後主 repo 對 pane 是**可讀也可寫**的，所以**指令裡必須明令「主 repo 只能讀」**。兩個 pane 同時往主 repo 寫會互相踩，而且那些改動不在任何一條分支上，整合時你看不到。

### 指令模板

見 `references/pane-prompt.md`。**每一段都是實戰換來的，特別是這幾條不要省**：

- **完整規格 + 編號的驗收條件**（本 skill 特有；wave 版這段是「自己讀票」）。
- **主 repo 唯讀**（因為 `--add-dir` 給了寫入能力，這句是唯一的防線）。
- **明講同波還有誰在跑、碰哪些檔、哪些檔獨佔**。pane 知道有鄰居才會自我克制。
- **共用檔的衝突紀律**：只准往檔尾追加、用註解標出區塊、只改最小必要行數、不准順手重排。
- **建置輸出重導到 log 再 `tail`**，不要讓數千行進 pane 的 context。
- **指路到既有的同類實作**。「有一個 X 已經用完全相同的模式做過，先把這三個檔讀完再動手，然後鏡像它」比任何抽象規範都有效。
- **不准 push、不准 merge、不准動 base 分支、不准碰別的子任務**——整合是你的職責。
- **誠實度要求要具體到痛點**。不要只說「請誠實」，要說「本專案 UI 行為零自動守門，`assembleDebug` 全綠完全不代表畫面對，你沒在實機看過就必須標未驗證」。
- **要求把可純函式驗證的部分補進既有測試**。
- **要求寫 `RESULT.md` 到 worktree 根目錄且不要 commit**，內含 commit hash、改哪些檔與為什麼、**驗收條件逐條對照（通過／部分通過／未驗證 + 實際證據）**、與規格不同的決策、處理掉的邊界情境、未驗證清單。**並要求它邊做邊寫**——pane 會 auto-compact，等做完才回想細節會失真。

---

## 4. 等待：用 Monitor 包 herdr agent wait

不要 `sleep` 輪詢，也不要反覆讀畫面：

```
Monitor({
  command: 'for a in task-a task-b; do ( herdr agent wait $a --timeout 3000000 >/dev/null 2>&1 \
             && echo "[$a] 已離開 working — 去對帳" || echo "[$a] wait 逾時或出錯" ) & done; wait',
  description: 'Claude panes 完工通知',
  timeout_ms: 3600000, persistent: false,
})
```

`herdr agent wait` 不帶 `--until` 時會等 idle / done / blocked 任一。**先回報的先整合**，不要等全部——後面的 rebase 一下就好。

### 醒來第一件事：分辨「做完了」與「卡住了」

`--permission-mode auto` 下 `blocked` 是常態，不是異常。**`wait` 返回不等於完工**，跑 `herdr agent list` 看實際狀態：

| 狀態 | 意義 | 動作 |
| --- | --- | --- |
| `idle` / `done` | 這一輪講完話了 | 讀 `RESULT.md` → 第 5 步。**沒有 RESULT.md = 沒做完**，回 pane 問 |
| `blocked` | 卡在權限提示或提問 | 見下 |
| `unknown` | Herdr 認不出來，**不代表完成** | `herdr agent read` 看畫面判斷 |
| 消失 | pane 被關 / 崩了 | 關 workspace、**留 worktree**（那是給使用者接手的失敗現場） |

**`blocked` 的處理：**

```bash
herdr agent read <label> --source detection --lines 40
```

看它在問什麼。**權限提示**：判斷該指令是否落在合理範圍（跑驗證、動自己的 worktree、讀主 repo）→ 是就 `herdr agent send-keys` 放行，並**把該指令補進 worktree 的 `.claude/settings.local.json` 白名單**，讓它下次不再問；同一批指令反覆撞牆就一次補齊整組。**規格提問**：本 skill 裡這種情況比 wave 版更常見（因為規格來自你而不是票），**代表你的指令有缺口**——能自己補的就 `herdr agent prompt` 補，涉及使用者決策的把問題原文帶回來問。

pane 若在原地打轉（`herdr agent read` 看得出來），`herdr agent prompt` 補一句更緊的指令即可，同一個 pane 保留完整脈絡。**同一個子任務補正兩次仍不達標就停下來問使用者**——多半是規格本身有歧義，那是人要決定的事。

---

## 5. 回收：審碼，然後整合

### 先看 worktree 實況，不要只讀 RESULT.md

```bash
git -C "$WT" log --oneline <base>..HEAD    # 有沒有 commit
git -C "$WT" status --short                 # 工作區乾淨嗎、有沒有誤 commit
git -C "$WT" diff --stat <base>...HEAD      # 改了什麼、範圍有沒有超出規格
```

### 審碼八項

1. **看 diff 本身**，不要看 pane 對 diff 的描述。
2. **看建置 log 的實際結尾**，不是 pane 說的「全綠」。
3. **確認測試真的執行過並數斷言數**——測試沒被執行也會 exit 0。讀 test-results XML 之類的實際產物，不要只看 `BUILD SUCCESSFUL`。
4. **確認 gitignored 檔沒被 commit**（`RESULT.md`、`.env`、`local.properties` 最常被誤 commit）。
5. **診斷「超出規格範圍」是必要還是順手。** 判準不是「有沒有超出」而是「有沒有正當理由」。**驗證方式是逐行比對**——若拆檔前後只差一行函式名，那就是忠實搬移而非偷渡重構，風險警示可以解除。
6. **找出「落在被排除閘門盲區」的改動。** 這是本工作流最大的結構性風險。你在第 2 步排除了幾條閘門，若 pane 的改動剛好落在那些閘門本該覆蓋的範圍，那段程式碼就是**零執行期覆蓋**。此時要親自讀碼推資料流、對 schema、檢查邊界，並在收工回報裡**明講「這段沒有任何一次真實執行」**。
7. **地基型子任務要額外讀碼並補測 pane 標「未驗證」的項目。** 型別定義、共用演算法、核心 helper 錯了會污染所有下游，而錯誤形式往往是「編譯過、測試過、語意錯」。**pane 標未驗證而其他子任務會直接踩到的項目，就是你該補的那一項。**
8. **同模型審自己的碼會同盲點——對抗來源要另外找。** pane 是 Claude、你是 Claude、pane 的自審也是 Claude。三層都同一個模型，意味著**「它覺得對」與「你覺得對」高度相關**。三個補救方式，**至少用一個**：

| 做法 | 什麼時候用 | 怎麼做 |
| --- | --- | --- |
| **Codex 對抗複查（最強）** | 地基型、演算法、安全相關 | 回收時對 diff 跑 `codex:rescue`（或在 pane 的指令裡要求它自己跑一輪 codex review），明講「請證明這段是錯的」而不是「請 review」 |
| **執行證據取代判斷** | 任何子任務 | 不問「這樣對嗎」，改問「跑出來是什麼」。實跑、數斷言數、對輸出——執行結果不受模型盲點影響 |
| **反向舉證式自審** | 便宜、每個都做 | 你自己讀 diff 時，把問題從「這寫得好嗎」換成「**給我一組會讓它壞掉的輸入**」。舉不出來才算過 |

**「pane 的 RESULT.md 說驗收條件全過」的證據力很低**——它的判準和你的判準來自同一個分布。要嘛有執行證據，要嘛有異質來源背書，兩者皆無就標「未驗證」。

### 整合：rebase + fast-forward，一個一個來

```bash
git -C "$WT" rebase <base>
git -C "$MAIN" merge --ff-only <branch>
```

**合併順序照第 1 步的風險分析**：低風險先進；共用檔的子任務**新增內容少的先合、多的 rebase 上去**，衝突面較小。

**base 分支有未提交改動時的 stash dance。** `--ff-only` 不允許被合併動到的檔案帶有本地改動：

```bash
git stash push -m "<描述>" -- <只有那個衝突檔>
git merge --ff-only <branch>
git stash pop
```

只 stash 真正衝突的那個檔，不要整個工作區。pop 之後**實查使用者的改動是否完整還原**並在回報裡交代。

**共用檔的 add/add 衝突有個固定形狀**：兩個子任務都在檔尾同一個插入點追加，git 會把兩者共用的結尾行（CSS 的 `}`、陣列的 `]`）合在一起而報衝突。**解法是兩塊都保留、各自補回自己的結尾行**，順序照合併順序。解完後 `grep -c "^<<<<<<<\|^=======$\|^>>>>>>>"` 確認無殘留，並**在 worktree 內先跑過建置閘門才合進 base**。

**每次合併後在 base 分支上重跑驗證，並比對斷言數。** 各自 worktree 綠不代表合起來綠。斷言數變少就是回歸訊號，要停下來查。

### 收尾

**合併完立刻 `git worktree remove` 並 `herdr workspace close <id>`**，別堆積。順序不要反——反了的話 worktree 的 cwd 會消失但 pane 還活著。

**還有下一波的話，把這一波的產出寫成一段「已解鎖」交接文字帶進下一波的派工指令**：現在可以直接用什麼（具體檔案路徑與匯出名稱、可以照抄的既有實作）、**該避開的坑**（你審碼時發現的邊界、效能特性、會誤觸的機制）、以及**有哪些未驗證項目**（讓下一波知道遇到問題時該不該歸因給自己）。**這是分波推進最大的複利，而本 skill 沒有票可以掛，所以它只存在於你的 context 裡——要寫下來。** 波次多的話寫成主 repo 的一份 Markdown，下一波用 `--add-dir` 讀。

---

## 6. 收工回報

**例行成功用一兩行帶過**：commit hash、閘門結果。

**只有這幾種情況才展開**：真的失敗、發現會影響決策的風險、需要使用者決定的事（要不要 push、要不要刪已合併分支、要不要開下一波）。**已經提醒過且使用者已做決定的事不要再提。**

**未驗證項目原樣保留**——不要因為合併成功就把「未實機驗證」升級成通過。

需要使用者親自做的事要單獨點出來（實機驗證、外部主控台設定、憑證這類營運動作），因為程式碼這側做不到。

**若這一波曾把某個 pane 升級成 `--dangerously-skip-permissions`，收工時要講。**

發現值得記住的專案特定坑就寫進記憶，下次不用再撞一遍。

---

## 反模式

| 別做 | 為什麼 |
| --- | --- |
| 規格還在浮動就派工 | 沒有票當契約，pane 會自己補完缺口，而你要到整合時才看見它補的版本 |
| 驗收條件寫成散文不編號 | pane 的 `RESULT.md` 會回一段散文，你無法逐條對帳 |
| 沒跑 `herdr integration install claude` 就開始 | `agent_status` 停在 `unknown`，只能靠讀畫面猜完工 |
| 忘記把 `.claude/` 與 `CLAUDE.md` 複製進 worktree | 它們多半在 gitignore；pane 會在零專案指令、零白名單、零 MCP 的狀態下工作，而且沒有任何錯誤訊息 |
| 沒給 `--add-dir <主 repo>` | pane 讀不到 gitignore 目錄裡的規格文件，然後自己編一套 |
| 給了 `--add-dir` 卻沒明令主 repo 唯讀 | 那個旗標同時給了寫入能力，兩個 pane 會在主 repo 互相踩，而且改動不在任何分支上 |
| 預設用 `--dangerously-skip-permissions` | pane 的 cwd 旁邊就是使用者的主 repo；沒有使用者明確要求就不要拿掉關卡 |
| 把 `wait` 返回當成完工 | `auto` 模式下 `blocked` 也會讓 wait 返回；一律 `herdr agent list` 對帳 |
| 照專案文件把全部閘門掛上 | 文件常與現實脫節；每個 pane 都會撞到不是自己造成的紅燈 |
| 把有依賴的子任務放同一波 | 下游 pane 會自己造一份上游還不存在的東西，整合時出現兩份實作 |
| 用 `sleep` 或反覆讀畫面判斷完工 | 有 `herdr agent wait` + `Monitor` 就不必猜 |
| 分開送 pane 的啟動與派工訊息 | 會變成串行，白費整個 skill 的意義 |
| **把 Claude pane 的自審當成獨立驗證** | 同一個模型的判準高度相關；要嘛執行證據、要嘛異質來源，皆無就標未驗證 |
| 相信「測試通過」而不數斷言數 | 測試沒被執行也會 exit 0 |
| 讓 pane 自己 merge 或動 base 分支 | 併發寫 base 分支會互相覆蓋 |
| 把「編譯過」寫成驗收通過 | 視覺與實機行為完全沒驗到，日後回查會被誤導 |
| 忽略落在被排除閘門盲區的改動 | 那段程式碼零執行期覆蓋，而綠燈會讓人以為它被驗過了 |
| 在本 skill 裡沿用票券流程 | 單次任務沒有票，別去推狀態、寫實作紀錄註解或找下游解鎖 |
| 下一波開始前沒寫交接文字 | 沒有票可以掛，上一波的審碼發現只存在你的 context 裡，compact 之後就消失了 |

---

## 參考檔

- `references/pane-prompt.md` —— Claude pane 派工指令模板（無票版），逐段說明為什麼要有那一段
- `references/herdr-runtime.md` —— 已實查的 `herdr` CLI 契約與 Claude pane 特有的旗標
