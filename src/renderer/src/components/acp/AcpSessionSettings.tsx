import type { AcpAccessMode, AcpConfigChoice } from '@shared/ipc'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'

/** Radix Select rejects an empty value; this stands for "the agent's default". */
const DEFAULT = '__default__'

export interface AcpSessionSettingsValue {
  access: AcpAccessMode
  model: string
  mode: string
}

interface Props {
  value: AcpSessionSettingsValue
  onChange: (next: AcpSessionSettingsValue) => void
  supportsAsk: boolean
  models?: AcpConfigChoice[]
  defaultModel?: string
  modes?: AcpConfigChoice[]
  defaultMode?: string
  disabled?: boolean
}

function choiceOptions(choices: AcpConfigChoice[], fallbackName: string | undefined) {
  return [
    {
      value: DEFAULT,
      label: fallbackName
        ? desktopCopy('默认（{0}）', 'Default ({0})', [fallbackName])
        : desktopCopy('默认', 'Default')
    },
    ...choices.map((c) => ({ value: c.value, label: c.name || c.value }))
  ]
}

/**
 * Permission mode, model and agent mode for a local ACP agent. Applied to
 * new sessions; the main process also switches resumed sessions to match.
 */
export function AcpSessionSettings({
  value,
  onChange,
  supportsAsk,
  models = [],
  defaultModel,
  modes = [],
  defaultMode,
  disabled
}: Props) {
  useDesktopLocale()
  const access = supportsAsk ? value.access : 'agent-rules'
  const nameOf = (choices: AcpConfigChoice[], id?: string) => choices.find((c) => c.value === id)?.name ?? id
  const accessOptions: Array<{ id: AcpAccessMode; title: string; detail: string }> = [
    {
      id: 'ask',
      title: desktopCopy('每个操作都先问我', 'Ask before every action'),
      detail: desktopCopy(
        '读写文件、运行命令等每个工具调用都在对话里弹卡片确认。你在 CLI 里设的「禁止」规则仍然生效。',
        'Every tool call (file edits, commands, …) shows a card in the chat first. Deny rules you set in the CLI still apply.'
      )
    },
    {
      id: 'agent-rules',
      title: desktopCopy('按 CLI 自己的权限规则', 'Use the CLI’s own rules'),
      detail: desktopCopy(
        'CLI 设置里已放行的工具直接执行，只有它仍要求确认的才弹卡片。',
        'Tools already allowed in the CLI settings run directly; only what it still asks about shows a card.'
      )
    }
  ]

  return (
    <div className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
        <legend className="mb-1 text-[12px] font-medium text-ink-muted">{desktopCopy('权限', 'Permissions')}</legend>
        {accessOptions.map((opt) => {
          const unavailable = opt.id === 'ask' && !supportsAsk
          const checked = access === opt.id
          return (
            <label
              key={opt.id}
              className={cn(
                'flex cursor-pointer gap-2.5 rounded-xl border px-3 py-2 transition-colors',
                checked ? 'border-accent-600 bg-accent-50/60' : 'border-line bg-surface hover:border-line-strong',
                unavailable && 'cursor-not-allowed opacity-50'
              )}
            >
              <input
                type="radio"
                name="acp-access"
                className="mt-0.5 accent-[var(--color-accent-600,#2563eb)]"
                checked={checked}
                disabled={unavailable || disabled}
                onChange={() => onChange({ ...value, access: opt.id })}
              />
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-ink">{opt.title}</span>
                <span className="block text-[11.5px] leading-[17px] text-ink-secondary">
                  {unavailable ? desktopCopy('这个 CLI 不支持', 'Not supported by this CLI') : opt.detail}
                </span>
              </span>
            </label>
          )
        })}
      </fieldset>

      {models.length > 0 && (
        <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
          {desktopCopy('模型', 'Model')}
          <Select
            variant="field"
            size="sm"
            disabled={disabled}
            value={value.model || DEFAULT}
            onValueChange={(next) => onChange({ ...value, model: next === DEFAULT ? '' : next })}
            options={choiceOptions(models, nameOf(models, defaultModel))}
          />
        </label>
      )}

      {modes.length > 0 && access === 'agent-rules' && (
        <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
          {desktopCopy('模式', 'Mode')}
          <Select
            variant="field"
            size="sm"
            disabled={disabled}
            value={value.mode || DEFAULT}
            onValueChange={(next) => onChange({ ...value, mode: next === DEFAULT ? '' : next })}
            options={choiceOptions(modes, nameOf(modes, defaultMode))}
          />
        </label>
      )}
    </div>
  )
}
