import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import {
  addChatSchedule,
  cancelChatSchedule,
  chatSchedulesOf,
  runChatScheduleTool,
  runDueChatSchedules,
  useChatSchedules
} from './chatSchedules'

const MIN = 60_000
const bot = { id: 'bot_kiro', name: 'Kiro CLI', platformId: 'kiro', activeAccountId: 'acc_k', accountIds: ['acc_k'] } as unknown as Bot

function setup(status: BotAccount['status'] = 'online', typing = false) {
  const sendMessage = vi.fn(async () => undefined)
  useBotStore.setState({
    bots: [bot],
    accounts: { acc_k: { id: 'acc_k', status } as BotAccount },
    typing: typing ? { [bot.id]: true } : {},
    sendMessage
  })
  useChatSchedules.setState({ byBot: {} })
  return sendMessage
}

afterEach(() => vi.restoreAllMocks())

describe('1-on-1 chat schedules', () => {
  it('sends the bot a ⏰ message at the time and marks a one-off done', () => {
    const send = setup()
    const at = Date.now() + 5 * MIN
    expect(addChatSchedule(bot.id, { prompt: '检查 CI', at })).toEqual({ ok: true })
    runDueChatSchedules(at - MIN)
    expect(send).not.toHaveBeenCalled()
    runDueChatSchedules(at + MIN)
    expect(send).toHaveBeenCalledWith(bot.id, '⏰ 定时任务：检查 CI')
    expect(chatSchedulesOf(bot.id)[0]).toMatchObject({ status: 'done', runs: 1 })
    runDueChatSchedules(at + 2 * MIN)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('skips a periodic run while the bot is replying or offline, and waits with a one-off', () => {
    const send = setup('online', true)
    const t0 = Date.now()
    addChatSchedule(bot.id, { prompt: 'poll', everyMin: 10, at: t0 + MIN })
    addChatSchedule(bot.id, { prompt: 'once', at: t0 + MIN })
    runDueChatSchedules(t0 + 2 * MIN)
    expect(send).not.toHaveBeenCalled()
    const [periodic, once] = chatSchedulesOf(bot.id)
    expect(periodic).toMatchObject({ lastResult: 'skipped', runs: 0, at: t0 + 11 * MIN })
    expect(once).toMatchObject({ status: 'active' })
    // Offline counts as busy too.
    useBotStore.setState({ typing: {}, accounts: { acc_k: { id: 'acc_k', status: 'offline' } as BotAccount } })
    runDueChatSchedules(t0 + 3 * MIN)
    expect(send).not.toHaveBeenCalled()
    useBotStore.setState({ accounts: { acc_k: { id: 'acc_k', status: 'online' } as BotAccount } })
    runDueChatSchedules(t0 + 4 * MIN)
    expect(send).toHaveBeenCalledWith(bot.id, '⏰ 定时任务：once')
  })

  it('cancels a schedule whose bot was deleted instead of sending', () => {
    const send = setup()
    const at = Date.now() + MIN
    addChatSchedule(bot.id, { prompt: 'x', at })
    useBotStore.setState({ bots: [] })
    runDueChatSchedules(at + MIN)
    expect(send).not.toHaveBeenCalled()
    expect(chatSchedulesOf(bot.id)[0]?.status).toBe('cancelled')
  })

  it('lets the agent create, list and cancel its own schedules, but only for itself', () => {
    setup()
    const now = Date.now()
    const created = runChatScheduleTool(bot.id, 'room_schedule_create', { prompt: '汇总新闻', in_minutes: 60, every_minutes: 1440 }, now)
    expect(created).toMatchObject({ ok: true, result: { scheduled: { wakes: 'Kiro CLI', every_minutes: 1440 } } })
    expect(chatSchedulesOf(bot.id)[0]).toMatchObject({ by: 'Kiro CLI', memberBotId: bot.id, kind: 'every' })
    expect(runChatScheduleTool(bot.id, 'room_schedules', {}, now)).toMatchObject({ ok: true, result: { schedules: [{ prompt: '汇总新闻' }] } })
    expect(runChatScheduleTool(bot.id, 'room_schedule_create', { prompt: 'x', in_minutes: 5, member: 'Claude' }, now).ok).toBe(false)
    expect(runChatScheduleTool(bot.id, 'room_handoff', { to: ['x'], request: 'y' }, now).ok).toBe(false)
    expect(runChatScheduleTool('gone', 'room_schedules', {}, now).ok).toBe(false)
    const id = chatSchedulesOf(bot.id)[0]!.id
    expect(runChatScheduleTool(bot.id, 'room_schedule_cancel', { id }, now).ok).toBe(true)
    expect(chatSchedulesOf(bot.id)[0]?.status).toBe('cancelled')
    cancelChatSchedule(bot.id, id)
    expect(chatSchedulesOf(bot.id)[0]?.status).toBe('cancelled')
  })
})
