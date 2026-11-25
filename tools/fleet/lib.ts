// fleet：總管清單（masters.json）與從它衍生的設定。
//
// masters.json 是唯一來源，記錄每隻總管（名稱、資料夾、workspace、狀態目錄、群組）與共用規則。
// 從它產生、不要手改的東西：
//   - 路由表 pane-routes.json（pane-report 依 workspace／資料夾把回報送給對的總管）
//   - 每隻總管 access.json 裡的群組共用規則
//   - 非預設總管的 start.sh
// restore.sh 也直接讀 masters.json。

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const AGENTS_REPO = join(dirname(import.meta.dir), "..");

export interface GroupPolicy {
  requireMention: boolean;
  allowFrom: string[];
  membersCanUseCommands: boolean;
  /** 只讀 @ 的 topic；每隻總管至少要有這些，可以多。 */
  mentionOnlyTopics: string[];
}

export interface Master {
  name: string;
  dir: string;
  workspace: string;
  stateDir: string;
  groupId: string;
  bot?: string;
  /** Agents 總管：用外掛的預設狀態目錄，start.sh 是手寫的特例，不由範本產生。 */
  default?: boolean;
}

export interface Fleet {
  policy: { dmPolicy: string; group: GroupPolicy };
  masters: Master[];
}

export function channelsDir(home = homedir()): string {
  return join(home, ".claude", "channels");
}

export function fleetFile(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.HERDR_MASTERS_FILE?.trim() || join(channelsDir(home), "masters.json");
}

export function routesFile(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.PANE_ROUTES_FILE?.trim() || join(channelsDir(home), "pane-routes.json");
}

export function loadFleet(file: string): Fleet {
  const f = JSON.parse(readFileSync(file, "utf8")) as Fleet;
  const errors = validateFleet(f);
  if (errors.length) throw new Error(`${file} 格式錯誤：\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  return f;
}

export function validateFleet(f: Fleet): string[] {
  const errors: string[] = [];
  if (!f?.policy?.group || !f.policy.dmPolicy) errors.push("缺少 policy.dmPolicy 或 policy.group");
  if (!Array.isArray(f?.masters)) return [...errors, "masters 必須是陣列"];
  for (const key of ["name", "dir", "workspace", "stateDir", "groupId"] as const) {
    const seen = new Set<string>();
    for (const m of f.masters) {
      if (typeof m[key] !== "string" || !m[key]) errors.push(`總管 ${m.name ?? "?"} 缺少 ${key}`);
      else if (seen.has(m[key])) errors.push(`${key} 重複：${m[key]}`);
      else seen.add(m[key]);
    }
  }
  if (f.masters.filter((m) => m.default).length !== 1) errors.push("必須剛好有一隻 default 總管（Agents）");
  for (const m of f.masters) if (m.name && !/^[a-z][a-z0-9-]*$/.test(m.name)) errors.push(`名稱只能用小寫英數與 -：${m.name}`);
  return errors;
}

/** 先寫暫存檔再改名，讀的人不會讀到寫一半的檔。 */
export function writeJson(file: string, data: unknown, mode = 0o600): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  renameSync(tmp, file);
}

export function saveFleet(file: string, f: Fleet): void {
  const errors = validateFleet(f);
  if (errors.length) throw new Error(`總管清單不合法，未寫入：\n${errors.join("\n")}`);
  writeJson(file, f, 0o644);
}

/** 路由表：每隻非預設總管一筆 workspace 路由、一筆資料夾路由。預設總管不用路由（就是預設檔）。 */
export function generateRoutes(f: Fleet): { routes: Array<{ workspace?: string; cwd?: string; eventsFile: string }> } {
  const others = f.masters.filter((m) => !m.default);
  const events = (m: Master) => join(m.stateDir, "pane-events.jsonl");
  return {
    routes: [
      ...others.map((m) => ({ workspace: m.workspace, eventsFile: events(m) })),
      ...others.map((m) => ({ cwd: m.dir, eventsFile: events(m) })),
    ],
  };
}

/**
 * 把共用規則套到一份 access.json：dmPolicy、這隻總管群組的 requireMention／allowFrom／membersCanUseCommands
 * 換成規則值，mentionOnlyTopics 補上規則要求的項目。群組其他欄位（writeOnlyTopics 等）與 DM 允許名單不動。
 */
export function applyPolicy(access: any, f: Fleet, m: Master): any {
  const p = f.policy.group;
  const groups = { ...(access.groups ?? {}) };
  const g = { ...(groups[m.groupId] ?? {}) };
  g.requireMention = p.requireMention;
  g.allowFrom = [...p.allowFrom];
  g.membersCanUseCommands = p.membersCanUseCommands;
  const topics: string[] = Array.isArray(g.mentionOnlyTopics) ? [...g.mentionOnlyTopics] : [];
  for (const t of p.mentionOnlyTopics) if (!topics.includes(t)) topics.push(t);
  g.mentionOnlyTopics = topics;
  groups[m.groupId] = g;
  return { ...access, dmPolicy: f.policy.dmPolicy, groups, allowFrom: access.allowFrom ?? [], pending: access.pending ?? {} };
}

/** access.json 與共用規則的差異，一條一句。空陣列＝一致。 */
export function policyDiff(access: any, f: Fleet, m: Master): string[] {
  const out: string[] = [];
  const p = f.policy.group;
  if (access?.dmPolicy !== f.policy.dmPolicy) out.push(`dmPolicy 是 ${access?.dmPolicy}，規則是 ${f.policy.dmPolicy}`);
  const g = access?.groups?.[m.groupId];
  if (!g) return [...out, `access.json 沒有群組 ${m.groupId}`];
  if (g.requireMention !== p.requireMention) out.push(`requireMention 是 ${g.requireMention}，規則是 ${p.requireMention}`);
  if (g.membersCanUseCommands !== p.membersCanUseCommands) out.push(`membersCanUseCommands 是 ${g.membersCanUseCommands}，規則是 ${p.membersCanUseCommands}`);
  if (JSON.stringify(g.allowFrom ?? []) !== JSON.stringify(p.allowFrom)) out.push(`群組 allowFrom 是 ${JSON.stringify(g.allowFrom)}，規則是 ${JSON.stringify(p.allowFrom)}`);
  const missing = p.mentionOnlyTopics.filter((t) => !(g.mentionOnlyTopics ?? []).includes(t));
  if (missing.length) out.push(`mentionOnlyTopics 少了 ${missing.join("、")}`);
  const extra = Object.keys(access.groups).filter((id) => id !== m.groupId);
  if (extra.length) out.push(`多了別的群組 ${extra.join("、")}`);
  return out;
}

/** 非預設總管的 start.sh。寫死 $HOME 相對路徑，搬到別台電腦也能用。 */
export function renderStartSh(m: Master, home = homedir()): string {
  const rel = (p: string) => (p.startsWith(home + "/") ? `$HOME/${p.slice(home.length + 1)}` : p);
  return `#!/usr/bin/env bash
# 啟動「${m.workspace}」總管：帶 Telegram channel 的 Claude Code
# 由 Agents/tools/fleet/fleet.ts new 依 masters.json 產生。範本在 tools/fleet/lib.ts，fleet.ts doctor 會檢查關鍵設定。
# 用獨立的 bot${m.bot ? `（@${m.bot}）` : ""}與狀態目錄，不跟其他總管搶 bot；外掛程式碼共用 Agents repo 的 fork 版。
cd "$(dirname "$0")" || exit 1
AGENTS_REPO="${rel(AGENTS_REPO)}"
STATE_DIR="${rel(m.stateDir)}"

# record-master hook 靠這個名稱登記 session，重開機後 restore.sh 才接得回原對話
export HERDR_MASTER_NAME=${m.name}

# PANE_EVENTS_FILE 要分開，否則會跟總管讀同一份 pane 回報
MCP=$(cat <<JSON
{"mcpServers":{"telegram":{"command":"bun","args":["run","--cwd","$AGENTS_REPO/plugins/telegram","--shell=bun","--silent","start"],"env":{"TELEGRAM_STATE_DIR":"$STATE_DIR","PANE_EVENTS_FILE":"$STATE_DIR/pane-events.jsonl"}}}}
JSON
)
exec claude \\
  --mcp-config "$MCP" \\
  --dangerously-load-development-channels server:telegram \\
  --dangerously-skip-permissions "$@"
`;
}

/** start.sh 的關鍵設定，doctor 用來比對（不要求逐字相同，手寫的 Agents 版也能檢查）。 */
export function startShProblems(text: string, m: Master, home = homedir()): string[] {
  const out: string[] = [];
  const expand = (s: string) => s.replace(/\$HOME|\$\{HOME\}/g, home);
  if (!new RegExp(`^export HERDR_MASTER_NAME=${m.name}\\s*$`, "m").test(text)) out.push(`沒有 export HERDR_MASTER_NAME=${m.name}`);
  if (!/--dangerously-skip-permissions/.test(text.replace(/^.*TELEGRAM_PLUGIN[\s\S]*?^fi$/m, ""))) out.push("沒有 --dangerously-skip-permissions");
  if (!/--dangerously-load-development-channels server:telegram/.test(text)) out.push("沒有 --dangerously-load-development-channels server:telegram");
  if (!/plugins\/telegram/.test(text)) out.push("沒有載入 Agents 的 fork 版外掛");
  if (m.default) {
    if (/TELEGRAM_STATE_DIR/.test(text)) out.push("預設總管不該設 TELEGRAM_STATE_DIR");
  } else {
    const sd = /^STATE_DIR="([^"]+)"/m.exec(text)?.[1];
    if (!sd) out.push("沒有 STATE_DIR");
    else if (expand(sd) !== m.stateDir) out.push(`STATE_DIR 是 ${expand(sd)}，清單是 ${m.stateDir}`);
    if (!/"PANE_EVENTS_FILE":"\$STATE_DIR\/pane-events.jsonl"/.test(text)) out.push("PANE_EVENTS_FILE 沒指到自己的狀態目錄");
  }
  return out;
}

export function readJsonOr<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function envHasToken(stateDir: string): boolean {
  const f = join(stateDir, ".env");
  return existsSync(f) && /^TELEGRAM_BOT_TOKEN=\S+/m.test(readFileSync(f, "utf8"));
}
