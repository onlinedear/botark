import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { ROOTER_CHANNELS, type RooterSendRequest } from '@shared/rooter'
import {
  rooterAuthStatus,
  rooterCancelLogin,
  rooterClearAuth,
  rooterListAccounts,
  rooterOpenLogin,
  rooterSend,
  rooterStop,
  setRooterEmitter
} from './rooterClient'

let registered = false

const id = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value || value.length > 200) throw new TypeError(`${name} must be a string`)
  return value
}

export function registerRooterIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true
  setRooterEmitter((event) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(ROOTER_CHANNELS.event, event)
  })
  const handle = (channel: string, listener: (...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = getWindow()
      if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw new Error('Desktop window required')
      }
      return listener(...args)
    })
  }
  handle(ROOTER_CHANNELS.authStatus, (accountId) => rooterAuthStatus(id(accountId, 'accountId')))
  handle(ROOTER_CHANNELS.listAccounts, () => rooterListAccounts())
  handle(ROOTER_CHANNELS.openLogin, (accountId) => rooterOpenLogin(id(accountId, 'accountId')))
  handle(ROOTER_CHANNELS.cancelLogin, (accountId) => rooterCancelLogin(id(accountId, 'accountId')))
  handle(ROOTER_CHANNELS.clearAuth, (accountId) => rooterClearAuth(id(accountId, 'accountId')))
  handle(ROOTER_CHANNELS.stop, (accountId, requestId) => rooterStop(id(accountId, 'accountId'), id(requestId, 'requestId')))
  handle(ROOTER_CHANNELS.send, (raw) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<RooterSendRequest>
    if (typeof req.text !== 'string' || req.text.length > 100_000) throw new TypeError('text must be a string')
    return rooterSend({
      accountId: id(req.accountId, 'accountId'),
      requestId: id(req.requestId, 'requestId'),
      text: req.text,
      ...(typeof req.chatId === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(req.chatId) ? { chatId: req.chatId } : {})
    })
  })
}
