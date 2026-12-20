import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, RefreshCw } from 'lucide-react'
import { getPlatform, isGatewayAcpPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import type { AcpDetection, AcpGatewayConfig, AcpPresetId } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { AcpGatewayFields, type AcpGatewayValue } from './AcpGatewayFields'
import { AcpSessionSettings, type AcpSessionSettingsValue } from './AcpSessionSettings'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'

interface AcpConnectFormProps {
  accountId: string
  presetId: AcpPresetId & PlatformId
  onConnected: (info: { handle: string; displayName: string }) => void
}

/**
 * Connect a local ACP agent (Kiro CLI, …). Detection starts the CLI in ACP
 * mode in the main process and checks `initialize` + `session/new` without
 * sending a prompt. The user picks the working directory; the CLI keeps its
 * own login, so nothing secret is entered here.
 */
export function AcpConnectForm({ accountId, presetId, onConnected }: AcpConnectFormProps) {
  useDesktopLocale()
  const platform = getPlatform(presetId)
  const usesGateway = isGatewayAcpPlatform(presetId)
  const [gateway, setGateway] = useState<AcpGatewayValue>({ url: '', authKind: 'token', secret: '' })
  const gatewayRequest = (): AcpGatewayConfig | undefined =>
    usesGateway ? { url: gateway.url.trim() || undefined, authKind: gateway.authKind, secret: gateway.secret.trim() || undefined } : undefined
  const [cwd, setCwd] = useState('')
  const [binaryPath, setBinaryPath] = useState('')
  const [detection, setDetection] = useState<AcpDetection>()
  const [settings, setSettings] = useState<AcpSessionSettingsValue>({ access: 'ask', model: '', mode: '' })
  const [detecting, setDetecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const detect = useCallback(async () => {
    const acp = getBridge()?.acp
    if (!acp?.detect) {
      setError(desktopCopy('请在 Electron 桌面端中连接本机 Agent。', 'Connect local agents in the desktop app.'))
      return
    }
    setDetecting(true)
    setError(undefined)
    try {
      const info = await acp.detect({
        presetId,
        cwd: cwd.trim() || undefined,
        binaryPath: binaryPath.trim() || undefined,
        gateway: gatewayRequest()
      })
      setDetection(info)
      if (!cwd.trim() && info.cwd) setCwd(info.cwd)
      if (!info.reachable) setError(info.error || desktopCopy('无法启动该 Agent。', 'Could not start the agent.'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDetecting(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetId, cwd, binaryPath, gateway])

  useEffect(() => {
    // A gateway agent needs its address first; checking with empty fields only produces a connection error.
    if (usesGateway) return
    void detect()
    // Detect once on open with defaults; re-detect is explicit after edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const acp = getBridge()?.acp
    if (!acp?.configure) {
      setError(desktopCopy('请在 Electron 桌面端中连接本机 Agent。', 'Connect local agents in the desktop app.'))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const status = await acp.configure({
        accountId,
        presetId,
        cwd: cwd.trim() || undefined,
        binaryPath: binaryPath.trim() || undefined,
        displayName: platform.name,
        access: detection?.supportsAsk ? settings.access : 'agent-rules',
        model: settings.model || undefined,
        mode: settings.mode || undefined,
        gateway: gatewayRequest()
      })
      if (!status.signedIn) {
        setError(status.error || desktopCopy('无法连接该 Agent。', 'Could not connect the agent.'))
        return
      }
      onConnected({ handle: status.handle || status.cwd || '', displayName: status.displayName || platform.name })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const inputClass =
    'h-9 w-full rounded-lg border border-line bg-surface px-2.5 text-[13px] text-ink outline-none focus:border-accent-600'
  const ready = Boolean(detection?.reachable)

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 pt-1">
      <div className="flex items-center gap-2">
        <PlatformGlyph platform={platform} size="sm" className="size-4" />
        <span className="text-[13.5px] font-semibold text-ink">
          {usesGateway
            ? desktopCopy('连接 {0} 网关', 'Connect an {0} gateway', [platform.name])
            : desktopCopy('通过本机 CLI 连接 {0}', 'Connect {0} on this computer', [platform.name])}
        </span>
        {ready && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-secondary">
            <CheckCircle2 className="size-3.5" aria-hidden />
            {detection?.agentVersion
              ? desktopCopy('已就绪 · v{0}', 'Ready · v{0}', [detection.agentVersion])
              : desktopCopy('已就绪', 'Ready')}
          </span>
        )}
      </div>
      <p className="text-[12px] leading-relaxed text-ink-secondary">
        {usesGateway
          ? desktopCopy(
              'Link 在本机启动 openclaw acp，由它把消息转给你的 OpenClaw 网关；智能体、模型和工具都在网关上运行。令牌用系统钥匙串加密保存，执行审批会在对话里弹出卡片。',
              'Link runs openclaw acp on this computer, which forwards to your OpenClaw gateway; the agent, model and tools run there. The token is encrypted with the system keychain. Exec approvals show up as cards in the chat.'
            )
          : desktopCopy(
              'Link 通过 ACP 协议启动本机的 CLI，沿用它自己的登录，不保存任何凭据。需要确认的操作会在对话里弹出卡片。',
              'Link starts the CLI on this computer over ACP and reuses its own login; no credentials are stored. Actions that need confirming show up as cards in the chat.'
            )}
      </p>
      {usesGateway && <AcpGatewayFields value={gateway} onChange={setGateway} disabled={busy || detecting} />}
      {detection?.needsLogin && (
        <p className="rounded-lg bg-status-attention/10 px-2.5 py-2 text-[12px] text-status-attention-ink">
          {desktopCopy('CLI 还没登录。先在终端登录，再点「重新检查」。', 'The CLI is not signed in. Sign in from a terminal, then re-check.')}
        </p>
      )}

      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('工作目录', 'Working directory')}
        <input
          value={cwd}
          onChange={(event) => setCwd(event.target.value)}
          placeholder={desktopCopy('绝对路径，留空为用户主目录', 'Absolute path; empty = home directory')}
          spellCheck={false}
          autoComplete="off"
          className={cn(inputClass, 'font-mono text-[12px]')}
        />
      </label>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('可执行文件路径（可选）', 'Binary path (optional)')}
        <input
          value={binaryPath}
          onChange={(event) => setBinaryPath(event.target.value)}
          placeholder={detection?.binaryPath || desktopCopy('自动查找', 'Auto-detect')}
          spellCheck={false}
          autoComplete="off"
          className={cn(inputClass, 'font-mono text-[12px]')}
        />
      </label>

      {ready && (
        <AcpSessionSettings
          value={settings}
          onChange={setSettings}
          supportsAsk={Boolean(detection?.supportsAsk)}
          models={detection?.models}
          defaultModel={detection?.defaultModel}
          modes={detection?.modes}
          defaultMode={detection?.defaultMode}
          disabled={busy}
        />
      )}

      {error && (
        <p role="alert" className="text-[12px] text-status-error">
          {desktopNotice(error)}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={detecting} onClick={() => void detect()}>
          <RefreshCw className={cn('size-3.5', detecting && 'animate-spin')} aria-hidden />
          {detecting
            ? desktopCopy('正在检查…', 'Checking…')
            : usesGateway && !detection
              ? desktopCopy('检查连接', 'Check connection')
              : desktopCopy('重新检查', 'Re-check')}
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={busy || detecting || !ready}>
          {busy ? desktopCopy('正在连接…', 'Connecting…') : desktopCopy('连接并继续', 'Connect & Continue')}
        </Button>
      </div>
    </form>
  )
}
