// 事件檔的路徑解析與附加寫入。路徑解析給讀取端（DEMO-602 外掛）共用。

import { closeSync, mkdirSync, openSync, readFileSync, writeSync, constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { serializeEvent, validateEvent, type PaneEvent } from "./events.ts";

export const EVENTS_FILE_ENV = "PANE_EVENTS_FILE";
export const ROUTES_FILE_ENV = "PANE_ROUTES_FILE";

/**
 * 事件檔路徑，依序：
 * 1. 環境變數 PANE_EVENTS_FILE
 * 2. 查路由表（$PANE_ROUTES_FILE，預設 ~/.claude/channels/pane-routes.json）：
 *    a. workspace 名稱完全相同的路由（pane 在別的資料夾工作也算）
 *    b. cwd 落在哪個資料夾底下，多筆符合取最長的
 * 3. ~/.claude/channels/telegram/pane-events.jsonl（Agents 總管）
 *
 * 路由表存在是因為 Herdr 重開機復原 pane 時不會帶回 PANE_EVENTS_FILE，
 * 專案總管底下的子 pane 回報會掉回預設檔，送錯總管。
 * 讀取端（外掛）不給 cwd 與 workspace，只看環境變數與預設值。
 */
export function resolveEventsFile(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  cwd?: string,
  workspace?: string,
): string {
  const override = env[EVENTS_FILE_ENV];
  if (override && override.trim()) return override;
  if (cwd || workspace) {
    const routes = loadRoutes(env[ROUTES_FILE_ENV]?.trim() || join(home, ".claude", "channels", "pane-routes.json"));
    const routed = (workspace && routeByWorkspace(routes, workspace)) || (cwd && routeByCwd(routes, cwd));
    if (routed) return routed;
  }
  return join(home, ".claude", "channels", "telegram", "pane-events.jsonl");
}

/** 一筆路由給 workspace（Herdr 的 workspace 名稱）或 cwd 其中之一。 */
interface Route {
  workspace?: string;
  cwd?: string;
  eventsFile: string;
}

/**
 * 路由表格式：{"routes":[{"workspace":"DemoTeam","eventsFile":"…"},{"cwd":"/abs/dir","eventsFile":"…"}]}。
 * 檔案不存在或格式錯就當沒有路由；欄位不對的單筆略過。
 */
function loadRoutes(routesFile: string): Route[] {
  let routes: unknown;
  try {
    routes = JSON.parse(readFileSync(routesFile, "utf8")).routes;
  } catch {
    return [];
  }
  if (!Array.isArray(routes)) return [];
  return routes.filter((r): r is Route => typeof r?.eventsFile === "string" && r.eventsFile !== "");
}

function routeByWorkspace(routes: Route[], workspace: string): string | undefined {
  return routes.find((r) => typeof r.workspace === "string" && r.workspace === workspace)?.eventsFile;
}

function routeByCwd(routes: Route[], cwd: string): string | undefined {
  let best: { dir: string; eventsFile: string } | undefined;
  for (const r of routes) {
    if (typeof r.cwd !== "string" || !r.cwd) continue;
    const dir = r.cwd.replace(/\/+$/, "");
    if (cwd !== dir && !cwd.startsWith(dir + "/")) continue;
    if (!best || dir.length > best.dir.length) best = { dir, eventsFile: r.eventsFile };
  }
  return best?.eventsFile;
}

/**
 * 驗證後把事件附加成事件檔的一行。
 *
 * 併發安全靠 O_APPEND + 單次 write：整行先組成一個 buffer，用一次 write(2) 寫出。
 * O_APPEND 讓「移到檔尾」與「寫入」成為同一個原子動作，兩個程序不會寫到同一個位置；
 * 本機檔案系統上一次 write 的內容也不會被另一個程序的 write 切開。
 * 若 write 回報只寫了部分位元組（磁碟滿等），直接丟錯，不補寫——補寫的第二次 write
 * 就可能跟別人的行交錯。
 */
export function appendEvent(event: PaneEvent, file: string = resolveEventsFile()): void {
  const result = validateEvent(event);
  if (!result.ok) throw new Error(`事件格式不合法：${result.errors.join("；")}`);

  const buf = Buffer.from(serializeEvent(event), "utf8");
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
  try {
    const written = writeSync(fd, buf, 0, buf.length);
    if (written !== buf.length) {
      throw new Error(`寫入不完整：預期 ${buf.length} bytes，實際 ${written} bytes（${file}）`);
    }
  } finally {
    closeSync(fd);
  }
}
