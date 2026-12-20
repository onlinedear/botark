import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, LogOut, Plus, RefreshCw, SlidersHorizontal, Trash2 } from 'lucide-react'
import { getPlatform, isGatewayAcpPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import type { AcpAuthStatus, AcpDetection, AcpGatewayConfig, AcpPresetId } from '@shared/ipc'
import { AcpGatewayFields, type AcpGatewayValue } from './AcpGatewayFields'
import { Button } from '@/components/ui/Button'
import { StatusDot } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useBotStore } from '@/store/botStore'
import { AcpSessionSettings, type AcpSessionSettingsValue } from './AcpSessionSettings'

/**
 * Settings → local ACP agent (Kiro CLI, …): configured accounts, each one a
 * CLI process bound to a working directory. Adding goes through New bot;
 * here you re-check, change permissions / model / mode, disconnect or remove.
 */
export function AcpAccountsSettingsPanel({ platformId }: { platformId: AcpPresetId & PlatformId }) {
  useDesktopLocale()
  const platform = getPlatform(platformId)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const disconnectAccount = useBotStore((s) => s.disconnectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const removeBot = useBotStore((s) => s.removeBot)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)

  const myAccounts = Object.values(accounts).filter((a) => a.platformId === platformId)
  const myBots = bots.filter((b) => b.platformId === platformId)

  const [metaMap, setMetaMap] = useState<Record<string, AcpAuthStatus>>({})
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const usesGateway = isGatewayAcpPlatform(platformId)
  const [editing, setEditing] = useState<{
    accountId: string
    detection?: AcpDetection
    value: AcpSessionSettingsValue
    gateway: AcpGatewayValue
  } | null>(null)
  /** Gateway part of a configure/detect request; an empty secret keeps the stored one (same URL only). */
  const gatewayRequest = (gateway: AcpGatewayValue): AcpGatewayConfig | undefined =>
    usesGateway
      ? {
          url: gateway.url.trim() || undefined,
          authKind: gateway.authKind,
          secret: gateway.secret.trim() || undefined,
          keepSecret: !gateway.secret.trim()
        }
      : undefined
  const [saving, setSaving] = useState(false)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()

  const refreshMeta = useCallback(async () => {
    const acp = getBridge()?.acp
    if (!acp?.listAccounts) return
    try {
      const list = await acp.listAccounts()
      const next: Record<string, AcpAuthStatus> = {}
      for (const item of list) if (item.presetId === platformId) next[item.accountId] = item
      setMetaMap(next)
    } catch {
      /* ignore */
    }
  }, [platformId])

  // Re-read when an account is added or removed (the list can change while this page is open).
  useEffect(() => {
    void refreshMeta()
  }, [refreshMeta, myAccounts.length])

  const clearNotes = () => {
    setError(undefined)
    setHint(undefined)
  }

  const handleRecheck = async (accountId: string) => {
    setCheckingId(accountId)
    clearNotes()
    try {
      await connectAccount(accountId)
      await refreshMeta()
      setHint(desktopCopy('已重新检查 {0}', 'Rechecked {0}', [platform.name]))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingId(null)
    }
  }

  const startEdit = async (accountId: string) => {
    const meta = metaMap[accountId]
    clearNotes()
    const value: AcpSessionSettingsValue = {
      access: meta?.access ?? 'ask',
      model: meta?.model ?? '',
      mode: meta?.mode ?? ''
    }
    const gateway: AcpGatewayValue = { url: meta?.gateway?.url ?? '', authKind: meta?.gateway?.authKind ?? 'token', secret: '' }
    setEditing({ accountId, value, gateway })
    await runDetect(accountId, gateway)
  }

  const runDetect = async (accountId: string, gateway: AcpGatewayValue) => {
    const meta = metaMap[accountId]
    const acp = getBridge()?.acp
    if (!acp?.detect) return
    setEditing((prev) => (prev?.accountId === accountId ? { ...prev, detection: undefined } : prev))
    try {
      const detection = await acp.detect({
        presetId: platformId,
        cwd: meta?.cwd,
        binaryPath: meta?.binaryPath,
        accountId,
        gateway: gatewayRequest(gateway)
      })
      setEditing((prev) => (prev?.accountId === accountId ? { ...prev, detection } : prev))
      if (!detection.reachable) setError(detection.error)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const saveEdit = async () => {
    const acp = getBridge()?.acp
    if (!editing || !acp?.configure) return
    const meta = metaMap[editing.accountId]
    setSaving(true)
    clearNotes()
    try {
      await acp.configure({
        accountId: editing.accountId,
        presetId: platformId,
        cwd: meta?.cwd,
        binaryPath: meta?.binaryPath,
        displayName: meta?.displayName,
        access: editing.value.access,
        model: editing.value.model || undefined,
        mode: editing.value.mode || undefined,
        gateway: gatewayRequest(editing.gateway)
      })
      await connectAccount(editing.accountId)
      await refreshMeta()
      setEditing(null)
      setHint(desktopCopy('已保存，新设置从下一条消息起生效', 'Saved. The new settings apply from the next message.'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDisconnect = async (accountId: string) => {
    clearNotes()
    await disconnectAccount(accountId)
    await refreshMeta()
    setHint(desktopCopy('已断开（保留配置，可随时重新检查）', 'Disconnected. Configuration kept; re-check anytime.'))
  }

  const handleRemoveAccount = async (accountId: string) => {
    const ownedBots = myBots.filter((b) => b.accountIds.includes(accountId))
    await signOutAccount(accountId)
    for (const bot of ownedBots) await removeBot(bot.id)
    await refreshMeta()
    setHint(desktopCopy('已移除该账号和它的 Bot', 'Removed the account and its bots'))
  }

  const accessLabel = (meta?: AcpAuthStatus) =>
    meta?.access === 'agent-rules'
      ? desktopCopy('按 CLI 规则', 'CLI rules')
      : desktopCopy('每次确认', 'Ask every time')

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">
            {desktopCopy('{0} 管理', '{0} management', [platform.name])}
          </h2>
          <p className="mt-0.5 text-[13px] text-ink-secondary">
            {usesGateway
              ? desktopCopy(
                  '本机 openclaw acp 桥接到 OpenClaw 网关；网关令牌用系统钥匙串加密保存',
                  'openclaw acp on this computer bridges to an OpenClaw gateway; the gateway token is encrypted with the system keychain.'
                )
              : desktopCopy(
                  '本机 CLI 通过 ACP 协议接入；沿用 CLI 自己的登录，不保存任何凭据',
                  'The CLI on this computer, connected over ACP. It keeps its own login; no credentials are stored.'
                )}
          </p>
        </div>
        <Button
          size="sm"
          variant="primary"
          onClick={() => {
            setSettingsOpen(false)
            setAddBotOpen(true, platformId)
          }}
        >
          <Plus className="size-3.5" />
          {desktopCopy('添加 {0}', 'Add {0}', [platform.name])}
        </Button>
      </div>

      {hint && (
        <div className="flex items-center gap-2 rounded-xl border border-status-online/30 bg-status-online/8 px-3.5 py-2.5 text-[12.5px] text-status-online-ink">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{desktopNotice(hint)}</span>
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {desktopNotice(error)}
        </div>
      )}

      {myAccounts.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-4 text-[13px] text-ink-secondary shadow-soft">
          {desktopCopy('还没有连接 {0}。点击上方「添加」，或用新建 Bot（+）。', 'No {0} connected yet. Use Add above, or New bot (+).', [
            platform.name
          ])}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {myAccounts.map((acc) => {
            const meta = metaMap[acc.id]
            const ownedBots = myBots.filter((b) => b.accountIds.includes(acc.id))
            const isChecking = checkingId === acc.id
            const isEditing = editing?.accountId === acc.id
            return (
              <div key={acc.id} className="flex flex-col gap-2.5 rounded-2xl border border-line bg-surface p-4 shadow-soft">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <StatusDot status={acc.status} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[14px] font-semibold text-ink">
                          {acc.label || acc.displayName || platform.name}
                        </span>
                        <span className="rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-600">
                          {accessLabel(meta)}
                        </span>
                        {meta?.model && (
                          <span className="rounded-full bg-sunken px-2 py-0.5 font-mono text-[10.5px] text-ink-muted">{meta.model}</span>
                        )}
                      </div>
                      <p className="truncate font-mono text-[11.5px] text-ink-muted">
                        {usesGateway
                          ? `${meta?.gateway?.url || desktopCopy('openclaw 本机配置', 'openclaw config')}${
                              meta?.gateway?.hasSecret ? ` · ${desktopCopy('已保存令牌', 'token saved')}` : ''
                            }`
                          : meta?.cwd || acc.handle}
                        {meta?.binaryPath ? ` · ${meta.binaryPath}` : ''}
                      </p>
                      {(meta?.error || acc.statusDetail) && (
                        <p className="truncate text-[11.5px] text-status-error">{desktopNotice(meta?.error || acc.statusDetail || '')}</p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button size="sm" variant="secondary" disabled={isChecking} onClick={() => void handleRecheck(acc.id)}>
                      <RefreshCw className={cn('size-3.5', isChecking && 'animate-spin')} />
                      {desktopCopy('重新检查', 'Re-check')}
                    </Button>
                    <Button size="sm" variant="secondary" disabled={isEditing} onClick={() => void startEdit(acc.id)}>
                      <SlidersHorizontal className="size-3.5" />
                      {desktopCopy('设置', 'Settings')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void handleDisconnect(acc.id)}>
                      <LogOut className="size-3.5" />
                      {desktopCopy('断开', 'Disconnect')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={desktopCopy('移除', 'Remove')}
                      className="text-status-error hover:bg-status-error/10"
                      onClick={() => void handleRemoveAccount(acc.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {isEditing && editing && (
                  <div className="flex flex-col gap-3 border-t border-line/70 pt-3">
                    {usesGateway && (
                      <>
                        <AcpGatewayFields
                          value={editing.gateway}
                          onChange={(gateway) => setEditing((prev) => (prev ? { ...prev, gateway } : prev))}
                          hasStoredSecret={Boolean(meta?.gateway?.hasSecret) && editing.gateway.url.trim() === (meta?.gateway?.url ?? '')}
                          disabled={saving}
                        />
                        <div className="flex justify-end">
                          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void runDetect(acc.id, editing.gateway)}>
                            <RefreshCw className="size-3.5" />
                            {desktopCopy('检查连接', 'Check connection')}
                          </Button>
                        </div>
                      </>
                    )}
                    {!editing.detection && (
                      <p className="text-[12px] text-ink-secondary">{desktopCopy('正在读取模型和模式列表…', 'Loading models and modes…')}</p>
                    )}
                    <AcpSessionSettings
                      value={editing.value}
                      onChange={(value) => setEditing((prev) => (prev ? { ...prev, value } : prev))}
                      supportsAsk={editing.detection?.supportsAsk ?? true}
                      models={editing.detection?.models}
                      defaultModel={editing.detection?.defaultModel}
                      modes={editing.detection?.modes}
                      defaultMode={editing.detection?.defaultMode}
                      disabled={saving}
                    />
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(null)}>
                        {desktopCopy('取消', 'Cancel')}
                      </Button>
                      <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveEdit()}>
                        {saving ? desktopCopy('正在保存…', 'Saving…') : desktopCopy('保存', 'Save')}
                      </Button>
                    </div>
                  </div>
                )}

                {ownedBots.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 border-t border-line/70 pt-2.5">
                    {ownedBots.map((bot) => (
                      <button
                        key={bot.id}
                        type="button"
                        onClick={() => selectBot(bot.id)}
                        className="rounded-lg border border-line bg-main px-2.5 py-1 text-[12px] text-ink hover:bg-hover"
                      >
                        {bot.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
