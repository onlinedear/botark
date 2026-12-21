import { describe, expect, it } from 'vitest'
import { parseWecomMessage, splitWecomText, wecomChatLabel, wecomEventType } from './protocol'

describe('parseWecomMessage', () => {
  it('reads a group mention, strips the bot mention and keys the chat by chatid', () => {
    expect(parseWecomMessage({
      msgid: 'm1', chattype: 'group', chatid: 'wrGROUP123456', from: { userid: 'zhangsan' },
      msgtype: 'text', text: { content: '@Link助手 帮我看下这个方案' }
    })).toEqual({ msgId: 'm1', chatId: 'wrGROUP123456', chatType: 'group', userid: 'zhangsan', text: '帮我看下这个方案' })
  })

  it('keys a single chat by the sender, which is what aibot_send_msg expects', () => {
    expect(parseWecomMessage({
      msgid: 'm2', chattype: 'single', from: { userid: 'lisi' }, msgtype: 'text', text: { content: '@不是机器人 原样保留' }
    })).toMatchObject({ chatId: 'lisi', chatType: 'single', text: '@不是机器人 原样保留' })
  })

  it('turns voice, mixed and quoted messages into text and media into placeholders', () => {
    expect(parseWecomMessage({ msgid: 'v', from: { userid: 'u' }, msgtype: 'voice', voice: { content: '语音转写' } })?.text)
      .toBe('语音转写')
    expect(parseWecomMessage({
      msgid: 'x', from: { userid: 'u' }, msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '看图' } }, { msgtype: 'image', image: { url: 'https://x' } }] }
    })?.text).toBe('看图\n[图片]')
    expect(parseWecomMessage({
      msgid: 'q', from: { userid: 'u' }, msgtype: 'text', text: { content: '这条对吗' },
      quote: { msgtype: 'text', text: { content: '第一行\n第二行' } }
    })?.text).toBe('> 第一行\n> 第二行\n\n这条对吗')
    expect(parseWecomMessage({ msgid: 'f', from: { userid: 'u' }, msgtype: 'file', file: { url: 'https://x' } })?.text).toBe('[文件]')
  })

  it('rejects malformed bodies and messages that are only a mention', () => {
    expect(parseWecomMessage(undefined)).toBeUndefined()
    expect(parseWecomMessage({ msgtype: 'text', text: { content: 'hi' } })).toBeUndefined()
    expect(parseWecomMessage({ chattype: 'group', from: { userid: 'u' }, msgtype: 'text', text: { content: 'hi' } })).toBeUndefined()
    expect(parseWecomMessage({
      chattype: 'group', chatid: 'g', from: { userid: 'u' }, msgtype: 'text', text: { content: '@Link助手 ' }
    })).toBeUndefined()
  })
})

describe('helpers', () => {
  it('labels chats without exposing the whole group id', () => {
    expect(wecomChatLabel('group', 'wrGROUP123456')).toBe('群聊 …123456')
    expect(wecomChatLabel('single', 'lisi')).toBe('单聊 lisi')
  })

  it('reads the event type', () => {
    expect(wecomEventType({ event: { eventtype: 'disconnected_event' } })).toBe('disconnected_event')
    expect(wecomEventType({})).toBeUndefined()
  })

  it('splits long text by UTF-8 bytes, preferring line breaks and never cutting a character', () => {
    const line = '中'.repeat(10) + '\n'
    const parts = splitWecomText(line.repeat(10), 100)
    expect(parts.join('')).toBe(line.repeat(10))
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(100)
    expect(parts[0]!.endsWith('\n')).toBe(true)
    const unbroken = splitWecomText('好'.repeat(50), 10)
    expect(unbroken.join('')).toBe('好'.repeat(50))
    expect(unbroken.every((part) => Buffer.byteLength(part) <= 10)).toBe(true)
    expect(splitWecomText('short')).toEqual(['short'])
  })
})
