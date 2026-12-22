/**
 * `link-artifact://<id>/` serves an artifact preview document from the main process.
 * A srcdoc/blob frame would inherit the app page's CSP (`script-src 'self'`), which blocks
 * the artifact's inline scripts; a document from its own scheme gets this policy instead.
 * The frame is still `sandbox="allow-scripts"` (opaque origin, no access to Link).
 */
export const ARTIFACT_SCHEME = 'link-artifact'

export const ARTIFACT_CHANNELS = {
  register: 'link:artifact:register'
} as const

/** Fetch/XHR/WebSocket blocked so a previewed page cannot phone home; CDN assets still load. */
export const ARTIFACT_CSP = [
  "default-src 'none'",
  'img-src data: blob: https:',
  'media-src data: blob: https:',
  'font-src data: https:',
  "style-src 'unsafe-inline' https:",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'"
].join('; ')

export const ARTIFACT_MAX_CHARS = 2 * 1024 * 1024

export interface ArtifactBridge {
  /** Store a preview document; resolves to the `link-artifact://` URL to load in the frame. */
  register(html: string): Promise<string>
}
