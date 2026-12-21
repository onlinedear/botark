import { app, ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createMutex } from '@shared/proxyPool'
import {
  WECOM_CHANNEL,
  WECOM_INBOUND,
  WECOM_STATE,
  type WecomBinding,
  type WecomInbound,
  type WecomRecentChat,
  type WecomRequest,
  type WecomState
} from '@shared/wecom'
import { deleteVaultSecret, getVaultSecret, setVaultSecret } from '../securityVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { WecomClient, type WecomClientOptions, type WecomClientState } from './client'
import { parseWecomMessage, splitWecomText, wecomChatLabel } from './protocol'

const VAULT_KEY = 'internal.wecom.credentials'
const CONNECT_TIMEOUT_MS = 20_000
const DELIVERY_TTL_MS = 10 * 60_000
const MAX_TRACKED = 1_000
const MAX_RECENT = 8

const NOT_BOUND_NOTICE =
  '这个会话还没有绑定 Link 协作群。请在电脑上的 Link 里打开要绑定的协作群，在右侧「企业微信」里选中这个会话。'
const RECEIVED_NOTICE = '收到，已交给 Link 协作群处理，回复会陆续发到这里。'

interface Credentials { botId: string; secret: string }
interface Preferences { botId?: string; autoConnect?: boolean; ownerUserId?: string; bindings: WecomBinding[] }

const exclusive = createMutex()
let owner: () => BrowserWindow | null = () => null
let prefs: Preferences | undefined
let client: WecomClient | undefined
let saved = false
let lastError: string | undefined
let recent: WecomRecentChat[] = []
/** Userids that messaged the bot recently (newest first), for picking the owner. */
let senders: string[] = []
/** Delivered to the renderer, waiting for the room to record it. */
const pending = new Map<string, { reqId: string; expiresAt: number }>()
/** Recorded (or being delivered): never deliver the same WeCom message twice. */
const seen = new Map<string, number>()
/** Chats already told they are not bound, so a busy group is not spammed. */
const told = new Set<string>()
const sendQueues = new Map<string, Promise<void>>()

/** Overridable in tests. */
export const wecomTesting = { url: undefined as string | undefined, pingIntervalMs: undefined as number | undefined }

const configPath = () => join(app.getPath('userData'), 'wecom-rooms.json')

function loadPrefs(): Preferences {
  prefs ??= readJsonFile<Preferences>(configPath(), { bindings: [] }, (raw) => Array.isArray((raw as Preferences)?.bindings))
  return prefs
}

function save(next: Preferences): void {
  writeJsonAtomic(configPath(), next)
  prefs = next
}

/** Who can be picked as the owner: recent senders, and the person of each bound single chat (its chatid is their userid). */
function ownerCandidates(): string[] {
  const direct = loadPrefs().bindings.filter((b) => b.chatType === 'single').map((b) => b.chatId)
  return [...new Set([...senders, ...direct])]
}

function view(): WecomState {
  const current = loadPrefs()
  return {
    connected: client?.ready ?? false,
    active: client?.running ?? false,
    saved,
    autoConnect: current.autoConnect ?? false,
    ...(current.botId ? { botId: current.botId } : {}),
    ...(lastError ? { error: lastError } : {}),
    ...(current.ownerUserId ? { ownerUserId: current.ownerUserId } : {}),
    senders: ownerCandidates(),
    bindings: current.bindings,
    recent
  }
}

function emitState(): void {
  const win = owner()
  if (win && !win.isDestroyed()) win.webContents.send(WECOM_STATE, view())
}

function prune(now: number): void {
  for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id)
  for (const [id, expires] of seen) if (expires <= now) seen.delete(id)
  while (seen.size > MAX_TRACKED) seen.delete(seen.keys().next().value!)
}

/** Reply to one callback with a short, already-finished stream message. */
function respond(reqId: string, content: string): void {
  void client?.command('aibot_respond_msg', {
    msgtype: 'stream',
    stream: { id: `stream_${randomUUID()}`, finish: true, content }
  }, reqId).catch(() => undefined)
}

function onMessage(reqId: string, body: unknown): void {
  const message = parseWecomMessage(body)
  if (!message) return
  const id = `wecom-${message.msgId || reqId}`
  const now = Date.now()
  prune(now)
  if (seen.has(id) || pending.has(id)) return
  if (senders[0] !== message.userid) {
    senders = [message.userid, ...senders.filter((user) => user !== message.userid)].slice(0, MAX_RECENT)
    emitState()
  }
  const binding = loadPrefs().bindings.find((b) => b.chatId === message.chatId)
  if (!binding) {
    recent = [
      { chatId: message.chatId, chatType: message.chatType, userid: message.userid, preview: message.text.slice(0, 60), at: now },
      ...recent.filter((chat) => chat.chatId !== message.chatId)
    ].slice(0, MAX_RECENT)
    emitState()
    if (!told.has(message.chatId)) {
      told.add(message.chatId)
      respond(reqId, NOT_BOUND_NOTICE)
    }
    return
  }
  const win = owner()
  if (!win || win.isDestroyed()) return
  pending.set(id, { reqId, expiresAt: now + DELIVERY_TTL_MS })
  const inbound: WecomInbound = { id, roomId: binding.roomId, chatId: message.chatId, user: message.userid,
    ...(message.userid === loadPrefs().ownerUserId ? { owner: true } : {}),
    text: message.text
  }
  win.webContents.send(WECOM_INBOUND, inbound)
}

function onClientState(current: WecomClient, state: WecomClientState, detail?: string): void {
  if (client !== current) return
  if (state === 'subscribed') lastError = undefined
  else if (detail) lastError = detail
  emitState()
}

function stopClient(reason?: string): void {
  const previous = client
  client = undefined
  previous?.stop(reason)
  pending.clear()
  sendQueues.clear()
}

export async function stopWecom(): Promise<void> {
  await exclusive(() => stopClient())
}

async function connect(botId?: string, secret?: string): Promise<void> {
  const provided = botId !== undefined || secret !== undefined
  let creds: Credentials
  if (provided) {
    creds = { botId: botId?.trim() ?? '', secret: secret?.trim() ?? '' }
  } else {
    const stored = await getVaultSecret(VAULT_KEY)
    if (!stored) throw new Error('需要 BotID 和 Secret')
    creds = JSON.parse(stored) as Credentials
  }
  if (!creds.botId || !creds.secret || creds.botId.length > 256 || creds.secret.length > 256 || /\s/.test(creds.botId + creds.secret)) {
    throw new Error('需要 BotID 和 Secret')
  }
  const current = loadPrefs()
  if (current.botId && current.botId !== creds.botId && current.bindings.length) {
    throw new Error('请先解除旧机器人的所有绑定，或点「忘记凭据」')
  }
  stopClient()
  lastError = undefined
  const options: WecomClientOptions = {
    ...creds,
    ...(wecomTesting.url ? { url: wecomTesting.url } : {}),
    ...(wecomTesting.pingIntervalMs ? { pingIntervalMs: wecomTesting.pingIntervalMs } : {}),
    onMessage,
    onState: (state, detail) => onClientState(next, state, detail)
  }
  const next: WecomClient = new WecomClient(options)
  client = next
  const outcome = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(lastError ?? '连接企业微信超时')), CONNECT_TIMEOUT_MS)
    const previous = options.onState!
    options.onState = (state, detail) => {
      previous(state, detail)
      if (state === 'subscribed') { clearTimeout(timer); resolve() }
      if (state === 'stopped') { clearTimeout(timer); reject(new Error(detail ?? '连接已停止')) }
    }
  })
  next.start()
  try {
    await outcome
  } catch (error) {
    if (client === next) stopClient()
    lastError = error instanceof Error ? error.message : String(error)
    throw error
  }
  if (provided) await setVaultSecret(VAULT_KEY, JSON.stringify(creds))
  saved = true
  save({ ...loadPrefs(), botId: creds.botId, autoConnect: true })
}

async function post(roomId: string, text: string): Promise<void> {
  const binding = loadPrefs().bindings.find((b) => b.roomId === roomId)
  if (!binding) return
  const current = client
  if (!current?.ready) throw new Error('企业微信已断开，消息保留在 Link')
  const chatType = binding.chatType === 'group' ? 2 : 1
  const previous = sendQueues.get(binding.chatId) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(async () => {
    for (const content of splitWecomText(text)) {
      if (client !== current) throw new Error('企业微信连接已变更，消息保留在 Link')
      await current.command('aibot_send_msg', {
        chatid: binding.chatId, chat_type: chatType, msgtype: 'markdown', markdown: { content }
      })
    }
  })
  sendQueues.set(binding.chatId, run)
  try {
    await run
  } finally {
    if (sendQueues.get(binding.chatId) === run) sendQueues.delete(binding.chatId)
  }
}

/** The long connection is up and listening for messages (used by keep-awake). */
export function isWecomConnected(): boolean {
  return client?.ready ?? false
}

export function registerWecomIpc(getOwner: () => BrowserWindow | null): void {
  owner = getOwner
  ipcMain.handle(WECOM_CHANNEL, async (event, req: WecomRequest) => {
    const win = owner()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    loadPrefs()
    switch (req.op) {
      case 'status':
        saved = Boolean(await getVaultSecret(VAULT_KEY))
        break
      case 'connect':
        await exclusive(() => connect(req.botId, req.secret))
        break
      case 'disconnect':
        await exclusive(() => {
          stopClient()
          lastError = undefined
          save({ ...loadPrefs(), autoConnect: false })
        })
        break
      case 'forget':
        await exclusive(async () => {
          stopClient()
          await deleteVaultSecret(VAULT_KEY)
          save({ bindings: [] })
          saved = false
          lastError = undefined
          recent = []
          senders = []
          told.clear()
        })
        break
      case 'bind':
        await exclusive(() => {
          const chat = recent.find((item) => item.chatId === req.chatId)
          if (!chat) throw new Error('请先在企业微信里 @机器人 或给它发一条消息，再在这里选择')
          const others = loadPrefs().bindings.filter((b) => b.roomId !== req.roomId)
          if (others.some((b) => b.chatId === req.chatId)) throw new Error('这个会话已绑定其他协作群')
          save({
            ...loadPrefs(),
            bindings: [...others, {
              roomId: req.roomId, chatId: chat.chatId, chatType: chat.chatType, label: wecomChatLabel(chat.chatType, chat.chatId)
            }]
          })
          recent = recent.filter((item) => item.chatId !== req.chatId)
          told.delete(req.chatId)
        })
        break
      case 'owner':
        await exclusive(() => {
          const userid = req.userid?.trim() || undefined
          if (userid && userid !== loadPrefs().ownerUserId && !ownerCandidates().includes(userid)) {
            throw new Error('请先用这个企业微信账号给机器人发一条消息')
          }
          const { ownerUserId: _previous, ...rest } = loadPrefs()
          save(userid ? { ...rest, ownerUserId: userid } : rest)
        })
        break
      case 'unbind':
        await exclusive(() => save({ ...loadPrefs(), bindings: loadPrefs().bindings.filter((b) => b.roomId !== req.roomId) }))
        break
      case 'post':
        await post(req.roomId, req.text)
        break
      case 'received': {
        const item = pending.get(req.id)
        if (item) {
          pending.delete(req.id)
          seen.set(req.id, Date.now() + DELIVERY_TTL_MS)
          respond(item.reqId, RECEIVED_NOTICE)
        }
        break
      }
    }
    return view()
  })
}
