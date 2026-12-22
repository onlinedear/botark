/**
 * Task worktrees in the main process: create a branch + worktree and the task's own ACP
 * account, report stats, merge back on Finish, and clean up. Tasks are stored in
 * userData/link-tasks.json. Plan: docs/plans/task-worktrees-kanban.md.
 */
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createId } from '@shared/id'
import {
  canTransition,
  TASK_ACTIVE_LIMIT,
  TASK_CHANNELS,
  taskBranchName,
  type CreateTaskRequest,
  type LinkTask,
  type TaskResult,
  type TaskStats,
  type WorktreeState
} from '@shared/tasks'
import { createTaskAccount, isAcpAccountBusy, removeTaskAccount } from '../acp/acpIpc'
import { getAcpAccount } from '../acp/acpStore'
import { getAcpPreset } from '../acp/acpPresets'
import { writeJsonAtomic } from '../jsonFile'
import {
  addWorktree,
  branchExists,
  currentBranch,
  deleteBranch,
  dirtyFiles,
  GitError,
  mergeInto,
  removeWorktree,
  repoRootOf,
  taskStats
} from './taskGit'

const MAX_TITLE = 120
let tasks: LinkTask[] | undefined

function storePath(): string {
  return join(app.getPath('userData'), 'link-tasks.json')
}

function load(): LinkTask[] {
  if (tasks) return tasks
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as unknown
    tasks = Array.isArray(raw) ? (raw as LinkTask[]).filter((t) => t && typeof t.id === 'string' && typeof t.worktreePath === 'string') : []
  } catch {
    tasks = []
  }
  return tasks
}

function save(): void {
  writeJsonAtomic(storePath(), load(), 0o600)
  const list = load()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(TASK_CHANNELS.changed, list)
  }
}

function setState(task: LinkTask, state: WorktreeState, patch: Partial<LinkTask> = {}): LinkTask {
  if (task.state !== state && !canTransition(task.state, state)) {
    throw new Error(`Task ${task.id}: ${task.state} -> ${state} is not allowed`)
  }
  Object.assign(task, patch, { state, updatedAt: Date.now() })
  if (state !== 'error') delete task.error
  save()
  return task
}

/** Worktrees live outside the repository: ~/Link/worktrees/<repo>/<id>. */
export function worktreeRoot(): string {
  return join(homedir(), 'Link', 'worktrees')
}

function fail<T>(code: Extract<TaskResult<T>, { ok: false }>['code'], message: string, files?: string[]): TaskResult<T> {
  return { ok: false, code, message, ...(files?.length ? { files } : {}) }
}

async function create(req: CreateTaskRequest): Promise<TaskResult<LinkTask>> {
  const title = typeof req.title === 'string' ? req.title.trim().slice(0, MAX_TITLE) : ''
  if (!title) return fail('invalid', '请给任务起个名字')
  if (load().filter((t) => t.state !== 'closed').length >= TASK_ACTIVE_LIMIT) {
    return fail('limit', `最多同时进行 ${TASK_ACTIVE_LIMIT} 个任务，先完成或放弃一个`)
  }
  const source = getAcpAccount(String(req.sourceAccountId ?? ''))
  if (!source) return fail('source-missing', '找不到要用的 Agent 账号')
  if (getAcpPreset(source.presetId).sessionMcp === false || source.gatewayUrl) {
    return fail('not-coding-agent', '任务只支持本机的 Kiro CLI 和 Claude Code')
  }
  const dir = typeof req.repoPath === 'string' && req.repoPath.trim() ? resolve(req.repoPath.trim().replace(/^~(?=\/|$)/, homedir())) : source.cwd
  if (!existsSync(dir)) return fail('not-a-repo', `目录不存在：${dir}`)
  const repoRoot = await repoRootOf(dir)
  if (!repoRoot) return fail('not-a-repo', `${dir} 不在 Git 仓库里`)
  const baseBranch = await currentBranch(repoRoot)
  if (!baseBranch) return fail('no-branch', '主目录现在不在任何分支上（detached HEAD），请先切到一个分支')
  const id = createId('task')
  const repoName = basename(repoRoot)
  const label = getAcpPreset(source.presetId).label
  let branch = taskBranchName(label, id)
  for (let n = 2; await branchExists(repoRoot, branch); n++) branch = `${taskBranchName(label, id)}-${n}`
  const worktreePath = join(worktreeRoot(), repoName, id.slice(-8))
  const now = Date.now()
  const task: LinkTask = {
    id,
    title,
    botId: `bot_${id}`,
    accountId: `acc_${id}`,
    sourceAccountId: source.accountId,
    presetId: source.presetId,
    repoRoot,
    repoName,
    baseBranch,
    branch,
    worktreePath,
    state: 'none',
    createdAt: now,
    updatedAt: now
  }
  load().push(task)
  setState(task, 'preparing')
  try {
    mkdirSync(join(worktreeRoot(), repoName), { recursive: true })
    await addWorktree(repoRoot, worktreePath, branch, baseBranch)
  } catch (error) {
    setState(task, 'error', { error: error instanceof Error ? error.message : String(error) })
    return fail('git-failed', task.error ?? 'git worktree add failed')
  }
  if (!createTaskAccount(source.accountId, task.accountId, worktreePath, id, `${label} · ${title}`)) {
    await removeWorktree(repoRoot, worktreePath, true).catch(() => undefined)
    await deleteBranch(repoRoot, branch, true).catch(() => undefined)
    setState(task, 'error', { error: '无法为任务创建 Agent 账号' })
    return fail('source-missing', task.error!)
  }
  return { ok: true, value: setState(task, 'ready') }
}

function find(taskId: unknown): LinkTask | undefined {
  return load().find((t) => t.id === taskId)
}

async function stats(taskId: string): Promise<TaskResult<TaskStats>> {
  const task = find(taskId)
  if (!task) return fail('missing', '任务不存在')
  if (task.state === 'closed' || !existsSync(task.worktreePath)) return fail('missing', '工作树已经清理')
  try {
    return { ok: true, value: await taskStats(task.repoRoot, task.worktreePath, task.baseBranch, task.branch) }
  } catch (error) {
    return fail('git-failed', error instanceof Error ? error.message : String(error))
  }
}

async function cleanup(task: LinkTask, force: boolean): Promise<void> {
  removeTaskAccount(task.accountId)
  if (existsSync(task.worktreePath)) await removeWorktree(task.repoRoot, task.worktreePath, force)
  if (await branchExists(task.repoRoot, task.branch)) await deleteBranch(task.repoRoot, task.branch, force)
}

/**
 * Finish = merge into the base branch in the main checkout, then remove worktree, branch
 * and the task's agent account. Stops (state unchanged) when: the agent is mid-turn, the
 * worktree has uncommitted changes, the main checkout is on another branch or dirty.
 * A conflict aborts the merge and keeps the worktree, so nothing is lost.
 */
async function finish(taskId: string): Promise<TaskResult<LinkTask>> {
  const task = find(taskId)
  if (!task) return fail('missing', '任务不存在')
  if (task.state !== 'ready' && task.state !== 'error') return fail('invalid', '这个任务现在不能完成')
  if (isAcpAccountBusy(task.accountId)) return fail('invalid', 'Agent 还在干活，等它这一轮结束再完成')
  try {
    const dirty = await dirtyFiles(task.worktreePath)
    if (dirty.length) return fail('worktree-dirty', '任务工作树里还有没提交的改动，请先让 Agent 提交', dirty)
    const onBranch = await currentBranch(task.repoRoot)
    if (onBranch !== task.baseBranch) {
      return fail('base-moved', `主目录现在在 ${onBranch ?? '（无分支）'} 上，不是任务的基础分支 ${task.baseBranch}。请先切回 ${task.baseBranch}`)
    }
    const repoDirty = await dirtyFiles(task.repoRoot)
    if (repoDirty.length) return fail('repo-dirty', '主目录有没提交的改动，合并前请先提交或暂存', repoDirty)
    setState(task, 'finalizing')
    const merged = await mergeInto(task.repoRoot, task.branch, `Merge task: ${task.title}`)
    if (!merged.ok) {
      setState(task, 'error', { error: merged.files.length ? `合并冲突：${merged.files.join('、')}` : merged.detail })
      return fail('conflict', task.error!, merged.files)
    }
    setState(task, 'closing')
    await cleanup(task, false)
    return { ok: true, value: setState(task, 'closed', { outcome: 'merged', closedAt: Date.now() }) }
  } catch (error) {
    const message = error instanceof GitError || error instanceof Error ? error.message : String(error)
    // setState mutates the task, so read the state afresh (TS still has the earlier narrowing).
    const now = task.state as WorktreeState
    if (now === 'finalizing' || now === 'closing') setState(task, 'error', { error: message })
    return fail('git-failed', message)
  }
}

async function discard(taskId: string): Promise<TaskResult<LinkTask>> {
  const task = find(taskId)
  if (!task) return fail('missing', '任务不存在')
  if (task.state === 'closed') return { ok: true, value: task }
  try {
    if (task.state !== 'error' && task.state !== 'closing') setState(task, 'closing')
    await cleanup(task, true)
    return { ok: true, value: setState(task, 'closed', { outcome: 'discarded', closedAt: Date.now() }) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    setState(task, 'error', { error: message })
    return fail('git-failed', message)
  }
}

export function registerTaskIpc(getWindow: () => BrowserWindow | null): void {
  const trusted = (event: IpcMainInvokeEvent) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) throw new Error('Untrusted sender')
  }
  ipcMain.handle(TASK_CHANNELS.list, (event) => { trusted(event); return load() })
  ipcMain.handle(TASK_CHANNELS.create, (event, req: CreateTaskRequest) => { trusted(event); return create(req ?? ({} as CreateTaskRequest)) })
  ipcMain.handle(TASK_CHANNELS.stats, (event, id: string) => { trusted(event); return stats(String(id)) })
  ipcMain.handle(TASK_CHANNELS.finish, (event, id: string) => { trusted(event); return finish(String(id)) })
  ipcMain.handle(TASK_CHANNELS.discard, (event, id: string) => { trusted(event); return discard(String(id)) })
}
