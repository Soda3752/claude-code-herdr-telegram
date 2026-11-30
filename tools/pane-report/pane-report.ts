#!/usr/bin/env bun
// pane-report：託管中的 pane 回報給總管的 CLI。驗證後把一行 JSON 附加到事件檔。
// 用法見同目錄 README.md。

import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  BLOCK_KINDS,
  formatTimestamp,
  MAX_BLOCK_QUESTIONS,
  newEventId,
  validateEvent,
  type BlockInfo,
  type BlockQuestion,
  type PaneEvent,
} from "./events.ts";
import { HerdrError, lookupPaneContext } from "./herdr.ts";
import { appendEvent, resolveEventsFile } from "./store.ts";

const USAGE = `用法：
  pane-report progress --summary <一句話>
  pane-report say      --text <要對使用者說的話> [--file <路徑> ...] [--topic <同群組另一個 topic 名稱>]
  pane-report bind     （替這個 workspace 開專案 Agent、綁上同名 Telegram topic）
  pane-report handoff  --summary <為什麼要交接>（請外掛替這個 pane 寫交接文件 → /clear → 重讀）
  pane-report block    --summary <一句話> --kind <${BLOCK_KINDS.join("|")}>
                       [--question <問題> --choice <選項> --choice <選項> ... [--recommended <0-based 索引>]] ...
  pane-report wake-send --to <topic 名稱｜總管:topic> --text <要傳的話>
                       （傳話給同群組另一個 topic pane；它在休眠就先喚醒，約 20 秒）
  pane-report complete --summary <一句話> --verification <怎麼驗的> --residual-risk <剩下的風險>
                       [--changed-file <路徑> ...] [--file <路徑> ...]

--file 附檔給使用者（可重複，每個最大 50MB）：圖片顯示成相片，其他當檔案。
needs_input 必須有 --question 與至少兩個 --choice。
一次問多題（最多 ${MAX_BLOCK_QUESTIONS} 題）：重複 --question，每個 --question 後面接它自己的 --choice 與 --recommended，
使用者在同一份問卷答完，答案一次送回。
事件檔：$PANE_EVENTS_FILE；沒設時依 workspace 名稱、再依 pane 所在資料夾查 ~/.claude/channels/pane-routes.json，
都沒有就是 ~/.claude/channels/telegram/pane-events.jsonl`;

class UsageError extends Error {}

const OPTIONS = {
  summary: { type: "string", short: "s" },
  text: { type: "string", short: "t" },
  kind: { type: "string" },
  question: { type: "string", multiple: true },
  choice: { type: "string", multiple: true },
  recommended: { type: "string", multiple: true },
  "changed-file": { type: "string", multiple: true },
  file: { type: "string", multiple: true },
  topic: { type: "string" },
  verification: { type: "string" },
  "residual-risk": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

// 每個子指令允許的參數；給錯子指令的參數直接報錯，不默默忽略。
const ALLOWED: Record<string, string[]> = {
  progress: ["summary"],
  say: ["text", "file", "topic"],
  bind: [],
  handoff: ["summary"],
  block: ["summary", "kind", "question", "choice", "recommended"],
  complete: ["summary", "changed-file", "verification", "residual-risk", "file"],
};

type Values = Record<string, any>;
type Token = { kind: string; name?: string; value?: string };

/**
 * 把 --question／--choice／--recommended 依出現順序分組：每個 --question 開一題，
 * 後面的 --choice、--recommended 屬於這一題。只有一個 --question 時順序不拘（舊寫法）。
 */
function groupQuestions(tokens: Token[]): Array<{ question: string; choices: string[]; recommended?: string }> {
  const groups: Array<{ question: string; choices: string[]; recommended?: string }> = [];
  for (const t of tokens) {
    if (t.kind !== "option" || !["question", "choice", "recommended"].includes(t.name!)) continue;
    if (t.name === "question") {
      groups.push({ question: t.value!, choices: [] });
      continue;
    }
    const g = groups[groups.length - 1];
    if (!g) throw new UsageError(`多題時 --${t.name} 必須寫在它所屬的 --question 後面`);
    if (t.name === "choice") g.choices.push(t.value!);
    else if (g.recommended !== undefined) throw new UsageError(`第 ${groups.length} 題的 --recommended 重複了`);
    else g.recommended = t.value!;
  }
  return groups;
}

function parseRecommended(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`--recommended 必須是非負整數（0-based 索引），收到：${raw}`);
  }
  return Number(raw);
}

// 與 Telegram 外掛的上限一致（Bot API 上傳上限）。
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** --file 轉成絕對路徑，並確認是存在的一般檔案、不超過上限。 */
function resolveFiles(paths: string[]): string[] {
  return paths.map((p) => {
    const abs = resolve(p);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new UsageError(`--file 找不到檔案：${abs}`);
    }
    if (!st.isFile()) throw new UsageError(`--file 不是一般檔案：${abs}`);
    if (st.size > MAX_FILE_BYTES) {
      throw new UsageError(`--file 超過 50MB：${abs}（${(st.size / 1024 / 1024).toFixed(1)}MB）`);
    }
    return abs;
  });
}

/** 依參數組出事件內容（不含 id/ts/pane/ws/tab）。格式問題丟 UsageError。 */
function buildBody(command: string, v: Values, tokens: Token[]): Record<string, unknown> {
  for (const key of Object.keys(v)) {
    if (key !== "help" && !ALLOWED[command].includes(key)) {
      throw new UsageError(`${command} 不接受 --${key}`);
    }
  }
  // say 的訊息全文放在 summary，事件格式不必多一個欄位。
  const summary = command === "say" ? v.text : command === "bind" ? "要求綁定 Telegram topic" : v.summary;
  const body: Record<string, unknown> = { type: command, summary };

  if (command === "block") {
    const block: Partial<BlockInfo> & Record<string, unknown> = { kind: v.kind as BlockInfo["kind"] };
    const questionCount = (v.question as string[] | undefined)?.length ?? 0;
    if (questionCount > 1) {
      if (questionCount > MAX_BLOCK_QUESTIONS) {
        throw new UsageError(`--question 最多 ${MAX_BLOCK_QUESTIONS} 題，收到 ${questionCount} 題`);
      }
      block.questions = groupQuestions(tokens).map((g): BlockQuestion => ({
        question: g.question,
        choices: g.choices,
        ...(g.recommended !== undefined ? { recommended: parseRecommended(g.recommended) } : {}),
      }));
    } else {
      if (v.recommended !== undefined && v.recommended.length > 1) throw new UsageError("--recommended 重複了");
      if (questionCount === 1) block.question = v.question[0];
      if (v.choice !== undefined) block.choices = v.choice;
      if (v.recommended !== undefined) block.recommended = parseRecommended(v.recommended[0]);
    }
    body.block = block;
  }
  if (v.file !== undefined) body.files = resolveFiles(v.file);
  if (command === "say" && v.topic !== undefined) body.topic = v.topic;
  if (command === "complete") {
    body.complete = {
      changed_files: v["changed-file"] ?? [],
      verification: v.verification,
      residual_risk: v["residual-risk"],
    };
  }
  return body;
}

export function main(argv: string[], env: Record<string, string | undefined> = process.env): number {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    (command ? console.log : console.error)(USAGE);
    return command ? 0 : 2;
  }
  if (command === "wake-send") return wakeSend(rest, env);
  if (!(command in ALLOWED)) {
    console.error(`pane-report：未知的子指令「${command}」\n\n${USAGE}`);
    return 2;
  }

  let values: Values;
  let tokens: Token[];
  try {
    ({ values, tokens } = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false, tokens: true }) as {
      values: Values;
      tokens: Token[];
    });
  } catch (e) {
    console.error(`pane-report：${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  let body: Record<string, unknown>;
  try {
    body = buildBody(command, values, tokens);
  } catch (e) {
    console.error(`pane-report：${(e as Error).message}`);
    return 2;
  }

  // 先用假的身分欄位驗一次格式，讓格式錯誤不必先查 herdr 就能回報。
  const placeholder = { id: newEventId(), ts: formatTimestamp(), pane: "-", ws: "-", tab: "-", ...body };
  const pre = validateEvent(placeholder);
  if (!pre.ok) {
    console.error(`pane-report：格式錯誤，未寫入事件檔\n${pre.errors.map((m) => `  - ${m}`).join("\n")}`);
    return 2;
  }

  let lookup;
  try {
    lookup = lookupPaneContext(env);
  } catch (e) {
    if (e instanceof HerdrError) {
      console.error(`pane-report：${e.message}，未寫入事件檔`);
      return 3;
    }
    throw e;
  }

  const { cwd, ...ctx } = lookup;
  const event = { id: newEventId(), ts: formatTimestamp(), type: command, ...ctx, ...body } as PaneEvent;
  // pane 的所在資料夾優先（herdr 回報），拿不到才用這支 CLI 自己的 cwd
  const file = resolveEventsFile(env, homedir(), cwd ?? process.cwd(), ctx.ws);
  try {
    appendEvent(event, file);
  } catch (e) {
    console.error(`pane-report：寫入失敗：${(e as Error).message}`);
    return 1;
  }
  console.log(JSON.stringify({ ok: true, id: event.id, file }));
  return 0;
}

const PANES_PY = resolve(dirname(import.meta.path), "../herdr-restore/panes.py");

/** wake-send：交給 panes.py send（拿共用鎖 → 休眠中先喚醒 → herdr agent prompt），這裡只驗參數。 */
function wakeSend(rest: string[], env: Record<string, string | undefined>): number {
  let values: { to?: string; text?: string };
  try {
    ({ values } = parseArgs({ args: rest, options: { to: { type: "string" }, text: { type: "string" } }, strict: true }));
  } catch (e) {
    console.error(`pane-report：${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (!values.to?.trim() || !values.text?.trim()) {
    console.error(`pane-report：wake-send 需要 --to 與 --text\n\n${USAGE}`);
    return 2;
  }
  const pane = env.HERDR_PANE_ID?.trim();
  if (!pane) {
    console.error("pane-report：不在 Herdr pane 裡執行（找不到環境變數 HERDR_PANE_ID），未送出");
    return 3;
  }
  const r = spawnSync("python3", ["-I", PANES_PY, "send", values.to.trim(), values.text, "--from-pane", pane], {
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    timeout: 300_000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    console.error(`pane-report：wake-send 沒送出\n${(r.stderr || r.stdout || String(r.error ?? "")).trim()}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
