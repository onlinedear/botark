/**
 * Renderer side of task worktrees (main: src/main/tasks). A task is a coding-agent chat
 * of its own: the main process creates the branch, worktree and ACP account; here we add
 * the bot for it (group "任务"), send the first message, and clean up when it ends.
 */
import { create } from 'zustand'
import type { CreateTaskRequest, LinkTask, TaskResult, TaskStats } from '@shared/tasks'
import { getBridge } from '@/lib/bridge'
import { useBotStore } from './botStore'

interface TaskState {
  tasks: LinkTask[]
  boardOpen: boolean
  stats: Record<string, TaskStats | { error: string } | undefined>
}

export const TASK_GROUP_NAME = '任务'

export const useTasks = create<TaskState>(() => ({ tasks: [], boardOpen: false, stats: {} }))

export function openTaskBoard(): void {
  const bot = useBotStore.getState()
  if (bot.canvasOpen) bot.closeCanvas()
  useTasks.setState({ boardOpen: true })
}

export function closeTaskBoard(): void {
  useTasks.setState({ boardOpen: false })
}

export async function refreshTaskStats(taskId: string): Promise<void> {
  const bridge = getBridge()?.tasks
  if (!bridge) return
  const result = await bridge.stats(taskId).catch((error: unknown): TaskResult<TaskStats> => ({
    ok: false, code: 'git-failed', message: error instanceof Error ? error.message : String(error)
  }))
  useTasks.setState((s) => ({ stats: { ...s.stats, [taskId]: result.ok ? result.value : { error: result.message } } }))
}

/** Create the task, its bot, and send the first message if there is one. */
export async function createTask(request: CreateTaskRequest & { firstMessage?: string }): Promise<TaskResult<LinkTask>> {
  const bridge = getBridge()?.tasks
  if (!bridge) return { ok: false, code: 'invalid', message: '任务功能不可用' }
  const result = await bridge.create(request)
  if (!result.ok) return result
  const task = result.value
  const store = useBotStore.getState()
  const group = store.groups.find((g) => g.name === TASK_GROUP_NAME)
  store.addBot({
    id: task.botId,
    platformId: task.presetId as Parameters<typeof store.addBot>[0]['platformId'],
    name: task.title,
    description: `${task.repoName} · ${task.branch}`,
    group: group ? { kind: 'existing', groupId: group.id } : { kind: 'new', name: TASK_GROUP_NAME },
    accounts: [{ key: task.accountId, accountId: task.accountId, displayName: task.title, handle: task.worktreePath }],
    background: true
  })
  const first = request.firstMessage?.trim()
  if (first) void useBotStore.getState().sendMessage(task.botId, first).catch(() => undefined)
  useTasks.setState((s) => ({ tasks: [...s.tasks.filter((t) => t.id !== task.id), task] }))
  return result
}

async function endTask(taskId: string, how: 'finish' | 'discard'): Promise<TaskResult<LinkTask>> {
  const bridge = getBridge()?.tasks
  if (!bridge) return { ok: false, code: 'invalid', message: '任务功能不可用' }
  const result = await (how === 'finish' ? bridge.finish(taskId) : bridge.discard(taskId))
  if (result.ok) {
    // The task's agent account is gone; remove its bot. Removing it moves the chat
    // selection, which must not close the board the user is looking at.
    keepBoardOpen = true
    try {
      await useBotStore.getState().removeBot(result.value.botId).catch(() => undefined)
    } finally {
      keepBoardOpen = false
    }
    useTasks.setState((s) => {
      const { [taskId]: _gone, ...stats } = s.stats
      return { stats, tasks: s.tasks.map((t) => (t.id === taskId ? result.value : t)) }
    })
  }
  return result
}

export const finishTask = (taskId: string) => endTask(taskId, 'finish')
export const discardTask = (taskId: string) => endTask(taskId, 'discard')

let started = false
let keepBoardOpen = false
export function startTaskSync(): () => void {
  const bridge = getBridge()?.tasks
  if (!bridge || started) return () => undefined
  started = true
  void bridge.list().then((tasks) => {
    useTasks.setState({ tasks })
    for (const task of tasks) if (task.state !== 'closed') void refreshTaskStats(task.id)
  }).catch(() => undefined)
  const off = bridge.onChanged((tasks) => useTasks.setState({ tasks }))
  // A task's agent finished a turn: re-read its diff, also when the board is closed
  // (the phone shows these numbers too).
  const unsubTurns = useBotStore.subscribe((s, prev) => {
    if (s.typing === prev.typing) return
    for (const task of useTasks.getState().tasks) {
      if (task.state !== 'closed' && prev.typing[task.botId] && !s.typing[task.botId]) void refreshTaskStats(task.id)
    }
  })
  // Opening a chat (or the workspace canvas) leaves the board.
  const unsub = useBotStore.subscribe((s, prev) => {
    if (useTasks.getState().boardOpen && !keepBoardOpen && (s.selectedBotId !== prev.selectedBotId || (s.canvasOpen && !prev.canvasOpen) || (s.settingsOpen && !prev.settingsOpen))) {
      closeTaskBoard()
    }
  })
  return () => {
    started = false
    off()
    unsub()
    unsubTurns()
  }
}
