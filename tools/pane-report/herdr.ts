// 查詢目前 pane 的 workspace 名稱與 tab 標籤。
// herdr 執行檔可用 PANE_REPORT_HERDR 替換（測試指向假腳本），其次是 Herdr 注入的 HERDR_BIN_PATH。

import { spawnSync } from "node:child_process";

export const HERDR_OVERRIDE_ENV = "PANE_REPORT_HERDR";

export interface PaneContext {
  pane: string;
  ws: string;
  tab: string;
}

export class HerdrError extends Error {}

type Env = Record<string, string | undefined>;

export function resolveHerdrBin(env: Env = process.env): string {
  return env[HERDR_OVERRIDE_ENV] || env.HERDR_BIN_PATH || "herdr";
}

function runHerdr(bin: string, args: string[], env: Env): any {
  const r = spawnSync(bin, args, { encoding: "utf8", env: env as NodeJS.ProcessEnv, timeout: 10_000 });
  if (r.error) throw new HerdrError(`無法執行 herdr（${bin} ${args.join(" ")}）：${r.error.message}`);
  if (r.status !== 0) {
    throw new HerdrError(`herdr ${args.join(" ")} 失敗（exit ${r.status}）：${(r.stderr || r.stdout).trim()}`);
  }
  try {
    return JSON.parse(r.stdout).result;
  } catch {
    throw new HerdrError(`herdr ${args.join(" ")} 的輸出不是 JSON：${r.stdout.slice(0, 200)}`);
  }
}

/** pane 的所在資料夾，給事件檔路由用；不放進事件本身。 */
export interface PaneLookup extends PaneContext {
  cwd?: string;
}

/** 不在 Herdr pane 裡（沒有 HERDR_PANE_ID）時丟 HerdrError。 */
export function lookupPaneContext(env: Env = process.env): PaneLookup {
  const pane = env.HERDR_PANE_ID?.trim();
  if (!pane) {
    throw new HerdrError("不在 Herdr pane 裡執行（找不到環境變數 HERDR_PANE_ID）");
  }
  // pane_id 形如 w84:p1，冒號前就是 workspace_id；Herdr 也會注入 HERDR_WORKSPACE_ID。
  const wsId = env.HERDR_WORKSPACE_ID?.trim() || pane.split(":")[0];
  const bin = resolveHerdrBin(env);

  const workspaces: any[] = runHerdr(bin, ["workspace", "list"], env)?.workspaces ?? [];
  const ws = workspaces.find((w) => w.workspace_id === wsId);
  if (!ws) throw new HerdrError(`herdr 找不到 workspace ${wsId}`);

  const panes: any[] = runHerdr(bin, ["pane", "list", "--workspace", wsId], env)?.panes ?? [];
  const p = panes.find((x) => x.pane_id === pane);
  if (!p) throw new HerdrError(`herdr 在 workspace ${wsId} 找不到 pane ${pane}`);

  const tabs: any[] = runHerdr(bin, ["tab", "list", "--workspace", wsId], env)?.tabs ?? [];
  const tab = tabs.find((t) => t.tab_id === p.tab_id);
  if (!tab) throw new HerdrError(`herdr 在 workspace ${wsId} 找不到 tab ${p.tab_id}`);

  const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : undefined;
  return { pane, ws: String(ws.label), tab: String(tab.label), cwd };
}
