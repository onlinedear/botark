import { describe, expect, it } from 'vitest'
import { artifactKindForLang, artifactKindForPath, buildPreviewDoc, formatArtifactNotes, isPreviewableCode } from './artifactPreview'

describe('artifact preview', () => {
  it('offers a preview only for real HTML/SVG markup', () => {
    expect(artifactKindForLang('HTML')).toBe('html')
    expect(artifactKindForLang('svg')).toBe('svg')
    expect(artifactKindForLang('ts')).toBeUndefined()
    expect(artifactKindForPath('/a/b/index.htm')).toBe('html')
    expect(artifactKindForPath('/a/logo.SVG')).toBe('svg')
    expect(artifactKindForPath('/a/readme.md')).toBeUndefined()
    expect(isPreviewableCode('html', '<!doctype html>\n<html>\n<body>hi</body></html>')).toBe(true)
    expect(isPreviewableCode('html', '<b>x</b>')).toBe(false)
    expect(isPreviewableCode('svg', '<svg viewBox="0 0 1 1"></svg>')).toBe(true)
    expect(isPreviewableCode('svg', 'not svg')).toBe(false)
  })

  it('adds the CSP to the head and the picker before the last </body>', () => {
    const doc = buildPreviewDoc('html', '<html><head><title>x</title></head><body><p>a</p></body></html>')
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<title>'))
    expect(doc).toContain("connect-src 'none'")
    expect(doc.indexOf('link-pick')).toBeLessThan(doc.lastIndexOf('</body>'))
    expect(doc.indexOf('link-pick')).toBeGreaterThan(doc.indexOf('<p>a</p>'))
    // A fragment gets a full document; "$&" in the source is kept as is.
    const frag = buildPreviewDoc('html', '<div>$& price</div>')
    expect(frag).toMatch(/^<!doctype html><html><head><meta charset="utf-8">/)
    expect(frag).toContain('<div>$& price</div>')
    expect(buildPreviewDoc('svg', '<svg></svg>')).toContain('<body><svg></svg><script>')
  })

  it('formats notes in order, with the picked element or the position', () => {
    const text = formatArtifactNotes('index.html', [
      { id: '1', x: 10, y: 20, target: 'button#go “Go”', note: ' bigger ' },
      { id: '2', x: 55.4, y: 70.6, note: 'move left' },
      { id: '3', x: 1, y: 1, target: 'h1', note: '' }
    ], true)
    expect(text).toBe('关于预览「index.html」的修改意见：\n1. [button#go “Go”] bigger\n2. [位置 55%, 71%] move left\n3. [h1] （这里）')
    expect(formatArtifactNotes('x', [{ id: '1', x: 1, y: 1, note: ' ' }], false)).toBe('')
  })
})
