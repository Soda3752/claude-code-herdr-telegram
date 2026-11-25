import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_ID_PATTERN, parseEventLine } from "../events.ts";
import { fileSize, herdrEnv, readLines, runCli, tempEventsFile } from "./helpers.ts";

const TS_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;

function onlyEvent(file: string) {
  const lines = readLines(file);
  expect(lines).toHaveLength(1);
  const parsed = parseEventLine(lines[0]);
  expect(parsed.ok).toBe(true);
  return JSON.parse(lines[0]);
}

describe("三個子指令各寫出一行合法 JSON", () => {
  test("progress", () => {
    const file = tempEventsFile();
    const r = runCli(["progress", "--summary", "第二波開工"], herdrEnv(file));
    expect(r.code).toBe(0);
    const evt = onlyEvent(file);
    expect(Object.keys(evt)).toEqual(["id", "ts", "type", "pane", "ws", "tab", "summary"]);
    expect(evt).toMatchObject({ type: "progress", pane: "w2X:pB", ws: "my-app", tab: "2", summary: "第二波開工" });
    expect(evt.id).toMatch(EVENT_ID_PATTERN);
    expect(evt.ts).toMatch(TS_WITH_ZONE);
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, id: evt.id, file });
  });

  test("say：--text 存進 summary；不接受 --summary", () => {
    const file = tempEventsFile();
    const r = runCli(["say", "--text", "驗完了，3 次都 201"], herdrEnv(file));
    expect(r.code).toBe(0);
    expect(onlyEvent(file)).toMatchObject({ type: "say", summary: "驗完了，3 次都 201" });
    const bad = runCli(["say", "--summary", "x"], herdrEnv(file));
    expect(bad.code).toBe(2);
    expect(readLines(file)).toHaveLength(1);
  });

  test("bind：不用參數，摘要固定；不接受 --summary", () => {
    const file = tempEventsFile();
    const r = runCli(["bind"], herdrEnv(file));
    expect(r.code).toBe(0);
    expect(onlyEvent(file)).toMatchObject({ type: "bind", summary: "要求綁定 Telegram topic" });
    const bad = runCli(["bind", "--summary", "x"], herdrEnv(file));
    expect(bad.code).toBe(2);
    expect(readLines(file)).toHaveLength(1);
  });

  test("block needs_input 帶問題、選項、推薦", () => {
    const file = tempEventsFile();
    const r = runCli(
      ["block", "--kind", "needs_input", "--summary", "要決定購買流程", "--question", "要不要拆掉直接購買？",
        "--choice", "拆掉", "--choice", "保留", "--recommended", "0"],
      herdrEnv(file),
    );
    expect(r.code).toBe(0);
    const evt = onlyEvent(file);
    expect(evt.type).toBe("block");
    expect(evt.block).toEqual({ kind: "needs_input", question: "要不要拆掉直接購買？", choices: ["拆掉", "保留"], recommended: 0 });
    expect(evt.complete).toBeUndefined();
  });

  test("block 重複 --question 變成多題，各題的選項與推薦分開", () => {
    const file = tempEventsFile();
    const r = runCli(
      ["block", "--kind", "needs_input", "--summary", "設定頁要決定 2 件事",
        "--question", "放哪裡？", "--choice", "本機", "--choice", "線上", "--recommended", "1",
        "--question", "做到哪？", "--choice", "先規劃", "--choice", "直接做"],
      herdrEnv(file),
    );
    expect(r.code).toBe(0);
    expect(onlyEvent(file).block).toEqual({
      kind: "needs_input",
      questions: [
        { question: "放哪裡？", choices: ["本機", "線上"], recommended: 1 },
        { question: "做到哪？", choices: ["先規劃", "直接做"] },
      ],
    });
  });

  test("block 其他三種 kind 不需要問題與選項", () => {
    for (const kind of ["dependency", "capability", "transient"]) {
      const file = tempEventsFile();
      const r = runCli(["block", "--kind", kind, "--summary", `卡在 ${kind}`], herdrEnv(file));
      expect(r.code).toBe(0);
      expect(onlyEvent(file).block).toEqual({ kind });
    }
  });

  test("complete 帶 changed_files／verification／residual_risk", () => {
    const file = tempEventsFile();
    const r = runCli(
      ["complete", "--summary", "DEMO-595 完成", "--changed-file", "a.ts", "--changed-file", "b.ts",
        "--verification", "bun test 25 pass", "--residual-risk", "未在 Linux 實測"],
      herdrEnv(file),
    );
    expect(r.code).toBe(0);
    const evt = onlyEvent(file);
    expect(evt.type).toBe("complete");
    expect(evt.complete).toEqual({ changed_files: ["a.ts", "b.ts"], verification: "bun test 25 pass", residual_risk: "未在 Linux 實測" });
    expect(evt.block).toBeUndefined();
  });

  test("complete 沒有 --changed-file 時寫空陣列", () => {
    const file = tempEventsFile();
    expect(runCli(["complete", "-s", "調查完成", "--verification", "讀碼", "--residual-risk", "無"], herdrEnv(file)).code).toBe(0);
    expect(onlyEvent(file).complete.changed_files).toEqual([]);
  });

  test("連續寫入是附加，不覆蓋舊行；摘要含換行也只佔一行", () => {
    const file = tempEventsFile();
    const env = herdrEnv(file);
    expect(runCli(["progress", "-s", "第一則"], env).code).toBe(0);
    expect(runCli(["progress", "-s", "第二則\n有換行"], env).code).toBe(0);
    const lines = readLines(file);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).summary).toBe("第一則");
    expect(JSON.parse(lines[1]).summary).toBe("第二則\n有換行");
    expect(JSON.parse(lines[0]).id < JSON.parse(lines[1]).id).toBe(true);
  });
});

describe("格式錯誤：非 0 結束、stderr 說明、事件檔不多一行", () => {
  const cases: [string, string[], RegExp][] = [
    ["needs_input 沒有問題", ["block", "--kind", "needs_input", "-s", "x", "--choice", "a", "--choice", "b"], /needs_input 必須附 question/],
    ["needs_input 沒有選項", ["block", "--kind", "needs_input", "-s", "x", "--question", "q"], /needs_input 必須附至少兩個 choices/],
    ["needs_input 只有一個選項", ["block", "--kind", "needs_input", "-s", "x", "--question", "q", "--choice", "a"], /至少要兩個/],
    ["kind 不合法", ["block", "--kind", "stuck", "-s", "x"], /block\.kind 不合法/],
    ["block 沒有 kind", ["block", "-s", "x"], /block\.kind 不合法/],
    ["recommended 超出範圍", ["block", "--kind", "needs_input", "-s", "x", "--question", "q", "--choice", "a", "--choice", "b", "--recommended", "2"], /超出範圍/],
    ["recommended 是負數", ["block", "--kind", "needs_input", "-s", "x", "--question", "q", "--choice", "a", "--choice", "b", "--recommended", "-1"], /recommended/],
    ["recommended 不是整數", ["block", "--kind", "needs_input", "-s", "x", "--question", "q", "--choice", "a", "--choice", "b", "--recommended", "1.5"], /非負整數/],
    ["recommended 沒有選項", ["block", "--kind", "transient", "-s", "x", "--recommended", "0"], /只能在有 choices 時使用/],
    ["空白選項", ["block", "--kind", "needs_input", "-s", "x", "--question", "q", "--choice", "a", "--choice", " "], /choices 必須是非空字串/],
    ["多題時選項寫在第一個 --question 前面", ["block", "--kind", "needs_input", "-s", "x", "--choice", "a", "--question", "q1", "--choice", "b", "--choice", "c", "--question", "q2", "--choice", "d", "--choice", "e"], /必須寫在它所屬的 --question 後面/],
    ["多題其中一題只有一個選項", ["block", "--kind", "needs_input", "-s", "x", "--question", "q1", "--choice", "a", "--choice", "b", "--question", "q2", "--choice", "c"], /questions\[1\]\.choices 至少要兩個/],
    ["多題其中一題推薦超出範圍", ["block", "--kind", "needs_input", "-s", "x", "--question", "q1", "--choice", "a", "--choice", "b", "--recommended", "5", "--question", "q2", "--choice", "c", "--choice", "d"], /questions\[0\]\.recommended 超出範圍/],
    ["同一題推薦兩次", ["block", "--kind", "needs_input", "-s", "x", "--question", "q1", "--choice", "a", "--choice", "b", "--recommended", "0", "--recommended", "1", "--question", "q2", "--choice", "c", "--choice", "d"], /--recommended 重複了/],
    ["超過 4 題", ["block", "--kind", "needs_input", "-s", "x", ...[1, 2, 3, 4, 5].flatMap((n) => ["--question", `q${n}`, "--choice", "a", "--choice", "b"])], /最多 4 題/],
    ["沒有 summary", ["progress"], /summary 必須是非空字串/],
    ["summary 是空白", ["progress", "-s", "   "], /summary 必須是非空字串/],
    ["complete 缺 verification", ["complete", "-s", "x", "--residual-risk", "r"], /verification/],
    ["complete 缺 residual_risk", ["complete", "-s", "x", "--verification", "v"], /residual_risk/],
    ["子指令給了不屬於它的參數", ["progress", "-s", "x", "--kind", "transient"], /progress 不接受 --kind/],
    ["未知參數", ["progress", "-s", "x", "--bogus"], /bogus/],
    ["未知子指令", ["finish", "-s", "x"], /未知的子指令/],
    ["沒有子指令", [], /用法/],
  ];

  for (const [name, args, stderr] of cases) {
    test(name, () => {
      const file = tempEventsFile();
      const env = herdrEnv(file);
      // 先寫一則合法事件，確認錯誤不會動到既有內容。
      expect(runCli(["progress", "-s", "既有事件"], env).code).toBe(0);
      const before = fileSize(file);
      const r = runCli(args, env);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(stderr);
      expect(r.stdout).toBe("");
      expect(fileSize(file)).toBe(before);
      expect(readLines(file)).toHaveLength(1);
    });
  }
});

describe("不在 Herdr pane 裡", () => {
  test("沒有 HERDR_PANE_ID：報錯、非 0、不建立事件檔", () => {
    const file = tempEventsFile();
    const env = herdrEnv(file);
    delete (env as Record<string, string | undefined>).HERDR_PANE_ID;
    const r = runCli(["progress", "-s", "hi"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/不在 Herdr pane 裡執行/);
    expect(fileSize(file)).toBe(-1);
  });

  test("HERDR_PANE_ID 是空字串也視為不在 pane 裡", () => {
    const file = tempEventsFile();
    const r = runCli(["progress", "-s", "hi"], herdrEnv(file, { HERDR_PANE_ID: "" }));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/不在 Herdr pane 裡執行/);
    expect(fileSize(file)).toBe(-1);
  });

  test("herdr 查詢失敗：報錯、非 0、既有內容不變", () => {
    const file = tempEventsFile();
    expect(runCli(["progress", "-s", "既有"], herdrEnv(file)).code).toBe(0);
    const before = fileSize(file);
    const r = runCli(["progress", "-s", "hi"], herdrEnv(file, { FAKE_HERDR_FAIL: "1" }));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/socket unavailable/);
    expect(fileSize(file)).toBe(before);
  });

  test("herdr 查不到這個 pane：報錯、非 0、不寫檔", () => {
    const file = tempEventsFile();
    const r = runCli(["progress", "-s", "hi"], herdrEnv(file, { HERDR_PANE_ID: "w2X:pZ" }));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/找不到 pane w2X:pZ/);
    expect(fileSize(file)).toBe(-1);
  });

  test("herdr 執行檔不存在：報錯、非 0、不寫檔", () => {
    const file = tempEventsFile();
    const r = runCli(["progress", "-s", "hi"], herdrEnv(file, { PANE_REPORT_HERDR: "/nonexistent/herdr" }));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/無法執行 herdr/);
    expect(fileSize(file)).toBe(-1);
  });
});

test("事件檔被外部弄出壞行時，CLI 仍照常附加，讀取端可逐行跳過壞行", () => {
  const file = tempEventsFile();
  const env = herdrEnv(file);
  expect(runCli(["progress", "-s", "建立檔案"], env).code).toBe(0);
  writeFileSync(file, "{not json}\n", { flag: "a" });
  expect(runCli(["progress", "-s", "壞行之後"], env).code).toBe(0);
  const results = readLines(file).map(parseEventLine);
  expect(results.map((r) => r.ok)).toEqual([true, false, true]);
});

describe("--file 附檔", () => {
  function workdir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pane-report-files-")));
    writeFileSync(join(dir, "shot.png"), "png");
    writeFileSync(join(dir, "report.pdf"), "pdf");
    mkdirSync(join(dir, "folder"));
    return dir;
  }

  test("say 可附多個檔案，相對路徑轉成絕對路徑", () => {
    const file = tempEventsFile();
    const dir = workdir();
    const r = runCli(["say", "--text", "截圖", "--file", "shot.png", "--file", join(dir, "report.pdf")], herdrEnv(file), dir);
    expect(r.code).toBe(0);
    expect(onlyEvent(file)).toMatchObject({ type: "say", files: [join(dir, "shot.png"), join(dir, "report.pdf")] });
  });

  test("complete 也能附檔", () => {
    const file = tempEventsFile();
    const dir = workdir();
    const r = runCli(["complete", "--summary", "完成", "--verification", "ok", "--residual-risk", "無", "--file", "shot.png"], herdrEnv(file), dir);
    expect(r.code).toBe(0);
    expect(onlyEvent(file).files).toEqual([join(dir, "shot.png")]);
  });

  test("找不到檔案、資料夾都拒絕，不寫入", () => {
    const file = tempEventsFile();
    const dir = workdir();
    const missing = runCli(["say", "--text", "x", "--file", "nope.png"], herdrEnv(file), dir);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("找不到檔案");
    const folder = runCli(["say", "--text", "x", "--file", "folder"], herdrEnv(file), dir);
    expect(folder.code).toBe(2);
    expect(folder.stderr).toContain("不是一般檔案");
    expect(readLines(file)).toHaveLength(0);
  });

  test("progress、block 不接受 --file", () => {
    const file = tempEventsFile();
    const dir = workdir();
    expect(runCli(["progress", "--summary", "x", "--file", "shot.png"], herdrEnv(file), dir).code).toBe(2);
    expect(runCli(["block", "--kind", "transient", "--summary", "x", "--file", "shot.png"], herdrEnv(file), dir).code).toBe(2);
    expect(readLines(file)).toHaveLength(0);
  });
});

test("沒設 PANE_EVENTS_FILE 時，依所在資料夾查路由表寫到對應總管的事件檔", () => {
  const routed = tempEventsFile();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "pane-report-proj-")));
  mkdirSync(join(proj, "sub"));
  const routesFile = join(mkdtempSync(join(tmpdir(), "pane-routes-")), "pane-routes.json");
  writeFileSync(routesFile, JSON.stringify({ routes: [{ cwd: proj, eventsFile: routed }] }));
  const env = herdrEnv("", { PANE_ROUTES_FILE: routesFile });
  delete (env as Record<string, string | undefined>).PANE_EVENTS_FILE;

  const r = runCli(["progress", "--summary", "子資料夾回報"], env, join(proj, "sub"));
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout).file).toBe(routed);
  const evt = onlyEvent(routed);
  expect(evt).not.toHaveProperty("cwd");
  expect(evt.summary).toBe("子資料夾回報");
});

test("沒設 PANE_EVENTS_FILE 時，workspace 名稱的路由優先於資料夾路由", () => {
  const byWs = tempEventsFile();
  const byCwd = tempEventsFile();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "pane-report-proj-")));
  const routesFile = join(mkdtempSync(join(tmpdir(), "pane-routes-")), "pane-routes.json");
  // fake-herdr 回報的 workspace 名稱是 my-app
  writeFileSync(routesFile, JSON.stringify({ routes: [{ cwd: proj, eventsFile: byCwd }, { workspace: "my-app", eventsFile: byWs }] }));
  const env = herdrEnv("", { PANE_ROUTES_FILE: routesFile });
  delete (env as Record<string, string | undefined>).PANE_EVENTS_FILE;

  const r = runCli(["progress", "--summary", "workspace 路由"], env, proj);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout).file).toBe(byWs);
  expect(readLines(byCwd)).toHaveLength(0);
});
