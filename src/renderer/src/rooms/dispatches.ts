/**
 * Per-@ status for one room run: who is queued, who is replying, who finished or failed.
 * One entry per member turn, in the order the relay reaches them. In-memory only: it
 * describes the run in progress (and the last one, until the next message).
 */
export type RoomDispatchStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'waiting'

export interface RoomDispatch {
  id: string
  botId: string
  name: string
  status: RoomDispatchStatus
  /** Round number (1-based) the turn ran in. */
  round?: number
  startedAt?: number
  endedAt?: number
  /** Failure reason, shown on hover. */
  detail?: string
}

export interface RoomDispatchRun {
  runId: string
  items: RoomDispatch[]
}

export const ROOM_DISPATCH_LIMIT = 16

let seq = 0
const nextId = () => `dsp_${Date.now().toString(36)}_${(seq++).toString(36)}`

function trim(items: RoomDispatch[]): RoomDispatch[] {
  if (items.length <= ROOM_DISPATCH_LIMIT) return items
  // Drop the oldest finished entries first; queued/running ones stay visible.
  const out = [...items]
  while (out.length > ROOM_DISPATCH_LIMIT) {
    const i = out.findIndex((d) => d.status !== 'queued' && d.status !== 'running')
    out.splice(i < 0 ? 0 : i, 1)
  }
  return out
}

/** Make the queued entries match the relay queue: one per waiting member, in queue order. */
export function syncQueued(items: RoomDispatch[], queue: ReadonlyArray<{ botId: string; name: string }>): RoomDispatch[] {
  const settled = items.filter((d) => d.status !== 'queued')
  const old = new Map(items.filter((d) => d.status === 'queued').map((d) => [d.botId, d]))
  const seen = new Set<string>()
  const queued: RoomDispatch[] = []
  for (const member of queue) {
    if (seen.has(member.botId)) continue
    seen.add(member.botId)
    queued.push(old.get(member.botId) ?? { id: nextId(), botId: member.botId, name: member.name, status: 'queued' })
  }
  return trim([...settled, ...queued])
}

/** The member's queued entry starts running (a fresh entry when it was not queued). */
export function markRunning(items: RoomDispatch[], member: { botId: string; name: string }, round: number, now = Date.now()): RoomDispatch[] {
  const i = items.findIndex((d) => d.botId === member.botId && d.status === 'queued')
  const entry: RoomDispatch = {
    ...(i >= 0 ? items[i] : { id: nextId(), botId: member.botId }),
    name: member.name,
    status: 'running',
    round,
    startedAt: now
  }
  const rest = i >= 0 ? items.filter((_, j) => j !== i) : items
  const firstQueued = rest.findIndex((d) => d.status === 'queued')
  const at = firstQueued < 0 ? rest.length : firstQueued
  return trim([...rest.slice(0, at), entry, ...rest.slice(at)])
}

/** The member's running entry ends. */
export function markEnded(
  items: RoomDispatch[],
  botId: string,
  status: 'done' | 'failed' | 'stopped',
  detail?: string,
  now = Date.now()
): RoomDispatch[] {
  let hit = false
  const out = items.map((d) => {
    if (hit || d.botId !== botId || d.status !== 'running') return d
    hit = true
    return { ...d, status, endedAt: now, ...(detail ? { detail: detail.slice(0, 300) } : {}) }
  })
  return hit ? out : items
}

/** The run is over: still-running turns were stopped; queued ones wait (round limit) or were stopped. */
export function finishRun(items: RoomDispatch[], queuedAs: 'waiting' | 'stopped', now = Date.now()): RoomDispatch[] {
  return items.map((d) =>
    d.status === 'running' ? { ...d, status: 'stopped', endedAt: now }
      : d.status === 'queued' ? { ...d, status: queuedAs }
        : d
  )
}

export function isRunActive(items: readonly RoomDispatch[]): boolean {
  return items.some((d) => d.status === 'queued' || d.status === 'running')
}

/** After the run, keep the strip only when something did not finish normally. */
export function needsAttention(items: readonly RoomDispatch[]): boolean {
  return items.some((d) => d.status === 'failed' || d.status === 'stopped' || d.status === 'waiting')
}
