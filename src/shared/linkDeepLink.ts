/**
 * `link://` deep links opened on the desktop (browser, chat, Finder).
 *
 * Only registered routes are accepted; anything else returns null so a crafted
 * URL cannot reach an unexpected code path. Parsing is pure (no Electron) so it
 * is unit-tested directly. Pattern adapted from Archipelago's deep-link-core.ts
 * (Apache-2.0, https://github.com/xianglifei/archipelago-app).
 *
 * Routes:
 *   link://peer-invite?v=1&pk=...   PeerSync invite: opens the pairing dialog with the
 *                                   token filled in. Pairing still needs a click here
 *                                   and Accept on both desktops.
 *   link://pair?...                 Phone pairing link: meant for the phone, so the
 *                                   desktop only explains that.
 */

export const LINK_DEEP_LINK_SCHEME = 'link'
/** Same cap as PeerSync invite tokens. */
export const LINK_DEEP_LINK_MAX_CHARS = 2048

export type LinkDeepLinkAction =
  | { kind: 'peer-invite'; token: string }
  | { kind: 'mobile-pair' }

export const LINK_DEEP_LINK_CHANNELS = {
  /** main -> renderer: a deep link arrived while the window is up */
  open: 'link:deep-link:open',
  /** renderer -> main: drain links that arrived before the renderer subscribed */
  takePending: 'link:deep-link:take-pending'
} as const

export interface LinkDeepLinkBridge {
  takePending(): Promise<LinkDeepLinkAction[]>
  onOpen(listener: (action: LinkDeepLinkAction) => void): () => void
}

export function isLinkDeepLink(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase().startsWith(`${LINK_DEEP_LINK_SCHEME}://`)
}

export function parseLinkDeepLink(raw: unknown): LinkDeepLinkAction | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text.length === 0 || text.length > LINK_DEEP_LINK_MAX_CHARS) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol.toLowerCase() !== `${LINK_DEEP_LINK_SCHEME}:`) return null
  if (url.username || url.password || url.port || url.hash) return null
  if (url.pathname !== '' && url.pathname !== '/') return null
  const host = url.hostname.toLowerCase()
  if (host === 'peer-invite') {
    if (!url.search) return null
    // The invite decoder in the main process does the full validation when the user pairs;
    // hand it the canonical form it expects.
    return { kind: 'peer-invite', token: `link://peer-invite${url.search}` }
  }
  if (host === 'pair') return { kind: 'mobile-pair' }
  return null
}

/** First `link://` argument (Windows/Linux pass the URL in argv). */
export function findLinkDeepLinkArg(argv: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(argv)) return null
  for (const arg of argv) {
    if (typeof arg === 'string' && isLinkDeepLink(arg)) return arg.trim()
  }
  return null
}
