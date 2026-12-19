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
    default:
      return { ok: false, error: `Unknown tool: ${String(tool)}` }
  }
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
      outcome = runRoomTool(context(event.roomId), event.botId, event.tool, event.args ?? {})
      if (outcome.ok && outcome.patch) apply(event.roomId, outcome.patch)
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
