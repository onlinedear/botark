import { describe, expect, it } from 'vitest'
import { finishRun, isRunActive, markEnded, markRunning, needsAttention, ROOM_DISPATCH_LIMIT, syncQueued } from './dispatches'

const a = { botId: 'a', name: 'A' }
const b = { botId: 'b', name: 'B' }

describe('room dispatches', () => {
  it('follows a member from queued to running to done, keeping queue order', () => {
    let items = syncQueued([], [a, b, a])
    expect(items.map((d) => [d.botId, d.status])).toEqual([['a', 'queued'], ['b', 'queued']])
    const queuedId = items[0]!.id
    items = markRunning(items, a, 1, 100)
    expect(items[0]).toMatchObject({ id: queuedId, status: 'running', round: 1, startedAt: 100 })
    items = syncQueued(items, [b])
    items = markEnded(items, 'a', 'done', undefined, 250)
    expect(items[0]).toMatchObject({ status: 'done', endedAt: 250 })
    expect(isRunActive(items)).toBe(true)
    // a is queued again after b's handoff: a second entry for a's second turn.
    items = markRunning(syncQueued(items, [b, a]), b, 2)
    expect(items.map((d) => [d.botId, d.status])).toEqual([['a', 'done'], ['b', 'running'], ['a', 'queued']])
    items = finishRun(items, 'waiting')
    expect(items.map((d) => d.status)).toEqual(['done', 'stopped', 'waiting'])
    expect(isRunActive(items)).toBe(false)
    expect(needsAttention(items)).toBe(true)
    expect(needsAttention([{ ...items[0]! }])).toBe(false)
  })

  it('ignores an end without a running turn and caps the list, dropping finished entries first', () => {
    const items = syncQueued([], [a])
    expect(markEnded(items, 'a', 'failed')).toBe(items)
    let many = syncQueued([], [b])
    for (let i = 0; i < ROOM_DISPATCH_LIMIT + 4; i++) many = markEnded(markRunning(many, a, i + 1), 'a', 'done')
    expect(many).toHaveLength(ROOM_DISPATCH_LIMIT)
    expect(many.at(-1)).toMatchObject({ botId: 'b', status: 'queued' })
  })
})
