/**
 * Provision a paired phone for direct OpenClaw access, so a desktop OpenClaw bot
 * keeps working on the phone while this computer is off.
 *
 * The desktop's own gateway identity (the device `openclaw acp` already paired)
 * is an administrator, so it can, on the phone's behalf:
 *   1. mint a limited, short-lived setup code (`device.pair.setupCode`), and
 *   2. approve the phone's pending pairing request (`device.pair.approve`), but
 *      only the request whose device id the phone reported over the
 *      authenticated sync bridge.
 * The phone then holds its own device token. The shared gateway token never
 * leaves this computer.
 *
 * Calls go through `openclaw gateway call`, with the gateway URL and secret in
 * the environment (never in argv, which other processes can read).
 */
import { execFile } from 'node:child_process'
import { agentEnv, getAcpPreset, resolveAcpBinary } from './acpPresets'
import { decryptGatewaySecret, getAcpAccount, type StoredAcpAccount } from './acpStore'

export type OpenClawProvisionAction = 'setup' | 'approve'

export type OpenClawProvisionResult =
  | { ok: true; action: 'setup'; gatewayUrl: string; bootstrapToken: string; expiresAtMs?: number }
  | { ok: true; action: 'approve'; approved: boolean }
  | { ok: false; status: number; message: string }

/** Scopes a phone may hold; anything wider is not approved on its behalf. */
const PHONE_SCOPES = new Set(['operator.read', 'operator.write', 'operator.approvals'])
/** Link's phone apps, as they identify themselves to the gateway. */
const PHONE_CLIENT_IDS = new Set(['openclaw-ios', 'openclaw-android'])

export type GatewayCall = (account: StoredAcpAccount, method: string, params: Record<string, unknown>) => Promise<unknown>

/** Runs one admin RPC on the account's gateway through the OpenClaw CLI. */
export const cliGatewayCall: GatewayCall = (account, method, params) => {
  const preset = getAcpPreset('openclaw')
  const env = {
    ...agentEnv(preset, {
      url: account.gatewayUrl,
      authKind: account.gatewayAuthKind,
      secret: decryptGatewaySecret(account.gatewaySecretEnc)
    }),
    NO_COLOR: '1'
  }
  const bin = resolveAcpBinary(preset, account.binaryPath)
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ['gateway', 'call', method, '--json', '--admin', '--timeout', '20000', '--params', JSON.stringify(params)],
      { env, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const out = String(stdout)
        const start = out.indexOf('{')
        if (start >= 0) {
          try {
            resolve(JSON.parse(out.slice(start)))
            return
          } catch {
            /* fall through to the error below */
          }
        }
        const detail = String(stderr || out).split('\n').filter((l) => l.trim() && !/WARNING/i.test(l)).pop()
        reject(new Error(detail || error?.message || `openclaw gateway call ${method} failed`))
      }
    )
  })
}

export function decodeSetupCode(code: string): { url: string; bootstrapToken: string; expiresAtMs?: number } | null {
  try {
    const obj = JSON.parse(Buffer.from(code.trim(), 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof obj['url'] !== 'string' || typeof obj['bootstrapToken'] !== 'string' || !obj['bootstrapToken']) return null
    return {
      url: obj['url'],
      bootstrapToken: obj['bootstrapToken'],
      expiresAtMs: typeof obj['expiresAtMs'] === 'number' ? obj['expiresAtMs'] : undefined
    }
  } catch {
    return null
  }
}

interface PendingRequest {
  requestId?: string
  deviceId?: string
  role?: string
  roles?: string[]
  scopes?: string[]
  requestedScopes?: string[]
}

/** Only an operator request for exactly this device, asking for no more than phone scopes. */
export function findApprovableRequest(list: unknown, deviceId: string): PendingRequest | undefined {
  const pending = (list as { pending?: PendingRequest[] } | null)?.pending ?? []
  return pending.find((p) => {
    if (p.deviceId !== deviceId || !p.requestId) return false
    if (!PHONE_CLIENT_IDS.has((p as { clientId?: string }).clientId ?? '')) return false
    const roles = p.roles ?? (p.role ? [p.role] : [])
    if (roles.some((r) => r !== 'operator')) return false
    const scopes = p.scopes ?? p.requestedScopes ?? []
    return scopes.every((s) => PHONE_SCOPES.has(s))
  })
}

export async function provisionOpenClawForMobile(
  request: { accountId: string; deviceId: string; action: OpenClawProvisionAction },
  call: GatewayCall = cliGatewayCall,
  lookup: (accountId: string) => StoredAcpAccount | undefined = getAcpAccount
): Promise<OpenClawProvisionResult> {
  if (!/^[0-9a-f]{64}$/.test(request.deviceId)) return { ok: false, status: 400, message: 'Invalid device id' }
  const account = lookup(request.accountId)
  if (!account || account.presetId !== 'openclaw') return { ok: false, status: 404, message: 'No OpenClaw account with that id' }
  if (!account.gatewayUrl || !account.gatewaySecretEnc) {
    // A local default gateway (no URL) is not reachable from the phone anyway.
    return { ok: false, status: 409, message: 'This OpenClaw account has no remote gateway configured' }
  }
  if (!/^wss:\/\//i.test(account.gatewayUrl)) {
    return { ok: false, status: 409, message: 'Direct phone access needs a wss:// gateway' }
  }
  try {
    if (request.action === 'setup') {
      const res = (await call(account, 'device.pair.setupCode', {
        bootstrapProfile: 'limited',
        includeQr: false,
        publicUrl: account.gatewayUrl
      })) as { setupCode?: string }
      const decoded = res?.setupCode ? decodeSetupCode(res.setupCode) : null
      if (!decoded) return { ok: false, status: 502, message: 'The gateway did not return a setup code' }
      return { ok: true, action: 'setup', gatewayUrl: decoded.url, bootstrapToken: decoded.bootstrapToken, expiresAtMs: decoded.expiresAtMs }
    }
    const match = findApprovableRequest(await call(account, 'device.pair.list', {}), request.deviceId)
    if (!match?.requestId) return { ok: true, action: 'approve', approved: false }
    await call(account, 'device.pair.approve', { requestId: match.requestId })
    return { ok: true, action: 'approve', approved: true }
  } catch (error) {
    return { ok: false, status: 502, message: error instanceof Error ? error.message : String(error) }
  }
}
