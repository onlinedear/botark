import { describe, expect, it } from 'vitest'
import type { LinkTask } from '@shared/tasks'
import { buildMobileTasks } from './mobileSnapshotBuilder'

const task = (id: string, extra: Partial<LinkTask> = {}): LinkTask => ({
  id, title: id, botId: `bot_${id}`, accountId: `acc_${id}`, sourceAccountId: 'src', presetId: 'kiro', repoRoot: '/r', repoName: 'r',
  baseBranch: 'main', branch: `task/kiro/${id}`, worktreePath: `/w/${id}`, state: 'ready', createdAt: 1, updatedAt: 1, ...extra
})

describe('buildMobileTasks', () => {
  it('derives the board column, approval flag and stats', () => {
    const rows = buildMobileTasks(
      [task('a'), task('b', { updatedAt: 5 }), task('c', { state: 'closed', outcome: 'merged', closedAt: 9 })],
      { b: { ahead: 2, behind: 0, added: 10, removed: 3, files: 2, dirty: ['x.ts'] } },
      {
        messages: { bot_b: [{ id: 'm', botId: 'bot_b', accountId: 'acc_b', role: 'user', text: 'go', createdAt: 1 }] },
        typing: { bot_b: true },
        accounts: { acc_b: { status: 'attention' } as never }
      }
    )
    expect(rows.map((r) => [r.id, r.column])).toEqual([['b', 'doing'], ['a', 'todo'], ['c', 'done']])
    expect(rows[0]).toMatchObject({ needsApproval: true, stats: { ahead: 2, added: 10, removed: 3, files: 2, uncommitted: 1 } })
    expect(rows[2]).toMatchObject({ outcome: 'merged', closedAt: 9 })
    expect(rows[2].needsApproval).toBeUndefined()
  })
})
