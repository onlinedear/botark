import { desktopCopy } from '@/lib/desktopCopy'
import { SchedulesPanel, type ScheduleActions } from '@/rooms/RoomSchedules'
import {
  addChatSchedule,
  cancelChatSchedule,
  clearFinishedChatSchedules,
  pauseChatSchedule,
  resumeChatSchedule,
  useChatSchedules
} from '@/store/chatSchedules'
import type { Bot } from '@/types'
import { Section } from './Section'

const EMPTY: never[] = []

/** 1-on-1 chat side panel: Link sends this bot "⏰ 定时任务：…" at the set times. */
export function ChatSchedulesSection({ bot }: { bot: Bot }) {
  const schedules = useChatSchedules((s) => s.byBot[bot.id] ?? EMPTY)
  const active = schedules.filter((s) => s.status === 'active').length
  const actions: ScheduleActions = {
    add: (input) => addChatSchedule(bot.id, input),
    pause: (id) => pauseChatSchedule(bot.id, id),
    resume: (id) => resumeChatSchedule(bot.id, id),
    cancel: (id) => cancelChatSchedule(bot.id, id),
    clearFinished: () => clearFinishedChatSchedules(bot.id)
  }
  const selfService = bot.platformId === 'kiro' || bot.platformId === 'claude-code'
  return (
    <Section title={desktopCopy('定时任务', 'Scheduled tasks')} count={active || undefined} flush>
      <SchedulesPanel
        schedules={schedules}
        members={[{ botId: bot.id, name: bot.name }]}
        actions={actions}
        emptyText={selfService
          ? desktopCopy('还没有定时任务。可以直接跟它说「每天 9 点帮我汇总」，它会自己登记；你也可以在这里加。',
            'No scheduled tasks yet. Tell it "summarize this every morning at 9" and it sets one up, or add one here.')
          : desktopCopy('还没有定时任务。到点 Link 会替你给它发一条消息。',
            'No scheduled tasks yet. At the set time Link sends it a message for you.')}
      />
    </Section>
  )
}
