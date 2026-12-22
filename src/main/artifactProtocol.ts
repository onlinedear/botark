import { randomBytes } from 'node:crypto'
import { ipcMain, protocol, type BrowserWindow } from 'electron'
import { ARTIFACT_CHANNELS, ARTIFACT_CSP, ARTIFACT_MAX_CHARS, ARTIFACT_SCHEME } from '@shared/artifactProtocol'

/** Recent preview documents, by id. Small: one per open preview, a few kept for reloads. */
const docs = new Map<string, string>()
const KEEP = 12

/** Must run before `app` is ready. */
export function registerArtifactScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } }
  ])
}

export function registerArtifactProtocol(getWindow: () => BrowserWindow | null): void {
  protocol.handle(ARTIFACT_SCHEME, (request) => {
    const id = new URL(request.url).hostname
    const html = docs.get(id)
    if (!html) return new Response('Preview expired', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': ARTIFACT_CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    })
  })
  ipcMain.handle(ARTIFACT_CHANNELS.register, (event, html: unknown) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) throw new Error('Untrusted sender')
    if (typeof html !== 'string' || html.length > ARTIFACT_MAX_CHARS + 16_384) throw new Error('Preview too large')
    const id = randomBytes(12).toString('hex')
    docs.set(id, html)
    while (docs.size > KEEP) docs.delete(docs.keys().next().value!)
    return `${ARTIFACT_SCHEME}://${id}/`
  })
}
