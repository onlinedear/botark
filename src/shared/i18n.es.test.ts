import { describe, expect, it } from 'vitest'
import { desktopNotices } from '../renderer/src/lib/desktopNotices'
import { ZH } from '../renderer/src/lib/i18n.zh'
import { ES } from './i18n.es'

const HAN_RE = /[\u4e00-\u9fff]/
const NON_ES_ES_TERMS_RE = /\b(?:computadoras?|celulares?|presionar|presiona|ligas?)\b/i

const VERBATIM_BRANDS = [
  'BotArk',
  'Muse',
  'Grok Bot',
  'Grok',
  'Cue',
  'Dot',
  'Hark',
  'Hermes',
  'Antigravity',
  'Gemini',
  'Orca',
  'Electron',
  'Slack',
  'DS Bot'
] as const

function placeholders(text: string): string[] {
  return (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}|%[sdif]/g) ?? []).sort()
}

describe('Spanish dictionary (ES)', () => {
  it('keys entries by non-empty English source strings and returns non-empty Spanish values', () => {
    const entries = Object.entries(ES)
    expect(entries.length).toBeGreaterThan(2000)
    for (const [key, value] of entries) {
      expect(key.trim().length, `key ${JSON.stringify(key)}`).toBeGreaterThan(0)
      expect(HAN_RE.test(key), `Chinese-keyed entry ${JSON.stringify(key)}`).toBe(false)
      expect(key.startsWith('i18n|'), `orphan prefixed key ${JSON.stringify(key)}`).toBe(false)
      expect(typeof value).toBe('string')
      expect(value.trim().length, `empty value for ${JSON.stringify(key)}`).toBeGreaterThan(0)
      expect(HAN_RE.test(value), `leftover CJK characters in ${JSON.stringify(value)}`).toBe(false)
      expect(NON_ES_ES_TERMS_RE.test(value), `non es-ES wording in ${JSON.stringify(key)} -> ${JSON.stringify(value)}`).toBe(false)
    }
  })

  it('preserves placeholders exactly between each English key and its Spanish translation', () => {
    for (const [key, value] of Object.entries(ES)) {
      expect(placeholders(value), `placeholder mismatch for ${JSON.stringify(key)}`).toEqual(placeholders(key))
    }
  })

  it('preserves product and brand names verbatim', () => {
    for (const [key, value] of Object.entries(ES)) {
      for (const brand of VERBATIM_BRANDS) {
        const pattern = new RegExp(`(?<![A-Za-z0-9_])${brand.replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_])`)
        if (pattern.test(key)) {
          expect(value.includes(brand), `${brand} dropped in ${JSON.stringify(key)} -> ${JSON.stringify(value)}`).toBe(true)
        }
      }
    }
  })

  it('uses idiomatic Peninsular Spanish UI terminology', () => {
    expect(ES[' Key']).toBe(' Clave')
    expect(ES[' calls']).toBe(' llamadas')
    expect(ES['Close']).toBe('Cerrar')
    expect(ES['Save memory']).toBe('Guardar memoria')
    expect(ES['Require Electron']).toContain('Electron')
  })

  it('covers every English source key in the Simplified Chinese dictionary', () => {
    const missing = Object.keys(ZH).filter((key) => !HAN_RE.test(key) && !(key in ES))
    expect(missing).toEqual([])
  })

  it('covers every English notice template used by desktopNotice', () => {
    const missing = Object.values(desktopNotices).filter((en) => !(en in ES))
    expect(missing).toEqual([])
  })

  it('covers canvas badges, gallery filters, and turn progress labels', () => {
    for (const key of ['Code', 'Image', 'Docs', 'Images', 'Files', 'No reply', 'Room issue', 'Unread', 'Turn {0}/{1}']) {
      expect(ES[key], `missing ${key}`).toBeTruthy()
    }
  })
})
