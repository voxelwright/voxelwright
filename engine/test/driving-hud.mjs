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
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

let passed = 0
const failures = []
const check = (what, fn) => {
  try { fn(); passed++; console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}\n       ${e.message.split('\n').join('\n       ')}`) }
}
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

// ── A stand-in DOM that counts what a frame writes ──
const counts = { childList: 0, transform: 0, offset: 0 }
class Text {
  constructor(data) { this.data = String(data) }
  get textContent() { return this.data }
}
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.childNodes = []; this.className = attrs.class ?? ''; this.hidden = 'hidden' in attrs
    this.attrs = new Map(Object.entries(attrs)); this.dataset = {}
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

const { N2O_FROM_DEG, N2O_TO_DEG, TACH_MAX, TACH_REDLINE, n2oOffset, tachAngle, tachBoost, tachFace } = await import('../page/tachometer.ts')
const { driveReadout } = await import('../page/living.ts')
const { computeCoverage, createHealthVisibility, EVENT_BANNER_SLOT, HUD_EDGE_PX, HUD_PREFS_EVENT, hudScaleFor, saveShowSpeedo, saveSpeedUnit } = await import('../page/hud-shell.ts')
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
  assert.match(tachBoost(), />N2O</)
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
  assert.ok(N2O_FROM_DEG > 250 && N2O_FROM_DEG < 290 && N2O_TO_DEG > 360 && N2O_TO_DEG < 420, 'from about nine o\'clock over the top')
})

console.log('\n2. the read-out as a drive writes it')
const kept = new Map()
const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) }, removeItem: (k) => { kept.delete(k) } }
const panel = new El('div')
const { update } = driveReadout(panel, { storage, events: bus })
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
check('an electric car sweeps the same dial smoothly: one gear, revs with speed, no jump and no other layout', () => {
  // living.ts runs a motor's revs as one continuous rise with speed; the dial takes them as they are.
  const angles = []
  for (let i = 0; i <= 240; i++) { const r = 0.08 + 0.88 * (i / 240); update(i, 1, r, false); angles.push(tachAngle(r)); assert.equal(needle.style.transform, `rotate(${angles[i]}deg)`) }
  for (let i = 1; i < angles.length; i++) assert.ok(angles[i] >= angles[i - 1] && angles[i] - angles[i - 1] <= 1.5, `step ${i}: ${angles[i - 1]} to ${angles[i]}`)
  assert.equal([...panel.walk()].length, nodes)
})

console.log('\n3. the top corners at rest, on a desk')
const html = read('page/index.html')
const play = read('page/play-hud.ts')
/** The bodies of every `@media (pointer: fine) { … }` block, and the text outside them. */
const splitFine = (css) => {
  const inside = []
  let outside = '', from = 0
  for (const m of css.matchAll(/@media \(pointer: fine\) \{/g)) {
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
const gone = ['html[data-hud].driving #card', 'html[data-hud].driving #lobby-tag', 'html[data-hud].driving #realm .lobbies', 'html[data-hud].driving #realm:not(.open) > .fold', 'html[data-hud].driving [data-panel="phone-trigger"]']
check('the car\'s card, the servers key, a lobby\'s tag, the gear and the phone\'s key are put away while driving', () => {
  const rule = [...playCss.inside.matchAll(/([^{}]+)\{ display: none !important; \}/g)].map((m) => m[1]).find((sel) => sel.includes(gone[0]))
  assert.ok(rule, 'no rule hides them')
  for (const sel of gone) assert.ok(rule.includes(sel), `still shown: ${sel}`)
})
check('by touch they stay: none of that is outside pointer: fine (#1333)', () => {
  for (const sel of gone) assert.ok(!playCss.outside.includes(sel), `${sel} applies to every pointer`)
})
check('the stars stand in the top right corner itself, in Vermilion', () => {
  assert.match(playCss.inside, /html\[data-hud\]\.riding\.driving[^{]*\.police-hud \.ph-wanted \{ top: var\(--vx-hud-edge-top, 9px\); right: var\(--vx-hud-edge-right, 9px\); \}/)
  assert.match(read('page/police-ui.ts'), /\.police-hud \.ph-star\.on \{\s*fill: var\(--vx-vermilion/)
})
check('health: nothing at full, there on a hit, gone 10 s after it unless below half (#1378)', () => {
  const h = createHealthVisibility()
  assert.equal(h.update(100, 100, 0), false)
  assert.equal(h.update(70, 100, 1000), true)
  assert.equal(h.update(80, 100, 10_999), true)
  assert.equal(h.update(80, 100, 11_001), false, 'damaged but above half, 10 s on: the world is clear again')
  assert.equal(h.update(30, 100, 20_000), true)
  assert.equal(h.update(30, 100, 60_000), true, 'below half it stays')
  assert.match(read('page/police-ui.ts'), /healthShown\.update\(snap\.health, snap\.maxHealth, now\)/)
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
  assert.equal(banner.dataset.state, 'active')
  assert.match(banner.querySelector('.st-label').textContent, /NEAR MISS/i)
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
check('a mission\'s notice is the chamfered strip on the player\'s page too, not only the workshop\'s', () => {
  // (html.plain is the player's page: main/camera.ts. A rule behind :not(.plain) alone never reaches a player.)
  assert.match(fine, /(^|\n)\s*html #notices p,\s*\n\s*html:not\(\.plain\) #notices p \{/)
})
check('the combo is the same strip: the same glass and chamfer, with a green-teal timer along its bottom', () => {
  const notice = ruleOf('html:not(.plain) #notices p'), combo = ruleOf('html [data-panel="stunts"]')
  for (const prop of ['background', 'backdrop-filter', 'clip-path']) {
    const value = (body) => new RegExp(`(?:^|[;{\\s])${prop}:\\s*([^;]+);`).exec(body)?.[1].trim()
    assert.ok(value(notice), `the notice has no ${prop}`)
    assert.equal(value(combo), value(notice), prop)
  }
  assert.match(ruleOf('html [data-panel="stunts"] .st-bar > i'), /--vx-stunt-green.*--vx-nav-teal/)
})
check('the multiplier is bright at every tier: a tier\'s dark ink goes with its chip', () => {
  // (The touch tier rules set dark text for a bright chip and outrank the strip's colour: the desk rule that takes the
  // chip away has to set the ink too, or ×2 to ×4 are dark on smoked glass.)
  const body = ruleOf('html [data-panel="stunts"] .st-mult[data-tier]')
  assert.match(body, /background:\s*none/)
  assert.match(body, /(?:^|;)\s*color:\s*var\(--vx-hw-stunt-ink/)
})
check('opal with Reduced Transparency: the solid strips are light enough for opal\'s dark inks (4.5:1)', () => {
  const body = ruleOf('html[data-vx-solid="1"][data-vx-finish="opal"] :is(#notices p, [data-panel="stunts"])')
  const back = /background:\s*(#[0-9a-f]{6})/i.exec(body)?.[1]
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
  // The timer is a shape, not text: 3:1.
  const fill = /background:\s*(#[0-9a-f]{6})/i.exec(ruleOf('html[data-vx-solid="1"][data-vx-finish="opal"] [data-panel="stunts"] .st-bar > i'))?.[1]
  assert.ok(fill, 'the timer keeps the bright fill')
  const [hi, lo] = [light(back), light(fill)].sort((a, b) => b - a)
  assert.ok((hi + 0.05) / (lo + 0.05) >= 3, `the timer ${fill} on ${back}`)
})
check('a notice is told to stand clear under the combo while both are up', () => {
  // (hud.ts moves a live notice below any `data-hud-clear` panel; page-anomaly-clusters.mjs measures it in a browser.)
  assert.match(read('page/stunts.ts'), /panel\.dataset\.hudClear = ''/)
  assert.match(read('page/hud.ts'), /data-hud-clear/)
})

console.log('\n5. what is left of the picture')
const size = Number(/--dh-size:\s*(\d+)px/.exec(html)?.[1])
const map = read('page/minimap.ts')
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
const textAt = (markup, cls) => [...markup.matchAll(new RegExp(`class="${cls}(?: red)?" x="([\\d.]+)" y="([\\d.]+)">([^<]+)<`, 'g'))].map((m) => ({ x: Number(m[1]), y: Number(m[2]), say: m[3] }))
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
check('the N2O label stands clear outside the redline', () => {
  const fs = fontOf('tc-n2o-label'), [{ x, y }] = textAt(tachBoost(), 'tc-n2o-label')
  const halfW = fs * 0.95, halfH = fs * 0.36
  const nearest = Math.hypot(Math.max(0, Math.abs(x - 100) - halfW), Math.max(0, Math.abs(y - 100) - halfH))
  assert.ok(nearest >= 82 + 2, `its nearest point is ${nearest.toFixed(1)} from the centre; the redline reaches 82`)
})
check('the DRIFT badge stands off the dial\'s left side, on no figure', () => {
  const recess = Number(/\[data-panel="drive-hud"\] \.dh-top \{ position: absolute; left: (\d+)%/.exec(fine)?.[1]) / 100 * size
  const out = Number(/\[data-panel="drive-hud"\] \.dh-drift \{ position: absolute; right: calc\(100% \+ (\d+)px\)/.exec(fine)?.[1])
  assert.ok(recess - out <= -4, `the badge ends ${(recess - out).toFixed(1)} px from the dial's left edge`)
})

console.log(failures.length ? `\ndriving-hud: ${failures.length} failed, ${passed} passed` : `\ndriving-hud: ${passed} checks passed`)
process.exit(failures.length ? 1 : 0)
