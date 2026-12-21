import type { WecomChatType } from '@shared/wecom'

/**
 * WeCom 智能机器人 long-connection callback bodies are parsed only here.
 * Reference: https://developer.work.weixin.qq.com/document/path/101463
 */

export interface ParsedWecomMessage {
  msgId: string
  /** Group chatid, or the sender's userid in a single chat (that is what aibot_send_msg expects). */
  chatId: string
  chatType: WecomChatType
  userid: string
  text: string
}

/** aibot_send_msg / stream content limit is 20480 bytes; keep a margin for the author line. */
export const WECOM_MAX_TEXT_BYTES = 20_000

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** Visible words of a message or quote; media become placeholders. */
function messageText(value: unknown): string | undefined {
  const node = record(value)
  switch (node?.msgtype) {
    case 'text':
      return str(record(node.text)?.content)
    case 'markdown':
      return str(record(node.markdown)?.content)
    case 'voice':
      // Voice arrives already transcribed.
      return str(record(node.voice)?.content)
    case 'mixed': {
      const items = record(node.mixed)?.msg_item
      if (!Array.isArray(items)) return undefined
      return items
        .map((item) => {
          const entry = record(item)
          return entry?.msgtype === 'text' ? str(record(entry.text)?.content) ?? '' : '[图片]'
        })
        .join('\n')
    }
    case 'image':
      return '[图片]'
    case 'file':
      return '[文件]'
    case 'video':
      return '[视频]'
    default:
      return typeof node?.msgtype === 'string' && node.msgtype ? `[${node.msgtype}]` : undefined
  }
}

export function parseWecomMessage(value: unknown): ParsedWecomMessage | undefined {
  const body = record(value)
  const userid = str(record(body?.from)?.userid)?.trim()
  if (!body || !userid) return undefined
  const chatType: WecomChatType = body.chattype === 'group' ? 'group' : 'single'
  const chatId = (chatType === 'group' ? str(body.chatid) : userid)?.trim()
  if (!chatId) return undefined
  let text = messageText(body)
  if (text === undefined) return undefined
  // A group message starts with the @mention of the bot.
  if (chatType === 'group') text = text.replace(/^@\S+[ \t]*/, '')
  const quote = body.quote ? messageText(body.quote)?.trim() : undefined
  if (quote) text = `> ${quote.replace(/\n/g, '\n> ')}\n\n${text}`
  text = text.trim()
  if (!text) return undefined
  const msgId = body.msgid === undefined || body.msgid === null ? '' : String(body.msgid)
  return { msgId, chatId, chatType, userid, text }
}

/** Event type of an aibot_event_callback body, e.g. "enter_chat" or "disconnected_event". */
export function wecomEventType(value: unknown): string | undefined {
  const event = record(record(value)?.event)
  return str(event?.eventtype) ?? str(event?.event_type)
}

export function wecomChatLabel(chatType: WecomChatType, chatId: string): string {
  return chatType === 'group' ? `群聊 …${chatId.slice(-6)}` : `单聊 ${chatId}`
}

/** Split on line boundaries where possible, never inside a UTF-8 character. */
export function splitWecomText(text: string, maxBytes = WECOM_MAX_TEXT_BYTES): string[] {
  const parts: string[] = []
  let rest = text
  while (Buffer.byteLength(rest, 'utf8') > maxBytes) {
    let end = 0
    let bytes = 0
    for (const char of rest) {
      const size = Buffer.byteLength(char, 'utf8')
      if (bytes + size > maxBytes) break
      bytes += size
      end += char.length
    }
    const newline = rest.lastIndexOf('\n', end)
    const cut = newline > end / 2 ? newline + 1 : end
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) parts.push(rest)
  return parts
}
