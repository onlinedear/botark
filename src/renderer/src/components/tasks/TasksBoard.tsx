import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { GitBranch, GitMerge, Loader2, MessageSquare, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { isAcpPlatform } from '@adapters/platforms'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { useBotStore } from '@/store/botStore'
import {
  closeTaskBoard,
  createTask,
  discardTask,
  finishTask,
  refreshTaskStats,
  useTasks
} from '@/store/taskStore'
import { TASK_ACTIVE_LIMIT, taskColumn, type LinkTask, type TaskColumn, type TaskStats } from '@shared/tasks'

const COLUMNS: Array<{ id: TaskColumn; label: () => string; hint: () => string }> = [
  { id: 'todo', label: () => desktopCopy('待办', 'To do'), hint: () => desktopCopy('还没给 Agent 发过消息', 'No message sent yet') },
  { id: 'doing', label: () => desktopCopy('进行中', 'In progress'), hint: () => desktopCopy('Agent 正在干活', 'The agent is working') },
  { id: 'review', label: () => desktopCopy('待审阅', 'Review'), hint: () => desktopCopy('这一轮做完了，看看改动', 'Round finished, check the changes') },
  { id: 'done', label: () => desktopCopy('已完成', 'Done'), hint: () => desktopCopy('已合并或已放弃', 'Merged or discarded') }
]

const ASK_COMMIT = '请把工作树里所有未提交的改动提交成 commit（可以分几次提交），提交说明用英文。提交完告诉我。'

function useLiveColumn(task: LinkTask): TaskColumn {
  const messages = useBotStore((s) => s.messages[task.botId])
  const busy = useBotStore((s) => Boolean(s.typing[task.botId]))
  return useMemo(() => {
    const list = messages ?? []
    const last = list[list.length - 1]
    return taskColumn(task, {
      hasUserMessage: list.some((m) => m.role === 'user'),
      agentBusy: busy,
      hasReply: Boolean(last && last.role !== 'user')
    })
  }, [task, messages, busy])
}

function StatsLine({ stats }: { stats: TaskStats | { error: string } | undefined }) {
  if (!stats) return <span className="text-ink-muted">{desktopCopy('读取改动中…', 'Reading changes…')}</span>
  if ('error' in stats) return <span className="text-status-error-ink">{stats.error}</span>
  const parts: string[] = []
  if (stats.files) parts.push(desktopCopy('{0} 个文件', '{0} files', [String(stats.files)]))
  if (stats.ahead) parts.push(desktopCopy('{0} 个提交', '{0} commits', [String(stats.ahead)]))
  if (stats.dirty.length) parts.push(desktopCopy('{0} 个未提交', '{0} uncommitted', [String(stats.dirty.length)]))
  if (stats.behind) parts.push(desktopCopy('基础分支新增 {0} 个提交', 'base moved {0} commits', [String(stats.behind)]))
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 text-ink-muted">
      {(stats.added > 0 || stats.removed > 0) && (
        <span className="tabular-nums">
          <span className="text-status-online-ink">+{stats.added}</span> <span className="text-status-error-ink">−{stats.removed}</span>
        </span>
      )}
      <span>{parts.length ? parts.join(' · ') : desktopCopy('还没有改动', 'No changes yet')}</span>
    </span>
  )
}

function TaskCard({ task }: { task: LinkTask }) {
  const column = useLiveColumn(task)
  const stats = useTasks((s) => s.stats[task.id])
  // The ACP adapter marks an account `attention` while one of its approvals is pending.
  const needsYou = useBotStore((s) => s.accounts[task.accountId]?.status === 'attention')
  const selectBot = useBotStore((s) => s.selectBot)
  const [confirm, setConfirm] = useState<'finish' | 'discard' | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<{ message: string; files?: string[]; askCommit?: boolean }>()
  const closed = task.state === 'closed'

  // Re-read the diff when the card changes column (the agent just finished a round, etc.).
  useEffect(() => {
    if (!closed) void refreshTaskStats(task.id)
  }, [task.id, closed, column])

  const run = async (how: 'finish' | 'discard') => {
    setBusy(true)
    setProblem(undefined)
    const result = await (how === 'finish' ? finishTask(task.id) : discardTask(task.id))
    setBusy(false)
    setConfirm(null)
    if (!result.ok) setProblem({ message: result.message, files: result.files, askCommit: result.code === 'worktree-dirty' })
  }
  const askCommit = () => {
    setProblem(undefined)
    void useBotStore.getState().sendMessage(task.botId, ASK_COMMIT)
  }

  return (
    <li className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="flex items-start gap-2">
        <p className={cn('min-w-0 flex-1 text-[13px] leading-[18px] font-medium break-words', closed ? 'text-ink-muted' : 'text-ink')}>{task.title}</p>
        {needsYou && !closed ? (
          <span className="shrink-0 rounded bg-status-attention/12 px-1.5 text-[11px] leading-[18px] font-medium text-status-attention-ink">
            {desktopCopy('等你审批', 'Needs approval')}
          </span>
        ) : column === 'doing' && <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-accent-600" aria-label={desktopCopy('进行中', 'Working')} />}
      </div>
      <p className="mt-1 flex items-center gap-1 text-[11px] text-ink-muted" title={task.worktreePath}>
        <GitBranch className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{task.repoName} · {task.branch} → {task.baseBranch}</span>
      </p>
      {closed ? (
        <p className="mt-1 text-[11.5px] text-ink-muted">
          {task.outcome === 'merged'
            ? desktopCopy('已合并到 {0}', 'Merged into {0}', [task.baseBranch])
            : desktopCopy('已放弃，工作树和分支已删除', 'Discarded; worktree and branch removed')}
        </p>
      ) : (
        <div className="mt-1 flex items-center gap-1.5 text-[11.5px]">
          <StatsLine stats={stats} />
          <button
            type="button"
            onClick={() => void refreshTaskStats(task.id)}
            aria-label={desktopCopy('刷新改动', 'Refresh changes')}
            className="press-icon ml-auto grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
          >
            <RefreshCw className="size-3" aria-hidden />
          </button>
        </div>
      )}
      {task.state === 'error' && task.error && <p className="mt-1 text-[11.5px] text-status-error-ink">{task.error}</p>}
      {problem && (
        <div className="mt-1.5 rounded-lg bg-status-error/8 px-2 py-1.5 text-[11.5px] text-status-error-ink">
          <p>{problem.message}</p>
          {problem.files?.length ? <p className="mt-0.5 break-all text-ink-secondary">{problem.files.slice(0, 6).join('、')}{problem.files.length > 6 ? ' …' : ''}</p> : null}
          {problem.askCommit && (
            <button type="button" onClick={askCommit} className="mt-1 font-medium text-accent-600 hover:underline">
              {desktopCopy('让 Agent 提交这些改动', 'Ask the agent to commit them')}
            </button>
          )}
        </div>
      )}
      {!closed && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => { closeTaskBoard(); selectBot(task.botId) }}>
            <MessageSquare className="size-3.5" /> {desktopCopy('打开对话', 'Open chat')}
          </Button>
          {confirm ? (
            <>
              <Button size="sm" variant={confirm === 'finish' ? 'primary' : 'secondary'} disabled={busy} onClick={() => void run(confirm)}>
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                {confirm === 'finish' ? desktopCopy('确认合并到 {0}', 'Merge into {0}', [task.baseBranch]) : desktopCopy('确认删除改动', 'Delete the changes')}
              </Button>
              <button type="button" disabled={busy} onClick={() => setConfirm(null)} aria-label={desktopCopy('取消', 'Cancel')} className="press-icon grid size-6 place-items-center rounded text-ink-muted hover:bg-hover">
                <X className="size-3.5" aria-hidden />
              </button>
            </>
          ) : (
            <>
              <Button size="sm" variant="secondary" disabled={column === 'doing'} onClick={() => setConfirm('finish')} title={desktopCopy('合并到基础分支，然后删除工作树和任务分支', 'Merge into the base branch, then remove the worktree and branch')}>
                <GitMerge className="size-3.5" /> {desktopCopy('完成并合并', 'Finish & merge')}
              </Button>
              <button
                type="button"
                onClick={() => setConfirm('discard')}
                aria-label={desktopCopy('放弃任务', 'Discard task')}
                title={desktopCopy('放弃：删除工作树和任务分支，不合并', 'Discard: remove worktree and branch without merging')}
                className="press-icon ml-auto grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-status-error-ink"
              >
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </>
          )}
        </div>
      )}
    </li>
  )
}

function NewTaskForm({ onClose }: { onClose: () => void }) {
  const bots = useBotStore((s) => s.bots)
  const tasks = useTasks((s) => s.tasks)
  const taskBotIds = new Set(tasks.map((t) => t.botId))
  const agents = bots.filter((b) => (b.platformId === 'kiro' || b.platformId === 'claude-code') && isAcpPlatform(b.platformId) && !taskBotIds.has(b.id))
  const [sourceBotId, setSourceBotId] = useState(agents[0]?.id ?? '')
  const [title, setTitle] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [first, setFirst] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const field = 'h-8 w-full rounded-lg border border-line bg-surface px-2.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:border-accent-400 focus:outline-none'

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const source = agents.find((b) => b.id === sourceBotId)
    if (!source) return
    setBusy(true)
    setError(undefined)
    const result = await createTask({ sourceAccountId: source.activeAccountId, repoPath, title, firstMessage: first || title })
    setBusy(false)
    if (!result.ok) setError(result.message)
    else onClose()
  }

  if (!agents.length) {
    return (
      <div className="rounded-xl border border-line bg-surface p-3 text-[12.5px] text-ink-secondary">
        {desktopCopy('任务需要本机的 Kiro CLI 或 Claude Code。先在「新建 Bot」里接入一个。', 'Tasks need a local Kiro CLI or Claude Code. Add one with New bot first.')}
        <button type="button" onClick={onClose} className="ml-2 text-accent-600 hover:underline">{desktopCopy('关闭', 'Close')}</button>
      </div>
    )
  }
  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="grid grid-cols-[72px_1fr] items-center gap-x-2 gap-y-2 text-[12px] text-ink-secondary">
        <span>{desktopCopy('Agent', 'Agent')}</span>
        <select value={sourceBotId} onChange={(e) => setSourceBotId(e.target.value)} className={field}>
          {agents.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <span>{desktopCopy('任务', 'Task')}</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} autoFocus placeholder={desktopCopy('一句话说清要做什么', 'What to do, in one line')} className={field} />
        <span>{desktopCopy('仓库', 'Repository')}</span>
        <input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder={desktopCopy('仓库里任意目录；留空用这个 Agent 的工作目录', 'Any folder in the repo; empty = the agent’s working directory')} className={field} />
      </div>
      <textarea
        value={first}
        onChange={(e) => setFirst(e.target.value)}
        rows={3}
        placeholder={desktopCopy('交代给 Agent 的第一条消息（留空就用任务名）', 'First message to the agent (empty = the task name)')}
        className="w-full resize-none rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:border-accent-400 focus:outline-none"
      />
      <p className="text-[11px] text-ink-muted">
        {desktopCopy('会从仓库当前分支新建一个任务分支和独立工作树（放在 ~/Link/worktrees），Agent 只能改工作树里的文件。主目录里没提交的改动不会带过去。',
          'Creates a task branch and its own worktree (in ~/Link/worktrees) from the repo’s current branch. The agent may only edit files in the worktree. Uncommitted changes in the main checkout are not carried over.')}
      </p>
      {error && <p className="text-[11.5px] text-status-error-ink">{error}</p>}
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="secondary" type="button" onClick={onClose}>{desktopCopy('取消', 'Cancel')}</Button>
        <Button size="sm" variant="primary" type="submit" disabled={busy || !title.trim() || !sourceBotId}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} {desktopCopy('新建任务', 'Create task')}
        </Button>
      </div>
    </form>
  )
}

function ColumnView({ column, tasks }: { column: (typeof COLUMNS)[number]; tasks: LinkTask[] }) {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col rounded-2xl bg-sunken/60 p-2">
      <header className="flex items-baseline gap-1.5 px-1.5 pb-2">
        <h3 className="text-[12.5px] font-semibold text-ink">{column.label()}</h3>
        <span className="text-[11px] text-ink-muted">{tasks.length || ''}</span>
        <span className="ml-auto truncate text-[11px] text-ink-muted">{column.hint()}</span>
      </header>
      <ul className="flex min-h-0 flex-col gap-2 overflow-y-auto">
        {tasks.map((t) => <TaskCard key={t.id} task={t} />)}
      </ul>
    </section>
  )
}

/** Cards placed by their live column; a card's column is computed in the same way as inside it. */
function Board({ tasks }: { tasks: LinkTask[] }) {
  const messages = useBotStore((s) => s.messages)
  const typing = useBotStore((s) => s.typing)
  const grouped = useMemo(() => {
    const by: Record<TaskColumn, LinkTask[]> = { todo: [], doing: [], review: [], done: [] }
    for (const task of tasks) {
      const list = messages[task.botId] ?? []
      const last = list[list.length - 1]
      by[taskColumn(task, { hasUserMessage: list.some((m) => m.role === 'user'), agentBusy: Boolean(typing[task.botId]), hasReply: Boolean(last && last.role !== 'user') })].push(task)
    }
    by.done = by.done.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 12)
    return by
  }, [tasks, messages, typing])
  return (
    <div className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto px-4 pb-4">
      {COLUMNS.map((c) => <ColumnView key={c.id} column={c} tasks={grouped[c.id]} />)}
    </div>
  )
}

/** Task board: each task is a Kiro / Claude chat in its own git worktree. */
export function TasksBoard() {
  const tasks = useTasks((s) => s.tasks)
  const [adding, setAdding] = useState(false)
  const active = tasks.filter((t) => t.state !== 'closed').length
  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="drag flex items-center gap-2 px-5 pt-4 pb-3">
        <h2 className="text-[15px] font-semibold text-ink">{desktopCopy('任务看板', 'Task board')}</h2>
        <span className="text-[12px] text-ink-muted">
          {desktopCopy('进行中 {0}/{1}', 'Active {0}/{1}', [String(active), String(TASK_ACTIVE_LIMIT)])}
        </span>
        <div className="no-drag ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="primary" disabled={active >= TASK_ACTIVE_LIMIT} onClick={() => setAdding(true)}>
            <Plus className="size-3.5" /> {desktopCopy('新建任务', 'New task')}
          </Button>
          <button type="button" onClick={closeTaskBoard} aria-label={desktopCopy('关闭看板', 'Close board')} className="press-icon grid size-8 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink">
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      {adding && (
        <div className="mx-auto mb-3 w-full max-w-[560px] px-4">
          <NewTaskForm onClose={() => setAdding(false)} />
        </div>
      )}
      {tasks.length === 0 && !adding ? (
        <div className="mx-auto mt-16 max-w-[460px] px-6 text-center text-[13px] leading-6 text-ink-secondary">
          {desktopCopy('每个任务是一次独立的 Kiro / Claude 对话，在自己的 Git 工作树和分支上改代码，几个任务可以同时改同一个仓库，互不干扰。做完点「完成并合并」，改动合回原分支，工作树自动清理。',
            'Each task is its own Kiro / Claude chat working in its own git worktree and branch, so several tasks can change one repository at once. When it is done, Finish & merge brings the changes back and cleans up.')}
        </div>
      ) : (
        <Board tasks={tasks} />
      )}
    </div>
  )
}
