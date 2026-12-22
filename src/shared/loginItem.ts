/** Open Link when the user logs in, optionally without showing the window. */

export const LOGIN_ITEM_CHANNELS = {
  getState: 'link:login-item:get-state',
  setSettings: 'link:login-item:set-settings'
} as const

export interface LoginItemSettings {
  openAtLogin: boolean
  /** When opened at login, stay in the Dock (tray on Windows) instead of showing the window. */
  startHidden: boolean
}

export interface LoginItemState extends LoginItemSettings {
  /** False in development builds and on platforms without login items. */
  supported: boolean
  /** macOS 13+: `requires-approval` means System Settings > Login Items must allow Link. */
  status?: 'not-registered' | 'enabled' | 'requires-approval' | 'not-found'
}

export interface LoginItemBridge {
  getState(): Promise<LoginItemState>
  setSettings(patch: Partial<LoginItemSettings>): Promise<LoginItemState>
}

/** Windows: the argument the login entry passes, so Link knows it was opened at login. */
export const LOGIN_HIDDEN_ARG = '--login-hidden'
