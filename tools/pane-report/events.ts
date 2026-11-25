// pane 事件檔的格式定義與驗證。
// pane-report CLI（唯一寫入者）與 Telegram 外掛（唯一讀取者，DEMO-602）共用這個模組，
// 兩邊對「一行合法事件」的判準因此只有一份。

export const EVENT_TYPES = ["progress", "block", "complete", "say", "bind", "handoff"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

// 卡住的四種分型，沿用 Hermes 的 VALID_BLOCK_KINDS。
export const BLOCK_KINDS = ["dependency", "needs_input", "capability", "transient"] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

export interface BlockQuestion {
  question: string;
  choices: string[];
  recommended?: number;
}

// 單題用 question／choices／recommended；多題（2–4 題）改用 questions，兩種寫法不能混用。
export interface BlockInfo {
  kind: BlockKind;
  question?: string;
  choices?: string[];
  recommended?: number;
  questions?: BlockQuestion[];
}

export const MAX_BLOCK_QUESTIONS = 4;

/** block 要問使用者的題目：多題回傳 questions，單題包成一題，沒有選項回傳空陣列。 */
export function blockQuestions(b: BlockInfo): BlockQuestion[] {
  if (b.questions?.length) return b.questions;
  if (!b.question || !b.choices?.length) return [];
  return [{ question: b.question, choices: b.choices, ...(b.recommended != null ? { recommended: b.recommended } : {}) }];
}

export interface CompleteInfo {
  changed_files: string[];
  verification: string;
  residual_risk: string;
}

interface BaseEvent {
  id: string;
  ts: string;
  pane: string;
  ws: string;
  tab: string;
  summary: string;
}

// say／complete 可附檔：絕對路徑，外掛發到 topic 時圖片當相片、其他當檔案。
export const FILE_EVENT_TYPES = ["say", "complete"] as const;
type WithFiles = { files?: string[] };

export type ProgressEvent = BaseEvent & { type: "progress" };
// say：pane 直接對使用者講話（綁定 topic 時由外掛直發），summary 就是訊息全文。
// topic：改發到同一個群組的另一個 topic（例如只寫不讀的公告 topic）；不帶就發到自己綁的 topic。
export type SayEvent = BaseEvent & WithFiles & { type: "say"; topic?: string };
// bind：要求外掛替這個 workspace 開專案 Agent、綁上同名 Telegram topic。
export type BindEvent = BaseEvent & { type: "bind" };
// handoff：要求外掛替這個 pane 跑同 pane 交接（寫交接文件 → /clear → 重讀）。由 context 用量 hook 送出。
export type HandoffEvent = BaseEvent & { type: "handoff" };
export type BlockEvent = BaseEvent & { type: "block"; block: BlockInfo };
export type CompleteEvent = BaseEvent & WithFiles & { type: "complete"; complete: CompleteInfo };
export type PaneEvent = ProgressEvent | BlockEvent | CompleteEvent | SayEvent | BindEvent | HandoffEvent;

export type ValidationResult =
  | { ok: true; event: PaneEvent }
  | { ok: false; errors: string[] };

export const EVENT_ID_PATTERN = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
// ISO-8601，必須帶時區（Z 或 ±HH:MM）。
const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const BASE_KEYS = ["id", "ts", "type", "pane", "ws", "tab", "summary"];
const BLOCK_KEYS = ["kind", "question", "choices", "recommended", "questions"];
const QUESTION_KEYS = ["question", "choices", "recommended"];
const COMPLETE_KEYS = ["changed_files", "verification", "residual_risk"];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function unknownKeys(obj: Record<string, unknown>, allowed: string[]): string[] {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

function validateBlock(block: unknown, errors: string[]): void {
  if (!isPlainObject(block)) {
    errors.push("block 必須是物件");
    return;
  }
  for (const k of unknownKeys(block, BLOCK_KEYS)) errors.push(`block 有未定義的欄位：${k}`);

  if (!(BLOCK_KINDS as readonly unknown[]).includes(block.kind)) {
    errors.push(`block.kind 不合法：${JSON.stringify(block.kind)}（允許：${BLOCK_KINDS.join("、")}）`);
  }
  if (block.questions !== undefined) {
    validateQuestions(block, errors);
    return;
  }
  validateQuestion(block, "block.", errors);

  if (block.kind === "needs_input") {
    if (block.question === undefined) errors.push("needs_input 必須附 question");
    if (block.choices === undefined) errors.push("needs_input 必須附至少兩個 choices");
  }
}

/** 驗一題的 question／choices／recommended。prefix 是錯誤訊息裡的欄位前綴。 */
function validateQuestion(q: Record<string, unknown>, prefix: string, errors: string[]): void {
  if (q.question !== undefined && !isNonEmptyString(q.question)) {
    errors.push(`${prefix}question 必須是非空字串`);
  }

  const choices = q.choices;
  if (choices !== undefined) {
    if (!Array.isArray(choices) || !choices.every(isNonEmptyString)) {
      errors.push(`${prefix}choices 必須是非空字串的陣列`);
    } else if (choices.length < 2) {
      errors.push(`${prefix}choices 至少要兩個，目前 ${choices.length} 個`);
    }
  }

  if (q.recommended !== undefined) {
    const r = q.recommended;
    if (choices === undefined) {
      errors.push(`${prefix}recommended 只能在有 choices 時使用`);
    } else if (typeof r !== "number" || !Number.isInteger(r)) {
      errors.push(`${prefix}recommended 必須是整數（0-based 索引）`);
    } else if (Array.isArray(choices) && (r < 0 || r >= choices.length)) {
      errors.push(`${prefix}recommended 超出範圍：${r}（choices 有 ${choices.length} 個，允許 0–${choices.length - 1}）`);
    }
  }
}

function validateQuestions(block: Record<string, unknown>, errors: string[]): void {
  for (const k of ["question", "choices", "recommended"]) {
    if (block[k] !== undefined) errors.push(`block.questions 與 block.${k} 不能同時使用`);
  }
  const qs = block.questions;
  if (!Array.isArray(qs) || qs.length < 2 || qs.length > MAX_BLOCK_QUESTIONS) {
    errors.push(`block.questions 必須是 2–${MAX_BLOCK_QUESTIONS} 題的陣列（單題請用 question／choices）`);
    return;
  }
  qs.forEach((q, i) => {
    const prefix = `block.questions[${i}].`;
    if (!isPlainObject(q)) {
      errors.push(`block.questions[${i}] 必須是物件`);
      return;
    }
    for (const k of unknownKeys(q, QUESTION_KEYS)) errors.push(`${prefix}有未定義的欄位：${k}`);
    if (q.question === undefined) errors.push(`${prefix}question 必填`);
    if (q.choices === undefined) errors.push(`${prefix}choices 必填（至少兩個）`);
    validateQuestion(q, prefix, errors);
  });
}

function validateComplete(complete: unknown, errors: string[]): void {
  if (!isPlainObject(complete)) {
    errors.push("complete 必須是物件");
    return;
  }
  for (const k of unknownKeys(complete, COMPLETE_KEYS)) errors.push(`complete 有未定義的欄位：${k}`);

  const files = complete.changed_files;
  if (!Array.isArray(files) || !files.every(isNonEmptyString)) {
    errors.push("complete.changed_files 必須是非空字串的陣列（可以是空陣列）");
  }
  if (!isNonEmptyString(complete.verification)) errors.push("complete.verification 必須是非空字串");
  if (!isNonEmptyString(complete.residual_risk)) errors.push("complete.residual_risk 必須是非空字串");
}

function validateFiles(files: unknown, errors: string[]): void {
  if (!Array.isArray(files) || files.length === 0 || !files.every(isNonEmptyString)) {
    errors.push("files 必須是非空字串的陣列（至少一個）");
    return;
  }
  for (const f of files) if (!f.startsWith("/")) errors.push(`files 必須是絕對路徑：${f}`);
}

/** 驗證一個已解析的物件是否為合法事件。回傳所有錯誤，不只第一個。 */
export function validateEvent(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(value)) return { ok: false, errors: ["事件必須是 JSON 物件"] };

  const type = value.type;
  const allowed = [...BASE_KEYS];
  if (type === "block") allowed.push("block");
  if (type === "complete") allowed.push("complete");
  const takesFiles = (FILE_EVENT_TYPES as readonly unknown[]).includes(type);
  if (takesFiles) allowed.push("files");
  if (type === "say") allowed.push("topic");
  for (const k of unknownKeys(value, allowed)) {
    errors.push(
      k === "block" || k === "complete" ? `${k} 只能出現在 type=${k} 的事件`
      : k === "files" ? `files 只能出現在 type=${FILE_EVENT_TYPES.join("／")} 的事件`
      : k === "topic" ? "topic 只能出現在 type=say 的事件"
      : `未定義的欄位：${k}`,
    );
  }

  if (typeof value.id !== "string" || !EVENT_ID_PATTERN.test(value.id)) {
    errors.push(`id 格式不合法：${JSON.stringify(value.id)}（需為 evt_ 加 26 碼 ULID）`);
  }
  if (typeof value.ts !== "string" || !TS_PATTERN.test(value.ts) || Number.isNaN(Date.parse(value.ts))) {
    errors.push(`ts 必須是含時區的 ISO-8601：${JSON.stringify(value.ts)}`);
  }
  if (!(EVENT_TYPES as readonly unknown[]).includes(type)) {
    errors.push(`type 不合法：${JSON.stringify(type)}（允許：${EVENT_TYPES.join("、")}）`);
  }
  for (const k of ["pane", "ws", "tab", "summary"] as const) {
    if (!isNonEmptyString(value[k])) errors.push(`${k} 必須是非空字串`);
  }

  if (type === "block") validateBlock(value.block, errors);
  if (type === "complete") validateComplete(value.complete, errors);
  if (takesFiles && value.files !== undefined) validateFiles(value.files, errors);
  if (type === "say" && value.topic !== undefined && !isNonEmptyString(value.topic)) {
    errors.push("topic 必須是非空字串");
  }

  return errors.length ? { ok: false, errors } : { ok: true, event: value as unknown as PaneEvent };
}

/** 解析事件檔的一行。壞行回傳錯誤而不丟例外，讓讀取端可以跳過壞行繼續讀。 */
export function parseEventLine(line: string): ValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    return { ok: false, errors: [`不是合法 JSON：${(e as Error).message}`] };
  }
  return validateEvent(parsed);
}

/** 序列化成事件檔的一行（含結尾換行）。JSON.stringify 會把字串裡的換行逸出，所以結果保證只有一行。 */
export function serializeEvent(event: PaneEvent): string {
  return JSON.stringify(event) + "\n";
}

// ---- id 與時間戳 ----

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 產生時間可排序的唯一 id：evt_ + ULID（48 bit 毫秒時間 + 80 bit 亂數，Crockford base32）。 */
export function newEventId(now: number = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (const b of bytes) rand += CROCKFORD[b % 32];
  return `evt_${time}${rand}`;
}

/** 本地時區的 ISO-8601，例如 2026-10-10T09:12:00.123+08:00。 */
export function formatTimestamp(date: Date = new Date()): string {
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`
  );
}
