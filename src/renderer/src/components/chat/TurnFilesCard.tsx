import { useMemo, useState } from 'react'
import { FileDiff, FolderOpen } from 'lucide-react'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import type { ChatToolCall } from '@/types'
import { collectTurnFiles, sumTurnFiles, TURN_FILES_COLLAPSE, type TurnFileEntry } from '@shared/turnFiles'

/** Below a coding agent's reply: every file it changed in this turn, with added/removed lines. */
export function TurnFilesCard({ tools, accountId }: { tools: ChatToolCall[]; accountId?: string }) {
  const t = useT()
  const files = useMemo(() => collectTurnFiles(tools), [tools])
  const [expanded, setExpanded] = useState(false)
  const [missing, setMissing] = useState<string | null>(null)
  if (files.length === 0) return null
  const total = sumTurnFiles(files)
  const shown = expanded ? files : files.slice(0, TURN_FILES_COLLAPSE)
  const hidden = files.length - shown.length
  const reveal = getBridge()?.acp?.revealFile
  const onReveal = (entry: TurnFileEntry) => {
    if (!reveal || !accountId) return
    void reveal(accountId, entry.path)
      .then((ok) => setMissing(ok ? null : entry.path))
      .catch(() => setMissing(entry.path))
  }
  return (
    <section
      className="mt-2 w-full max-w-[78%] rounded-xl border border-line bg-surface text-[12px] text-ink-secondary shadow-soft"
      aria-label={t('Files changed')}
    >
      <header className="flex items-center gap-2 border-b border-line px-2.5 py-1.5">
        <FileDiff className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
        <span className="font-medium text-ink">{t('{count} files changed', { count: files.length })}</span>
        <LineCounts added={total.added} removed={total.removed} />
      </header>
      <ul className="flex flex-col py-1">
        {shown.map((entry) => (
          <li key={entry.path}>
            <button
              type="button"
              disabled={!reveal || !accountId}
              onClick={() => onReveal(entry)}
              title={reveal ? `${t('Show in folder')}: ${entry.path}` : entry.path}
              className="group flex w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent"
            >
              <span className={cn('min-w-0 truncate font-medium text-ink', entry.kind === 'delete' && 'line-through text-ink-muted')}>
                {entry.fileName}
              </span>
              {entry.kind === 'create' && <span className="shrink-0 text-[11px] text-status-online-ink">{t('New')}</span>}
              {entry.kind === 'delete' && <span className="shrink-0 text-[11px] text-status-error-ink">{t('Deleted')}</span>}
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted">{entry.dirName}</span>
              <LineCounts added={entry.added} removed={entry.removed} />
              {reveal && accountId && (
                <FolderOpen className="size-3.5 shrink-0 text-ink-muted opacity-0 group-hover:opacity-100" aria-hidden />
              )}
            </button>
          </li>
        ))}
      </ul>
      {(hidden > 0 || expanded) && files.length > TURN_FILES_COLLAPSE && (
        <button
          type="button"
          className="w-full border-t border-line px-2.5 py-1 text-left text-[11px] text-ink-muted hover:bg-hover"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('Show less') : t('{count} more', { count: hidden })}
        </button>
      )}
      {missing && (
        <p className="border-t border-line px-2.5 py-1 text-[11px] text-status-error-ink">
          {t('This file is outside the working directory or no longer exists')}
        </p>
      )}
    </section>
  )
}

/** Honest numbers: a file without counts (oversized, or only a rename) shows none. */
function LineCounts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null
  return (
    <span className="shrink-0 tabular-nums text-[11px]">
      {added > 0 && <span className="text-status-online-ink">+{added}</span>}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && <span className="text-status-error-ink">−{removed}</span>}
    </span>
  )
}
