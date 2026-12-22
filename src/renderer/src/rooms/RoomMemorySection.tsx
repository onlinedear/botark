import { useEffect, useMemo, useState } from 'react'
import { RotateCcw, Sparkles } from 'lucide-react'
import { SwitchPill } from '@/components/ui/Controls'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import type { CollabRoom } from './model'
import { DEFAULT_MEMORY_MAX_CHARS, MAX_MEMORY_NOTES_CHARS, roomMemoryBlock } from './roomMemory'
import { curateRoomMemory, isCuratingRoom, resetRoomMemory, setRoomCuration, updateRoomMemoryNotes } from './roomStore'
import { CURATION_HOUR, CURATOR_PLATFORMS, curatorFor } from './memoryCuration'

function CurationControls({ room }: { room: CollabRoom }) {
  const curator = curatorFor(room)
  const candidates = room.members.filter((m) => CURATOR_PLATFORMS.has(m.platform))
  const c = room.curation
  const busy = isCuratingRoom(room.id)
  const [running, setRunning] = useState(false)
  if (!candidates.length) {
    return (
      <p className="text-[11px] text-ink-muted">
        {desktopCopy('每晚整理记忆需要群里有 Kiro、Claude Code 或 OpenClaw。', 'Nightly memory curation needs Kiro, Claude Code or OpenClaw in the room.')}
      </p>
    )
  }
  const lastRun = c?.lastRunAt ? new Date(c.lastRunAt).toLocaleString() : undefined
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-main/40 p-2" data-room-curation>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink">
          <Sparkles className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('每晚整理记忆', 'Curate memory nightly')}
        </span>
        <SwitchPill
          size="sm"
          checked={c?.enabled === true}
          onCheckedChange={(enabled) => setRoomCuration(room.id, { enabled })}
          aria-label={desktopCopy('每晚整理记忆', 'Curate memory nightly')}
        />
      </div>
      <p className="text-[11px] text-ink-muted">
        {desktopCopy(
          '每天 {0}:00 后（有新消息时），由 Agent 把仍然有效的结论写成摘要，放在备注末尾；你写的备注不变。',
          'After {0}:00 each day (when there is something new), an agent writes what is still true as a summary at the end of the notes; your own notes stay as they are.',
          [String(CURATION_HOUR).padStart(2, '0')]
        )}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {candidates.length > 1 && (
          <select
            aria-label={desktopCopy('整理用的成员', 'Member that curates')}
            value={curator?.botId}
            onChange={(e) => setRoomCuration(room.id, { botId: e.target.value })}
            className="h-6 rounded-md border border-line bg-surface px-1.5 text-[11px] text-ink"
          >
            {candidates.map((m) => <option key={m.botId} value={m.botId}>@{m.name}</option>)}
          </select>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || running}
          onClick={() => {
            setRunning(true)
            void curateRoomMemory(room.id).finally(() => setRunning(false))
          }}
          className="h-6 px-2 text-[11px]"
        >
          {busy || running
            ? desktopCopy('整理中…', 'Curating…')
            : desktopCopy('现在整理（@{0}）', 'Curate now (@{0})', [curator?.name ?? ''])}
        </Button>
      </div>
      {(lastRun || c?.lastError) && (
        <p className={c?.lastError ? 'text-[11px] text-status-error-ink' : 'text-[11px] text-ink-muted'}>
          {c?.lastError
            ? desktopCopy('上次整理失败：{0}', 'Last curation failed: {0}', [c.lastError])
            : desktopCopy('上次整理：{0}', 'Last curated: {0}', [lastRun])}
        </p>
      )}
    </div>
  )
}

export function RoomMemorySection({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const memory = room.memory
  const storedNotes = memory?.notes ?? ''
  const [notesDraft, setNotesDraft] = useState(storedNotes)
  const [notesDirty, setNotesDirty] = useState(false)

  useEffect(() => {
    setNotesDraft(room.memory?.notes ?? '')
    setNotesDirty(false)
  }, [room.id])

  useEffect(() => {
    if (!notesDirty) setNotesDraft(storedNotes)
  }, [storedNotes, notesDirty])

  const autoPreview = useMemo(
    () => (memory ? roomMemoryBlock({ ...memory, notes: undefined }, { maxChars: DEFAULT_MEMORY_MAX_CHARS }) : ''),
    [memory]
  )
  const usedChars = autoPreview.length + storedNotes.length
  const folded = memory?.foldedCount ?? 0
  const decisionCount = memory?.decisions.length ?? 0
  const artifactCount = memory?.artifacts.length ?? 0

  const commitNotes = () => {
    if (!notesDirty) return
    updateRoomMemoryNotes(room.id, notesDraft)
    setNotesDirty(false)
  }

  return (
    <Section title={desktopCopy('房间记忆', 'Room memory')} count={folded}>
      <div className="flex flex-col gap-2 text-[12px]">
        <p className="text-[11.5px] text-ink-secondary">
          {desktopCopy(
            '已归纳 {0} 轮 · {1} 项决策 · {2} 个引用',
            '{0} turns folded · {1} decisions · {2} artifacts',
            [folded, decisionCount, artifactCount]
          )}
        </p>

        {autoPreview ? (
          <pre
            data-testid="room-memory-preview"
            className="max-h-40 overflow-y-auto rounded-lg border border-line bg-main/60 p-2 font-mono text-[11px] leading-4 whitespace-pre-wrap text-ink-secondary"
          >
            {autoPreview}
          </pre>
        ) : (
          <EmptyLine>
            {desktopCopy(
              '随讨论自动提炼早期决策、约束与文件引用，超出最近消息窗口后仍会保留。',
              'Earlier decisions, constraints, and file references are kept here once turns move past the recent window.'
            )}
          </EmptyLine>
        )}

        <div className="flex flex-col gap-1">
          <textarea
            aria-label={desktopCopy('固定记忆备注', 'Pinned memory notes')}
            rows={2}
            maxLength={MAX_MEMORY_NOTES_CHARS}
            value={notesDraft}
            placeholder={desktopCopy('固定约束或约定（压缩时保留）', 'Pinned constraints or notes (kept during compaction)')}
            onChange={(event) => {
              setNotesDraft(event.target.value)
              setNotesDirty(event.target.value !== storedNotes)
            }}
            onBlur={commitNotes}
            className="w-full resize-y rounded-lg border border-line bg-main px-2 py-1.5 text-[11.5px] text-ink outline-none placeholder:text-ink-muted focus:border-ink/30"
          />
          {notesDirty && (
            <div className="flex justify-end">
              <Button size="sm" variant="primary" onClick={commitNotes} className="h-6 px-2.5 text-[11px]">
                {desktopCopy('保存备注', 'Save notes')}
              </Button>
            </div>
          )}
        </div>

        <CurationControls room={room} />

        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-ink-muted tabular-nums">
            {desktopCopy('{0} / {1} 字符', '{0} / {1} chars', [usedChars, DEFAULT_MEMORY_MAX_CHARS])}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={!memory}
            title={desktopCopy('从当前对话重新提炼并清空固定备注', 'Rebuild from the current transcript and clear pinned notes')}
            onClick={() => {
              resetRoomMemory(room.id)
              setNotesDraft('')
              setNotesDirty(false)
            }}
            className="h-6 px-2 text-[11px]"
          >
            <RotateCcw className="size-3" />
            {desktopCopy('重建记忆', 'Reset memory')}
          </Button>
        </div>
      </div>
    </Section>
  )
}
