import { desktopCopy } from '@/lib/desktopCopy'
import { cn } from '@/lib/cn'

export interface AcpGatewayValue {
  url: string
  authKind: 'token' | 'password'
  /** Typed by the user; empty = keep the stored one (when `hasStoredSecret`). */
  secret: string
}

/** Plain `ws://` to anything but this computer sends the token unencrypted. */
export function isInsecureRemoteGateway(url: string): boolean {
  const value = url.trim()
  if (!value) return false
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `ws://${value}`)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    return !(host === 'localhost' || host === '::1' || /^127\./.test(host))
  } catch {
    return false
  }
}

/**
 * Gateway address and secret for a bridge-style ACP agent (OpenClaw). The
 * secret only travels to the main process, which encrypts it with the system
 * keychain and hands it to the CLI as an environment variable.
 */
export function AcpGatewayFields({
  value,
  onChange,
  hasStoredSecret,
  disabled
}: {
  value: AcpGatewayValue
  onChange: (value: AcpGatewayValue) => void
  hasStoredSecret?: boolean
  disabled?: boolean
}) {
  const inputClass =
    'h-9 w-full rounded-lg border border-line bg-surface px-2.5 font-mono text-[12px] text-ink outline-none focus:border-accent-600'
  const secretLabel = value.authKind === 'password' ? desktopCopy('网关密码', 'Gateway password') : desktopCopy('网关令牌', 'Gateway token')
  return (
    <div className="flex flex-col gap-3">
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('网关地址', 'Gateway URL')}
        <input
          value={value.url}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, url: event.target.value })}
          placeholder={desktopCopy('wss://网关主机:18789，留空则用 openclaw 本机配置', 'wss://gateway-host:18789; empty = openclaw’s own config')}
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>
      {isInsecureRemoteGateway(value.url) && (
        <p className="rounded-lg bg-status-attention/10 px-2.5 py-2 text-[12px] text-status-attention-ink">
          {desktopCopy(
            'ws:// 不加密，令牌会明文经过网络。远程网关请用 wss://（例如放在 Caddy/Nginx 的 HTTPS 后面）。',
            'ws:// is unencrypted, so the token crosses the network in clear text. Use wss:// for a remote gateway.'
          )}
        </p>
      )}
      <div className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('认证方式', 'Authentication')}
        <div className="flex gap-1.5">
          {(['token', 'password'] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              disabled={disabled}
              onClick={() => onChange({ ...value, authKind: kind })}
              className={cn(
                'rounded-lg border px-2.5 py-1 text-[12px]',
                value.authKind === kind ? 'border-accent-600 bg-accent-50 text-accent-600' : 'border-line bg-surface text-ink-secondary'
              )}
            >
              {kind === 'token' ? desktopCopy('令牌', 'Token') : desktopCopy('密码', 'Password')}
            </button>
          ))}
        </div>
      </div>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {secretLabel}
        <input
          type="password"
          value={value.secret}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, secret: event.target.value })}
          placeholder={
            hasStoredSecret
              ? desktopCopy('已保存，留空则保持不变', 'Saved; leave empty to keep it')
              : desktopCopy('网关的 gateway.auth.token（未开认证可留空）', 'The gateway’s gateway.auth.token (empty if auth is off)')
          }
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>
    </div>
  )
}
