import { isAcpPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import { WECOM_AUTHOR_PREFIX } from '@shared/wecom'
import { isToolRequest } from './toolRequests'
import {
  DEFAULT_MEMORY_MAX_CHARS,
  normalizeTurnPromptOptions,
  resolveTurnMemory,
  roomMemoryBlock,
  sliceSafe,
  stripRoomProtocolLines,
  truncateRoomMessage,
  type RoomMemory,
  type TurnPromptOptions
} from './roomMemory'
import type { ChatMediaPart } from '@/types'

export { advanceRoomMemory } from './roomMemory'
export type { RoomMemory, TurnPromptOptions } from './roomMemory'

export interface RoomMember {
  botId: string
  accountId: string
  platform: PlatformId
  name: string
  agentId?: string
  sessionId?: string
  hermesSessionKey?: string
  cursor: number
  /** Revision key of the last human brief already delivered to this member's upstream session. */
  briefKey?: string
}

export function freshRoomSession(platform: PlatformId) {
  return {
    cursor: 0, sessionId: undefined, briefKey: undefined,
    hermesSessionKey: platform === 'hermes' ? createId('hermes') : undefined
  }
}

export interface RoomReference {
  label: string
  text: string
}

export interface RoomMessage {
  id: string
  author: string
  text: string
  media?: ChatMediaPart[]
  mediaSource?: Pick<RoomMember, 'accountId' | 'platform' | 'agentId' | 'sessionId'>
  references?: RoomReference[]
  authorBotId?: string
  notice?: boolean
  final?: boolean
  handoffBotIds?: string[]
  localOnly?: boolean
  /** Platform message ID of a forwarded spontaneous bot post, used for per-room dedupe. */
  sourceMessageId?: string
  createdAt?: number
  /** A member asked the human (room_ask_human); `options` render as answer buttons. */
  question?: { options?: string[] }
  /** Coding agents: tokens / cost / context reported for this turn. */
  turnUsage?: import('@shared/turnUsage').TurnUsage
}

export type RoomTodoStatus = 'open' | 'doing' | 'done'

/** Shared room todo, editable by members (room_todo_* tools) and by the human. */
export interface RoomTodo {
  id: string
  text: string
  status: RoomTodoStatus
  /** Member name responsible for it, if any. */
  owner?: string
  /** Who created it: a member name or "User". */
  by: string
  updatedAt: number
}

export const ROOM_TODO_LIMIT = 50

export interface CollabRoom {
  id: string
  title: string
  pinned?: boolean
  members: RoomMember[]
  messages: RoomMessage[]
  mode: 'manual' | 'auto'
  limit: number
  brief: string
  /** Present on a native coordination room owned by this administrator. */
  coordinatorId?: string
  slackParent?: string
  slackChannel?: string
  slackThread?: string
  finalId?: string
  createdAt?: number
  todos?: RoomTodo[]
  /** Scheduled tasks (rooms/schedules.ts). */
  schedules?: import('./schedules').RoomSchedule[]
  /** Bounded local memory covering earlier turns beyond the raw recent window. */
  memory?: RoomMemory
  /** Nightly memory curation by a local agent (rooms/memoryCuration.ts). */
  curation?: import('./memoryCuration').RoomCuration
}

/** The member question the human has not answered yet: the room's latest visible post. */
export function openQuestion(room: CollabRoom): RoomMessage | undefined {
  const last = room.messages.findLast((m) => !m.localOnly && !m.notice)
  return last?.question && last.authorBotId ? last : undefined
}

/** Open todos as prompt context, so every member (tools or not) sees the shared list. */
function todoContext(room: CollabRoom): string | undefined {
  const todos = (room.todos ?? []).filter((t) => t.status !== 'done')
  if (!todos.length) return undefined
  return 'Shared todos:\n' + todos.map((t) =>
    `- [${t.status}] ${t.text}${t.owner ? ` (owner @${t.owner})` : ''} {id: ${t.id}}`
  ).join('\n')
}

export function normalizeMentionName(name: string): string {
  return name.normalize('NFC').replace(/[\p{Zs}\t]+/gu, ' ').replace(/ *[·•・] */g, '·').trim().toLowerCase()
}

const horizontalSpace = '[\\p{Zs}\\t]'
export const mentionStartPattern = String.raw`(?:(?<![\p{Script=Latin}\p{M}\p{N}_.+@＠-])|(?<=(?<![\p{Script=Latin}\p{N}_])__))[@＠]`
const ignoredMentionText = new RegExp([
  // Fenced blocks (including unclosed blocks), blockquotes, and inline backtick spans.
  /^[\p{Zs}\t]*(?<fence>(?<fenceChar>`|~)\k<fenceChar>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^[\p{Zs}\t]*\k<fence>\k<fenceChar>*[\p{Zs}\t]*\r?$|(?![\s\S]))/u.source,
  String.raw`^[\p{Zs}\t]*>[^\n]*`,
  /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/u.source,
  // Text inside paired CJK brackets or curly quotes is an example or a quotation, not a
  // call ("别写「@Kiro」" does not wake Kiro). An unclosed quote still counts (idea from SuperHive).
  String.raw`「[^」]{0,2000}」|『[^』]{0,2000}』|“[^”]{0,2000}”|‘[^’]{0,2000}’`,
  // Markdown link destinations, absolute URLs, and slash-prefixed paths.
  String.raw`(?<=\]\()[^)\r\n]+`,
  /(?:\b(?:[a-z][a-z\d+.-]*:\/\/|www\.|(?:[a-z\d-]+\.)+[a-z]{2,}(?=[/#?]))|\/)[^\s<>"'`()\[\]，。！？；、：]+/u.source
].join('|'), 'gimu')

function mentionNamePattern(name: string): string {
  return name.split(/([ ·])/).map((part) => {
    if (part === ' ') return `${horizontalSpace}+`
    if (part === '·') return `${horizontalSpace}*[·•・]${horizontalSpace}*`
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('')
}

export interface MentionSegment {
  text: string
  member?: RoomMember
}

interface CompiledMentionRoster {
  botIds: string[]
  names: string[]
  byName: Map<string, RoomMember>
  matcher?: RegExp
}

const MAX_COMPILED_MENTION_ROSTERS = 32
const compiledMentionMatchers = new Map<string, RegExp | undefined>()
let lastMentionRoster: CompiledMentionRoster | undefined

function compileMentionRoster(members: ReadonlyArray<RoomMember>): CompiledMentionRoster {
  if (
    lastMentionRoster &&
    lastMentionRoster.botIds.length === members.length &&
    lastMentionRoster.botIds.every((id, i) => id === members[i]!.botId && lastMentionRoster!.names[i] === members[i]!.name)
  ) {
    return lastMentionRoster
  }

  const byName = new Map<string, RoomMember>()
  let signature = ''
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!
    const name = normalizeMentionName(member.name)
    if (name && !byName.has(name)) byName.set(name, member)
    signature += `${member.botId.length}:${member.botId}${member.name.length}:${member.name};`
  }

  let matcher: RegExp | undefined
  if (byName.size > 0) {
    if (compiledMentionMatchers.has(signature)) {
      matcher = compiledMentionMatchers.get(signature)
    } else {
      const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(mentionNamePattern)
      // Allow Markdown's double underscores at either boundary while excluding word and domain suffixes.
      const after = String.raw`(?![\p{Script=Latin}\p{M}\p{N}]|_(?!_(?![\p{Script=Latin}\p{N}_]))|[.-][\p{L}\p{N}_]|${horizontalSpace}*[·•・]${horizontalSpace}*[\p{L}\p{N}])`
      matcher = new RegExp(`${mentionStartPattern}(${names.join('|')})${after}`, 'giu')
      if (compiledMentionMatchers.size >= MAX_COMPILED_MENTION_ROSTERS) {
        const oldest = compiledMentionMatchers.keys().next().value
        if (oldest !== undefined) compiledMentionMatchers.delete(oldest)
      }
      compiledMentionMatchers.set(signature, matcher)
    }
  }

  const compiled: CompiledMentionRoster = {
    botIds: members.map((m) => m.botId),
    names: members.map((m) => m.name),
    byName,
    matcher
  }
  lastMentionRoster = compiled
  return compiled
}

export function splitMentionSegments(
  text: string,
  members: ReadonlyArray<RoomMember>
): MentionSegment[] {
  if (!text || !members.length || !/[@＠]/u.test(text)) return text ? [{ text }] : []
  const { byName, matcher } = compileMentionRoster(members)
  if (!matcher) return [{ text }]

  const normalized = text.normalize('NFC')
  // Only decomposed text needs an offset map to preserve the original spelling in the segments.
  const offsets = normalized === text ? undefined : new Map<number, number>()
  if (offsets) {
    let offset = 0
    for (const { index, segment } of new Intl.Segmenter().segment(text)) {
      offsets.set(offset, index)
      offset += segment.normalize('NFC').length
    }
    offsets.set(offset, text.length)
  }
  const ignored = normalized.matchAll(ignoredMentionText)
  let excluded = ignored.next().value

  const segments: MentionSegment[] = []
  let cursor = 0
  for (const match of normalized.matchAll(matcher)) {
    const end = match.index + match[0].length
    while (excluded && excluded.index + excluded[0].length <= match.index) excluded = ignored.next().value
    if (excluded && end > excluded.index) continue
    const member = byName.get(normalizeMentionName(match[1]!))
    if (!member) continue
    const startOriginal = offsets?.get(match.index) ?? match.index
    const endOriginal = offsets?.get(end) ?? end
    if (startOriginal > cursor) segments.push({ text: text.slice(cursor, startOriginal) })
    segments.push({ text: text.slice(startOriginal, endOriginal), member })
    cursor = endOriginal
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) })
  }
  return segments
}

export function mentions(text: string, members: ReadonlyArray<RoomMember>): RoomMember[] {
  const seen = new Set<string>()
  const result: RoomMember[] = []
  for (const seg of splitMentionSegments(text, members)) {
    if (!seg.member) continue
    const key = seg.member.botId || seg.member.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(seg.member)
  }
  return result
}

function explicitHandoff(text: string): { botIds: string[]; text: string } | undefined {
  const reply = text.trimStart()
  const parse = (raw: string): string[] | undefined => {
    try {
      const botIds: unknown = JSON.parse(raw)
      if (Array.isArray(botIds) && botIds.every((id): id is string => typeof id === 'string' && Boolean(id))) {
        return [...new Set(botIds)]
      }
    } catch {
      /* invalid header is ordinary text */
    }
    return undefined
  }
  const header = /^\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*(?:\r?\n|$)/iu.exec(reply)
  if (header) {
    const botIds = parse(header[1]!)
    if (botIds) return { botIds, text: reply.slice(header[0].length).trimStart() }
  }
  // Some agents append the control line at the end instead of the first line.
  const trailing = /(?:^|\r?\n)[\p{Zs}\t]*\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*$/iu.exec(reply)
  if (trailing) {
    const botIds = parse(trailing[1]!)
    if (botIds) return { botIds, text: reply.slice(0, trailing.index).trimEnd() }
  }
  return undefined
}

const handoffRequest = /^(?:在吗|在不在|回一声|回一下|说话|回复|回答|测试|看看|请|帮忙|处理|核实|检查|确认|审阅|评估|麻烦|能否|可否|能不能|(?:你|您)(?:在吗|在不在|能否|能不能|可以|方便)|\b(?:please|reply|review|check|could you|can you|would you)\b)/iu
const relayedHandoffRequest = /^用户(?:在问|叫|让|请|想让|想知道)(?:你|您).*?(?:在不在|在吗|回一声|回一下|说话|回复|回答)/u
const thanksOrCourtesy = /^(?:感谢|多谢|谢谢|thanks\b|thank you\b|请(?:查收|知悉|参考)|please\s+(?:see|find|note)\s+(?!if\b|whether\b))/iu
const completedWork = /^(?:[^，,？?]*(?:已完成|已通过|已确认|完毕|(?:结果|结论|报告)(?:如下|显示|表明)|\b(?:is|are|was|were)\s+(?:now\s+)?(?:complete|finished|attached)\b)|(?:确认|核实|审阅|检查|评估|测试)(?:了|完了|(?:结果|结论|报告)?\s*[:：]))/iu

function directHandoff(text: string, members: ReadonlyArray<RoomMember>): RoomMember | undefined {
  const paragraph = text
    .replace(/^(?:[\p{Zs}\t]*>[^\n]*(?:\n|$)|[\p{Zs}\t]*\r?\n)+/u, '')
    .split(/\r?\n(?=[\p{Zs}\t]*(?:\r?\n|>))/u, 1)[0]!.trimStart()
  const segments = splitMentionSegments(paragraph, members)
  const opening = segments[0]?.text
  const formatted = opening === '**' || opening === '__'
  const address = segments[formatted ? 1 : 0]
  if (!address?.member) return
  const remainder = paragraph.slice(address.text.length + (formatted ? 2 : 0))
  if (formatted && !remainder.startsWith(opening)) return
  const callout = (formatted ? remainder.slice(2) : remainder).replace(/^[\s,:，：、]+/u, '')
  const firstSentence = callout.split(/[。！!；;]|\.(?:\s|$)/u, 1)[0]!

  // Match the request at the start of the address. Words about work completed later in
  // the paragraph should not turn a deliverable (or a thank-you) into another turn.
  if (thanksOrCourtesy.test(firstSentence) || completedWork.test(firstSentence)) return
  if (handoffRequest.test(firstSentence) || relayedHandoffRequest.test(firstSentence) ||
    /[?？](?:\s|$)/u.test(firstSentence)) {
    return address.member
  }
}

/**
 * Teammates a [FINAL] reply asks to respond anywhere in its body, not just in the
 * opening paragraph. Each paragraph and sentence is checked with the same rule as the
 * opening address (an @mention followed by a request or a question), so a passing
 * mention ("@X runs elsewhere") still leaves the reply final.
 */
function requestedTeammates(body: string, members: ReadonlyArray<RoomMember>, speakerId: string): string[] {
  const chunks = body
    .split(/\r?\n/u)
    .flatMap((line) => line.split(/(?<=[。！!？?；;])|(?<=\.)(?=\s)/u))
    .map((chunk) => chunk.trim())
    .filter(Boolean)
  const botIds: string[] = []
  for (const chunk of chunks) {
    const target = directHandoff(chunk, members)
    if (target && target.botId !== speakerId && !botIds.includes(target.botId)) botIds.push(target.botId)
  }
  return botIds
}

type RoomReply =
  | { kind: 'tool'; text: string }
  | { kind: 'final'; text: string }
  | { kind: 'post'; text: string; botIds: string[] }

export function classifyRoomReply(reply: string, speakerId: string, roster: RoomMember[], room: CollabRoom, hasMedia = false): RoomReply {
  if (isToolRequest(reply)) return { kind: 'tool', text: reply }
  const isCoordinator = speakerId === room.coordinatorId
  const canDelegate = isCoordinator || (!room.coordinatorId && room.mode === 'auto')
  const handoff = explicitHandoff(reply)
  let text = handoff?.text ?? reply

  if ((!room.coordinatorId || isCoordinator) && isFinal(reply)) {
    const body = stripFinalPrefix(reply)
    if (!body.trim() && !hasMedia) return { kind: 'post', text: body, botIds: [] }
    const target = canDelegate ? directHandoff(body, roster) : undefined
    if (!target || target.botId === speakerId || !room.members.some((m) => m.botId === target.botId)) {
      // A request to a teammate later in the body still hands off, but only to the
      // teammates actually asked, not to every name the answer mentions.
      const requested = canDelegate
        ? requestedTeammates(body, roster, speakerId).filter((id) => room.members.some((m) => m.botId === id))
        : []
      if (!requested.length) return { kind: 'final', text: reply }
      return { kind: 'post', text: body, botIds: requested }
    }
    text = body
  }

  if (room.coordinatorId && !isCoordinator) return { kind: 'post', text, botIds: [room.coordinatorId] }
  if (!canDelegate) return { kind: 'post', text, botIds: [] }
  const botIds = handoff
    ? handoff.botIds.filter((id) => roster.some((m) => m.botId === id))
    : mentions(text, roster).map((m) => m.botId)
  return { kind: 'post', text, botIds }
}

function messageWithReferences(message: RoomMessage, text = message.text): string {
  return [text, ...(message.references ?? []).map((ref) =>
    `[Reference: ${ref.label}]\n${ref.text}`
  )].join('\n\n')
}

export function isHumanRoomMessage(message: RoomMessage): boolean {
  return !message.authorBotId && (
    message.author === 'User' || message.author.startsWith('Slack ') || message.author.startsWith(WECOM_AUTHOR_PREFIX)
  )
}

/**
 * Hide raw workspace `[TOOL]` request and result rows from the room transcript while
 * keeping media-only bot replies (which are marked `localOnly` for text-only mirrors).
 */
export function visibleRoomMessages(messages: readonly RoomMessage[]): RoomMessage[] {
  return messages.filter((message) =>
    !isToolRequest(message.text) && (Boolean(message.authorBotId) || message.author !== 'Tool')
  )
}

export function roomFailureNotice(name: string, delivered: boolean): string {
  return delivered ? `${name} 已收到消息，本轮还没有回复。` : `${name} 本轮未送达。`
}

const ROOM_NOTICE_SUFFIXES = [
  ' 已收到消息，本轮还没有回复。',
  ' 本轮未送达。',
  ' received the message but hasn’t replied yet.',
  ' received the message but has not replied yet.'
] as const

export function roomNoticeMember(text: string, members: ReadonlyArray<RoomMember>): RoomMember | undefined {
  const trimmed = text.trim()
  if (!trimmed || !members.length) return undefined
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length)
  for (const suffix of ROOM_NOTICE_SUFFIXES) {
    if (!trimmed.endsWith(suffix)) continue
    const name = normalizeMentionName(trimmed.slice(0, -suffix.length))
    const exact = byLength.find((m) => normalizeMentionName(m.name) === name)
    if (exact) return exact
  }
  const enPrefix = 'The message wasn’t delivered to '
  if (trimmed.startsWith(enPrefix) && trimmed.endsWith('.')) {
    const name = normalizeMentionName(trimmed.slice(enPrefix.length, -1))
    const exact = byLength.find((m) => normalizeMentionName(m.name) === name)
    if (exact) return exact
  }
  if (/^[@＠]/u.test(trimmed)) return mentions(trimmed, members)[0]
  for (const member of byLength) {
    if (trimmed.startsWith(`${member.name} `) || trimmed.startsWith(`${member.name}：`) || trimmed.startsWith(`${member.name}:`)) {
      return member
    }
  }
  return undefined
}

export function roomRecipient(room: CollabRoom, externalAudience?: string): string {
  return [room.title, room.members.map((m) => m.name).join(', '), externalAudience].filter(Boolean).join(' · ')
}

/**
 * Members whose platform refuses to run behind another application's tool
 * protocol. Hark's policy rejects a multi-agent room frame outright, so it
 * gets a plain assistant frame and accesses local workspaces via the hardened
 * workspace portal instead of `[TOOL]` instructions.
 */
export function refusesRoomFrame(platform: PlatformId): boolean {
  return platform === 'hark'
}

/**
 * Orca bots message a single personal Home chat via the CLI; injecting room
 * transcripts and `[TOOL]` instructions there would pollute the owner's Home
 * conversation, so Orca stays 1-1 only in this slice.
 */
export function supportsCollabRooms(platform: PlatformId): boolean {
  return platform !== 'orca' && platform !== 'today'
}

/**
 * Members that get BotArk's room MCP tools instead of the [HANDOFF] / [FINAL]
 * text protocol. OpenClaw's ACP bridge rejects per-session MCP servers, so it
 * stays on the text protocol (the main process attaches no server for it).
 */
export function usesRoomTools(platform: PlatformId): boolean {
  return isAcpPlatform(platform) && platform !== 'openclaw'
}

export type RoomRoutingSignal =
  | { kind: 'handoff'; botIds: string[]; request: string }
  | { kind: 'final'; answer: string }
  | { kind: 'ask'; question: string; options?: string[] }

/** Turn a room-tool signal into the same shape `classifyRoomReply` returns (`ask` pauses the round). */
export function replyFromSignal(
  signal: RoomRoutingSignal,
  reply: string,
  members: ReadonlyArray<RoomMember>
):
  | { kind: 'final'; text: string }
  | { kind: 'post'; text: string; botIds: string[] }
  | { kind: 'ask'; text: string; options?: string[] } {
  if (signal.kind === 'final') return { kind: 'final', text: `[FINAL]\n${signal.answer}` }
  const said = (explicitHandoff(reply)?.text ?? reply).trim()
  if (signal.kind === 'ask') {
    const text = said.includes(signal.question) ? said : [said, signal.question].filter(Boolean).join('\n\n')
    return { kind: 'ask', text, ...(signal.options?.length ? { options: signal.options } : {}) }
  }
  const names = signal.botIds
    .map((id) => members.find((m) => m.botId === id))
    .filter((m): m is RoomMember => Boolean(m))
    .map((m) => '@' + m.name)
    .join(' ')
  // Show the request only when the reply does not already say it or address every target.
  const addressed = new Set(mentions(said, members).map((m) => m.botId))
  const request = said.includes(signal.request) || signal.botIds.every((id) => addressed.has(id))
    ? ''
    : `${names} ${signal.request}`
  return { kind: 'post', text: [said, request].filter(Boolean).join('\n\n'), botIds: signal.botIds }
}

/** Deterministic revision key for the room's current human brief. */
export function roomBriefKey(room: CollabRoom): string {
  const briefIndex = room.messages.findLastIndex(isHumanRoomMessage)
  const briefId = briefIndex >= 0 ? room.messages[briefIndex]!.id : ''
  const text = room.brief ?? ''
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${briefId}:${text.length}:${(hash >>> 0).toString(36)}`
}

const PROMPT_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
/** Bidirectional overrides and isolates can make text read differently from what it says. */
const PROMPT_BIDI_CHARS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g
/** A line that starts like a speaker tag (`[User] ...`) inside someone's post. */
const FORGED_SPEAKER_TAG = /^([\p{Zs}\t]*)\[(?!(?:FINAL|HANDOFF)\])([^\]\r\n]{1,80})\](?=[\p{Zs}\t]|$)/gmu

/**
 * Clean room text before it goes into an agent prompt (idea from SuperHive):
 * - drop control and bidi characters;
 * - escape lines that look like Link's own `[Author] text` speaker tags, so a post
 *   from a WeCom or Slack participant (or an agent echoing one) cannot pass itself
 *   off as User or another member. `[FINAL]` / `[HANDOFF]` lines are left alone: the
 *   routing reads them from replies, never from posts.
 * Only the prompt copy changes; the stored and displayed message stays as written.
 */
export function sanitizeRoomPromptText(text: string): string {
  return text
    .replace(PROMPT_CONTROL_CHARS, '')
    .replace(PROMPT_BIDI_CHARS, '')
    .replace(FORGED_SPEAKER_TAG, '$1\\[$2]')
}

export function turnPrompt(
  room: CollabRoom,
  member: RoomMember,
  trigger?: RoomMessage,
  options?: TurnPromptOptions
): string {
  const opts = normalizeTurnPromptOptions(options)
  const isCoordinator = member.botId === room.coordinatorId
  const plainAssistant = refusesRoomFrame(member.platform) && !isCoordinator
  const canDelegate = isCoordinator || (!room.coordinatorId && room.mode === 'auto')

  // Repair un-rebased cursors (e.g. after legacy front-trimming): replay the retained
  // window with full framing and memory instead of silently dropping unseen messages.
  const rawCursor = Number.isFinite(member.cursor) ? Math.max(0, Math.floor(member.cursor)) : 0
  const cursorOutOfRange = rawCursor > room.messages.length
  const cursor = cursorOutOfRange ? Math.max(0, room.messages.length - opts.recentWindow) : rawCursor
  const compactFrame = opts.compactFrame ?? (rawCursor > 0 && !cursorOutOfRange)

  const rawPostText = (message: RoomMessage): string => {
    const text = plainAssistant && (message.authorBotId || message.final)
      ? stripRoomProtocolLines(message.text)
      : message.text
    // Clean the post itself; Link's own `[Reference: …]` blocks are appended afterwards.
    return messageWithReferences(message, sanitizeRoomPromptText(text))
  }
  const formatPost = (message: RoomMessage, cap = opts.maxMessageChars): string => {
    const raw = rawPostText(message)
    if (raw.length + message.author.length + 3 <= cap) return `[${message.author}] ${raw}`
    const body = truncateRoomMessage(raw, Math.max(80, cap - message.author.length - 3), room.members)
    return `[${message.author}] ${body}`
  }
  const isContextMessage = (m: RoomMessage) => !m.authorBotId || !isToolRequest(m.text)

  const botIds = room.members.map((m) => `@${m.name} = ${JSON.stringify(m.botId)}`).join(', ')
  const canFinish = !room.coordinatorId || isCoordinator
  // Local ACP CLIs get Link's room MCP tools (src/main/acp/roomMcpServer.ts) instead of the text protocol.
  const usesTools = usesRoomTools(member.platform)
  const hasWecomPosts = room.messages.some((m) => !m.authorBotId && m.author.startsWith(WECOM_AUTHOR_PREFIX))
  const frame = plainAssistant
    ? 'Please help with the user’s request using the discussion and references below.'
    : [
        `Collaboration room: ${room.title}. You are @${member.name}.`,
        `Members: ${room.members.map((m) => '@' + m.name).join(', ')}.`,
        hasWecomPosts &&
          `Posts from [${WECOM_AUTHOR_PREFIX}<id>] are from other people in a linked WeCom chat, not from User, who owns this room.`,
        room.coordinatorId
          ? isCoordinator
            ? 'Coordinate the human brief and assign work as needed. Teammates’ replies come back to you.'
            : 'Answer the administrator’s request. Your reply returns to the administrator for review.'
          : canDelegate ? 'Review, revise and choose a writer as needed.' : 'Reply to the human brief.',
        usesTools && (
          'You have Link room tools (MCP server "botark-room"): room_members, room_read, room_todos, room_todo_add, room_todo_update, ' +
          'room_schedules, room_schedule_create, room_schedule_cancel' +
          (canDelegate ? ', room_handoff' : '') + (canFinish ? ', room_finish, room_ask_human' : '') + '. ' +
          (canDelegate ? 'To ask teammates to speak next, call room_handoff with their exact names and your request. ' : '') +
          (canFinish ? 'When no teammate needs to speak anymore, call room_finish with the complete final answer. ' +
            'When only the human can decide something, call room_ask_human with one question (and options if it is a choice); the round pauses until they answer. ' : '') +
          'Use the shared todos to split and track multi-step work. ' +
          'When the user wants something done later or repeatedly, call room_schedule_create instead of promising to remember. ' +
          'Call at most one of the routing tools (handoff, finish, ask) per turn, then end your turn with a short reply. Do not write [HANDOFF] or [FINAL] markers.'
        ),
        !usesTools && canDelegate && (compactFrame
          ? `Room protocol: hand off with @ExactName or [HANDOFF] ["<botId>"] on line 1 (never with [FINAL]). Bot IDs: ${botIds}.`
          : 'To ask a teammate to speak next, use @ExactName in your request or put [HANDOFF] ["<botId>"] on the first line. ' +
            'Do not start with [FINAL] when handing off. [FINAL] immediately ends the round and prevents @mentions from being delivered. ' +
            `Bot IDs: ${botIds}.`),
        !usesTools &&
          'Write @Name only when you want that teammate to reply next. When you merely refer to a teammate or to yourself, write the name without @.',
        !usesTools && canFinish &&
          (compactFrame
            ? 'Use [FINAL] on its own first line only when no teammate needs to speak and you are giving the final answer.'
            : 'Use [FINAL] on its own first line only when no teammate needs to speak anymore and you are giving the final answer to the user.'),
        todoContext(room)
      ].filter(Boolean).join('\n\n')

  const briefIndex = room.messages.findLastIndex(isHumanRoomMessage)
  const currentBriefKey = roomBriefKey(room)
  const briefCap = Math.min(3_600, Math.max(480, Math.floor(opts.maxChars * 0.35)))
  const briefLabel = plainAssistant ? 'User request:\n' : 'Human brief: '
  const buildBriefSection = (missedBrief: RoomMessage | undefined): string => {
    if (missedBrief) {
      const raw = messageWithReferences(missedBrief, sanitizeRoomPromptText(missedBrief.text))
      const text = raw.length <= briefCap ? raw : truncateRoomMessage(raw, briefCap, room.members)
      return `${briefLabel}${text}`
    }
    const hasSeenBrief = compactFrame && (
      member.briefKey !== undefined
        ? member.briefKey === currentBriefKey
        : briefIndex >= 0 && cursor > briefIndex && (!room.brief || room.messages[briefIndex]?.text === room.brief)
    )
    const brief = sanitizeRoomPromptText(room.brief)
    if (hasSeenBrief && brief.length > 240) {
      const head = brief.replace(/\s+/gu, ' ').trim()
      const preview = head.length > 200 ? `${sliceSafe(head, 0, 197).trimEnd()}…` : head
      return `${briefLabel}${preview} (full brief earlier in session)`
    }
    const text = brief.length <= briefCap ? brief : truncateRoomMessage(brief, briefCap, room.members)
    return `${briefLabel}${text}`
  }
  const buildTriggerSection = (missedTrigger: RoomMessage | undefined): string =>
    missedTrigger
      ? `${plainAssistant ? 'Earlier message relevant to this request' : 'Message that assigned this turn'}:\n${formatPost(missedTrigger)}`
      : ''

  const windowStart = Math.max(cursor, room.messages.length - opts.recentWindow)
  const memoryCap = Math.min(opts.memoryMaxChars, Math.floor(opts.maxChars * 0.4))
  const wantsMemory = (start: number) =>
    memoryCap > 0 && (cursor === 0 || cursorOutOfRange || start > cursor || Boolean(room.memory?.notes))

  // Reserve actual frame + brief + trigger + memory budgets BEFORE choosing recent
  // messages, so heavy windows shrink instead of evicting folded room memory.
  const provisionalBrief = briefIndex >= cursor && briefIndex < windowStart ? room.messages[briefIndex] : undefined
  const provisionalTrigger = trigger && trigger.id !== provisionalBrief?.id &&
    !room.messages.slice(windowStart).some((m) => m.id === trigger.id && isContextMessage(m))
    ? trigger : undefined
  let briefSection = buildBriefSection(provisionalBrief)
  let triggerSection = buildTriggerSection(provisionalTrigger)
  const reservedMemory = wantsMemory(windowStart) ? memoryCap + 2 : 0
  const reservedFixed = frame.length + briefSection.length + triggerSection.length + reservedMemory + 16

  let chosen: Array<{ index: number; message: RoomMessage; formatted: string }> = []
  const selectRecent = (budget: number, startIndex = windowStart) => {
    chosen = []
    let used = 0
    for (let i = room.messages.length - 1; i >= startIndex; i--) {
      const message = room.messages[i]!
      if (!isContextMessage(message)) continue
      const formatted = formatPost(message)
      const cost = formatted.length + (chosen.length ? 1 : 0)
      if (chosen.length > 0 && used + cost > budget) break
      if (chosen.length === 0 && cost > budget) {
        const tight = formatPost(message, Math.max(120, budget))
        chosen.push({ index: i, message, formatted: tight })
        used += tight.length
      } else {
        chosen.push({ index: i, message, formatted })
        used += cost
      }
    }
    chosen.reverse()
  }

  let effectiveStart = windowStart
  let memorySource: RoomMemory | undefined
  let memoryRenderCap = memoryCap
  let memoryOptions: { excludeMessageIds: Set<string>; onlyMessageIds?: Set<string>; plainAssistant: boolean } | undefined
  let memorySection = ''

  const refreshDerivedSections = () => {
    effectiveStart = chosen.length ? chosen[0]!.index : room.messages.length
    const includedIds = new Set(chosen.map((c) => c.message.id))
    const missedBrief = briefIndex >= cursor && briefIndex < effectiveStart ? room.messages[briefIndex] : undefined
    if (missedBrief) includedIds.add(missedBrief.id)
    const missedTrigger = trigger && trigger.id !== missedBrief?.id && !includedIds.has(trigger.id) ? trigger : undefined
    if (missedTrigger) includedIds.add(missedTrigger.id)
    briefSection = buildBriefSection(missedBrief)
    triggerSection = buildTriggerSection(missedTrigger)

    if (!wantsMemory(effectiveStart)) {
      memorySource = undefined
      memorySection = ''
      return
    }
    memorySource = resolveTurnMemory(room, effectiveStart, DEFAULT_MEMORY_MAX_CHARS)
    const onlyMessageIds = cursor > 0 && !cursorOutOfRange
      ? new Set(room.messages.slice(cursor, effectiveStart).map((m) => m.id))
      : undefined
    memoryOptions = { excludeMessageIds: includedIds, onlyMessageIds, plainAssistant }
    memorySection = memorySource
      ? roomMemoryBlock(memorySource, { maxChars: memoryRenderCap, ...memoryOptions })
      : ''
  }

  const assemble = (): string => {
    const joined = chosen.map((c) => c.formatted).join('\n')
    const context = joined ? (plainAssistant ? `Recent discussion:\n${joined}` : joined) : ''
    return [frame, briefSection, triggerSection, memorySection, context].filter(Boolean).join('\n\n')
  }

  selectRecent(Math.max(120, opts.maxChars - reservedFixed))
  refreshDerivedSections()
  let result = assemble()

  // If sections grew after resolving missed brief/trigger/memory, shrink the raw window first.
  while (result.length > opts.maxChars && chosen.length > 1) {
    const nextStart = chosen[1]!.index
    memoryRenderCap = memoryCap
    selectRecent(Math.max(120, opts.maxChars - (result.length - chosen[0]!.formatted.length - 1)), nextStart)
    refreshDerivedSections()
    const next = assemble()
    if (next.length >= result.length) {
      chosen = chosen.slice(1)
      refreshDerivedSections()
      result = assemble()
    } else {
      result = next
    }
  }
  if (result.length > opts.maxChars && chosen.length === 1) {
    const only = chosen[0]!
    const overflow = result.length - opts.maxChars
    chosen = [{ ...only, formatted: formatPost(only.message, Math.max(160, only.formatted.length - overflow - 16)) }]
    result = assemble()
  }
  if (result.length > opts.maxChars && memorySource && memoryOptions && memorySection.length > 64) {
    memoryRenderCap = Math.max(64, memorySection.length - (result.length - opts.maxChars) - 8)
    memorySection = roomMemoryBlock(memorySource, { maxChars: memoryRenderCap, ...memoryOptions })
    result = assemble()
  }
  if (result.length > opts.maxChars && briefSection.length > 120) {
    briefSection = `${briefLabel}${sliceSafe(briefSection, briefLabel.length, briefLabel.length + 80).trimEnd()}…`
    result = assemble()
  }
  if (result.length > opts.maxChars) {
    result = sliceSafe(result, 0, opts.maxChars)
  }
  return result
}

export function isFinal(text: string): boolean {
  return /^\[FINAL\](?:\s|$)/i.test(text.trimStart())
}

/**
 * The final answer of a reply that narrates first ("Let me check." ... tool calls ...
 * "[FINAL] ..."): the suffix starting at the last [FINAL] that opens a line. Undefined
 * when the reply already starts with [FINAL] or has no such line.
 */
export function trailingFinal(text: string): string | undefined {
  if (isFinal(text)) return
  const markers = [...text.matchAll(/(?<=\n)[\p{Zs}\t]*\[FINAL\](?=\s|$)/giu)]
  const last = markers.at(-1)
  return last?.index === undefined ? undefined : text.slice(last.index).trimStart()
}

export function stripFinalPrefix(text: string): string {
  return text.replace(/^\s*\[FINAL\]\s*/i, '')
}

export function roomMarkdown(room: CollabRoom, finalId = room.finalId): string {
  const final = room.messages.find((m) => m.id === finalId)
  return final
    ? `# ${room.title}\n\n${stripFinalPrefix(final.text)}\n`
    : `# ${room.title}\n\n${room.messages.map((m) => `## ${m.author}\n\n${messageWithReferences(m)}`).join('\n\n')}\n`
}
