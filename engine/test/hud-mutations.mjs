// Per-frame HUD writes must not make the browser restyle other panels (#974). A Chrome trace of a night chase on a ROG
// Ally showed every speed change restyling about sixty elements (weapon slots, the phone's buttons, every panel), 127 ms
// a second in Document::recalcStyle. The page holds rules like `html:has(...) #minimap`: Chromium keeps one invalidation
// set for every such rule on the page, and a change under html that any :has() argument could notice applies the whole
// set to the document. The traces showed three such changes made by ordinary HUD writes:
//
//   1. A replaced text node (`textContent = ...` removes the text node and inserts a new one): it counted with or without
//      `:empty` in a :has(). Writing a kept text node's `data` does not.
//   2. Any inline style write on the page (play-hud's `place`, the boost bar's width), because one :has() argument named
//      the style attribute (minimap.ts, `#tools:not([style*="display: none"])`).
//   3. A `hidden` toggle (DRIFT): `hidden` is named inside many of the page's :has() rules.
//   4. A class any of those arguments asks for, on any element: the rev bars' `on` was `html:has(#entry-title.on)`'s, and
//      each bar that lit restyled the whole HUD, 2 ms, some 90 times in a minute's drive (#2590).
//
// So this checks: no :has() argument in the page's or the kit's styles names the style attribute, or `:empty` (a
// precaution: that minimap rule named it too, and with it every text change under html is one a :has() could notice);
// and the drive HUD's read-outs, written every frame while driving, change no child list and toggle no `hidden` over
// many frames of changing speed, gear, revs and drift, and put on or take off no class that a :has() argument anchored at
// html or body names (a stand-in DOM that counts). And no rule animates a property it
// sets !important: such an animation never shows and restyles its element every frame (the minimap's wanted ring).
//
//   node test/hud-mutations.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const engine = new URL('..', import.meta.url).pathname

// ── 1. The source: what no :has() argument may name, and why ──
const BANNED = [
  { re: /:empty\b/, why: 'a precaution: every text change under html would be one a :has() could notice, restyling every :has() rule\'s subjects' },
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
    // (The compound it stands on: back to the last space, comma or brace outside parentheses.)
    let k = i, deep = 0
    for (; k > 0; k--) { const c = text[k - 1]; if (c === ')') deep++; else if (c === '(') { if (!deep) break; deep-- } else if (!deep && /[\s,{}>]/.test(c)) break }
    out.push({ line: text.slice(0, i).split('\n').length, arg: text.slice(i + 5, j), root: /^(?:html|:root|body)\b/.test(text.slice(k, i)) || /(?:html|:root|body)[^\s,{}]*:(?:not|where|is)\($/.test(text.slice(0, k)) })
  }
  return out
}
let seen = 0
const bad = []
/** The classes a :has() on html or body asks for. */
const asked = new Set()
for (const f of files) {
  const text = readFileSync(f, 'utf8')
  for (const { line, arg, root } of hasArgs(text)) {
    seen++
    if (root) for (const [, name] of arg.matchAll(/\.([a-z_][\w-]*)/gi)) asked.add(name)
    for (const b of BANNED) if (b.re.test(arg)) bad.push(`${relative(engine, f)}:${line} :has(${arg.slice(0, 80)}): ${b.why}`)
  }
}
check(seen > 50, `found the page's :has() rules (${seen} in ${files.length} files)`)
for (const b of bad) console.log(`       ${b}`)
check(bad.length === 0, `no :has() argument names :empty or the style attribute (${bad.length} do)`)

// ── 1b. No animation that can never show ──
// An !important declaration outranks any animation of the same property, so a rule that sets a property !important
// and runs an animation of it animates nothing that can be seen, and still restyles its element every frame
// (`#minimap.police-wanted`'s siren ring did, #974).
const blocks = (text) => {
  const out = []
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    let depth = 0, j = i
    for (; j < text.length; j++) { if (text[j] === '{') depth++; else if (text[j] === '}' && --depth === 0) break }
    out.push({ head: text.slice(text.lastIndexOf('}', i) + 1, i).trim(), body: text.slice(i + 1, j), line: text.slice(0, i).split('\n').length })
  }
  return out
}
const dead = []
for (const f of files) {
  const text = readFileSync(f, 'utf8')
  if (!text.includes('@keyframes')) continue
  const all = blocks(text)
  const frames = new Map(all.filter((b) => b.head.startsWith('@keyframes')).map((b) => [b.head.split(/\s+/)[1], new Set([...b.body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]))]))
  for (const b of all) {
    if (b.body.includes('{')) continue
    const important = new Set([...b.body.matchAll(/([a-z-]+)\s*:[^;{}]*!important/g)].map((m) => m[1]))
    for (const [, name] of b.body.matchAll(/animation(?:-name)?\s*:\s*([\w-]+)/g)) {
      for (const prop of frames.get(name) ?? []) if (important.has(prop)) dead.push(`${relative(engine, f)}:${b.line} ${b.head.slice(0, 60)}: animates ${prop} (${name}) over its own !important ${prop}`)
    }
  }
}
for (const d of dead) console.log(`       ${d}`)
check(dead.length === 0, `no rule animates a property it sets !important (${dead.length} do)`)

// ── 2. The drive HUD's read-outs: a stand-in DOM that counts child-list changes ──
const counts = { childList: 0, characterData: 0, hidden: 0, asked: new Map(), revs: 0 }
class Text {
  constructor(data) { this._data = data; this.parentNode = null }
  get data() { return this._data }
  set data(v) { this._data = String(v); counts.characterData++ }
  get nodeValue() { return this._data }
  set nodeValue(v) { this.data = v }
}
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.childNodes = []; this._class = attrs.class ?? ''; this._hidden = 'hidden' in attrs
    this.style = {}
    this.dataset = new Proxy({}, { set(data, k, v) { if (k === 'rev') counts.revs++; data[k] = String(v); return true } })
    const el = this
    this.classList = { toggle(c, on) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); if (on ?? !s.has(c)) s.add(c); else s.delete(c); el.className = [...s].join(' ') }, contains: (c) => el.className.split(/\s+/).includes(c) }
  }
  get className() { return this._class }
  set className(v) {
    const was = new Set(this._class.split(/\s+/)), is = new Set(String(v).split(/\s+/))
    for (const c of asked) if (was.has(c) !== is.has(c)) counts.asked.set(c, (counts.asked.get(c) ?? 0) + 1)
    this._class = String(v)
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
const kept = new Map([['vw.speedUnit', 'kmh']]), events = new EventTarget()
const { update } = driveReadout(panel, { storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) } }, events })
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
check(asked.has('on') && asked.size > 5, `found the classes the page's html:has() rules ask for (${asked.size}: ${[...asked].slice(0, 8).join(', ')}, …)`)
check(counts.revs > 100 && counts.asked.size === 0, `the rev bars lit and went out (${counts.revs} writes) and no class one of those rules asks for came or went${counts.asked.size ? ` (${[...counts.asked].map(([c, n]) => `.${c} ${n} times`).join(', ')})` : ''}`)
check(spd.textContent === String(Math.round(lastKmh)) && gear.textContent === String(lastGear), `speed and gear read what was last written (${spd.textContent} km/h, gear ${gear.textContent})`)

// ── 3. Settings' Speed units and Show speedometer, changed while driving (#1331) ──
{
  const { HUD_PREFS_EVENT } = await import('../page/hud-shell.ts')
  const unit = panel.querySelector('.dh-unit'), parts = ['.dh-spd', '.dh-unit', '.dh-gear', '.dh-rpm'].map((s) => panel.querySelector(s))
  const change = (key, value) => { kept.set(key, value); events.dispatchEvent(new Event(HUD_PREFS_EVENT)) }
  update(100, 3, 0.5, false)
  check(spd.textContent === '100' && unit.textContent === 'KM/H', `saved KM/H: 100 km/h reads ${spd.textContent} ${unit.textContent}`)
  change('vw.speedUnit', 'mph')
  check(spd.textContent === '62' && unit.textContent === 'MPH', `MPH chosen: it reads ${spd.textContent} ${unit.textContent} with no frame driven since`)
  update(160, 4, 0.5, false)
  check(spd.textContent === '99', `and the next frame is in MPH too (160 km/h reads ${spd.textContent})`)
  change('vw.showSpeedo', 'false')
  check(parts.every((p) => p.style.display === 'none'), 'Show speedometer off: speed, unit, gear and revs are put away')
  change('vw.showSpeedo', 'true')
  check(parts.every((p) => p.style.display === ''), 'and on again: they are back')
  check(counts.childList - built === 0 && counts.hidden === 0, 'with no child list changed and no `hidden` toggled')
}

// ── 4. Viewport units inside the zoomed HUD (#1184) ──
// On a desk the HUD's roots take `zoom: var(--hud-scale)`, and inside a zoomed element vw and vh are zoomed too: a
// panel held to `100dvh - 24px` came out 1.35 times the window's height in a short window at 135% UI scale (CodeRabbit
// on #1195). So in the styles of what the HUD roots hold, a viewport length is divided by the scale where it is used.
{
  const VIEWPORT = /(?<![\w.-])\d+(?:\.\d+)?(?:vw|vh|dvh|svh|lvh|vmin|vmax)\b(?!\s*\/\s*var\(--hud-scale)/
  const loose = []
  for (const f of ['page/realm-ui.ts', 'page/play-hud.ts', 'page/phone.ts', '../games/voxels-world/src/police-ui.ts', 'page/hud.ts', 'page/social.ts', 'page/walkin-interiors.ts']) {
    const lines = readFileSync(join(engine, f), 'utf8').split('\n')
    lines.forEach((l, i) => {
      const t = l.trim()
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || !/^[\w-]+\s*:\s|[{;]\s*[\w-]+\s*:\s/.test(t)) return
      if (/\b(const|let|return)\b|=>|innerHeight|innerWidth/.test(t)) return
      if (VIEWPORT.test(l)) loose.push(`${f}:${i + 1}`)
    })
  }
  check(!loose.length, `no HUD style uses a viewport length without dividing it by --hud-scale${loose.length ? ` (${loose.slice(0, 6).join(', ')})` : ''}`)
}

console.log(failures.length ? `hud-mutations: ${failures.length} failed` : 'hud-mutations: ok')
process.exit(failures.length ? 1 : 0)
