// The v1 desktop driving HUD (#1332), headless: no browser, no GPU. What it holds:
//
//   1. The tachometer's numbers: 0 to 9 ×1000 r/min, redline from 7.5, needle and N2O arc math.
//   2. The read-out as living.ts drives it, on a stand-in DOM: MPH unless KM/H was chosen, both live; Show speedometer
//      puts the whole dial away and back; needle and arc are written only when they change, with no child list changed;
//      an electric car's revs sweep the same dial without a jump or a different layout.
//   3. At rest the top corners are clear on a desk, and by touch nothing of it applies (#1333). Health shows on damage.
//   4. The stunt combo is a `slot:event` banner in the same strip as a mission's notice, on the player's page too (the
//      strip was only ever styled on the workshop's page), and the two do not stand on each other.
//   5. The minimap and the dial together leave more than 95% of the picture, and the radio's strip clears the dial.
//
// What only a browser can say (how it looks, what really shows) is sf-hud.mjs, hud-ui.mjs and a driving capture.
//
//   node test/driving-hud.mjs
import { spawnSync } from 'node:child_process'
import { readPlayHud } from './lib/page-source.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HARDWARE_BUILD_EVENT } from '../kit/src/core/hardware-theme.js'

let passed = 0
const failures = []
const check = (what, fn) => {
  try { fn(); passed++; console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}\n       ${e.message.split('\n').join('\n       ')}`) }
}
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

// ── A stand-in DOM that counts what a frame writes ──
const counts = { childList: 0, transform: 0, offset: 0, cls: 0, revs: 0 }
class Text {
  constructor(data) { this.data = String(data) }
  get textContent() { return this.data }
}
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.childNodes = []; this.cls = attrs.class ?? ''; this.hidden = 'hidden' in attrs
    this.attrs = new Map(Object.entries(attrs))
    this.dataset = new Proxy({}, { set: (o, k, v) => { if (k === 'rev') counts.revs++; o[k] = String(v); return true } })
    const kept = {}
    this.style = new Proxy(kept, { set: (o, k, v) => { if (k === 'transform') counts.transform++; if (k === 'strokeDashoffset') counts.offset++; o[k] = v; return true } })
    const el = this
    const set = () => new Set(el.className.split(/\s+/).filter(Boolean))
    this.classList = {
      add: (...cs) => { const s = set(); for (const c of cs) s.add(c); el.className = [...s].join(' ') },
      remove: (...cs) => { const s = set(); for (const c of cs) s.delete(c); el.className = [...s].join(' ') },
      toggle: (c, on) => { const s = set(); if (on ?? !s.has(c)) s.add(c); else s.delete(c); el.className = [...s].join(' ') },
      contains: (c) => set().has(c),
    }
  }
  get className() { return this.cls }
  set className(v) { counts.cls++; this.cls = String(v) }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  removeAttribute(k) { this.attrs.delete(k); if (k === 'data-state') delete this.dataset.state }
  get firstChild() { return this.childNodes[0] ?? null }
  get textContent() { return this.childNodes.map((n) => n.textContent).join('') }
  set textContent(v) { counts.childList++; this.childNodes = [new Text(v)] }
  append(...nodes) { counts.childList++; this.childNodes.push(...nodes) }
  appendChild(n) { this.append(n); return n }
  replaceChildren(...nodes) { counts.childList++; this.childNodes = [...nodes] }
  remove() {}
  set innerHTML(html) {
    counts.childList++
    const root = new El('root'), stack = [root]
    for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)(\w+)([^>]*)>|([^<]+)/g)) {
      const top = stack[stack.length - 1]
      if (text !== undefined) { top.childNodes.push(new Text(text)); continue }
      if (close) { stack.pop(); continue }
      const a = {}
      for (const [, k, v] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) a[k] = v ?? ''
      const el = new El(tag, a)
      if (a.style?.includes('display:none')) el.style.display = 'none'
      top.childNodes.push(el)
      stack.push(el)
    }
    assert.equal(stack.length, 1, 'every tag in the panel\'s markup is closed')
    this.childNodes = root.childNodes
  }
  *walk() { for (const n of this.childNodes) if (n instanceof El) { yield n; yield* n.walk() } }
  querySelectorAll(sel) {
    const [cls, tag] = sel.split(' ')
    const hosts = [...this.walk()].filter((e) => e.classList.contains(cls.slice(1)))
    return tag ? hosts.flatMap((h) => [...h.walk()].filter((e) => e.tagName === tag.toUpperCase())) : hosts
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
}
const bus = new EventTarget()
globalThis.addEventListener = bus.addEventListener.bind(bus)
globalThis.removeEventListener = bus.removeEventListener.bind(bus)
globalThis.dispatchEvent = bus.dispatchEvent.bind(bus)
globalThis.document = { createElement: (tag) => new El(tag), createTextNode: (data) => new Text(data), getElementById: () => null }

const { BAY, LIMITER_DIP_DEG, N2O_FROM_DEG, N2O_SEGMENTS, N2O_TO_DEG, R_BEZEL, R_FACE, R_OUTER, TACH_CAUTION, TACH_DEG_PER_K, TACH_LIMITER, TACH_MAX, TACH_REDLINE, TACH_ZERO_DEG, atShiftPoint, n2oOffset, needleAt, needleStep, tachAngle, tachBoost, tachFace, tachNeedle, tachTarget } = await import('../page/tachometer.ts')
const { driveReadout } = await import('../page/living.ts')
const { applyHudEnclosure, computeCoverage, createHealthVisibility, EVENT_BANNER_SLOT, HUD_EDGE_PX, HUD_ENCLOSURES, HUD_PREFS_EVENT, hudEnclosure, hudScaleFor, saveShowSpeedo, saveSpeedUnit } = await import('../page/hud-shell.ts')
const { stunts } = await import('../page/stunts.ts')

console.log('\n1. the tachometer\'s numbers')
check('the dial runs 0 to 9 thousand with the redline from 7.5', () => {
  assert.equal(TACH_MAX, 9)
  assert.equal(TACH_REDLINE, 7.5)
  const face = tachFace()
  assert.deepEqual([...face.matchAll(/class="tc-num[^"]*"[^>]*>(\d)</g)].map((m) => Number(m[1])), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual([...face.matchAll(/class="tc-num red"[^>]*>(\d)</g)].map((m) => Number(m[1])), [8, 9], 'only 8 and 9 are in the red')
  assert.match(face, /class="tc-red"/)
  assert.match(face, /×1000 r\/min/)
  assert.match(tachBoost(), />N<tspan class="tc-sub"[^>]*>2<\/tspan><tspan[^>]*>O<\/tspan></, 'N₂O, its 2 set low')
})
check('the needle: 0 at the foot, clockwise to 9, clamped, half-degree steps, bad revs read as none', () => {
  assert.equal(tachAngle(0), 180)
  assert.equal(tachAngle(1), 423)
  assert.equal(tachAngle(TACH_REDLINE / TACH_MAX), 382.5, 'the redline starts just past twelve')
  assert.equal(tachAngle(7), 423)
  assert.equal(tachAngle(-1), 180)
  assert.equal(tachAngle(Number.NaN), 180)
  for (let r = 0; r <= 1; r += 0.013) assert.equal((tachAngle(r) * 2) % 1, 0)
})
check('the N2O arc: full is no offset, empty the whole length, over the upper left rim', () => {
  assert.equal(n2oOffset(1), 0)
  assert.equal(n2oOffset(0), 100)
  assert.equal(n2oOffset(0.25), 75)
  assert.equal(n2oOffset(2), 0)
  assert.equal(n2oOffset(Number.NaN), 100)
  assert.equal(N2O_FROM_DEG, 255, 'from half past eight')
  assert.equal(N2O_TO_DEG, 405, 'over twelve to half past one')
})

console.log('\n2. the read-out as a drive writes it')
const kept = new Map()
const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) }, removeItem: (k) => { kept.delete(k) } }
const panel = new El('div')
const { update } = driveReadout(panel, { storage, events: bus, still: () => true })
const part = (sel) => panel.querySelector(sel)
const [spd, unit, gear, needle, n2o] = ['.dh-spd', '.dh-unit', '.dh-gear', '.dh-needle', '.dh-n2o'].map(part)
const nodes = [...panel.walk()].length
check('MPH is what a new player reads', () => {
  update(100, 3, 0.5, false)
  assert.equal(`${spd.textContent} ${unit.textContent} ${gear.textContent}`, '62 MPH 3')
})
check('KM/H and back, live, with no frame driven since', () => {
  saveSpeedUnit('kmh', storage)
  assert.equal(`${spd.textContent} ${unit.textContent}`, '100 KM/H')
  saveSpeedUnit('mph', storage)
  assert.equal(`${spd.textContent} ${unit.textContent}`, '62 MPH')
})
check('Show speedometer off puts the whole dial away at once, and on brings it back', () => {
  saveShowSpeedo(false, storage)
  assert.ok(panel.classList.contains('speedo-off'))
  for (const sel of ['.dh-spd', '.dh-unit', '.dh-gear', '.dh-rpm']) assert.equal(part(sel).style.display, 'none', sel)
  saveShowSpeedo(true, storage)
  assert.ok(!panel.classList.contains('speedo-off'))
  for (const sel of ['.dh-spd', '.dh-unit', '.dh-gear', '.dh-rpm']) assert.equal(part(sel).style.display, '', sel)
  assert.match(read('page/index.html'), /\[data-panel="drive-hud"\]\.speedo-off \.dh-dial \{ display: none; \}/)
  assert.equal(HUD_PREFS_EVENT, 'vw-hud-prefs')
})
check('needle, arc and gear follow the car: R, N, 1 to 6; boost drains and refills; a burnout\'s charge is amber', () => {
  for (const [g, said] of [[-1, 'R'], [0, 'N'], [1, '1'], [6, '6']]) { update(10, g, 0.4, false); assert.equal(gear.textContent, said) }
  update(120, 5, 0.9, false, 0.4, true)
  assert.equal(needle.style.transform, `rotate(${tachAngle(0.9)}deg)`)
  assert.equal(n2o.style.strokeDashoffset, '60')
  assert.ok(panel.classList.contains('boost'))
  update(120, 5, 0.9, false, 1, false)
  assert.equal(n2o.style.strokeDashoffset, '0')
  assert.ok(!panel.classList.contains('boost'))
  update(0, 1, 0.9, false, 1, false, 0.5)
  assert.equal(n2o.style.strokeDashoffset, '50')
  assert.ok(panel.classList.contains('burn'))
  update(0, 1, 0.9, false, 1, false, 0)
  assert.ok(!panel.classList.contains('burn'))
})
check('a steady frame writes nothing, and no frame changes a child list', () => {
  update(90, 4, 0.61, false, 0.8)
  const before = { ...counts }
  for (let i = 0; i < 120; i++) update(90, 4, 0.61, false, 0.8)
  assert.deepEqual(counts, before)
  for (let i = 0; i < 600; i++) update(i % 160, 1 + (i % 6), (i % 100) / 100, i % 90 > 60, (i % 50) / 50, i % 120 > 100)
  assert.equal(counts.childList, before.childList)
})
check('a small change in revs rewrites only the touch bars that change, not all twelve (review of #1387)', () => {
  update(60, 3, 0.5, false)
  const before = { ...counts }
  update(60, 3, 0.53, false)
  const wrote = counts.revs - before.revs
  assert.ok(wrote >= 1 && wrote <= 2, `${wrote} writes for one more bar lit`)
  assert.equal(counts.cls, before.cls, 'and no class: html:has() rules ask for classes, and the whole HUD is restyled (#2590)')
})
check('with reduced motion the needle is where the revs are at once (the spring is section 7)', () => {
  update(50, 2, 0.37, false)
  assert.equal(needle.style.transform, `rotate(${tachAngle(0.37)}deg)`)
})
check('an electric car sweeps the same dial smoothly: one gear, revs with speed, no jump and no other layout', () => {
  // living.ts runs a motor's revs as one continuous rise with speed; the dial takes them as they are.
  const angles = []
  for (let i = 0; i <= 240; i++) { const r = 0.08 + 0.88 * (i / 240); update(i, 1, r, false); angles.push(tachAngle(r)); assert.equal(needle.style.transform, `rotate(${angles[i]}deg)`) }
  for (let i = 1; i < angles.length; i++) assert.ok(angles[i] >= angles[i - 1] && angles[i] - angles[i - 1] <= 1.5, `step ${i}: ${angles[i - 1]} to ${angles[i]}`)
  assert.equal([...panel.walk()].length, nodes)
})

console.log('\n3. the top corners at rest, on a desk')
const html = read('page/index.html')
const play = readPlayHud()
/** The bodies of every `@media (pointer: fine) { … }` block (and of the instrument's, which touch shares, #1333), and the text outside them. */
const splitFine = (css) => {
  const inside = []
  let outside = '', from = 0
  for (const m of css.matchAll(/@media \(pointer: fine\)(?:, \(pointer: coarse\))? \{/g)) {
    if (m.index < from) continue
    let depth = 1, j = m.index + m[0].length
    for (; j < css.length && depth; j++) { if (css[j] === '{') depth++; else if (css[j] === '}') depth-- }
    outside += css.slice(from, m.index)
    inside.push(css.slice(m.index + m[0].length, j - 1))
    from = j
  }
  return { inside: inside.join('\n'), outside: outside + css.slice(from) }
}
const playCss = splitFine(play)
const gone = ['html[data-hud].driving #card', 'html[data-hud].driving #lobby-tag', 'html[data-hud].driving #realm:not(.open) > .fold', 'html[data-hud].driving [data-panel="phone-trigger"]']
check('the car\'s card, a server\'s tag, the gear and the phone\'s key are put away while driving', () => {
  const rule = [...playCss.inside.matchAll(/([^{}]+)\{ display: none !important; \}/g)].map((m) => m[1]).find((sel) => sel.includes(gone[0]))
  assert.ok(rule, 'no rule hides them')
  for (const sel of gone) assert.ok(rule.includes(sel), `still shown: ${sel}`)
})
check('by touch they stay: none of that is outside pointer: fine (#1333)', () => {
  for (const sel of gone) assert.ok(!playCss.outside.includes(sel), `${sel} applies to every pointer`)
})
check('the stars stand in the top right corner itself, in Vermilion', () => {
  assert.match(playCss.inside, /html\[data-hud\]\.riding\.driving[^{]*\.police-hud \.ph-wanted \{ top: var\(--vx-hud-edge-top, 9px\); right: var\(--vx-hud-edge-right, 9px\); \}/)
  assert.match(read('../games/voxels-world/src/police-ui.ts'), /\.police-hud \.ph-star\.on \{\s*fill: var\(--vx-vermilion/)
})
check('health: nothing at full, there on a hit, gone 10 s after it unless below half (#1378)', () => {
  const h = createHealthVisibility()
  assert.equal(h.update(100, 100, 0), false)
  assert.equal(h.update(70, 100, 1000), true)
  assert.equal(h.update(80, 100, 10_999), true)
  assert.equal(h.update(80, 100, 11_001), false, 'damaged but above half, 10 s on: the world is clear again')
  assert.equal(h.update(30, 100, 20_000), true)
  assert.equal(h.update(30, 100, 60_000), true, 'below half it stays')
  assert.match(read('../games/voxels-world/src/police-ui.ts'), /healthShown\.update\(snap\.health, snap\.maxHealth, now\)/)
})
check('health: a smaller maximum is no hit, a restore to full hides it, one fading flash is one hit (review of #1387)', () => {
  const h = createHealthVisibility()
  h.update(100, 100, 0)
  assert.equal(h.update(80, 80, 100), false, '100 of 100, then 80 of 80: still full')
  assert.equal(h.update(55, 80, 200), true, 'a drop in the share is a hit')
  assert.equal(h.update(80, 80, 1000), false, 'respawned to full: the last life\'s hit is gone')
  assert.equal(h.update(20, 80, 2000), true)
  assert.equal(h.update(80, 80, 2500), false, 'a restore from below half too')
  const g = createHealthVisibility()
  g.update(100, 100, 0)
  assert.equal(g.update(75, 100, 1000), true)
  assert.equal(g.update(75, 100, 10_999), true)
  assert.equal(g.update(75, 100, 11_001), false, 'one 25 HP hit: gone 10 s after it')
  const police = read('../games/voxels-world/src/police-ui.ts')
  assert.match(police, /if \(v\.hitFlash > lastFlash \+ 0\.02\) healthShown\.hurt\(now\)\n\s*lastFlash = v\.hitFlash/, 'only the flash rising is a hit, not each frame it fades over')
})
check('the health LEDs stay Signal Emerald at every level: only the + glyph takes the warning tones', () => {
  for (const src of [read('../games/voxels-world/src/police-ui.ts'), read('page/play-hud/play-hud.css'), html]) assert.doesNotMatch(src, /data-tone="(warn|low)"\][^{]*\.ph-health-seg/)
})

console.log('\n4. the stunt combo in the event banner')
check('the combo is a slot:event banner in the stunt tone, with its words, score and timer written in place', () => {
  const made = []
  const car = { id: 1, controls: 'drive', motor: { feet: [0, 1, 2, 3] }, state: null }
  const alive = { riding: car, struck: [], where: () => ({ at: [0, 10, 0], rot: [0, 0, 0, 1], front: [1, 0, 0] }), telemetry: { kmh: 112, slip: 0, drifting: false } }
  const s = stunts({ alive, hud: { panel: () => { const p = new El('div'); made.push(p); return p }, notice() {} } })
  const banner = made[0]
  assert.equal(banner.dataset.slot, EVENT_BANNER_SLOT)
  assert.equal(banner.dataset.tone, 'stunt')
  const built = counts.childList
  s.frame(0.016)
  assert.equal(s.nearMiss({ kmh: 112 }), true)
  assert.equal(banner.dataset.state, undefined, 'one small trick is counted and not announced (#2591)')
  for (let trick = 0; trick < 3; trick++) { for (let i = 0; i < 30; i++) s.frame(0.016); assert.equal(s.nearMiss({ kmh: 112 }), true) }
  assert.equal(banner.dataset.state, 'active')
  assert.match(banner.querySelector('.st-label').textContent, /^[A-Z][a-z ]+$/, 'a trick is said, not shouted')
  assert.match(banner.querySelector('.st-score').textContent, /^[\d,]+$/)
  assert.match(banner.querySelector('.st-bar i').style.transform, /^scaleX\(/)
  assert.equal(counts.childList, built, 'showing a combo changed a child list')
  s.destroy()
})
const fine = splitFine(html).inside
const ruleOf = (selector) => {
  const at = fine.indexOf(`${selector} {`)
  assert.ok(at >= 0, `no rule for ${selector} under pointer: fine`)
  return fine.slice(fine.indexOf('{', at) + 1, fine.indexOf('}', at))
}
// Each rule under pointer: fine, with its selector list split at the commas outside `:is(a, b)`, and one that ends a selector written out.
const split = (list) => list.split(/,(?![^(]*\))/).map((s) => s.trim().replace(/\s+/g, ' '))
const fineRules = [...fine.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, list, body]) => ({
  body,
  selectors: split(list).flatMap((s) => {
    const is = /^(.* ):is\(([^()]*)\)$/.exec(s)
    return is ? split(is[2]).map((each) => is[1] + each) : [s]
  }),
}))
check('a mission\'s notice is the chamfered strip on the player\'s page too, not only the workshop\'s', () => {
  // (html.plain is the player's page: main/camera.ts. A rule behind :not(.plain) alone never reaches a player.)
  const strip = fineRules.filter((r) => /clip-path:\s*polygon\(/.test(r.body))
  assert.ok(strip.some((r) => ['html #notices p', 'html:not(.plain) #notices p'].every((s) => r.selectors.includes(s))), 'no one chamfered rule covers both pages')
})
check('the combo is the same strip: the same glass and chamfer, as wide as its words, with a hairline timer', () => {
  const notice = ruleOf('html:not(.plain) #notices p'), combo = ruleOf('html [data-panel="stunts"]')
  for (const prop of ['background', 'backdrop-filter', 'clip-path']) {
    const value = (body) => new RegExp(`(?:^|[;{\\s])${prop}:\\s*([^;]+);`).exec(body)?.[1].trim()
    assert.ok(value(notice), `the notice has no ${prop}`)
    assert.equal(value(combo), value(notice), prop)
  }
  assert.match(combo, /width:\s*max-content/)
  assert.match(combo, /text-transform:\s*none/)
  assert.match(ruleOf('html [data-panel="stunts"] .st-bar > i'), /--vx-hw-ink-dim/)
  // A run that is lost is said in the strip's own quiet ink: no alarm colour, no points struck through (#2591).
  assert.match(ruleOf('html [data-panel="stunts"][data-state="busted"] :is(.st-label, .st-score)'), /--vx-hw-ink-dim/)
  assert.doesNotMatch(html, /data-panel="stunts"\][^}]*line-through/)
})
check('the multiplier is bright at every tier: a tier\'s dark ink goes with its chip', () => {
  // (The touch tier rules set dark text for a bright chip and outrank the strip's colour: the desk rule that takes the
  // chip away has to set the ink too, or ×2 to ×4 are dark on smoked glass.)
  const body = ruleOf('html [data-panel="stunts"] .st-mult[data-tier]')
  assert.match(body, /background:\s*none/)
  assert.match(body, /(?:^|;)\s*color:\s*var\(--vx-hw-ink,/)
})
check('opal with Reduced Transparency: the solid notices are light enough for opal\'s dark inks (4.5:1)', () => {
  const solid = fineRules.filter((r) => r.selectors.includes('html[data-vx-solid="1"][data-vx-finish="opal"] #notices p'))
  assert.equal(solid.length, 1, 'one rule sets opal\'s solid notices')
  const back = /background:\s*(#[0-9a-f]{6})/i.exec(solid[0].body)?.[1]
  assert.ok(back, 'no solid background')
  const kit = read('kit/css/hardware-v2.css')
  const opal = kit.slice(0, kit.indexOf('--vx-hw-stunt-ink: #086b4a') + 40)
  const last = (name) => [...opal.matchAll(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'gi'))].at(-1)?.[1]
  const light = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
  for (const name of ['--vx-hw-ink', '--vx-hw-stunt-ink', '--vx-hw-accent-ink']) {
    const ink = last(name)
    assert.ok(ink, `opal has no ${name}`)
    const [hi, lo] = [light(back), light(ink)].sort((a, b) => b - a)
    const ratio = (hi + 0.05) / (lo + 0.05)
    assert.ok(ratio >= 4.5, `${name} ${ink} on ${back} is ${ratio.toFixed(2)}:1`)
  }
  // The combo is smoked glass with light words in every finish (#2437, ui-gates.mjs): no light plate of its own is left.
  assert.doesNotMatch(read('page/index.html'), /data-vx-finish="opal"\][^{]*data-panel="stunts"/)
})
check('a notice is told to stand clear under the combo while both are up', () => {
  // (hud.ts moves a live notice below any `data-hud-clear` panel; page-anomaly-clusters.mjs measures it in a browser.)
  assert.match(read('page/stunts.ts'), /panel\.dataset\.hudClear = ''/)
  assert.match(read('page/hud.ts'), /data-hud-clear/)
})

console.log('\n5. what is left of the picture')
const size = Number(/--dh-size:\s*(\d+)px/.exec(html)?.[1])
const map = read('page/minimap/minimap.css') + read('page/minimap/system.ts')
const mapW = Number(/--mm-w:\s*min\((\d+)px/.exec(map)?.[1]), head = Number(/--mm-head-h:\s*(\d{2,})px/.exec(map)?.[1])
for (const [w, h] of [[1280, 720], [1920, 1080], [2560, 1440]]) {
  check(`${w} x ${h}: the minimap and the tachometer leave more than 95%`, () => {
    assert.ok(size > 0 && mapW > 0 && head > 0, `sizes not found (${size}, ${mapW}, ${head})`)
    const k = hudScaleFor(w, h, 1, true), edge = HUD_EDGE_PX * k
    const boxes = [
      { left: edge, right: edge + mapW * k, top: h - edge - (mapW / 2 + head) * k, bottom: h - edge },
      { left: w - edge - size * k, right: w - edge, top: h - edge - size * k, bottom: h - edge },
    ]
    const covered = computeCoverage(boxes, w, h)
    assert.ok(covered < 0.05, `${(covered * 100).toFixed(2)}% covered`)
  })
}
check('the tachometer is round, reads from a sofa (at least a seventh of 1080p) and stands snug in the corner', () => {
  const part = (size * hudScaleFor(1920, 1080, 1, true)) / 1080
  assert.ok(part >= 1 / 7 && part <= 1 / 4, `${(part * 100).toFixed(1)}% of the height`)
  assert.match(fine, /\[data-panel="drive-hud"\] \{ --dh-size: \d+px; right: var\(--vx-hud-edge-right, 9px\); bottom: var\(--vx-hud-edge-bottom, 9px\);/)
})
check('the radio\'s strip and player stand clear above the dial', () => {
  for (const panel of ['radio-toast', 'radio-yt']) {
    const up = Number(new RegExp(`html\\.driving \\[data-panel="${panel}"\\] \\{ bottom: calc\\(var\\(--vx-hud-edge-bottom, 9px\\) \\+ (\\d+)px\\)`).exec(fine)?.[1])
    assert.ok(up > size, `${panel} at ${up}px, the dial is ${size}px`)
  }
})

console.log('\n6. the handset, long notices and the dial\'s small print (the Wave 7A-2 GPU findings)')
const phoneCss = read('page/phone.ts')
const dialBottom = 9 // --vx-hud-edge
for (const [w, h] of [[1280, 720], [1600, 900], [1920, 1080]]) {
  check(`${w} x ${h}: the open handset ends above the tachometer, on the screen and at least 530 px tall`, () => {
    const k = hudScaleFor(w, h, 1, true)
    const up = Number(/html\.riding\.driving \[data-panel="phone"\]\.form-desk \{\s*bottom: max\((\d+)px/.exec(phoneCss)?.[1])
    const cap = /html\.riding\.driving \[data-panel="phone"\]\.form-desk \.ph-chassis \{\s*height: min\((\d+)px,.*?- var\(--ph-keyboard, 0px\)\) - (\d+)px\)\);/.exec(phoneCss)
    assert.ok(up && cap, 'the driving handset\'s rules')
    const tall = Math.min(Number(cap[1]), h / k - up - Number(cap[2])) * k
    const bottom = h - up * k, top = bottom - tall, dialTop = h - (dialBottom + size) * k
    assert.ok(bottom <= dialTop - 15 * k + 0.01, `phone bottom ${bottom.toFixed(1)}, tachometer top ${dialTop.toFixed(1)}`)
    assert.ok(top >= 20 - 0.01 && tall >= 530, `phone from ${top.toFixed(1)}, ${tall.toFixed(1)} tall`)
  })
}
check('in a window too short for that the handset stands beside the dial', () => {
  const right = Number(/@media \(max-height: 690px\) and \(min-width: 521px\) \{\s*html\.riding\.driving \[data-panel="phone"\]\.form-desk \{\s*right: max\((\d+)px/.exec(phoneCss)?.[1])
  assert.ok(right >= dialBottom + size + 15, `right ${right}px, the dial reaches ${dialBottom + size}px in`)
})
check('the wanted stars step out from under the open handset, below a two-line notice', () => {
  const stars = /html\.riding\.driving\.phone-open\[data-phone-form="desk"\] \.police-hud \.ph-wanted \{\s*top: (\d+)px !important;\s*right: max\((\d+)px/.exec(phoneCss)
  assert.ok(stars, 'no rule moves them')
  const wide = Number(/\.ph-chassis \{[^}]*?width: min\((\d+)px/.exec(phoneCss)?.[1])
  const edge = Number(/\n  right: max\((\d+)px, calc\(env\(safe-area-inset-right, 0px\) \+ 18px\)\);/.exec(phoneCss)?.[1])
  assert.ok(Number(stars[2]) >= edge + wide + 8, `stars end ${stars[2]}px in, the handset reaches ${edge + wide}px`)
  // Two notices of two lines each from 20 px down end at 104.
  assert.ok(Number(stars[1]) >= 104, `top ${stars[1]}`)
  const short = /@media \(max-height: 690px\) and \(min-width: 521px\) \{[\s\S]*?\.ph-wanted \{\s*right: max\((\d+)px/.exec(phoneCss)
  assert.ok(Number(short?.[1]) >= dialBottom + size + 15 + wide, 'beside the dial the handset reaches further in')
})
check('a long desk notice widens to 560 px and wraps to a second line; it is not cut at one', () => {
  assert.match(fine, /html #notices, html:not\(\.plain\) #notices \{ width: max-content; max-width: min\(560px, 56vw\);/)
  const p = ruleOf('html:not(.plain) #notices p')
  assert.doesNotMatch(p, /white-space:\s*nowrap/)
  assert.doesNotMatch(p, /(?:^|[;\s])height:/, 'a fixed height would hide the second line')
  for (const re of [/white-space:\s*normal/, /display:\s*-webkit-box/, /-webkit-line-clamp:\s*2/, /-webkit-box-orient:\s*vertical/, /overflow:\s*hidden/, /clip-path:/]) assert.match(p, re)
})
// Boxes on the dial's 200-unit square, from the drawing and its styles; glyph widths are estimates, on the wide side.
const face = tachFace()
const fontOf = (cls) => Number(new RegExp(`\\.${cls} \\{[^}]*font-size: ([\\d.]+)px`).exec(fine)?.[1])
const textAt = (markup, cls) => [...markup.matchAll(new RegExp(`class="${cls}(?: red)?" x="([\\d.]+)" y="([\\d.]+)"[^>]*>([^<]+)<`, 'g'))].map((m) => ({ x: Number(m[1]), y: Number(m[2]), say: m[3] }))
const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const figureBoxes = () => {
  const fs = fontOf('tc-num')
  return textAt(face, 'tc-num').map(({ x, y, say }) => ({ say, left: x - fs * 0.33, right: x + fs * 0.33, top: y - fs * 0.36, bottom: y + fs * 0.36 }))
}
check('×1000 r/min is at least 11 units and meets no figure', () => {
  const fs = fontOf('tc-scale'), [{ x, y, say }] = textAt(face, 'tc-scale')
  assert.ok(fs >= 11, `${fs}`)
  const box = { left: x - say.length * fs * 0.27, right: x + say.length * fs * 0.27, top: y - fs * 0.73, bottom: y + fs * 0.2 }
  assert.deepEqual(figureBoxes().filter((f) => meets(box, f)).map((f) => f.say), [])
})
check('the N2O label stands on its tab, outside the face and inside the instrument, along the rim', () => {
  const fs = fontOf('tc-n2o-label'), boost = tachBoost()
  const [{ x, y }] = textAt(boost, 'tc-n2o-label')
  const turn = Number(/class="tc-n2o-label"[^>]*transform="rotate\(([\d.-]+) /.exec(boost)?.[1])
  const r = Math.hypot(x - 100, y - 100), bearing = (Math.atan2(x - 100, 100 - y) * 180) / Math.PI
  assert.ok(Math.abs(((turn - bearing) % 360 + 540) % 360 - 180) < 0.5, `turned ${turn}°, it stands at ${bearing.toFixed(1)}°: it runs along the rim`)
  // Along the rim its height is radial: ~0.72 em of capitals.
  assert.ok(r - fs * 0.36 >= R_FACE + 4, `its inner edge at ${(r - fs * 0.36).toFixed(1)}; the face ends at ${R_FACE}`)
  assert.ok(Math.hypot(r + fs * 0.36, fs * 1.0) <= R_OUTER, 'its outer corners stay inside the instrument')
  assert.ok(fs >= 11, `${fs} units`)
})
check('the DRIFT badge stands off the dial\'s left side, on no figure', () => {
  const recess = Number(/\[data-panel="drive-hud"\] \.dh-top \{ position: absolute; left: ([\d.]+)%/.exec(fine)?.[1]) / 100 * size
  const out = Number(/\[data-panel="drive-hud"\] \.dh-drift \{ position: absolute; right: calc\(100% \+ (\d+)px\)/.exec(fine)?.[1])
  assert.ok(recess - out <= -4, `the badge ends ${(recess - out).toFixed(1)} px from the dial's left edge`)
})


console.log('\n7. hardware craft (#1378): the instrument as drawn')
/** Every point a path's commands reach (M, L, H, V, Q, A), in dial units. */
const pathPoints = (d) => {
  const out = [], tok = d.match(/[A-Za-z]|-?[\d.]+/g)
  let i = 0, cmd = '', x = 0, y = 0
  const n = () => Number(tok[i++])
  while (i < tok.length) {
    if (/[A-Za-z]/.test(tok[i])) cmd = tok[i++]
    if (cmd === 'Z') continue
    if (cmd === 'M' || cmd === 'L') { x = n(); y = n() } else if (cmd === 'H') x = n(); else if (cmd === 'V') y = n()
    else if (cmd === 'Q') { const cx = n(), cy = n(); out.push([cx, cy]); x = n(); y = n() }
    else if (cmd === 'A') { i += 5; x = n(); y = n() } else throw new Error(`command ${cmd}`)
    out.push([x, y])
  }
  return out
}
const pathsOf = (markup, cls) => [...markup.matchAll(new RegExp(`class="${cls}" d="([^"]+)"`, 'g'))].map((m) => m[1])
const radius = ([x, y]) => Math.hypot(x - 100, y - 100)
const bearingOf = ([x, y]) => (((Math.atan2(x - 100, 100 - y) * 180) / Math.PI) + 360) % 360
const boostMarkup = tachBoost(), needleMarkup = tachNeedle()
check('nothing is drawn outside the panel\'s square: the instrument is its own box (so the coverage sums count all of it)', () => {
  const all = [...(face + boostMarkup + needleMarkup).matchAll(/ d="([^"]+)"/g)].flatMap((m) => pathPoints(m[1]))
  assert.ok(all.length > 100)
  const far = Math.max(...all.map(radius))
  assert.ok(far <= R_OUTER + 0.2, `a point at ${far.toFixed(1)} from the centre`)
})
check('the bezel is 160 to 184 px across at 1080p, with a round, unbroken foot (no crown, tab or screw from four o\'clock to eight)', () => {
  const across = (size * (R_BEZEL / 100)) * hudScaleFor(1920, 1080, 1, true)
  assert.ok(across >= 160 && across <= 184, `${across.toFixed(1)} px`)
  for (const cls of ['tc-crown', 'tc-crown-lip', 'tc-n2o-tab']) for (const d of pathsOf(face + boostMarkup, cls)) for (const p of pathPoints(d)) {
    const b = bearingOf(p)
    assert.ok(!(b > 100 && b < 245), `${cls} reaches ${b.toFixed(0)}°, round the dial's foot`)
  }
  assert.match(fine, /\.dh-bezel \{[^}]*border-radius: 50%/)
})
check('the crown: discrete Ice Cyan segments in milled grooves from 8:30 over 12 to 1:30, ending in an angled N₂O tab', () => {
  const [track] = pathsOf(boostMarkup, 'tc-n2o-track'), [lit] = pathsOf(boostMarkup, 'dh-n2o'), [gaps] = pathsOf(boostMarkup, 'tc-n2o-gaps')
  assert.ok(track && lit && gaps && track === lit && lit === gaps, 'groove, LEDs and dividers share one arc')
  const [p0, p1] = pathPoints(lit)
  assert.ok(Math.abs(bearingOf(p0) - 255) < 0.5 && Math.abs(bearingOf(p1) - 45) < 0.5, `${bearingOf(p0)} to ${bearingOf(p1)}`)
  assert.ok(boostMarkup.indexOf('tc-n2o-track') < boostMarkup.indexOf('dh-n2o'), 'the grooves are under the LEDs: a spent segment is a dark groove, never blank')
  const dash = /class="tc-n2o-gaps"[^>]*stroke-dasharray="([\d.]+) ([\d.]+)"/.exec(boostMarkup)
  assert.ok(dash, 'the dividers are a dash pattern on the same 100-long arc')
  assert.ok(Math.abs(Number(dash[1]) + Number(dash[2]) - 100 / N2O_SEGMENTS) < 0.01, 'one divider per segment')
  assert.ok(N2O_SEGMENTS >= 14 && N2O_SEGMENTS <= 24, `${N2O_SEGMENTS} segments`)
  assert.match(fine, /\.tc-n2o-gaps \{ stroke: var\(--dh-crown\);/, 'the dividers are the housing between the LEDs')
  assert.match(fine, /\.tc-n2o-track \{ stroke: var\(--dh-groove\);/)
  assert.match(fine, /--dh-ice: var\(--vx-n2o-ice, #4be8ff\)/)
  assert.match(read('kit/css/hardware-v2.css'), /--vx-n2o-ice: #4be8ff;/)
  const tab = pathPoints(pathsOf(boostMarkup, 'tc-n2o-tab')[0]).map(bearingOf)
  assert.ok(Math.min(...tab) >= 45 && Math.max(...tab) <= 75, 'the tab is past the crown\'s end, before the redline\'s foot')
  assert.match(fine, /\[data-panel="drive-hud"\]\.boost \.dh-n2o \{[^}]*animation: dh-n2o-pulse/, 'boosting, it pulses brighter')
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{ \[data-panel="drive-hud"\]\.boost \.dh-n2o \{ animation: none; \} \}/)
})
check('the scale: 0 at the foot, caution hatching 7.0 to 7.5, a solid redline band 7.5 to 9, minor ticks between figures', () => {
  assert.equal(TACH_CAUTION, 7)
  const deg = (k) => (TACH_ZERO_DEG + k * TACH_DEG_PER_K) % 360
  const hatch = pathPoints(pathsOf(face, 'tc-hatch')[0])
  assert.ok(hatch.length >= 8, `${hatch.length / 2} strokes`)
  for (let i = 0; i < hatch.length; i += 2) {
    const [a, b] = [bearingOf(hatch[i]), bearingOf(hatch[i + 1])]
    assert.ok(a >= deg(7) - 0.1 && b <= deg(7.5) + 0.1, `a hatch stroke from ${a.toFixed(1)} to ${b.toFixed(1)}`)
    assert.ok(b - a > 1 && radius(hatch[i + 1]) > radius(hatch[i]) + 3, 'each stroke leans across the band: diagonal')
  }
  const red = pathPoints(pathsOf(face, 'tc-red')[0]).map(bearingOf)
  assert.ok(Math.abs(Math.min(...red) - deg(7.5)) < 0.2 && Math.abs(Math.max(...red) - deg(9)) < 0.2, `redline ${Math.min(...red)} to ${Math.max(...red)}`)
  assert.match(fine, /\.tc-red \{ fill: var\(--vx-vermilion/, 'a solid band, filled')
  assert.equal((face.match(/class="tc-tick"/g) ?? []).length + (face.match(/class="tc-tick red"/g) ?? []).length, 9, 'a minor tick between each pair of figures')
  assert.match(face, /×1000 r\/min/)
  const [{ y: legendY }] = textAt(face, 'tc-scale')
  assert.ok(legendY > 57 && legendY < 100 - 14, 'the legend sits under 6 and 7, above the pivot')
})
check('the needle: a matte cap, a short dark counterweight behind it, a tapered Vermilion blade from its front edge', () => {
  const hub = /\.dh-hub \{[^}]*width: ([\d.]+)%/.exec(fine), capR = Number(hub?.[1]) // % of 200 units, halved, = units
  assert.ok(capR >= 10 && capR <= 16, `cap ${capR} units across`)
  const weight = pathPoints(pathsOf(needleMarkup, 'tc-weight')[0]), blade = pathPoints(pathsOf(needleMarkup, 'tc-blade')[0])
  const behind = Math.max(...weight.map(([, y]) => y - 100))
  assert.ok(behind > capR / 2 + 2 && behind < capR / 2 + 18, `the counterweight shows ${(behind - capR / 2).toFixed(1)} units past the cap`)
  const width = (pts, y) => { const xs = pts.filter((p) => Math.abs(p[1] - y) < 0.01).map((p) => p[0]); return Math.max(...xs) - Math.min(...xs) }
  assert.ok(width(blade, 100) >= 5 && Math.min(...blade.map(([, y]) => y)) < 35, 'wide at the pivot, reaching the figures')
  const tipW = Math.max(...blade.filter(([, y]) => y < 33).map(([x]) => Math.abs(x - 100))) * 2
  assert.ok(tipW < width(blade, 100) / 3, 'tapered to its tip')
  assert.match(fine, /\.tc-weight \{ fill: #2[0-9a-f]{5};[^}]*\}/, 'the counterweight is dark charcoal')
  assert.doesNotMatch(/\.tc-weight \{[^}]*\}/.exec(fine)[0], /filter|glow/, 'and does not glow')
  assert.match(fine, /\.tc-blade \{ fill: var\(--vx-vermilion/)
  assert.ok(needleMarkup.includes('tc-core'), 'a bright warm core along the blade')
  assert.ok(html.indexOf('.dh-hub {') > 0 && tachNeedle().length > 0)
  assert.match((read('page/living/readout.ts') + read('../kits/vehicles/living/controller.ts')), /tachNeedle\(\) \+ '<i class="dh-hub"><\/i>/, 'the cap is laid over the needle')
})
check('the stepped digital bay: inside the face in the lower right, gear slot over a wider speed slot, on no figure or tick', () => {
  const pts = pathPoints(pathsOf(face, 'tc-bay')[0])
  for (const p of pts) {
    assert.ok(radius(p) <= R_FACE - 2, `a corner at ${radius(p).toFixed(1)}`)
    const b = bearingOf(p)
    assert.ok(b >= 80 && b <= 179, `a corner at ${b.toFixed(0)}°`)
  }
  assert.ok(BAY.left < BAY.gearLeft, 'the speed slot steps out further left than the gear slot')
  const fs = fontOf('tc-num')
  for (const f of figureBoxes()) for (const [x, y] of pts) assert.ok(!(x > f.left && x < f.right && y > f.top && y < f.bottom), `the bay meets ${f.say}`)
  for (const d of pathsOf(face, 'tc-tick(?: major)?(?: red)?')) for (const p of pathPoints(d)) {
    const inBay = p[0] >= BAY.left && p[1] >= BAY.gearTop && radius(p) <= BAY.r
    assert.ok(!inBay, `a tick at ${p} is in the bay`)
  }
  assert.ok(fs > 0)
  assert.match(fine, /\.dh-gear \{[^}]*color: var\(--vx-vermilion/)
  assert.match(fine, /\.dh-spd \{[^}]*font-variant-numeric: tabular-nums;[^}]*color: var\(--dh-bone\)/)
  assert.match(read('kit/css/hardware-v2.css'), /--vx-bone: #f4f1ea;/)
})
check('the spring: a step settles on the revs within 0.35 s, overshooting a hair, never past the pins', () => {
  let n = needleAt(0), peak = 0
  for (let t = 0; t < 0.35; t += 1 / 60) { n = needleStep(n, 0.5, 1 / 60); peak = Math.max(peak, n.deg) }
  assert.ok(Math.abs(n.deg - tachTarget(0.5)) < 1, `at 0.35 s it is at ${n.deg.toFixed(2)}, the revs at ${tachTarget(0.5)}`)
  assert.ok(peak > tachTarget(0.5) + 0.3 && peak < tachTarget(0.5) + 10, `overshoot ${(peak - tachTarget(0.5)).toFixed(2)}°`)
  n = needleAt(0.9)
  for (let i = 0; i < 120; i++) { n = needleStep(n, 0, 1 / 60); assert.ok(n.deg >= TACH_ZERO_DEG, 'never under the 0 pin') }
  n = needleStep(needleAt(0), 1, 5)
  assert.ok(Number.isFinite(n.deg) && n.deg <= TACH_ZERO_DEG + TACH_MAX * TACH_DEG_PER_K, 'a 5 s frame is stepped as 0.1 s, finite')
  assert.equal(needleStep({ deg: Number.NaN, vel: Number.NaN, t: 0 }, 0.3, 0.016).deg > 0, true, 'a broken state restarts at the revs')
  assert.equal(needleStep(needleAt(0), 0.7, 0.016, true).deg, tachTarget(0.7), 'reduced motion: no spring')
})
check('the rev limiter: on the cut the needle bounces back off it, a few degrees, and stays in the red', () => {
  let n = needleAt(0.99), lo = Infinity, hi = -Infinity
  for (let i = 0; i < 120; i++) { n = needleStep(n, 0.99, 1 / 60); if (i > 20) { lo = Math.min(lo, n.deg); hi = Math.max(hi, n.deg) } }
  assert.ok(hi - lo >= 1.5 && hi - lo <= LIMITER_DIP_DEG + 2, `it swings ${(hi - lo).toFixed(2)}°`)
  assert.ok(lo >= tachTarget(TACH_REDLINE / TACH_MAX), 'within the redline')
  n = needleAt(0.8); lo = Infinity; hi = -Infinity
  for (let i = 0; i < 120; i++) { n = needleStep(n, 0.8, 1 / 60); if (i > 40) { lo = Math.min(lo, n.deg); hi = Math.max(hi, n.deg) } }
  assert.ok(hi - lo < 0.2, 'off the limiter it holds still')
  assert.ok(TACH_LIMITER > TACH_REDLINE / TACH_MAX)
})
check('an electric motor has no fuel cut: at the top of the dial its needle holds still (review of #1387)', () => {
  let n = needleAt(0.99), lo = Infinity, hi = -Infinity
  for (let i = 0; i < 120; i++) { n = needleStep(n, 1, 1 / 60, false, false); if (i > 40) { lo = Math.min(lo, n.deg); hi = Math.max(hi, n.deg) } }
  assert.ok(hi - lo < 0.2, `it swings ${(hi - lo).toFixed(2)}°`)
  let clock = 0
  const p = new El('div')
  const r = driveReadout(p, { storage, events: null, now: () => clock, still: () => false })
  for (let i = 0; i < 60; i++) { clock += 1000 / 60; r.update(160, 1, 1, false, 1, false, 0, true) }
  const before = counts.transform
  for (let i = 0; i < 60; i++) { clock += 1000 / 60; r.update(160, 1, 1, false, 1, false, 0, true) }
  assert.equal(counts.transform, before, 'a steady electric car at full revs writes no needle')
  assert.match((read('page/living/readout.ts') + read('../kits/vehicles/living/frame.ts')), /updateDriveHud\(kmh, (?:ls\.)?gear, (?:ls\.)?rpm, drifting, boostFuel, boosting, burnoutCharge, pt === 'electric'\)/)
})
check('a new drive after a pause starts the needle at its revs, not swinging on from the last one (review of #1387)', () => {
  let clock = 0
  const p = new El('div')
  const r = driveReadout(p, { storage, events: null, now: () => clock, still: () => false })
  const hand = p.querySelector('.dh-needle')
  for (let i = 0; i < 60; i++) { clock += 1000 / 60; r.update(150, 5, 0.9, false) }
  clock += 3000
  r.update(0, 0, 0.15, false)
  assert.equal(hand.style.transform, `rotate(${tachAngle(0.15)}deg)`)
})
check('the read-out on a clock: the needle swings to the revs over frames; .shift from the redline; still frames write nothing', () => {
  let clock = 0
  const p = new El('div')
  const r = driveReadout(p, { storage, events: null, now: () => clock, still: () => false })
  const hand = p.querySelector('.dh-needle')
  r.update(40, 2, 0.4, false)
  const first = hand.style.transform
  for (let i = 0; i < 30; i++) { clock += 1000 / 60; r.update(40, 2, 0.4, false) }
  assert.notEqual(first, hand.style.transform)
  assert.equal(hand.style.transform, `rotate(${tachAngle(0.4)}deg)`, 'half a second on, it rests on the revs')
  assert.ok(!p.classList.contains('shift'))
  assert.equal(atShiftPoint(TACH_REDLINE / TACH_MAX), true)
  r.update(80, 3, 0.86, false)
  assert.ok(p.classList.contains('shift'), 'the redline reached')
  r.update(80, 4, 0.5, false)
  assert.ok(!p.classList.contains('shift'))
  for (let i = 0; i < 60; i++) { clock += 1000 / 60; r.update(80, 4, 0.5, false) }
  const before = { ...counts }
  for (let i = 0; i < 60; i++) { clock += 1000 / 60; r.update(80, 4, 0.5, false) }
  assert.deepEqual(counts, before, 'settled, a frame writes nothing')
  assert.match(fine, /\[data-panel="drive-hud"\]\.shift \.dh-gear \{ text-shadow:/)
  assert.match(fine, /\[data-panel="drive-hud"\]\.shift \.tc-red-glow \{ opacity:/)
})

console.log('\n8. Finish & Fittings, health and the minimap (#1378)')
const playFine = playCss.inside
check('every Settings finish and every one of the seven enclosures dresses the bezel and crown', () => {
  assert.equal(HUD_ENCLOSURES.length, 7)
  for (const f of ['walnut', 'smoke', 'opal']) assert.match(fine, new RegExp(`\\[data-vx-finish="${f}"\\] \\[data-panel="drive-hud"\\] \\{ --dh-case: [^;]+; --dh-crown: `), f)
  for (const e of HUD_ENCLOSURES) {
    assert.match(fine, new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\[data-panel="drive-hud"\\] \\{ --dh-case: [^;]+; --dh-crown: `), `tachometer: ${e}`)
    assert.match(playFine, new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\{ --dh-enc-glass: [^;]+; --dh-enc-bezel: [^;]+; --dh-enc-rim: [^;]+; --dh-enc-rule: `), `minimap, health and stars: ${e}`)
  }
  assert.match(playFine, /html\[data-hud\]\[data-vx-enclosure\]\.driving :is\(#minimap, \.police-hud\) \{ --vx-hw-glass: var\(--dh-enc-glass\);/)
  assert.match(fine, /\.dh-bezel \{[^}]*background: var\(--dh-case\)/, 'the bezel is cut from the finish')
  for (const cls of ['tc-num', 'tc-blade', 'dh-gear', 'dh-spd']) assert.doesNotMatch(fine, new RegExp(`\\[data-vx-(finish|enclosure)="[^"]+"\\][^{]*\\.${cls}`), `${cls} stays the same in every finish`)
})
check('an enclosure sets every token a finish does, so no finish shows through it (review of #1387)', () => {
  const tokens = (sel) => [...fine.matchAll(new RegExp(`${sel} \\[data-panel="drive-hud"\\] \\{([^}]*)\\}`, 'g'))].flatMap((m) => [...m[1].matchAll(/(--dh-[\w-]+):/g)].map((t) => t[1]))
  const byFinish = new Set(tokens('\\[data-vx-finish="[a-z]+"\\]'))
  assert.ok(byFinish.size >= 4, [...byFinish].join(' '))
  for (const e of HUD_ENCLOSURES) {
    const own = new Set(tokens(`html\\[data-vx-enclosure="${e}"\\]`))
    for (const t of byFinish) assert.ok(own.has(t), `${e} leaves ${t} to the finish`)
  }
})
check('with reduced transparency (OS or Comfort switch) an enclosure\'s housings are opaque (review of #1387)', () => {
  for (const e of HUD_ENCLOSURES) {
    const rule = new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\{[^}]*--dh-enc-solid: rgb\\(\\d+ \\d+ \\d+\\);`)
    assert.match(playFine, rule, `${e}: an opaque housing colour, no alpha`)
  }
  const solid = '--vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid);'
  assert.ok(playFine.includes(`html[data-hud][data-vx-solid="1"][data-vx-enclosure].driving :is(#minimap, .police-hud) { ${solid} }`), 'the Comfort switch')
  assert.ok(playFine.includes(`@media (prefers-reduced-transparency: reduce) { html[data-hud][data-vx-enclosure].driving :is(#minimap, .police-hud) { ${solid} } }`), 'the OS setting')
  assert.ok(playFine.indexOf('--vx-hw-glass: var(--dh-enc-solid)') > playFine.indexOf('--vx-hw-glass: var(--dh-enc-glass)'), 'and they come after the tint, so they win')
})
check('the kit\'s bundled stylesheet is what its parts make, so the new tokens reach the game', () => {
  const run = spawnSync(process.execPath, ['kit/tools/css.mjs', '--check'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
  assert.equal(run.status, 0, run.stdout + run.stderr)
})
check('the HUD takes its enclosure from a ?hw= preview, else a saved build, else none; another tab\'s save reaches it', () => {
  const store = (v) => ({ getItem: (k) => (k === 'vw.hwBuild' ? v : null) })
  assert.equal(hudEnclosure('?hw=atomic-purple', store(null)), 'purple-poly')
  assert.equal(hudEnclosure('?hw=carbon-low-pro', store(JSON.stringify({ enclosure: 'jade-poly' }))), 'forged-carbon')
  assert.equal(hudEnclosure('?hw=nonsense', store(JSON.stringify({ enclosure: 'jade-poly' }))), 'jade-poly')
  assert.equal(hudEnclosure('', store(null)), null, 'no build saved: the Settings finish alone')
  assert.equal(hudEnclosure('', store('{broken')), null)
  assert.equal(hudEnclosure('', store(JSON.stringify({ enclosure: 'paper' }))), null)
  assert.equal(hudEnclosure('', { getItem: () => { throw new Error('blocked') } }), null)
  // Where storage is blocked, reading `localStorage` itself throws: the HUD reads none, a preview still shows.
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError') } })
  try {
    assert.equal(hudEnclosure(''), null)
    assert.equal(hudEnclosure('?hw=atomic-purple'), 'purple-poly')
    const a = new Map()
    assert.equal(applyHudEnclosure({ setAttribute: (k, v) => a.set(k, v), removeAttribute: (k) => a.delete(k) }, '', null), null)
  } finally {
    if (had) Object.defineProperty(globalThis, 'localStorage', had)
    else delete globalThis.localStorage
  }
  const attrs = new Map(), root = { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) }
  const ev = new EventTarget()
  let saved = null
  const live = { getItem: () => saved }
  assert.equal(applyHudEnclosure(root, '', ev, live), null)
  assert.ok(!attrs.has('data-vx-enclosure'))
  saved = JSON.stringify({ enclosure: 'glazed-ceramic' })
  const e = new Event('storage'); e.key = 'vw.hwBuild'
  ev.dispatchEvent(e)
  assert.equal(attrs.get('data-vx-enclosure'), 'glazed-ceramic')
  // One choice dresses it all (#2436): the slim finish follows the build, by itself.
  assert.equal(attrs.get('data-vx-finish'), 'opal')
  for (const [enclosure, slim] of Object.entries({ 'graphite-walnut': 'alloy', 'walnut-bronze': 'walnut', 'smoke-poly': 'smoke', 'forged-carbon': 'smoke', 'jade-poly': 'smoke', 'purple-poly': 'smoke' })) {
    saved = JSON.stringify({ enclosure })
    ev.dispatchEvent(new Event(HARDWARE_BUILD_EVENT))
    assert.equal(attrs.get('data-vx-enclosure'), enclosure)
    assert.equal(attrs.get('data-vx-finish'), slim, enclosure)
  }
  saved = null; ev.dispatchEvent(new Event(HARDWARE_BUILD_EVENT))
  assert.equal(attrs.get('data-vx-finish'), 'alloy', 'no build is Alloy')
  const comfort = read('page/realm-ui/comfort.ts')
  assert.match(comfort, /applyHudEnclosure\(html\)/)
  assert.doesNotMatch(comfort, /vxFinish/, 'nothing else picks a slim finish')
})
check('driving, health is a slim strip under the minimap, its width, and the minimap stands up while it shows', () => {
  assert.match(playFine, /html\[data-hud\]\.driving \.police-hud \.ph-health \{ top: auto !important; left: var\(--vx-hud-edge-left, 9px\); bottom: var\(--vx-hud-edge-bottom, 9px\); width: var\(--mm-w\); height: (\d+)px;/)
  const strip = Number(/\.ph-health \{ top: auto !important;[^}]*height: (\d+)px/.exec(playFine)[1]), lift = Number(/\.ph-health:not\(\[hidden\]\)\) :is\(#minimap, #where\) \{ translate: 0 -(\d+)px; \}/.exec(playFine)?.[1])
  assert.ok(strip <= 14, `${strip} px tall`)
  assert.ok(lift >= strip + 2 && lift <= strip + 6, `the minimap lifts ${lift} px over a ${strip} px strip`)
  // (The minimap and the strip share one edge line with every other piece of the HUD, #2437: it was twice as far in.)
  assert.match(read('page/minimap/minimap.css'), /#minimap \{\n  position: fixed;\n  left: var\(--vx-hud-edge-left, 9px\);\n  bottom: var\(--vx-hud-edge-bottom, 9px\);/)
  assert.match(read('../games/voxels-world/src/police-ui.ts'), /background: var\(--vx-signal-emerald, #2ee578\);/, 'Signal Emerald LEDs')
  assert.match(read('kit/css/hardware-v2.css'), /--vx-signal-emerald: #2ee578;/)
})

console.log(failures.length ? `\ndriving-hud: ${failures.length} failed, ${passed} passed` : `\ndriving-hud: ${passed} checks passed`)
process.exit(failures.length ? 1 : 0)
