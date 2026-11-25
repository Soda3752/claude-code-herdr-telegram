import { describe, expect, test } from 'bun:test'
import { rolePrompt } from '../src/agentRole.ts'

describe('rolePrompt: project agent is a commander', () => {
  const role = rolePrompt('demo', 'abcd1234')

  test('forbids editing files itself and dispatches to a new pane', () => {
    expect(role).toContain('你是指揮者，不是實作者')
    expect(role).toContain('herdr tab create --workspace "$HERDR_WORKSPACE_ID"')
    expect(role).toContain('herdr agent start')
  })

  test('dispatched panes report through pane-report, without Remote Control', () => {
    expect(role).toContain('不要掛 Remote Control')
    expect(role).not.toContain('--remote-control')
    expect(role).toMatch(/complete --summary .*--changed-file/)
  })

  test('closes the implementation pane after forwarding its complete', () => {
    expect(role).toContain('herdr pane close <pane_id>')
  })

  test('no unresolved template placeholders', () => {
    expect(role).not.toContain('${')
  })
})
