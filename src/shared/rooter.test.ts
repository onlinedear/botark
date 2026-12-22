import { describe, expect, it } from 'vitest'
import { applyRooterEnvelope, rooterChatTitle, takeSseEvents, type RooterTurnState } from './rooter'

// Shapes as captured from rooter.mcdonalds.cn (CRLF line ends, one envelope per `event: stream`).
const ev = (seq: number, kind: string, payload: object, messageId = 'm1') =>
  `id: ${seq}\r\nevent: stream\r\ndata: ${JSON.stringify({ chatId: 'c1', messageId, seq, kind, payload })}\r\n\r\n`

describe('rooter stream', () => {
  it('splits complete SSE events across chunks and keeps the rest', () => {
    const all = ev(1, 'stream_started', { status: 'started' }) + ev(2, 'assistant_text', { text: '你好' })
    const cut = all.length - 10
    const first = takeSseEvents(all.slice(0, cut))
    expect(first.events).toHaveLength(1)
    const second = takeSseEvents(first.rest + all.slice(cut))
    expect(second.events.map((d) => JSON.parse(d).kind)).toEqual(['assistant_text'])
    expect(second.rest).toBe('')
    expect(takeSseEvents(': ping\n\nevent: other\ndata: x\n\n').events).toEqual([])
  })

  it('folds text, tools, context share and the terminal kind for its own message only', () => {
    const state: RooterTurnState = { text: '', tools: new Map() }
    const apply = (raw: string) => takeSseEvents(raw).events.forEach((d) => applyRooterEnvelope(state, JSON.parse(d), 'm1'))
    apply(ev(2, 'assistant_text', { text: '你' }) + ev(3, 'assistant_text', { text: '好' }))
    apply(ev(4, 'assistant_text', { text: '别人的' }, 'm2'))
    apply(ev(5, 'tool_started', { tool: { id: 't1', name: 'search', title: '搜索知识库' } }))
    apply(ev(6, 'tool_completed', { tool: { id: 't1', name: 'search' } }))
    apply(ev(7, 'system', { context_usage: { tokens_used: 2393, percentage: 1.5 } }))
    expect(state.text).toBe('你好')
    expect([...state.tools.values()]).toEqual([{ id: 't1', name: '搜索知识库', status: 'completed' }])
    expect(state.contextPercent).toBe(1.5)
    apply(ev(8, 'complete', {}))
    expect(state.done).toBe('complete')

    const failed: RooterTurnState = { text: 'partial', tools: new Map() }
    applyRooterEnvelope(failed, { kind: 'stream_reset', messageId: 'm1' }, 'm1')
    applyRooterEnvelope(failed, { kind: 'error', messageId: 'm1', payload: { error: '模型不可用' } }, 'm1')
    expect(failed).toMatchObject({ text: '', done: 'error', error: '模型不可用' })
  })

  it('titles a chat from its first message', () => {
    expect(rooterChatTitle('  帮我\n总结一下 ')).toBe('帮我 总结一下')
    expect(rooterChatTitle('x'.repeat(40))).toBe(`${'x'.repeat(30)}…`)
    expect(rooterChatTitle('   ')).toBe('Link')
  })
})
