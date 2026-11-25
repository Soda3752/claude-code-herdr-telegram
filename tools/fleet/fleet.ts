#!/usr/bin/env bun
// fleet：管理所有 Telegram 總管。總管清單 ~/.claude/channels/masters.json 是唯一來源。
//
//   bun fleet.ts list                  列出所有總管
//   bun fleet.ts sync                  從清單產生路由表，並把共用規則套到每隻的 access.json
//   bun fleet.ts doctor                檢查所有總管設定是否一致；有問題時結束碼 1
//   bun fleet.ts new --name <英文名> --dir <資料夾> --token <bot token>
//                    [--workspace <Herdr workspace 名稱>] [--group-id <群組 ID>] [--force] [--no-start]
//                                     建新總管：驗 token → 抓群組 ID → 寫設定 → 開 Herdr workspace 並啟動 → 確認 bot 上線
//
// 環境變數（測試用）：HERDR_MASTERS_FILE（清單路徑）、PANE_ROUTES_FILE（路由表路徑）、FLEET_TELEGRAM_API（Telegram API 位址）。

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  AGENTS_REPO, applyPolicy, channelsDir, envHasToken, fleetFile, generateRoutes, loadFleet, policyDiff,
  readJsonOr, renderStartSh, routesFile, saveFleet, startShProblems, writeJson, type Fleet, type Master,
} from "./lib.ts";

const RESTORE = join(AGENTS_REPO, "tools", "herdr-restore", "restore.sh");

function run(cmd: string, args: string[], timeout = 15_000): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout, env: { ...process.env, LC_ALL: "C" } });
  return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || "") };
}

// ---------- sync ----------

function sync(f: Fleet): string[] {
  const done: string[] = [];
  const rf = routesFile();
  const routes = generateRoutes(f);
  if (JSON.stringify(readJsonOr(rf, null)) !== JSON.stringify(routes)) {
    writeJson(rf, routes, 0o644);
    done.push(`路由表已更新：${rf}`);
  }
  for (const m of f.masters) {
    const file = join(m.stateDir, "access.json");
    if (!existsSync(file)) {
      done.push(`⚠️ ${m.name}：沒有 ${file}，略過`);
      continue;
    }
    const before = JSON.parse(readFileSync(file, "utf8"));
    const after = applyPolicy(before, f, m);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      writeJson(file, after);
      done.push(`${m.name}：access.json 已套用共用規則`);
    }
  }
  return done;
}

// ---------- doctor ----------

function botStartedAt(stateDir: string): number | undefined {
  const pid = readFileSafe(join(stateDir, "bot.pid"))?.trim();
  if (!pid) return undefined;
  const r = run("ps", ["-o", "args=", "-p", pid]);
  if (!r.ok || !/server\.ts/.test(r.out)) return undefined;
  const lstart = run("ps", ["-o", "lstart=", "-p", pid]).out.trim();
  const t = Date.parse(lstart);
  return Number.isNaN(t) ? 0 : t;
}

function readFileSafe(f: string): string | undefined {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
}

function lastPluginChange(): number {
  const r = run("git", ["-C", AGENTS_REPO, "log", "-1", "--format=%ct", "--", "plugins/telegram"]);
  return r.ok ? Number(r.out.trim()) * 1000 : 0;
}

function runningFlags(m: Master): string | undefined {
  const reg = readJsonOr<{ pane_id?: string }>(join(channelsDir(), "masters", `${m.name}.json`), {});
  if (!reg.pane_id) return undefined;
  const r = run("herdr", ["pane", "process-info", "--pane", reg.pane_id]);
  if (!r.ok) return undefined;
  try {
    const procs: any[] = JSON.parse(r.out).result.process_info.foreground_processes ?? [];
    return procs.find((p) => p.argv0 === "claude")?.cmdline;
  } catch {
    return undefined;
  }
}

function doctor(f: Fleet): number {
  let problems = 0;
  const say = (ok: boolean, text: string) => {
    if (!ok) problems++;
    console.log(`  ${ok ? "✅" : "❌"} ${text}`);
  };
  const pluginAt = lastPluginChange();
  const main = f.masters.find((m) => m.default)!;
  const mainAllow = JSON.stringify(readJsonOr<any>(join(main.stateDir, "access.json"), {}).allowFrom ?? []);

  for (const m of f.masters) {
    console.log(`▶ ${m.name}（workspace「${m.workspace}」・${m.dir}）`);
    const sh = readFileSafe(join(m.dir, "start.sh"));
    if (!sh) say(false, "沒有 start.sh");
    else {
      const p = startShProblems(sh, m);
      say(p.length === 0, p.length ? `start.sh：${p.join("；")}` : "start.sh 設定正確");
      say((statSync(join(m.dir, "start.sh")).mode & 0o111) !== 0, "start.sh 可執行");
    }
    say(envHasToken(m.stateDir), "狀態目錄有 bot token");
    const access = readJsonOr<any>(join(m.stateDir, "access.json"), null);
    if (!access) say(false, "沒有 access.json");
    else {
      const d = policyDiff(access, f, m);
      say(d.length === 0, d.length ? `access.json 與共用規則不同：${d.join("；")}（fleet.ts sync 可修）` : "access.json 符合共用規則");
      say(JSON.stringify(access.allowFrom ?? []) === mainAllow, "DM 允許名單與 Agents 總管相同");
    }
    say(existsSync(join(channelsDir(), "masters", `${m.name}.json`)), "已登記 session（重開機接得回原對話）");
    const started = botStartedAt(m.stateDir);
    if (started === undefined) say(false, "bot 沒在跑");
    else {
      say(true, "bot 在線");
      say(started >= pluginAt, started >= pluginAt ? "外掛是最新版" : "外掛不是最新版：bot 啟動早於外掛最後一次改動，要重開這隻總管");
      const flags = runningFlags(m);
      if (flags !== undefined) say(/--dangerously-skip-permissions/.test(flags), "執行中的 claude 帶 --dangerously-skip-permissions");
    }
  }
  console.log("▶ 共用");
  say(JSON.stringify(readJsonOr(routesFile(), null)) === JSON.stringify(generateRoutes(f)), "路由表與清單一致（不一致時 fleet.ts sync 可修）");
  console.log(problems ? `\n❌ ${problems} 個問題` : "\n✅ 全部一致");
  return problems ? 1 : 0;
}

// ---------- new ----------

async function tg(token: string, method: string, body: Record<string, unknown> = {}): Promise<any> {
  const api = process.env.FLEET_TELEGRAM_API || "https://api.telegram.org";
  const res = await fetch(`${api}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method} 失敗：${j.description ?? res.status}`);
  return j.result;
}

/** 等 bot 被加進群組或在群組收到訊息，回傳群組 ID 與名稱。看過的 update 會確認掉，外掛啟動後不會再收到。 */
async function waitForGroup(token: string, botName: string, timeoutMs = 10 * 60_000): Promise<{ id: string; title: string; forum: boolean }> {
  console.log(`\n請在 Telegram：\n  1. 把 @${botName} 加進新群組（要開啟 topic 的群組，並設成管理員）\n  2. 在群組裡傳一句「@${botName} 你好」\n等待中（最多 ${timeoutMs / 60_000} 分鐘）⋯`);
  const until = Date.now() + timeoutMs;
  let offset = 0;
  while (Date.now() < until) {
    const updates: any[] = await tg(token, "getUpdates", { offset, timeout: 25, allowed_updates: ["message", "my_chat_member"] });
    for (const u of updates) {
      offset = u.update_id + 1;
      const chat = u.message?.chat ?? u.my_chat_member?.chat;
      if (chat && (chat.type === "group" || chat.type === "supergroup")) {
        await tg(token, "getUpdates", { offset, timeout: 0 });
        return { id: String(chat.id), title: chat.title ?? "", forum: chat.is_forum === true };
      }
    }
  }
  throw new Error("等不到群組訊息，請確認 bot 已加進群組後，用 --group-id 直接指定");
}

async function newMaster(f: Fleet, file: string, a: Record<string, any>): Promise<number> {
  const name = String(a.name ?? "");
  const dir = a.dir ? resolve(String(a.dir)) : "";
  const token = String(a.token ?? "");
  if (!name || !dir || !token) {
    console.error("需要 --name、--dir、--token");
    return 2;
  }
  if (f.masters.some((m) => m.name === name)) {
    console.error(`總管 ${name} 已經在清單裡`);
    return 2;
  }
  const workspace = String(a.workspace ?? basename(dir));
  const stateDir = join(channelsDir(), `telegram-${name}`);

  const me = await tg(token, "getMe");
  console.log(`✅ token 有效：@${me.username}`);
  if (f.masters.some((m) => m.bot === me.username)) {
    console.error(`@${me.username} 已經是別的總管的 bot，一個 bot 只能給一隻總管`);
    return 2;
  }
  await tg(token, "deleteWebhook", { drop_pending_updates: false });
  const group = a["group-id"]
    ? { id: String(a["group-id"]), title: "", forum: true }
    : await waitForGroup(token, me.username);
  console.log(`✅ 群組：${group.title || group.id}（${group.id}）`);
  if (!group.forum) console.log("⚠️ 這個群組沒開啟 topic，外掛的 topic 功能會用不了。可以之後在群組設定開啟");
  if (f.masters.some((m) => m.groupId === group.id)) {
    console.error(`群組 ${group.id} 已經有總管了`);
    return 2;
  }

  const m: Master = { name, dir, workspace, stateDir, groupId: group.id, bot: me.username };
  const startSh = join(dir, "start.sh");
  const rendered = renderStartSh(m);
  if (existsSync(startSh) && readFileSync(startSh, "utf8") !== rendered && !a.force) {
    console.error(`${startSh} 已存在且內容不同。確定要覆蓋就加 --force`);
    return 2;
  }

  mkdirSync(dir, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, ".env"), `TELEGRAM_BOT_TOKEN=${token}\n`, { mode: 0o600 });
  chmodSync(join(stateDir, ".env"), 0o600);
  const main = f.masters.find((x) => x.default)!;
  const allowFrom = readJsonOr<any>(join(main.stateDir, "access.json"), {}).allowFrom ?? [];
  const accessFile = join(stateDir, "access.json");
  writeJson(accessFile, applyPolicy({ ...readJsonOr<any>(accessFile, {}), allowFrom }, f, m));
  writeFileSync(startSh, rendered, { mode: 0o755 });
  chmodSync(startSh, 0o755);
  console.log(`✅ 已寫入 ${startSh}、${stateDir}/.env、access.json`);

  f.masters.push(m);
  saveFleet(file, f);
  for (const line of sync(f)) console.log(`✅ ${line}`);
  console.log(`✅ 已加入總管清單 ${file}`);

  if (a["no-start"]) {
    console.log(`\n未啟動。要啟動時執行：${RESTORE} --only ${name}`);
    return 0;
  }
  console.log("\n啟動總管⋯");
  const r = spawnSync(RESTORE, ["--only", name], { stdio: "inherit" });
  return r.status ?? 1;
}

// ---------- main ----------

/** 群組 ID 是負數（-100…），parseArgs 會把「--group-id -100…」的值當成另一個參數，先併成「--group-id=-100…」。 */
export function joinNegativeValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--group-id" && /^-\d+$/.test(argv[i + 1] ?? "")) out.push(`--group-id=${argv[++i]}`);
    else out.push(argv[i]!);
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: joinNegativeValues(argv),
    allowPositionals: true,
    options: {
      name: { type: "string" }, dir: { type: "string" }, token: { type: "string" },
      workspace: { type: "string" }, "group-id": { type: "string" },
      force: { type: "boolean" }, "no-start": { type: "boolean" },
    },
  });
  const file = fleetFile();
  const f = loadFleet(file);
  switch (positionals[0]) {
    case "list":
      for (const m of f.masters) console.log(`${m.name}\t${m.workspace}\t${m.dir}\t${m.groupId}\t@${m.bot ?? "?"}${m.default ? "\t（預設）" : ""}`);
      return 0;
    case "sync": {
      const done = sync(f);
      console.log(done.length ? done.join("\n") : "已一致，沒有變更");
      return 0;
    }
    case "doctor":
      return doctor(f);
    case "new":
      return newMaster(f, file, values);
    default:
      console.error("用法：fleet.ts list | sync | doctor | new --name <名稱> --dir <資料夾> --token <token>");
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`fleet：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}

export { doctor, sync };
