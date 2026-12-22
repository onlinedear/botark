/**
 * The git commands tasks need. Always `execFile` with an argument array (never a shell),
 * with a timeout and no pager or prompts.
 */
import { execFile } from 'node:child_process'
import { parsePorcelain, parseShortstat, type TaskStats } from '@shared/tasks'

const GIT_TIMEOUT_MS = 60_000

export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message)
  }
}

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' }
      },
      (error, stdout, stderr) => {
        if (error) reject(new GitError(`git ${args[0]} failed: ${(stderr || error.message).trim().split('\n').slice(-3).join(' ')}`, String(stderr)))
        else resolve(String(stdout))
      }
    )
  })
}

export async function repoRootOf(dir: string): Promise<string | undefined> {
  try {
    return (await git(dir, ['rev-parse', '--show-toplevel'])).trim() || undefined
  } catch {
    return undefined
  }
}

/** Current branch name, or undefined on a detached HEAD. */
export async function currentBranch(dir: string): Promise<string | undefined> {
  try {
    const name = (await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim()
    return name || undefined
  } catch {
    return undefined
  }
}

export async function dirtyFiles(dir: string): Promise<string[]> {
  return parsePorcelain(await git(dir, ['status', '--porcelain', '--untracked-files=all']))
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

export async function addWorktree(repo: string, path: string, branch: string, base: string): Promise<void> {
  await git(repo, ['worktree', 'add', '-b', branch, path, base])
}

export async function removeWorktree(repo: string, path: string, force: boolean): Promise<void> {
  await git(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), path])
}

export async function deleteBranch(repo: string, branch: string, force: boolean): Promise<void> {
  await git(repo, ['branch', force ? '-D' : '-d', branch])
}

export async function taskStats(repo: string, worktree: string, base: string, branch: string): Promise<TaskStats> {
  const count = async (range: string) => Number((await git(repo, ['rev-list', '--count', range])).trim()) || 0
  const [ahead, behind, committed, dirty] = await Promise.all([
    count(`${base}..${branch}`),
    count(`${branch}..${base}`),
    // Worktree against the merge base: committed and uncommitted changes of the task.
    git(worktree, ['diff', '--shortstat', `${base}...HEAD`]).then(parseShortstat),
    dirtyFiles(worktree)
  ])
  const pending = parseShortstat(await git(worktree, ['diff', '--shortstat', 'HEAD']))
  return {
    ahead,
    behind,
    files: committed.files + pending.files,
    added: committed.added + pending.added,
    removed: committed.removed + pending.removed,
    dirty
  }
}

/** Merge `branch` into the branch checked out at `repo`. Returns the conflicted files on failure (merge aborted). */
export async function mergeInto(repo: string, branch: string, message: string): Promise<{ ok: true } | { ok: false; files: string[]; detail: string }> {
  try {
    await git(repo, ['merge', '--no-ff', '--no-edit', '-m', message, branch])
    return { ok: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    let files: string[] = []
    try {
      files = (await git(repo, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)
    } catch {
      /* best effort */
    }
    try {
      await git(repo, ['merge', '--abort'])
    } catch {
      /* nothing to abort */
    }
    return { ok: false, files, detail }
  }
}
