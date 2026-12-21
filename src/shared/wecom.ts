/** WeCom (企业微信) 智能机器人 bridge: one bound chat per collaboration room. */
export const WECOM_CHANNEL = 'botark:wecom'
export const WECOM_INBOUND = 'botark:wecom:message'
export const WECOM_STATE = 'botark:wecom:state'

/** Author prefix of room messages that came from WeCom, e.g. "企业微信 zhangsan". */
export const WECOM_AUTHOR_PREFIX = '企业微信 '

export type WecomChatType = 'single' | 'group'

export interface WecomBinding {
  roomId: string
  chatId: string
  chatType: WecomChatType
  /** Shown in the room header, e.g. "群聊 …3f9a" or "单聊 zhangsan". */
  label: string
}

/** A chat that messaged the bot but is not bound to a room yet. Kept in memory only. */
export interface WecomRecentChat {
  chatId: string
  chatType: WecomChatType
  userid: string
  preview: string
  at: number
}

export interface WecomInbound {
  id: string
  roomId: string
  chatId: string
  user: string
  /** Sent from the owner's own WeCom account: posted as "User", like a message typed in Link. */
  owner?: boolean
  text: string
}

export interface WecomState {
  /** Subscribed on the long connection right now. */
  connected: boolean
  /** The bridge is running (connected, or reconnecting on its own). */
  active: boolean
  saved: boolean
  /** Connect again on the next app start. */
  autoConnect: boolean
  botId?: string
  error?: string
  /** The owner's WeCom userid: their messages count as the room's User. */
  ownerUserId?: string
  /** Userids that messaged the bot recently, for picking the owner. Memory only. */
  senders: string[]
  bindings: WecomBinding[]
  recent: WecomRecentChat[]
}

export type WecomRequest =
  | { op: 'status' | 'disconnect' | 'forget' }
  | { op: 'connect'; botId?: string; secret?: string }
  | { op: 'bind'; roomId: string; chatId: string }
  | { op: 'unbind'; roomId: string }
  | { op: 'owner'; userid: string | null }
  | { op: 'post'; roomId: string; text: string }
  | { op: 'received'; id: string }

export interface WecomBridge {
  request(req: WecomRequest): Promise<WecomState>
  onMessage(callback: (event: WecomInbound) => void): () => void
  onState(callback: (state: WecomState) => void): () => void
}
