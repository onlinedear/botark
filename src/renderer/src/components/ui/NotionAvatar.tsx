import { memo } from 'react'
import { createAvatar } from '@dicebear/core'
import * as notionists from '@dicebear/notionists'
import { cn } from '@/lib/cn'

/**
 * Bot avatars: DiceBear's "Notionists" style (code MIT, artwork CC0 by Zoish,
 * https://www.dicebear.com/styles/notionists/). A seed always yields the same
 * face, so a bot keeps its look without storing an image.
 *
 * Stored fields keep their old names: `avatarShape` is the face variant (any
 * string; values saved by older versions simply pick another face) and
 * `avatarColor` is one of the background color ids below.
 */

export const BOT_COLORS = [
  { id: 'black', label: 'Stone', bg: '#e7e5e4' },
  { id: 'brown', label: 'Sand', bg: '#ecd9c6' },
  { id: 'red', label: 'Rose', bg: '#ffd5dc' },
  { id: 'orange', label: 'Peach', bg: '#ffdfbf' },
  { id: 'yellow', label: 'Butter', bg: '#fdf0b5' },
  { id: 'green', label: 'Mint', bg: '#c8f2d4' },
  { id: 'cyan', label: 'Aqua', bg: '#c3ece6' },
  { id: 'blue', label: 'Sky', bg: '#b6e3f4' },
  { id: 'violet', label: 'Lavender', bg: '#d1d4f9' },
  { id: 'magenta', label: 'Orchid', bg: '#f3c6e8' },
  { id: 'gray', label: 'Mist', bg: '#dfe3e8' }
] as const

export type BotColorId = (typeof BOT_COLORS)[number]['id']

/** Faces offered per page in the avatar editor. */
export const AVATAR_PAGE_SIZE = 20

export function avatarVariantsPage(page: number): string[] {
  return Array.from({ length: AVATAR_PAGE_SIZE }, (_, i) => `v${page * AVATAR_PAGE_SIZE + i + 1}`)
}

function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function resolveBotColor(seed: string, color?: string | null): BotColorId {
  if (color && BOT_COLORS.some((c) => c.id === color)) return color as BotColorId
  // Skip the two neutral tones for the automatic pick, so default avatars stay colorful.
  const colorful = BOT_COLORS.filter((c) => c.id !== 'black' && c.id !== 'gray')
  return colorful[hash(seed) % colorful.length]!.id
}

export function botColorHex(colorId: BotColorId): string {
  return (BOT_COLORS.find((c) => c.id === colorId) ?? BOT_COLORS[0]).bg
}

/** The DiceBear seed for a bot: its id, plus the picked variant when there is one. */
export function avatarSeed(seed: string, variant?: string | null): string {
  return variant && variant !== DEFAULT_VARIANT ? `${seed}#${variant}` : seed
}

/** Stored variant meaning "the bot's own default face". */
export const DEFAULT_VARIANT = 'default'

const cache = new Map<string, string>()
const CACHE_LIMIT = 300

/** `data:` URI of the face for `seed` (no background; the tile draws it). */
export function notionAvatarUri(seed: string): string {
  const hit = cache.get(seed)
  if (hit) return hit
  const uri = createAvatar(notionists, { seed }).toDataUri()
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string)
  cache.set(seed, uri)
  return uri
}

interface NotionAvatarProps {
  /** Stable id (usually the bot id). */
  seed: string
  /** Picked face variant (`avatarShape`). */
  variant?: string | null
  /** Background color id (`avatarColor`). */
  color?: string | null
  sizePx?: number
  /** Square-ish tile instead of a circle. */
  rounded?: 'full' | 'xl'
  className?: string
}

export const NotionAvatar = memo(function NotionAvatar({
  seed,
  variant,
  color,
  sizePx = 36,
  rounded = 'full',
  className
}: NotionAvatarProps) {
  const bg = botColorHex(resolveBotColor(seed, color))
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block shrink-0 overflow-hidden ring-1 ring-black/5 select-none',
        rounded === 'full' ? 'rounded-full' : 'rounded-xl',
        className
      )}
      style={{ width: sizePx, height: sizePx, backgroundColor: bg }}
    >
      <img
        src={notionAvatarUri(avatarSeed(seed, variant))}
        alt=""
        draggable={false}
        className="size-full object-cover"
      />
    </span>
  )
})
