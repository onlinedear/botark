/**
 * Rooter (rooter.mcdonalds.cn), McDonald's China's AI assistant.
 *
 * Login is the site's own BOSS SSO flow, run in a window on the account's partition: the
 * site exchanges the SSO token for an httpOnly `authToken` cookie, which stays in that
 * partition. The main process calls the web app's own endpoints with it:
 *   POST /api/users/me                         who is signed in
 *   GET  /ai-api/v1/models/                    default model
 *   POST /ai-api/v1/chat/chats                 new chat {title, chat_mode}
 *   POST /ai-api/v1/chat/chat                  send (multipart: chat_id, prompt, model_id, ...)
 *   GET  /ai-api/v1/chat/chats/:id/stream      SSE, `event: stream` envelopes {kind, seq, messageId, payload}
 *   DELETE /ai-api/v1/chat/chats/:id/stream    stop
 */
export const ROOTER_ORIGIN = 'https://rooter.mcdonalds.cn'

export const ROOTER_CHANNELS = {
  authStatus: 'link:rooter:auth-status',
  listAccounts: 'link:rooter:list-accounts',
  openLogin: 'link:rooter:open-login',
  cancelLogin: 'link:rooter:cancel-login',
  clearAuth: 'link:rooter:clear-auth',
  send: 'link:rooter:send',
  stop: 'link:rooter:stop',
  event: 'link:rooter:event'
} as const

export interface RooterAuthStatus {
  accountId: string
  signedIn: boolean
  displayName?: string
  handle?: string
  avatarUrl?: string
  detail?: string
}

export interface RooterSendRequest {
  accountId: string
  requestId: string
  text: string
  /** Continue this Rooter chat; omit to start a new one. */
  chatId?: string
}

export interface RooterToolView {
  id: string
  name: string
  status: 'running' | 'completed' | 'errored'
}

export type RooterSendResult =
  | { ok: true; chatId: string; messageId: string; text: string; stopped?: boolean }
  | { ok: false; status: number; message: string; chatId?: string }

export type RooterEvent =
  | { type: 'accepted'; accountId: string; requestId: string; chatId: string; messageId: string }
  | {
      type: 'stream'
      accountId: string
      requestId: string
      chatId: string
      messageId: string
      /** Full reply text so far (a snapshot, not a chunk). */
      text: string
      tools?: RooterToolView[]
      /** Context window share in use, 0-100, when Rooter reports it. */
      contextPercent?: number
    }

export interface RooterBridge {
  authStatus(accountId: string): Promise<RooterAuthStatus>
  listAccounts(): Promise<RooterAuthStatus[]>
  openLogin(accountId: string): Promise<RooterAuthStatus>
  cancelLogin(accountId: string): Promise<void>
  clearAuth(accountId: string): Promise<RooterAuthStatus>
  send(request: RooterSendRequest): Promise<RooterSendResult>
  /** `remoteStatus`: HTTP status of Rooter's own stop call. */
  stop(accountId: string, requestId: string): Promise<{ stopped: boolean; remoteStatus?: number }>
  onEvent(listener: (event: RooterEvent) => void): () => void
}

/** One `event: stream` envelope from the chat stream. */
export interface RooterEnvelope {
  chatId?: string
  messageId?: string
  seq?: number
  kind: string
  payload?: Record<string, unknown>
}

/** Split an SSE buffer into complete events; returns the data of `stream` events and the rest. */
export function takeSseEvents(buffer: string): { events: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n\n')
  const rest = parts.pop() ?? ''
  const events: string[] = []
  for (const part of parts) {
    let name = 'message'
    const data: string[] = []
    for (const line of part.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const i = line.indexOf(':')
      const field = i < 0 ? line : line.slice(0, i)
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
      if (field === 'event') name = value || 'message'
      else if (field === 'data') data.push(value)
    }
    if (name === 'stream' && data.length) events.push(data.join('\n'))
  }
  return { events, rest }
}

export interface RooterTurnState {
  text: string
  tools: Map<string, RooterToolView>
  contextPercent?: number
  done?: 'complete' | 'cancelled' | 'error'
  error?: string
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

/** Fold one envelope of the reply `messageId` into the turn. Returns true when it changed something visible. */
export function applyRooterEnvelope(state: RooterTurnState, env: RooterEnvelope, messageId: string): boolean {
  if (env.messageId && env.messageId !== messageId) return false
  const p = env.payload ?? {}
  switch (env.kind) {
    case 'assistant_text': {
      const text = str(p.text)
      if (!text) return false
      state.text += text
      return true
    }
    case 'stream_reset':
      state.text = ''
      state.tools.clear()
      return true
    case 'tool_started':
    case 'tool_completed':
    case 'tool_failed': {
      const tool = (p.tool && typeof p.tool === 'object' ? p.tool : p) as Record<string, unknown>
      const id = str(tool.id) ?? str(tool.tool_id) ?? `seq-${env.seq ?? state.tools.size}`
      // The started event carries the readable title; later events may only repeat the raw name.
      const name = str(tool.title) ?? state.tools.get(id)?.name ?? str(tool.name) ?? 'Tool'
      state.tools.set(id, {
        id,
        name,
        status: env.kind === 'tool_started' ? 'running' : env.kind === 'tool_completed' ? 'completed' : 'errored'
      })
      return true
    }
    case 'system': {
      const usage = p.context_usage as Record<string, unknown> | undefined
      const pct = typeof usage?.percentage === 'number' ? usage.percentage : undefined
      if (pct !== undefined && pct > 0) state.contextPercent = Math.min(100, pct)
      return false
    }
    case 'complete':
    case 'cancelled':
      state.done = env.kind
      return true
    case 'error':
      state.done = 'error'
      state.error = str(p.error) ?? str(p.message) ?? 'Rooter 回复失败'
      return true
    default:
      return false
  }
}

/** Chat title from the first message, as Rooter's web app does. */
export function rooterChatTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return (line.length > 30 ? `${line.slice(0, 30)}…` : line) || 'Link'
}
