import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CLI = join(import.meta.dir, "..", "pane-report.ts");
export const FAKE_HERDR = join(import.meta.dir, "fake-herdr.sh");

export function tempEventsFile(): string {
  return join(mkdtempSync(join(tmpdir(), "pane-report-")), "nested", "pane-events.jsonl");
}

/** 模擬在 Herdr pane w2X:pB（workspace my-app、tab 2）裡的環境。HOME 指到暫存目錄，避免碰到真的事件檔。 */
export function herdrEnv(file: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: mkdtempSync(join(tmpdir(), "pane-report-home-")),
    PANE_EVENTS_FILE: file,
    PANE_REPORT_HERDR: FAKE_HERDR,
    HERDR_PANE_ID: "w2X:pB",
    HERDR_WORKSPACE_ID: "w2X",
    ...extra,
  };
}

export function runCli(args: string[], env: Record<string, string>, cwd?: string) {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe", ...(cwd ? { cwd } : {}) });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

export function readLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.length > 0);
}

export function fileSize(file: string): number {
  return existsSync(file) ? statSync(file).size : -1;
}
