import { afterEach, describe, expect, it } from 'vitest'
import { ACP_PRESETS, agentEnv, isLoopbackGateway, normalizeGatewayUrl } from './acpPresets'

describe('normalizeGatewayUrl', () => {
  it('accepts ws/wss, maps http(s) and bare hosts, drops a trailing slash', () => {
    expect(normalizeGatewayUrl('wss://gw.example.com:18789/')).toBe('wss://gw.example.com:18789')
    expect(normalizeGatewayUrl('https://gw.example.com/claw')).toBe('wss://gw.example.com/claw')
    expect(normalizeGatewayUrl('http://127.0.0.1:18789')).toBe('ws://127.0.0.1:18789')
    expect(normalizeGatewayUrl('127.0.0.1:18789')).toBe('ws://127.0.0.1:18789')
    expect(normalizeGatewayUrl('  ')).toBeUndefined()
  })

  it('rejects other schemes and credentials in the URL', () => {
    expect(() => normalizeGatewayUrl('ftp://gw')).toThrow(/ws:\/\//)
    expect(() => normalizeGatewayUrl('wss://user:secret@gw')).toThrow(/令牌/)
  })

  it('tells loopback gateways apart', () => {
    expect(isLoopbackGateway('ws://127.0.0.1:18789')).toBe(true)
    expect(isLoopbackGateway('ws://[::1]:18789')).toBe(true)
    expect(isLoopbackGateway('ws://10.0.0.5:18789')).toBe(false)
  })
})

describe('agentEnv', () => {
  const openclaw = ACP_PRESETS.openclaw
  afterEach(() => {
    delete process.env['OPENCLAW_GATEWAY_TOKEN']
    delete process.env['OPENCLAW_GATEWAY_URL']
  })

  it('hands the gateway URL and token over as environment variables', () => {
    const env = agentEnv(openclaw, { url: 'wss://gw:18789', authKind: 'token', secret: 's3cret' })
    expect(env['OPENCLAW_GATEWAY_URL']).toBe('wss://gw:18789')
    expect(env['OPENCLAW_GATEWAY_TOKEN']).toBe('s3cret')
    expect(env['OPENCLAW_GATEWAY_PASSWORD']).toBeUndefined()
    expect(env['OPENCLAW_HIDE_BANNER']).toBe('1')
    // The secret never goes on the command line.
    expect(openclaw.args.join(' ')).not.toContain('s3cret')
  })

  it('uses the password variable in password mode', () => {
    const env = agentEnv(openclaw, { url: 'wss://gw', authKind: 'password', secret: 'pw' })
    expect(env['OPENCLAW_GATEWAY_PASSWORD']).toBe('pw')
    expect(env['OPENCLAW_GATEWAY_TOKEN']).toBeUndefined()
  })

  it('does not let Link’s own environment pick the gateway', () => {
    process.env['OPENCLAW_GATEWAY_TOKEN'] = 'inherited'
    process.env['OPENCLAW_GATEWAY_URL'] = 'ws://elsewhere'
    const env = agentEnv(openclaw, {})
    expect(env['OPENCLAW_GATEWAY_TOKEN']).toBeUndefined()
    expect(env['OPENCLAW_GATEWAY_URL']).toBeUndefined()
  })

  it('leaves presets without a gateway untouched apart from PATH', () => {
    process.env['OPENCLAW_GATEWAY_TOKEN'] = 'inherited'
    const env = agentEnv(ACP_PRESETS.kiro, { url: 'wss://gw', secret: 'x' })
    expect(env['OPENCLAW_GATEWAY_TOKEN']).toBe('inherited')
    expect(env['OPENCLAW_GATEWAY_URL']).toBeUndefined()
  })

  it('marks OpenClaw as rejecting per-session MCP servers', () => {
    expect(openclaw.sessionMcp).toBe(false)
    expect(ACP_PRESETS.kiro.sessionMcp).toBeUndefined()
  })
})
