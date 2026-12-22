/**
 * Per-turn usage of a coding agent, read from what each ACP agent actually reports:
 * - Claude (claude-agent-acp): the prompt response's `usage` (tokens, unstable ACP field) and
 *   `usage_update` notifications (context used/size, cumulative session cost).
 * - Kiro CLI: `session_info_update` with `_meta.kiro` kinds `turn_completion` (credits this turn,
 *   elapsed ms) and `context_usage` (percent of the context window).
 */
export interface TurnUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  totalTokens?: number
  /** Cost of this turn alone (money such as USD, or a unit such as "credits"). */
  cost?: { amount: number; currency: string }
  /** Share of the context window in use after the turn, 0-100. */
  contextPercent?: number
  elapsedMs?: number
}

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

const rec = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** Token counts from a prompt response's `usage` object (ACP unstable `Usage`). */
export function tokensFromPromptUsage(value: unknown): TurnUsage | undefined {
  const u = rec(value)
  if (!u) return undefined
  const out: TurnUsage = {}
  for (const key of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'totalTokens'] as const) {
    const n = num(u[key])
    if (n !== undefined) out[key] = n
  }
  return Object.keys(out).length ? out : undefined
}

/** What one Kiro `session_info_update` `_meta` says about usage, if anything. */
export function kiroMetaUsage(meta: unknown): Pick<TurnUsage, 'cost' | 'contextPercent' | 'elapsedMs'> | undefined {
  const kiro = rec(rec(meta)?.kiro)
  if (!kiro) return undefined
  if (kiro.kind === 'turn_completion') {
    const summaries = Array.isArray(kiro.promptTurnSummaries) ? kiro.promptTurnSummaries : []
    let amount = 0
    let unit: string | undefined
    for (const raw of summaries) {
      const s = rec(raw)
      const usage = num(s?.usage)
      if (usage === undefined) continue
      amount += usage
      unit ??= typeof s?.unitPlural === 'string' ? s.unitPlural : typeof s?.unit === 'string' ? s.unit : undefined
    }
    const elapsedMs = num(kiro.elapsedTime)
    const out: Pick<TurnUsage, 'cost' | 'elapsedMs'> = {}
    if (unit) out.cost = { amount, currency: unit }
    if (elapsedMs !== undefined) out.elapsedMs = elapsedMs
    return Object.keys(out).length ? out : undefined
  }
  if (kiro.kind === 'context_usage') {
    const percent = num(kiro.usagePercentage) ?? num(rec(kiro.contextUsage)?.usagePercentage)
    return percent === undefined ? undefined : { contextPercent: Math.min(percent, 100) }
  }
  return undefined
}

/** Drop a parsed usage object that has nothing worth showing. */
export function sanitizeTurnUsage(value: unknown): TurnUsage | undefined {
  const u = rec(value)
  if (!u) return undefined
  const out: TurnUsage = { ...tokensFromPromptUsage(u) }
  const cost = rec(u.cost)
  const amount = num(cost?.amount)
  if (amount !== undefined && typeof cost?.currency === 'string' && cost.currency) {
    out.cost = { amount, currency: cost.currency.slice(0, 16) }
  }
  const percent = num(u.contextPercent)
  if (percent !== undefined) out.contextPercent = Math.min(percent, 100)
  const elapsed = num(u.elapsedMs)
  if (elapsed !== undefined) out.elapsedMs = elapsed
  return Object.keys(out).length ? out : undefined
}

/** `12.3k`, `1.2M`, or the plain number below 1000. */
export function compactCount(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** `$0.0072`, `0.11 credits`. */
export function formatUsageCost(cost: { amount: number; currency: string }): string {
  const { amount, currency } = cost
  const digits = amount === 0 ? 0 : amount < 0.01 ? 4 : amount < 1 ? 3 : 2
  const value = amount.toFixed(digits)
  return currency.toUpperCase() === 'USD' ? `$${value}` : `${value} ${currency}`
}

/** Elapsed time: `850ms`, `2.1s`, `3m 05s`. */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}
