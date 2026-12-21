import { describe, expect, it } from 'vitest'
import { keyBelongsToFocus, pickShortcutOption, shortcutHint, shortcutKind, type ShortcutKey } from './approvalShortcuts'

const key = (k: string, mods: Partial<ShortcutKey> = {}): ShortcutKey => ({
  key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods
})

describe('approval keyboard shortcuts', () => {
  it('maps keys to decisions on macOS and elsewhere', () => {
    expect(shortcutKind(key('Enter'), true)).toBe('allow_once')
    expect(shortcutKind(key('Enter', { metaKey: true }), true)).toBe('allow_session')
    expect(shortcutKind(key('Enter', { ctrlKey: true }), false)).toBe('allow_session')
    expect(shortcutKind(key('Enter', { altKey: true }), true)).toBe('allow_always')
    expect(shortcutKind(key('Escape'), true)).toBe('deny')
  })

  it('ignores repeats, IME composition, Shift and unusual modifier mixes', () => {
    expect(shortcutKind(key('Enter', { repeat: true }), true)).toBeNull()
    expect(shortcutKind(key('Enter', { isComposing: true }), true)).toBeNull()
    expect(shortcutKind(key('Enter', { shiftKey: true }), true)).toBeNull()
    expect(shortcutKind(key('Enter', { ctrlKey: true }), true)).toBeNull()
    expect(shortcutKind(key('Enter', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(shortcutKind(key('Escape', { metaKey: true }), true)).toBeNull()
    expect(shortcutKind(key('a'), true)).toBeNull()
  })

  it('picks the matching option and never guesses a stronger one', () => {
    const kiro = ['allow_once', 'deny', 'deny_always']
    expect(pickShortcutOption(kiro, 'allow_once')).toBe(0)
    expect(pickShortcutOption(kiro, 'deny')).toBe(1)
    // No "always allow" on this card: ⌥⏎ does nothing rather than allowing once.
    expect(pickShortcutOption(kiro, 'allow_always')).toBe(-1)
    expect(pickShortcutOption(kiro, 'allow_session')).toBe(-1)
    // Plain Enter falls back to the first allow option when there is no "allow once".
    expect(pickShortcutOption(['deny', 'allow_session'], 'allow_once')).toBe(1)
    expect(pickShortcutOption(['deny_always'], 'deny')).toBe(-1)
    expect(pickShortcutOption(kiro, null)).toBe(-1)
  })

  it('labels only the buttons that have a key', () => {
    const kinds = ['allow_once', 'allow_session', 'allow_always', 'deny', 'deny_always']
    expect(kinds.map((_, i) => shortcutHint(kinds, i, true))).toEqual(['⏎', '⌘⏎', '⌥⏎', 'Esc', undefined])
    expect(shortcutHint(kinds, 1, false)).toBe('Ctrl+⏎')
  })

  it('leaves keys to inputs and buttons, except an empty chat composer', () => {
    // Minimal stand-ins for DOM elements: `closest` matches when the element is one of the tags.
    const el = (tagName: string, attrs: string[] = [], value = '') => ({
      tagName,
      value,
      hasAttribute: (name: string) => attrs.includes(name),
      closest: (selector: string) => (selector.split(', ').some((s) => s.toUpperCase() === tagName) ? {} : null)
    })
    expect(keyBelongsToFocus(el('TEXTAREA', ['data-chat-composer']))).toBe(false)
    expect(keyBelongsToFocus(el('TEXTAREA', ['data-chat-composer'], '  '))).toBe(false)
    expect(keyBelongsToFocus(el('TEXTAREA', ['data-chat-composer'], 'half a message'))).toBe(true)
    expect(keyBelongsToFocus(el('TEXTAREA'))).toBe(true)
    expect(keyBelongsToFocus(el('INPUT'))).toBe(true)
    expect(keyBelongsToFocus(el('BUTTON'))).toBe(true)
    expect(keyBelongsToFocus(el('BODY'))).toBe(false)
    expect(keyBelongsToFocus(null)).toBe(false)
  })
})
