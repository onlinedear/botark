import { describe, expect, it, vi } from 'vitest'

vi.mock('./acpStore', () => ({
  decryptGatewaySecret: () => 'secret',
  getAcpAccount: () => undefined
}))

import { decodeSetupCode, findApprovableRequest, provisionOpenClawForMobile } from './openclawProvision'
import type { StoredAcpAccount } from './acpStore'

const PHONE = 'a'.repeat(64)
const ACCOUNT: StoredAcpAccount = {
  accountId: 'acc_oc',
  presetId: 'openclaw',
  cwd: '/tmp',
  gatewayUrl: 'wss://link.example.com/openclaw',
  gatewayAuthKind: 'token',
  gatewaySecretEnc: 'enc',
  updatedAtMs: 0
}
const lookup = (id: string) => (id === ACCOUNT.accountId ? ACCOUNT : undefined)
const code = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url')
const pending = (over: Record<string, unknown> = {}) => ({
  requestId: 'req-1',
  deviceId: PHONE,
  clientId: 'openclaw-ios',
  role: 'operator',
  roles: ['operator'],
  scopes: ['operator.read', 'operator.write', 'operator.approvals'],
  ...over
})

describe('openclaw phone provisioning', () => {
  it('decodes setup codes and rejects junk', () => {
    expect(decodeSetupCode(code({ url: 'wss://x/oc', bootstrapToken: 't', expiresAtMs: 5 }))).toEqual({
      url: 'wss://x/oc', bootstrapToken: 't', expiresAtMs: 5
    })
    expect(decodeSetupCode('not-a-code')).toBeNull()
    expect(decodeSetupCode(code({ url: 'wss://x' }))).toBeNull()
  })

  it('only approves the phone’s own operator request with phone scopes', () => {
    expect(findApprovableRequest({ pending: [pending()] }, PHONE)?.requestId).toBe('req-1')
    expect(findApprovableRequest({ pending: [pending({ deviceId: 'b'.repeat(64) })] }, PHONE)).toBeUndefined()
    expect(findApprovableRequest({ pending: [pending({ scopes: ['operator.admin'] })] }, PHONE)).toBeUndefined()
    expect(findApprovableRequest({ pending: [pending({ roles: ['operator', 'node'] })] }, PHONE)).toBeUndefined()
    expect(findApprovableRequest({ pending: [pending({ clientId: 'openclaw-android' })] }, PHONE)?.requestId).toBe('req-1')
    expect(findApprovableRequest({ pending: [pending({ clientId: 'cli' })] }, PHONE)).toBeUndefined()
    expect(findApprovableRequest(null, PHONE)).toBeUndefined()
  })

  it('mints a limited setup code for the account’s own gateway', async () => {
    const call = vi.fn(async () => ({ setupCode: code({ url: 'wss://link.example.com/openclaw', bootstrapToken: 'boot', expiresAtMs: 9 }) }))
    const res = await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'setup' }, call, lookup)
    expect(call).toHaveBeenCalledWith(ACCOUNT, 'device.pair.setupCode', {
      bootstrapProfile: 'limited', includeQr: false, publicUrl: 'wss://link.example.com/openclaw'
    })
    expect(res).toEqual({ ok: true, action: 'setup', gatewayUrl: 'wss://link.example.com/openclaw', bootstrapToken: 'boot', expiresAtMs: 9 })
  })

  it('approves only a matching pending request, and reports when there is none yet', async () => {
    const call = vi.fn(async (_a: StoredAcpAccount, method: string) =>
      method === 'device.pair.list' ? { pending: [pending({ deviceId: 'c'.repeat(64), requestId: 'other' }), pending()] } : {}
    )
    const res = await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'approve' }, call, lookup)
    expect(res).toEqual({ ok: true, action: 'approve', approved: true })
    expect(call).toHaveBeenLastCalledWith(ACCOUNT, 'device.pair.approve', { requestId: 'req-1' })

    const none = vi.fn(async () => ({ pending: [] }))
    expect(await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'approve' }, none, lookup)).toEqual({
      ok: true, action: 'approve', approved: false
    })
    expect(none).toHaveBeenCalledTimes(1)
  })

  it('refuses bad ids, unknown or local accounts, and plain ws gateways', async () => {
    const call = vi.fn()
    expect(await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: 'xyz', action: 'setup' }, call, lookup)).toMatchObject({ ok: false, status: 400 })
    expect(await provisionOpenClawForMobile({ accountId: 'nope', deviceId: PHONE, action: 'setup' }, call, lookup)).toMatchObject({ ok: false, status: 404 })
    const local = () => ({ ...ACCOUNT, gatewayUrl: undefined })
    expect(await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'setup' }, call, local)).toMatchObject({ ok: false, status: 409 })
    const ws = () => ({ ...ACCOUNT, gatewayUrl: 'ws://203.0.113.5:18789' })
    expect(await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'setup' }, call, ws)).toMatchObject({ ok: false, status: 409 })
    expect(call).not.toHaveBeenCalled()
  })

  it('turns gateway errors into a 502 without throwing', async () => {
    const call = vi.fn(async () => { throw new Error('missing scope: operator.admin') })
    expect(await provisionOpenClawForMobile({ accountId: 'acc_oc', deviceId: PHONE, action: 'setup' }, call, lookup)).toEqual({
      ok: false, status: 502, message: 'missing scope: operator.admin'
    })
  })
})
