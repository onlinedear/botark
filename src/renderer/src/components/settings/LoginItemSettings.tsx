import { useEffect, useState } from 'react'
import { Power } from 'lucide-react'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import type { LoginItemSettings, LoginItemState } from '@shared/loginItem'

/** Settings → General: open Link at login, optionally without its window. */
export function LoginItemSettingsCard() {
  const t = useT()
  const bridge = getBridge()?.loginItem
  const [state, setState] = useState<LoginItemState>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!bridge) return
    let live = true
    const pull = () => void bridge.getState().then((next) => { if (live) setState(next) }).catch(() => undefined)
    pull()
    // The user may approve or remove Link in System Settings while this page is open.
    window.addEventListener('focus', pull)
    return () => {
      live = false
      window.removeEventListener('focus', pull)
    }
  }, [bridge])

  if (!bridge || !state?.supported) return null
  const update = (patch: Partial<LoginItemSettings>) => {
    setError(undefined)
    void bridge.setSettings(patch).then(setState).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }
  const needsApproval = state.status === 'requires-approval'

  const row = (label: string, hint: string, key: keyof LoginItemSettings, disabled = false) => (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="text-[13.5px] font-medium text-ink">{label}</p>
        <p className="text-[12px] text-ink-muted">{hint}</p>
      </div>
      <SwitchPill
        checked={state[key]}
        disabled={disabled}
        onCheckedChange={(checked) => update({ [key]: checked })}
        aria-label={label}
      />
    </div>
  )

  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
      <div className="border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <Power className="size-4 text-ink-muted" aria-hidden />
          <h3 className="text-[14px] font-semibold text-ink">{t('Open at login')}</h3>
        </div>
        <p className="mt-1 text-[12px] text-ink-secondary">
          {t('Scheduled tasks, WeCom and phone sync keep working after a restart.')}
        </p>
        {needsApproval && (
          <p className="mt-1 text-[12px] text-status-attention-ink" aria-live="polite">
            {t('Allow Link in System Settings > General > Login Items to finish turning this on.')}
          </p>
        )}
      </div>
      <div className="divide-y divide-line">
        {row(t('Open Link when you log in'), t('Starts with your computer.'), 'openAtLogin')}
        {row(
          t('Start in the background'),
          t('No window at login; click the Dock icon to open it.'),
          'startHidden',
          !state.openAtLogin
        )}
      </div>
      {error && <p className="px-4 pb-3 text-[12px] text-status-error-ink">{error}</p>}
    </div>
  )
}
