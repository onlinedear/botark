import { describe, expect, it } from 'vitest'
import { collectTurnFiles, countLineChanges, fileChangeFromDiff, mergeToolFiles, sumTurnFiles } from './turnFiles'

describe('turn files', () => {
  it('counts added and removed lines like git does for simple edits', () => {
    expect(countLineChanges('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ added: 1, removed: 1 })
    expect(countLineChanges('a\nb\n', 'a\nb\nc\nd\n')).toEqual({ added: 2, removed: 0 })
    expect(countLineChanges('a\nb\nc\n', 'a\n')).toEqual({ added: 0, removed: 2 })
    expect(countLineChanges('', 'x\ny')).toEqual({ added: 2, removed: 0 })
    expect(countLineChanges('same\n', 'same\n')).toEqual({ added: 0, removed: 0 })
    // CRLF vs LF is not a change of every line.
    expect(countLineChanges('a\r\nb\r\n', 'a\nb\n')).toEqual({ added: 0, removed: 0 })
    // Moving a line = one removal and one addition.
    expect(countLineChanges('1\n2\n3\n4\n', '2\n3\n4\n1\n')).toEqual({ added: 1, removed: 1 })
  })

  it('stays fast and sane on large, completely different files', () => {
    const a = Array.from({ length: 20_000 }, (_, i) => `old ${i}`).join('\n')
    const b = Array.from({ length: 20_000 }, (_, i) => `new ${i}`).join('\n')
    const started = Date.now()
    expect(countLineChanges(a, b)).toEqual({ added: 20_000, removed: 20_000 })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('reads ACP diff blocks: new files, edits and deletions', () => {
    expect(fileChangeFromDiff({ path: '/w/new.ts', oldText: null, newText: 'x\ny\n' })).toEqual({
      path: '/w/new.ts', added: 2, removed: 0, kind: 'create'
    })
    expect(fileChangeFromDiff({ path: '/w/a.ts', oldText: 'x\n', newText: 'y\n' })).toMatchObject({ kind: 'edit', added: 1, removed: 1 })
    expect(fileChangeFromDiff({ path: '/w/gone.ts', oldText: 'x\ny\n', newText: '' })).toMatchObject({ kind: 'delete', removed: 2 })
    // Kiro CLI reports file URIs.
    expect(fileChangeFromDiff({ path: 'file:///Users/me/My%20Notes/a.md', oldText: null, newText: 'x\n' })).toMatchObject({
      path: '/Users/me/My Notes/a.md'
    })
    expect(fileChangeFromDiff({ path: '', newText: 'x' })).toBeNull()
    expect(fileChangeFromDiff({ newText: 'x' })).toBeNull()
  })

  it('keeps the latest diff per path across updates of one tool call', () => {
    const first = [{ path: '/w/a.ts', added: 1, removed: 0, kind: 'edit' as const }]
    const second = [{ path: '/w/a.ts', added: 3, removed: 1, kind: 'edit' as const }]
    expect(mergeToolFiles(first, second)).toEqual(second)
    expect(mergeToolFiles(first, [])).toBe(first)
    expect(mergeToolFiles(undefined, [])).toBeUndefined()
  })

  it('lists one row per file, in turn order, from completed calls only', () => {
    const entries = collectTurnFiles([
      { status: 'completed', files: [{ path: '/w/src/a.ts', added: 2, removed: 1, kind: 'edit' }] },
      { status: 'errored', files: [{ path: '/w/src/failed.ts', added: 9, removed: 9, kind: 'edit' }] },
      { status: 'running', files: [{ path: '/w/src/pending.ts', added: 9, removed: 9, kind: 'edit' }] },
      { status: 'completed', files: [{ path: '/w/README.md', added: 5, removed: 0, kind: 'create' }] },
      { status: 'completed', files: [{ path: '/w/src/a.ts', added: 1, removed: 0, kind: 'edit' }] },
      { status: 'completed' }
    ])
    expect(entries.map((e) => [e.fileName, e.dirName, e.added, e.removed, e.count])).toEqual([
      ['a.ts', '/w/src', 3, 1, 2],
      ['README.md', '/w', 5, 0, 1]
    ])
    expect(sumTurnFiles(entries)).toEqual({ added: 8, removed: 1 })
    expect(collectTurnFiles(undefined)).toEqual([])
  })
})
