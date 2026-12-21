import { afterEach, expect, it, vi } from 'vitest'
import type { WecomBridge, WecomInbound, WecomState } from '@shared/wecom'
import { applyWecomConnection, receiveWecomMessage, wecomPostsFor } from './wecomRooms'
import { stopRoom, useRooms } from './roomStore'
import { isHumanRoomMessage, turnPrompt, type CollabRoom, type RoomMessage } from './model'

const room: CollabRoom = { id: 'room', title: 'Review', members: [], limit: 8, mode: 'manual', brief: '', messages: [] }
const event: WecomInbound = { id: 'wecom-m1', roomId: 'room', chatId: 'wrGROUP123456', user: 'zhangsan', text: '帮我看下' }
const state = (active: boolean): WecomState => ({
  connected: active, active, saved: true, autoConnect: active, bindings: active
    ? [{ roomId: 'room', chatId: 'wrGROUP123456', chatType: 'group', label: '群聊 …123456' }]
    : [],
  senders: [],
  recent: []
})

const request = vi.fn<WecomBridge['request']>().mockResolvedValue(state(true))
let deliver: ((event: WecomInbound) => void) | undefined
const bridge: WecomBridge = {
  request,
  onMessage: (callback) => { deliver = callback; return () => { deliver = undefined } },
  onState: () => () => {}
}

const message = (fields: Partial<RoomMessage> & { id: string }): RoomMessage => ({
  author: 'Kiro CLI', authorBotId: 'kiro', text: 'ok', createdAt: 1, ...fields
})

afterEach(() => {
  for (const r of useRooms.getState().rooms) stopRoom(r.id)
  applyWecomConnection(bridge, state(false))
  request.mockClear()
})

it('records a WeCom message once as a human post from that sender', async () => {
  useRooms.setState({ rooms: [room] })
  const recorded = vi.fn()
  expect(receiveWecomMessage(event, recorded)).toBe(true)
  expect(receiveWecomMessage(event, recorded)).toBe(true)
  await vi.waitFor(() => expect(recorded).toHaveBeenCalled())
  const messages = useRooms.getState().rooms[0]!.messages
  expect(messages.map((m) => [m.id, m.author, m.text])).toEqual([['wecom-m1', '企业微信 zhangsan', '帮我看下']])
  expect(isHumanRoomMessage(messages[0]!)).toBe(true)
  expect(receiveWecomMessage({ ...event, roomId: 'missing' })).toBe(false)
})

it('posts the owner’s own WeCom messages as User and tells agents who the other senders are', async () => {
  useRooms.setState({ rooms: [room] })
  const recorded = vi.fn()
  receiveWecomMessage({ ...event, id: 'wecom-own', user: 'steven', owner: true, text: '我自己发的' }, recorded)
  await vi.waitFor(() => expect(recorded).toHaveBeenCalled())
  receiveWecomMessage({ ...event, id: 'wecom-other', user: 'lisi', text: '同事发的' }, recorded)
  await vi.waitFor(() => expect(recorded).toHaveBeenCalledTimes(2))
  const messages = useRooms.getState().rooms[0]!.messages
  expect(messages.map((m) => m.author)).toEqual(['User', '企业微信 lisi'])

  const member = { name: 'Kiro CLI', botId: 'kiro', platform: 'kiro', accountId: 'a', cursor: 0 } as CollabRoom['members'][number]
  const prompt = turnPrompt({ ...room, members: [member], messages }, member)
  expect(prompt).toContain('[User] 我自己发的')
  expect(prompt).toContain('[企业微信 lisi] 同事发的')
  expect(prompt).toContain('not from User')
  expect(turnPrompt({ ...room, members: [member], messages: messages.slice(0, 1) }, member)).not.toContain('linked WeCom chat')
})

it('forwards only new local posts, never echoing WeCom posts or hidden tool traffic', () => {
  const posted = wecomPostsFor({
    ...room,
    messages: [
      message({ id: 'old', text: 'before' }),
      message({ id: 'wecom-m1', author: '企业微信 zhangsan', authorBotId: undefined, text: '原话' }),
      message({ id: 'reply', text: '看过了' }),
      message({ id: 'tool', text: 'hidden', localOnly: true }),
      message({ id: 'local', author: 'User', authorBotId: undefined, text: '我补充一句' }),
      message({ id: 'blank', text: '   ' }),
      message({ id: 'handoff', author: 'US VPS', text: '[HANDOFF] ["openclaw"]\n@OpenClaw 请确认一下' }),
      message({ id: 'final', author: 'OpenClaw', text: '[FINAL]\n我在。需要我做什么？', final: true }),
      message({ id: 'marker-only', text: '[FINAL]' })
    ]
  }, 1)
  expect(posted).toEqual([
    '**Kiro CLI**\n看过了',
    '**User**\n我补充一句',
    '**US VPS**\n@OpenClaw 请确认一下',
    '**OpenClaw · 定稿**\n我在。需要我做什么？'
  ])
})

it('subscribes while active: labels bound rooms, relays inbound messages and posts new replies', async () => {
  useRooms.setState({ rooms: [room] })
  applyWecomConnection(bridge, state(true))
  expect(useRooms.getState().wecomAudiences).toEqual({ room: '企业微信 群聊 …123456' })

  deliver!(event)
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith({ op: 'received', id: 'wecom-m1' }))
  // The inbound post itself is not sent back.
  expect(request.mock.calls.filter(([req]) => req.op === 'post')).toEqual([])

  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => r.id === 'room' ? { ...r, messages: [...r.messages, message({ id: 'reply', text: '看过了' })] } : r)
  }))
  expect(request).toHaveBeenCalledWith({ op: 'post', roomId: 'room', text: '**Kiro CLI**\n看过了' })

  applyWecomConnection(bridge, state(false))
  expect(useRooms.getState().wecomAudiences).toEqual({})
  expect(deliver).toBeUndefined()
})
