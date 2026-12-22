/**
 * Scheduled tasks for collaboration rooms. Pure logic, unit-tested directly.
 *
 * A schedule wakes one member at a set time with a "⏰ scheduled task" post, once or
 * every N minutes. Rules adapted from SuperHive (approach only) and Archipelago:
 *  - at least 5 minutes between runs, at most 288 runs per periodic schedule;
 *  - a run that is more than 10 minutes late (Link was not running, the Mac slept)
 *    is marked missed and never made up later;
 *  - a periodic run whose room is still busy is skipped, not queued;
 *  - pausing keeps the schedule; resuming a periodic one counts the interval from
 *    the moment it resumes (paused runs are not made up), and a one-off whose time
 *    has passed cannot be resumed.
 */

export const SCHEDULE_MIN_INTERVAL_MIN = 5
export const SCHEDULE_MAX_INTERVAL_MIN = 7 * 24 * 60
export const SCHEDULE_MAX_RUNS = 288
export const SCHEDULE_LATE_LIMIT_MS = 10 * 60_000
/** A one-off may be set up to a year ahead. */
export const SCHEDULE_MAX_AHEAD_MS = 366 * 24 * 60 * 60_000
export const SCHEDULE_MAX_PROMPT = 1000
/** Live (active or paused) schedules per room. */
export const SCHEDULE_ROOM_LIMIT = 20

export type ScheduleStatus = 'active' | 'done' | 'ended' | 'missed' | 'cancelled'
export type ScheduleRunResult = 'fired' | 'skipped' | 'missed'

export interface RoomSchedule {
  id: string
  prompt: string
  /** Member woken by the run. */
  memberBotId: string
  /** Who set it up: a member name, or "User". */
  by: string
  createdAt: number
  kind: 'once' | 'every'
  /** Next run time (ms). */
  at: number
  everyMin?: number
  /** Periodic schedules stop after this time (ms). */
  endAt?: number
  maxRuns?: number
  runs: number
  paused?: boolean
  status: ScheduleStatus
  lastRunAt?: number
  lastResult?: ScheduleRunResult
}

export interface ScheduleInput {
  prompt: unknown
  memberBotId: string
  by: string
  /** First (or only) run time. Periodic schedules default to now + interval. */
  at?: number
  everyMin?: unknown
  endAt?: number
  maxRuns?: unknown
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

const isLive = (s: RoomSchedule) => s.status === 'active'

export function liveSchedules(list: readonly RoomSchedule[] | undefined): RoomSchedule[] {
  return (list ?? []).filter(isLive)
}

/** Validate and build a new schedule. Errors are written for an agent to fix its call. */
export function createSchedule(id: string, input: ScheduleInput, now: number): Result<RoomSchedule> {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt) return { ok: false, error: 'The schedule needs a prompt: what to do when it runs.' }
  if (prompt.length > SCHEDULE_MAX_PROMPT) return { ok: false, error: `Keep the prompt under ${SCHEDULE_MAX_PROMPT} characters.` }
  const base = { id, prompt, memberBotId: input.memberBotId, by: input.by, createdAt: now, runs: 0, status: 'active' as const }

  if (input.everyMin === undefined || input.everyMin === null || input.everyMin === '') {
    const at = input.at
    if (at === undefined || !Number.isFinite(at)) return { ok: false, error: 'Give a time for a one-off schedule.' }
    if (at < now - 60_000) return { ok: false, error: 'That time has already passed.' }
    if (at > now + SCHEDULE_MAX_AHEAD_MS) return { ok: false, error: 'Schedules can be set at most a year ahead.' }
    return { ok: true, value: { ...base, kind: 'once', at: Math.max(at, now) } }
  }

  const everyMin = Number(input.everyMin)
  if (!Number.isInteger(everyMin) || everyMin < SCHEDULE_MIN_INTERVAL_MIN || everyMin > SCHEDULE_MAX_INTERVAL_MIN) {
    return { ok: false, error: `The interval must be a whole number of minutes from ${SCHEDULE_MIN_INTERVAL_MIN} to ${SCHEDULE_MAX_INTERVAL_MIN}.` }
  }
  const at = input.at ?? now + everyMin * 60_000
  if (!Number.isFinite(at) || at < now - 60_000) return { ok: false, error: 'The first run time has already passed.' }
  if (at > now + SCHEDULE_MAX_AHEAD_MS) return { ok: false, error: 'Schedules can start at most a year ahead.' }
  if (input.endAt !== undefined && (!Number.isFinite(input.endAt) || input.endAt <= at)) {
    return { ok: false, error: 'The end time must be after the first run.' }
  }
  const maxRaw = input.maxRuns === undefined || input.maxRuns === null || input.maxRuns === '' ? SCHEDULE_MAX_RUNS : Number(input.maxRuns)
  if (!Number.isInteger(maxRaw) || maxRaw < 1 || maxRaw > SCHEDULE_MAX_RUNS) {
    return { ok: false, error: `max_runs must be from 1 to ${SCHEDULE_MAX_RUNS}.` }
  }
  return {
    ok: true,
    value: {
      ...base,
      kind: 'every',
      at: Math.max(at, now),
      everyMin,
      maxRuns: maxRaw,
      ...(input.endAt !== undefined ? { endAt: input.endAt } : {})
    }
  }
}

/** First slot of a periodic schedule strictly after `now`. */
function nextSlot(schedule: RoomSchedule, now: number): number {
  const step = (schedule.everyMin ?? SCHEDULE_MIN_INTERVAL_MIN) * 60_000
  if (schedule.at > now) return schedule.at
  return schedule.at + (Math.floor((now - schedule.at) / step) + 1) * step
}

/** Periodic schedule finished: end time passed or run budget spent. */
function endedAfter(schedule: RoomSchedule, nextAt: number, runs: number): boolean {
  return runs >= (schedule.maxRuns ?? SCHEDULE_MAX_RUNS) || (schedule.endAt !== undefined && nextAt > schedule.endAt)
}

export type DueAction =
  | { kind: 'wait' }
  | { kind: 'fire'; next: RoomSchedule }
  | { kind: 'skip'; next: RoomSchedule }
  | { kind: 'missed'; next: RoomSchedule }

/** What the runner should do with one schedule right now. `busy`: the room is mid-round. */
export function dueAction(schedule: RoomSchedule, now: number, busy: boolean): DueAction {
  if (schedule.status !== 'active' || schedule.paused || now < schedule.at) return { kind: 'wait' }
  const late = now - schedule.at

  if (late > SCHEDULE_LATE_LIMIT_MS) {
    if (schedule.kind === 'once') {
      return { kind: 'missed', next: { ...schedule, status: 'missed', lastRunAt: now, lastResult: 'missed' } }
    }
    const at = nextSlot(schedule, now)
    const ended = schedule.endAt !== undefined && at > schedule.endAt
    return { kind: 'missed', next: { ...schedule, at, lastRunAt: now, lastResult: 'missed', ...(ended ? { status: 'ended' } : {}) } }
  }

  if (busy) {
    // A one-off waits (up to the late limit) for the room to be free; a periodic run is skipped.
    if (schedule.kind === 'once') return { kind: 'wait' }
    const at = nextSlot(schedule, now)
    const ended = schedule.endAt !== undefined && at > schedule.endAt
    return { kind: 'skip', next: { ...schedule, at, lastRunAt: now, lastResult: 'skipped', ...(ended ? { status: 'ended' } : {}) } }
  }

  const runs = schedule.runs + 1
  if (schedule.kind === 'once') {
    return { kind: 'fire', next: { ...schedule, runs, status: 'done', lastRunAt: now, lastResult: 'fired' } }
  }
  const at = nextSlot(schedule, now)
  return {
    kind: 'fire',
    next: { ...schedule, runs, at, lastRunAt: now, lastResult: 'fired', ...(endedAfter(schedule, at, runs) ? { status: 'ended' } : {}) }
  }
}

export function pauseSchedule(schedule: RoomSchedule): Result<RoomSchedule> {
  if (schedule.status !== 'active') return { ok: false, error: 'Only an active schedule can be paused.' }
  return { ok: true, value: { ...schedule, paused: true } }
}

/** Resume: periodic ones restart their interval from now; a one-off must still be in the future. */
export function resumeSchedule(schedule: RoomSchedule, now: number): Result<RoomSchedule> {
  if (schedule.status !== 'active' || !schedule.paused) return { ok: false, error: 'This schedule is not paused.' }
  if (schedule.kind === 'once') {
    if (schedule.at <= now) return { ok: false, error: 'time-passed' }
    return { ok: true, value: { ...schedule, paused: false } }
  }
  const at = now + (schedule.everyMin ?? SCHEDULE_MIN_INTERVAL_MIN) * 60_000
  if (schedule.endAt !== undefined && at > schedule.endAt) return { ok: false, error: 'ended' }
  return { ok: true, value: { ...schedule, paused: false, at } }
}

/** The post that wakes the member. */
export function schedulePost(schedule: RoomSchedule, memberName: string): string {
  const which = schedule.kind === 'every' ? `（第 ${schedule.runs + 1} 次）` : ''
  return `@${memberName} ⏰ 定时任务${which}：${schedule.prompt}`
}

/** The message a 1-on-1 chat schedule sends to its bot (no @: there is only one). */
export function chatSchedulePost(schedule: RoomSchedule): string {
  const which = schedule.kind === 'every' ? `（第 ${schedule.runs + 1} 次）` : ''
  return `⏰ 定时任务${which}：${schedule.prompt}`
}

/** Parse what an agent passes for a time: ISO 8601 / "YYYY-MM-DD HH:mm" (local) or a number of ms. */
export function parseScheduleTime(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const text = raw.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2')
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : undefined
}

/** Sanitize schedules loaded from storage; drops anything malformed. */
export function sanitizeSchedules(raw: unknown): RoomSchedule[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const statuses: ScheduleStatus[] = ['active', 'done', 'ended', 'missed', 'cancelled']
  const list = raw.filter((s): s is RoomSchedule => {
    if (!s || typeof s !== 'object') return false
    const v = s as Record<string, unknown>
    return typeof v.id === 'string' && typeof v.prompt === 'string' && typeof v.memberBotId === 'string' &&
      (v.kind === 'once' || v.kind === 'every') && typeof v.at === 'number' && typeof v.runs === 'number' &&
      statuses.includes(v.status as ScheduleStatus)
  }).slice(-50)
  return list.length ? list : undefined
}
