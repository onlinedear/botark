import { useEffect, useState } from 'react'
import { Check, CircleDashed, CirclePause, Loader2, Square, X, XCircle } from 'lucide-react'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { formatElapsed } from '@shared/turnUsage'
import { isRunActive, needsAttention, type RoomDispatch, type RoomDispatchStatus } from './dispatches'
import { dismissRoomDispatches, useRooms } from './roomStore'

const LABEL: Record<RoomDispatchStatus, [string, string]> = {
  queued: ['排队中', 'Queued'],
  running: ['回复中', 'Replying'],
  done: ['已回复', 'Replied'],
  failed: ['失败', 'Failed'],
  stopped: ['已停止', 'Stopped'],
  waiting: ['待继续', 'Waiting to continue']
}

function StatusIcon({ status }: { status: RoomDispatchStatus }) {
  const cls = 'size-3 shrink-0'
  switch (status) {
    case 'queued': return <CircleDashed className={cn(cls, 'text-ink-muted')} aria-hidden />
    case 'running': return <Loader2 className={cn(cls, 'animate-spin text-accent-600 motion-reduce:animate-none')} aria-hidden />
    case 'done': return <Check className={cn(cls, 'text-status-online')} aria-hidden />
    case 'failed': return <XCircle className={cn(cls, 'text-status-error')} aria-hidden />
    case 'stopped': return <Square className={cn(cls, 'text-ink-muted')} aria-hidden />
    case 'waiting': return <CirclePause className={cn(cls, 'text-status-attention')} aria-hidden />
  }
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function Chip({ item, now }: { item: RoomDispatch; now: number }) {
  const [zh, en] = LABEL[item.status]
  const label = desktopCopy(zh, en)
  const elapsed = item.startedAt ? (item.endedAt ?? now) - item.startedAt : undefined
  const seconds = elapsed !== undefined ? Math.max(0, Math.floor(elapsed / 1000)) : 0
  const time = elapsed !== undefined && item.status !== 'queued'
    ? seconds < 60 ? `${seconds}s` : formatElapsed(seconds * 1000)
    : ''
  const title = [
    `@${item.name} · ${label}`,
    item.round ? desktopCopy('第 {0} 轮', 'round {0}', [item.round]) : '',
    item.detail ?? ''
  ].filter(Boolean).join('\n')
  return (
    <li
      data-dispatch-status={item.status}
      title={title}
      className={cn(
        'inline-flex max-w-[220px] items-center gap-1 rounded-full border bg-surface px-2 py-0.5 text-[11.5px] leading-4',
        item.status === 'running' ? 'border-accent-600/40 text-ink' : 'border-line text-ink-secondary',
        item.status === 'failed' && 'border-status-error/40'
      )}
    >
      <StatusIcon status={item.status} />
      <span className="truncate font-medium">@{item.name}</span>
      <span className="shrink-0 text-ink-muted">{label}</span>
      {time && <span className="shrink-0 tabular-nums text-ink-muted">{time}</span>}
    </li>
  )
}

/** Per-@ status of the room's current run, above the composer. */
export function RoomDispatchStrip({ roomId }: { roomId: string }) {
  const run = useRooms((s) => s.dispatches[roomId])
  const items = run?.items ?? []
  const active = isRunActive(items)
  const now = useNow(active)
  if (!items.length || (!active && !needsAttention(items))) return null
  return (
    <div className="mx-auto flex w-full max-w-[780px] items-start gap-2 px-1 pb-2" aria-live="polite">
      <ul className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" aria-label={desktopCopy('本轮成员状态', 'Member status this round')}>
        {items.map((item) => <Chip key={item.id} item={item} now={now} />)}
      </ul>
      {!active && (
        <button
          type="button"
          onClick={() => dismissRoomDispatches(roomId)}
          title={desktopCopy('收起', 'Dismiss')}
          aria-label={desktopCopy('收起', 'Dismiss')}
          className="press mt-0.5 shrink-0 rounded-full p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  )
}
