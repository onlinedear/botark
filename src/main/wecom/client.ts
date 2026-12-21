import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { wecomEventType } from './protocol'

/**
 * Minimal client for the WeCom 智能机器人 long connection.
 *
 * client -> server  { cmd, headers: { req_id }, body }
 * server -> client  { cmd: 'aibot_msg_callback' | 'aibot_event_callback', headers: { req_id }, body }
 *                   { headers: { req_id }, errcode, errmsg }   (acknowledgement of a command)
 */

export const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
const ACK_TIMEOUT_MS = 10_000
const PING_INTERVAL_MS = 30_000
const MAX_BACKOFF_MS = 30_000

export type WecomClientState = 'connecting' | 'subscribed' | 'stopped'

export interface WecomClientOptions {
  botId: string
  secret: string
  url?: string
  pingIntervalMs?: number
  onState?: (state: WecomClientState, detail?: string) => void
  onMessage?: (reqId: string, body: unknown) => void
  onEvent?: (reqId: string, body: unknown) => void
}

interface Pending {
  resolve: (frame: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class WecomCommandError extends Error {
  constructor(readonly errcode: number | undefined, errmsg: string | undefined) {
    super(`企业微信 ${errcode ?? '?'}：${errmsg || '请求被拒绝'}`)
  }
}

export class WecomClient {
  private ws: WebSocket | undefined
  private state: WecomClientState = 'stopped'
  private halted = true
  private attempts = 0
  private subscribeId: string | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private deadline: ReturnType<typeof setTimeout> | undefined
  private readonly pending = new Map<string, Pending>()

  constructor(private readonly options: WecomClientOptions) {}

  get ready(): boolean {
    return this.state === 'subscribed' && this.ws?.readyState === WebSocket.OPEN
  }

  get running(): boolean {
    return !this.halted
  }

  start(): void {
    if (!this.halted) return
    this.halted = false
    this.attempts = 0
    this.open()
  }

  stop(reason = '已断开'): void {
    if (this.halted) return
    this.halted = true
    this.teardown(reason)
    this.setState('stopped', reason)
  }

  /** Send a command and wait for its acknowledgement. */
  command(cmd: string, body?: unknown, reqId = `${cmd}_${randomUUID()}`): Promise<Record<string, unknown>> {
    const ws = this.ws
    if (!this.ready || !ws) return Promise.reject(new Error('企业微信未连接'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(`企业微信没有确认 ${cmd}`))
      }, ACK_TIMEOUT_MS)
      this.pending.set(reqId, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, ...(body === undefined ? {} : { body }) }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(reqId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private setState(state: WecomClientState, detail?: string): void {
    this.state = state
    this.options.onState?.(state, detail)
  }

  private open(): void {
    if (this.halted) return
    this.setState('connecting')
    const ws = new WebSocket(this.options.url ?? WECOM_WS_URL)
    this.ws = ws
    this.armDeadline('连接企业微信超时')
    ws.on('open', () => {
      if (this.ws !== ws) return
      this.subscribeId = `aibot_subscribe_${randomUUID()}`
      this.armDeadline('企业微信认证超时')
      ws.send(JSON.stringify({
        cmd: 'aibot_subscribe',
        headers: { req_id: this.subscribeId },
        body: { bot_id: this.options.botId, secret: this.options.secret }
      }))
    })
    ws.on('message', (data) => {
      if (this.ws === ws) this.handle(String(data))
    })
    ws.on('error', () => {
      // 'close' follows and decides what to do.
    })
    ws.on('close', (code) => {
      if (this.ws !== ws) return
      this.reconnect(`连接已断开（${code}）`)
    })
    ws.on('ping', () => ws.pong())
  }

  private handle(raw: string): void {
    let frame: Record<string, unknown>
    try {
      // Control characters occasionally appear in callback text and break JSON.parse.
      frame = JSON.parse(raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')) as Record<string, unknown>
    } catch {
      return
    }
    const headers = frame.headers as Record<string, unknown> | undefined
    const reqId = typeof headers?.req_id === 'string' ? headers.req_id : ''
    if (frame.cmd === 'aibot_msg_callback') {
      if (reqId && this.ready) this.options.onMessage?.(reqId, frame.body)
      return
    }
    if (frame.cmd === 'aibot_event_callback') {
      if (wecomEventType(frame.body) === 'disconnected_event') {
        // Another client subscribed with the same bot; reconnecting would just kick it back.
        this.stop('这个机器人已在别处连接，本机已断开')
        return
      }
      if (reqId && this.ready) this.options.onEvent?.(reqId, frame.body)
      return
    }
    const errcode = typeof frame.errcode === 'number' ? frame.errcode : undefined
    const errmsg = typeof frame.errmsg === 'string' ? frame.errmsg : undefined
    if (reqId && reqId === this.subscribeId) {
      this.subscribeId = undefined
      clearTimeout(this.deadline)
      if (errcode === 0) {
        this.attempts = 0
        this.startPing()
        this.setState('subscribed')
      } else {
        // Wrong BotID / Secret: retrying cannot fix it.
        const reason = errmsg?.replace(/,\s*hint:[\s\S]*$/, '') || '未知错误'
        this.stop(`认证失败：${reason}（${errcode ?? '?'}）`)
      }
      return
    }
    const pending = this.pending.get(reqId)
    if (!pending) return
    this.pending.delete(reqId)
    clearTimeout(pending.timer)
    if (errcode === 0) pending.resolve(frame)
    else pending.reject(new WecomCommandError(errcode, errmsg))
  }

  private startPing(): void {
    clearInterval(this.pingTimer)
    const ws = this.ws
    this.pingTimer = setInterval(() => {
      this.command('ping').catch(() => {
        if (this.ws === ws) this.reconnect('心跳没有回应')
      })
    }, this.options.pingIntervalMs ?? PING_INTERVAL_MS)
  }

  private armDeadline(reason: string): void {
    clearTimeout(this.deadline)
    this.deadline = setTimeout(() => this.reconnect(reason), ACK_TIMEOUT_MS)
  }

  private teardown(reason: string): void {
    clearInterval(this.pingTimer)
    clearTimeout(this.deadline)
    clearTimeout(this.reconnectTimer)
    this.pingTimer = this.deadline = this.reconnectTimer = undefined
    this.subscribeId = undefined
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
      this.pending.delete(id)
    }
    const ws = this.ws
    this.ws = undefined
    if (ws) {
      ws.removeAllListeners()
      ws.on('error', () => {})
      try { ws.terminate() } catch { /* already closed */ }
    }
  }

  private reconnect(reason: string): void {
    if (this.halted) return
    this.teardown(reason)
    this.setState('connecting', reason)
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(this.attempts, 5))
    this.attempts++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.open()
    }, delay)
    this.reconnectTimer.unref?.()
  }
}
