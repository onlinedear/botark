import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isValidSshHost,
  loadRelayConfig,
  MobileRelayTunnel,
  normalizeRelayConfig,
  relaySshArgs,
  saveRelayConfig
} from './mobileRelay'
import { discoverPairingHosts } from './mobileSyncServer'

const SERVER = { mode: 'server' as const, sshHost: 'my-vps', remotePort: 19480, publicUrl: 'https://link.example.com' }

class FakeChild extends EventEmitter {
  exitCode: number | null = null
  stderr = new EventEmitter()
  killed = false
  kill() {
    this.killed = true
    this.exitCode = 0
    return true
  }
}

describe('relay config', () => {
  it('accepts ssh aliases and user@host, rejects option-like or spaced hosts', () => {
    expect(isValidSshHost('steven-vps')).toBe(true)
    expect(isValidSshHost('root@38.14.254.60')).toBe(true)
    expect(isValidSshHost('-oProxyCommand=evil')).toBe(false)
    expect(isValidSshHost('a b')).toBe(false)
    expect(isValidSshHost('')).toBe(false)
  })

  it('validates server mode and normalizes the public origin', () => {
    expect(normalizeRelayConfig({ ...SERVER, publicUrl: 'https://link.example.com/' }).publicUrl).toBe('https://link.example.com')
    expect(() => normalizeRelayConfig({ ...SERVER, publicUrl: 'http://link.example.com' })).toThrow(/https/)
    expect(() => normalizeRelayConfig({ ...SERVER, publicUrl: 'https://x.com/sub' })).toThrow(/https/)
    expect(() => normalizeRelayConfig({ ...SERVER, remotePort: 80 })).toThrow(/port/)
    expect(() => normalizeRelayConfig({ ...SERVER, sshHost: '-x' })).toThrow(/SSH host/)
    // LAN mode never fails on half-filled server fields.
    expect(normalizeRelayConfig({ mode: 'lan', sshHost: '-x', publicUrl: 'nope' })).toEqual({
      mode: 'lan', sshHost: '', remotePort: 19480, publicUrl: ''
    })
  })

  it('round-trips through a 0600 file and falls back to LAN on garbage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-'))
    const path = join(dir, 'mobile-relay.json')
    expect(loadRelayConfig(path).mode).toBe('lan')
    saveRelayConfig(path, SERVER)
    expect(loadRelayConfig(path)).toEqual(SERVER)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8')).sshHost).toBe('my-vps')
  })

  it('builds a non-interactive reverse tunnel bound to loopback on both ends', () => {
    const args = relaySshArgs(SERVER, 19472)
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('ExitOnForwardFailure=yes')
    expect(args.slice(args.indexOf('-R'), args.indexOf('-R') + 2)).toEqual(['-R', '127.0.0.1:19480:127.0.0.1:19472'])
    // The host comes after `--`, so it can never be parsed as an option.
    expect(args.slice(-2)).toEqual(['--', 'my-vps'])
  })

  it('advertises the in-app relay after LAN hosts, deduplicated with the env fallback', () => {
    const hosts = discoverPairingHosts({ LINK_MOBILE_SYNC_RELAY_URL: 'https://link.example.com' }, ['https://link.example.com'])
    expect(hosts.filter((h) => h === 'https://link.example.com')).toHaveLength(1)
    expect(hosts.at(-1)).toBe('https://link.example.com')
  })
})

describe('MobileRelayTunnel', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(fetchOk = true) {
    const children: FakeChild[] = []
    const spawnImpl = vi.fn(() => {
      const c = new FakeChild()
      children.push(c)
      return c as unknown as ChildProcess
    })
    const fetchImpl = vi.fn(async () => ({ ok: fetchOk, status: fetchOk ? 200 : 502 }))
    const onChange = vi.fn()
    const tunnel = new MobileRelayTunnel({ spawnImpl, fetchImpl, onChange })
    return { tunnel, children, spawnImpl, fetchImpl, onChange }
  }

  it('stays off in LAN mode or without a running sync server', () => {
    const { tunnel, spawnImpl } = setup()
    tunnel.configure({ ...SERVER, mode: 'lan' }, 19472)
    tunnel.configure(SERVER, null)
    expect(spawnImpl).not.toHaveBeenCalled()
    expect(tunnel.advertisedOrigins()).toEqual(['https://link.example.com'])
    expect(tunnel.view().status).toBe('off')
  })

  it('comes up, verifies the public ping, and does not restart on an identical configure', async () => {
    const { tunnel, spawnImpl, fetchImpl } = setup()
    tunnel.configure(SERVER, 19472)
    expect(spawnImpl).toHaveBeenCalledWith('/usr/bin/ssh', relaySshArgs(SERVER, 19472))
    expect(tunnel.view().status).toBe('connecting')
    await vi.advanceTimersByTimeAsync(3_100)
    expect(fetchImpl).toHaveBeenCalledWith('https://link.example.com/api/mobile/v1/ping', expect.anything())
    expect(tunnel.view()).toMatchObject({ status: 'up', verified: true })
    tunnel.configure({ ...SERVER }, 19472)
    expect(spawnImpl).toHaveBeenCalledTimes(1)
  })

  it('reports a failing proxy route without dropping the tunnel', async () => {
    const { tunnel } = setup(false)
    tunnel.configure(SERVER, 19472)
    await vi.advanceTimersByTimeAsync(3_100)
    expect(tunnel.view()).toMatchObject({ status: 'up', verified: false })
    expect(tunnel.view().error).toMatch(/502/)
  })

  it('keeps re-checking the public ping until the remote forward answers', async () => {
    const { tunnel, fetchImpl } = setup(false)
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 502 }).mockResolvedValueOnce({ ok: true, status: 200 })
    tunnel.configure(SERVER, 19472)
    await vi.advanceTimersByTimeAsync(3_100)
    expect(tunnel.view().verified).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(tunnel.view()).toMatchObject({ status: 'up', verified: true, error: undefined })
    const calls = fetchImpl.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchImpl.mock.calls.length).toBe(calls) // stops once verified
  })

  it('surfaces ssh stderr and retries with backoff after the process exits', async () => {
    const { tunnel, children, spawnImpl } = setup()
    tunnel.configure(SERVER, 19472)
    children[0].stderr.emit('data', Buffer.from('Warning: x\nroot@vps: Permission denied (publickey).\n'))
    children[0].emit('exit', 255)
    expect(tunnel.view()).toMatchObject({ status: 'error', error: 'root@vps: Permission denied (publickey).' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(spawnImpl).toHaveBeenCalledTimes(2)
    children[1].emit('exit', 255)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(spawnImpl).toHaveBeenCalledTimes(2) // second wait doubles to 10s
    await vi.advanceTimersByTimeAsync(5_000)
    expect(spawnImpl).toHaveBeenCalledTimes(3)
  })

  it('kills ssh when the sync server stops or the mode switches back to LAN', () => {
    const { tunnel, children } = setup()
    tunnel.configure(SERVER, 19472)
    tunnel.configure(SERVER, null)
    expect(children[0].killed).toBe(true)
    tunnel.configure(SERVER, 19472)
    tunnel.configure({ ...SERVER, mode: 'lan' }, 19472)
    expect(children[1].killed).toBe(true)
    expect(tunnel.view().status).toBe('off')
    expect(tunnel.advertisedOrigins()).toEqual([])
  })
})
