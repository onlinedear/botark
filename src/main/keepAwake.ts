import { app, ipcMain, powerMonitor, powerSaveBlocker, type BrowserWindow } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  decideKeepAwake,
  KEEP_AWAKE_CHANNELS,
  normalizeKeepAwakeSettings,
  type KeepAwakeSettings,
  type KeepAwakeState
} from '@shared/keepAwake'
import { writeJsonAtomic } from './jsonFile'

/** How often live work is re-checked; sleep needs minutes of idle, so this is plenty. */
const CHECK_MS = 15_000

let settings: KeepAwakeSettings | undefined
let blockerId: number | null = null
let timer: ReturnType<typeof setInterval> | undefined
let lastReasons: KeepAwakeState['reasons'] = []
let probes: { imConnected: () => boolean; agentsBusy: () => boolean } = {
  imConnected: () => false,
  agentsBusy: () => false
}

function file(): string {
  return join(app.getPath('userData'), 'keep-awake.json')
}

function loadSettings(): KeepAwakeSettings {
  if (settings) return settings
  try {
    settings = normalizeKeepAwakeSettings(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    settings = normalizeKeepAwakeSettings(undefined)
  }
  return settings
}

function onBattery(): boolean {
  try {
    return powerMonitor.isOnBatteryPower()
  } catch {
    return false
  }
}

function evaluate(): KeepAwakeState {
  const current = loadSettings()
  const battery = onBattery()
  let imConnected = false
  let agentsBusy = false
  try {
    imConnected = probes.imConnected()
    agentsBusy = probes.agentsBusy()
  } catch {
    /* a probe failing must never keep the Mac awake */
  }
  const { reasons, active } = decideKeepAwake(current, { imConnected, agentsBusy, onBattery: battery })
  lastReasons = reasons
  if (active && blockerId === null) {
    // "prevent-app-suspension" = no system idle sleep; the display still sleeps (like `caffeinate -i`).
    blockerId = powerSaveBlocker.start('prevent-app-suspension')
    console.log(`[keep-awake] holding system awake (${reasons.join(', ')})`)
  } else if (!active && blockerId !== null) {
    powerSaveBlocker.stop(blockerId)
    blockerId = null
    console.log('[keep-awake] released')
  }
  return {
    settings: current,
    active: blockerId !== null && powerSaveBlocker.isStarted(blockerId),
    reasons: lastReasons,
    onBattery: battery,
    supported: process.platform === 'darwin' || process.platform === 'win32'
  }
}

export function startKeepAwake(
  getWindow: () => BrowserWindow | null,
  liveProbes: { imConnected: () => boolean; agentsBusy: () => boolean }
): void {
  probes = liveProbes
  ipcMain.handle(KEEP_AWAKE_CHANNELS.getState, (event) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) throw new Error('Untrusted sender')
    return evaluate()
  })
  ipcMain.handle(KEEP_AWAKE_CHANNELS.setSettings, (event, patch: unknown) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) throw new Error('Untrusted sender')
    settings = normalizeKeepAwakeSettings({ ...loadSettings(), ...(patch && typeof patch === 'object' ? patch : {}) })
    writeJsonAtomic(file(), settings, 0o600)
    return evaluate()
  })
  for (const event of ['on-ac', 'on-battery', 'resume'] as const) {
    powerMonitor.on(event as 'on-ac', () => void evaluate())
  }
  timer = setInterval(() => void evaluate(), CHECK_MS)
  timer.unref?.()
  evaluate()
}

export function stopKeepAwake(): void {
  if (timer) clearInterval(timer)
  timer = undefined
  if (blockerId !== null) powerSaveBlocker.stop(blockerId)
  blockerId = null
}
