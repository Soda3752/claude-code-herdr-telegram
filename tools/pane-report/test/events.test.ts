// 讀取端（DEMO-602 外掛）會 import 的介面：解析、驗證、路徑解析、id 與時間戳。
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_ID_PATTERN, formatTimestamp, newEventId, parseEventLine, validateEvent } from "../events.ts";
import { resolveEventsFile } from "../store.ts";

const base = { id: newEventId(), ts: formatTimestamp(), pane: "w2X:pB", ws: "my-app", tab: "2", summary: "s" };

describe("validateEvent", () => {
  test("files 只能出現在 say／complete，必須是非空的絕對路徑陣列", () => {
    expect(validateEvent({ ...base, type: "say", files: ["/tmp/a.png"] }).ok).toBe(true);
    const progress = validateEvent({ ...base, type: "progress", files: ["/tmp/a.png"] });
    expect(progress.ok).toBe(false);
    if (!progress.ok) expect(progress.errors.join()).toMatch(/files 只能出現在 type=say／complete/);
    expect(validateEvent({ ...base, type: "say", files: [] }).ok).toBe(false);
    expect(validateEvent({ ...base, type: "say", files: ["a.png"] }).ok).toBe(false);
  });

  test("block 欄位只能出現在 type=block，complete 只能出現在 type=complete", () => {
    const r1 = validateEvent({ ...base, type: "progress", block: { kind: "transient" } });
    expect(r1.ok).toBe(false);
    const r2 = validateEvent({ ...base, type: "block", block: { kind: "transient" }, complete: {} });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors.join()).toMatch(/complete 只能出現在 type=complete/);
  });

  test("type=block 缺 block、type=complete 缺 complete 都不合法", () => {
    expect(validateEvent({ ...base, type: "block" }).ok).toBe(false);
    expect(validateEvent({ ...base, type: "complete" }).ok).toBe(false);
  });

  test("ts 沒有時區不合法", () => {
    expect(validateEvent({ ...base, type: "progress", ts: "2026-10-10T09:12:00" }).ok).toBe(false);
    expect(validateEvent({ ...base, type: "progress", ts: "2026-10-10T09:12:00Z" }).ok).toBe(true);
    expect(validateEvent({ ...base, type: "progress", ts: "2026-10-10T09:12:00+08:00" }).ok).toBe(true);
  });

  test("id 沒有 evt_ 前綴不合法", () => {
    expect(validateEvent({ ...base, type: "progress", id: base.id.slice(4) }).ok).toBe(false);
  });

  test("多個錯誤一次全部列出", () => {
    const r = validateEvent({ ...base, type: "block", summary: "", block: { kind: "needs_input" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });

  test("未定義的欄位不合法", () => {
    expect(validateEvent({ ...base, type: "progress", extra: 1 }).ok).toBe(false);
  });
});

test("parseEventLine 對壞行回傳錯誤而不丟例外", () => {
  expect(parseEventLine("{oops").ok).toBe(false);
  expect(parseEventLine("[]").ok).toBe(false);
  expect(parseEventLine(JSON.stringify({ ...base, type: "progress" })).ok).toBe(true);
});

test("newEventId：evt_ 前綴、時間可排序、不重複", () => {
  const a = newEventId(1_000);
  const b = newEventId(2_000);
  expect(a).toMatch(EVENT_ID_PATTERN);
  expect(a < b).toBe(true);
  const ids = new Set(Array.from({ length: 10_000 }, () => newEventId(5_000)));
  expect(ids.size).toBe(10_000);
});

test("formatTimestamp 含時區且可還原成同一時刻", () => {
  const d = new Date("2026-10-10T01:12:00.123Z");
  const s = formatTimestamp(d);
  expect(s).toMatch(/[+-]\d{2}:\d{2}$/);
  expect(Date.parse(s)).toBe(d.getTime());
});

test("resolveEventsFile：PANE_EVENTS_FILE 優先，否則落在 ~/.claude/channels/telegram", () => {
  expect(resolveEventsFile({ PANE_EVENTS_FILE: "/tmp/x.jsonl" }, "/home/u")).toBe("/tmp/x.jsonl");
  expect(resolveEventsFile({}, "/home/u")).toBe(join("/home/u", ".claude", "channels", "telegram", "pane-events.jsonl"));
  expect(resolveEventsFile({ PANE_EVENTS_FILE: "  " }, "/home/u")).toBe(join("/home/u", ".claude", "channels", "telegram", "pane-events.jsonl"));
});

describe("resolveEventsFile：沒設 PANE_EVENTS_FILE 時依 cwd 查路由表", () => {
  const home = "/home/u";
  const fallback = join(home, ".claude", "channels", "telegram", "pane-events.jsonl");
  function routesFile(routes: unknown): string {
    const f = join(mkdtempSync(join(tmpdir(), "pane-routes-")), "pane-routes.json");
    writeFileSync(f, typeof routes === "string" ? routes : JSON.stringify(routes));
    return f;
  }
  const routes = {
    routes: [
      { cwd: "/p/DemoShop", eventsFile: "/s/meow.jsonl" },
      { cwd: "/p/DemoShop/aigc/", eventsFile: "/s/aigc.jsonl" },
      { cwd: "/p/PayPM", eventsFile: "/s/pay.jsonl" },
    ],
  };

  test("cwd 等於或落在路由資料夾底下就走該路由，多筆符合取最長", () => {
    const env = { PANE_ROUTES_FILE: routesFile(routes) };
    expect(resolveEventsFile(env, home, "/p/DemoShop")).toBe("/s/meow.jsonl");
    expect(resolveEventsFile(env, home, "/p/DemoShop/DemoShopAPP")).toBe("/s/meow.jsonl");
    expect(resolveEventsFile(env, home, "/p/DemoShop/aigc/x")).toBe("/s/aigc.jsonl");
    expect(resolveEventsFile(env, home, "/p/PayPM")).toBe("/s/pay.jsonl");
  });

  test("只比對完整資料夾名稱，前綴相同的別的資料夾不算", () => {
    const env = { PANE_ROUTES_FILE: routesFile(routes) };
    expect(resolveEventsFile(env, home, "/p/DemoShopOld")).toBe(fallback);
    expect(resolveEventsFile(env, home, "/p/Agents")).toBe(fallback);
  });

  test("PANE_EVENTS_FILE 仍然優先於路由", () => {
    const env = { PANE_ROUTES_FILE: routesFile(routes), PANE_EVENTS_FILE: "/tmp/x.jsonl" };
    expect(resolveEventsFile(env, home, "/p/DemoShop")).toBe("/tmp/x.jsonl");
  });

  test("沒給 cwd（讀取端）、路由表不存在或壞掉，都落回預設檔", () => {
    expect(resolveEventsFile({ PANE_ROUTES_FILE: routesFile(routes) }, home)).toBe(fallback);
    expect(resolveEventsFile({ PANE_ROUTES_FILE: "/nope/pane-routes.json" }, home, "/p/DemoShop")).toBe(fallback);
    expect(resolveEventsFile({ PANE_ROUTES_FILE: routesFile("{壞掉") }, home, "/p/DemoShop")).toBe(fallback);
    expect(resolveEventsFile({ PANE_ROUTES_FILE: routesFile({ routes: [{ cwd: 1 }] }) }, home, "/p/DemoShop")).toBe(fallback);
  });
});

describe("resolveEventsFile：依 workspace 名稱路由", () => {
  const home = "/home/u";
  const fallback = join(home, ".claude", "channels", "telegram", "pane-events.jsonl");
  const f = join(mkdtempSync(join(tmpdir(), "pane-routes-")), "pane-routes.json");
  writeFileSync(f, JSON.stringify({ routes: [
    { workspace: "DemoTeam", eventsFile: "/s/team.jsonl" },
    { cwd: "/p/google-meet-tg-bot", eventsFile: "/s/meet.jsonl" },
    { cwd: "/p/DemoShop", eventsFile: "/s/meow.jsonl" },
  ] }));
  const env = { PANE_ROUTES_FILE: f };

  test("workspace 名稱相同就走它，就算 cwd 在別的路由資料夾底下", () => {
    expect(resolveEventsFile(env, home, "/p/google-meet-tg-bot", "DemoTeam")).toBe("/s/team.jsonl");
  });

  test("workspace 沒對到就退回 cwd 路由，再退回預設檔", () => {
    expect(resolveEventsFile(env, home, "/p/DemoShop/aigc", "DemoShop2")).toBe("/s/meow.jsonl");
    expect(resolveEventsFile(env, home, "/p/Agents", "Agents")).toBe(fallback);
  });

  test("名稱要完全相同，不是前綴比對", () => {
    expect(resolveEventsFile(env, home, "/p/x", "DemoTeam2")).toBe(fallback);
  });
});
