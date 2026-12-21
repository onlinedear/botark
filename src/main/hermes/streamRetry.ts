/**
 * Retry policy for opening a Hermes chat stream, kept pure so it is unit-tested directly.
 *
 * Adapted from Archipelago's upstream-retry.ts (Apache-2.0,
 * https://github.com/xianglifei/archipelago-app): transient gateway failures heal on
 * their own, so a short automatic retry beats making the user resend by hand.
 *
 * Retrying a chat POST can run the same message twice if the server already took it,
 * so only failures where the turn cannot have started are retried:
 *   - 429 (rate limited) and 502/503 (the gateway could not reach or was refusing
 *     Hermes) returned BEFORE any stream body was read;
 *   - network errors where the connection never reached the server (refused, DNS, no route).
 * Not retried: 500/504 and connection resets or timeouts after the request was sent,
 * because Hermes may already be running the turn. Nothing is retried once streaming began.
 */

/** At most 2 retries per message (3 attempts). */
export const HERMES_STREAM_MAX_RETRIES = 2
/** Longest wait a Retry-After header can ask for. */
export const HERMES_STREAM_MAX_RETRY_AFTER_MS = 10_000

const RETRYABLE_STATUS = new Set([429, 502, 503])
const NEVER_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT'
])

export function isRetryableHermesStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status)
}

/** Walk `error.cause` (undici wraps the socket error) for a code meaning "never connected". */
export function isNeverConnectedError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && NEVER_CONNECTED_CODES.has(code)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** Backoff: 1s then 3s; 429 doubles to 2s then 6s. A sane Retry-After (seconds) wins, capped. */
export function hermesRetryDelayMs(status: number | undefined, attempt: number, retryAfter?: string | null): number {
  const seconds = retryAfter && /^\d{1,4}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined
  if (seconds !== undefined) return Math.min(seconds * 1000, HERMES_STREAM_MAX_RETRY_AFTER_MS)
  const table = status === 429 ? [2_000, 6_000] : [1_000, 3_000]
  return table[Math.min(attempt, table.length - 1)] ?? 3_000
}

/** Sleep that ends early (rejecting) when the user stops the turn. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Open a stream, retrying only the failures above. `open` must issue one fresh request.
 * Returns the last response (ok or not) so the caller's normal error handling still runs.
 */
export async function openWithHermesRetry(
  open: () => Promise<Response>,
  signal: AbortSignal,
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void,
  maxRetries = HERMES_STREAM_MAX_RETRIES
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    let res: Response
    try {
      res = await open()
    } catch (error) {
      if (signal.aborted || attempt >= maxRetries || !isNeverConnectedError(error)) throw error
      const delayMs = hermesRetryDelayMs(undefined, attempt)
      onRetry?.({ attempt: attempt + 1, delayMs, reason: 'network' })
      await abortableDelay(delayMs, signal)
      continue
    }
    if (res.ok || !isRetryableHermesStatus(res.status) || attempt >= maxRetries || signal.aborted) return res
    const delayMs = hermesRetryDelayMs(res.status, attempt, res.headers.get('Retry-After'))
    // Discard the error body; a fresh request follows.
    void res.body?.cancel().catch(() => undefined)
    onRetry?.({ attempt: attempt + 1, delayMs, reason: `http_${res.status}` })
    await abortableDelay(delayMs, signal)
  }
}
