/**
 * Keep the Mac awake (system idle sleep only; the display still turns off) while
 * Link has live work: a WeCom bridge listening for messages, or an agent turn
 * running. Idea from SuperHive's "keep online" setting (approach only; no code).
 */

export const KEEP_AWAKE_CHANNELS = {
  getState: 'link:keep-awake:get-state',
  setSettings: 'link:keep-awake:set-settings'
} as const

export interface KeepAwakeSettings {
  /** While the WeCom bridge is connected. */
  whenIm: boolean
  /** While a Kiro / Claude / Hermes turn is running. */
  whenAgents: boolean
  /** Only on AC power, so a laptop on battery still sleeps. */
  acOnly: boolean
}

export const DEFAULT_KEEP_AWAKE: KeepAwakeSettings = { whenIm: true, whenAgents: true, acOnly: true }

export type KeepAwakeReason = 'im' | 'agents'

export interface KeepAwakeState {
  settings: KeepAwakeSettings
  /** Whether Link is currently holding the system awake. */
  active: boolean
  /** Why it is (or would be, if on battery with acOnly) held awake. */
  reasons: KeepAwakeReason[]
  onBattery: boolean
  supported: boolean
}

export interface KeepAwakeBridge {
  getState(): Promise<KeepAwakeState>
  setSettings(patch: Partial<KeepAwakeSettings>): Promise<KeepAwakeState>
}

export function normalizeKeepAwakeSettings(raw: unknown): KeepAwakeSettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const pick = (key: keyof KeepAwakeSettings) => (typeof value[key] === 'boolean' ? (value[key] as boolean) : DEFAULT_KEEP_AWAKE[key])
  return { whenIm: pick('whenIm'), whenAgents: pick('whenAgents'), acOnly: pick('acOnly') }
}

/** Which enabled reasons currently apply, and whether to hold the system awake. */
export function decideKeepAwake(
  settings: KeepAwakeSettings,
  live: { imConnected: boolean; agentsBusy: boolean; onBattery: boolean }
): { reasons: KeepAwakeReason[]; active: boolean } {
  const reasons: KeepAwakeReason[] = []
  if (settings.whenIm && live.imConnected) reasons.push('im')
  if (settings.whenAgents && live.agentsBusy) reasons.push('agents')
  return { reasons, active: reasons.length > 0 && !(settings.acOnly && live.onBattery) }
}
