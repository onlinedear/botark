/**
 * Task worktrees: each task is one coding-agent chat (Kiro CLI / Claude Code) working in its
 * own git worktree on its own branch, so several tasks can change one repository at once.
 * Plan: docs/plans/task-worktrees-kanban.md. Worktree state machine and branch naming adapted
 * from Archipelago's task-workdir-core.ts (Apache-2.0, https://github.com/xianglifei/archipelago-app).
 *
 * Pure: no Electron, no IO, so it is unit-tested directly.
 */

export const TASK_CHANNELS = {
  list: 'link:tasks:list',
  create: 'link:tasks:create',
  stats: 'link:tasks:stats',
  finish: 'link:tasks:finish',
  discard: 'link:tasks:discard',
  changed: 'link:tasks:changed'
} as const

/** none -> preparing -> ready <-> finalizing -> closing -> closed; error from any middle state. */
export type WorktreeState = 'none' | 'preparing' | 'ready' | 'finalizing' | 'closing' | 'closed' | 'error'

const TRANSITIONS: Record<WorktreeState, readonly WorktreeState[]> = {
  none: ['preparing', 'closed'],
  preparing: ['ready', 'error'],
  ready: ['finalizing', 'closing', 'error'],
  finalizing: ['ready', 'closing', 'error'],
  closing: ['closed', 'error'],
  closed: [],
  error: ['ready', 'closing', 'closed']
}

export function canTransition(from: WorktreeState, to: WorktreeState): boolean {
  return TRANSITIONS[from].includes(to)
}

/** How the task ended, for the Done column. */
export type TaskOutcome = 'merged' | 'discarded'

export interface LinkTask {
  id: string
  title: string
  /** The bot this task runs in (created for the task). */
  botId: string
  /** ACP account of that bot; its working directory is the worktree. */
  accountId: string
  /** Account the task was started from (its agent, model and access settings were copied). */
  sourceAccountId: string
  presetId: string
  repoRoot: string
  repoName: string
  baseBranch: string
  branch: string
  worktreePath: string
  state: WorktreeState
  outcome?: TaskOutcome
  /** Plain-language reason, e.g. a merge conflict and its files. */
  error?: string
  createdAt: number
  updatedAt: number
  closedAt?: number
}

export interface TaskStats {
  /** Commits on the task branch that the base does not have. */
  ahead: number
  /** Commits on the base since the task started (a merge may conflict). */
  behind: number
  /** Lines changed on the branch vs the base, committed and not. */
  added: number
  removed: number
  files: number
  /** Uncommitted changes in the worktree (finishing asks the agent to commit first). */
  dirty: string[]
}

export interface CreateTaskRequest {
  sourceAccountId: string
  /** Any directory inside the repository. */
  repoPath: string
  title: string
}

export type TaskResult<T> = { ok: true; value: T } | { ok: false; code: TaskErrorCode; message: string; files?: string[] }

export type TaskErrorCode =
  | 'not-a-repo'
  | 'no-branch'
  | 'source-missing'
  | 'not-coding-agent'
  | 'invalid'
  | 'limit'
  | 'git-failed'
  | 'worktree-dirty'
  | 'base-moved'
  | 'repo-dirty'
  | 'conflict'
  | 'missing'

export interface TaskBridge {
  list(): Promise<LinkTask[]>
  create(request: CreateTaskRequest): Promise<TaskResult<LinkTask>>
  stats(taskId: string): Promise<TaskResult<TaskStats>>
  /** Merge the branch into its base branch in the main checkout, then remove the worktree. */
  finish(taskId: string): Promise<TaskResult<LinkTask>>
  /** Remove the worktree and branch without merging. */
  discard(taskId: string): Promise<TaskResult<LinkTask>>
  onChanged(listener: (tasks: LinkTask[]) => void): () => void
}

/** Active tasks at once; each has its own agent process. */
export const TASK_ACTIVE_LIMIT = 4

/**
 * Turn a name into one git ref segment: letters (any script), digits, `-` `_` `.` only,
 * no leading/trailing dots or dashes, no `..`, at most 24 characters.
 */
export function sanitizeBranchSegment(name: string): string {
  const cleaned = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s/\\:~^?*[\]@{}'"`<>|]+/gu, '-')
    // eslint-disable-next-line no-control-regex -- control characters are what gets removed
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  const short = [...cleaned].slice(0, 24).join('').replace(/[.-]+$/g, '')
  return short.endsWith('.lock') ? short.slice(0, -5) : short
}

/** `task/<agent>/<id6>`; falls back to `task/<id6>` when the name cleans to nothing. */
export function taskBranchName(agentName: string, taskId: string): string {
  const id6 = taskId.replace(/[^A-Za-z0-9]/g, '').slice(-6).toLowerCase() || 'task'
  const segment = sanitizeBranchSegment(agentName)
  return segment ? `task/${segment}/${id6}` : `task/${id6}`
}

/** Board column, from the worktree state and what the agent is doing. */
export type TaskColumn = 'todo' | 'doing' | 'review' | 'done'

export function taskColumn(
  task: Pick<LinkTask, 'state'>,
  live: { hasUserMessage: boolean; agentBusy: boolean; hasReply: boolean }
): TaskColumn {
  if (task.state === 'closed') return 'done'
  if (!live.hasUserMessage) return 'todo'
  if (live.agentBusy || !live.hasReply) return 'doing'
  return 'review'
}

/** Parse `git diff --shortstat` ("3 files changed, 10 insertions(+), 2 deletions(-)"). */
export function parseShortstat(text: string): { files: number; added: number; removed: number } {
  const num = (re: RegExp) => Number(re.exec(text)?.[1] ?? 0)
  return { files: num(/(\d+) files? changed/), added: num(/(\d+) insertions?\(\+\)/), removed: num(/(\d+) deletions?\(-\)/) }
}

/** Files from `git status --porcelain` (v1), renames reported as the new path. */
export function parsePorcelain(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.length > 3)
    .map((line) => {
      const path = line.slice(3)
      const arrow = path.indexOf(' -> ')
      return arrow >= 0 ? path.slice(arrow + 4) : path
    })
}

/** Is `target` inside `root`? Both absolute, already resolved; plain string logic for both platforms. */
export function isInsideDir(root: string, target: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const r = norm(root)
  const t = norm(target)
  return t === r || t.startsWith(`${r}/`)
}
