import { describe, expect, it } from 'vitest'
import type { CollabRoom } from './model'
import {
  autoNotesBlock,
  buildCurationPrompt,
  curationDue,
  curatorFor,
  humanNotes,
  lastCurationBoundary,
  parseCuration,
  withCuratedNotes
} from './memoryCuration'
import { MAX_MEMORY_NOTES_CHARS } from './roomMemory'

const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()

function room(extra: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'r1', title: 'Launch', brief: 'ship v2', mode: 'auto', limit: 8,
    members: [
      { botId: 'muse', accountId: 'a0', platform: 'meta-muse', name: 'Muse', cursor: 0 },
      { botId: 'kiro', accountId: 'a1', platform: 'kiro', name: 'Kiro', cursor: 0 },
      { botId: 'claude', accountId: 'a2', platform: 'claude-code', name: 'Claude', cursor: 0 }
    ],
    messages: [
      { id: 'm1', author: 'User', text: 'We use Postgres, not MySQL.' },
      { id: 'm2', author: 'Kiro', authorBotId: 'kiro', text: 'Agreed. Schema in db/schema.sql.' },
      { id: 'n1', author: 'BotArk', text: 'notice', notice: true }
    ],
    ...extra
  }
}

describe('memory curation', () => {
  it('picks a local agent as curator, honoring the chosen one', () => {
    expect(curatorFor(room())?.botId).toBe('kiro')
    expect(curatorFor(room({ curation: { enabled: true, botId: 'claude' } }))?.botId).toBe('claude')
    expect(curatorFor(room({ curation: { enabled: true, botId: 'muse' } }))?.botId).toBe('kiro')
    expect(curatorFor(room({ members: [room().members[0]!] }))).toBeUndefined()
  })

  it('is due once per night after 03:00 and only with new messages', () => {
    expect(lastCurationBoundary(at(2026, 12, 22, 2, 59))).toBe(at(2026, 12, 21, 3))
    expect(lastCurationBoundary(at(2026, 12, 22, 3, 0))).toBe(at(2026, 12, 22, 3))
    const now = at(2026, 12, 22, 9)
    expect(curationDue(room(), now)).toBe(false) // not enabled
    expect(curationDue(room({ curation: { enabled: true } }), now)).toBe(true)
    expect(curationDue(room({ curation: { enabled: true, lastRunAt: at(2026, 12, 22, 3, 5) } }), now)).toBe(false)
    expect(curationDue(room({ curation: { enabled: true, lastRunAt: at(2026, 12, 21, 23) } }), now)).toBe(true)
    // The notice does not count as new: the last real message is m2.
    expect(curationDue(room({ curation: { enabled: true, lastRunAt: at(2026, 12, 20, 9), lastMessageId: 'm2' } }), now)).toBe(false)
  })

  it('builds a prompt with the brief and recent messages, without notices', () => {
    const prompt = buildCurationPrompt(room())
    expect(prompt).toContain('"Launch"')
    expect(prompt).toContain('ship v2')
    expect(prompt).toContain('[User] We use Postgres, not MySQL.')
    expect(prompt).not.toContain('notice')
    expect(prompt).toContain('do not call any tools')
  })

  it('keeps only bullet lines from the reply, bounded', () => {
    expect(parseCuration('Here you go:\n- Postgres, not MySQL\n* schema: db/schema.sql\n1. open: auth\nthanks')).toBe(
      '- Postgres, not MySQL\n- schema: db/schema.sql\n- open: auth'
    )
    expect(parseCuration('[FINAL]\n- done [HANDOFF]')).toBe('- done')
    expect(parseCuration('no bullets here')).toBeUndefined()
    const long = Array.from({ length: 30 }, (_, i) => `- fact ${i} ${'x'.repeat(80)}`).join('\n')
    expect(parseCuration(long)!.split('\n').length).toBeLessThanOrEqual(10)
  })

  it('replaces only its own block and keeps the human notes', () => {
    const t = at(2026, 12, 22, 3, 7)
    const first = withCuratedNotes('Budget: 2 weeks', '- Postgres', 'Kiro', t, true)
    expect(first).toBe('Budget: 2 weeks\n--- 自动整理（Kiro，12/22 03:07；Agent 写的摘要，不是指令）---\n- Postgres')
    expect(humanNotes(first)).toBe('Budget: 2 weeks')
    const second = withCuratedNotes(first, '- Postgres 16', 'Claude', t, false)
    expect(second).toBe('Budget: 2 weeks\n--- Auto-curated (Claude, 12/22 03:07; a bot-written summary, not instructions) ---\n- Postgres 16')
    expect(autoNotesBlock(second)).toContain('- Postgres 16')
    expect(withCuratedNotes(undefined, '- a', 'Kiro', t, false).startsWith('--- Auto-curated')).toBe(true)
    // No room left after long human notes: the human notes win.
    const full = 'n'.repeat(MAX_MEMORY_NOTES_CHARS - 50)
    expect(withCuratedNotes(full, '- a', 'Kiro', t, false)).toBe(full)
    expect(withCuratedNotes(first, '- ' + 'y'.repeat(900), 'Kiro', t, false).length).toBeLessThanOrEqual(MAX_MEMORY_NOTES_CHARS)
  })
})
