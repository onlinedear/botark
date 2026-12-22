import { desktopCopy } from '@/lib/desktopCopy'
import { compactCount, formatElapsed, formatUsageCost, type TurnUsage } from '@shared/turnUsage'

/** One muted line in a reply's meta row: tokens · cost · time · context, as the agent reported them. */
export function TurnUsageLabel({ usage }: { usage: TurnUsage }) {
  const parts: string[] = []
  if (usage.totalTokens) parts.push(`${compactCount(usage.totalTokens)} tokens`)
  if (usage.cost) parts.push(formatUsageCost(usage.cost))
  if (usage.elapsedMs) parts.push(formatElapsed(usage.elapsedMs))
  if (usage.contextPercent !== undefined) {
    parts.push(desktopCopy('上下文 {0}%', 'context {0}%', [Math.max(1, Math.round(usage.contextPercent))]))
  }
  if (!parts.length) return null
  const detail = [
    usage.inputTokens !== undefined && desktopCopy('输入 {0}', 'input {0}', [usage.inputTokens]),
    usage.outputTokens !== undefined && desktopCopy('输出 {0}', 'output {0}', [usage.outputTokens]),
    usage.cachedReadTokens ? desktopCopy('缓存读 {0}', 'cache read {0}', [usage.cachedReadTokens]) : false,
    usage.cachedWriteTokens ? desktopCopy('缓存写 {0}', 'cache write {0}', [usage.cachedWriteTokens]) : false
  ].filter(Boolean)
  return (
    <span
      data-turn-usage
      className="shrink-0 whitespace-nowrap tabular-nums"
      title={[desktopCopy('本轮用量', 'Usage this turn'), ...detail].join('\n')}
    >
      {parts.join(' · ')}
    </span>
  )
}
