/**
 * Mobile sync relay through the user's own server.
 *
 * Phones that cannot reach this computer on the LAN (Wi-Fi client isolation, a
 * corporate network, mobile data) reach the sync server through a public HTTPS
 * origin instead. Link keeps an outbound SSH reverse tunnel to that server, so
 * the computer never accepts inbound connections:
 *
 *   phone --TLS--> https://<publicUrl>/api/mobile/v1/*  (reverse proxy on the server)
 *         --> server 127.0.0.1:<remotePort> --ssh -R--> this computer 127.0.0.1:<sync port>
 *
 * The server side (the reverse-proxy route) is configured once by the user;
 * see website/caddy-link-site.conf for a Caddy example.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MobileRelayConfig, MobileRelayStatusView } from '@shared/mobileSync'
import { parseRelayOrigins } from './mobileSyncServer'

export const DEFAULT_RELAY_CONFIG: MobileRelayConfig = {
  mode: 'lan',
  sshHost: '',
  remotePort: 19480,
  publicUrl: ''
}

const SSH_BIN = '/usr/bin/ssh'
const RETRY_MIN_MS = 5_000
const RETRY_MAX_MS = 60_000
/** How long an ssh process must stay alive before its forward counts as established. */
const SETTLE_MS = 3_000

/**
 * Host as written in `~/.ssh/config` or `user@host`. Strict charset and no
 * leading dash, so the value can never be read by ssh as an option.
 */
export function isValidSshHost(host: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/.test(host)
}

/** Validates and normalizes a config coming from the renderer. Throws on bad input. */
export function normalizeRelayConfig(input: unknown): MobileRelayConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const mode = raw.mode === 'server' ? 'server' : 'lan'
  const sshHost = typeof raw.sshHost === 'string' ? raw.sshHost.trim() : ''
  const remotePort = Number(raw.remotePort ?? DEFAULT_RELAY_CONFIG.remotePort)
  const publicUrlRaw = typeof raw.publicUrl === 'string' ? raw.publicUrl.trim() : ''
  const [publicUrl] = parseRelayOrigins(publicUrlRaw)
  if (mode === 'server') {
    if (!isValidSshHost(sshHost)) throw new Error('Invalid SSH host: use an alias from ~/.ssh/config or user@host')
    if (!Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) {
      throw new Error('Server port must be between 1024 and 65535')
    }
    if (!publicUrl) throw new Error('Public URL must be an https:// origin without a path, e.g. https://example.com')
  }
  return {
    mode,
    sshHost: isValidSshHost(sshHost) ? sshHost : '',
    remotePort: Number.isInteger(remotePort) && remotePort >= 1024 && remotePort <= 65535 ? remotePort : DEFAULT_RELAY_CONFIG.remotePort,
    publicUrl: publicUrl ?? ''
  }
}

export function loadRelayConfig(path: string): MobileRelayConfig {
  try {
    if (!existsSync(path)) return { ...DEFAULT_RELAY_CONFIG }
    return normalizeRelayConfig(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return { ...DEFAULT_RELAY_CONFIG }
  }
}

export function saveRelayConfig(path: string, config: MobileRelayConfig): void {
  writeFileSync(path, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
}

export function defaultRelayConfigPath(userData: string): string {
  return join(userData, 'mobile-relay.json')
}

/** ssh arguments for the reverse tunnel. Never prompts: a GUI app has no terminal. */
export function relaySshArgs(config: MobileRelayConfig, localPort: number): string[] {
  return [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-R', `127.0.0.1:${config.remotePort}:127.0.0.1:${localPort}`,
    '--',
    config.sshHost
  ]
}

type Spawn = (cmd: string, args: string[]) => ChildProcess
type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>

export interface MobileRelayTunnelOptions {
  onChange?: (status: MobileRelayStatusView) => void
  spawnImpl?: Spawn
  fetchImpl?: Fetch
}

/** Keeps one `ssh -R` alive while the relay is enabled and the sync server runs. */
export class MobileRelayTunnel {
  private config: MobileRelayConfig = { ...DEFAULT_RELAY_CONFIG }
  private localPort: number | null = null
  private child: ChildProcess | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private verifyTimer: ReturnType<typeof setTimeout> | null = null
  private verifyRetryMs = RETRY_MIN_MS
  private retryMs = RETRY_MIN_MS
  private status: MobileRelayStatusView['status'] = 'off'
  private lastError: string | undefined
  private verified = false
  private stderrTail = ''
  private readonly opts: MobileRelayTunnelOptions

  constructor(opts: MobileRelayTunnelOptions = {}) {
    this.opts = opts
  }

  view(): MobileRelayStatusView {
    return { ...this.config, status: this.status, verified: this.verified, error: this.lastError }
  }

  /** Relay origins to advertise in the pairing QR code. */
  advertisedOrigins(): string[] {
    return this.config.mode === 'server' && this.config.publicUrl ? [this.config.publicUrl] : []
  }

  /** Applies a new config; (re)starts or stops the tunnel as needed. */
  configure(config: MobileRelayConfig, localPort: number | null): void {
    const changed = JSON.stringify(config) !== JSON.stringify(this.config)
    this.config = config
    if (changed || localPort !== this.localPort) {
      this.localPort = localPort
      this.restart()
    }
  }

  stop(): void {
    this.localPort = null
    this.teardown()
    this.setStatus('off')
  }

  private restart(): void {
    this.teardown()
    this.retryMs = RETRY_MIN_MS
    this.lastError = undefined
    this.verified = false
    if (this.config.mode !== 'server' || !this.localPort) {
      this.setStatus('off')
      return
    }
    this.launch()
  }

  private teardown(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    if (this.verifyTimer) clearTimeout(this.verifyTimer)
    this.retryTimer = null
    this.settleTimer = null
    this.verifyTimer = null
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) child.kill('SIGTERM')
  }

  private launch(): void {
    if (!this.localPort || this.config.mode !== 'server') return
    this.setStatus('connecting')
    this.stderrTail = ''
    const spawnImpl = this.opts.spawnImpl ?? ((cmd, args) => spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
    let child: ChildProcess
    try {
      child = spawnImpl(SSH_BIN, relaySshArgs(this.config, this.localPort))
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err))
      return
    }
    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-600)
    })
    child.on('error', (err) => {
      if (this.child === child) this.fail(err.message)
    })
    child.on('exit', (code) => {
      if (this.child !== child) return
      this.child = null
      if (this.settleTimer) clearTimeout(this.settleTimer)
      const detail = this.stderrTail.trim().split('\n').filter(Boolean).pop()
      this.fail(detail || `ssh exited (${code ?? 'signal'})`)
    })
    this.settleTimer = setTimeout(() => {
      if (this.child !== child) return
      this.retryMs = RETRY_MIN_MS
      this.verifyRetryMs = RETRY_MIN_MS
      this.lastError = undefined
      this.setStatus('up')
      void this.verify(child)
    }, SETTLE_MS)
  }

  /**
   * Confirms the public origin really reaches this computer (proxy route + tunnel).
   * The remote forward can take a few seconds longer than the ssh process to come
   * up on a long-haul link, so a failure is retried with backoff while the tunnel lives.
   */
  private async verify(child: ChildProcess): Promise<void> {
    const fetchImpl: Fetch = this.opts.fetchImpl ?? ((url, init) => fetch(url, init))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const res = await fetchImpl(`${this.config.publicUrl}/api/mobile/v1/ping`, { signal: controller.signal })
      this.verified = res.ok
      this.lastError = res.ok ? undefined : `${this.config.publicUrl} answered HTTP ${res.status}: check the reverse-proxy route`
    } catch (err) {
      this.verified = false
      this.lastError = `${this.config.publicUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      clearTimeout(timer)
    }
    if (this.child !== child || this.status !== 'up') return
    this.emit()
    if (!this.verified) {
      const delay = this.verifyRetryMs
      this.verifyRetryMs = Math.min(this.verifyRetryMs * 2, RETRY_MAX_MS)
      this.verifyTimer = setTimeout(() => {
        this.verifyTimer = null
        void this.verify(child)
      }, delay)
    }
  }

  private fail(message: string): void {
    this.lastError = message
    this.verified = false
    this.setStatus('error')
    if (this.config.mode !== 'server' || !this.localPort) return
    const delay = this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.launch()
    }, delay)
  }

  private setStatus(status: MobileRelayStatusView['status']): void {
    this.status = status
    this.emit()
  }

  private emit(): void {
    this.opts.onChange?.(this.view())
  }
}
