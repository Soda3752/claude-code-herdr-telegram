// 併發測試用的寫入程序：等到指定時間點才開始，連續附加 count 筆事件。
// 用法：bun stress-writer.ts <file> <writerId> <count> <summaryBytes> <startAtMs>
import { appendEvent } from "../store.ts";
import { formatTimestamp, newEventId } from "../events.ts";

const [file, writerId, count, size, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) {}
const filler = String(writerId).repeat(Number(size));
for (let i = 0; i < Number(count); i++) {
  appendEvent(
    { id: newEventId(), ts: formatTimestamp(), type: "progress", pane: `w2X:p${writerId}`, ws: "my-app", tab: "2", summary: `${writerId}#${i}#${filler}` },
    file,
  );
}
