import { app, ipcMain, type BrowserWindow } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOGIN_HIDDEN_ARG, LOGIN_ITEM_CHANNELS, type LoginItemSettings, type LoginItemState } from '@shared/loginItem'
import { writeJsonAtomic } from './jsonFile'

/**
 * Open at login. macOS registers Link itself as the login item (SMAppService main app
 * service); Windows writes the Run key with LOGIN_HIDDEN_ARG. Whether to stay hidden is
 * Link's own setting, read at startup.
 */

const supported = (): boolean => app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32')

function file(): string {
  return join(app.getPath('userData'), 'login-item.json')
}

function loadStartHidden(): boolean {
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as { startHidden?: unknown }
    return raw.startHidden !== false
  } catch {
    return true
  }
}

function osSettings(): Electron.LoginItemSettings | undefined {
  try {
    return app.getLoginItemSettings(process.platform === 'win32' ? { args: [LOGIN_HIDDEN_ARG] } : undefined)
  } catch {
    return undefined
  }
}

function state(): LoginItemState {
  const os = supported() ? osSettings() : undefined
  return {
    supported: supported(),
    openAtLogin: Boolean(os?.openAtLogin),
    startHidden: loadStartHidden(),
    ...(process.platform === 'darwin' && os?.status ? { status: os.status } : {})
  }
}

/** This launch came from the login item and the user wants Link to start without its window. */
export function launchedHiddenAtLogin(): boolean {
  if (!supported() || !loadStartHidden()) return false
  if (process.platform === 'win32') return process.argv.includes(LOGIN_HIDDEN_ARG)
  return Boolean(osSettings()?.wasOpenedAtLogin)
}

export function registerLoginItemIpc(getWindow: () => BrowserWindow | null): void {
  const trusted = (sender: Electron.WebContents) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || sender !== win.webContents) throw new Error('Untrusted sender')
  }
  ipcMain.handle(LOGIN_ITEM_CHANNELS.getState, (event) => {
    trusted(event.sender)
    return state()
  })
  ipcMain.handle(LOGIN_ITEM_CHANNELS.setSettings, (event, patch: unknown) => {
    trusted(event.sender)
    const next = patch && typeof patch === 'object' ? (patch as Partial<LoginItemSettings>) : {}
    if (typeof next.startHidden === 'boolean') writeJsonAtomic(file(), { startHidden: next.startHidden }, 0o600)
    if (typeof next.openAtLogin === 'boolean' && supported()) {
      app.setLoginItemSettings(
        process.platform === 'win32'
          ? { openAtLogin: next.openAtLogin, args: [LOGIN_HIDDEN_ARG] }
          : { openAtLogin: next.openAtLogin }
      )
    }
    return state()
  })
}
