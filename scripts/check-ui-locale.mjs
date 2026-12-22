#!/usr/bin/env node
// Missing-translation scan for the desktop renderer (idea from Archipelago's locale check; own code).
//
// Finds UI strings that some locale has no translation for:
// - t('English key') / plural(t, n, 'one', 'many'): needs zh, ja, es, ko and ca entries
//   (src/renderer/src/lib/i18n.zh.ts, src/shared/i18n.{ja,es,ko,ca}.ts).
// - desktopCopy('中文', 'English') / desktopPair(...): Chinese is inline, so only ja/es/ko/ca.
// - --cjk: Chinese text written straight into JSX, outside any of the helpers above.
//
// Usage:
//   node scripts/check-ui-locale.mjs                 summary for the whole renderer
//   node scripts/check-ui-locale.mjs --since main    only files changed since a git ref (and untracked
//                                                    ones); lists each gap, exits 1 when there is any
//   node scripts/check-ui-locale.mjs --list          list every gap (whole renderer)
//   node scripts/check-ui-locale.mjs --cjk           also report hard-coded Chinese in JSX
//   node scripts/check-ui-locale.mjs --json          machine-readable output
// Requires Node 22.18+ (imports the .ts dictionaries directly).
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const since = option('--since')
const listAll = flag('--list') || Boolean(since)
const withCjk = flag('--cjk')
const asJson = flag('--json')

const load = async (file, name) => (await import(pathToFileURL(join(root, file)).href))[name]
// Node warns that the .ts dictionaries are typeless ES modules; that is expected here.
const emitWarning = process.emitWarning
process.emitWarning = () => {}
const dicts = {
  zh: await load('src/renderer/src/lib/i18n.zh.ts', 'ZH'),
  ja: await load('src/shared/i18n.ja.ts', 'JA'),
  es: await load('src/shared/i18n.es.ts', 'ES'),
  ko: await load('src/shared/i18n.ko.ts', 'KO'),
  ca: await load('src/shared/i18n.ca.ts', 'CA')
}
process.emitWarning = emitWarning
// Namespaced keys (`liveRuns.title`) translate through their English text (i18n.ts imports React, so parse it).
const SCOPED_EN = Object.fromEntries(
  [...(readFileSync(join(root, 'src/renderer/src/lib/i18n.ts'), 'utf8').match(/SCOPED_EN[^=]*=\s*\{([\s\S]*?)\n\}/)?.[1] ?? '')
    .matchAll(/'([^']+)':\s*'((?:\\.|[^'\\])*)'/g)].map((m) => [m[1], m[2]])
)

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !/i18n\.[a-z]{2}\.ts$/.test(name)) out.push(path)
  }
  return out
}

function changedFiles(ref) {
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
  const files = new Set([...git('diff', '--name-only', ref, '--'), ...git('ls-files', '--others', '--exclude-standard')])
  return [...files].map((f) => join(root, f)).filter((f) => /^src\/renderer\/.*\.tsx?$/.test(relative(root, f)) && !/\.(test|spec)\./.test(f))
}

const STR = String.raw`'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\])*\x60`
const T_CALL = new RegExp(String.raw`(?<![\w.$])t\(\s*(${STR})`, 'g')
const PLURAL = new RegExp(String.raw`\bplural\(\s*t\s*,[^,]+,\s*(${STR})\s*,\s*(${STR})`, 'g')
const DESKTOP = new RegExp(String.raw`\bdesktop(?:Copy|Pair)\(\s*(${STR})\s*,\s*(${STR})`, 'g')
const JSX_CJK = /(?<=>)[^<>{}]*[\u4e00-\u9fff][^<>{}]*(?=<|\{)/g
const HAN = /[\u4e00-\u9fff]/

/** Literal value of a JS string token, or undefined when it interpolates. */
function literal(token) {
  const quote = token[0]
  const body = token.slice(1, -1)
  if (quote === '`' && body.includes('${')) return undefined
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e) => {
    if (e[0] === 'u') return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16))
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16))
    return { n: '\n', t: '\t', r: '\r', 0: '\0' }[e] ?? e
  })
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length

const files = since ? changedFiles(since) : walk(join(root, 'src/renderer/src'))
const uses = [] // { kind: 't' | 'desktop', key, file, line }
const dynamic = []
const cjk = []
for (const file of files) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue // deleted since the ref
  }
  const rel = relative(root, file)
  const add = (kind, token, index) => {
    const key = literal(token)
    if (key === undefined) dynamic.push({ kind, file: rel, line: lineOf(text, index) })
    else if (key.trim() && !HAN.test(key)) uses.push({ kind, key, file: rel, line: lineOf(text, index) })
  }
  for (const m of text.matchAll(T_CALL)) add('t', m[1], m.index)
  for (const m of text.matchAll(PLURAL)) {
    add('t', m[1], m.index)
    add('t', m[2], m.index)
  }
  for (const m of text.matchAll(DESKTOP)) add('desktop', m[2], m.index)
  if (withCjk && file.endsWith('.tsx')) {
    for (const m of text.matchAll(JSX_CJK)) {
      if (m[0].trim()) cjk.push({ file: rel, line: lineOf(text, m.index), text: m[0].trim().slice(0, 60) })
    }
  }
}

const has = (dict, key) => Object.hasOwn(dict, key) || (Object.hasOwn(SCOPED_EN, key) && Object.hasOwn(dict, SCOPED_EN[key]))
const gaps = new Map() // key -> { kind, missing: Set, where: [] }
for (const use of uses) {
  const locales = use.kind === 't' ? ['zh', 'ja', 'es', 'ko', 'ca'] : ['ja', 'es', 'ko', 'ca']
  const missing = locales.filter((l) => !has(dicts[l], use.key))
  if (!missing.length) continue
  const id = `${use.kind}\u0000${use.key}`
  const gap = gaps.get(id) ?? { kind: use.kind, key: use.key, missing: new Set(), where: [] }
  missing.forEach((l) => gap.missing.add(l))
  gap.where.push(`${use.file}:${use.line}`)
  gaps.set(id, gap)
}

const perLocale = Object.fromEntries(Object.keys(dicts).map((l) => [l, 0]))
for (const gap of gaps.values()) for (const l of gap.missing) perLocale[l]++
const uniqueKeys = new Set(uses.map((u) => `${u.kind}\u0000${u.key}`)).size

if (asJson) {
  console.log(JSON.stringify({
    files: files.length,
    keys: uniqueKeys,
    missing: perLocale,
    gaps: [...gaps.values()].map((g) => ({ ...g, missing: [...g.missing] })),
    dynamic: dynamic.length,
    ...(withCjk ? { cjk } : {})
  }, null, 2))
} else {
  console.log(`UI locale check: ${uniqueKeys} strings in ${files.length} file(s)${since ? ` changed since ${since}` : ''}`)
  console.log(`missing  ${Object.entries(perLocale).map(([l, n]) => `${l}: ${n}`).join('  ')}`)
  if (dynamic.length) console.log(`skipped  ${dynamic.length} interpolated template string(s) (not checkable)`)
  if (listAll) {
    for (const gap of [...gaps.values()].sort((a, b) => a.where[0].localeCompare(b.where[0]))) {
      console.log(`\n  ${JSON.stringify(gap.key)}  [${gap.kind === 't' ? 't()' : 'desktopCopy'}] missing ${[...gap.missing].join(',')}`)
      console.log(`    ${gap.where.slice(0, 3).join('  ')}${gap.where.length > 3 ? ` (+${gap.where.length - 3})` : ''}`)
    }
  } else if (gaps.size) {
    const byFile = new Map()
    for (const gap of gaps.values()) for (const w of gap.where) {
      const f = w.slice(0, w.lastIndexOf(':'))
      byFile.set(f, (byFile.get(f) ?? 0) + 1)
    }
    console.log('\nfiles with the most gaps (use --list for every string):')
    for (const [f, n] of [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${String(n).padStart(4)}  ${f}`)
  }
  if (withCjk) {
    console.log(`\nhard-coded Chinese in JSX: ${cjk.length}`)
    for (const c of cjk.slice(0, listAll ? cjk.length : 15)) console.log(`  ${c.file}:${c.line}  ${c.text}`)
  }
}

if (since && (gaps.size || (withCjk && cjk.length))) process.exit(1)
