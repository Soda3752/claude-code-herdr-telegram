# fleet：管理所有 Telegram 總管

所有總管（Agents、支付專案、DemoShop、DemoTeam⋯）的設定都從一份清單來：

```
~/.claude/channels/masters.json   ← 唯一來源，要改設定就改這裡
```

| 從清單衍生 | 誰產生 |
| --- | --- |
| `~/.claude/channels/pane-routes.json`（子 pane 回報送給哪隻總管） | `fleet.ts sync` |
| 每隻總管 `access.json` 的群組規則（主聊天室要 @、topic 不用 @） | `fleet.ts sync` |
| 新總管的 `start.sh`、狀態目錄、`.env`、`access.json` | `fleet.ts new` |
| 重開機復原的總管名單 | `restore.sh` 直接讀清單 |

## 指令

```sh
F=~/Desktop/Projects/Agents/tools/fleet/fleet.ts

bun $F list      # 列出所有總管
bun $F doctor    # 檢查所有總管設定是否一致，有問題時結束碼 1
bun $F sync      # 修好 doctor 說「sync 可修」的項目
```

### 建新總管

```sh
bun $F new --name writer --dir ~/Desktop/Projects/Writer --token <BotFather 給的 token> [--workspace "文章寫手"]
```

1. 驗 token，取得 bot 名稱
2. 等你把 bot 加進新群組並在群組 @ 它一次，自動抓群組 ID（已知可用 `--group-id -100…` 跳過）
3. 寫狀態目錄 `~/.claude/channels/telegram-<name>/`（`.env` 權限 600、`access.json` 套共用規則，DM 允許名單沿用 Agents 總管）
4. 依範本寫 `<dir>/start.sh`（已存在且不同時停下，要覆蓋加 `--force`）
5. 加進 `masters.json`，重產路由表
6. 用 `restore.sh --only <name>` 開 Herdr workspace、啟動總管、按掉開機提示（含新資料夾的信任提示）、確認 bot 上線

加 `--no-start` 只寫設定不啟動。

## masters.json 格式

```json
{
  "policy": {
    "dmPolicy": "allowlist",
    "group": { "requireMention": false, "allowFrom": [], "membersCanUseCommands": true, "mentionOnlyTopics": ["General"] }
  },
  "masters": [
    { "name": "agents", "dir": "/Users/…/Agents", "workspace": "Agents", "stateDir": "/Users/…/.claude/channels/telegram", "groupId": "-100…", "bot": "my_master_bot", "default": true }
  ]
}
```

- `default: true` 只能有一隻（Agents 總管）：用外掛的預設狀態目錄、不需要路由，`start.sh` 是手寫的。
- `mentionOnlyTopics` 是「至少要有」：各總管可以多加（例如支付專案的「群組討論」），`sync` 只補不刪；`writeOnlyTopics` 等其他群組欄位不動。
