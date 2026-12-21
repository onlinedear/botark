import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { WECOM_INBOUND, WECOM_STATE, type WecomRequest, type WecomState } from '@shared/wecom'

const mock = vi.hoisted(() => ({
  path: '',
  handler: undefined as undefined | ((event: unknown, req: unknown) => Promise<unknown>),
  vault: new Map<string, string>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => mock.path },
  ipcMain: { handle: (_channel: string, fn: typeof mock.handler) => { mock.handler = fn } }
}))
vi.mock('../securityVault', () => ({
  getVaultSecret: async (key: string) => mock.vault.get(key) ?? null,
  setVaultSecret: async (key: string, value: string) => { mock.vault.set(key, value) },
  deleteVaultSecret: async (key: string) => { mock.vault.delete(key) }
}))

const { registerWecomIpc, stopWecom, wecomTesting } = await import('./wecomIpc')

interface Frame { cmd?: string; headers: { req_id: string }; body?: Record<string, unknown> }

let server: WebSocketServer
let peer: WebSocket | undefined
const frames: Frame[] = []
/** errcode for the next frames of a command, default 0. */
const reject = new Map<string, { errcode: number; errmsg: string }>()

beforeAll(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'wecom-loopback-'))
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listen failed')
  wecomTesting.url = `ws://127.0.0.1:${address.port}`
  server.on('connection', (ws) => {
    peer = ws
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const failure = reject.get(frame.cmd ?? '')
      ws.send(JSON.stringify({ headers: frame.headers, errcode: failure?.errcode ?? 0, errmsg: failure?.errmsg ?? 'ok' }))
    })
  })
})

afterAll(async () => {
  await stopWecom()
  for (const client of server.clients) client.terminate()
  server.close()
  await rm(mock.path, { recursive: true, force: true })
})

const sender = { mainFrame: {}, send: vi.fn() }
const request = (req: WecomRequest): Promise<WecomState> =>
  mock.handler!({ sender, senderFrame: sender.mainFrame }, req) as Promise<WecomState>
const push = (reqId: string, body: Record<string, unknown>) =>
  peer!.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body }))
const groupText = (msgid: string, content: string) => ({
  msgid, chattype: 'group', chatid: 'wrGROUP123456', from: { userid: 'zhangsan' }, msgtype: 'text', text: { content }
})
const sent = (cmd: string) => frames.filter((frame) => frame.cmd === cmd)
const inbound = () => sender.send.mock.calls.filter(([channel]) => channel === WECOM_INBOUND).map(([, msg]) => msg)

it('subscribes, binds a chat that messaged the bot, relays it once and sends replies back', async () => {
  registerWecomIpc(() => ({ webContents: sender, isDestroyed: () => false }) as unknown as BrowserWindow)

  const connected = await request({ op: 'connect', botId: 'bot-1', secret: 'fixture-secret' })
  expect(connected).toMatchObject({ connected: true, active: true, saved: true, autoConnect: true, botId: 'bot-1' })
  expect(sent('aibot_subscribe')[0]?.body).toEqual({ bot_id: 'bot-1', secret: 'fixture-secret' })
  expect(JSON.parse(mock.vault.get('internal.wecom.credentials')!)).toEqual({ botId: 'bot-1', secret: 'fixture-secret' })

  // An unbound chat is listed for binding and told once how to bind it.
  push('cb-1', groupText('m1', '@Link助手 第一条'))
  push('cb-2', groupText('m2', '@Link助手 第二条'))
  await vi.waitFor(() => expect(sent('aibot_respond_msg')).toHaveLength(1))
  const notice = sent('aibot_respond_msg')[0]!
  expect(notice.headers.req_id).toBe('cb-1')
  expect(JSON.stringify(notice.body)).toContain('还没有绑定')
  const listed = await request({ op: 'status' })
  expect(listed.recent).toMatchObject([{ chatId: 'wrGROUP123456', chatType: 'group', userid: 'zhangsan', preview: '第二条' }])
  expect(inbound()).toHaveLength(0)
  expect(sender.send.mock.calls.some(([channel]) => channel === WECOM_STATE)).toBe(true)

  await expect(request({ op: 'bind', roomId: 'room', chatId: 'not-seen' })).rejects.toThrow('@机器人')
  const bound = await request({ op: 'bind', roomId: 'room', chatId: 'wrGROUP123456' })
  expect(bound.bindings).toEqual([{ roomId: 'room', chatId: 'wrGROUP123456', chatType: 'group', label: '群聊 …123456' }])
  expect(bound.recent).toEqual([])
  await expect(request({ op: 'bind', roomId: 'other', chatId: 'wrGROUP123456' })).rejects.toThrow()

  // A bound chat reaches the room once, even when WeCom repeats the callback.
  push('cb-3', groupText('m3', '@Link助手 请 @Kiro 看一下'))
  push('cb-3', groupText('m3', '@Link助手 请 @Kiro 看一下'))
  await vi.waitFor(() => expect(inbound()).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(inbound()).toEqual([{ id: 'wecom-m3', roomId: 'room', chatId: 'wrGROUP123456', user: 'zhangsan', text: '请 @Kiro 看一下' }])

  // Recording the message answers the callback.
  await request({ op: 'received', id: 'wecom-m3' })
  await vi.waitFor(() => expect(sent('aibot_respond_msg')).toHaveLength(2))
  const ack = sent('aibot_respond_msg')[1]!
  expect(ack.headers.req_id).toBe('cb-3')
  expect(ack.body).toMatchObject({ msgtype: 'stream', stream: { finish: true } })

  // Room replies go out as markdown to the bound chat.
  await request({ op: 'post', roomId: 'room', text: '**Kiro CLI**\n看过了' })
  expect(sent('aibot_send_msg').at(-1)?.body).toEqual({
    chatid: 'wrGROUP123456', chat_type: 2, msgtype: 'markdown', markdown: { content: '**Kiro CLI**\n看过了' }
  })
  await request({ op: 'post', roomId: 'room', text: 'x'.repeat(45_000) })
  expect(sent('aibot_send_msg')).toHaveLength(4)
  await request({ op: 'post', roomId: 'unbound-room', text: 'ignored' })
  expect(sent('aibot_send_msg')).toHaveLength(4)

  // The owner is picked from accounts that messaged the bot; their posts are flagged.
  expect((await request({ op: 'status' })).senders).toEqual(['zhangsan'])
  await expect(request({ op: 'owner', userid: 'stranger' })).rejects.toThrow('发一条消息')
  expect((await request({ op: 'owner', userid: 'zhangsan' })).ownerUserId).toBe('zhangsan')
  push('cb-4', groupText('m4', '@Link助手 我是本人'))
  push('cb-5', { ...groupText('m5', '@Link助手 我是同事'), from: { userid: 'lisi' } })
  await vi.waitFor(() => expect(inbound()).toHaveLength(3))
  expect(inbound().slice(1).map((msg) => [msg.user, msg.owner])).toEqual([['zhangsan', true], ['lisi', undefined]])
  expect((await request({ op: 'status' })).senders).toEqual(['lisi', 'zhangsan'])
  expect((await request({ op: 'owner', userid: null })).ownerUserId).toBeUndefined()

  reject.set('aibot_send_msg', { errcode: 45009, errmsg: 'api freq out of limit' })
  await expect(request({ op: 'post', roomId: 'room', text: 'too fast' })).rejects.toThrow('45009')
  reject.delete('aibot_send_msg')
}, 20_000)

it('reconnects and subscribes again after the connection drops', async () => {
  const before = sent('aibot_subscribe').length
  peer!.terminate()
  await vi.waitFor(() => expect(sent('aibot_subscribe')).toHaveLength(before + 1), { timeout: 5_000 })
  await vi.waitFor(async () => expect((await request({ op: 'status' })).connected).toBe(true))
  await request({ op: 'post', roomId: 'room', text: 'after reconnect' })
  expect(sent('aibot_send_msg').at(-1)?.body).toMatchObject({ markdown: { content: 'after reconnect' } })
}, 10_000)

it('stops instead of reconnecting when another client takes over the bot', async () => {
  peer!.send(JSON.stringify({ cmd: 'aibot_event_callback', headers: { req_id: 'ev' }, body: { event: { eventtype: 'disconnected_event' } } }))
  await vi.waitFor(async () => expect((await request({ op: 'status' })).active).toBe(false))
  const state = await request({ op: 'status' })
  expect(state.error).toContain('别处')
  expect(state.bindings).toHaveLength(1)
  await expect(request({ op: 'post', roomId: 'room', text: 'offline' })).rejects.toThrow('已断开')

  // Saved credentials reconnect without being typed again.
  expect((await request({ op: 'connect' })).connected).toBe(true)
  expect(sent('aibot_subscribe').at(-1)?.body).toEqual({ bot_id: 'bot-1', secret: 'fixture-secret' })
})

it('reports a rejected subscription and keeps old bindings safe from a different bot', async () => {
  await expect(request({ op: 'connect', botId: 'bot-2', secret: 'other' })).rejects.toThrow('解除旧机器人')
  await request({ op: 'disconnect' })
  expect((await request({ op: 'status' })).autoConnect).toBe(false)

  await request({ op: 'unbind', roomId: 'room' })
  reject.set('aibot_subscribe', { errcode: 40001, errmsg: 'invalid secret' })
  await expect(request({ op: 'connect', botId: 'bot-2', secret: 'wrong' })).rejects.toThrow('认证失败')
  reject.delete('aibot_subscribe')
  const state = await request({ op: 'status' })
  expect(state).toMatchObject({ connected: false, active: false })
  // A failed attempt never replaces the stored credentials.
  expect(JSON.parse(mock.vault.get('internal.wecom.credentials')!)).toMatchObject({ botId: 'bot-1' })

  const forgotten = await request({ op: 'forget' })
  expect(forgotten).toMatchObject({ saved: false, bindings: [], recent: [] })
  expect(mock.vault.has('internal.wecom.credentials')).toBe(false)
})
