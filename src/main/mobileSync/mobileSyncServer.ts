/**
 * Zero-Server Local / Tailscale Companion Sync Bridge for BotArk iOS.
 *
 * Runs strictly inside BotArk Desktop (opt-in, no cloud relay server):
 * - Discovers LAN Wi-Fi & Tailscale IPv4 addresses automatically
 * - Issues short-lived 256-bit QR pairing tokens (`link://pair?...`)
 * - Authenticates paired iOS devices with SHA-256 hashed Bearer tokens stored in `mobile-sync-devices.json` (`0600`)
 * - Streams live workspace snapshots, message deltas, tool calls, typing, status & approvals over WebSocket
 * - Relays iOS user sends / stop / new-session / approval decisions into BotArk Desktop's native adapters
 * - Optionally exports AES-256-GCM encrypted Hermes direct-connect credentials (or standalone `.link-sync` AirDrop bundle)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import {
  applyMobileSnapshotPatch,
  buildPairingUri,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ACP_PLATFORM_CAPABILITY,
  MOBILE_SYNC_OPENCLAW_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  ACP_MOBILE_PLATFORM_IDS,
  hiddenMobilePlatforms,
  stripPlatformsFromMobileSnapshot,
  validateMobileRoomCreateInput,
  type DirectHermesCredential,
  type MobileBridgeLiveEvent,
  type MobilePlatformCaps,
  type MobilePlatformId,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncStateView,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch,
  type PairedMobileDeviceView,
  type MobileRelayStatusView
} from '@shared/mobileSync'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import {
  encryptAesGcmCombined,
  fingerprintFromKey,
  generateAes256KeyBase64Url,
  generateRandomToken,
  safeEqualText,
  sha256Hex
} from './mobileSyncCrypto'
import { MobileSnapshotJsonEncoder } from './snapshotJson'

const DEFAULT_PORT = 19472
const PAIR_TTL_MS = 10 * 60 * 1000
const MAX_BODY_BYTES = 16 * 1024 * 1024
const DEVICE_SEEN_UPDATE_MS = 60_000
export const SEND_RETRY_TTL_MS = 2 * 60 * 1000
const SEND_ACK_TIMEOUT_MS = 5_000
const MAX_SEND_RECORDS = 512
const MAX_ROOM_CREATE_RECORDS = 256
const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024
const HEARTBEAT_INTERVAL_MS = 15_000
const WS_HEARTBEAT_PAYLOAD = 'botark'

interface ClientSocket {
  deviceId: string
  awaitingPong: boolean
  ready: boolean
  supportsSnapshotPatch: boolean
  /**
   * Advertised `orca-platform-v1`: this client's platform enum decodes
   * `'orca'`. Clients without it get Orca stripped from every snapshot,
   * never receive snapshot patches (a patch could reintroduce Orca
   * entries), and never receive live events for Orca bots/accounts.
   */
  supportsOrcaPlatform: boolean
  /** Advertised `acp-platform-v1`: decodes `'kiro'` / `'claude-code'`; same rules as Orca. */
  supportsAcpPlatform: boolean
  /** Advertised `openclaw-platform-v1`: decodes `'openclaw'`; same rules as ACP. */
  supportsOpenClawPlatform: boolean
  /** Advertised `room-create-v1`: receives desktop server capabilities in snapshots. */
  supportsRoomCreate: boolean
}

/** Platform capabilities read from an advertised capability set. */
function platformCapsFrom(caps: Set<string>): Required<MobilePlatformCaps> {
  return {
    supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
    supportsAcpPlatform: caps.has(MOBILE_SYNC_ACP_PLATFORM_CAPABILITY),
    supportsOpenClawPlatform: caps.has(MOBILE_SYNC_OPENCLAW_PLATFORM_CAPABILITY)
  }
}

/** Cache/encoding key for a client's platform capabilities. */
function clientPlatformKind(caps: MobilePlatformCaps): string {
  return `${caps.supportsOrcaPlatform ? 'orca' : 'no-orca'}+${caps.supportsAcpPlatform ? 'acp' : 'no-acp'}+${
    caps.supportsOpenClawPlatform ? 'openclaw' : 'no-openclaw'
  }`
}

/** Parses a `caps=a,b` query value into a capability set. */
function parseCapabilities(raw: string | null | undefined): Set<string> {
  return new Set(
    (raw || '')
      .split(',')
      .map((cap) => cap.trim())
      .filter(Boolean)
  )
}

interface PendingSend {
  fingerprint: string
  result?: MobileSendResult
  waiters: Set<(result: MobileSendResult) => void>
  expiresAt: number
}

interface PendingRoomCreate {
  fingerprint: string
  result?: MobileRoomCreateResult
  waiters: Set<(result: MobileRoomCreateResult) => void>
  expiresAt: number
}

interface StoredDeviceRecord {
  deviceId: string
  deviceName: string
  deviceModel?: string
  tokenHash: string
  pairedAtMs: number
  lastSeenAtMs: number
}

interface StoredDeviceFile {
  devices: StoredDeviceRecord[]
}

export interface MobileSyncServerOptions {
  storePath?: string
  defaultPort?: number
  hostName?: string
  appVersion?: string
  getDirectCredentials?: () => DirectHermesCredential[]
  onCommand?: (command: MobileRelayCommand) => void
  onSendMessage?: (command: MobileSendCommand) => Promise<MobileSendResult>
  onSendRoomMessage?: (command: MobileRoomSendCommand) => Promise<MobileSendResult>
  onCreateRoom?: (command: MobileRoomCreateCommand) => Promise<MobileRoomCreateResult>
  sendAckTimeoutMs?: number
  heartbeatIntervalMs?: number
  refreshSnapshot?: () => Promise<void>
  onStateChange?: (state: MobileSyncStateView) => void
  /** Relay origins from the in-app relay setting, advertised after the LAN hosts. */
  /** Desktop OpenClaw account -> direct phone access (setup code / approve the phone's device). */
  onOpenClawProvision?: (request: {
    accountId: string
    deviceId: string
    action: 'setup' | 'approve'
  }) => Promise<{ ok: true; [key: string]: unknown } | { ok: false; status: number; message: string }>
  relayOrigins?: () => string[]
  relayStatus?: () => MobileRelayStatusView
}

export const MOBILE_SEND_UNCONFIRMED = {
  ok: false,
  status: 503,
  message: 'Desktop did not confirm that it queued the message'
} as const

export const MOBILE_ROOM_CREATE_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm room creation'
} as const

/**
 * Rank local IPv4 addresses for iPhone reachability:
 * 1. Primary LAN Wi-Fi (`en0` / `192.168.*` / `10.*` / `172.16-31.*`)
 * 2. Tailscale / CGNAT overlay (`100.64.0.0/10`)
 * Excludes loopback (`127.*`) and link-local (`169.254.*`).
 */
export function discoverReachableLanHosts(): string[] {
  const ifaces = networkInterfaces()
  const scored: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      const ip = entry.address
      if (!ip || seen.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) continue
      seen.add(ip)

      let score = 50
      if (name === 'en0' || name === 'Wi-Fi' || name === 'wlan0') score = 10
      else if (ip.startsWith('192.168.')) score = 20
      else if (ip.startsWith('10.')) score = 25
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score = 30
      else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ip)) score = 35 // Tailscale CGNAT
      scored.push({ ip, score })
    }
  }

  scored.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip))
  return scored.length > 0 ? scored.map((s) => s.ip) : ['127.0.0.1']
}

/** Env var naming public HTTPS relay origins (comma-separated) that forward to this server. */
export const MOBILE_SYNC_RELAY_ENV = 'LINK_MOBILE_SYNC_RELAY_URL'

/**
 * Parse relay origins such as `https://link.cn.com`. Only `https:` origins are
 * accepted: the sync API carries snapshots and device tokens in plain JSON, so
 * anything crossing the public internet must be TLS. Paths are not supported
 * because phones build `<origin>/api/mobile/v1/...` URLs.
 */
export function parseRelayOrigins(raw: string | undefined): string[] {
  const out: string[] = []
  for (const part of (raw || '').split(',')) {
    const text = part.trim()
    if (!text) continue
    try {
      const u = new URL(text)
      if (u.protocol !== 'https:' || u.username || u.password) continue
      if (u.pathname !== '/' || u.search || u.hash) continue
      if (!out.includes(u.origin)) out.push(u.origin)
    } catch {
      /* ignore malformed entries */
    }
  }
  return out
}

/**
 * LAN hosts first (phones prefer the fastest responder), then relays: the
 * in-app relay setting, then the LINK_MOBILE_SYNC_RELAY_URL env fallback.
 */
export function discoverPairingHosts(env: NodeJS.ProcessEnv = process.env, relayOrigins: string[] = []): string[] {
  const relays = [...relayOrigins, ...parseRelayOrigins(env[MOBILE_SYNC_RELAY_ENV])]
  return [...discoverReachableLanHosts(), ...relays.filter((r, i) => relays.indexOf(r) === i)]
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('Payload too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON object expected')
  }
  return parsed as Record<string, unknown>
}

export class MobileSyncServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private lifecycle = Promise.resolve<unknown>(undefined)
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private port: number | null = null
  private hosts: string[] = []
  private pairToken: string | null = null
  private pairKey: string | null = null
  private pairExpiresAtMs: number | null = null
  private includeDirectCredentials = true
  private latestSnapshot: MobileWorkspaceSnapshot
  /** Filtered views of `latestSnapshot` per capability combination, keyed by its identity. */
  private readonly filteredSnapshotCache = new Map<
    string,
    { source: MobileWorkspaceSnapshot; filtered: MobileWorkspaceSnapshot }
  >()
  private syncEpoch: string | undefined
  private syncRevision = 0
  private readonly snapshotJson = new MobileSnapshotJsonEncoder()
  private readonly devices = new Map<string, StoredDeviceRecord>()
  private readonly sockets = new Map<WebSocket, ClientSocket>()
  private readonly sends = new Map<string, PendingSend>()
  private readonly roomCreates = new Map<string, PendingRoomCreate>()
  private readonly options: MobileSyncServerOptions
  private readonly hostLabel: string
  private readonly appVersion: string

  constructor(options: MobileSyncServerOptions = {}) {
    this.options = options
    this.hostLabel = (options.hostName || hostname() || 'Link Desktop').replace(/\.local$/i, '')
    this.appVersion = options.appVersion || '0.8.0'
    this.latestSnapshot = {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: this.hostLabel,
      selectedBotId: null,
      groups: [],
      bots: [],
      accounts: {},
      messages: {},
      approvals: {}
    }
    this.loadDevicesFromDisk()
  }

  private loadDevicesFromDisk(): void {
    if (!this.options.storePath) return
    const file = readJsonFile<StoredDeviceFile>(
      this.options.storePath,
      { devices: [] },
      (raw) => Boolean(raw) && typeof raw === 'object' && Array.isArray((raw as StoredDeviceFile).devices)
    )
    this.devices.clear()
    for (const rec of file.devices) {
      if (rec?.deviceId && rec?.tokenHash) {
        this.devices.set(rec.deviceId, rec)
      }
    }
  }

  private persistDevicesToDisk(): void {
    if (!this.options.storePath) return
    writeJsonAtomic(this.options.storePath, { devices: [...this.devices.values()] }, 0o600)
  }

  private emitState(): void {
    this.options.onStateChange?.(this.getState())
  }

  private authenticateToken(rawToken: string | null | undefined): StoredDeviceRecord | null {
    const clean = (rawToken ?? '').trim()
    if (!clean) return null
    const hash = sha256Hex(clean)
    for (const rec of this.devices.values()) {
      if (safeEqualText(rec.tokenHash, hash)) {
        const now = Date.now()
        if (now - rec.lastSeenAtMs >= DEVICE_SEEN_UPDATE_MS) {
          rec.lastSeenAtMs = now
          this.persistDevicesToDisk()
        }
        return rec
      }
    }
    return null
  }

  private authenticateRequest(req: IncomingMessage): StoredDeviceRecord | null {
    const auth = req.headers['authorization'] || ''
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return this.authenticateToken(auth.slice(7))
    }
    return null
  }

  private rotatePairingSecretsInternal(): void {
    this.pairToken = generateRandomToken(24)
    this.pairKey = generateAes256KeyBase64Url()
    this.pairExpiresAtMs = Date.now() + PAIR_TTL_MS
  }

  getState(): MobileSyncStateView {
    const connectedIds = new Set([...this.sockets.values()].map((client) => client.deviceId))
    const devices: PairedMobileDeviceView[] = [...this.devices.values()]
      .sort((a, b) => b.lastSeenAtMs - a.lastSeenAtMs)
      .map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        deviceModel: d.deviceModel,
        pairedAtMs: d.pairedAtMs,
        lastSeenAtMs: d.lastSeenAtMs,
        connected: connectedIds.has(d.deviceId)
      }))

    const running = Boolean(this.server && this.port)
    const fp = this.pairKey ? fingerprintFromKey(this.pairKey) : '--------'
    const pairUri =
      running && this.port && this.pairToken && this.pairKey && this.hosts.length > 0
        ? buildPairingUri({
            version: 1,
            hosts: this.hosts,
            port: this.port,
            token: this.pairToken,
            key: this.pairKey,
            name: this.hostLabel,
            fp
          })
        : null

    return {
      running,
      port: this.port,
      hosts: [...this.hosts],
      primaryHost: this.hosts[0] ?? null,
      hostName: this.hostLabel,
      fingerprint: fp,
      pairUri,
      pairExpiresAtMs: this.pairExpiresAtMs,
      includeDirectCredentials: this.includeDirectCredentials,
      relay: this.options.relayStatus?.(),
      devices
    }
  }

  start(): Promise<MobileSyncStateView> {
    return this.queueLifecycle(() => this.startListening())
  }

  stop(): Promise<MobileSyncStateView> {
    return this.queueLifecycle(() => this.stopListening())
  }

  private queueLifecycle(operation: () => Promise<MobileSyncStateView>): Promise<MobileSyncStateView> {
    const pending = this.lifecycle.then(operation)
    this.lifecycle = pending.catch(() => undefined)
    return pending
  }

  private async startListening(): Promise<MobileSyncStateView> {
    if (this.server && this.port) {
      this.hosts = this.pairingHosts()
      if (!this.pairToken || !this.pairExpiresAtMs || Date.now() > this.pairExpiresAtMs) {
        this.rotatePairingSecretsInternal()
      }
      this.emitState()
      return this.getState()
    }

    this.hosts = this.pairingHosts()
    this.rotatePairingSecretsInternal()

    const preferredPort = this.options.defaultPort ?? DEFAULT_PORT
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })

    srv.on('upgrade', (req, socket, head) => {
      if (this.server !== srv) {
        socket.destroy()
        return
      }
      try {
        const u = new URL(req.url || '/', 'http://localhost')
        if (u.pathname !== '/api/mobile/v1/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
          socket.destroy()
          return
        }
        const tokenFromQuery = u.searchParams.get('token')
        const device = this.authenticateRequest(req) ?? this.authenticateToken(tokenFromQuery)
        if (!device) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
          socket.destroy()
          return
        }
        const caps = parseCapabilities(u.searchParams.get('caps'))
        wss.handleUpgrade(req, socket, head, (ws) => {
          void this.connectSocket(ws, device.deviceId, {
            supportsSnapshotPatch: caps.has(MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY),
            supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
            supportsAcpPlatform: caps.has(MOBILE_SYNC_ACP_PLATFORM_CAPABILITY),
            supportsOpenClawPlatform: caps.has(MOBILE_SYNC_OPENCLAW_PLATFORM_CAPABILITY),
            supportsRoomCreate: caps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY)
          })
        })
      } catch {
        socket.destroy()
      }
    })

    const listenOn = (p: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          srv.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          srv.off('error', onError)
          const addr = srv.address()
          resolve(typeof addr === 'object' && addr ? addr.port : p)
        }
        srv.once('error', onError)
        srv.once('listening', onListening)
        srv.listen(p, '0.0.0.0')
      })

    try {
      this.port = await listenOn(preferredPort)
    } catch {
      try {
        this.port = await listenOn(0)
      } catch (error) {
        wss.close()
        throw error
      }
    }

    this.server = srv
    this.wss = wss
    this.heartbeat = setInterval(() => {
      for (const [ws, client] of this.sockets) {
        if (client.awaitingPong || ws.bufferedAmount >= MAX_WS_BUFFERED_BYTES) {
          this.dropSocket(ws)
        } else if (ws.readyState === WebSocket.OPEN) {
          client.awaitingPong = true
          ws.ping(WS_HEARTBEAT_PAYLOAD, undefined, (error) => { if (error) this.dropSocket(ws) })
        }
      }
    }, this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
    this.heartbeat.unref()
    this.emitState()
    return this.getState()
  }

  private async stopListening(): Promise<MobileSyncStateView> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    this.sockets.clear()
    if (this.wss) {
      for (const ws of this.wss.clients) ws.terminate()
      this.wss.close()
      this.wss = null
    }
    const server = this.server
    this.server = null
    this.port = null
    this.pairToken = null
    this.pairKey = null
    this.pairExpiresAtMs = null
    this.syncEpoch = undefined
    this.syncRevision = 0
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
    this.emitState()
    return this.getState()
  }

  private pairingHosts(): string[] {
    return discoverPairingHosts(process.env, this.options.relayOrigins?.() ?? [])
  }

  /** Re-reads pairing hosts (e.g. after the relay setting changed) without rotating secrets. */
  refreshPairingHosts(): MobileSyncStateView {
    if (this.server && this.port) this.hosts = this.pairingHosts()
    this.emitState()
    return this.getState()
  }

  rotatePairing(): MobileSyncStateView {
    this.hosts = this.pairingHosts()
    this.rotatePairingSecretsInternal()
    this.emitState()
    return this.getState()
  }

  setIncludeDirectCredentials(enabled: boolean): MobileSyncStateView {
    this.includeDirectCredentials = Boolean(enabled)
    this.emitState()
    return this.getState()
  }

  revokeDevice(deviceId: string): MobileSyncStateView {
    const cleanId = (deviceId ?? '').trim()
    if (cleanId === '*') {
      this.devices.clear()
    } else if (cleanId) {
      this.devices.delete(cleanId)
    }
    for (const [ws, client] of this.sockets) {
      if (cleanId !== '*' && client.deviceId !== cleanId) continue
      this.sockets.delete(ws)
      ws.close(4001, 'Revoked')
    }
    this.persistDevicesToDisk()
    this.emitState()
    return this.getState()
  }

  updateSnapshot(
    snapshot: MobileWorkspaceSnapshot,
    publish = true,
    sync?: { epoch?: string; revision?: number }
  ): void {
    this.latestSnapshot = {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: this.hostLabel,
      selectedBotId: snapshot.selectedBotId,
      groups: snapshot.groups,
      bots: snapshot.bots,
      accounts: snapshot.accounts,
      messages: snapshot.messages,
      approvals: snapshot.approvals,
      ...(snapshot.rooms !== undefined ? { rooms: snapshot.rooms } : {})
    }
    this.syncEpoch = sync?.epoch
    this.syncRevision = sync?.revision ?? this.syncRevision + 1
    if (publish) this.broadcastSnapshot()
  }

  applySnapshotPatch(patch: MobileWorkspaceSnapshotPatch): void {
    if (
      !patch ||
      typeof patch !== 'object' ||
      typeof patch.epoch !== 'string' ||
      !Number.isInteger(patch.baseRevision) ||
      !Number.isInteger(patch.revision) ||
      patch.revision <= patch.baseRevision
    ) {
      return
    }
    if (this.syncEpoch !== patch.epoch || this.syncRevision !== patch.baseRevision) {
      // The server restarted or missed a base snapshot; ask the renderer for a full resync.
      void this.options.refreshSnapshot?.()
      return
    }
    const applied = applyMobileSnapshotPatch(this.latestSnapshot, patch)
    this.latestSnapshot = {
      ...applied,
      hostName: this.hostLabel,
      updatedAtMs: Date.now()
    }
    this.syncRevision = patch.revision
    this.broadcastSnapshot(patch)
  }

  /**
   * Snapshot as a client may see it: Orca stripped unless it advertised
   * `orca-platform-v1`, Kiro CLI / Claude Code unless it advertised `acp-platform-v1`.
   */
  private snapshotForClient(caps: MobilePlatformCaps): MobileWorkspaceSnapshot {
    if (caps.supportsOrcaPlatform && caps.supportsAcpPlatform && caps.supportsOpenClawPlatform) return this.latestSnapshot
    const key = clientPlatformKind(caps)
    const cached = this.filteredSnapshotCache.get(key)
    if (cached?.source === this.latestSnapshot) return cached.filtered
    const filtered = stripPlatformsFromMobileSnapshot(this.latestSnapshot, hiddenMobilePlatforms(caps))
    this.filteredSnapshotCache.set(key, { source: this.latestSnapshot, filtered })
    return filtered
  }

  /** Full-snapshot frame for one client (revision only for patch-capable clients, as before). */
  private encodeSnapshotForClient(client: ClientSocket): string {
    return this.snapshotJson.encodeSnapshotEvent(
      this.snapshotForClient(client),
      client.supportsSnapshotPatch ? this.syncRevision : undefined,
      client.supportsRoomCreate ? [MOBILE_SYNC_ROOM_CREATE_CAPABILITY] : undefined
    )
  }

  private broadcastSnapshot(patch?: MobileWorkspaceSnapshotPatch): void {
    const encodedByClientKind = new Map<string, string>()
    for (const [ws, client] of this.sockets) {
      if (!client.ready) continue
      // Clients missing a platform capability always get a full filtered
      // snapshot: a patch could reintroduce bots/accounts/messages of a
      // platform their closed enum cannot decode.
      if (client.supportsSnapshotPatch && this.patchSafeFor(client) && patch) {
        let patchEncoded = encodedByClientKind.get('patch')
        if (patchEncoded === undefined) {
          patchEncoded = JSON.stringify({ type: 'snapshot_patch', patch })
          encodedByClientKind.set('patch', patchEncoded)
        }
        this.sendWs(ws, patchEncoded)
      } else {
        const kind = `${clientPlatformKind(client)}:${
          client.supportsSnapshotPatch ? 'versioned' : 'plain'
        }:${client.supportsRoomCreate ? 'room-create' : 'base'}`
        let encoded = encodedByClientKind.get(kind)
        if (encoded === undefined) {
          encoded = this.encodeSnapshotForClient(client)
          encodedByClientKind.set(kind, encoded)
        }
        this.sendWs(ws, encoded)
      }
    }
  }

  /**
   * Whether a snapshot patch is safe for this client. Orca keeps its original
   * strict rule (no patches without `orca-platform-v1`). Kiro CLI / Claude Code
   * only block patches while the workspace actually holds ACP entries, so phones
   * that predate `acp-platform-v1` keep receiving patches in workspaces without them.
   */
  private patchSafeFor(client: ClientSocket): boolean {
    if (!client.supportsOrcaPlatform) return false
    if (!client.supportsAcpPlatform && this.snapshotHasEntries('acp', ACP_MOBILE_PLATFORM_IDS)) return false
    if (!client.supportsOpenClawPlatform && this.snapshotHasEntries('openclaw', ['openclaw'])) return false
    return true
  }

  private presenceCache = new Map<string, { source: MobileWorkspaceSnapshot; present: boolean }>()

  /** Whether the latest snapshot holds bots, accounts or room members of these platforms. */
  private snapshotHasEntries(cacheKey: string, ids: readonly MobilePlatformId[]): boolean {
    const snapshot = this.latestSnapshot
    const cached = this.presenceCache.get(cacheKey)
    if (cached?.source === snapshot) return cached.present
    const acp = new Set<MobilePlatformId>(ids)
    const present =
      snapshot.bots.some((bot) => acp.has(bot.platformId)) ||
      Object.values(snapshot.accounts).some((account) => acp.has(account.platformId)) ||
      (snapshot.rooms ?? []).some((room) =>
        room.members.some((member) => member.platformId !== undefined && acp.has(member.platformId))
      )
    this.presenceCache.set(cacheKey, { source: snapshot, present })
    return present
  }

  /** Platforms of the bots/accounts a live event belongs to, per the latest snapshot. */
  private liveEventPlatforms(event: MobileBridgeLiveEvent): Set<MobilePlatformId> {
    const botIds: string[] = []
    const accountIds: string[] = []
    switch (event.type) {
      case 'message_delta':
        botIds.push(event.botId)
        accountIds.push(event.accountId)
        break
      case 'message':
        botIds.push(event.botId, event.message.botId)
        accountIds.push(event.message.accountId)
        break
      case 'typing':
        botIds.push(event.botId)
        break
      case 'status':
      case 'approvals':
        accountIds.push(event.accountId)
        break
      case 'snapshot':
      case 'snapshot_patch':
        break
    }
    const platforms = new Set<MobilePlatformId>()
    for (const botId of botIds) {
      const platformId = this.latestSnapshot.bots.find((bot) => bot.id === botId)?.platformId
      if (platformId) platforms.add(platformId)
    }
    for (const accountId of accountIds) {
      const platformId = this.latestSnapshot.accounts[accountId]?.platformId
      if (platformId) platforms.add(platformId)
    }
    return platforms
  }

  broadcastLiveEvent(event: MobileBridgeLiveEvent): void {
    const encodedByKind = new Map<string, string>()
    const eventPlatforms = this.liveEventPlatforms(event)
    for (const [ws, client] of this.sockets) {
      if (!client.ready) continue
      if (event.type === 'snapshot_patch') {
        // Same rule as broadcastSnapshot: no patch without every capability.
        if (!client.supportsSnapshotPatch || !this.patchSafeFor(client)) continue
      } else if (eventPlatforms.size > 0) {
        const hidden = hiddenMobilePlatforms(client)
        if ([...eventPlatforms].some((platformId) => hidden.has(platformId))) continue
      }
      if (event.type === 'snapshot') {
        const kind = `${clientPlatformKind(client)}:${
          client.supportsRoomCreate ? 'room-create' : 'base'
        }`
        let encoded = encodedByKind.get(kind)
        if (encoded === undefined) {
          encoded = JSON.stringify({
            ...event,
            snapshot: stripPlatformsFromMobileSnapshot(event.snapshot, hiddenMobilePlatforms(client)),
            ...(client.supportsRoomCreate
              ? { capabilities: [MOBILE_SYNC_ROOM_CREATE_CAPABILITY] }
              : {})
          })
          encodedByKind.set(kind, encoded)
        }
        this.sendWs(ws, encoded)
        continue
      }
      let encoded = encodedByKind.get('event')
      if (encoded === undefined) {
        encoded = JSON.stringify(event)
        encodedByKind.set('event', encoded)
      }
      this.sendWs(ws, encoded)
    }
  }

  private async connectSocket(
    ws: WebSocket,
    deviceId: string,
    capabilities: {
      supportsSnapshotPatch?: boolean
      supportsOrcaPlatform?: boolean
      supportsAcpPlatform?: boolean
      supportsOpenClawPlatform?: boolean
      supportsRoomCreate?: boolean
    } = {}
  ): Promise<void> {
    const client: ClientSocket = {
      deviceId,
      ready: false,
      awaitingPong: false,
      supportsSnapshotPatch: Boolean(capabilities.supportsSnapshotPatch),
      supportsOrcaPlatform: Boolean(capabilities.supportsOrcaPlatform),
      supportsAcpPlatform: Boolean(capabilities.supportsAcpPlatform),
      supportsOpenClawPlatform: Boolean(capabilities.supportsOpenClawPlatform),
      supportsRoomCreate: Boolean(capabilities.supportsRoomCreate)
    }
    ws.on('error', () => this.dropSocket(ws))
    ws.on('close', () => {
      if (this.sockets.delete(ws)) this.emitState()
    })
    ws.on('pong', (payload) => {
      if (payload.toString() === WS_HEARTBEAT_PAYLOAD) client.awaitingPong = false
    })
    ws.on('message', (raw) => {
      if (!this.sockets.has(ws)) return
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; capabilities?: unknown }
        if (msg?.type === 'ping') {
          this.sendWs(ws, JSON.stringify({ type: 'pong', ts: Date.now() }))
        } else if (msg?.type === 'hello' && Array.isArray(msg.capabilities)) {
          // Capability upgrade after connect: resend a full snapshot in the
          // newly negotiated form (with Orca and/or a patch revision).
          let upgraded = false
          if (
            msg.capabilities.includes(MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY) &&
            !client.supportsSnapshotPatch
          ) {
            client.supportsSnapshotPatch = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY) &&
            !client.supportsOrcaPlatform
          ) {
            client.supportsOrcaPlatform = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ACP_PLATFORM_CAPABILITY) &&
            !client.supportsAcpPlatform
          ) {
            client.supportsAcpPlatform = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_OPENCLAW_PLATFORM_CAPABILITY) &&
            !client.supportsOpenClawPlatform
          ) {
            client.supportsOpenClawPlatform = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ROOM_CREATE_CAPABILITY) &&
            !client.supportsRoomCreate
          ) {
            client.supportsRoomCreate = true
            upgraded = true
          }
          if (upgraded && client.ready) {
            this.sendWs(ws, this.encodeSnapshotForClient(client))
          }
        }
      } catch {
        /* ignore malformed client ping */
      }
    })
    this.sockets.set(ws, client)
    try {
      const device = this.devices.get(deviceId)
      if (device) {
        device.lastSeenAtMs = Date.now()
        this.persistDevicesToDisk()
      }
      this.emitState()
      await this.options.refreshSnapshot?.()
      if (this.sockets.get(ws) !== client) return
      client.ready = true
      this.sendWs(ws, this.encodeSnapshotForClient(client))
    } catch {
      this.dropSocket(ws)
    }
  }

  private dropSocket(ws: WebSocket): void {
    const removed = this.sockets.delete(ws)
    ws.terminate()
    if (removed) this.emitState()
  }

  private sendWs(ws: WebSocket, encoded: string): void {
    if (ws.readyState !== WebSocket.OPEN) return
    // A snapshot can include large inline files. Allow one large frame while
    // the write queue is empty and enforce the cap on subsequent queued data.
    const queued = ws.bufferedAmount
    if (queued > 0 && queued + Buffer.byteLength(encoded) >= MAX_WS_BUFFERED_BYTES) {
      this.dropSocket(ws)
      return
    }
    try {
      ws.send(encoded, (error) => { if (error) this.dropSocket(ws) })
    } catch {
      this.dropSocket(ws)
    }
  }

  /**
   * Build an AES-256-GCM encrypted offline transfer bundle (`.link-sync`)
   * so users can AirDrop it directly to BotArk iOS without even needing the same Wi-Fi LAN.
   */
  createOfflineEncryptedBundle(): { bundleJson: string; transferKey: string; fingerprint: string } {
    const transferKey = generateAes256KeyBase64Url()
    const fp = fingerprintFromKey(transferKey)
    const directCredentials = this.includeDirectCredentials
      ? (this.options.getDirectCredentials?.() ?? [])
      : []
    const innerPayload = JSON.stringify({
      version: 1,
      exportedAtMs: Date.now(),
      hostName: this.hostLabel,
      // No capability handshake on bundle import: strip Orca so older
      // companion builds can still decode the bundle (live sync re-adds it
      // for clients that advertise `orca-platform-v1`).
      snapshot: this.snapshotForClient({ supportsOrcaPlatform: false, supportsAcpPlatform: false }),
      directCredentials
    })
    const ciphertext = encryptAesGcmCombined(innerPayload, transferKey)
    const outer = {
      format: 'botark-sync-v1',
      cipher: 'AES-256-GCM',
      hostName: this.hostLabel,
      fingerprint: fp,
      exportedAtMs: Date.now(),
      payload: ciphertext
    }
    return {
      bundleJson: JSON.stringify(outer, null, 2),
      transferKey,
      fingerprint: fp
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    let searchParams = new URLSearchParams()
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      pathname = url.pathname
      searchParams = url.searchParams
    } catch {
      sendJson(res, 400, { ok: false, message: 'Bad URL' })
      return
    }

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/pair')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Link Mobile Sync</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0d1117;color:#f8fafc;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}
.card{max-width:360px;background:#161b22;border:1px solid #30363d;border-radius:20px;padding:28px}</style></head><body><div class="card">
<h2>Link Mobile Sync is running</h2>
<p>To pair a phone, open Mobile Sync in Link Desktop settings. Scan the pairing QR code from the Link mobile app.</p>
</div></body></html>`)
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/ping') {
        sendJson(res, 200, {
          ok: true,
          app: 'botark',
          version: this.appVersion,
          hostName: this.hostLabel,
          fp: this.pairKey ? fingerprintFromKey(this.pairKey) : '',
          capabilities: [MOBILE_SYNC_ROOM_CREATE_CAPABILITY]
        })
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/pair') {
        const body = await readJsonBody(req)
        const token = typeof body['pairToken'] === 'string' ? body['pairToken'].trim() : ''
        if (
          !this.pairToken ||
          !this.pairKey ||
          !this.pairExpiresAtMs ||
          Date.now() > this.pairExpiresAtMs ||
          !safeEqualText(token, this.pairToken)
        ) {
          sendJson(res, 401, { ok: false, message: '配对码无效或已过期，请在电脑端刷新二维码重试' })
          return
        }

        const prefix = String(body.deviceModel || '').toLowerCase().includes('android') ? 'and' : 'ios'
        const deviceId = `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const deviceToken = generateRandomToken(32)
        const deviceName =
          typeof body['deviceName'] === 'string' && body['deviceName'].trim()
            ? body['deviceName'].trim().slice(0, 64)
            : 'iPhone'
        const deviceModel =
          typeof body['deviceModel'] === 'string' && body['deviceModel'].trim()
            ? body['deviceModel'].trim().slice(0, 64)
            : 'iOS'

        const now = Date.now()
        this.devices.set(deviceId, {
          deviceId,
          deviceName,
          deviceModel,
          tokenHash: sha256Hex(deviceToken),
          pairedAtMs: now,
          lastSeenAtMs: now
        })
        this.persistDevicesToDisk()

        // Encrypt direct-connect Hermes credentials with the ephemeral QR AES-256-GCM key when allowed
        let directCredentialsEnc: string | undefined
        if (this.includeDirectCredentials) {
          const creds = this.options.getDirectCredentials?.() ?? []
          if (creds.length > 0) {
            directCredentialsEnc = encryptAesGcmCombined(JSON.stringify(creds), this.pairKey)
          }
        }

        const fp = fingerprintFromKey(this.pairKey)
        // Rotate pairing token immediately after successful single-use pairing!
        this.rotatePairingSecretsInternal()
        this.emitState()

        await this.options.refreshSnapshot?.()
        if (!this.devices.has(deviceId)) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        // Include Orca only when the pairing client advertised it via
        // `?caps=orca-platform-v1` (or a `capabilities` body field); older
        // builds send neither and get the filtered snapshot they can decode.
        const pairCaps = parseCapabilities(searchParams.get('caps'))
        if (Array.isArray(body['capabilities'])) {
          for (const cap of body['capabilities']) {
            if (typeof cap === 'string') pairCaps.add(cap.trim())
          }
        }
        sendJson(res, 200, {
          ok: true,
          deviceId,
          deviceToken,
          hostName: this.hostLabel,
          fp,
          snapshot: this.snapshotForClient(platformCapsFrom(pairCaps)),
          ...(pairCaps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY)
            ? { capabilities: [MOBILE_SYNC_ROOM_CREATE_CAPABILITY] }
            : {}),
          ...(directCredentialsEnc ? { directCredentialsEnc } : {})
        })
        return
      }

      // All endpoints below require an authenticated paired device Bearer token
      const device = this.authenticateRequest(req)
      if (!device) {
        sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
        return
      }
      if (method === 'GET' && pathname === '/api/mobile/v1/snapshot') {
        await this.options.refreshSnapshot?.()
        if (this.devices.has(device.deviceId)) {
          // Orca only for `?caps=orca-platform-v1`; no caps (older builds)
          // is the safe filtered default.
          const caps = parseCapabilities(searchParams.get('caps'))
          sendJson(res, 200, {
            ok: true,
            snapshot: this.snapshotForClient(platformCapsFrom(caps)),
            ...(caps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY)
              ? { capabilities: [MOBILE_SYNC_ROOM_CREATE_CAPABILITY] }
              : {})
          })
        } else {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
        }
        return
      }

      const sendMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && sendMatch) {
        const botId = decodeURIComponent(sendMatch[1]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
        const rawAttachments = Array.isArray(body['attachments']) ? body['attachments'] : []
        const attachments: NonNullable<MobileSendCommand['attachments']> = []
        for (const item of rawAttachments.slice(0, 6)) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const name = typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : 'attachment'
          const mimeType =
            typeof rec['mimeType'] === 'string' && rec['mimeType'].trim()
              ? rec['mimeType'].trim()
              : 'application/octet-stream'
          const dataUrl = typeof rec['dataUrl'] === 'string' ? rec['dataUrl'].trim() : ''
          if (!dataUrl.startsWith('data:')) continue
          const size = typeof rec['size'] === 'number' && Number.isFinite(rec['size']) ? rec['size'] : undefined
          attachments.push({ name, mimeType, dataUrl, size })
        }
        if (!text && attachments.length === 0) {
          sendJson(res, 400, { ok: false, message: 'Message text or attachment is required' })
          return
        }
        const id = body['clientMessageId']
        if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
          sendJson(res, 400, { ok: false, message: 'Invalid client message ID' })
          return
        }
        const result = await this.queueSend(
          device.deviceId,
          {
            botId,
            text,
            clientMessageId: id ?? `mobile_${randomUUID()}`,
            ...(attachments.length > 0 ? { attachments } : {})
          },
          this.options.onSendMessage
        )
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, messageId: result.messageId, acceptedAt: Date.now() })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/openclaw/provision') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        // Same switch as the Hermes credentials: direct access is opt-out from the desktop.
        if (!this.includeDirectCredentials || !this.options.onOpenClawProvision) {
          sendJson(res, 403, { ok: false, message: 'Direct access is turned off on the desktop' })
          return
        }
        const body = await readJsonBody(req)
        const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : ''
        const gatewayDeviceId = typeof body['deviceId'] === 'string' ? body['deviceId'].toLowerCase() : ''
        const action = body['action'] === 'approve' ? 'approve' : body['action'] === 'setup' ? 'setup' : null
        if (!accountId || !action) {
          sendJson(res, 400, { ok: false, message: 'accountId and action are required' })
          return
        }
        const result = await this.options.onOpenClawProvision({ accountId, deviceId: gatewayDeviceId, action })
        if (result.ok) sendJson(res, 200, result)
        else sendJson(res, result.status, { ok: false, message: result.message })
        return
      }

      const refreshMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/refresh-history$/.exec(pathname)
      if (method === 'POST' && refreshMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        this.options.onCommand?.({ kind: 'refreshHistory', botId: decodeURIComponent(refreshMatch[1]!) })
        sendJson(res, 200, { ok: true })
        return
      }

      const stopMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && stopMatch) {
        const botId = decodeURIComponent(stopMatch[1]!)
        this.options.onCommand?.({ kind: 'stopGeneration', botId })
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/rooms') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let rawBody: Record<string, unknown>
        try {
          rawBody = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileRoomCreateInput(rawBody)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.createRoom(device.deviceId, parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 201, {
            ok: true,
            roomId: result.roomId,
            ...(result.room ? { room: result.room } : {})
          })
        }
        return
      }

      const roomSendMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && roomSendMatch) {
        const roomId = decodeURIComponent(roomSendMatch[1]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
        if (!text) {
          sendJson(res, 400, { ok: false, message: 'Message text is required' })
          return
        }
        const id = body['clientMessageId']
        if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
          sendJson(res, 400, { ok: false, message: 'Invalid client message ID' })
          return
        }
        const result = await this.queueSend(
          device.deviceId,
          {
            roomId,
            text,
            clientMessageId: id ?? `mobile_${randomUUID()}`
          },
          this.options.onSendRoomMessage
        )
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, messageId: result.messageId, acceptedAt: Date.now() })
        }
        return
      }

      const roomStopMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && roomStopMatch) {
        const roomId = decodeURIComponent(roomStopMatch[1]!)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        this.options.onCommand?.({ kind: 'stopRoom', roomId })
        sendJson(res, 200, { ok: true })
        return
      }

      const newSessionMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/new-session$/.exec(pathname)
      if (method === 'POST' && newSessionMatch) {
        const botId = decodeURIComponent(newSessionMatch[1]!)
        this.options.onCommand?.({ kind: 'newSession', botId })
        sendJson(res, 200, { ok: true })
        return
      }

      const approvalMatch = /^\/api\/mobile\/v1\/approvals\/([^/]+)\/([^/]+)$/.exec(pathname)
      if (method === 'POST' && approvalMatch) {
        const accountId = decodeURIComponent(approvalMatch[1]!)
        const approvalId = decodeURIComponent(approvalMatch[2]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const platformId = String(body['platformId'] ?? 'meta-muse') as MobileRelayCommand & {
          kind: 'decideApproval'
        } extends { platformId: infer P }
          ? P
          : never
        const decision = String(body['decision'] ?? 'deny') as
          | 'allow_once'
          | 'allow_session'
          | 'allow_always'
          | 'deny'
          | 'deny_always'
        this.options.onCommand?.({
          kind: 'decideApproval',
          accountId,
          platformId,
          approvalId,
          decision
        })
        sendJson(res, 200, { ok: true })
        return
      }

      sendJson(res, 404, { ok: false, message: 'Not found' })
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      sendJson(res, 500, {
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private async createRoom(
    deviceId: string,
    command: MobileRoomCreateCommand
  ): Promise<MobileRoomCreateResult> {
    const dispatch = this.options.onCreateRoom
    if (!dispatch) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    }
    const dispatched: MobileRoomCreateCommand = { ...command, deviceId }
    if (!command.clientRequestId) {
      try {
        return await dispatch(dispatched)
      } catch {
        return MOBILE_ROOM_CREATE_UNCONFIRMED
      }
    }

    const now = Date.now()
    for (const [id, entry] of this.roomCreates) {
      if (entry.expiresAt <= now) this.roomCreates.delete(id)
    }
    const key = JSON.stringify([deviceId, command.clientRequestId])
    const fingerprint = sha256Hex(JSON.stringify([
      command.title ?? '',
      command.goal ?? '',
      command.memberIds,
      command.mode ?? 'auto',
      command.turnLimit ?? 8
    ]))
    const previous = this.roomCreates.get(key)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? this.waitForRoomCreateAcknowledgment(previous)
        : { ok: false, status: 409, code: 'duplicate_request', message: 'Request ID is already in use' }
    }
    if (this.roomCreates.size >= MAX_ROOM_CREATE_RECORDS) {
      const oldest = this.roomCreates.keys().next().value
      if (oldest !== undefined) this.roomCreates.delete(oldest)
    }

    const entry: PendingRoomCreate = { fingerprint, waiters: new Set(), expiresAt: Infinity }
    this.roomCreates.set(key, entry)
    void Promise.resolve()
      .then(() => dispatch(dispatched))
      .catch(() => MOBILE_ROOM_CREATE_UNCONFIRMED as MobileRoomCreateResult)
      .then((result) => {
        if (result.ok) {
          entry.result = { ok: true, roomId: result.roomId }
          entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
        } else {
          this.roomCreates.delete(key)
        }
        for (const waiter of entry.waiters) waiter(result)
      })
    return this.waitForRoomCreateAcknowledgment(entry)
  }

  private waitForRoomCreateAcknowledgment(entry: PendingRoomCreate): Promise<MobileRoomCreateResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileRoomCreateResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_ROOM_CREATE_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }

  private async queueSend<T extends MobileSendCommand | MobileRoomSendCommand>(
    deviceId: string,
    command: T,
    dispatch: ((command: T) => Promise<MobileSendResult>) | undefined
  ): Promise<MobileSendResult> {
    const now = Date.now()
    for (const [id, entry] of this.sends) {
      if (entry.expiresAt <= now) this.sends.delete(id)
    }
    const key = JSON.stringify([deviceId, command.clientMessageId])
    const targetId = 'botId' in command ? `bot:${command.botId}` : `room:${command.roomId}`
    const attSig = ('attachments' in command ? command.attachments ?? [] : []).map((a) => [
      a.name,
      a.mimeType,
      sha256Hex(a.dataUrl)
    ])
    const fingerprint = sha256Hex(JSON.stringify([targetId, command.text, attSig]))
    const previous = this.sends.get(key)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? this.waitForSendAcknowledgment(previous)
        : { ok: false, status: 409, message: 'Message ID is already in use' }
    }
    if (!dispatch || this.sends.size >= MAX_SEND_RECORDS) {
      return { ok: false, status: 503, message: 'Desktop is unavailable' }
    }

    const entry: PendingSend = { fingerprint, waiters: new Set(), expiresAt: Infinity }
    this.sends.set(key, entry)
    void Promise.resolve().then(() => dispatch(command)).catch(() => MOBILE_SEND_UNCONFIRMED).then((result) => {
      entry.result = result
      if (result.ok || result === MOBILE_SEND_UNCONFIRMED) entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
      else this.sends.delete(key)
      for (const waiter of entry.waiters) waiter(result)
    })
    return this.waitForSendAcknowledgment(entry)
  }

  private waitForSendAcknowledgment(entry: PendingSend): Promise<MobileSendResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileSendResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_SEND_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }
}

export function defaultMobileSyncDevicesPath(userDataDir: string): string {
  return join(userDataDir, 'mobile-sync-devices.json')
}
