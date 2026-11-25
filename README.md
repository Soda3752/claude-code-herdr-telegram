# herdr-telegram-master

用 Telegram 遙控你電腦上所有的 Claude Code。

一隻常駐的 Claude（「總管」）跑在 [Herdr](https://herdr.dev) 裡，透過你自己的 Telegram bot 跟你對話。你不在電腦前時，可以從手機做這些事：

- 問進度：總管讀各個 pane 的畫面，整理後回報給你
- 回答問題：pane 卡在需要你決定的地方時，總管把選項做成按鈕送到 Telegram，你按完答案會送回那個 pane
- 派工：在 Telegram 交代的工作，總管會送進指定的 pane，或開一個新 pane 來做
- 一個專案一個 topic：在群組裡，每個專案有自己的 topic，由一隻「專案 Agent」負責

支援 macOS 與 Windows。Windows 版目前**未實測**，請見文末說明。

## 架構

```
手機 Telegram
   │  （你的 bot）
   ▼
總管 Claude ── 由 start.sh／start.ps1 啟動，載入 plugins/telegram（MCP + channel）
   │  herdr CLI
   ▼
Herdr ── workspace「Agents」：總管
     ├─ workspace「專案 A」：專案 Agent ⇄ Telegram topic「專案 A」
     │                       └─ 實作 pane（用 tools/pane-report 回報）
     └─ workspace「專案 B」：…
```

| 路徑 | 內容 |
| --- | --- |
| `start.sh`／`start.ps1` | 啟動總管（macOS／Windows） |
| `plugins/telegram/` | Telegram 外掛（官方 telegram 外掛的 fork，加上 topic、按鈕問卷、pane 回報等功能） |
| `tools/pane-report/` | pane 回報用的 CLI：進度、卡住、完工 |
| `tools/restart-topic-agents/` | 一次重啟所有專案 Agent |
| `skills/` | 安裝時複製到 `~/.claude/skills/` 的 skill |
| `.claude/skills/install-herdr-master/` | 安裝流程（在 repo 裡說「幫我安裝」觸發） |
| `scripts/` | 安裝輔助腳本：doctor、detect-ids、write-config、render |
| `CLAUDE.template.md` | 總管的角色說明範本，安裝時產生 `CLAUDE.md` |

## 安裝

整個流程約 15～20 分鐘，大部分時間花在 Telegram 上建 bot 與群組。

### 你需要準備

- 一個 Telegram 帳號
- Claude 帳號（Pro／Max，或 API key）

### macOS

1. 安裝 herdr：

   ```sh
   curl -fsSL https://herdr.dev/install.sh | sh
   ```

   也可以用 `brew install herdr`。

2. 安裝 bun 與 Claude Code：

   ```sh
   curl -fsSL https://bun.sh/install | bash
   curl -fsSL https://claude.ai/install.sh | bash
   ```

3. 下載這個 repo：

   ```sh
   git clone https://github.com/Soda3752/claude-code-herdr-telegram.git
   ```

4. 開啟 herdr，在 herdr 裡進入 repo 資料夾，然後啟動 claude：

   ```sh
   cd claude-code-herdr-telegram
   claude
   ```

5. 對 claude 說：**幫我安裝**

### Windows

1. 用 PowerShell 安裝 herdr：

   ```powershell
   powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"
   ```

   公司電腦有端點防護擋下時，請看 [Windows beta 說明](https://herdr.dev/docs/windows-beta/)。

2. 安裝 bun、Claude Code、git：

   ```powershell
   powershell -c "irm bun.sh/install.ps1 | iex"
   irm https://claude.ai/install.ps1 | iex
   winget install Git.Git
   ```

3. **關掉並重新開啟終端機**，讓新指令生效。

4. 下載這個 repo：

   ```powershell
   git clone https://github.com/Soda3752/claude-code-herdr-telegram.git
   ```

5. 開啟 herdr，在 herdr 裡進入 repo 資料夾，然後啟動 claude：

   ```powershell
   cd claude-code-herdr-telegram
   claude
   ```

6. 對 claude 說：**幫我安裝**

### 「幫我安裝」會做什麼

Claude 會照 `.claude/skills/install-herdr-master/SKILL.md` 一步一步帶你做完。需要你動手的地方，它會停下來問你：

1. 檢查 herdr、bun、claude、git，缺的會給你安裝指令。**herdr 沒裝好不會往下走**
2. 安裝 herdr 的 Claude hook，讓 herdr 能判斷每個 pane 的 Claude 是在工作、閒置還是卡住
3. 安裝相依 skill：herdr 官方 skill、`herdr@soda-skills` plugin
4. 帶你用 @BotFather 開一個 bot，取得 token
5. 帶你建一個開啟「主題（Topics）」的群組，把 bot 設為管理員。腳本會自動抓出你的 user_id 與群組 id，寫好設定
6. 產生 `CLAUDE.md`，把 skill 裝到 `~/.claude/skills/`
7. 最後檢查一次所有設定
8. 在 herdr 的 `Agents` workspace 啟動總管，請你從 Telegram 傳一句話測試

### 設定 Telegram：bot、群組 topic、管理員

「幫我安裝」會帶你做這段；手動安裝也要先做完這段。全程在 Telegram App 裡操作，約 5 分鐘。

#### 1. 建立 bot

1. 在 Telegram 搜尋 **@BotFather**，傳 `/newbot`。
2. 輸入顯示名稱，例如 `我的總管`。
3. 輸入 username，必須以 `bot` 結尾，例如 `jane_master_bot`。
4. BotFather 回傳一串 token，形狀像 `123456789:AAH...`。**token 是機密**，只貼給安裝流程，不要寫進 repo 或傳給別人。
5. 再傳 `/setprivacy` 給 BotFather，選剛建的 bot，選 `Disable`。沒關掉的話，bot 在群組裡只看得到 `/指令` 和 @ 它的訊息。

token 外洩時，對 BotFather 傳 `/revoke` 換一組新的，再重跑 `write-config.ts`。

#### 2. 建立群組並開啟 topic

1. 用你自己的帳號**私訊** bot，傳任意一句話，例如 `hi`。這一步讓腳本抓得到你的 user_id。
2. 新建一個群組，把 bot 加進去。
3. 開啟群組設定 →「編輯」→ 打開「主題（Topics）」。開啟後群組會變成「超級群組」，群組 id 以 `-100` 開頭。
4. 每個專案的 topic 不用手動建。在專案的 claude 說「綁 telegram topic」，bot 會自動建同名 topic。

#### 3. 把 bot 設為群組管理員

1. 群組設定 →「管理員」→「新增管理員」→ 選你的 bot。
2. 至少勾選這兩項權限：
   - **管理主題（Manage Topics）**：bot 才能建立、改名、關閉 topic
   - **刪除訊息（Delete Messages）**：bot 才能清掉自己的狀態卡等舊訊息
3. 儲存後，在群組傳一句 `@<bot username> hi`。

#### 4. 抓 id、設定誰能下指令

總管**還沒啟動**時執行（總管在跑時會拿到 409 Conflict）：

```sh
bun scripts/detect-ids.ts --token <token>
```

輸出會列出 bot 名稱、傳過訊息的人的 user_id、群組的 chat_id。列表是空的就再傳一句後重跑。

接著用 `write-config.ts` 寫設定（見下方「手動安裝」）。誰能下指令由 `~/.claude/channels/telegram/access.json` 決定：

| 欄位 | 意思 |
| --- | --- |
| `allowFrom` | 允許私訊 bot 下指令的 user_id 清單。只放你自己（和你信任的人） |
| `groups.<群組 id>.allowFrom` | 群組裡誰的訊息算指令。空陣列 `[]` 代表群組所有成員都能下指令 |
| `groups.<群組 id>.requireMention` | `true` 時，主聊天室要 @bot 才會回；topic 裡不用 @ |

要加人時，請那個人先私訊 bot 一句話，重跑 `detect-ids.ts` 拿到他的 user_id，再加進 `allowFrom`。改完要重開總管才會生效。

### 手動安裝

不想讓 Claude 帶著做，可以自己跑腳本，順序跟上面一樣：

```sh
bun scripts/doctor.ts                                   # 看缺什麼
herdr integration install claude
npx skills add herdrdev/herdr -g
claude plugin marketplace add Soda3752/skills
claude plugin install herdr@soda-skills
bun scripts/detect-ids.ts --token <token>               # 總管啟動前跑
bun scripts/write-config.ts --token <token> --user-id <你的 id> --group-id <群組 id>
bun scripts/render.ts --bot-username <bot 名稱> --chat-id <群組 id>
bun scripts/doctor.ts                                   # 全部 ✅ 就可以啟動
```

設定檔放在 `~/.claude/channels/telegram/`（Windows：`%USERPROFILE%\.claude\channels\telegram\`）：

- `.env`：bot token
- `access.json`：誰可以下指令

這兩個檔案都不在 repo 裡，也不要 commit 進去。

## 日常使用

### 啟動總管

總管要跑在 herdr 裡 label 為 `Agents` 的 workspace：

- macOS：在 repo 資料夾執行 `./start.sh`
- Windows：執行 `powershell -ExecutionPolicy Bypass -File .\start.ps1`

直接打 `claude` 不會載入 Telegram 外掛，收不到訊息。

### 常用的話

| 在哪裡說 | 說什麼 | 會發生什麼 |
| --- | --- | --- |
| Telegram（私訊或群組） | 「各 pane 進度？」 | 總管讀畫面、整理後回報 |
| Telegram | 「叫 X 專案的 pane 繼續下一步」 | 總管問你確認後，把指令送進 pane |
| 任何專案的 claude（在 herdr 裡） | 「綁 telegram topic」 | 群組出現同名 topic，由專案 Agent 接手 |
| 任何專案的 claude（在 herdr 裡） | 「重開總管」 | 總管被關掉時，把它重新開起來 |
| Telegram | `/status`、`/restart`、`/help` | 看總管狀態、重啟總管、列出所有指令 |

### pane 怎麼回報

被總管或專案 Agent 管的 pane，用 `tools/pane-report` 回報：

```sh
bun tools/pane-report/pane-report.ts progress --summary "做到一半"
bun tools/pane-report/pane-report.ts block --kind needs_input --summary "要你決定" \
  --question "用 A 還是 B？" --choice "A" --choice "B" --recommended 0
bun tools/pane-report/pane-report.ts complete --summary "完成" --verification "測試全過" --residual-risk "無"
```

完整格式請看 `plugins/telegram/docs/pane-report-protocol.md`。

### 多個總管（每個團隊一隻 bot）

一個團隊群組配一隻自己的 bot 和總管時，用 `tools/fleet` 管理。所有總管的設定都寫在 `~/.claude/channels/masters.json` 一份清單裡：

```sh
bun tools/fleet/fleet.ts new --name writer --dir ~/Projects/Writer --token <BotFather 給的 token>  # 建新總管
bun tools/fleet/fleet.ts doctor   # 檢查設定是否一致
bun tools/fleet/fleet.ts sync     # 修好 doctor 找到的問題
```

詳細說明見 `tools/fleet/README.md`。

### 重開機後復原、休眠（macOS）

`tools/herdr-restore` 把所有總管接回原對話：

- 雙擊 `tools/herdr-restore/復原 Herdr 環境.command`：開管理視窗。每個群組一張卡，可以復原、重啟、休眠、刪除總管和底下的 pane，也顯示各自吃多少記憶體。需要 `uv`。
- 終端機：`tools/herdr-restore/menu.sh` 是同樣功能的文字選單。
- 休眠：停掉 Claude 釋放記憶體，對話紀錄留著，之後按「復原」接回原對話。

## 疑難排解

| 症狀 | 檢查 |
| --- | --- |
| Telegram 傳訊息沒回應 | 總管有沒有在跑？`~/.claude/channels/telegram/plugin.log` 有沒有錯誤？ |
| `409 Conflict` | 有兩個程式在用同一個 bot。全域設定不能啟用官方 telegram 外掛（`bun scripts/doctor.ts` 會檢查）；同一個 bot 也不能在兩台電腦同時跑總管 |
| 群組裡沒反應 | bot 要是管理員；@BotFather `/setprivacy` 要設成 Disable；群組主頻道的訊息要 @bot |
| topic 沒建出來 | 群組要開啟「主題」，bot 要有「管理主題」權限 |
| pane 狀態判斷不準 | 重跑 `herdr integration install claude`，再重開 claude |
| 不確定哪裡壞了 | `bun scripts/doctor.ts` |

## Windows 說明（未實測）

Windows 的支援是照 herdr 與 Claude Code 的 Windows 版行為寫的，**還沒有在真的 Windows 電腦上跑過完整流程**。已知差異：

- 啟動腳本是 `start.ps1`。MCP 設定會先寫成暫存檔再傳給 claude，避開 PowerShell 5.1 不會跳脫雙引號的問題
- 總管 `/restart` 時，會在 pane 裡打 `powershell -File start.ps1`，不用 `&&`
- 清除殘留的 bot 程序時，用 PowerShell 的 `Get-CimInstance` 查命令列，Windows 沒有 `ps`
- 設定檔不能用 chmod 鎖權限，只能靠它放在使用者目錄底下
- 部分 skill（例如 herdr 官方 skill、soda-skills）的範例是 bash 寫法，Claude 在 Windows 上要自行換成 PowerShell

遇到問題請開 issue，附上 `plugin.log` 與 `bun scripts/doctor.ts` 的輸出。**token 要先遮掉。**

## 授權

`plugins/telegram` 改自 Anthropic 的 [claude-plugins-official](https://github.com/anthropics/claude-plugins-official) telegram 外掛，以 Apache-2.0 授權，見 `plugins/telegram/LICENSE`。
