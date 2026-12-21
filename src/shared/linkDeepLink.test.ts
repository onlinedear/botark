import { describe, expect, it } from 'vitest'
import { findLinkDeepLinkArg, isLinkDeepLink, parseLinkDeepLink } from './linkDeepLink'

const INVITE = 'link://peer-invite?v=1&pk=abc&spk=def&nonce=ghi&iat=1&exp=2&ep=192.168.1.20%3A4242'

describe('link:// deep links', () => {
  it('turns a peer invite into the canonical invite token', () => {
    expect(parseLinkDeepLink(INVITE)).toEqual({ kind: 'peer-invite', token: INVITE })
    // Case and a trailing slash from some launchers do not change the token.
    expect(parseLinkDeepLink('LINK://Peer-Invite/?v=1&pk=abc')).toEqual({
      kind: 'peer-invite',
      token: 'link://peer-invite?v=1&pk=abc'
    })
  })

  it('recognises the phone pairing link without handing its token anywhere', () => {
    expect(parseLinkDeepLink('link://pair?host=1.2.3.4&token=secret')).toEqual({ kind: 'mobile-pair' })
  })

  it('rejects unknown routes, other schemes and suspicious URL parts', () => {
    for (const raw of [
      'link://settings',
      'link://peer-invite',
      'link://peer-invite/extra?v=1',
      'link://user:pw@peer-invite?v=1',
      'link://peer-invite:99?v=1',
      'link://peer-invite?v=1#frag',
      'botark://peer-invite?v=1',
      'https://link.cn.com/peer-invite?v=1',
      'not a url',
      '',
      `link://peer-invite?v=1&pad=${'x'.repeat(2100)}`,
      42
    ]) {
      expect(parseLinkDeepLink(raw)).toBeNull()
    }
  })

  it('finds the link:// argument Windows and Linux pass to a second launch', () => {
    expect(findLinkDeepLinkArg(['/path/Link.exe', '--flag', INVITE])).toBe(INVITE)
    expect(findLinkDeepLinkArg(['/path/Link.exe', 'cuedev://oauth'])).toBeNull()
    expect(findLinkDeepLinkArg(undefined)).toBeNull()
    expect(isLinkDeepLink(' link://pair?x=1')).toBe(true)
    expect(isLinkDeepLink('linkx://pair')).toBe(false)
  })
})
