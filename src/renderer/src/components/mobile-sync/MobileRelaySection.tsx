import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useEffect, useState } from 'react'
import type { MobileRelayConfig, MobileRelayStatusView, MobileSyncStateView } from '@shared/mobileSync'
import { Globe, Wifi } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'

const DEFAULTS: MobileRelayConfig = { mode: 'lan', sshHost: '', remotePort: 19480, publicUrl: '' }

function statusLine(relay: MobileRelayStatusView | undefined, running: boolean): { text: string; tone: 'ok' | 'warn' | 'muted' | 'error' } {
  if (!relay || relay.mode !== 'server') return { text: desktopCopy("仅同一网络内的手机能连上", "Only phones on the same network can connect"), tone: 'muted' }
  if (!running) return { text: desktopCopy("同步桥未运行，隧道未建立", "Sync bridge is off, so the tunnel is down"), tone: 'muted' }
  if (relay.status === 'connecting') return { text: desktopCopy("正在连接服务器…", "Connecting to the server…"), tone: 'warn' }
  if (relay.status === 'error') return { text: relay.error || desktopCopy("隧道断开，稍后自动重连", "Tunnel dropped; retrying automatically"), tone: 'error' }
  if (relay.status === 'up' && relay.verified) return { text: desktopCopy("已连通：手机可通过 {0} 访问这台电脑", "Connected: phones reach this computer through {0}", [relay.publicUrl]), tone: 'ok' }
  if (relay.status === 'up') return { text: relay.error || desktopCopy("隧道已建立，正在验证公网地址…", "Tunnel is up; checking the public address…"), tone: relay.error ? 'error' : 'warn' }
  return { text: desktopCopy("未连接", "Not connected"), tone: 'muted' }
}

/**
 * Relay setting: LAN only, or the user's own server (Link keeps an SSH reverse
 * tunnel to it and adds its public https origin to the pairing QR code).
 */
export function MobileRelaySection({ state, onState }: { state: MobileSyncStateView | null; onState: (s: MobileSyncStateView) => void }) {
  useDesktopLocale()
  const relay = state?.relay
  const [form, setForm] = useState<MobileRelayConfig>(DEFAULTS)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()

  // Load the saved config into the form once it arrives (and after an external change).
  const savedKey = relay ? `${relay.mode}|${relay.sshHost}|${relay.remotePort}|${relay.publicUrl}` : ''
  useEffect(() => {
    if (relay) setForm({ mode: relay.mode, sshHost: relay.sshHost, remotePort: relay.remotePort, publicUrl: relay.publicUrl })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey])

  const save = async (next: MobileRelayConfig) => {
    const sync = getBridge()?.mobileSync
    if (!sync) return
    setSaving(true)
    setError(undefined)
    try {
      onState(await sync.setRelayConfig(next))
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
    } finally {
      setSaving(false)
    }
  }

  const chooseMode = (mode: MobileRelayConfig['mode']) => {
    const next = { ...form, mode }
    setForm(next)
    // Switching back to LAN applies at once; the server mode waits for its fields.
    if (mode === 'lan' && relay?.mode !== 'lan') void save(next)
  }

  const dirty =
    !relay ||
    form.mode !== relay.mode ||
    form.sshHost !== relay.sshHost ||
    form.remotePort !== relay.remotePort ||
    form.publicUrl !== relay.publicUrl
  const line = statusLine(relay, Boolean(state?.running))
  const inputCls =
    'h-8 w-full rounded-lg bg-surface px-2.5 font-mono text-[12px] text-ink ring-1 ring-line/70 outline-none focus:ring-accent/60'

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
      <div>
        <h3 className="text-[13.5px] font-semibold text-ink">{desktopCopy("外网访问", "Remote access")}</h3>
        <p className="mt-0.5 text-[12px] text-ink-secondary">
          {desktopCopy(
            "手机连不上这台电脑时（公司 Wi-Fi 隔离设备、在外面用流量），可以经你自己的服务器中转。电脑主动连出去，不用开放任何端口。",
            "When the phone cannot reach this computer (Wi-Fi client isolation, mobile data), relay through your own server. The computer connects out, so no port is opened here."
          )}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {([
          ['lan', Wifi, desktopCopy("仅局域网", "LAN only"), desktopCopy("手机和电脑在同一网络", "Phone and computer on the same network")],
          ['server', Globe, desktopCopy("自己的服务器", "My own server"), desktopCopy("通过 SSH 隧道和 HTTPS 中转", "Through an SSH tunnel and HTTPS")]
        ] as const).map(([mode, Icon, title, sub]) => (
          <button
            key={mode}
            type="button"
            disabled={saving}
            onClick={() => chooseMode(mode)}
            className={cn(
              'flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-left ring-1 transition-colors',
              form.mode === mode ? 'bg-main ring-accent/60' : 'bg-main/50 ring-line/50 hover:bg-main'
            )}
          >
            <Icon className={cn('mt-0.5 size-4 shrink-0', form.mode === mode ? 'text-accent' : 'text-ink-muted')} />
            <span>
              <span className="block text-[12.5px] font-medium text-ink">{title}</span>
              <span className="block text-[11.5px] text-ink-muted">{sub}</span>
            </span>
          </button>
        ))}
      </div>

      {form.mode === 'server' && (
        <div className="flex flex-col gap-2.5 rounded-xl bg-main px-3.5 py-3 ring-1 ring-line/50">
          <div className="grid gap-2.5 md:grid-cols-[1fr_120px]">
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] text-ink-muted">{desktopCopy("SSH 主机（~/.ssh/config 里的别名，或 user@host）", "SSH host (alias from ~/.ssh/config, or user@host)")}</span>
              <input className={inputCls} value={form.sshHost} placeholder="my-vps" spellCheck={false}
                onChange={(e) => setForm({ ...form, sshHost: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] text-ink-muted">{desktopCopy("服务器端口", "Server port")}</span>
              <input className={inputCls} value={String(form.remotePort)} inputMode="numeric"
                onChange={(e) => setForm({ ...form, remotePort: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] text-ink-muted">{desktopCopy("公网地址（https，不带路径）", "Public address (https, no path)")}</span>
            <input className={inputCls} value={form.publicUrl} placeholder="https://example.com" spellCheck={false}
              onChange={(e) => setForm({ ...form, publicUrl: e.target.value })} />
          </label>
          <p className="text-[11.5px] leading-[17px] text-ink-muted">
            {desktopCopy(
              "服务器上要先配好反向代理：把 {0}/api/mobile/v1/* 转发到 127.0.0.1:{1}。SSH 需要已经能免密登录。开启后，Link 启动时会自动打开手机同步和隧道。",
              "The server needs a reverse-proxy route forwarding {0}/api/mobile/v1/* to 127.0.0.1:{1}, and SSH must already log in with a key. While on, Link starts mobile sync and the tunnel at launch.",
              [form.publicUrl || 'https://…', form.remotePort || '…']
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="primary" disabled={saving || !dirty} onClick={() => void save(form)}>
              {saving ? desktopCopy("保存中…", "Saving…") : desktopCopy("保存并连接", "Save and connect")}
            </Button>
          </div>
        </div>
      )}

      <p
        className={cn(
          'text-[12px]',
          line.tone === 'ok' && 'text-status-online-ink',
          line.tone === 'warn' && 'text-ink-secondary',
          line.tone === 'muted' && 'text-ink-muted',
          line.tone === 'error' && 'text-status-error'
        )}
      >
        {line.text}
      </p>
      {error && <p className="text-[12px] text-status-error">{desktopNotice(error)}</p>}
    </div>
  )
}
