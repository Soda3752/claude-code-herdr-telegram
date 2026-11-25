import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseStatus } from '../src/commands/statusline.ts'

test('5 小時用量：新版狀態列把「会话」標成「时段」也讀得到', () => {
  const screen = readFileSync(join(import.meta.dir, 'fixtures', 'statusline-idle.txt'), 'utf8').replace('会话', '时段')
  const s = parseStatus(screen)
  expect(s.ok).toBe(true)
  if (!s.ok) return
  expect(s.sessionPct).toBe(16)
  expect(s.sessionReset).toBe('3 小時 10 分')
  expect(s.weeklyPct).toBe(3)
})
