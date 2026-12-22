import { getBotHubBridge } from '../meta-muse/electronBridge'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'
import { createId } from '@shared/id'
import type { RooterAuthStatus, RooterBridge, RooterEvent } from '@shared/rooter'

/**
 * Rooter (rooter.mcdonalds.cn). The main process owns the session (BOSS SSO cookie in
 * the account partition) and streams replies as text snapshots; the Rooter chat id is
 * the bot's session id, so a conversation keeps its Rooter chat.
 */
export class RooterAdapter implements PlatformAdapter {
  readonly id = 'rooter' as const
  readonly name = 'Rooter'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  /** requestId -> conversation it belongs to, for routing stream snapshots. */
  private readonly sends = new Map<string, { conversationId: string; accountId: string; onAccepted?: () => void }>()
  private unsubscribeBridge: (() => void) | null = null
  /** One turn at a time per conversation: a Rooter chat streams one reply at a time. */
  private readonly queues = new Map<string, Promise<unknown>>()
  /** Rooter chat of a conversation, so a send queued before the first reply still joins it. */
  private readonly chatByConversation = new Map<string, string>()

  private bridge(): RooterBridge {
    const bridge = getBotHubBridge()?.rooter
    if (!bridge) throw new AdapterError('not-connected', 'Rooter 需要桌面版 Link')
    if (!this.unsubscribeBridge) this.unsubscribeBridge = bridge.onEvent((event) => this.onBridgeEvent(event))
    return bridge
  }

  private remember(status: RooterAuthStatus): void {
    this.accounts.set(status.accountId, {
      id: status.accountId,
      platformId: 'rooter',
      displayName: status.displayName ?? 'Rooter',
      handle: status.handle ?? status.accountId
    })
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    try {
      const list = await this.bridge().listAccounts()
      for (const item of list) {
        if (item.signedIn) this.remember(item)
        else this.accounts.delete(item.accountId)
      }
      return [...this.accounts.values()]
    } catch {
      return []
    }
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    const status = await this.bridge().authStatus(accountId)
    if (status.signedIn) this.remember(status)
    const next: ConnectionStatus = status.signedIn ? 'online' : 'offline'
    this.setStatus(accountId, next, status.signedIn ? undefined : status.detail)
    return next
  }

  async disconnect(accountId: string): Promise<void> {
    this.setStatus(accountId, 'offline')
  }

  async openLogin(accountId: string): Promise<ConnectionStatus> {
    const status = await this.bridge().openLogin(accountId)
    if (!status.signedIn) {
      this.emit({ type: 'login', accountId, signedIn: false, windowClosed: true })
      this.setStatus(accountId, 'offline', status.detail)
      throw new AdapterError('not-connected', status.detail ?? '没有完成 Rooter 登录')
    }
    this.remember(status)
    this.emit({ type: 'login', accountId, signedIn: true, handle: status.handle, displayName: status.displayName })
    this.setStatus(accountId, 'online')
    return 'online'
  }

  async cancelLogin(accountId: string): Promise<void> {
    await this.bridge().cancelLogin(accountId).catch(() => undefined)
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    const key = `${message.accountId}\u0000${message.conversationId}`
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => this.sendNow(message, key))
    this.queues.set(key, run)
    try {
      return await run
    } finally {
      // Queue drained: a later send follows the bot's own session (a new conversation starts a new chat).
      if (this.queues.get(key) === run) {
        this.queues.delete(key)
        this.chatByConversation.delete(key)
      }
    }
  }

  private async sendNow(message: OutgoingMessage, key: string): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    const bridge = this.bridge()
    const chatId = message.sessionId ?? this.chatByConversation.get(key)
    const requestId = createId('rootreq')
    const { conversationId, accountId } = message
    this.sends.set(requestId, { conversationId, accountId, onAccepted: message.onAccepted })
    const onAbort = () => void bridge.stop(accountId, requestId).catch(() => undefined)
    message.signal?.addEventListener('abort', onAbort, { once: true })
    this.setStatus(accountId, 'busy')
    this.emit({ type: 'typing', conversationId, accountId, isTyping: true })
    try {
      const res = await bridge.send({
        accountId,
        requestId,
        text: message.text,
        ...(chatId ? { chatId } : {})
      })
      if (res.chatId) this.chatByConversation.set(key, res.chatId)
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) this.setStatus(accountId, 'offline', res.message)
        throw new AdapterError(res.status === 401 || res.status === 403 ? 'not-connected' : 'network', res.message)
      }
      this.setStatus(accountId, 'online')
      const text = res.text.trim()
      if (text) {
        const incoming: IncomingMessage = {
          id: `rooter_${res.messageId}`,
          conversationId,
          accountId,
          sessionId: res.chatId,
          text,
          createdAt: Date.now()
        }
        this.emit({ type: 'message', message: incoming })
      }
      return {
        messageId: res.messageId || requestId,
        acceptedAt: Date.now(),
        sessionId: res.chatId,
        ...(!text && !res.stopped ? { noReply: true } : {})
      }
    } catch (error) {
      if (this.getStatus(accountId) === 'busy') this.setStatus(accountId, 'online')
      throw error
    } finally {
      message.signal?.removeEventListener('abort', onAbort)
      this.sends.delete(requestId)
      this.emit({ type: 'typing', conversationId, accountId, isTyping: false })
    }
  }

  private onBridgeEvent(event: RooterEvent): void {
    const send = this.sends.get(event.requestId)
    if (!send) return
    if (event.type === 'accepted') {
      send.onAccepted?.()
      send.onAccepted = undefined
      return
    }
    this.emit({
      type: 'message_delta',
      messageId: `rooter_${event.messageId}`,
      conversationId: send.conversationId,
      accountId: event.accountId,
      sessionId: event.chatId,
      text: event.text,
      ...(event.tools?.length ? { tools: event.tools.map((t) => ({ id: t.id, name: t.name, status: t.status })) } : {})
    })
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[rooter] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }
}

export function createRooterAdapter(): RooterAdapter {
  return new RooterAdapter()
}
