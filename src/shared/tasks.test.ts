import { describe, expect, it } from 'vitest'
import { canTransition, isInsideDir, parsePorcelain, parseShortstat, sanitizeBranchSegment, taskBranchName, taskColumn } from './tasks'

describe('task core', () => {
  it('allows only the worktree state machine moves', () => {
    expect(canTransition('none', 'preparing')).toBe(true)
    expect(canTransition('preparing', 'ready')).toBe(true)
    expect(canTransition('ready', 'finalizing')).toBe(true)
    expect(canTransition('finalizing', 'ready')).toBe(true)
    expect(canTransition('finalizing', 'closing')).toBe(true)
    expect(canTransition('closing', 'closed')).toBe(true)
    expect(canTransition('error', 'closed')).toBe(true)
    expect(canTransition('ready', 'closed')).toBe(false)
    expect(canTransition('closed', 'ready')).toBe(false)
    expect(canTransition('none', 'ready')).toBe(false)
  })

  it('names branches task/<agent>/<id6> with git-safe segments', () => {
    expect(taskBranchName('Kiro CLI', 'task_mxyz1abc23')).toBe('task/kiro-cli/1abc23')
    expect(taskBranchName('Kiro CLI', 'task_mxyz1abc23')).toMatch(/^task\/kiro-cli\/[a-z0-9]{6}$/)
    expect(sanitizeBranchSegment('  ../Claude Code: v2.lock ')).toBe('claude-code-v2')
    expect(sanitizeBranchSegment('a..b~c^d')).toBe('a.b-c-d')
    expect(sanitizeBranchSegment('克洛伊 助手')).toBe('克洛伊-助手')
    expect(taskBranchName('///', 'task_abcdef')).toBe('task/abcdef')
    expect(sanitizeBranchSegment('x'.repeat(40))).toHaveLength(24)
  })

  it('places a card by what the agent is doing', () => {
    const open = { state: 'ready' as const }
    expect(taskColumn(open, { hasUserMessage: false, agentBusy: false, hasReply: false })).toBe('todo')
    expect(taskColumn(open, { hasUserMessage: true, agentBusy: true, hasReply: false })).toBe('doing')
    expect(taskColumn(open, { hasUserMessage: true, agentBusy: false, hasReply: false })).toBe('doing')
    expect(taskColumn(open, { hasUserMessage: true, agentBusy: false, hasReply: true })).toBe('review')
    expect(taskColumn({ state: 'closed' }, { hasUserMessage: true, agentBusy: true, hasReply: true })).toBe('done')
  })

  it('parses git output', () => {
    expect(parseShortstat(' 3 files changed, 10 insertions(+), 2 deletions(-)\n')).toEqual({ files: 3, added: 10, removed: 2 })
    expect(parseShortstat(' 1 file changed, 1 insertion(+)')).toEqual({ files: 1, added: 1, removed: 0 })
    expect(parseShortstat('')).toEqual({ files: 0, added: 0, removed: 0 })
    expect(parsePorcelain(' M src/a.ts\n?? new.txt\nR  old.ts -> renamed.ts\n')).toEqual(['src/a.ts', 'new.txt', 'renamed.ts'])
  })

  it('checks paths against the write fence', () => {
    expect(isInsideDir('/w/repo', '/w/repo/src/a.ts')).toBe(true)
    expect(isInsideDir('/w/repo/', '/w/repo')).toBe(true)
    expect(isInsideDir('/w/repo', '/w/repo2/a.ts')).toBe(false)
    expect(isInsideDir('/w/repo', '/etc/hosts')).toBe(false)
  })
})
