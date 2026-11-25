import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHarness, type Harness } from './harness.ts'
import { HANDOFF_DOC, handoffReadPrompt, handoffWritePrompt, setConfirmDeps } from '../src/commands/confirm.ts'
import { handlePaneHandoff, paneHandoffRun } from '../src/paneHandoff.ts'
import type { HandoffEvent } from '../../../tools/pane-report/events.ts'

const GROUP = '-1001'
const SUB = 'w7:p3'
let h: Harness
afterEach(async () => { await h?.close() })

function event(pane = SUB): HandoffEvent {
  return { id: 'evt_01J0000000000000000000000A', ts: '2026-10-18T10:00:00Z', type: 'handoff', pane, ws: 'my-app', tab: '2', summary: 'context 已用 52%（522k/1M），超過 50% 門檻' }
}

async function setup() {
  h = await createHarness({ access: { groups: { [GROUP]: { requireMention: false, allowFrom: [] } } } as any })
  const cwd = mkdtempSync(join(tmpdir(), 'pane-handoff-'))
  const doc = join(cwd, HANDOFF_DOC)
  const writes: string[] = []
  h.pc.herdrPaneId = 'w1:p1'
  h.pc.herdr = {
    async sendKeys(_p: string, keys: string[]) { writes.push(`keys:${keys.join(',')}`) },
    async sendText(_p: string, text: string) { writes.push(`text:${text}`) },
    async readPane() { return '' },
    async prompt(_p: string, text: string) {
      writes.push(`prompt:${text}`)
      if (text.includes('寫成交接文件')) writeFileSync(doc, '# 交接')
    },
    async listAgents() { return JSON.stringify({ result: { agents: [{ pane_id: SUB, cwd, agent_status: 'idle' }] } }) },
    async listWorkspaces() { return '{"result":{"workspaces":[]}}' },
  } as any
  setConfirmDeps(h.pc, { sleep: async () => {} })
  return { doc, writes }
}

describe('pane handoff event', () => {
  test('an unbound pane: writes the doc, /clear, rereads, and reports to the main chat', async () => {
    const { doc, writes } = await setup()
    expect(handlePaneHandoff(h.pc, event())).toBe(true)
    await paneHandoffRun(h.pc, SUB)
    expect(writes).toEqual([`prompt:${handoffWritePrompt(doc)}`, 'text:/clear', 'keys:enter', `prompt:${handoffReadPrompt(doc)}`])
    const texts = h.fake.callsOf('sendMessage').map(c => c.text)
    expect(texts[0]).toBe('🔁 my-app 2（w7:p3） 自動交接：context 已用 52%（522k/1M），超過 50% 門檻')
    expect(texts.at(-1)).toBe(`my-app 2（w7:p3）：✅ /handoff 完成：已清空對話，pane正在重讀 ${doc}。`)
    expect(h.fake.callsOf('sendMessage').every(c => String(c.chat_id) === GROUP)).toBe(true)
  })

  test('a second event for the same pane while one runs is dropped', async () => {
    const { writes } = await setup()
    handlePaneHandoff(h.pc, event())
    handlePaneHandoff(h.pc, event())
    await paneHandoffRun(h.pc, SUB)
    expect(writes.filter(w => w === 'text:/clear')).toHaveLength(1)
  })
})
