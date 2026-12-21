import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveInside } from './revealFile'

describe('resolveInside', () => {
  const base = mkdtempSync(join(tmpdir(), 'link-reveal-'))
  const root = join(base, 'work')
  const outside = join(base, 'outside')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(root, 'src', 'a.ts'), 'x')
  writeFileSync(join(outside, 'secret.txt'), 'x')
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link-out.txt'))

  it('allows existing files inside the working directory', () => {
    expect(resolveInside(root, join(root, 'src', 'a.ts'))).toMatch(/work\/src\/a\.ts$/)
  })

  it('refuses paths outside, through .., via symlinks, missing, relative or the root itself', () => {
    expect(resolveInside(root, join(outside, 'secret.txt'))).toBeNull()
    expect(resolveInside(root, join(root, '..', 'outside', 'secret.txt'))).toBeNull()
    expect(resolveInside(root, join(root, 'link-out.txt'))).toBeNull()
    expect(resolveInside(root, join(root, 'src', 'missing.ts'))).toBeNull()
    expect(resolveInside(root, 'src/a.ts')).toBeNull()
    expect(resolveInside(root, root)).toBeNull()
    expect(resolveInside(root, `${root}/src/a.ts\0`)).toBeNull()
  })
})
