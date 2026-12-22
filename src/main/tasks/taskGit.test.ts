import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addWorktree, branchExists, currentBranch, deleteBranch, dirtyFiles, mergeInto, removeWorktree, repoRootOf, taskStats } from './taskGit'

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'link-task-git-'))
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir })
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 't@example.com')
  run('config', 'user.name', 'T')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  run('add', '.')
  run('commit', '-q', '-m', 'init')
  return dir
}
const commit = (cwd: string, file: string, text: string, msg: string) => {
  writeFileSync(join(cwd, file), text)
  execFileSync('git', ['add', '.'], { cwd })
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd })
}

describe('task git', () => {
  it('creates a worktree, counts changes and merges back', async () => {
    const root = repo()
    expect(await repoRootOf(join(root))).toMatch(/link-task-git-/)
    expect(await currentBranch(root)).toBe('main')
    const wt = join(mkdtempSync(join(tmpdir(), 'link-wt-')), 'w1')
    await addWorktree(root, wt, 'task/kiro/abc123', 'main')
    expect(await branchExists(root, 'task/kiro/abc123')).toBe(true)

    commit(wt, 'a.txt', 'one\nTWO\nthree\n', 'edit a')
    writeFileSync(join(wt, 'b.txt'), 'new\n')
    let stats = await taskStats(root, wt, 'main', 'task/kiro/abc123')
    expect(stats).toMatchObject({ ahead: 1, behind: 0, dirty: ['b.txt'] })
    expect(stats.added).toBeGreaterThanOrEqual(2)
    expect(await dirtyFiles(wt)).toEqual(['b.txt'])

    commit(wt, 'b.txt', 'new\n', 'add b')
    stats = await taskStats(root, wt, 'main', 'task/kiro/abc123')
    expect(stats.ahead).toBe(2)
    expect(stats.dirty).toEqual([])

    expect(await mergeInto(root, 'task/kiro/abc123', 'Merge task')).toEqual({ ok: true })
    expect(existsSync(join(root, 'b.txt'))).toBe(true)
    await removeWorktree(root, wt, false)
    await deleteBranch(root, 'task/kiro/abc123', false)
    expect(existsSync(wt)).toBe(false)
    expect(await branchExists(root, 'task/kiro/abc123')).toBe(false)
  })

  it('reports conflicts and leaves the main checkout clean', async () => {
    const root = repo()
    const wt = join(mkdtempSync(join(tmpdir(), 'link-wt-')), 'w2')
    await addWorktree(root, wt, 'task/x/def456', 'main')
    commit(wt, 'a.txt', 'one\ntask\n', 'task edit')
    commit(root, 'a.txt', 'one\nmain\n', 'main edit')
    expect((await taskStats(root, wt, 'main', 'task/x/def456')).behind).toBe(1)
    const result = await mergeInto(root, 'task/x/def456', 'Merge task')
    expect(result).toMatchObject({ ok: false, files: ['a.txt'] })
    expect(await dirtyFiles(root)).toEqual([])
    await removeWorktree(root, wt, true)
    await deleteBranch(root, 'task/x/def456', true)
  })

  it('is undefined outside a repository', async () => {
    expect(await repoRootOf(mkdtempSync(join(tmpdir(), 'link-norepo-')))).toBeUndefined()
  })
})
