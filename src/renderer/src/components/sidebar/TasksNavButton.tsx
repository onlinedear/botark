import { memo } from 'react'
import { KanbanSquare } from 'lucide-react'
import { desktopCopy } from '@/lib/desktopCopy'
import { cn } from '@/lib/cn'
import { openTaskBoard, useTasks } from '@/store/taskStore'

/** Sidebar entry for the task board (under Workspace). */
export const TasksNavButton = memo(function TasksNavButton({ compact = false }: { compact?: boolean }) {
  const open = useTasks((s) => s.boardOpen)
  const active = useTasks((s) => s.tasks.filter((t) => t.state !== 'closed').length)
  const label = desktopCopy('任务看板', 'Task board')
  if (compact) {
    return (
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-current={open ? 'page' : undefined}
        onClick={openTaskBoard}
        className={cn(
          'no-drag press relative mb-1.5 grid size-10 shrink-0 place-items-center rounded-full transition-colors',
          open ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
        )}
      >
        <KanbanSquare className="size-[18px]" aria-hidden />
      </button>
    )
  }
  return (
    <button
      type="button"
      aria-current={open ? 'page' : undefined}
      onClick={openTaskBoard}
      className={cn(
        'no-drag press mb-1.5 flex h-9 w-full shrink-0 items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-medium transition-colors',
        open ? 'bg-active text-ink' : 'text-ink hover:bg-hover'
      )}
    >
      <KanbanSquare className="size-4 shrink-0 text-ink-secondary" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {active > 0 && (
        <span className="grid min-w-5 shrink-0 place-items-center rounded-full bg-hover px-1.5 text-[11px] leading-5 font-semibold text-ink-secondary">{active}</span>
      )}
    </button>
  )
})
