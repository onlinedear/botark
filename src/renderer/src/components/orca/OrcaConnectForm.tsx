import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, RefreshCw } from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import type { OrcaBotInfo } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'

interface OrcaConnectFormProps {
  accountId: string
  onConnected: (info: { handle: string; displayName: string }) => void
}

/**
 * Connect one Orca bot through the local `orca` CLI. Detection runs
 * `orca status` + `orca bot list` in the main process; the user picks a
 * bot (or types its name) and optionally a paired host (`--environment`)
 * and a custom binary path. No credentials are entered or stored.
 */
export function OrcaConnectForm({ accountId, onConnected }: OrcaConnectFormProps) {
  useDesktopLocale()
  const [binaryPath, setBinaryPath] = useState('')
  const [environment, setEnvironment] = useState('')
  const [botName, setBotName] = useState('')
  const [bots, setBots] = useState<OrcaBotInfo[]>([])
  const [detecting, setDetecting] = useState(false)
  const [detected, setDetected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const detect = useCallback(async () => {
    const orca = getBridge()?.orca
    if (!orca?.detectLocal) {
      setError(desktopCopy('请在 Electron 桌面端中连接 Orca。', 'Connect Orca in the desktop app.'))
      return
    }
    setDetecting(true)
    setError(undefined)
    try {
      const info = await orca.detectLocal({
        binaryPath: binaryPath.trim() || undefined,
        environment: environment.trim() || undefined
      })
      setDetected(true)
      setBots(info.bots)
      if (!info.reachable) {
        setError(
          info.error ||
            desktopCopy(
              '无法连接 Orca。请确认 Orca 正在运行，并已在 Orca「设置 → 通用 → Orca CLI」中注册命令行工具。',
              'Could not reach Orca. Make sure Orca is running and the CLI is registered under Settings → General → Orca CLI.'
            )
        )
      } else if (info.bots.length === 1) {
        setBotName((prev) => prev || info.bots[0]!.name)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDetecting(false)
    }
  }, [binaryPath, environment])

  useEffect(() => {
    void detect()
    // Detect once on open with defaults; re-detect is explicit after edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const orca = getBridge()?.orca
    if (!orca?.configure) {
      setError(desktopCopy('请在 Electron 桌面端中连接 Orca。', 'Connect Orca in the desktop app.'))
      return
    }
    if (!botName.trim()) {
      setError(desktopCopy('请选择或输入 Orca Bot 名称。', 'Pick or type an Orca bot name.'))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const status = await orca.configure({
        accountId,
        binaryPath: binaryPath.trim() || undefined,
        environment: environment.trim() || undefined,
        botName: botName.trim(),
        displayName: botName.trim()
      })
      if (!status.signedIn) {
        setError(status.error || desktopCopy('无法连接到该 Orca Bot。', 'Could not connect to that Orca bot.'))
        return
      }
      onConnected({
        handle: status.handle || botName.trim(),
        displayName: status.displayName || botName.trim()
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const inputClass =
    'h-9 w-full rounded-lg border border-line bg-surface px-2.5 text-[13px] text-ink outline-none focus:border-accent-600'

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 pt-1">
      <div className="flex items-center gap-2">
        <PlatformGlyph platform={getPlatform('orca')} size="sm" className="size-4" />
        <span className="text-[13.5px] font-semibold text-ink">
          {desktopCopy('通过本机 CLI 连接 Orca Bot', 'Orca bot via local CLI')}
        </span>
        {detected && bots.length > 0 && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-secondary">
            <CheckCircle2 className="size-3.5" aria-hidden />
            {desktopCopy('发现 {0} 个 Bot', '{0} bot(s) found', [bots.length])}
          </span>
        )}
      </div>
      <p className="text-[12px] leading-relaxed text-ink-secondary">
        {desktopCopy(
          'Link 通过官方 orca CLI 与正在运行的 Orca 通信，不保存任何凭据；审批暂在 Orca 应用中处理。',
          'Link talks to your running Orca through the documented orca CLI. No credentials are stored. Approvals stay in the Orca app for now.'
        )}
      </p>

      {bots.length > 0 && (
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={desktopCopy('Orca Bot 列表', 'Orca bots')}>
          {bots.map((bot) => (
            <button
              key={bot.id || bot.name}
              type="button"
              role="radio"
              aria-checked={botName === bot.name}
              onClick={() => setBotName(bot.name)}
              className={cn(
                'press rounded-full border px-2 py-1 text-[12px] transition-colors',
                botName === bot.name
                  ? 'border-accent-600 bg-accent-50 text-ink'
                  : 'border-line bg-surface text-ink-secondary hover:border-line-strong'
              )}
            >
              {bot.name}
              {bot.model ? <span className="text-ink-muted"> · {bot.model}</span> : null}
            </button>
          ))}
        </div>
      )}

      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('Bot 名称', 'Bot name')}
        <input
          value={botName}
          onChange={(event) => setBotName(event.target.value)}
          placeholder="e.g. scout"
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('配对主机（可选）', 'Paired host (optional)')}
        <input
          value={environment}
          onChange={(event) => setEnvironment(event.target.value)}
          placeholder={desktopCopy('例如 mini — 留空表示本机', 'e.g. mini — leave empty for this computer')}
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('orca 可执行文件路径（可选）', 'orca binary path (optional)')}
        <input
          value={binaryPath}
          onChange={(event) => setBinaryPath(event.target.value)}
          placeholder={desktopCopy('orca（从 PATH 查找）', 'orca (from PATH)')}
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>

      {error && (
        <p role="alert" className="text-[12px] text-status-error">
          {desktopNotice(error)}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={detecting} onClick={() => void detect()}>
          <RefreshCw className={cn('size-3.5', detecting && 'animate-spin')} aria-hidden />
          {detecting ? desktopCopy('正在检查…', 'Checking…') : desktopCopy('重新检查', 'Re-check')}
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={busy || !botName.trim()}>
          {busy ? desktopCopy('正在连接…', 'Connecting…') : desktopCopy('连接并继续', 'Connect & Continue')}
        </Button>
      </div>
    </form>
  )
}
