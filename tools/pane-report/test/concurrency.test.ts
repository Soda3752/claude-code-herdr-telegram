import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEventLine } from "../events.ts";
import { herdrEnv, readLines, tempEventsFile, CLI } from "./helpers.ts";

const WRITER = join(import.meta.dir, "stress-writer.ts");

/** 檢查每一行都是合法事件，且每個寫入者的序號 0..count-1 都剛好出現一次。 */
function assertNoInterleaving(file: string, writers: number, count: number) {
  const raw = readFileSync(file, "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  const lines = readLines(file);
  expect(lines).toHaveLength(writers * count);

  const bad = lines.map(parseEventLine).filter((r) => !r.ok);
  expect(bad).toHaveLength(0);

  const seen = new Map<string, Set<number>>();
  for (const line of lines) {
    const [w, i, filler] = JSON.parse(line).summary.split("#");
    expect(filler).toBe(w.repeat(filler.length)); // 內容沒有被別的寫入者混進來
    if (!seen.has(w)) seen.set(w, new Set());
    seen.get(w)!.add(Number(i));
  }
  expect(seen.size).toBe(writers);
  for (const set of seen.values()) expect(set.size).toBe(count);
}

test("多個程序同時大量附加（每行約 64KB，遠超 PIPE_BUF）不產生交錯的壞行", async () => {
  const file = tempEventsFile();
  const writers = 4;
  const count = 300;
  const startAt = Date.now() + 1500; // 所有程序啟動完成後同時開寫
  const procs = Array.from({ length: writers }, (_, w) =>
    Bun.spawn([process.execPath, WRITER, file, String(w + 1), String(count), String(64 * 1024), String(startAt)], {
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const codes = await Promise.all(procs.map((p) => p.exited));
  expect(codes).toEqual(Array(writers).fill(0));
  assertNoInterleaving(file, writers, count);
}, 60_000);

test("兩個程序同時寫入短行（實際 append 次數多）不產生壞行", async () => {
  const file = tempEventsFile();
  const count = 3000;
  const startAt = Date.now() + 1500;
  const procs = [1, 2].map((w) =>
    Bun.spawn([process.execPath, WRITER, file, String(w), String(count), "200", String(startAt)], { stdout: "ignore" }),
  );
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0]);
  assertNoInterleaving(file, 2, count);
}, 60_000);

test("同時啟動 20 個 pane-report CLI，每個都寫出完整的一行", async () => {
  const file = tempEventsFile();
  const env = herdrEnv(file);
  const n = 20;
  const procs = Array.from({ length: n }, (_, i) =>
    Bun.spawn([process.execPath, CLI, "progress", "--summary", `cli-${i}-` + "x".repeat(32 * 1024)], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual(Array(n).fill(0));
  const lines = readLines(file);
  expect(lines).toHaveLength(n);
  const summaries = lines.map((l) => {
    const r = parseEventLine(l);
    expect(r.ok).toBe(true);
    return JSON.parse(l).summary.split("-").slice(0, 2).join("-");
  });
  expect(new Set(summaries).size).toBe(n);
  expect(new Set(lines.map((l) => JSON.parse(l).id)).size).toBe(n);
}, 60_000);
