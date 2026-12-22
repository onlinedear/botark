import { describe, expect, it } from 'vitest'
import { compactCount, formatElapsed, formatUsageCost, kiroMetaUsage, sanitizeTurnUsage, tokensFromPromptUsage } from './turnUsage'

describe('turn usage', () => {
  it('reads Claude adapter prompt-response tokens', () => {
    expect(tokensFromPromptUsage({ inputTokens: 6, outputTokens: 150, cachedReadTokens: 0, cachedWriteTokens: 17182, totalTokens: 17338 }))
      .toEqual({ inputTokens: 6, outputTokens: 150, cachedReadTokens: 0, cachedWriteTokens: 17182, totalTokens: 17338 })
    expect(tokensFromPromptUsage(undefined)).toBeUndefined()
    expect(tokensFromPromptUsage({ totalTokens: -1, inputTokens: 'x' })).toBeUndefined()
  })

  it('reads Kiro turn_completion credits and context_usage', () => {
    expect(kiroMetaUsage({ kiro: { kind: 'turn_completion', elapsedTime: 2119, promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 0.1 }, { unit: 'credit', usage: 0.05 }] } }))
      .toEqual({ cost: { amount: 0.15000000000000002, currency: 'credits' }, elapsedMs: 2119 })
    expect(kiroMetaUsage({ kiro: { kind: 'context_usage', usagePercentage: 2.85 } })).toEqual({ contextPercent: 2.85 })
    expect(kiroMetaUsage({ kiro: { kind: 'focus_update' } })).toBeUndefined()
    expect(kiroMetaUsage({ other: 1 })).toBeUndefined()
  })

  it('sanitizes stored usage', () => {
    expect(sanitizeTurnUsage({})).toBeUndefined()
    expect(sanitizeTurnUsage({ contextPercent: 140, cost: { amount: 1, currency: '' }, junk: 1 })).toEqual({ contextPercent: 100 })
  })

  it('formats compactly', () => {
    expect(compactCount(950)).toBe('950')
    expect(compactCount(17338)).toBe('17k')
    expect(compactCount(1200)).toBe('1.2k')
    expect(compactCount(2_000_000)).toBe('2M')
    expect(formatUsageCost({ amount: 0.0961, currency: 'USD' })).toBe('$0.096')
    expect(formatUsageCost({ amount: 0.0072, currency: 'USD' })).toBe('$0.0072')
    expect(formatUsageCost({ amount: 0.199, currency: 'credits' })).toBe('0.199 credits')
    expect(formatElapsed(850)).toBe('850ms')
    expect(formatElapsed(2119)).toBe('2.1s')
    expect(formatElapsed(185_000)).toBe('3m 05s')
  })
})
