/**
 * Scheduled tasks in 1-on-1 chats. Same rules as room schedules (rooms/schedules.ts);
 * at the time, Link sends the bot "⏰ 定时任务：<prompt>" as a normal message from you,
 * so it works for every platform. Kiro CLI and Claude Code can also set them up
 * themselves with the schedule tools (main gives 1-on-1 ACP sessions a chat-only
 * MCP server; calls arrive through rooms/roomTools.ts).
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createId } from '@shared/id'
import type { AcpRoomToolName } from '@shared/ipc'
import type { RoomMember } from '@/rooms/model'
import { registerChatToolHandler, scheduleTool, type ScheduleToolName, type ToolOutcome } from '@/rooms/roomTools'
import {
  chatSchedulePost,
  createSchedule,
  dueAction,
  liveSchedules,
  pauseSchedule,
  resumeSchedule,
  sanitizeSchedules,
  SCHEDULE_ROOM_LIMIT,
  type RoomSchedule,
  type ScheduleInput
} from '@/rooms/schedules'
import { useBotStore } from './botStore'

interface ChatScheduleState {
  byBot: Record<string, RoomSchedule[] | undefined>
}

export const useChatSchedules = create<ChatScheduleState>()(
  persist((): ChatScheduleState => ({ byBot: {} }), {
    name: 'link-chat-schedules',
    partialize: (s) => ({ byBot: s.byBot }),
    merge: (persisted, current) => {
      const raw = persisted && typeof persisted === 'object' ? (persisted as { byBot?: unknown }).byBot : undefined
      const byBot: ChatScheduleState['byBot'] = {}
      if (raw && typeof raw === 'object') {
        for (const [botId, list] of Object.entries(raw as Record<string, unknown>)) {
          const clean = sanitizeSchedules(list)
          if (clean) byBot[botId] = clean
        }
      }
      return { ...current, byBot }
    }
  })
)

function setList(botId: string, fn: (list: RoomSchedule[] | undefined) => RoomSchedule[] | undefined): void {
  useChatSchedules.setState((s) => {
    const next = fn(s.byBot[botId])
    const byBot = { ...s.byBot }
    if (next?.length) byBot[botId] = next
    else delete byBot[botId]
    return { byBot }
  })
}

function patch(botId: string, scheduleId: string, fn: (s: RoomSchedule) => RoomSchedule): void {
  setList(botId, (list) => (list ?? []).map((s) => (s.id === scheduleId ? fn(s) : s)))
}

export function chatSchedulesOf(botId: string): RoomSchedule[] {
  return useChatSchedules.getState().byBot[botId] ?? []
}

/** Human-created schedule from the chat side panel. */
export function addChatSchedule(botId: string, input: Omit<ScheduleInput, 'by' | 'memberBotId'>): { ok: true } | { ok: false; error: string } {
  if (!useBotStore.getState().bots.some((b) => b.id === botId)) return { ok: false, error: 'Bot 不存在' }
  if (liveSchedules(chatSchedulesOf(botId)).length >= SCHEDULE_ROOM_LIMIT) {
    return { ok: false, error: `每个对话最多 ${SCHEDULE_ROOM_LIMIT} 个进行中的定时任务` }
  }
  const created = createSchedule(createId('sched'), { ...input, memberBotId: botId, by: 'User' }, Date.now())
  if (!created.ok) return created
  setList(botId, (list) => [...(list ?? []), created.value])
  return { ok: true }
}

export function pauseChatSchedule(botId: string, scheduleId: string): void {
  patch(botId, scheduleId, (s) => {
    const paused = pauseSchedule(s)
    return paused.ok ? paused.value : s
  })
}

/** Returns why it could not resume (`time-passed` / `ended`), or undefined on success. */
export function resumeChatSchedule(botId: string, scheduleId: string): string | undefined {
  const schedule = chatSchedulesOf(botId).find((s) => s.id === scheduleId)
  if (!schedule) return 'missing'
  const resumed = resumeSchedule(schedule, Date.now())
  if (!resumed.ok) return resumed.error
  patch(botId, scheduleId, () => resumed.value)
  return undefined
}

export function cancelChatSchedule(botId: string, scheduleId: string): void {
  patch(botId, scheduleId, (s) => (s.status === 'active' ? { ...s, status: 'cancelled', paused: false } : s))
}

export function clearFinishedChatSchedules(botId: string): void {
  setList(botId, (list) => (list ?? []).filter((s) => s.status === 'active'))
}

const CONNECTED = new Set(['online', 'attention', 'busy'])

/** The bot is mid-reply or its account is not connected: a periodic run is skipped, a one-off waits. */
function chatBusy(botId: string): boolean {
  const state = useBotStore.getState()
  if (state.typing[botId]) return true
  const bot = state.bots.find((b) => b.id === botId)
  const status = bot ? state.accounts[bot.activeAccountId]?.status : undefined
  return !status || !CONNECTED.has(status)
}

/** One pass of the runner; exported for tests. The schedule is advanced before the message is sent. */
export function runDueChatSchedules(now = Date.now()): void {
  const { byBot } = useChatSchedules.getState()
  for (const [botId, list] of Object.entries(byBot)) {
    for (const schedule of list ?? []) {
      if (schedule.status !== 'active') continue
      const exists = useBotStore.getState().bots.some((b) => b.id === botId)
      const action = dueAction(schedule, now, exists && chatBusy(botId))
      if (action.kind === 'wait') continue
      if (action.kind === 'fire' && !exists) {
        patch(botId, schedule.id, (s) => ({ ...s, status: 'cancelled', lastRunAt: now, lastResult: 'missed' }))
        continue
      }
      patch(botId, schedule.id, () => action.next)
      if (action.kind === 'fire') {
        void useBotStore.getState().sendMessage(botId, chatSchedulePost(schedule)).catch(() => undefined)
      }
    }
  }
}

const SCHEDULE_TOOLS = new Set<string>(['room_schedules', 'room_schedule_create', 'room_schedule_cancel'])

/** A 1-on-1 chat's schedule tool call (Kiro CLI / Claude Code). Exported for tests. */
export function runChatScheduleTool(botId: string, tool: AcpRoomToolName, args: Record<string, unknown>, now = Date.now()): ToolOutcome {
  if (!SCHEDULE_TOOLS.has(tool)) return { ok: false, error: `Unknown tool: ${tool}` }
  const bot = useBotStore.getState().bots.find((b) => b.id === botId)
  if (!bot) return { ok: false, error: 'This chat no longer exists.' }
  const me: RoomMember = { name: bot.name, botId: bot.id, platform: bot.platformId, accountId: bot.activeAccountId, cursor: 0 }
  const outcome = scheduleTool(
    { schedules: chatSchedulesOf(botId), members: [me], me, now, allowOtherMember: false, place: 'the Link chat side panel' },
    tool as ScheduleToolName,
    args
  )
  if (!outcome.ok) return outcome
  if (outcome.apply) setList(botId, outcome.apply)
  return { ok: true, result: outcome.result }
}

registerChatToolHandler((botId, tool, args) => runChatScheduleTool(botId, tool, args))

const TICK_MS = 20_000
let timer: ReturnType<typeof setInterval> | undefined
if (typeof window !== 'undefined' && typeof setInterval === 'function' && !import.meta.env?.VITEST) {
  // The window only hides on close, so the renderer (and this timer) stays alive.
  timer = setInterval(() => runDueChatSchedules(), TICK_MS)
}
import.meta.hot?.dispose(() => {
  if (timer) clearInterval(timer)
  registerChatToolHandler(undefined)
})
