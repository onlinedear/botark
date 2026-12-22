import { useEffect, useMemo, useRef, useState } from 'react'
import { MapPin, RotateCw, Send, Trash2 } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { usePrefsStore } from '@/store/prefsStore'
import { buildPreviewDoc, formatArtifactNotes, type ArtifactNote } from './artifactPreview'
import { closeArtifactPreview, useArtifactPreview } from './artifactStore'

let noteSeq = 0

/** The sandboxed preview of an agent's HTML/SVG, with pinned notes that go back to the chat. */
export function ArtifactPreviewDialog() {
  const current = useArtifactPreview((s) => s.current)
  const zh = usePrefsStore((s) => s.locale) === 'zh'
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const [annotating, setAnnotating] = useState(false)
  const [notes, setNotes] = useState<ArtifactNote[]>([])
  const [reload, setReload] = useState(0)
  const doc = useMemo(() => (current ? buildPreviewDoc(current.kind, current.source) : ''), [current])

  useEffect(() => {
    setNotes([])
    setAnnotating(false)
  }, [current])

  useEffect(() => {
    setUrl(undefined)
    setFailed(undefined)
    if (!doc) return
    const register = getBridge()?.artifact?.register
    if (!register) {
      setFailed(desktopCopy('这个版本不支持预览', 'Preview is not available in this build'))
      return
    }
    let live = true
    void register(doc)
      .then((next) => { if (live) setUrl(next) })
      .catch((err: unknown) => { if (live) setFailed(err instanceof Error ? err.message : String(err)) })
    return () => { live = false }
  }, [doc, reload])

  // Picks from the in-frame script; only from our own frame.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return
      const data = event.data as { type?: unknown; x?: unknown; y?: unknown; target?: unknown }
      if (data?.type !== 'link-pick' || typeof data.x !== 'number' || typeof data.y !== 'number') return
      const target = typeof data.target === 'string' ? data.target.slice(0, 120) : undefined
      setNotes((prev) => prev.length >= 30 ? prev : [...prev, {
        id: `n${noteSeq++}`,
        x: Math.min(100, Math.max(0, data.x as number)),
        y: Math.min(100, Math.max(0, data.y as number)),
        ...(target ? { target } : {}),
        note: ''
      }])
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  const tellFrame = (on: boolean) => frameRef.current?.contentWindow?.postMessage({ type: 'link-annotate', on }, '*')
  useEffect(() => { tellFrame(annotating) }, [annotating])

  if (!current) return null
  const message = formatArtifactNotes(current.title, notes, zh)
  const send = () => {
    if (!message || !current.sendBack) return
    current.sendBack(message)
    closeArtifactPreview()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) closeArtifactPreview() }}
      title={current.title}
      description={desktopCopy('预览在隔离的沙箱里运行，不能访问 Link 和网络请求。', 'The preview runs in an isolated sandbox with no access to Link and no network requests.')}
      className="h-[min(92vh,980px)] max-h-[92vh] w-[min(96vw,1360px)]"
    >
      <div className="flex h-full min-h-0 gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <button
              type="button"
              data-artifact-annotate
              aria-pressed={annotating}
              onClick={() => setAnnotating((on) => !on)}
              className={cn(
                'press inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium',
                annotating ? 'border-accent-600 bg-accent-600 text-white' : 'border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink'
              )}
            >
              <MapPin className="size-3.5" aria-hidden />
              {annotating ? desktopCopy('标注中：点页面加批注', 'Annotating: click the page to pin a note') : desktopCopy('标注', 'Annotate')}
            </button>
            <button
              type="button"
              onClick={() => setReload((n) => n + 1)}
              className="press inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <RotateCw className="size-3.5" aria-hidden />
              {desktopCopy('重新加载', 'Reload')}
            </button>
            <span className="text-ink-muted">
              {desktopCopy('沙箱运行：不能访问 Link，也不能发网络请求。', 'Sandboxed: no access to Link, no network requests.')}
            </span>
          </div>
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-white">
            {url ? (
              <iframe
                key={url}
                ref={frameRef}
                title={current.title}
                src={url}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                onLoad={() => tellFrame(annotating)}
                data-artifact-frame
                className="size-full border-0"
              />
            ) : (
              <p className="p-4 text-[12.5px] text-ink-muted">{failed ?? desktopCopy('正在加载…', 'Loading…')}</p>
            )}
            <div className="pointer-events-none absolute inset-0">
              {notes.map((n, i) => (
                <span
                  key={n.id}
                  className="absolute flex size-5 -translate-x-1/2 -translate-y-full items-center justify-center rounded-full bg-accent-600 text-[11px] font-semibold text-white shadow-soft"
                  style={{ left: `${n.x}%`, top: `${n.y}%` }}
                >
                  {i + 1}
                </span>
              ))}
            </div>
          </div>
        </div>
        <aside className="flex w-[300px] shrink-0 flex-col gap-2" aria-label={desktopCopy('批注', 'Notes')}>
          <p className="text-[12.5px] font-medium text-ink">{desktopCopy('批注', 'Notes')} · {notes.length}</p>
          {notes.length === 0 && (
            <p className="text-[12px] text-ink-muted">
              {desktopCopy('点「标注」，再点页面上要改的地方，写下意见，最后发回给 Agent。', 'Click Annotate, click what should change, write a note, then send the notes back to the agent.')}
            </p>
          )}
          <ol className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            {notes.map((n, i) => (
              <li key={n.id} className="rounded-lg border border-line bg-surface p-2">
                <div className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
                  <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-accent-600 text-[10px] font-semibold text-white">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate" title={n.target}>{n.target ?? `${Math.round(n.x)}%, ${Math.round(n.y)}%`}</span>
                  <button
                    type="button"
                    onClick={() => setNotes((prev) => prev.filter((x) => x.id !== n.id))}
                    aria-label={desktopCopy('删除批注', 'Delete note')}
                    className="press rounded p-0.5 hover:bg-hover hover:text-ink"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </div>
                <textarea
                  data-artifact-note
                  value={n.note}
                  onChange={(e) => {
                    const value = e.target.value.slice(0, 500)
                    setNotes((prev) => prev.map((x) => (x.id === n.id ? { ...x, note: value } : x)))
                  }}
                  rows={2}
                  placeholder={desktopCopy('要怎么改？', 'What should change?')}
                  className="mt-1 w-full resize-none rounded-md border border-line bg-main px-2 py-1 text-[12.5px] text-ink outline-none focus:border-accent-600"
                />
              </li>
            ))}
          </ol>
          <button
            type="button"
            data-artifact-send
            disabled={!message || !current.sendBack}
            onClick={send}
            title={current.sendBack ? undefined : desktopCopy('这个预览不是从对话里打开的', 'This preview was not opened from a chat')}
            className="press inline-flex items-center justify-center gap-1.5 rounded-full bg-accent-600 px-3 py-1.5 text-[12.5px] font-medium text-white disabled:opacity-40"
          >
            <Send className="size-3.5" aria-hidden />
            {desktopCopy('放进输入框发回给 Agent', 'Put in the composer for the agent')}
          </button>
        </aside>
      </div>
    </Dialog>
  )
}
