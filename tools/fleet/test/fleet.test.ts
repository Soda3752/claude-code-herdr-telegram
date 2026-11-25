import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPolicy, generateRoutes, policyDiff, renderStartSh, startShProblems, validateFleet, type Fleet, type Master } from "../lib.ts";

const HOME = "/Users/u";
const C = `${HOME}/.claude/channels`;
const policy = { dmPolicy: "allowlist", group: { requireMention: false, allowFrom: [], membersCanUseCommands: true, mentionOnlyTopics: ["General"] } };
const agents: Master = { name: "agents", dir: `${HOME}/P/Agents`, workspace: "Agents", stateDir: `${C}/telegram`, groupId: "-1", default: true };
const meow: Master = { name: "demoshop", dir: `${HOME}/P/DemoShop`, workspace: "DemoShop", stateDir: `${C}/telegram-demoshop`, groupId: "-2", bot: "meow_bot" };
const fleet = (): Fleet => ({ policy: structuredClone(policy), masters: [structuredClone(agents), structuredClone(meow)] });

describe("validateFleet", () => {
  test("正常清單沒有錯誤", () => expect(validateFleet(fleet())).toEqual([]));
  test("名稱、群組、狀態目錄重複都會擋下", () => {
    const f = fleet();
    f.masters.push({ ...meow, name: "demoshop" });
    expect(validateFleet(f).join()).toMatch(/name 重複/);
  });
  test("要剛好一隻預設總管", () => {
    const f = fleet();
    f.masters[0].default = false;
    expect(validateFleet(f).join()).toMatch(/default/);
  });
});

test("generateRoutes：只為非預設總管產生 workspace 與資料夾兩筆路由", () => {
  expect(generateRoutes(fleet())).toEqual({
    routes: [
      { workspace: "DemoShop", eventsFile: `${C}/telegram-demoshop/pane-events.jsonl` },
      { cwd: `${HOME}/P/DemoShop`, eventsFile: `${C}/telegram-demoshop/pane-events.jsonl` },
    ],
  });
});

describe("applyPolicy／policyDiff", () => {
  const before = {
    dmPolicy: "allowlist",
    allowFrom: ["111"],
    groups: { "-1": { requireMention: true, allowFrom: [], membersCanUseCommands: true, writeOnlyTopics: ["公告"] } },
    pending: {},
  };
  test("套用後符合規則，原本的 writeOnlyTopics 與 DM 名單保留", () => {
    const f = fleet();
    expect(policyDiff(before, f, agents)).toEqual(["requireMention 是 true，規則是 false", "mentionOnlyTopics 少了 General"]);
    const after = applyPolicy(before, f, agents);
    expect(policyDiff(after, f, agents)).toEqual([]);
    expect(after.groups["-1"].writeOnlyTopics).toEqual(["公告"]);
    expect(after.allowFrom).toEqual(["111"]);
  });
  test("mentionOnlyTopics 只補不刪", () => {
    const a = { ...before, groups: { "-1": { ...before.groups["-1"], mentionOnlyTopics: ["群組討論"] } } };
    expect(applyPolicy(a, fleet(), agents).groups["-1"].mentionOnlyTopics).toEqual(["群組討論", "General"]);
  });
  test("沒有自己的群組、或多了別的群組都會回報", () => {
    expect(policyDiff({ dmPolicy: "allowlist", groups: {} }, fleet(), agents)).toEqual(["access.json 沒有群組 -1"]);
    const two = applyPolicy({ ...before, groups: { ...before.groups, "-9": {} } }, fleet(), agents);
    expect(policyDiff(two, fleet(), agents)).toEqual(["多了別的群組 -9"]);
  });
});

describe("start.sh 範本與檢查", () => {
  test("範本產生的 start.sh 通過檢查，且路徑用 $HOME 寫", () => {
    const sh = renderStartSh(meow, HOME);
    expect(startShProblems(sh, meow, HOME)).toEqual([]);
    expect(sh).toContain('STATE_DIR="$HOME/.claude/channels/telegram-demoshop"');
    expect(sh).toContain("export HERDR_MASTER_NAME=demoshop");
  });
  test("名稱、權限旗標、狀態目錄不對都抓得到", () => {
    const sh = renderStartSh(meow, HOME)
      .replace("HERDR_MASTER_NAME=demoshop", "HERDR_MASTER_NAME=other")
      .replace("--dangerously-skip-permissions", "--permission-mode auto")
      .replace("telegram-demoshop", "telegram-x");
    const p = startShProblems(sh, meow, HOME).join("；");
    expect(p).toMatch(/HERDR_MASTER_NAME=demoshop/);
    expect(p).toMatch(/--dangerously-skip-permissions/);
    expect(p).toMatch(/STATE_DIR 是/);
  });
  test("Agents 的手寫 start.sh 通過檢查：官方版分支裡的權限旗標不算數", () => {
    const real = readFileSync(join(import.meta.dir, "..", "..", "..", "start.sh"), "utf8");
    expect(startShProblems(real, agents, HOME)).toEqual([]);
    const broken = real.replace(/--dangerously-skip-permissions "\$@"\n$/, '--permission-mode auto "$@"\n');
    expect(startShProblems(broken, agents, HOME)).toEqual(["沒有 --dangerously-skip-permissions"]);
  });
});

// ---------- fleet.ts new：用假的 Telegram API 與暫存 HOME，不碰真的設定 ----------

describe("fleet.ts new", () => {
  const updates = [{ update_id: 7, my_chat_member: { chat: { id: -1009, type: "supergroup", title: "新群組", is_forum: true } } }];
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").pop()!;
      calls.push(method);
      const result = method === "getMe" ? { username: "new_bot" } : method === "getUpdates" ? (calls.filter((c) => c === "getUpdates").length === 1 ? updates : []) : true;
      return Response.json({ ok: true, result });
    },
  });
  afterAll(() => server.stop(true));

  function setup() {
    const home = mkdtempSync(join(tmpdir(), "fleet-home-"));
    const ch = join(home, ".claude", "channels");
    mkdirSync(join(ch, "telegram"), { recursive: true });
    writeFileSync(join(ch, "telegram", "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111"], groups: {}, pending: {} }));
    const f: Fleet = { policy: structuredClone(policy), masters: [{ ...agents, dir: join(home, "Agents"), stateDir: join(ch, "telegram") }] };
    writeFileSync(join(ch, "masters.json"), JSON.stringify(f));
    return { home, ch };
  }

  // 非同步執行：spawnSync 會擋住本程序的事件迴圈，假 Telegram 伺服器就回不了，兩邊互等
  async function cli(args: string[], home: string) {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "fleet.ts"), ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home, FLEET_TELEGRAM_API: `http://localhost:${server.port}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { exitCode, stdout, stderr };
  }

  test("給 token：抓到群組 ID、寫好設定、加進清單與路由表", async () => {
    const { home, ch } = setup();
    const dir = join(home, "Projects", "Writer");
    const r = await cli(["new", "--name", "writer", "--dir", dir, "--token", "123:abc", "--workspace", "寫手", "--no-start"], home);
    expect(r.exitCode).toBe(0);

    const state = join(ch, "telegram-writer");
    expect(readFileSync(join(state, ".env"), "utf8")).toBe("TELEGRAM_BOT_TOKEN=123:abc\n");
    expect(statSync(join(state, ".env")).mode & 0o777).toBe(0o600);
    const access = JSON.parse(readFileSync(join(state, "access.json"), "utf8"));
    expect(access.allowFrom).toEqual(["111"]);
    expect(access.groups["-1009"]).toEqual({ requireMention: false, allowFrom: [], membersCanUseCommands: true, mentionOnlyTopics: ["General"] });
    expect(statSync(join(dir, "start.sh")).mode & 0o111).not.toBe(0);

    const f = JSON.parse(readFileSync(join(ch, "masters.json"), "utf8"));
    expect(f.masters.at(-1)).toEqual({ name: "writer", dir, workspace: "寫手", stateDir: state, groupId: "-1009", bot: "new_bot" });
    const routes = JSON.parse(readFileSync(join(ch, "pane-routes.json"), "utf8")).routes;
    expect(routes).toContainEqual({ workspace: "寫手", eventsFile: join(state, "pane-events.jsonl") });
    // 抓群組用過的 update 有確認掉（第二次 getUpdates 帶 offset），外掛啟動後不會再收到
    expect(calls.filter((c) => c === "getUpdates").length).toBeGreaterThanOrEqual(2);
    expect(r.stdout).not.toContain("123:abc");
  });

  test("名稱重複、start.sh 已存在且不同時拒絕，不寫任何檔", async () => {
    const { home, ch } = setup();
    expect((await cli(["new", "--name", "agents", "--dir", join(home, "X"), "--token", "t", "--no-start"], home)).exitCode).toBe(2);
    const dir = join(home, "Y");
    mkdirSync(dir);
    writeFileSync(join(dir, "start.sh"), "#!/bin/sh\necho mine\n");
    const r = await cli(["new", "--name", "y", "--dir", dir, "--token", "t", "--group-id", "-1010", "--no-start"], home);
    expect(r.stderr).toMatch(/--force/);
    expect(r.exitCode).toBe(2);
    expect(readFileSync(join(dir, "start.sh"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(existsSync(join(ch, "telegram-y"))).toBe(false);
  });
});
