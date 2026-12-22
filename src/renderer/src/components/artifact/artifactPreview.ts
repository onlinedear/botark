/**
 * Artifact preview: render an agent's HTML or SVG in a sandboxed frame, let the user pin
 * notes on it, and send the notes back as a message. Idea from Archipelago's artifact
 * preview window (own code).
 *
 * The document is served from `link-artifact://` (see shared/artifactProtocol.ts) into a
 * `sandbox="allow-scripts"` frame without `allow-same-origin`: an opaque origin with no
 * access to Link, its storage or its IPC. The same CSP is also set in the document.
 */
import { ARTIFACT_CSP as CSP, ARTIFACT_MAX_CHARS } from '@shared/artifactProtocol'

export type ArtifactKind = 'html' | 'svg'

export interface ArtifactSource {
  title: string
  kind: ArtifactKind
  source: string
}

/** One pinned note, positioned in % of the frame so it survives resizing. */
export interface ArtifactNote {
  id: string
  x: number
  y: number
  /** What was under the pin: tag#id.class plus a short text, from the in-frame picker. */
  target?: string
  note: string
}


export function artifactKindForLang(lang: string): ArtifactKind | undefined {
  const l = lang.trim().toLowerCase()
  if (l === 'html' || l === 'htm' || l === 'xhtml') return 'html'
  if (l === 'svg' || l === 'image/svg+xml') return 'svg'
  return undefined
}

export function artifactKindForPath(path: string): ArtifactKind | undefined {
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.svg$/i.test(path)) return 'svg'
  return undefined
}

/** A code block worth a preview button: a whole document or a real chunk of markup, not a one-line tag. */
export function isPreviewableCode(lang: string, code: string): boolean {
  const kind = artifactKindForLang(lang)
  if (!kind || code.length > ARTIFACT_MAX_CHARS) return false
  if (kind === 'svg') return /<svg[\s>]/i.test(code)
  return /<(?:!doctype|html|body|div|main|section|canvas|svg|button|table|form|style)\b/i.test(code) && code.split('\n').length >= 3
}



/**
 * In-frame picker. Parent toggles it with {type:'link-annotate', on}; a click in annotate
 * mode is swallowed and reported as {type:'link-pick', x, y, target}. Plain ES5, no globals.
 */
const PICKER = `(function(){
var on=false,last=null;
function label(el){if(!el||!el.tagName)return '';var s=el.tagName.toLowerCase();
if(el.id)s+='#'+el.id;var c=(typeof el.className==='string'?el.className:'').trim().split(/\\s+/).filter(Boolean).slice(0,2);
if(c.length)s+='.'+c.join('.');var t=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
if(t)s+=' \\u201c'+t.slice(0,40)+(t.length>40?'\\u2026':'')+'\\u201d';return s;}
function clear(){if(last){last.style.outline=last.__lo||'';last=null;}}
addEventListener('message',function(e){var d=e.data;if(d&&d.type==='link-annotate'){on=!!d.on;if(!on)clear();
document.documentElement.style.cursor=on?'crosshair':'';}});
addEventListener('mouseover',function(e){if(!on)return;clear();last=e.target;if(last&&last.style){last.__lo=last.style.outline;last.style.outline='2px solid #1e86fc';}},true);
addEventListener('click',function(e){if(!on)return;e.preventDefault();e.stopPropagation();
var w=Math.max(document.documentElement.clientWidth,1),h=Math.max(document.documentElement.clientHeight,1);
parent.postMessage({type:'link-pick',x:e.clientX/w*100,y:e.clientY/h*100,target:label(e.target)},'*');},true);
})();`

export function buildPreviewDoc(kind: ArtifactKind, source: string): string {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="viewport" content="width=device-width, initial-scale=1">`
  const picker = `<script>${PICKER}</script>`
  if (kind === 'svg') {
    return `<!doctype html><html><head>${head}<style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#fff}svg{max-width:100%;max-height:100%}</style></head><body>${source}${picker}</body></html>`
  }
  // Every CSP in a document is enforced, so the artifact's own policy can only tighten ours.
  let doc = /<head[\s>]/i.test(source)
    ? source.replace(/<head([^>]*)>/i, (_, attrs: string) => `<head${attrs}>${head}`)
    : /<html[\s>]/i.test(source)
      ? source.replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs}><head>${head}</head>`)
      : `<!doctype html><html><head>${head}</head><body>${source}</body></html>`
  const bodyEnd = doc.search(/<\/body>(?![\s\S]*<\/body>)/i)
  doc = bodyEnd >= 0 ? doc.slice(0, bodyEnd) + picker + doc.slice(bodyEnd) : doc + picker
  return doc
}

/** The message sent back to the agent: one line per pin, in order. */
export function formatArtifactNotes(title: string, notes: readonly ArtifactNote[], zh: boolean): string {
  const lines = notes
    .filter((n) => n.note.trim() || n.target)
    .map((n, i) => {
      const where = n.target ? `[${n.target}]` : zh ? `[位置 ${Math.round(n.x)}%, ${Math.round(n.y)}%]` : `[at ${Math.round(n.x)}%, ${Math.round(n.y)}%]`
      return `${i + 1}. ${where} ${n.note.trim() || (zh ? '（这里）' : '(here)')}`
    })
  if (!lines.length) return ''
  const header = zh ? `关于预览「${title}」的修改意见：` : `Feedback on the preview "${title}":`
  return [header, ...lines].join('\n')
}
