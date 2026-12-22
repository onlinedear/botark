import { createId } from '@shared/id'
import type { AcpMainEvent, AcpPermissionInfo, AcpPresetId, AcpRpcRequest, AcpRpcResponse } from '@shared/ipc'
import type { ApprovalDecision, MuseApproval, MuseApprovalOption } from '@shared/museApprovals'
import { getBotHubBridge } from '../meta-muse/electronBridge'
import { statusAfterSendFailure } from '../sendFailure'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type PlatformId,
  type SendReceipt,
  type Unsubscribe
} from '../types'

/** Renderer-side description of one ACP CLI. The id doubles as the BotArk platform id. */
export interface AcpAdapterPreset {
  id: AcpPresetId & PlatformId
  name: string
}

async function invokeAcpRpc(request: AcpRpcRequest): Promise<unknown> {
  const bridge = getBotHubBridge()?.acp
  if (!bridge?.rpc) {
    throw new AdapterError('not-connected', 'Local agents need the desktop app (Electron main required)')
  }
  const res = (await bridge.rpc(request)) as AcpRpcResponse
  if (!res.ok) {
    throw new AdapterError(
      res.status === 401 || res.status === 404 || res.status === 503
        ? 'not-connected'
        : res.status === 400
          ? 'unsupported'
          : 'network',
      res.message || `Local agent RPC failed (${res.status})`
    )
  }
  return res.data
}

const OPTION_KIND: Record<string, ApprovalDecision> = {
  allow_once: 'allow_once',
  allow_always: 'allow_always',
  reject_once: 'deny',
  reject_always: 'deny_always'
}

/** Kinds whose effect is fully described by BotArk's own label ("允许一次" / "拒绝"). */
const PLAIN_KINDS = new Set(['allow_once', 'reject_once'])

/** ACP permission request -> the approval card shape shared with Muse/Grok. The option id rides in `scope`. */
function toApproval(info: AcpPermissionInfo): MuseApproval {
  // Once-only kinds use BotArk's translated labels. "Always" kinds keep the agent's
  // own text, because it names the scope (Claude Code's "allow all edits during this
  // session" also switches the session to acceptEdits); a generic "总是允许" hides that.
  const details: MuseApprovalOption[] = info.options.map((o) => ({
    kind: OPTION_KIND[o.kind] ?? o.kind,
    ...(PLAIN_KINDS.has(o.kind) ? {} : { label: o.name }),
    scope: o.optionId
  }))
  return {
    id: info.id,
    status: 'pending',
    title: info.title,
    hasExplicitTitle: true,
    detail: info.detail,
    approvalType: 'acp_permission',
    decisionOptionDetails: details,
    raw: info
  }
}

/**
 * Generic adapter for local agents that speak the Agent Client Protocol.
 *
 * One instance per preset (Kiro CLI, …). The Electron main process owns the
 * agent process and the ACP connection (`src/main/acp`); this class maps its
 * events onto the shared adapter contract: streamed replies with tool-call
 * chips, and permission requests as approval cards.
 */
export class AcpAdapter implements PlatformAdapter {
  readonly id: PlatformId
  readonly name: string

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly approvals = new Map<string, MuseApproval[]>()
  private readonly activeSends = new Map<string, { accountId: string; conversationId: string }>()
  private readonly pendingAcceptances = new Map<string, () => void>()
  private readonly listeners = new Set<AdapterListener>()
  private bridgeUnsub: Unsubscribe | null = null

  constructor(preset: AcpAdapterPreset) {
    this.id = preset.id
    this.name = preset.name
    this.bindBridgeEvents()
  }

  /** Events from main carry no platform id; only handle accounts this preset owns. */
  private owns(accountId: string): boolean {
    return this.accounts.has(accountId)
  }

  private bindBridgeEvents(): void {
    const bridge = getBotHubBridge()?.acp
    if (!bridge || this.bridgeUnsub) return
    this.bridgeUnsub = bridge.onEvent((event) => this.handleMainEvent(event))
  }

  private handleMainEvent(event: AcpMainEvent): void {
    if (event.type === 'accepted') {
      this.pendingAcceptances.get(event.requestId)?.()
      return
    }
    if (!this.owns(event.accountId)) return
    switch (event.type) {
      case 'login':
        if (event.signedIn) {
          this.upsert(event.accountId, { displayName: event.displayName, handle: event.handle })
          this.emit({
            type: 'login',
            accountId: event.accountId,
            signedIn: true,
            handle: event.handle,
            displayName: event.displayName
          })
          this.setStatus(event.accountId, 'online')
        } else {
          this.emit({ type: 'login', accountId: event.accountId, signedIn: false })
          this.setStatus(event.accountId, 'offline')
        }
        return
      case 'activity':
        this.emit({
          type: 'activity',
          accountId: event.accountId,
          activity: {
            code: event.activityCode,
            text: event.activityText ?? null,
            emoji: null,
            agentId: null,
            subagents: 0,
            busy: event.busy
          }
        })
        return
      case 'approvals': {
        const pending = event.pending.map(toApproval)
        this.approvals.set(event.accountId, pending)
        this.emit({ type: 'approvals', accountId: event.accountId, pending })
        if (pending.length) this.setStatus(event.accountId, 'attention')
        else if (this.getStatus(event.accountId) === 'attention') this.setStatus(event.accountId, 'busy')
        return
      }
      case 'stream': {
        const active = event.requestId ? this.activeSends.get(event.requestId) : undefined
        const conversationId = event.conversationId || active?.conversationId
        if (!conversationId) return
        const tools = event.tools?.map((tool) => ({ ...tool }))
        if (!event.done) {
          this.emit({
            type: 'message_delta',
            messageId: event.messageId,
            conversationId,
            accountId: event.accountId,
            sessionId: event.sessionId,
            text: event.text,
            tools
          })
          return
        }
        if (event.text || tools?.length) {
          this.emit({
            type: 'message',
            message: {
              id: event.messageId,
              conversationId,
              accountId: event.accountId,
              sessionId: event.sessionId,
              text: event.text,
              tools,
              ...(event.usage ? { turnUsage: event.usage } : {}),
              createdAt: Date.now()
            }
          })
        }
        return
      }
    }
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error(`[${this.id}] listener failed`, error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }

  private upsert(accountId: string, patch?: Partial<PlatformAccount>): void {
    const prev = this.accounts.get(accountId)
    this.accounts.set(accountId, {
      id: accountId,
      platformId: this.id,
      displayName: patch?.displayName ?? prev?.displayName ?? this.name,
      handle: patch?.handle ?? prev?.handle ?? accountId,
      avatarUrl: patch?.avatarUrl ?? prev?.avatarUrl
    })
    if (!this.statuses.has(accountId)) this.statuses.set(accountId, 'offline')
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return [...this.accounts.values()]
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    this.upsert(accountId)
    const bridge = getBotHubBridge()?.acp
    if (!bridge) {
      this.setStatus(accountId, 'offline', 'Electron required')
      return 'offline'
    }
    try {
      const status = await bridge.authStatus(accountId)
      if (!status.signedIn) {
        const next: ConnectionStatus = status.presetId ? 'error' : 'offline'
        this.setStatus(accountId, next, status.error || `${this.name} not configured`)
        return next
      }
      this.upsert(accountId, { displayName: status.displayName || this.name, handle: status.handle || accountId })
      this.setStatus(accountId, 'online')
      return 'online'
    } catch (error) {
      this.setStatus(accountId, 'error', error instanceof Error ? error.message : String(error))
      return 'error'
    }
  }

  async disconnect(accountId: string): Promise<void> {
    await invokeAcpRpc({ accountId, op: 'stopRun' }).catch(() => undefined)
    this.setStatus(accountId, 'offline')
  }

  async signOut(accountId: string): Promise<void> {
    await getBotHubBridge()?.acp?.clearAuth(accountId).catch(() => undefined)
    this.approvals.delete(accountId)
    this.accounts.delete(accountId)
    this.setStatus(accountId, 'offline')
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    this.bindBridgeEvents()
    const { accountId, conversationId, text, onAccepted, signal } = message
    const attachments = message.attachments?.map((a) => {
      if (!a.dataBase64) {
        throw new AdapterError('unsupported', `附件 ${a.name} 已不在内存中，请重新添加`)
      }
      return { name: a.name, mimeType: a.mimeType, dataBase64: a.dataBase64 }
    })
    if (signal?.aborted) throw new DOMException(`${this.name} request aborted`, 'AbortError')
    this.upsert(accountId)

    const requestId = createId('acpreq')
    this.activeSends.set(requestId, { accountId, conversationId })
    let accepted = false
    const markAccepted = (): void => {
      if (accepted) return
      accepted = true
      onAccepted?.()
    }
    this.pendingAcceptances.set(requestId, markAccepted)
    const onAbort = (): void => {
      void invokeAcpRpc({ accountId, op: 'stopRun', requestId }).catch(() => undefined)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    this.setStatus(accountId, 'busy')
    this.emit({ type: 'typing', conversationId, accountId, isTyping: true })
    try {
      const res = (await invokeAcpRpc({
        accountId,
        op: 'sendMessage',
        conversationId,
        requestId,
        text,
        ...(attachments?.length ? { attachments } : {}),
        // Room members keep one ACP session across the room's turns and get the room tools.
        ...(message.room ? { room: message.room, ...(message.sessionId ? { sessionId: message.sessionId } : {}) } : {})
      })) as {
        messageId?: string
        sessionId?: string
        text?: string
        stopReason?: string
      }
      markAccepted()
      this.setStatus(accountId, 'online')
      this.emit({ type: 'typing', conversationId, accountId, isTyping: false })
      // A turn the user stopped is not a missing reply, even when it stopped before any text.
      const silent = !res?.text && res?.stopReason !== 'cancelled'
      return {
        messageId: res?.messageId || createId('acpm'),
        acceptedAt: Date.now(),
        sessionId: res?.sessionId,
        ...(silent ? { noReply: true } : {})
      }
    } catch (error) {
      // Once the prompt reached the agent, a later failure must not read as "not sent".
      const surfaced =
        accepted && !(error instanceof AdapterError && error.code === 'no-reply')
          ? new AdapterError('no-reply', error instanceof Error ? error.message : `${this.name} gave no reply`)
          : error
      this.setStatus(accountId, statusAfterSendFailure(surfaced), surfaced instanceof Error ? surfaced.message : undefined)
      this.emit({ type: 'typing', conversationId, accountId, isTyping: false })
      throw surfaced
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeSends.delete(requestId)
      this.pendingAcceptances.delete(requestId)
    }
  }

  async listApprovals(accountId: string): Promise<MuseApproval[]> {
    if (!getBotHubBridge()?.acp) return []
    const raw = (await invokeAcpRpc({ accountId, op: 'listApprovals' })) as AcpPermissionInfo[]
    const pending = Array.isArray(raw) ? raw.map(toApproval) : []
    this.approvals.set(accountId, pending)
    return pending
  }

  async decideApproval(
    accountId: string,
    approvalId: string,
    decision: ApprovalDecision | string,
    opts?: { scope?: string }
  ): Promise<void> {
    await invokeAcpRpc({ accountId, op: 'decideApproval', approvalId, optionId: opts?.scope, decision })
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
}

export function createKiroAdapter(): PlatformAdapter {
  return new AcpAdapter({ id: 'kiro', name: 'Kiro CLI' })
}

export function createClaudeCodeAdapter(): PlatformAdapter {
  return new AcpAdapter({ id: 'claude-code', name: 'Claude Code' })
}

export function createOpenClawAdapter(): PlatformAdapter {
  return new AcpAdapter({ id: 'openclaw', name: 'OpenClaw' })
}
