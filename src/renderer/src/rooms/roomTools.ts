/**
 * Room MCP tools (see src/main/acp/roomMcpServer.ts): what an ACP member's
 * call does to the room. Calls arrive from main as `roomTool` events; the
 * result goes back over the ACP rpc.
 *
 * Routing tools (`room_handoff` / `room_finish` / `room_ask_human`) do not
 * change the room directly: they leave a signal that the room loop reads when
 * the member's turn ends, in place of guessing from the reply text. Todo tools
 * return a `patch` that the caller applies to the room right away.
 */
import { createId } from '@shared/id'
import type { AcpMainEvent, AcpRoomToolName } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import {
  normalizeMentionName,
  ROOM_TODO_LIMIT,
  type CollabRoom,
  type RoomMember,
  type RoomRoutingSignal,
  type RoomTodo,
  type RoomTodoStatus
} from './model'
import { createSchedule, liveSchedules, parseScheduleTime, SCHEDULE_ROOM_LIMIT, type RoomSchedule } from './schedules'

export type RoomTurnSignal = RoomRoutingSignal

const signals = new Map<string, RoomTurnSignal>()
const signalKey = (roomId: string, botId: string) => JSON.stringify([roomId, botId])

/** Drop a stale signal before a member's turn starts. */
export function clearTurnSignal(roomId: string, botId: string): void {
  signals.delete(signalKey(roomId, botId))
}

export function hasTurnSignal(roomId: string, botId: string): boolean {
  return signals.has(signalKey(roomId, botId))
}

/** The signal the member left during its turn, if any (consumed). */
export function takeTurnSignal(roomId: string, botId: string): RoomTurnSignal | undefined {
  const key = signalKey(roomId, botId)
  const signal = signals.get(key)
  signals.delete(key)
  return signal
}

export interface RoomToolContext {
  room: CollabRoom | undefined
  /** Name of the member whose turn is running in this room, if any. */
  speaker: string | undefined
  /** Author of the latest human post ("User" = the owner; WeCom / Slack people otherwise). */
  lastHumanAuthor?: string
  /** Clock for tests. */
  now?: number
}

export type ToolOutcome =
  | { ok: true; result: unknown; patch?: (room: CollabRoom) => CollabRoom }
  | { ok: false; error: string }

const TODO_STATUSES: readonly RoomTodoStatus[] = ['open', 'doing', 'done']
const MAX_TODO_TEXT = 300
const MAX_QUESTION = 2000
const MAX_OPTIONS = 6

function todoView(todo: RoomTodo) {
  return { id: todo.id, text: todo.text, status: todo.status, ...(todo.owner ? { owner: todo.owner } : {}), by: todo.by }
}

/** Resolve an optional owner name; empty string clears it. */
function ownerOf(raw: unknown, members: readonly RoomMember[]): { ok: true; owner: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, owner: undefined }
  const { found, unknown } = resolveMembers([raw], members)
  if (unknown.length || !found[0]) return { ok: false, error: `Unknown member: ${unknown[0] ?? String(raw)}. Use room_members for the exact names.` }
  return { ok: true, owner: found[0].name }
}

const MAX_READ = 50
const MAX_TEXT = 4000

function canDelegate(room: CollabRoom, botId: string): boolean {
  return botId === room.coordinatorId || (!room.coordinatorId && room.mode === 'auto')
}

function canFinish(room: CollabRoom, botId: string): boolean {
  return !room.coordinatorId || botId === room.coordinatorId
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** Resolve the names an agent passed (with or without "@") to members; unknown names are reported. */
export function resolveMembers(names: unknown, members: readonly RoomMember[]): { found: RoomMember[]; unknown: string[] } {
  const list = Array.isArray(names) ? names : typeof names === 'string' ? [names] : []
  const byName = new Map(members.map((m) => [normalizeMentionName(m.name), m]))
  const found: RoomMember[] = []
  const unknown: string[] = []
  for (const raw of list.slice(0, 10)) {
    if (typeof raw !== 'string') continue
    const name = raw.trim().replace(/^[@＠]/u, '')
    const member = byName.get(normalizeMentionName(name)) ?? members.find((m) => m.botId === name)
    if (!member) unknown.push(name)
    else if (!found.includes(member)) found.push(member)
  }
  return { found, unknown }
}

/** Run one tool call against the room. Pure apart from the turn-signal map. */
export function runRoomTool(
  ctx: RoomToolContext,
  botId: string,
  tool: AcpRoomToolName,
  args: Record<string, unknown>
): ToolOutcome {
  const { room } = ctx
  if (!room) return { ok: false, error: 'This collaboration room no longer exists.' }
  const me = room.members.find((m) => m.botId === botId)
  if (!me) return { ok: false, error: 'You are no longer a member of this room.' }

  switch (tool) {
    case 'room_members':
      return {
        ok: true,
        result: {
          room: room.title,
          mode: room.mode,
          you: me.name,
          can_handoff: canDelegate(room, botId),
          can_finish: canFinish(room, botId),
          members: room.members.map((m) => ({
            name: m.name,
            platform: m.platform,
            ...(m.botId === botId ? { you: true } : {}),
            ...(m.botId === room.coordinatorId ? { coordinator: true } : {})
          }))
        }
      }
    case 'room_read': {
      const limit = Math.min(MAX_READ, Math.max(1, Math.floor(Number(args['limit']) || 20)))
      const visible = room.messages.filter((m) => !m.localOnly)
      return {
        ok: true,
        result: {
          messages: visible.slice(-limit).map((m) => ({
            author: m.author,
            text: m.text.slice(0, MAX_TEXT),
            ...(m.final ? { final: true } : {}),
            ...(m.notice ? { notice: true } : {})
          }))
        }
      }
    }
    case 'room_handoff': {
      if (ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can hand off.' }
      if (!canDelegate(room, botId)) {
        return { ok: false, error: 'Handoff is not available here: the room is in manual mode or has an administrator.' }
      }
      const request = text(args['request'], 2000)
      if (!request) return { ok: false, error: '`request` is required.' }
      const { found, unknown } = resolveMembers(args['to'], room.members)
      const targets = found.filter((m) => m.botId !== botId)
      if (unknown.length) {
        return { ok: false, error: `Unknown member(s): ${unknown.join(', ')}. Use room_members for the exact names.` }
      }
      if (!targets.length) return { ok: false, error: 'Name at least one teammate other than yourself.' }
      signals.set(signalKey(room.id, botId), { kind: 'handoff', botIds: targets.map((m) => m.botId), request })
      return {
        ok: true,
        result: {
          will_speak_next: targets.map((m) => m.name),
          note: 'Recorded. End your turn now with a short reply; your teammates get it with your request.'
        }
      }
    }
    case 'room_finish': {
      if (ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can finish the round.' }
      if (!canFinish(room, botId)) return { ok: false, error: 'Only the room administrator can finish the round.' }
      const answer = text(args['answer'], 20_000)
      if (!answer) return { ok: false, error: '`answer` is required.' }
      signals.set(signalKey(room.id, botId), { kind: 'final', answer })
      return { ok: true, result: { note: 'Recorded as the final answer. End your turn now.' } }
    }
    case 'room_ask_human': {
      if (ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can ask the human.' }
      // In an administered room, members report to the administrator, who talks to the human.
      if (!canFinish(room, botId)) return { ok: false, error: 'Ask the room administrator instead; only it asks the human here.' }
      const question = text(args['question'], MAX_QUESTION)
      if (!question) return { ok: false, error: '`question` is required.' }
      const options = Array.isArray(args['options'])
        ? [...new Set(args['options'].map((o) => text(o, 120)).filter(Boolean))].slice(0, MAX_OPTIONS)
        : []
      signals.set(signalKey(room.id, botId), { kind: 'ask', question, ...(options.length ? { options } : {}) })
      return {
        ok: true,
        result: { note: 'The question will be shown to the human and the round pauses. End your turn now; their answer comes back to you.' }
      }
    }
    case 'room_todos': {
      const todos = room.todos ?? []
      const includeDone = args['include_done'] === true
      return {
        ok: true,
        result: { todos: todos.filter((t) => includeDone || t.status !== 'done').map(todoView), total: todos.length }
      }
    }
    case 'room_todo_add': {
      if (ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can change the todos.' }
      const items = Array.isArray(args['items']) ? args['items'] : [{ text: args['text'], owner: args['owner'] }]
      const existing = room.todos ?? []
      if (existing.length + items.length > ROOM_TODO_LIMIT) {
        return { ok: false, error: `The room keeps at most ${ROOM_TODO_LIMIT} todos; update or finish some first.` }
      }
      const added: RoomTodo[] = []
      for (const item of items.slice(0, 20)) {
        const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        const body = text(entry['text'], MAX_TODO_TEXT)
        if (!body) return { ok: false, error: 'Every todo needs `text`.' }
        const owner = ownerOf(entry['owner'], room.members)
        if (!owner.ok) return owner
        added.push({ id: createId('todo'), text: body, status: 'open', ...(owner.owner ? { owner: owner.owner } : {}), by: me.name, updatedAt: Date.now() })
      }
      if (!added.length) return { ok: false, error: 'Nothing to add.' }
      return {
        ok: true,
        result: { added: added.map(todoView) },
        patch: (r) => ({ ...r, todos: [...(r.todos ?? []), ...added] })
      }
    }
    case 'room_todo_update': {
      if (ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can change the todos.' }
      const id = text(args['id'], 80)
      const todo = (room.todos ?? []).find((t) => t.id === id)
      if (!todo) return { ok: false, error: `No todo with id ${id || '(empty)'}. Use room_todos for the ids.` }
      const next: RoomTodo = { ...todo, updatedAt: Date.now() }
      if (args['status'] !== undefined) {
        if (!TODO_STATUSES.includes(args['status'] as RoomTodoStatus)) return { ok: false, error: '`status` must be open, doing or done.' }
        next.status = args['status'] as RoomTodoStatus
      }
      if (args['text'] !== undefined) {
        const body = text(args['text'], MAX_TODO_TEXT)
        if (!body) return { ok: false, error: '`text` cannot be empty.' }
        next.text = body
      }
      if (args['owner'] !== undefined) {
        const owner = ownerOf(args['owner'], room.members)
        if (!owner.ok) return owner
        if (owner.owner) next.owner = owner.owner
        else delete next.owner
      }
      return {
        ok: true,
        result: { updated: todoView(next) },
        patch: (r) => ({ ...r, todos: (r.todos ?? []).map((t) => (t.id === id ? next : t)) })
      }
    }
    case 'room_schedules':
    case 'room_schedule_create':
    case 'room_schedule_cancel': {
      const mutating = tool !== 'room_schedules'
      if (mutating && ctx.speaker !== me.name) return { ok: false, error: 'Only the member whose turn is running can change schedules.' }
      // Someone in a linked WeCom / Slack chat must not be able to set up recurring agent work.
      if (tool === 'room_schedule_create' && ctx.lastHumanAuthor && ctx.lastHumanAuthor !== 'User') {
        return { ok: false, error: 'Only the room owner can ask for scheduled tasks; this request came from someone else.' }
      }
      const outcome = scheduleTool({ schedules: room.schedules, members: room.members, me, now: ctx.now ?? Date.now(), allowOtherMember: true }, tool, args)
      if (!outcome.ok) return outcome
      const apply = outcome.apply
      return { ok: true, result: outcome.result, ...(apply ? { patch: (r: CollabRoom) => ({ ...r, schedules: apply(r.schedules) }) } : {}) }
    }
    default:
      return { ok: false, error: `Unknown tool: ${String(tool)}` }
  }
}

export type ScheduleToolName = 'room_schedules' | 'room_schedule_create' | 'room_schedule_cancel'

export interface ScheduleToolScope {
  schedules: readonly RoomSchedule[] | undefined
  members: readonly RoomMember[]
  /** The member calling the tool; woken by default. */
  me: RoomMember
  now: number
  /** Rooms may wake another member; a 1-on-1 chat has only the one bot. */
  allowOtherMember: boolean
  /** Where the user manages them, for the agent's reply. */
  place?: string
}

export type ScheduleToolOutcome =
  | { ok: true; result: unknown; apply?: (list: RoomSchedule[] | undefined) => RoomSchedule[] }
  | { ok: false; error: string }

/**
 * The three schedule tools, shared by rooms and 1-on-1 chats. `apply` is the change to
 * make to the CURRENT list (not a snapshot), so a concurrent edit is not overwritten.
 */
export function scheduleTool(scope: ScheduleToolScope, tool: ScheduleToolName, args: Record<string, unknown>): ScheduleToolOutcome {
  const { members, me, now } = scope
  if (tool === 'room_schedules') {
    const all = scope.schedules ?? []
    const list = args['include_finished'] === true ? all : liveSchedules(all)
    return { ok: true, result: { schedules: list.map((s) => scheduleView(s, members)), now: new Date(now).toString() } }
  }
  if (tool === 'room_schedule_cancel') {
    const id = text(args['id'], 80)
    const schedule = (scope.schedules ?? []).find((s) => s.id === id)
    if (!schedule) return { ok: false, error: `No schedule with id ${id || '(empty)'}. Use room_schedules for the ids.` }
    if (schedule.status !== 'active') return { ok: false, error: `That schedule is already ${schedule.status}.` }
    return {
      ok: true,
      result: { cancelled: id },
      apply: (list) => (list ?? []).map((s) => (s.id === id && s.status === 'active' ? { ...s, status: 'cancelled' as const, paused: false } : s))
    }
  }
  if (liveSchedules(scope.schedules).length >= SCHEDULE_ROOM_LIMIT) {
    return { ok: false, error: `At most ${SCHEDULE_ROOM_LIMIT} active schedules here; cancel some first.` }
  }
  let member: RoomMember = me
  if (args['member'] !== undefined && args['member'] !== '') {
    const { found, unknown } = resolveMembers([args['member']], members)
    if (unknown.length || !found[0]) return { ok: false, error: `Unknown member: ${unknown[0] ?? String(args['member'])}. Use room_members for the exact names.` }
    if (!scope.allowOtherMember && found[0].botId !== me.botId) return { ok: false, error: 'In a 1-on-1 chat a schedule can only wake you.' }
    member = found[0]
  }
  const hasAt = args['at'] !== undefined && args['at'] !== ''
  const hasIn = args['in_minutes'] !== undefined && args['in_minutes'] !== ''
  if (hasAt && hasIn) return { ok: false, error: 'Give either `at` or `in_minutes`, not both.' }
  let at: number | undefined
  if (hasAt) {
    at = parseScheduleTime(args['at'])
    if (at === undefined) return { ok: false, error: '`at` is not a time I can read. Use "YYYY-MM-DD HH:mm" local time or ISO 8601.' }
  } else if (hasIn) {
    const minutes = Number(args['in_minutes'])
    if (!Number.isFinite(minutes) || minutes < 0) return { ok: false, error: '`in_minutes` must be a positive number.' }
    at = now + Math.round(minutes * 60_000)
  }
  let endAt: number | undefined
  if (args['until'] !== undefined && args['until'] !== '') {
    endAt = parseScheduleTime(args['until'])
    if (endAt === undefined) return { ok: false, error: '`until` is not a time I can read.' }
  }
  const created = createSchedule(createId('sched'), {
    prompt: args['prompt'],
    memberBotId: member.botId,
    by: me.name,
    ...(at !== undefined ? { at } : {}),
    everyMin: args['every_minutes'],
    ...(endAt !== undefined ? { endAt } : {}),
    maxRuns: args['max_runs']
  }, now)
  if (!created.ok) return created
  const schedule = created.value
  return {
    ok: true,
    result: {
      scheduled: scheduleView(schedule, members),
      note: `Saved. The user sees it in ${scope.place ?? 'the room panel'} and can pause or cancel it.`
    },
    apply: (list) => [...(list ?? []), schedule]
  }
}

function scheduleView(s: RoomSchedule, members: readonly RoomMember[]) {
  return {
    id: s.id,
    prompt: s.prompt,
    wakes: members.find((m) => m.botId === s.memberBotId)?.name ?? s.memberBotId,
    by: s.by,
    status: s.paused ? 'paused' : s.status,
    next_run: s.status === 'active' ? new Date(s.at).toString() : undefined,
    ...(s.kind === 'every' ? { every_minutes: s.everyMin, runs: s.runs, max_runs: s.maxRuns } : {}),
    ...(s.endAt ? { until: new Date(s.endAt).toString() } : {}),
    ...(s.lastResult ? { last_result: s.lastResult } : {})
  }
}

/** Answers a 1-on-1 chat's tool call (registered by store/chatSchedules.ts). */
type ChatToolHandler = (botId: string, tool: AcpRoomToolName, args: Record<string, unknown>) => ToolOutcome
let chatToolHandler: ChatToolHandler | undefined

export function registerChatToolHandler(handler: ChatToolHandler | undefined): void {
  chatToolHandler = handler
}

/**
 * Answer room-tool calls from main. `context` reads the current room state
 * (kept as a callback so this module does not import the store).
 */
export function bindRoomTools(
  context: (roomId: string) => RoomToolContext,
  apply: (roomId: string, patch: (room: CollabRoom) => CollabRoom) => void
): () => void {
  const acp = getBridge()?.acp
  if (!acp) return () => undefined
  return acp.onEvent((event: AcpMainEvent) => {
    if (event.type !== 'roomTool') return
    let outcome: ToolOutcome
    try {
      if (event.scope === 'chat') {
        // 1-on-1 chat: only the schedule tools reach here (main lists nothing else).
        outcome = chatToolHandler
          ? chatToolHandler(event.botId, event.tool, event.args ?? {})
          : { ok: false, error: 'Scheduled tasks are not available right now.' }
      } else {
        outcome = runRoomTool(context(event.roomId), event.botId, event.tool, event.args ?? {})
        if (outcome.ok && outcome.patch) apply(event.roomId, outcome.patch)
      }
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    void acp
      .rpc({
        accountId: event.accountId,
        op: 'roomToolResult',
        callId: event.callId,
        ok: outcome.ok,
        ...(outcome.ok ? { result: outcome.result } : { error: outcome.error })
      })
      .catch(() => undefined)
  })
}
