import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useState } from 'react'
import { Link2, Loader2, MessagesSquare, Trash2, Unlink } from 'lucide-react'
import type { WecomRequest, WecomState } from '@shared/wecom'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { applyWecomConnection } from './wecomRooms'

function timeAgo(at: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000))
  return minutes < 1 ? desktopCopy('刚刚', 'just now') : desktopCopy('{0} 分钟前', '{0} min ago', [minutes])
}

export function WecomPanel({ id }: { id: string }) {
  useDesktopLocale()
  const bridge = getBridge()?.wecom
  const [state, setState] = useState<WecomState>()
  const [botId, setBotId] = useState('')
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(() => {
    if (!bridge) return
    void bridge.request({ op: 'status' }).then(setState).catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [bridge])

  useEffect(() => {
    refresh()
    return bridge?.onState(setState)
  }, [bridge, refresh])

  if (!bridge) return null

  const binding = state?.bindings.find((b) => b.roomId === id)

  async function run(req: WecomRequest) {
    setBusy(true)
    setError('')
    try {
      const next = await bridge!.request(req)
      applyWecomConnection(bridge!, next)
      setState(next)
      if (req.op === 'connect') {
        setBotId('')
        setSecret('')
      }
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e))
      refresh()
    } finally {
      setBusy(false)
    }
  }

  const status = state?.connected
    ? desktopCopy('长连接已连接', 'Long connection connected')
    : state?.active
      ? desktopCopy('正在重连…', 'Reconnecting…')
      : state?.saved
        ? desktopCopy('已保存凭据', 'Saved credentials')
        : desktopCopy('未连接企业微信', 'Not connected to WeCom')

  return (
    <div className="flex flex-col gap-2.5 px-4 py-3 text-[12px]">
      {/* Status */}
      <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-sunken/45 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              state?.connected ? 'bg-status-online' : state?.active || state?.saved ? 'bg-status-attention' : 'bg-ink-faint'
            )}
          />
          <span className="truncate text-[12.5px] font-medium text-ink">{status}</span>
        </div>
        {state?.active && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run({ op: 'disconnect' })}
            className="h-6 px-2 text-[11px]"
          >{desktopCopy('断开', 'Disconnect')}</Button>
        )}
      </div>
      {state?.botId && (
        <p className="truncate font-mono text-[11px] text-ink-muted">BotID {state.botId}</p>
      )}

      {/* Connect */}
      {!state?.active && (
        <div className="flex flex-col gap-2">
          {!state?.saved && (
            <>
              <p className="text-[11.5px] leading-[17px] text-ink-secondary">
                {desktopCopy(
                  '在企业微信管理后台「安全与管理 -> 管理工具 -> 智能机器人」创建机器人，选 API 模式和长连接，填入它的 BotID 和 Secret。',
                  'In the WeCom admin console, create a bot under Security & Management -> Management Tools -> Smart Bots, choose API mode with a long connection, then enter its BotID and Secret.'
                )}
              </p>
              <TextInput
                aria-label="BotID"
                autoComplete="off"
                placeholder="BotID"
                value={botId}
                onChange={(e) => setBotId(e.target.value)}
                className="h-8 font-mono text-[12px]"
              />
              <TextInput
                aria-label="Secret"
                type="password"
                autoComplete="off"
                placeholder="Secret"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                className="h-8 font-mono text-[12px]"
              />
            </>
          )}
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="primary"
              disabled={busy || (!state?.saved && (!botId.trim() || !secret.trim()))}
              onClick={() => void run(state?.saved && !botId.trim()
                ? { op: 'connect' }
                : { op: 'connect', botId: botId.trim(), secret: secret.trim() })}
              className="flex-1"
            >
              {busy ? <Loader2 className="animate-spin" /> : <MessagesSquare />}
              {state?.saved ? desktopCopy('重连企业微信', 'Reconnect WeCom') : desktopCopy('连接企业微信', 'Connect WeCom')}
            </Button>
            {state?.saved && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run({ op: 'forget' })}
                title={desktopCopy('清除保存的企业微信凭据和所有绑定', 'Clear saved WeCom credentials and all links')}
                className="press-icon grid size-7 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-status-error"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Binding */}
      {binding ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-accent-200/70 bg-accent-50/45 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <MessagesSquare className="size-3.5 shrink-0 text-accent-600" />
            <p className="truncate text-[12px] font-semibold text-ink">{binding.label}</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run({ op: 'unbind', roomId: id })}
            title={desktopCopy('解除企业微信绑定', 'Unlink WeCom chat')}
            className="press-icon grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-status-error"
          >
            <Unlink className="size-3.5" />
          </button>
        </div>
      ) : (
        state?.active && (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11.5px] leading-[17px] text-ink-secondary">
              {desktopCopy(
                '在企业微信群里 @机器人，或单聊给它发一句话，会话就会出现在下面。选中它，绑定到这个协作群。',
                'Mention the bot in a WeCom group, or message it directly, and the chat appears below. Pick it to link it to this room.'
              )}
            </p>
            {state.recent.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line px-3 py-2 text-[11.5px] text-ink-muted">
                {desktopCopy('还没有收到未绑定的会话', 'No unlinked chats yet')}
              </p>
            ) : (
              state.recent.map((chat) => (
                <button
                  key={chat.chatId}
                  type="button"
                  disabled={busy}
                  onClick={() => void run({ op: 'bind', roomId: id, chatId: chat.chatId })}
                  className="flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-left hover:bg-hover"
                >
                  <Link2 className="size-3.5 shrink-0 text-ink-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-medium text-ink">
                      {chat.chatType === 'group' ? desktopCopy('群聊', 'Group') : desktopCopy('单聊', 'Direct')} · {chat.userid}
                    </span>
                    <span className="block truncate text-[11px] text-ink-muted">{chat.preview}</span>
                  </span>
                  <span className="shrink-0 text-[10.5px] text-ink-faint">{timeAgo(chat.at)}</span>
                </button>
              ))
            )}
          </div>
        )
      )}

      {/* Owner */}
      {(state?.active || state?.ownerUserId) && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
          <p className="text-[12px] font-medium text-ink">{desktopCopy('我的企业微信账号', 'My WeCom account')}</p>
          {state.ownerUserId ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-line px-3 py-2">
              <span className="min-w-0 truncate text-[12px] text-ink">
                <span className="font-mono">{state.ownerUserId}</span>
                <span className="text-ink-muted">{desktopCopy(' · 消息算作我本人', ' · counts as me')}</span>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run({ op: 'owner', userid: null })}
                title={desktopCopy('不再把这个账号当作我', 'Stop treating this account as me')}
                className="press-icon grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-status-error"
              >
                <Unlink className="size-3.5" />
              </button>
            </div>
          ) : (
            <>
              <p className="text-[11.5px] leading-[17px] text-ink-secondary">
                {desktopCopy(
                  '用你自己的企业微信给机器人发一句话，再在下面选你的账号。选好后，你从企业微信发的消息在群里就算你本人，Agent 会和在 Link 里打字时一样对待；其他人发的仍显示为「企业微信 账号」。',
                  'Message the bot from your own WeCom account, then pick it below. Your WeCom messages then count as you, the same as typing in Link; messages from other people still show as their WeCom account.'
                )}
              </p>
              {state.senders.length === 0 ? (
                <p className="rounded-xl border border-dashed border-line px-3 py-2 text-[11.5px] text-ink-muted">
                  {desktopCopy('还没有收到消息', 'No messages yet')}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {state.senders.map((userid) => (
                    <Button
                      key={userid}
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void run({ op: 'owner', userid })}
                      className="h-7 px-2.5 font-mono text-[11.5px]"
                    >{desktopCopy('{0} 是我', '{0} is me', [userid])}</Button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {(error || state?.error) && (
        <p role="alert" className="text-[11px] text-status-error">
          {desktopNotice(error || state?.error)}
        </p>
      )}
    </div>
  )
}
