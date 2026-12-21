import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'

/**
 * Real path of `filePath` when it exists and sits inside `root` (symlinks resolved), else null.
 * Guards the "show changed file in folder" action: the renderer passes a path that came from
 * an agent, so it may only point inside the working directory that agent was given.
 */
export function resolveInside(root: string, filePath: string): string | null {
  if (!filePath || filePath.includes('\0') || !isAbsolute(filePath)) return null
  try {
    const realRoot = realpathSync(root)
    const realTarget = realpathSync(filePath)
    const rel = relative(realRoot, realTarget)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
    return realTarget
  } catch {
    return null
  }
}
