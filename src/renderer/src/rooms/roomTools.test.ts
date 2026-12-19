import { afterEach, describe, expect, it } from 'vitest'
import { replyFromSignal, turnPrompt, type CollabRoom, type RoomMember } from './model'
import { clearTurnSignal, hasTurnSignal, resolveMembers, runRoomTool, takeTurnSignal } from './roomTools'

const members: RoomMember[] = [
  { botId: 'bot_kiro', accountId: 'acc_kiro', platform: 'kiro', name: 'Kiro CLI', cursor: 0 },
  { botId: 'bot_claude', accountId: 'acc_claude', platform: 'claude-code', name: 'Claude Code', cursor: 0 },
  { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

function room(over: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room_1',
    title: 'Naming',
    brief: 'Name the book club',
    members,
    mode: 'auto',
    limit: 4,
    messages: [
      { id: 'm1', author: 'User', text: 'Name the book club' },
      { id: 'm2', author: 'Kiro CLI', authorBotId: 'bot_kiro', text: 'How about 周末书邻?' },
      { id: 'm3', author: 'BotArk', text: 'local only', localOnly: true }
    ],
    ...over
  }
}

afterEach(() => {
  for (const m of members) clearTurnSignal('room_1', m.botId)
})

describe('room tools', () => {
  it('lists members with the caller marked', () => {
    const out = runRoomTool({ room: room(), speaker: undefined }, 'bot_kiro', 'room_members', {})
    expect(out.ok).toBe(true)
    expect(out.ok && out.result).toMatchObject({
      you: 'Kiro CLI',
      can_handoff: true,
      can_finish: true,
      members: [{ name: 'Kiro CLI', you: true }, { name: 'Claude Code' }, { name: 'Dot' }]
    })
  })

  it('reads recent messages without local-only notices', () => {
    const out = runRoomTool({ room: room(), speaker: undefined }, 'bot_kiro', 'room_read', { limit: 5 })
    expect(out.ok && (out.result as { messages: Array<{ author: string }> }).messages.map((m) => m.author)).toEqual(['User', 'Kiro CLI'])
  })

  it('records a handoff only for the member whose turn is running', () => {
    const args = { to: ['@Claude Code'], request: '请点评并定稿' }
    expect(runRoomTool({ room: room(), speaker: 'Claude Code' }, 'bot_kiro', 'room_handoff', args).ok).toBe(false)
    const out = runRoomTool({ room: room(), speaker: 'Kiro CLI' }, 'bot_kiro', 'room_handoff', args)
    expect(out.ok && out.result).toMatchObject({ will_speak_next: ['Claude Code'] })
    expect(hasTurnSignal('room_1', 'bot_kiro')).toBe(true)
    expect(takeTurnSignal('room_1', 'bot_kiro')).toEqual({ kind: 'handoff', botIds: ['bot_claude'], request: '请点评并定稿' })
    expect(hasTurnSignal('room_1', 'bot_kiro')).toBe(false)
  })

  it('rejects unknown names, self-handoff, and handoff in manual rooms', () => {
    const ctx = { room: room(), speaker: 'Kiro CLI' }
    const unknown = runRoomTool(ctx, 'bot_kiro', 'room_handoff', { to: ['Nobody'], request: 'x' })
    expect(unknown.ok === false && unknown.error).toMatch(/Unknown member/)
    expect(runRoomTool(ctx, 'bot_kiro', 'room_handoff', { to: ['Kiro CLI'], request: 'x' }).ok).toBe(false)
    expect(runRoomTool({ room: room({ mode: 'manual' }), speaker: 'Kiro CLI' }, 'bot_kiro', 'room_handoff', { to: ['Dot'], request: 'x' }).ok).toBe(false)
    expect(hasTurnSignal('room_1', 'bot_kiro')).toBe(false)
  })

  it('lets only the administrator finish an administered room', () => {
    const administered = room({ coordinatorId: 'bot_claude' })
    expect(runRoomTool({ room: administered, speaker: 'Kiro CLI' }, 'bot_kiro', 'room_finish', { answer: 'done' }).ok).toBe(false)
    expect(runRoomTool({ room: administered, speaker: 'Claude Code' }, 'bot_claude', 'room_finish', { answer: 'done' }).ok).toBe(true)
    expect(takeTurnSignal('room_1', 'bot_claude')).toEqual({ kind: 'final', answer: 'done' })
  })

  it('refuses callers that are not members or rooms that are gone', () => {
    expect(runRoomTool({ room: undefined, speaker: undefined }, 'bot_kiro', 'room_members', {}).ok).toBe(false)
    expect(runRoomTool({ room: room(), speaker: undefined }, 'bot_other', 'room_members', {}).ok).toBe(false)
  })

  it('asks the human only during its turn, and not from a member of an administered room', () => {
    expect(runRoomTool({ room: room(), speaker: 'Claude Code' }, 'bot_kiro', 'room_ask_human', { question: 'q' }).ok).toBe(false)
    expect(runRoomTool({ room: room({ coordinatorId: 'bot_claude' }), speaker: 'Kiro CLI' }, 'bot_kiro', 'room_ask_human', { question: 'q' }).ok).toBe(false)
    expect(runRoomTool({ room: room(), speaker: 'Kiro CLI' }, 'bot_kiro', 'room_ask_human', { question: ' ' }).ok).toBe(false)
    const out = runRoomTool({ room: room(), speaker: 'Kiro CLI' }, 'bot_kiro', 'room_ask_human', {
      question: '中文还是英文？', options: ['中文', '中文', '英文', 42]
    })
    expect(out.ok).toBe(true)
    expect(takeTurnSignal('room_1', 'bot_kiro')).toEqual({ kind: 'ask', question: '中文还是英文？', options: ['中文', '英文'] })
  })

  it('adds and updates todos through patches, with validation', () => {
    const ctx = { room: room(), speaker: 'Kiro CLI' }
    expect(runRoomTool({ ...ctx, speaker: undefined }, 'bot_kiro', 'room_todo_add', { items: [{ text: 'x' }] }).ok).toBe(false)
    expect(runRoomTool(ctx, 'bot_kiro', 'room_todo_add', { items: [{ text: 'x', owner: 'Nobody' }] }).ok).toBe(false)
    const added = runRoomTool(ctx, 'bot_kiro', 'room_todo_add', { items: [{ text: '查商标', owner: '@dot' }] })
    expect(added.ok).toBe(true)
    if (!added.ok || !added.patch) throw new Error('expected a patch')
    const withTodo = added.patch(room())
    expect(withTodo.todos).toMatchObject([{ text: '查商标', status: 'open', owner: 'Dot', by: 'Kiro CLI' }])
    const id = withTodo.todos![0]!.id
    const ctx2 = { room: withTodo, speaker: 'Kiro CLI' }
    expect(runRoomTool(ctx2, 'bot_kiro', 'room_todo_update', { id, status: 'finished' }).ok).toBe(false)
    expect(runRoomTool(ctx2, 'bot_kiro', 'room_todo_update', { id: 'nope', status: 'done' }).ok).toBe(false)
    const updated = runRoomTool(ctx2, 'bot_kiro', 'room_todo_update', { id, status: 'done', owner: '' })
    if (!updated.ok || !updated.patch) throw new Error('expected a patch')
    expect(updated.patch(withTodo).todos![0]).toMatchObject({ status: 'done' })
    expect(updated.patch(withTodo).todos![0]!.owner).toBeUndefined()
    // Listing hides done items unless asked.
    const done = updated.patch(withTodo)
    const listed = runRoomTool({ room: done, speaker: undefined }, 'bot_dot', 'room_todos', {})
    expect(listed.ok && (listed.result as { todos: unknown[] }).todos).toEqual([])
    const all = runRoomTool({ room: done, speaker: undefined }, 'bot_dot', 'room_todos', { include_done: true })
    expect(all.ok && (all.result as { todos: unknown[] }).todos).toHaveLength(1)
  })

  it('caps the todo list', () => {
    const full = room({ todos: Array.from({ length: 50 }, (_, i) => ({ id: `t${i}`, text: 'x', status: 'open' as const, by: 'User', updatedAt: 0 })) })
    expect(runRoomTool({ room: full, speaker: 'Kiro CLI' }, 'bot_kiro', 'room_todo_add', { items: [{ text: 'one more' }] }).ok).toBe(false)
  })

  it('resolves names case-insensitively and by bot id', () => {
    expect(resolveMembers(['claude code', 'bot_dot', 'x'], members)).toEqual({ found: [members[1], members[2]], unknown: ['x'] })
  })
})

describe('replyFromSignal', () => {
  it('turns a finish into a final post', () => {
    expect(replyFromSignal({ kind: 'final', answer: '周末书友会' }, 'ok', members)).toEqual({ kind: 'final', text: '[FINAL]\n周末书友会' })
  })

  it('routes a handoff and shows the request when the reply does not', () => {
    expect(replyFromSignal({ kind: 'handoff', botIds: ['bot_claude'], request: '请定稿' }, '我提议「周末书邻」。', members)).toEqual({
      kind: 'post',
      text: '我提议「周末书邻」。\n\n@Claude Code 请定稿',
      botIds: ['bot_claude']
    })
    expect(replyFromSignal({ kind: 'handoff', botIds: ['bot_claude'], request: '请定稿' }, '', members).text).toBe('@Claude Code 请定稿')
    // The reply already addresses the teammate: no second copy of the request.
    expect(replyFromSignal({ kind: 'handoff', botIds: ['bot_claude'], request: '请点评' }, '叫「巷口咖啡」。@Claude Code 请定稿。', members).text)
      .toBe('叫「巷口咖啡」。@Claude Code 请定稿。')
  })
})

describe('turnPrompt', () => {
  it('tells ACP members to use the room tools instead of text markers', () => {
    const prompt = turnPrompt(room(), members[0]!)
    expect(prompt).toContain('room_handoff')
    expect(prompt).not.toContain('[HANDOFF] ["')
  })

  it('keeps the text protocol for other platforms', () => {
    const prompt = turnPrompt(room(), members[2]!)
    expect(prompt).toContain('[HANDOFF]')
    expect(prompt).not.toContain('room_handoff')
  })
})
