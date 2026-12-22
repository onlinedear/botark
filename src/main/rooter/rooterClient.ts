/**
 * Rooter (rooter.mcdonalds.cn) for Link: BOSS SSO login in a window on the account's
 * partition, then the web app's own chat endpoints with the partition's `authToken`
 * cookie (httpOnly; never read or logged here). See shared/rooter.ts for the endpoints.
 */
import { app, BrowserWindow, session as electronSession, shell, type Session } from 'electron'
import { join } from 'node:path'
import {
  applyRooterEnvelope,
  ROOTER_ORIGIN,
  rooterChatTitle,
  takeSseEvents,
  type RooterAuthStatus,
  type RooterEnvelope,
  type RooterEvent,
  type RooterSendRequest,
  type RooterSendResult,
  type RooterTurnState
} from '@shared/rooter'
import { getAppWindowIcon } from '../appIcon'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { applyProxyToPartition } from '../muse/accountProxy'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { partitionForAccount } from '../webContentsViewManager'

const REQUEST_TIMEOUT_MS = 30_000
/** A reply with no stream event for this long is given up (tools can run for minutes). */
const STREAM_IDLE_MS = 180_000
const STREAM_MAX_MS = 15 * 60_000
const EMIT_THROTTLE_MS = 80
/** Hosts the login window may show; anything else opens in the system browser. */
const LOGIN_HOSTS = /^(?:rooter\.mcdonalds\.cn|boss-sso(?:sit|uat)?\.mcdonalds\.cn)$/i

type Emit = (event: RooterEvent) => void
let emit: Emit = () => undefined
export function setRooterEmitter(fn: Emit): void {
  emit = fn
}

// ---- account list (names only; the credential is the partition's cookie) ----------

interface StoredAccount {
  displayName?: string
  handle?: string
  avatarUrl?: string
}

function storeFile(): string {
  return join(app.getPath('userData'), 'rooter-accounts.json')
}

function readStore(): Record<string, StoredAccount> {
  return readJsonFile<Record<string, StoredAccount>>(storeFile(), {}, (raw) => Boolean(raw && typeof raw === 'object' && !Array.isArray(raw)))
}

function writeStore(store: Record<string, StoredAccount>): void {
  writeJsonAtomic(storeFile(), store, 0o600)
}

const proxied = new Set<string>()
async function sessionFor(accountId: string): Promise<Session> {
  if (!proxied.has(accountId)) {
    await applyProxyToPartition(accountId)
    proxied.add(accountId)
  }
  return electronSession.fromPartition(partitionForAccount(accountId))
}

async function rooterFetch(accountId: string, path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const ses = await sessionFor(accountId)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Rooter 请求超时')), timeoutMs)
  const outer = init.signal
  const onAbort = () => controller.abort(outer?.reason)
  outer?.addEventListener('abort', onAbort, { once: true })
  try {
    return await ses.fetch(ROOTER_ORIGIN + path, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
  }
}

/** Rooter wraps most bodies as {success, data}. */
function unwrap(raw: unknown): Record<string, unknown> {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const data = 'data' in obj && obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj
  return data
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  try {
    return unwrap(JSON.parse(text))
  } catch {
    return {}
  }
}

function errorText(body: Record<string, unknown>, status: number): string {
  const m = body.message ?? body.detail ?? body.error
  if (typeof m === 'string' && m) return m.slice(0, 300)
  return status === 401 ? '未登录 Rooter，或登录已过期' : `Rooter 请求失败（HTTP ${status}）`
}

// ---- auth -----------------------------------------------------------------

export async function rooterAuthStatus(accountId: string): Promise<RooterAuthStatus> {
  try {
    const res = await rooterFetch(accountId, '/api/users/me', { method: 'POST' })
    if (res.status === 401 || res.status === 403) return { accountId, signedIn: false, detail: '未登录 Rooter，或登录已过期' }
    if (!res.ok) return { accountId, signedIn: false, detail: `Rooter 暂时无法访问（HTTP ${res.status}）` }
    const body = await readJson(res)
    const user = (body.user && typeof body.user === 'object' ? body.user : body) as Record<string, unknown>
    const status: RooterAuthStatus = {
      accountId,
      signedIn: true,
      ...(typeof user.name === 'string' ? { displayName: user.name } : {}),
      ...(typeof user.email === 'string' ? { handle: user.email } : {}),
      ...(typeof user.avatarUrl === 'string' && /^https:\/\//.test(user.avatarUrl) ? { avatarUrl: user.avatarUrl } : {})
    }
    const store = readStore()
    const prev = store[accountId]
    if (!prev || prev.displayName !== status.displayName || prev.handle !== status.handle || prev.avatarUrl !== status.avatarUrl) {
      store[accountId] = { displayName: status.displayName, handle: status.handle, avatarUrl: status.avatarUrl }
      writeStore(store)
    }
    return status
  } catch (error) {
    return { accountId, signedIn: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

export async function rooterListAccounts(): Promise<RooterAuthStatus[]> {
  return Promise.all(Object.keys(readStore()).map((id) => rooterAuthStatus(id)))
}

const loginWindows = new Map<string, { win: BrowserWindow; done: (status: RooterAuthStatus) => void }>()

/** Open the site in a window; its own redirect goes to BOSS SSO and back. Resolves when signed in or closed. */
export async function rooterOpenLogin(accountId: string): Promise<RooterAuthStatus> {
  const already = await rooterAuthStatus(accountId)
  if (already.signedIn) return already
  const open = loginWindows.get(accountId)
  if (open && !open.win.isDestroyed()) {
    open.win.show()
    open.win.focus()
  }
  const ses = await sessionFor(accountId)
  const icon = getAppWindowIcon()
  return new Promise<RooterAuthStatus>((resolve) => {
    const win = new BrowserWindow({
      width: 520,
      height: 720,
      title: nativeDisplayCopy('登录 Rooter', 'Sign in to Rooter'),
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      ...(icon ? { icon } : {}),
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    let settled = false
    let checking = false
    const finish = (status: RooterAuthStatus) => {
      if (settled) return
      settled = true
      clearInterval(poll)
      loginWindows.delete(accountId)
      if (!win.isDestroyed()) win.destroy()
      resolve(status)
    }
    loginWindows.set(accountId, { win, done: finish })
    const check = async () => {
      if (settled || checking) return
      checking = true
      try {
        const status = await rooterAuthStatus(accountId)
        if (status.signedIn) finish(status)
      } finally {
        checking = false
      }
    }
    const poll = setInterval(() => void check(), 1500)
    const allowed = (url: string) => {
      try {
        const u = new URL(url)
        return u.protocol === 'https:' && LOGIN_HOSTS.test(u.hostname)
      } catch {
        return false
      }
    }
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (!allowed(url)) {
        event.preventDefault()
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      }
    })
    win.webContents.on('did-navigate', () => void check())
    win.on('closed', () => {
      if (settled) return
      void rooterAuthStatus(accountId).then((status) =>
        finish(status.signedIn ? status : { accountId, signedIn: false, detail: '登录窗口已关闭' })
      )
    })
    void win.loadURL(`${ROOTER_ORIGIN}/`).catch(() => undefined)
  })
}

export async function rooterCancelLogin(accountId: string): Promise<void> {
  const open = loginWindows.get(accountId)
  open?.done({ accountId, signedIn: false, detail: '登录已取消' })
  const store = readStore()
  // Abandoned before any sign-in: drop the half-made session.
  if (!store[accountId]) {
    const ses = electronSession.fromPartition(partitionForAccount(accountId))
    await ses.clearStorageData().catch(() => undefined)
  }
}

export async function rooterClearAuth(accountId: string): Promise<RooterAuthStatus> {
  const ids = accountId === '*' ? Object.keys(readStore()) : [accountId]
  const store = readStore()
  for (const id of ids) {
    await rooterFetch(id, '/api/auth/logout', { method: 'POST' }, 8_000).catch(() => undefined)
    const ses = electronSession.fromPartition(partitionForAccount(id))
    await ses.clearStorageData().catch(() => undefined)
    delete store[id]
  }
  writeStore(store)
  return { accountId, signedIn: false }
}

// ---- chat -----------------------------------------------------------------

interface ActiveTurn {
  accountId: string
  chatId?: string
  messageId?: string
  stopped: boolean
  controller: AbortController
}

const turns = new Map<string, ActiveTurn>()
const defaultModels = new Map<string, { id: string; at: number }>()

export function hasActiveRooterTurns(): boolean {
  return turns.size > 0
}

async function defaultModel(accountId: string): Promise<string | undefined> {
  const cached = defaultModels.get(accountId)
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.id
  const res = await rooterFetch(accountId, '/ai-api/v1/models/')
  if (!res.ok) return cached?.id
  const body = await readJson(res)
  const models = Array.isArray(body.models) ? (body.models as Array<Record<string, unknown>>) : []
  const id = (typeof body.default_model_id === 'string' && body.default_model_id) ||
    (typeof models[0]?.model_id === 'string' ? (models[0].model_id as string) : undefined)
  if (id) defaultModels.set(accountId, { id, at: Date.now() })
  return id
}

export async function rooterSend(req: RooterSendRequest): Promise<RooterSendResult> {
  const text = req.text.trim()
  if (!text) return { ok: false, status: 400, message: '消息内容不能为空' }
  const turn: ActiveTurn = { accountId: req.accountId, stopped: false, controller: new AbortController() }
  turns.set(req.requestId, turn)
  const signal = turn.controller.signal
  try {
    let chatId = req.chatId
    if (!chatId) {
      const res = await rooterFetch(req.accountId, '/ai-api/v1/chat/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: rooterChatTitle(text), chat_mode: 'chat' }),
        signal
      })
      const body = await readJson(res)
      if (!res.ok || typeof body.id !== 'string') return { ok: false, status: res.status, message: errorText(body, res.status) }
      chatId = body.id
    }
    turn.chatId = chatId
    const modelId = await defaultModel(req.accountId)
    if (!modelId) return { ok: false, status: 503, message: 'Rooter 没有可用的模型', chatId }

    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('prompt', text)
    form.append('model_id', modelId)
    form.append('thinking_mode', 'off')
    form.append('retrieval_mode', 'auto')
    const sent = await rooterFetch(req.accountId, '/ai-api/v1/chat/chat', { method: 'POST', body: form, signal })
    const sentBody = await readJson(sent)
    if (!sent.ok || typeof sentBody.message_id !== 'string') {
      // A remembered chat may have been deleted on the web: start a new one once.
      if (req.chatId && (sent.status === 404 || sent.status === 410)) {
        turns.delete(req.requestId)
        return rooterSend({ ...req, chatId: undefined })
      }
      return { ok: false, status: sent.status, message: errorText(sentBody, sent.status), chatId }
    }
    const messageId = sentBody.message_id
    turn.messageId = messageId
    emit({ type: 'accepted', accountId: req.accountId, requestId: req.requestId, chatId, messageId })
    if (turn.stopped) await stopRemote(turn)

    const afterSeq = typeof sentBody.last_seq === 'number' ? sentBody.last_seq : 0
    const state = await readStream(req, turn, chatId, messageId, afterSeq)
    if (state.done === 'error') return { ok: false, status: 502, message: state.error ?? 'Rooter 回复失败', chatId }
    return { ok: true, chatId, messageId, text: state.text, ...(state.done === 'cancelled' || turn.stopped ? { stopped: true } : {}) }
  } catch (error) {
    if (turn.stopped) return { ok: true, chatId: turn.chatId ?? '', messageId: turn.messageId ?? '', text: '', stopped: true }
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error), chatId: turn.chatId }
  } finally {
    turns.delete(req.requestId)
  }
}

async function readStream(
  req: RooterSendRequest,
  turn: ActiveTurn,
  chatId: string,
  messageId: string,
  afterSeq: number
): Promise<RooterTurnState> {
  const state: RooterTurnState = { text: '', tools: new Map() }
  let lastEmit = 0
  let pending: ReturnType<typeof setTimeout> | undefined
  const publish = (force = false) => {
    const now = Date.now()
    if (!force && now - lastEmit < EMIT_THROTTLE_MS) {
      pending ??= setTimeout(() => {
        pending = undefined
        publish(true)
      }, EMIT_THROTTLE_MS)
      return
    }
    lastEmit = now
    emit({
      type: 'stream',
      accountId: req.accountId,
      requestId: req.requestId,
      chatId,
      messageId,
      text: state.text,
      ...(state.tools.size ? { tools: [...state.tools.values()] } : {}),
      ...(state.contextPercent !== undefined ? { contextPercent: state.contextPercent } : {})
    })
  }
  const res = await rooterFetch(
    req.accountId,
    `/ai-api/v1/chat/chats/${encodeURIComponent(chatId)}/stream?after_seq=${afterSeq}`,
    { headers: { Accept: 'text/event-stream' }, signal: turn.controller.signal },
    STREAM_MAX_MS
  )
  if (!res.ok || !res.body) {
    state.done = 'error'
    state.error = `Rooter 回复流打开失败（HTTP ${res.status}）`
    return state
  }
  const reader = res.body.getReader()
  // The fetch signal only covers the headers; stop and the idle timer end the body here.
  const onAbort = () => void reader.cancel().catch(() => undefined)
  turn.controller.signal.addEventListener('abort', onAbort, { once: true })
  const decoder = new TextDecoder()
  let buffer = ''
  let idle: ReturnType<typeof setTimeout> | undefined
  const armIdle = () => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => turn.controller.abort(new Error('Rooter 长时间没有回复')), STREAM_IDLE_MS)
  }
  armIdle()
  try {
    while (!state.done) {
      const { value, done } = await reader.read()
      if (done) break
      armIdle()
      const taken = takeSseEvents(buffer + decoder.decode(value, { stream: true }))
      buffer = taken.rest
      for (const data of taken.events) {
        let env: RooterEnvelope
        try {
          env = JSON.parse(data) as RooterEnvelope
        } catch {
          continue
        }
        if (applyRooterEnvelope(state, env, messageId)) publish(Boolean(state.done))
        if (state.done) break
      }
    }
  } catch (error) {
    if (!turn.stopped) {
      state.done = 'error'
      state.error = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (idle) clearTimeout(idle)
    if (pending) clearTimeout(pending)
    turn.controller.signal.removeEventListener('abort', onAbort)
    void reader.cancel().catch(() => undefined)
  }
  // The stream can close without a terminal envelope; read the stored reply instead.
  if (!state.done && !turn.stopped) {
    const stored = await storedReply(req.accountId, chatId, messageId).catch(() => undefined)
    if (stored !== undefined) state.text = stored
    state.done = 'complete'
  }
  publish(true)
  return state
}

async function storedReply(accountId: string, chatId: string, messageId: string): Promise<string | undefined> {
  const res = await rooterFetch(accountId, `/ai-api/v1/chat/chats/${encodeURIComponent(chatId)}/messages?limit=10`)
  if (!res.ok) return undefined
  const raw = JSON.parse(await res.text()) as Record<string, unknown>
  const body = unwrap(raw)
  const items = (Array.isArray(body.items) ? body.items : Array.isArray(raw.items) ? raw.items : []) as Array<Record<string, unknown>>
  const hit = items.find((m) => m.id === messageId)
  return typeof hit?.content_text === 'string' ? hit.content_text : undefined
}

/** Ask Rooter to stop generating; returns the HTTP status (0 when it could not be sent). */
async function stopRemote(turn: ActiveTurn): Promise<number> {
  if (!turn.chatId) return 0
  const q = turn.messageId ? `?message_id=${encodeURIComponent(turn.messageId)}` : ''
  const res = await rooterFetch(turn.accountId, `/ai-api/v1/chat/chats/${encodeURIComponent(turn.chatId)}/stream${q}`, {
    method: 'DELETE',
    headers: { 'request-timestamp': String(Date.now()) }
  }, 8_000).catch(() => undefined)
  return res?.status ?? 0
}

export async function rooterStop(accountId: string, requestId: string): Promise<{ stopped: boolean; remoteStatus?: number }> {
  const turn = turns.get(requestId)
  if (!turn || turn.accountId !== accountId) return { stopped: false }
  turn.stopped = true
  const remoteStatus = await stopRemote(turn)
  turn.controller.abort(new Error('stopped'))
  return { stopped: true, remoteStatus }
}
