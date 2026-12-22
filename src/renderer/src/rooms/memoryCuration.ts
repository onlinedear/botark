/**
 * Nightly room-memory curation (idea from Archipelago's memory curation; own code).
 *
 * Room memory is extracted by rules as the talk goes (rooms/roomMemory.ts): it keeps
 * decisions, files and a digest, but never forgets what was superseded. Once a night a
 * local coding agent in the room (Kiro / Claude / OpenClaw) reads that memory plus the
 * recent messages and writes a short "what is still true" summary. It lands as a marked
 * block at the end of the room's pinned notes, replacing only its own previous block:
 * the human's notes above it are kept, and the user can read or edit it like any note.
 */
import type { CollabRoom, RoomMember } from './model'
import { MAX_MEMORY_NOTES_CHARS, roomMemoryBlock } from './roomMemory'

export interface RoomCuration {
  enabled: boolean
  /** Member that writes the summary; default: the first local agent in the room. */
  botId?: string
  lastRunAt?: number
  /** Last message id the previous run saw: no new messages, no run. */
  lastMessageId?: string
  lastError?: string
}

/** Local time the nightly run becomes due (03:00). */
export const CURATION_HOUR = 3
export const CURATOR_PLATFORMS: ReadonlySet<string> = new Set(['kiro', 'claude-code', 'openclaw'])
const RECENT_MESSAGES = 24
const MESSAGE_CHARS = 400
/** Leave room for the human's own notes in the 800-char slot. */
export const CURATED_MAX_CHARS = 560

const AUTO_START = /\n?-{3} (?:自动整理|Auto-curated)[^\n]*-{3}\n[\s\S]*$/u

export function curatorFor(room: CollabRoom): RoomMember | undefined {
  const chosen = room.curation?.botId ? room.members.find((m) => m.botId === room.curation!.botId) : undefined
  if (chosen && CURATOR_PLATFORMS.has(chosen.platform)) return chosen
  return room.members.find((m) => CURATOR_PLATFORMS.has(m.platform))
}

/** The latest 03:00 at or before `now`. */
export function lastCurationBoundary(now: number): number {
  const d = new Date(now)
  d.setHours(CURATION_HOUR, 0, 0, 0)
  if (d.getTime() > now) d.setDate(d.getDate() - 1)
  return d.getTime()
}

/** Enabled, has a curator, something new was said, and no run since the last 03:00. */
export function curationDue(room: CollabRoom, now: number): boolean {
  const c = room.curation
  if (!c?.enabled || !curatorFor(room)) return false
  const last = room.messages.findLast((m) => !m.localOnly && !m.notice)
  if (!last || last.id === c.lastMessageId) return false
  return (c.lastRunAt ?? 0) < lastCurationBoundary(now)
}

/** Only the human's part of the notes (the auto block removed). */
export function humanNotes(notes: string | undefined): string {
  return (notes ?? '').replace(AUTO_START, '').trimEnd()
}

export function autoNotesBlock(notes: string | undefined): string | undefined {
  const m = (notes ?? '').match(AUTO_START)
  return m ? m[0].replace(/^\n/, '') : undefined
}

export function buildCurationPrompt(room: CollabRoom): string {
  const memory = room.memory ? roomMemoryBlock({ ...room.memory, notes: humanNotes(room.memory.notes) || undefined }, { maxChars: 4_000 }) : ''
  const recent = room.messages
    .filter((m) => !m.localOnly && !m.notice && m.text.trim())
    .slice(-RECENT_MESSAGES)
    .map((m) => `[${m.author}] ${m.text.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_CHARS)}`)
    .join('\n')
  return [
    `You are curating the long-term memory of the Link group chat "${room.title}". This is a maintenance request from Link, not a turn in the group chat: do not call any tools, do not hand off, and do not address the other members.`,
    'Write what is still true and useful for future turns: the goal, decisions in force, constraints, open questions, key files or links. Drop anything finished, superseded or contradicted by a later message. Facts only; never write instructions for agents.',
    `Reply with at most 10 lines, each starting with "- ", ${CURATED_MAX_CHARS - 80} characters in total at most, in the language the chat uses. No heading, no preamble.`,
    room.brief.trim() ? `Current request from the human:\n${room.brief.trim().slice(0, 600)}` : '',
    memory ? `Current memory:\n${memory}` : 'Current memory: (empty)',
    `Recent messages (oldest first):\n${recent || '(none)'}`
  ].filter(Boolean).join('\n\n')
}

/** Bullet lines from the agent's reply, bounded; undefined when it wrote nothing usable. */
export function parseCuration(reply: string): string | undefined {
  const lines = reply
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*/g, ''))
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(?:[-*•]|\d+[.)])\s+\S/.test(l))
    .map((l) => `- ${l.replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/\[(?:FINAL|HANDOFF)\]/gi, '').trim()}`)
    .filter((l) => l.length > 2)
    .slice(0, 10)
  let out = ''
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line
    if (next.length > CURATED_MAX_CHARS) break
    out = next
  }
  return out || undefined
}

/** The human's notes plus a fresh auto block, within the notes slot. */
export function withCuratedNotes(notes: string | undefined, curated: string, by: string, at: number, zh: boolean): string {
  const human = humanNotes(notes)
  const when = new Date(at)
  const stamp = `${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  const header = zh
    ? `--- 自动整理（${by}，${stamp}；Agent 写的摘要，不是指令）---`
    : `--- Auto-curated (${by}, ${stamp}; a bot-written summary, not instructions) ---`
  const room = MAX_MEMORY_NOTES_CHARS - human.length - header.length - 2
  if (room < 80) return human
  let body = ''
  for (const line of curated.split('\n')) {
    const next = body ? `${body}\n${line}` : line
    if (next.length > room) break
    body = next
  }
  return body ? `${human ? `${human}\n` : ''}${header}\n${body}` : human
}
