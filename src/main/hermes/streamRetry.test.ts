import { describe, expect, it, vi } from 'vitest'
import {
  abortableDelay,
  hermesRetryDelayMs,
  isNeverConnectedError,
  isRetryableHermesStatus,
  openWithHermesRetry
} from './streamRetry'

const response = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 200 ? 'data: ok\n\n' : 'error', { status, headers })

function connectError(code: string): Error {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })
}

describe('Hermes stream retry', () => {
  it('only retries failures where the turn cannot have started', () => {
    expect([429, 502, 503].every(isRetryableHermesStatus)).toBe(true)
    expect([400, 401, 404, 409, 500, 504].some(isRetryableHermesStatus)).toBe(false)
    expect(isNeverConnectedError(connectError('ECONNREFUSED'))).toBe(true)
    expect(isNeverConnectedError(connectError('ENOTFOUND'))).toBe(true)
    // A reset after sending may mean Hermes already took the message.
    expect(isNeverConnectedError(connectError('ECONNRESET'))).toBe(false)
    expect(isNeverConnectedError(new Error('Hermes 连接超时'))).toBe(false)
  })

  it('backs off 1s then 3s, doubles for 429, and caps Retry-After', () => {
    expect(hermesRetryDelayMs(502, 0)).toBe(1_000)
    expect(hermesRetryDelayMs(502, 1)).toBe(3_000)
    expect(hermesRetryDelayMs(502, 5)).toBe(3_000)
    expect(hermesRetryDelayMs(429, 0)).toBe(2_000)
    expect(hermesRetryDelayMs(429, 1, '4')).toBe(4_000)
    expect(hermesRetryDelayMs(429, 1, '600')).toBe(10_000)
    expect(hermesRetryDelayMs(429, 1, 'Wed, 21 Oct 2026 07:28:00 GMT')).toBe(6_000)
  })

  it('retries a 502 and returns the stream that finally opens', async () => {
    vi.useFakeTimers()
    try {
      const open = vi.fn()
        .mockResolvedValueOnce(response(502))
        .mockResolvedValueOnce(response(503))
        .mockResolvedValueOnce(response(200))
      const onRetry = vi.fn()
      const pending = openWithHermesRetry(open, new AbortController().signal, onRetry)
      await vi.runAllTimersAsync()
      const res = await pending
      expect(res.status).toBe(200)
      expect(open).toHaveBeenCalledTimes(3)
      expect(onRetry.mock.calls.map((call) => call[0].reason)).toEqual(['http_502', 'http_503'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up after two retries and hands back the last error response', async () => {
    vi.useFakeTimers()
    try {
      const open = vi.fn().mockImplementation(async () => response(502))
      const pending = openWithHermesRetry(open, new AbortController().signal)
      await vi.runAllTimersAsync()
      expect((await pending).status).toBe(502)
      expect(open).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a 500, a reset or anything once the user stopped the turn', async () => {
    const serverError = vi.fn().mockResolvedValue(response(500))
    expect((await openWithHermesRetry(serverError, new AbortController().signal)).status).toBe(500)
    expect(serverError).toHaveBeenCalledTimes(1)

    const reset = vi.fn().mockRejectedValue(connectError('ECONNRESET'))
    await expect(openWithHermesRetry(reset, new AbortController().signal)).rejects.toThrow('fetch failed')
    expect(reset).toHaveBeenCalledTimes(1)

    const stopped = new AbortController()
    const refused = vi.fn().mockImplementation(async () => {
      stopped.abort(new Error('stopped'))
      throw connectError('ECONNREFUSED')
    })
    await expect(openWithHermesRetry(refused, stopped.signal)).rejects.toThrow('fetch failed')
    expect(refused).toHaveBeenCalledTimes(1)
  })

  it('retries a refused connection', async () => {
    vi.useFakeTimers()
    try {
      const open = vi.fn().mockRejectedValueOnce(connectError('ECONNREFUSED')).mockResolvedValueOnce(response(200))
      const pending = openWithHermesRetry(open, new AbortController().signal)
      await vi.runAllTimersAsync()
      expect((await pending).ok).toBe(true)
      expect(open).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends the backoff wait as soon as the turn is stopped', async () => {
    const controller = new AbortController()
    const wait = abortableDelay(60_000, controller.signal)
    controller.abort(new Error('stopped'))
    await expect(wait).rejects.toThrow('stopped')
  })
})
