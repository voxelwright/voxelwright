// Per-frame HUD writes must not make the browser restyle other panels (#974). A Chrome trace of a night chase on a ROG
// Ally showed every speed change restyling about sixty elements (weapon slots, the phone's buttons, every panel), 127 ms
// a second in Document::recalcStyle. The page holds rules like `html:has(...) #minimap`: Chromium keeps one invalidation
// set for every such rule on the page, and any change that could alter any :has() argument under html applies the whole
// set to the document. Two things made ordinary HUD writes such a change:
//
//   1. `:empty` inside a :has() (minimap.ts lifted the minimap over `#tools:not(:empty)`): then replacing an element's
//      text (`textContent = ...`, which removes the text node and inserts a new one) changes `:empty` and counts.
//   2. `[style...]` inside a :has() (the same rule, `:not([style*="display: none"])`): then every inline style write on
//      the page (play-hud's `place`, the boost bar's width) counts.
//
// So this checks two things: no :has() argument in the page's or the kit's styles names `:empty` or the style attribute
// (the source), and the drive HUD's read-outs, written every frame while driving, change no child list and toggle no
// `hidden` over many frames of changing speed, gear, revs and drift (a stand-in DOM that counts). (`hidden` is named
// inside many of the page's :has() rules, so toggling it on DRIFT restyled other panels each time the car slid.)
//
//   node test/hud-mutations.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const engine = new URL('..', import.meta.url).pathname

// ── 1. The source: what no :has() argument may name, and why ──
const BANNED = [
  { re: /:empty\b/, why: 'replacing any text on the page (textContent) would restyle every :has() rule\'s subjects' },
  { re: /\[\s*style\b/, why: 'every inline style write on the page (el.style.x = ...) would restyle every :has() rule\'s subjects' },
]
const files = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.(ts|html|css)$/.test(name)) files.push(p)
  }
}
walk(join(engine, 'page'))
for (const name of readdirSync(join(engine, 'kit'))) if (name.endsWith('.css')) files.push(join(engine, 'kit', name))
/** Every `:has(` argument in a text, with its line, the parentheses balanced. */
const hasArgs = (text) => {
  const out = []
  for (let i = text.indexOf(':has('); i >= 0; i = text.indexOf(':has(', i + 5)) {
    let depth = 0, j = i + 4
    for (; j < text.length; j++) { if (text[j] === '(') depth++; else if (text[j] === ')' && --depth === 0) break }
    out.push({ line: text.slice(0, i).split('\n').length, arg: text.slice(i + 5, j) })
  }
  return out
}
let seen = 0
const bad = []
for (const f of files) {
  for (const { line, arg } of hasArgs(readFileSync(f, 'utf8'))) {
    seen++
    for (const b of BANNED) if (b.re.test(arg)) bad.push(`${relative(engine, f)}:${line} :has(${arg.slice(0, 80)}): ${b.why}`)
  }
}
check(seen > 50, `found the page's :has() rules (${seen} in ${files.length} files)`)
for (const b of bad) console.log(`       ${b}`)
check(bad.length === 0, `no :has() argument names :empty or the style attribute (${bad.length} do)`)

// ── 2. The drive HUD's read-outs: a stand-in DOM that counts child-list changes ──
const counts = { childList: 0, characterData: 0, hidden: 0 }
class Text {
  constructor(data) { this._data = data; this.parentNode = null }
  get data() { return this._data }
  set data(v) { this._data = String(v); counts.characterData++ }
  get nodeValue() { return this._data }
  set nodeValue(v) { this.data = v }
}
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.childNodes = []; this.className = attrs.class ?? ''; this._hidden = 'hidden' in attrs
    this.style = {}
    const el = this
    this.classList = { toggle(c, on) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); if (on ?? !s.has(c)) s.add(c); else s.delete(c); el.className = [...s].join(' ') }, contains: (c) => el.className.split(/\s+/).includes(c) }
  }
  get hidden() { return this._hidden }
  set hidden(v) { if (!!v !== this._hidden) counts.hidden++; this._hidden = !!v }
  get firstChild() { return this.childNodes[0] ?? null }
  get textContent() { return this.childNodes.map((n) => n instanceof Text ? n.data : n.textContent).join('') }
  set textContent(v) { counts.childList++; this.childNodes = [new Text(String(v))] }
  append(...nodes) { counts.childList++; this.childNodes.push(...nodes.map((n) => typeof n === 'string' ? new Text(n) : n)) }
  appendChild(n) { this.append(n); return n }
  replaceChildren(...nodes) { counts.childList++; this.childNodes = []; this.childNodes.push(...nodes) }
  set innerHTML(html) {
    counts.childList++
    // (A small parser for the markup the panel builds itself from: tags, a class and `hidden`, text.)
    const root = new El('root'), stack = [root]
    for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)(\w+)([^>]*)>|([^<]+)/g)) {
      const top = stack[stack.length - 1]
      if (text !== undefined) { top.childNodes.push(new Text(text)); continue }
      if (close) { stack.pop(); continue }
      const a = {}
      for (const [, k, v] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) a[k] = v ?? ''
      const el = new El(tag, a)
      top.childNodes.push(el)
      stack.push(el)
    }
    this.childNodes = root.childNodes
  }
  *walk() { for (const n of this.childNodes) if (n instanceof El) { yield n; yield* n.walk() } }
  querySelectorAll(sel) {
    // '.a' or '.a tag': all the panel asks.
    const [cls, tag] = sel.split(' ')
    const hosts = [...this.walk()].filter((e) => e.classList.contains(cls.slice(1)))
    return tag ? hosts.flatMap((h) => [...h.walk()].filter((e) => e.tagName === tag.toUpperCase())) : hosts
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
}
globalThis.Text ??= Text

const { driveReadout } = await import('../page/living.ts')
const panel = new El('div')
const { update } = driveReadout(panel)
const built = counts.childList
const FRAMES = 600
let lastKmh = 0, lastGear = 0
for (let i = 0; i < FRAMES; i++) {
  lastKmh = (i * 0.37) % 160; lastGear = i < 20 ? 0 : 1 + Math.min(5, Math.floor(lastKmh / 32))
  update(lastKmh, lastGear, 0.15 + (i % 50) / 60, i % 90 > 60, 1 - (i % 100) / 100, i % 120 > 100, 0)
}
const spd = panel.querySelector('.dh-spd'), gear = panel.querySelector('.dh-gear')
check(counts.characterData > 100, `${FRAMES} driving frames wrote the read-outs (${counts.characterData} text writes)`)
check(counts.childList - built === 0, `and changed no child list (${counts.childList - built}; want 0)`)
check(counts.hidden === 0, `and toggled no \`hidden\` while DRIFT came and went (${counts.hidden}; want 0)`)
check(spd.textContent === String(Math.round(lastKmh)) && gear.textContent === String(lastGear), `speed and gear read what was last written (${spd.textContent} km/h, gear ${gear.textContent})`)

console.log(failures.length ? `hud-mutations: ${failures.length} failed` : 'hud-mutations: ok')
process.exit(failures.length ? 1 : 0)
