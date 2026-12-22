import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../../scripts/check-ui-locale.mjs', import.meta.url))

describe('UI locale coverage', () => {
  it('has a zh/ja/es/ko/ca translation for every t() and desktopCopy() string in the renderer', () => {
    const out = execFileSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', timeout: 60_000 })
    const report = JSON.parse(out) as { missing: Record<string, number>; gaps: Array<{ key: string; missing: string[]; where: string[] }> }
    const listed = report.gaps.slice(0, 20).map((g) => `${JSON.stringify(g.key)} missing ${g.missing.join(',')} at ${g.where[0]}`)
    expect(listed, 'run `npm run check:locale -- --list` and add the entries to the dictionaries').toEqual([])
  }, 60_000)
})
