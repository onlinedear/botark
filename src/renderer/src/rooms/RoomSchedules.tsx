import { useState, type FormEvent } from 'react'
import { Pause, Play, Plus, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import type { CollabRoom } from './model'
import {
  addRoomSchedule,
  cancelRoomSchedule,
  clearFinishedRoomSchedules,
  pauseRoomSchedule,
  resumeRoomSchedule
} from './roomStore'
import { SCHEDULE_MAX_PROMPT, SCHEDULE_MIN_INTERVAL_MIN, type RoomSchedule, type ScheduleInput } from './schedules'

/** What the panel needs from its owner (a room, or a 1-on-1 chat). */
export interface ScheduleActions {
  add: (input: Omit<ScheduleInput, 'by'>) => { ok: true } | { ok: false; error: string }
  pause: (id: string) => void
  resume: (id: string) => string | undefined
  cancel: (id: string) => void
  clearFinished: () => void
}

interface PanelMember {
  botId: string
  name: string
}

const pad = (n: number) => String(n).padStart(2, '0')
function when(ms: number): string {
  const d = new Date(ms)
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return sameDay ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`
}

/** `datetime-local` value for a time a little in the future. */
function localInput(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusChip(s: RoomSchedule): { label: string; tone: 'muted' | 'warn' } | undefined {
  if (s.paused) return { label: desktopCopy('已暂停', 'Paused'), tone: 'warn' }
  switch (s.status) {
    case 'done': return { label: desktopCopy('已完成', 'Done'), tone: 'muted' }
    case 'ended': return { label: desktopCopy('已结束', 'Ended'), tone: 'muted' }
    case 'missed': return { label: desktopCopy('已错过', 'Missed'), tone: 'warn' }
    case 'cancelled': return { label: desktopCopy('已取消', 'Cancelled'), tone: 'muted' }
    default: return undefined
  }
}

function ScheduleRow({ members, actions, schedule, showMember }: { members: PanelMember[]; actions: ScheduleActions; schedule: RoomSchedule; showMember: boolean }) {
  const [note, setNote] = useState<string>()
  const member = members.find((m) => m.botId === schedule.memberBotId)
  const live = schedule.status === 'active'
  const chip = statusChip(schedule)
  const parts = [
    showMember ? `@${member?.name ?? '?'}` : '',
    live && !schedule.paused ? desktopCopy('下次 {0}', 'next {0}', [when(schedule.at)]) : '',
    schedule.kind === 'every' ? desktopCopy('每 {0} 分钟', 'every {0} min', [String(schedule.everyMin)]) : '',
    schedule.kind === 'every' ? desktopCopy('已运行 {0}/{1}', 'ran {0}/{1}', [String(schedule.runs), String(schedule.maxRuns ?? '')]) : '',
    schedule.endAt ? desktopCopy('至 {0}', 'until {0}', [when(schedule.endAt)]) : '',
    schedule.lastResult === 'skipped' ? desktopCopy('上次忙碌已跳过', 'last run skipped (busy)') : '',
    schedule.by === 'User' ? desktopCopy('你创建', 'by you') : desktopCopy('{0} 创建', 'by {0}', [schedule.by])
  ].filter(Boolean)
  const resume = () => {
    const why = actions.resume(schedule.id)
    setNote(why === 'time-passed' ? desktopCopy('原定时间已过，只能取消', 'The time has passed; cancel it instead')
      : why === 'ended' ? desktopCopy('周期已结束，只能取消', 'The repeat has ended; cancel it instead') : undefined)
  }
  return (
    <li className="group flex items-start gap-2 px-4 py-1.5">
      <div className="min-w-0 flex-1">
        <p className={cn('text-[12.5px] leading-[18px] break-words', live ? 'text-ink' : 'text-ink-muted')}>{schedule.prompt}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
          {chip && (
            <span className={cn('rounded px-1', chip.tone === 'warn' ? 'bg-status-attention/12 text-status-attention-ink' : 'bg-hover')}>{chip.label}</span>
          )}
          <span>{parts.join(' · ')}</span>
        </p>
        {note && <p className="mt-0.5 text-[11px] text-status-error-ink">{note}</p>}
      </div>
      {live && (
        <button
          type="button"
          aria-label={schedule.paused ? desktopCopy('恢复', 'Resume') : desktopCopy('暂停', 'Pause')}
          title={schedule.paused ? desktopCopy('恢复', 'Resume') : desktopCopy('暂停', 'Pause')}
          onClick={() => (schedule.paused ? resume() : actions.pause(schedule.id))}
          className="press-icon grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
        >
          {schedule.paused ? <Play className="size-3" aria-hidden /> : <Pause className="size-3" aria-hidden />}
        </button>
      )}
      {live && (
        <button
          type="button"
          aria-label={desktopCopy('取消定时任务', 'Cancel schedule')}
          title={desktopCopy('取消定时任务', 'Cancel schedule')}
          onClick={() => actions.cancel(schedule.id)}
          className="press-icon grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X className="size-3" aria-hidden />
        </button>
      )}
    </li>
  )
}

/** The validation messages are written for agents; show the human a translated one. */
function humanScheduleError(error: string): string {
  if (/already passed/.test(error)) return desktopCopy('这个时间已经过了', 'That time has already passed')
  if (/interval must be/.test(error)) return desktopCopy('间隔要在 5 分钟到 7 天之间', 'The interval must be 5 minutes to 7 days')
  if (/end time must be after/.test(error)) return desktopCopy('结束时间要晚于首次运行', 'The end must be after the first run')
  if (/a year ahead/.test(error)) return desktopCopy('最多只能定到一年以后', 'At most a year ahead')
  if (/needs a prompt/.test(error)) return desktopCopy('请写上到时候要做什么', 'Say what to do when it runs')
  if (/Give a time/.test(error)) return desktopCopy('请选一个时间', 'Pick a time')
  return error
}

/** Scheduled tasks of a room: members create them with room_schedule_create, or add one here. */
export function RoomSchedules({ room }: { room: CollabRoom }) {
  const actions: ScheduleActions = {
    add: (input) => addRoomSchedule(room.id, input),
    pause: (id) => pauseRoomSchedule(room.id, id),
    resume: (id) => resumeRoomSchedule(room.id, id),
    cancel: (id) => cancelRoomSchedule(room.id, id),
    clearFinished: () => clearFinishedRoomSchedules(room.id)
  }
  return (
    <SchedulesPanel
      schedules={room.schedules ?? []}
      members={room.members}
      actions={actions}
      emptyText={desktopCopy('还没有定时任务。可以让 Kiro、Claude「每天 9 点帮我汇总」，它们会自己登记；你也可以在这里加。',
        'No scheduled tasks yet. Ask Kiro or Claude to "summarize this every morning at 9" and they set it up, or add one here.')}
    />
  )
}

/** Shared list + add form; a room shows the member picker, a 1-on-1 chat has only one bot. */
export function SchedulesPanel({ schedules, members, actions, emptyText }: {
  schedules: RoomSchedule[]
  members: PanelMember[]
  actions: ScheduleActions
  emptyText: string
}) {
  const showMember = members.length > 1
  const live = schedules.filter((s) => s.status === 'active').sort((a, b) => a.at - b.at)
  const finished = schedules.filter((s) => s.status !== 'active').slice(-5).reverse()
  const [open, setOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [memberBotId, setMemberBotId] = useState(members[0]?.botId ?? '')
  const [repeat, setRepeat] = useState(false)
  const [at, setAt] = useState(() => localInput(Date.now() + 60 * 60_000))
  const [everyMin, setEveryMin] = useState(60)
  const [until, setUntil] = useState('')
  const [error, setError] = useState<string>()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const first = at ? new Date(at).getTime() : undefined
    const result = actions.add({
      prompt,
      memberBotId,
      ...(first !== undefined && Number.isFinite(first) ? { at: first } : {}),
      ...(repeat ? { everyMin } : {}),
      ...(repeat && until ? { endAt: new Date(until).getTime() } : {})
    })
    if (!result.ok) {
      setError(humanScheduleError(result.error))
      return
    }
    setError(undefined)
    setPrompt('')
    setOpen(false)
  }

  const field = 'h-8 min-w-0 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:border-accent-400 focus:outline-none'
  return (
    <div className="pb-2">
      {live.length > 0 ? (
        <ul className="flex flex-col">{live.map((s) => <ScheduleRow key={s.id} members={members} actions={actions} schedule={s} showMember={showMember} />)}</ul>
      ) : (
        <p className="px-4 py-1 text-[12px] text-ink-muted">{emptyText}</p>
      )}
      {finished.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer px-4 py-1 text-[11.5px] text-ink-muted">{desktopCopy('最近结束的', 'Recently finished')}</summary>
          <ul className="flex flex-col">{finished.map((s) => <ScheduleRow key={s.id} members={members} actions={actions} schedule={s} showMember={showMember} />)}</ul>
          <button type="button" onClick={actions.clearFinished} className="ml-4 mt-0.5 text-[11.5px] text-ink-muted hover:text-ink">
            {desktopCopy('清除', 'Clear')}
          </button>
        </details>
      )}
      {open ? (
        <form onSubmit={submit} className="mx-4 mt-1.5 flex flex-col gap-1.5">
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            maxLength={SCHEDULE_MAX_PROMPT}
            placeholder={showMember ? desktopCopy('到时候让成员做什么', 'What the member should do') : desktopCopy('到时候让它做什么', 'What it should do then')}
            className={field}
            autoFocus
          />
          <div className="flex items-center gap-1.5">
            {showMember ? (
              <select value={memberBotId} onChange={(e) => setMemberBotId(e.target.value)} className={cn(field, 'flex-1')} aria-label={desktopCopy('唤醒的成员', 'Member to wake')}>
                {members.map((m) => <option key={m.botId} value={m.botId}>@{m.name}</option>)}
              </select>
            ) : <span className="flex-1" />}
            <label className="flex shrink-0 items-center gap-1 text-[12px] text-ink-secondary">
              <input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} />
              {desktopCopy('重复', 'Repeat')}
            </label>
          </div>
          <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
            <span className="w-14 shrink-0">{repeat ? desktopCopy('首次', 'First') : desktopCopy('时间', 'At')}</span>
            <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className={cn(field, 'flex-1')} />
          </label>
          {repeat && (
            <>
              <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                <span className="w-14 shrink-0">{desktopCopy('间隔', 'Every')}</span>
                <input
                  type="number"
                  min={SCHEDULE_MIN_INTERVAL_MIN}
                  value={everyMin}
                  onChange={(e) => setEveryMin(Math.round(Number(e.target.value)))}
                  className={cn(field, 'w-20')}
                />
                <span>{desktopCopy('分钟', 'min')}</span>
              </label>
              <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                <span className="w-14 shrink-0">{desktopCopy('结束', 'Until')}</span>
                <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} className={cn(field, 'flex-1')} />
              </label>
            </>
          )}
          {error && <p className="text-[11.5px] text-status-error-ink">{error}</p>}
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => { setOpen(false); setError(undefined) }} className="rounded-lg px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-hover">
              {desktopCopy('取消', 'Cancel')}
            </button>
            <button type="submit" disabled={!prompt.trim() || !memberBotId} className="rounded-lg bg-accent-600 px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-40">
              {desktopCopy('添加', 'Add')}
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          disabled={!members.length}
          className="mx-4 mt-1.5 flex items-center gap-1 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-40"
        >
          <Plus className="size-3.5" aria-hidden /> {desktopCopy('添加定时任务', 'Add a scheduled task')}
        </button>
      )}
      <p className="mx-4 mt-1.5 text-[11px] text-ink-muted">
        {desktopCopy('电脑睡眠或 Link 没开时到点的任务，晚于 10 分钟就算错过，不会补跑。',
          'A run more than 10 minutes late (computer asleep, Link closed) counts as missed and is not made up.')}
      </p>
    </div>
  )
}
