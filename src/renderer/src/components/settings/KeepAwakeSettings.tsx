import { useEffect, useState } from 'react'
import { Moon } from 'lucide-react'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import type { KeepAwakeSettings, KeepAwakeState } from '@shared/keepAwake'

/** Settings → General: keep the computer from idle-sleeping while Link has live work. */
export function KeepAwakeSettingsCard() {
  const t = useT()
  const bridge = getBridge()?.keepAwake
  const [state, setState] = useState<KeepAwakeState>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!bridge) return
    let live = true
    const pull = () => void bridge.getState().then((next) => { if (live) setState(next) }).catch(() => undefined)
    pull()
    // Reasons change as agents start and finish; refresh while the page is open.
    const timer = setInterval(pull, 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [bridge])

  if (!bridge || !state?.supported) return null
  const update = (patch: Partial<KeepAwakeSettings>) => {
    setError(undefined)
    void bridge.setSettings(patch).then(setState).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }
  const reasonText = state.reasons
    .map((reason) => (reason === 'im' ? t('WeCom is connected') : t('An agent is working')))
    .join(' · ')
  const status = state.active
    ? t('Keeping this computer awake: {reasons}', { reasons: reasonText })
    : state.reasons.length && state.onBattery && state.settings.acOnly
      ? t('On battery, so the computer may sleep as usual')
      : t('Not needed right now')

  const row = (label: string, hint: string, key: keyof KeepAwakeSettings) => (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="text-[13.5px] font-medium text-ink">{label}</p>
        <p className="text-[12px] text-ink-muted">{hint}</p>
      </div>
      <SwitchPill checked={state.settings[key]} onCheckedChange={(checked) => update({ [key]: checked })} aria-label={label} />
    </div>
  )

  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
      <div className="border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <Moon className="size-4 text-ink-muted" aria-hidden />
          <h3 className="text-[14px] font-semibold text-ink">{t('Stay awake for live work')}</h3>
        </div>
        <p className="mt-1 text-[12px] text-ink-secondary">
          {t('The screen still turns off. Closing the lid still puts the computer to sleep.')}
        </p>
        <p className="mt-1 text-[12px] text-ink-muted" aria-live="polite">{status}</p>
      </div>
      <div className="divide-y divide-line">
        {row(t('While WeCom is connected'), t('Messages from WeCom keep reaching your agents.'), 'whenIm')}
        {row(t('While an agent is working'), t('Kiro CLI, Claude Code, OpenClaw and Hermes replies are not cut off.'), 'whenAgents')}
        {row(t('Only when plugged in'), t('On battery the computer sleeps as usual.'), 'acOnly')}
      </div>
      {error && <p className="px-4 pb-3 text-[12px] text-status-error-ink">{error}</p>}
    </div>
  )
}
