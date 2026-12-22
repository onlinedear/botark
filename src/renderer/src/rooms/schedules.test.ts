import { afterEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import type { Bot } from '@/types'
import { useBotStore } from '@/store/botStore'
import type { CollabRoom, RoomMember } from './model'
import { runRoomTool } from './roomTools'
import {
  addRoomSchedule,
  cancelRoomSchedule,
  pauseRoomSchedule,
  resumeRoomSchedule,
  runDueRoomSchedules,
  stopRoom,
  useRooms
} from './roomStore'
import {
  createSchedule,
  dueAction,
  parseScheduleTime,
  pauseSchedule,
  resumeSchedule,
  sanitizeSchedules,
  schedulePost,
  SCHEDULE_LATE_LIMIT_MS,
  type RoomSchedule
} from './schedules'

const NOW = Date.UTC(2026, 11, 22, 1, 0)
const MIN = 60_000

const once = (at: number, extra: Partial<RoomSchedule> = {}): RoomSchedule => {
  const r = createSchedule('s1', { prompt: 'check CI', memberBotId: 'kiro', by: 'User', at }, NOW)
  if (!r.ok) throw new Error(r.error)
  return { ...r.value, ...extra }
}
const every = (everyMin: number, extra: Record<string, unknown> = {}): RoomSchedule => {
  const r = createSchedule('s2', { prompt: 'poll', memberBotId: 'kiro', by: 'Kiro', everyMin, ...extra }, NOW)
  if (!r.ok) throw new Error(r.error)
  return r.value
}

describe('schedule rules', () => {
  it('validates input with messages an agent can act on', () => {
    expect(createSchedule('x', { prompt: '', memberBotId: 'k', by: 'U', at: NOW + MIN }, NOW)).toMatchObject({ ok: false })
    expect(createSchedule('x', { prompt: 'a', memberBotId: 'k', by: 'U' }, NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/Give a time/) })
    expect(createSchedule('x', { prompt: 'a', memberBotId: 'k', by: 'U', at: NOW - 5 * MIN }, NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/passed/) })
    expect(createSchedule('x', { prompt: 'a', memberBotId: 'k', by: 'U', everyMin: 4 }, NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/5 to/) })
    expect(createSchedule('x', { prompt: 'a', memberBotId: 'k', by: 'U', everyMin: 10, maxRuns: 289 }, NOW)).toMatchObject({ ok: false })
    expect(createSchedule('x', { prompt: 'a', memberBotId: 'k', by: 'U', everyMin: 10, endAt: NOW + 5 * MIN }, NOW)).toMatchObject({ ok: false })
    const periodic = every(30)
    expect(periodic).toMatchObject({ kind: 'every', at: NOW + 30 * MIN, maxRuns: 288, runs: 0, status: 'active' })
  })

  it('fires a one-off once, waits while the room is busy, and misses it when too late', () => {
    const s = once(NOW + 10 * MIN)
    expect(dueAction(s, NOW, false).kind).toBe('wait')
    expect(dueAction(s, NOW + 11 * MIN, true).kind).toBe('wait')
    const fired = dueAction(s, NOW + 11 * MIN, false)
    expect(fired).toMatchObject({ kind: 'fire', next: { status: 'done', runs: 1, lastResult: 'fired' } })
    expect(dueAction(s, NOW + 10 * MIN + SCHEDULE_LATE_LIMIT_MS + 1, false)).toMatchObject({ kind: 'missed', next: { status: 'missed' } })
  })

  it('advances a periodic schedule, skips busy runs and never makes up missed ones', () => {
    const s = every(30)
    const first = dueAction(s, s.at + MIN, false)
    expect(first).toMatchObject({ kind: 'fire', next: { runs: 1, at: s.at + 30 * MIN } })
    const skipped = dueAction(s, s.at + MIN, true)
    expect(skipped).toMatchObject({ kind: 'skip', next: { runs: 0, at: s.at + 30 * MIN, lastResult: 'skipped' } })
    // Asleep for 5 hours: one "missed" mark, then the next future slot, no backlog.
    const woke = s.at + 5 * 60 * MIN + 7 * MIN
    const missed = dueAction(s, woke, false)
    expect(missed).toMatchObject({ kind: 'missed', next: { runs: 0, at: s.at + 11 * 30 * MIN } })
  })

  it('ends at max_runs or the end time', () => {
    const limited = every(10, { maxRuns: 2 })
    const one = dueAction(limited, limited.at, false)
    if (one.kind !== 'fire') throw new Error('expected fire')
    const two = dueAction(one.next, one.next.at, false)
    expect(two).toMatchObject({ kind: 'fire', next: { runs: 2, status: 'ended' } })
    const until = every(10, { endAt: NOW + 25 * MIN })
    const a = dueAction(until, until.at, false)
    if (a.kind !== 'fire') throw new Error('expected fire')
    expect(a.next.status).toBe('active')
    expect(dueAction(a.next, a.next.at, false)).toMatchObject({ kind: 'fire', next: { status: 'ended' } })
  })

  it('pauses and resumes: periodic restarts from now, a passed one-off cannot resume', () => {
    const s = every(30)
    const paused = pauseSchedule(s)
    if (!paused.ok) throw new Error()
    expect(dueAction(paused.value, s.at + MIN, false).kind).toBe('wait')
    const later = s.at + 3 * 60 * MIN
    expect(resumeSchedule(paused.value, later)).toMatchObject({ ok: true, value: { paused: false, at: later + 30 * MIN } })
    const o = pauseSchedule(once(NOW + 10 * MIN))
    if (!o.ok) throw new Error()
    expect(resumeSchedule(o.value, NOW + 20 * MIN)).toEqual({ ok: false, error: 'time-passed' })
  })

  it('reads agent times and writes the wake-up post', () => {
    expect(parseScheduleTime('2026-12-22 09:00')).toBe(new Date(2026, 11, 22, 9, 0).getTime())
    expect(parseScheduleTime('2026-12-22T09:00:00+08:00')).toBe(Date.UTC(2026, 11, 22, 1, 0))
    expect(parseScheduleTime('tomorrow')).toBeUndefined()
    expect(schedulePost(every(30), 'Kiro')).toBe('@Kiro ⏰ 定时任务（第 1 次）：poll')
    expect(schedulePost(once(NOW + MIN), 'Kiro')).toBe('@Kiro ⏰ 定时任务：check CI')
    expect(sanitizeSchedules([once(NOW + MIN), { id: 1 }, null])).toHaveLength(1)
  })
})

// ---- room tools and runner ----------------------------------------------------

const members: RoomMember[] = [
  { name: 'Kiro', botId: 'kiro', platform: 'dot', accountId: 'kiro', cursor: 0 },
  { name: 'Claude', botId: 'claude', platform: 'dot', accountId: 'claude', cursor: 0 }
]
const baseRoom = (): CollabRoom => ({
  id: 'room', title: 'Ops', brief: 'watch CI', members, mode: 'auto', limit: 4, createdAt: 1,
  messages: [{ id: 'm1', author: 'User', text: 'watch CI', createdAt: 1 }]
})

describe('room schedule tools', () => {
  const ctx = (room: CollabRoom, extra: Record<string, unknown> = {}) => ({ room, speaker: 'Kiro', lastHumanAuthor: 'User', now: NOW, ...extra })

  it('creates, lists and cancels schedules for the owner', () => {
    const room = baseRoom()
    const created = runRoomTool(ctx(room), 'kiro', 'room_schedule_create', { prompt: '看一下 CI', in_minutes: 30, every_minutes: 60, member: 'Claude' })
    if (!created.ok || !created.patch) throw new Error(JSON.stringify(created))
    const next = created.patch(room)
    expect(next.schedules?.[0]).toMatchObject({ memberBotId: 'claude', by: 'Kiro', everyMin: 60, at: NOW + 30 * MIN })
    const listed = runRoomTool(ctx(next), 'kiro', 'room_schedules', {})
    expect(listed).toMatchObject({ ok: true, result: { schedules: [{ wakes: 'Claude', every_minutes: 60 }] } })
    const id = next.schedules![0]!.id
    const cancelled = runRoomTool(ctx(next), 'kiro', 'room_schedule_cancel', { id })
    if (!cancelled.ok || !cancelled.patch) throw new Error()
    expect(cancelled.patch(next).schedules?.[0]?.status).toBe('cancelled')
  })

  it('refuses requests from WeCom / Slack people, other speakers, and bad input', () => {
    const room = baseRoom()
    expect(runRoomTool(ctx(room, { lastHumanAuthor: '企业微信 10001' }), 'kiro', 'room_schedule_create', { prompt: 'x', in_minutes: 5 }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/room owner/) })
    expect(runRoomTool(ctx(room, { speaker: 'Claude' }), 'kiro', 'room_schedule_create', { prompt: 'x', in_minutes: 5 }).ok).toBe(false)
    expect(runRoomTool(ctx(room), 'kiro', 'room_schedule_create', { prompt: 'x', at: 'soon' }).ok).toBe(false)
    expect(runRoomTool(ctx(room), 'kiro', 'room_schedule_create', { prompt: 'x', at: '2026-12-23 09:00', in_minutes: 5 }).ok).toBe(false)
    expect(runRoomTool(ctx(room), 'kiro', 'room_schedule_create', { prompt: 'x', in_minutes: 5, member: 'Nobody' }).ok).toBe(false)
  })
})

describe('schedule runner', () => {
  afterEach(() => {
    stopRoom('room')
    vi.restoreAllMocks()
  })

  function setup(respond: (m: OutgoingMessage) => Promise<string>) {
    useRooms.setState({ rooms: [baseRoom()], speakers: {}, errors: {}, continuations: {} })
    useBotStore.setState({ bots: members.map((m) => ({ id: m.botId, name: m.name, platformId: m.platform, accountIds: [m.accountId], activeAccountId: m.accountId } as Bot)) })
    let emit!: (msg: unknown) => void
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (m: OutgoingMessage): Promise<SendReceipt> => {
        const text = await respond(m)
        emit({ ...m, text, createdAt: 1, id: 'fixture' })
        return { messageId: 'receipt', acceptedAt: 1 }
      }
    } as unknown as PlatformAdapter)
  }

  it('posts the wake-up message to the member and marks a one-off done', async () => {
    const sent: OutgoingMessage[] = []
    setup(async (m) => { sent.push(m); return '[FINAL]\nCI 全绿' })
    const at = Date.now() + 5 * MIN
    expect(addRoomSchedule('room', { prompt: '检查 CI', memberBotId: 'claude', at })).toEqual({ ok: true })
    runDueRoomSchedules(at + MIN)
    await vi.waitFor(() => expect(useRooms.getState().rooms[0]!.messages.at(-1)).toMatchObject({ author: 'Claude', final: true }))
    const room = useRooms.getState().rooms[0]!
    expect(room.messages.some((m) => m.author === 'User' && m.text === '@Claude ⏰ 定时任务：检查 CI')).toBe(true)
    expect(sent[0]?.accountId).toBe('claude')
    expect(room.schedules?.[0]).toMatchObject({ status: 'done', runs: 1 })
    // Running again does nothing.
    runDueRoomSchedules(at + 2 * MIN)
    expect(useRooms.getState().rooms[0]!.messages.filter((m) => m.text.includes('⏰'))).toHaveLength(1)
  })

  it('does not fire paused or cancelled schedules, and reports why a resume fails', () => {
    setup(async () => '[FINAL]\nok')
    const at = Date.now() + 5 * MIN
    addRoomSchedule('room', { prompt: 'a', memberBotId: 'kiro', at })
    const id = useRooms.getState().rooms[0]!.schedules![0]!.id
    pauseRoomSchedule('room', id)
    runDueRoomSchedules(at + MIN)
    expect(useRooms.getState().rooms[0]!.messages).toHaveLength(1)
    cancelRoomSchedule('room', id)
    expect(useRooms.getState().rooms[0]!.schedules![0]!.status).toBe('cancelled')
    expect(resumeRoomSchedule('room', id)).toBe('This schedule is not paused.')
  })
})
