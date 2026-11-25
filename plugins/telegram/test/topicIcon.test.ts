/**
 * Topic icons: keyword pick among Telegram's allowed icons, random fallback,
 * and topic creation still works when the icon list can't be fetched.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { pickIcon } from '../src/topicIcon.ts'
import { createHarness, ALICE, type Harness } from './harness.ts'

const STICKERS = [
  { emoji: '🤖', custom_emoji_id: 'bot' },
  { emoji: '💰', custom_emoji_id: 'money' },
  { emoji: '✈', custom_emoji_id: 'plane' }, // listed without U+FE0F
  { emoji: '🎨', custom_emoji_id: 'art' },
  { emoji: '🔥', custom_emoji_id: 'fire' },
]

describe('pickIcon', () => {
  test('matches keywords in the workspace name', () => {
    expect(pickIcon('Agents', STICKERS)).toBe('bot')
    expect(pickIcon('支付開發', STICKERS)).toBe('money')
    expect(pickIcon('trip-jp', STICKERS)).toBe('plane')
    expect(pickIcon('MyDesignSystem', STICKERS)).toBe('art')
  })

  test('short ASCII keywords only match whole words', () => {
    // "ai" must not hit "email", "ui" must not hit "build": falls to random.
    expect(pickIcon('email-build', STICKERS, () => 0.99)).toBe('fire')
  })

  test('no keyword match picks at random among the offered icons', () => {
    expect(pickIcon('zzz', STICKERS, () => 0)).toBe('bot')
    expect(pickIcon('zzz', STICKERS, () => 0.5)).toBe('plane')
  })

  test('a matched emoji Telegram does not offer falls back to random', () => {
    expect(pickIcon('my-shop', STICKERS, () => 0.99)).toBe('fire')
  })

  test('no usable icons → undefined', () => {
    expect(pickIcon('Agents', [])).toBeUndefined()
    expect(pickIcon('Agents', [{ emoji: '🤖' }])).toBeUndefined()
  })
})

describe('topic creation with icons', () => {
  let h: Harness
  afterEach(async () => { await h?.close() })
  const CHAT = String(ALICE.id)

  test('new topic gets the picked icon; the list is fetched once', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    await h.callTool('reply', { chat_id: CHAT, text: 'a', topic: 'Agents' })
    await h.callTool('reply', { chat_id: CHAT, text: 'b', topic: 'web-dev' })

    const [first, second] = h.fake.callsOf('createForumTopic')
    expect(first).toMatchObject({ name: 'Agents', icon_custom_emoji_id: 'icon-bot' })
    expect(second).toMatchObject({ name: 'web-dev', icon_custom_emoji_id: 'icon-laptop' })
    expect(h.fake.callsOf('getForumTopicIconStickers')).toHaveLength(1)
  })

  test('icon list fetch fails → topic is still created, without an icon', async () => {
    h = await createHarness({ access: { allowFrom: [CHAT] } })
    h.fake.failNext('getForumTopicIconStickers', { error_code: 500, description: 'Internal Server Error' })
    const res = await h.callTool('reply', { chat_id: CHAT, text: 'a', topic: 'Agents' })

    expect(res.isError).toBe(false)
    const created = h.fake.lastCall('createForumTopic')
    expect(created).toMatchObject({ name: 'Agents' })
    expect(created).not.toHaveProperty('icon_custom_emoji_id')
  })
})
