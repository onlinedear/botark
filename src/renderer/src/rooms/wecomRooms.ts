import { WECOM_AUTHOR_PREFIX, type WecomBridge, type WecomInbound, type WecomState } from '@shared/wecom'
import { roomRunFinished, submitBrief, useRooms } from './roomStore'
import { isHumanRoomMessage, stripFinalPrefix, type CollabRoom } from './model'
import { isToolRequest } from './toolRequests'

interface QueuedWecomMessage {
  event: WecomInbound
  onRecorded?: () => void
}

const inboxes = new Map<string, QueuedWecomMessage[]>()
const audienceOf = (label: string) => WECOM_AUTHOR_PREFIX + label

async function drainInbox(roomId: string, inbox: QueuedWecomMessage[]) {
  try {
    while (inbox.length > 0) {
      const finished = roomRunFinished(roomId)
      if (finished) {
        await finished
        continue
      }
      const room = useRooms.getState().rooms.find((r) => r.id === roomId)
      if (!room || room.coordinatorId) break
      const { event, onRecorded } = inbox.shift()!
      const run = submitBrief(roomId, event.text, {
        // The owner's own WeCom account is the same person who types in Link.
        author: event.owner ? 'User' : WECOM_AUTHOR_PREFIX + event.user,
        messageId: event.id,
        externalAudience: useRooms.getState().wecomAudiences[roomId] ?? WECOM_AUTHOR_PREFIX + event.chatId
      })
      if (useRooms.getState().rooms.find((r) => r.id === roomId)?.messages.some((m) => m.id === event.id)) {
        onRecorded?.()
      }
      await run
    }
  } finally {
    inboxes.delete(roomId)
  }
}

/** Queue a WeCom message behind the room's current run. False when the room cannot take it. */
export function receiveWecomMessage(event: WecomInbound, onRecorded?: () => void): boolean {
  const room = useRooms.getState().rooms.find((r) => r.id === event.roomId)
  if (!room || room.coordinatorId) return false
  if (room.messages.some((m) => m.id === event.id)) {
    onRecorded?.()
    return true
  }
  const inbox = inboxes.get(room.id)
  if (inbox) {
    const queued = inbox.find((message) => message.event.id === event.id)
    if (queued) queued.onRecorded ??= onRecorded
    else inbox.push({ event, onRecorded })
  } else {
    const fresh = [{ event, onRecorded }]
    inboxes.set(room.id, fresh)
    void drainInbox(room.id, fresh)
  }
  return true
}

/** The room messages that should appear in WeCom, formatted as markdown. */
export function wecomPostsFor(room: CollabRoom, previousLength: number): string[] {
  return room.messages.slice(previousLength).flatMap((message) => {
    if (message.id.startsWith('wecom-') || (!message.authorBotId && message.author.startsWith(WECOM_AUTHOR_PREFIX))) return []
    if (message.localOnly || (!isHumanRoomMessage(message) && isToolRequest(message.text))) return []
    // The text protocol's markers are for routing, not for people reading WeCom.
    const text = stripFinalPrefix(message.text).replace(/^\s*\[HANDOFF\][^\n]*(?:\n|$)/i, '').trim()
    const author = message.final ? `${message.author} · 定稿` : message.author
    return text ? [`**${author}**\n${text}`] : []
  })
}

let unsubscribe: (() => void) | undefined

export function applyWecomConnection(bridge: WecomBridge, state: WecomState): void {
  unsubscribe?.()
  unsubscribe = undefined
  const audiences = state.active
    ? Object.fromEntries(state.bindings.map((b) => [b.roomId, audienceOf(b.label)]))
    : {}
  useRooms.setState({ wecomAudiences: audiences })
  if (!state.active) return
  const off = bridge.onMessage((msg) => {
    receiveWecomMessage(msg, () => { void bridge.request({ op: 'received', id: msg.id }).catch(() => {}) })
  })
  const stop = useRooms.subscribe((next, before) => {
    if (next.rooms === before.rooms) return
    for (const [index, room] of next.rooms.entries()) {
      if (room === before.rooms[index] || room.coordinatorId || !audiences[room.id]) continue
      const previous = before.rooms[index]
      const old = previous?.id === room.id ? previous : before.rooms.find((r) => r.id === room.id)
      if (!old || room.messages.length <= old.messages.length) continue
      for (const text of wecomPostsFor(room, old.messages.length)) {
        void bridge.request({ op: 'post', roomId: room.id, text }).catch((e) => useRooms.setState((s) => ({
          errors: { ...s.errors, [room.id]: `企业微信同步失败：${e instanceof Error ? e.message : String(e)}` }
        })))
      }
    }
  })
  unsubscribe = () => { off(); stop() }
}
