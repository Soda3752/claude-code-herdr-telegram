/**
 * Icon for a new topic. Bots may only use the emoji Telegram offers as topic
 * icons (getForumTopicIconStickers), so pick by keywords in the workspace name
 * among those, and fall back to a random one when nothing matches.
 */

import type { PluginContext } from './context.ts'

export type IconSticker = { emoji?: string; custom_emoji_id?: string }

// First match wins; each emoji is only used if Telegram offers it as a topic icon.
const RULES: Array<[string, string[]]> = [
  ['🤖', ['agent', 'bot', 'claude', 'codex', 'ai', '總管', '助理']],
  ['💰', ['pay', 'pay', 'wallet', 'money', 'bank', '支付專案', '支付', '金流', '錢包']],
  ['🛒', ['shop', 'buy', 'cart', 'store', 'mall', 'order', '購', '買', '商城']],
  ['✈️', ['travel', 'trip', 'flight', 'jp', 'japan', '日本', '旅']],
  ['📱', ['app', 'ios', 'android', 'mobile', 'kmp', '手機']],
  ['🎨', ['design', 'ui', 'figma', 'canvas', '設計']],
  ['🧪', ['test', 'qa', 'e2e', '測試']],
  ['📈', ['report', 'analytics', 'metric', 'dashboard', '報表', '分析']],
  ['📝', ['doc', 'note', 'wiki', 'obsidian', 'outline', '文件', '筆記']],
  ['🔬', ['research', 'lab', 'poc', 'prototype', '研究', '實驗']],
  ['🎮', ['game', '遊戲']],
  ['📚', ['learn', 'study', 'course', '學']],
  ['💻', ['web', 'api', 'server', 'backend', 'frontend', 'dev', 'vpn', 'cloud', '開發']],
]

// Topic icons are listed as "⚡️" or "⚡" inconsistently; compare without U+FE0F.
const bare = (s: string) => s.replace(/️/g, '')

/** The custom_emoji_id for this workspace, or undefined when no icons are offered. */
export function pickIcon(workspace: string, stickers: IconSticker[], random = Math.random): string | undefined {
  const usable = stickers.filter(s => s.emoji && s.custom_emoji_id)
  if (usable.length === 0) return undefined
  const name = workspace.toLowerCase()
  // "trip-jp", "MyShopApp" → [pa, jp] / [my, shop, app]: ASCII keywords match whole
  // words so "ai" doesn't hit "email"; long ones may prefix ("design" in "designs").
  const words = workspace.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const matches = (k: string) => /^[a-z0-9]+$/.test(k)
    ? words.some(w => w === k || (k.length >= 4 && w.startsWith(k)))
    : name.includes(k)
  for (const [emoji, keys] of RULES) {
    if (!keys.some(matches)) continue
    const hit = usable.find(s => bare(s.emoji!) === bare(emoji))
    if (hit) return hit.custom_emoji_id
  }
  return usable[Math.floor(random() * usable.length)]!.custom_emoji_id
}

// The icon list rarely changes; fetch once per plugin run. A failed fetch isn't
// cached, so the next new topic tries again.
const cache = new WeakMap<PluginContext, IconSticker[]>()

/** Best effort: undefined means "create the topic without an icon". */
export async function topicIconFor(pc: PluginContext, workspace: string): Promise<string | undefined> {
  let stickers = cache.get(pc)
  if (!stickers) {
    try {
      const got = await pc.bot.api.getForumTopicIconStickers()
      if (!Array.isArray(got)) return undefined
      stickers = got as IconSticker[]
      cache.set(pc, stickers)
    } catch (err) {
      pc.log(`telegram channel: getForumTopicIconStickers failed, topic "${workspace}" gets no icon: ${err}\n`)
      return undefined
    }
  }
  return pickIcon(workspace, stickers)
}
