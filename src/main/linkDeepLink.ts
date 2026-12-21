import { app, ipcMain, type BrowserWindow } from 'electron'
import { resolve } from 'node:path'
import {
  LINK_DEEP_LINK_CHANNELS,
  LINK_DEEP_LINK_SCHEME,
  parseLinkDeepLink,
  type LinkDeepLinkAction
} from '@shared/linkDeepLink'

/** Links that arrived before the renderer drained them (cold start, window still loading). */
const pending: LinkDeepLinkAction[] = []
let rendererSubscribed = false
let getWindow: () => BrowserWindow | null = () => null

/** Register the `link://` handler. macOS also reads it from Info.plist (electron-builder `protocols`). */
export function registerLinkDeepLinkProtocol(): void {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(LINK_DEEP_LINK_SCHEME, process.execPath, [resolve(process.argv[1]!)])
    } else {
      app.setAsDefaultProtocolClient(LINK_DEEP_LINK_SCHEME)
    }
  } catch (err) {
    console.warn('[link] could not register link:// handler', err instanceof Error ? err.message : err)
  }
}

export function registerLinkDeepLinkIpc(windowGetter: () => BrowserWindow | null): void {
  getWindow = windowGetter
  ipcMain.handle(LINK_DEEP_LINK_CHANNELS.takePending, (event) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return []
    rendererSubscribed = true
    return pending.splice(0, pending.length)
  })
}

/** Handle one raw `link://` URL: unknown routes are ignored, known ones reach the renderer. */
export function dispatchLinkDeepLink(rawUrl: string): void {
  const action = parseLinkDeepLink(rawUrl)
  if (!action) {
    console.warn('[link] ignored unknown link:// URL')
    return
  }
  const win = getWindow()
  if (!win || win.isDestroyed() || !rendererSubscribed || win.webContents.isLoading()) {
    // Keep only the latest few; a burst of clicks should not pile up dialogs.
    pending.push(action)
    if (pending.length > 4) pending.splice(0, pending.length - 4)
  } else {
    win.webContents.send(LINK_DEEP_LINK_CHANNELS.open, action)
  }
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}
