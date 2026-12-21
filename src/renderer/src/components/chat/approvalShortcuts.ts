/**
 * Keyboard answers for the approval card at the top of the chat
 * (idea from Archipelago, Apache-2.0, https://github.com/xianglifei/archipelago-app):
 *   ⏎ allow once · ⌘⏎ / Ctrl+⏎ allow for this task · ⌥⏎ / Alt+⏎ always allow · Esc deny.
 *
 * Never fires while typing (inputs, the composer), on a focused button or link (Enter
 * already means "press this"), during IME composition, on key repeat, or under a dialog.
 * Only the first card on screen listens, so one key press answers one request.
 */

export type ShortcutOptionKind = 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | (string & {})

export interface ShortcutKey {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat?: boolean
  isComposing?: boolean
}

/** Which option kind a key press asks for, or null. */
export function shortcutKind(event: ShortcutKey, isMac: boolean): ShortcutOptionKind | null {
  if (event.repeat || event.isComposing || event.shiftKey) return null
  const mod = isMac ? event.metaKey : event.ctrlKey
  const otherMod = isMac ? event.ctrlKey : event.metaKey
  if (otherMod) return null
  if (event.key === 'Escape') return mod || event.altKey ? null : 'deny'
  if (event.key !== 'Enter') return null
  if (mod && event.altKey) return null
  if (mod) return 'allow_session'
  if (event.altKey) return 'allow_always'
  return 'allow_once'
}

/** Index of the option a key press picks; plain Enter falls back to the first "allow" option. */
export function pickShortcutOption(kinds: readonly string[], wanted: ShortcutOptionKind | null): number {
  if (!wanted) return -1
  const exact = kinds.indexOf(wanted)
  if (exact >= 0) return exact
  if (wanted === 'allow_once') return kinds.findIndex((kind) => kind.startsWith('allow'))
  return -1
}

/** Small hint shown on a button, or undefined when that option has no key. */
export function shortcutHint(kinds: readonly string[], index: number, isMac: boolean): string | undefined {
  const kind = kinds[index]
  if (kind === undefined) return undefined
  if (kind === 'deny') return 'Esc'
  if (kind === 'allow_session') return isMac ? '⌘⏎' : 'Ctrl+⏎'
  if (kind === 'allow_always') return isMac ? '⌥⏎' : 'Alt+⏎'
  if (pickShortcutOption(kinds, 'allow_once') === index) return '⏎'
  return undefined
}

/**
 * True when the key belongs to whatever has focus rather than to the card.
 * Exception: the chat composer while it is EMPTY. Right after sending, focus is still
 * there, and Enter on an empty composer sends nothing, so the card may take the key.
 */
export function keyBelongsToFocus(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const element = target as {
    tagName?: string
    value?: unknown
    hasAttribute?: (name: string) => boolean
    closest?: (selector: string) => unknown
  }
  if (typeof element.closest !== 'function') return false
  if (element.tagName === 'TEXTAREA' && element.hasAttribute?.('data-chat-composer')) {
    return String(element.value ?? '').trim() !== ''
  }
  return Boolean(element.closest(FOCUS_OWNERS))
}

const FOCUS_OWNERS = 'input, textarea, select, button, a[href], [contenteditable="true"], [role="textbox"]'
