/**
 * "Files changed this turn" for coding agents (Kiro CLI, Claude Code over ACP).
 *
 * ACP tool calls carry `diff` content ({ path, oldText, newText }). The main process
 * turns each into a per-file line count; the chat shows one row per file under the
 * reply. Idea and rules adapted from Archipelago's turn-files.ts (Apache-2.0,
 * https://github.com/xianglifei/archipelago-app): failed or still-running tool calls
 * do not count, a file edited several times is one row with summed counts, and order
 * follows the turn.
 */

export interface TurnFileChange {
  /** Absolute path as the agent reported it. */
  path: string
  added: number
  removed: number
  /** `create`: no old text. `delete`: no new text. */
  kind: 'create' | 'edit' | 'delete'
}

export interface TurnFileEntry extends TurnFileChange {
  fileName: string
  dirName: string
  /** How many tool calls touched this file in the turn. */
  count: number
}

/** Rows shown before the list folds into "N more". */
export const TURN_FILES_COLLAPSE = 5
/** Per-file text cap for counting; above it the count is skipped (shown without numbers). */
const MAX_COUNT_CHARS = 2_000_000
/** Edit-distance work cap for the line diff. */
const MAX_DIFF_STEPS = 4_000

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Lines added and removed between two texts (Myers shortest edit script, counts only).
 * Very large or very different files fall back to a line-multiset estimate.
 */
export function countLineChanges(oldText: string, newText: string): { added: number; removed: number } {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  const n = endA - start
  const m = endB - start
  if (n === 0 || m === 0) return { added: m, removed: n }
  const max = Math.min(n + m, MAX_DIFF_STEPS)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  for (let d = 0; d <= max; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!
      else x = v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        // d edits; with n removed-candidates and m added-candidates: removed - added = n - m.
        return { added: (d + m - n) / 2, removed: (d + n - m) / 2 }
      }
    }
  }
  return multisetEstimate(a.slice(start, endA), b.slice(start, endB))
}

function multisetEstimate(a: string[], b: string[]): { added: number; removed: number } {
  const counts = new Map<string, number>()
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1)
  let common = 0
  for (const line of b) {
    const left = counts.get(line) ?? 0
    if (left > 0) {
      common += 1
      counts.set(line, left - 1)
    }
  }
  return { added: b.length - common, removed: a.length - common }
}

/** One ACP `diff` content block -> a file change, or null when it is not usable. */
/** Some agents (Kiro CLI) report `file:///abs/path`; everything downstream wants the plain path. */
export function normalizeAgentPath(raw: string): string {
  const text = raw.trim()
  if (!/^file:\/\//i.test(text)) return text
  try {
    return decodeURIComponent(new URL(text).pathname)
  } catch {
    return text
  }
}

export function fileChangeFromDiff(diff: { path?: unknown; oldText?: unknown; newText?: unknown }): TurnFileChange | null {
  if (typeof diff.path !== 'string' || !diff.path.trim()) return null
  const path = normalizeAgentPath(diff.path)
  if (!path) return null
  const oldText = typeof diff.oldText === 'string' ? diff.oldText : null
  const newText = typeof diff.newText === 'string' ? diff.newText : null
  // Kiro sends oldText "" for a new file, Claude Code sends null.
  const kind: TurnFileChange['kind'] =
    oldText === null || oldText === '' ? 'create' : newText === null || newText === '' ? 'delete' : 'edit'
  if ((oldText?.length ?? 0) + (newText?.length ?? 0) > MAX_COUNT_CHARS) {
    return { path, added: 0, removed: 0, kind }
  }
  const { added, removed } = countLineChanges(oldText ?? '', newText ?? '')
  return { path, added, removed, kind }
}

/** Merge changes reported by successive updates of the same tool call (latest per path wins). */
export function mergeToolFiles(previous: TurnFileChange[] | undefined, next: TurnFileChange[]): TurnFileChange[] | undefined {
  if (!next.length) return previous
  const byPath = new Map<string, TurnFileChange>()
  for (const change of previous ?? []) byPath.set(change.path, change)
  for (const change of next) byPath.set(change.path, change)
  return [...byPath.values()]
}

function splitPath(path: string): { fileName: string; dirName: string } {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  if (index < 0) return { fileName: normalized, dirName: '' }
  return { fileName: normalized.slice(index + 1) || normalized, dirName: index > 0 ? normalized.slice(0, index) : '/' }
}

/** Completed tool calls of one reply -> one row per file, in the order the agent touched them. */
export function collectTurnFiles(
  tools: ReadonlyArray<{ status: string; files?: TurnFileChange[] }> | undefined
): TurnFileEntry[] {
  const byPath = new Map<string, TurnFileEntry>()
  for (const tool of tools ?? []) {
    if (tool.status !== 'completed' || !tool.files?.length) continue
    for (const change of tool.files) {
      const existing = byPath.get(change.path)
      if (existing) {
        existing.added += change.added
        existing.removed += change.removed
        existing.count += 1
        // A file created then edited in one turn is still new; one deleted at the end is gone.
        if (change.kind === 'delete') existing.kind = 'delete'
        continue
      }
      byPath.set(change.path, { ...change, ...splitPath(change.path), count: 1 })
    }
  }
  return [...byPath.values()]
}

export function sumTurnFiles(entries: readonly TurnFileEntry[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const entry of entries) {
    added += entry.added
    removed += entry.removed
  }
  return { added, removed }
}
