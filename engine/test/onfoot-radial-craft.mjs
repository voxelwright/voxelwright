// The desktop on-foot HUD's slim strips and the eight-slot weapon wheel's hardware craft (#1376), headless: no browser,
// no GPU. What it holds:
//
//   1. The wheel, built on a stand-in DOM as play-hud.ts builds it: all eight bays carry a milled LED groove at rest,
//      dark; marking a bay lights only that bay's groove (no LED appears from nowhere); the hub is a dark OLED well that
//      reads the tool's name, its magazine, its silhouette, and what it is over the page's name.
//   2. The wheel wears all seven Finish & Fittings enclosures, live from `html[data-vx-enclosure]`, each lighting its
//      preset's accent (Vermilion on Obsidian & Walnut, cyan on Atomic Purple); the hub never takes an enclosure's tint;
//      reduced transparency makes it opaque. Slow motion while open stays 80–90%.
//   3. The top corners: health and the weapon strip are one height, the strip is one line with no TAB or ACC, the
//      wanted pod tucks under it, the strip stays (dimmed) while the wheel is open, and every on-foot housing takes the
//      enclosure.
//   4. The minimap's header is the street and its cross street, never a house number; the M keycap is gone on the desk;
//      the district toast is brief and steps aside for the intro, the open map and the scope.
//   5. The district toast over a notice or the arrival's title. (That the wheel's own pictures and words keep apart and
//      inside their glass is measured in a real page: weapon-wheel.mjs.)
//
// How it looks beside the references is a GPU capture (sf-hud.mjs, the PR's checklist), not this.
//
//   node test/onfoot-radial-craft.mjs
import { readPlayHud } from './lib/page-source.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let passed = 0
const failures = []
const check = (what, fn) => {
  try { fn(); passed++; console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}\n       ${e.message.split('\n').join('\n       ')}`) }
}
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
/** The CSS inside the first template literal after `const <name> = /* css *\/ \``. */
const cssOf = (src, name) => {
  const at = src.indexOf(`const ${name} = /* css */ \``)
  assert.ok(at >= 0, `${name} is in the source`)
  const start = src.indexOf('`', at) + 1
  return stripComments(src.slice(start, src.indexOf('\n`', start)))
}

// ── A stand-in DOM: enough of one for radial() to build and mark its wheel ──
class Text {
  constructor(data) { this.data = String(data) }
  get textContent() { return this.data }
}
class El {
  constructor(tag, ns = null) {
    this.tagName = tag.toUpperCase(); this.namespaceURI = ns; this.childNodes = []; this.attrs = new Map(); this.dataset = {}; this.hidden = false; this.parent = null
    const props = {}
    this.style = new Proxy(props, { get: (o, k) => k === 'setProperty' ? (n, v) => { o[n] = v } : o[k], set: (o, k, v) => { o[k] = v; return true } })
    const el = this
    const set = () => new Set((el.attrs.get('class') ?? '').split(/\s+/).filter(Boolean))
    const put = (s) => el.attrs.set('class', [...s].join(' '))
    this.classList = {
      add: (...cs) => { const s = set(); for (const c of cs) s.add(c); put(s) },
      remove: (...cs) => { const s = set(); for (const c of cs) s.delete(c); put(s) },
      toggle: (c, on) => { const s = set(); if (on ?? !s.has(c)) s.add(c); else s.delete(c); put(s); return s.has(c) },
      contains: (c) => set().has(c),
    }
  }
  get className() { return this.attrs.get('class') ?? '' }
  set className(v) { this.attrs.set('class', String(v)) }
  get id() { return this.attrs.get('id') ?? '' }
  set id(v) { this.attrs.set('id', String(v)) }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  removeAttribute(k) { this.attrs.delete(k) }
  addEventListener() {}
  focus() {}
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false }
  get textContent() { return this.childNodes.map((n) => n.textContent).join('') }
  set textContent(v) { this.childNodes = [new Text(v)] }
  append(...nodes) { for (const n of nodes) { if (n instanceof El) n.parent = this; this.childNodes.push(typeof n === 'string' ? new Text(n) : n) } }
  appendChild(n) { this.append(n); return n }
  set innerHTML(html) {
    const root = new El('root'), stack = [root]
    for (const [, close, tag, attrs, self, text] of html.matchAll(/<(\/?)([\w-]+)([^>]*?)(\/?)>|([^<]+)/g)) {
      const top = stack[stack.length - 1]
      if (text !== undefined) { top.childNodes.push(new Text(text)); continue }
      if (close) { stack.pop(); continue }
      const el = new El(tag)
      for (const [, k, v] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) el.attrs.set(k, v ?? '')
      top.append(el)
      if (!self) stack.push(el)
    }
    this.childNodes = root.childNodes
    for (const n of this.childNodes) if (n instanceof El) n.parent = this
  }
  get innerHTML() { return this.childNodes.map((n) => n instanceof El ? `<${n.tagName.toLowerCase()}>${n.innerHTML}</${n.tagName.toLowerCase()}>` : n.data).join('') }
  *walk() { for (const n of this.childNodes) if (n instanceof El) { yield n; yield* n.walk() } }
  /** Class selectors only, in a chain (`.a.b`) or descendant (`.a .b`). */
  querySelectorAll(sel) {
    const parts = sel.trim().split(/\s+/).map((p) => p.split('.').filter(Boolean))
    const match = (e, cls) => cls.every((c) => e.classList.contains(c))
    let hosts = [this]
    for (const cls of parts) hosts = [...new Set(hosts.flatMap((h) => [...h.walk()].filter((e) => match(e, cls))))]
    return hosts
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
}
globalThis.addEventListener = () => {}
globalThis.document = {
  documentElement: new El('html'),
  addEventListener() {},
  head: new El('head'),
  activeElement: null,
  createElement: (tag) => new El(tag),
  createElementNS: (ns, tag) => new El(tag, ns),
  getElementById: () => null,
}

const radialSrc = read('page/radial.ts')
const { radial, toolCaption, TOOL_ICONS, WHEEL_TIME_SCALE, wheelTimeScale, wheelAccent, WHEEL_FINISHES } = await import('../page/radial.ts')
const { HARDWARE_OPTIONS, HARDWARE_PRESETS } = await import('../kit/src/core/hardware-theme.js')
const { ARSENAL, EXPERIMENTAL, WEAPON_CLASS } = await import('../page/weapon-roster.ts')
const { toolWheel } = await import('../page/play-hud/tool-wheel.ts')
const wheel = radial(ARSENAL, 'Choose a weapon', { kindOf: (n) => WEAPON_CLASS[n] ?? '', idle: 'Unarmed' })
const leds = () => wheel.el.querySelectorAll('.led')
const lit = () => leds().filter((e) => e.classList.contains('on'))
const hub = (cls) => wheel.el.querySelector(`.middle .${cls}`)

console.log('1. The wheel: eight milled grooves, one lit at a time, a dark OLED hub')
check('all eight bays have a milled LED groove at rest, a dark channel with its lens, none lit', () => {
  assert.equal(wheel.el.querySelectorAll('.groove').length, 8, 'eight channels')
  assert.equal(wheel.el.querySelectorAll('.groove-hi').length, 8, 'eight milled edges')
  assert.equal(leds().length, 8, 'eight lenses')
  assert.equal(lit().length, 0, 'nothing lit with nothing marked')
  for (const e of leds()) assert.match(e.getAttribute('d'), /^M -?[\d.]+ -?[\d.]+ L -?[\d.]+ -?[\d.]+$/, 'a straight groove along the rim')
  assert.equal(wheel.el.querySelectorAll('.tile').length, 8, 'eight cavities')
  assert.equal(wheel.el.querySelectorAll('.chassis').length, 1, 'one chassis round them')
  assert.equal(wheel.el.querySelectorAll('.standoff').length, 16, 'two screws at each seam')
})
check('marking a bay lights only that bay\'s groove, and the old one goes dark', () => {
  wheel.mark(0)
  assert.deepEqual(lit(), [leds()[0]])
  wheel.mark(5)
  assert.deepEqual(lit(), [leds()[5]], 'only bay 6 is lit')
  assert.ok(wheel.el.querySelectorAll('.tile')[5].classList.contains('at'), 'and its cavity lifts')
  assert.equal(leds().length, 8, 'no groove was added or taken away')
  wheel.mark(-1)
  assert.equal(lit().length, 0)
})
check('each lit groove sits outside its own bay, along its outer rim (bay 1 at the top, bay 5 at the foot)', () => {
  const mid = (e) => { const n = e.getAttribute('d').match(/-?[\d.]+/g).map(Number); return [(n[0] + n[2]) / 2, (n[1] + n[3]) / 2] }
  const [x1, y1] = mid(leds()[0]), [x5, y5] = mid(leds()[4])
  assert.ok(Math.abs(x1) < 0.01 && y1 < -96, `bay 1's groove is above it (${x1}, ${y1})`)
  assert.ok(Math.abs(x5) < 0.01 && y5 > 96, `bay 5's groove is below it (${x5}, ${y5})`)
})
check('what is in hand keeps its LED lit while another bay is pointed at (#2407)', () => {
  wheel.held(0)
  assert.deepEqual(lit(), [leds()[0]], 'with nothing marked it glows itself')
  wheel.mark(7)
  assert.deepEqual(lit(), [leds()[7]])
  assert.deepEqual(leds().filter((e) => e.classList.contains('mine')), [leds()[0]])
  wheel.mark(-1)
})
check('the hub reads name, magazine, silhouette and what it is, and the page only where there is another', () => {
  wheel.ammo(0, '28 / ∞')
  assert.equal(hub('word').textContent, 'AK47')
  assert.equal(hub('ammo').textContent, '28 / ∞')
  assert.match(hub('hub-ic').innerHTML, /<svg>/, 'the tool\'s silhouette')
  assert.equal(hub('cat').textContent, 'Assault rifle')
  assert.equal(hub('var').hidden, true)
  wheel.page('Arsenal')
  assert.equal(hub('var').hidden, false)
  assert.equal(hub('var').textContent, '‹Arsenal›')
  wheel.page(null)
  wheel.mark(7)
  assert.equal(hub('word').textContent, 'Rocket')
  assert.equal(hub('ammo').textContent, '', 'no magazine the game does not know')
  wheel.mark(-1)
})
check('the hub distinguishes Experimental from More and keeps Powered Strike in its bay (#2969)', () => {
  // Local SF with the strike enabled, in inventory order. The wheel adds the wand.
  const tools = ['6.7 Pistol', 'Deagle .50', 'Mac-10', 'AK47', 'AWP', 'Lightsaber', 'Rocket', 'Laser',
    'Charge', 'Big charge', 'Fireball', 'Cleave', 'Torch', 'Golden RPG', 'Drill', 'Powered Strike']
  const root = new El('div')
  let held = 0, choosing
  const input = { push(mode) { choosing = mode; return () => { choosing = null } } }
  const picker = toolWheel({ ui: { root }, input, tools, wand: { held: false }, experimental: false,
    tool: () => held, pickTool: (i) => { held = i } }, 'wheel', { matches: false }, new El('button'), new El('button'), () => {})
  const key = (code) => choosing.key(code, { preventDefault() {} })
  const page = (caption, bays) => {
    assert.equal(root.querySelector('.middle .of').textContent, caption)
    assert.deepEqual(root.querySelectorAll('.slot .name').map((el) => el.textContent), bays)
  }
  for (const experimental of [false, true]) {
    picker.setExperimental(experimental)
    const firstTwo = experimental ? ['Drill', 'Strike'] : ['Strike', '']
    for (const direction of ['KeyE', 'KeyQ']) {
      held = 0
      picker.choose(true)
      page('Arsenal', ARSENAL)
      if (experimental && direction === 'KeyE') {
        key('KeyE')
        page('Experimental', EXPERIMENTAL)
      }
      key(direction)
      page('More', [...firstTwo, '', '', 'Fists', '', '', ''])
      const strike = root.querySelectorAll('.slot')[experimental ? 1 : 0]
      assert.equal(strike.getAttribute('aria-label'), 'Powered Strike')
      assert.equal(strike.querySelector('.glyph').textContent, 'P')
      key('ArrowLeft') // Fists
      key('ArrowLeft') // last occupied bay before Fists
      assert.equal(root.querySelector('.middle .word').textContent, 'Powered Strike')
      key(experimental ? 'Digit2' : 'Digit1')
      assert.equal(tools[held], 'Powered Strike')
    }
  }
})
check('the touch key uses Strike and keeps its existing short captions', () => {
  assert.equal(toolCaption('Powered Strike', 'key'), 'Strike')
  assert.equal(toolCaption('Lightsaber', 'key'), 'Saber')
  assert.equal(toolCaption('Drill', 'key'), 'Drill')
})
check('the guns are cut from the models the game draws, and are not stale (#2407)', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../sf/weapons/silhouettes.ts', import.meta.url)), '--check'], { stdio: 'pipe' })
  for (const n of ARSENAL) assert.ok(TOOL_ICONS[n], `${n} has a picture`)
})
check('slow motion while open is 80–90% (tunable inside it), never in a shared world', () => {
  assert.ok(WHEEL_TIME_SCALE >= 0.1 && WHEEL_TIME_SCALE <= 0.2)
  assert.equal(wheelTimeScale({ open: true, shared: true }), 1)
  assert.equal(wheelTimeScale({ open: true, shared: false }, 0.05), 0.1)
})

console.log('\n2. Finish & Fittings: seven enclosures, live, the hub always dark')
const wheelCss = cssOf(radialSrc, 'STYLE')
const style = document.head.childNodes.find((n) => n.tagName === 'STYLE')
const liveCss = stripComments(style?.textContent ?? '')
check('the wheel put its stylesheet in the page, with a rule for every one of the seven enclosures', () => {
  assert.equal(HARDWARE_OPTIONS.enclosure.length, 7)
  for (const e of HARDWARE_OPTIONS.enclosure) {
    assert.ok(WHEEL_FINISHES[e], `${e} has a finish`)
    const rule = new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\.radial \\{ --rw-chassis: rgb\\([\\d ]+ / [\\d.]+\\); --rw-cavity: rgb\\([\\d ]+ / [\\d.]+\\); --rw-chassis-solid: rgb\\(\\d+ \\d+ \\d+\\); --rw-cavity-solid: rgb\\(\\d+ \\d+ \\d+\\);[^}]*--rw-led: (#[0-9A-F]{6}); \\}`)
    const m = rule.exec(liveCss)
    assert.ok(m, `${e} dresses the wheel`)
    const preset = Object.values(HARDWARE_PRESETS).find((p) => p.build.enclosure === e)
    assert.equal(m[1], preset.build.lightingColor, `${e} lights its preset's accent`)
  }
})
check('Obsidian & Walnut lights Golden Gate Vermilion, Atomic Purple electric cyan', () => {
  assert.equal(HARDWARE_PRESETS['obsidian-walnut'].build.enclosure, 'graphite-walnut')
  assert.match(wheelAccent('graphite-walnut'), /^#FF4[0-9A-F]{3}$/)
  assert.equal(HARDWARE_PRESETS['atomic-purple'].build.enclosure, 'purple-poly')
  assert.equal(wheelAccent('purple-poly'), '#4BE8FF')
  assert.ok(WHEEL_FINISHES['purple-poly'].chassisA < 0.8, 'Atomic Purple is translucent polycarbonate')
  assert.ok(WHEEL_FINISHES['graphite-walnut'].chassisA >= 0.8, 'Obsidian is ~84% smoked or more')
})
check('the chassis, cavities, grooves and lit bounce draw from the enclosure\'s tokens; the hub never does', () => {
  assert.match(wheelCss, /\.radial \.chassis \{[^}]*fill: var\(--rw-chassis\)/)
  assert.match(wheelCss, /\.radial \.wedge \{[^}]*fill: var\(--rw-cavity\)/)
  assert.match(wheelCss, /\.radial \.led\.on \{[^}]*stroke: var\(--rw-led\)/)
  assert.match(wheelCss, /\.radial \.bounce-stop \{ stop-color: var\(--rw-glow\); \}/)
  assert.match(wheelCss, /\.radial \.tile\.at \.wedge \{[^}]*color-mix\(in srgb, var\(--rw-led\)/, 'light off the cavity walls')
  const hole = /\.radial \.hole \{([^}]*)\}/.exec(wheelCss)?.[1] ?? ''
  assert.match(hole, /fill: rgb\((\d+) (\d+) (\d+) \/ 0\.9\d\)/, 'a dark well, nearly opaque')
  const [r, g, b] = /fill: rgb\((\d+) (\d+) (\d+)/.exec(hole).slice(1).map(Number)
  assert.ok(Math.max(r, g, b) <= 12, 'near black')
  assert.doesNotMatch(liveCss, /data-vx-enclosure[^{]*\.hole/, 'no enclosure tints the hub')
  // (The magazine keeps its Vermilion ink on every enclosure; only the groove and its bay take the accent.)
  assert.match(wheelCss, /\.radial \.middle \.ammo \{[^}]*color: var\(--vx-hw-accent-ink/)
})
check('reduced transparency (the OS or the Comfort switch) makes the chassis and cavities opaque', () => {
  for (const sel of ['@media \\(prefers-reduced-transparency: reduce\\) \\{[\\s\\S]*?', 'html\\[data-vx-solid="1"\\] ']) {
    assert.match(wheelCss, new RegExp(`${sel}\\.radial :is\\(\\.chassis, \\.ring\\) \\{ fill: var\\(--rw-chassis-solid\\); \\}`))
    assert.match(wheelCss, new RegExp(`${sel}\\.radial \\.wedge \\{ fill: var\\(--rw-cavity-solid\\); \\}`))
  }
})
check('the wheel opens in 0 ms, and blurs the whole picture behind it', () => {
  assert.equal(wheel.el.dataset.vxInstant, '')
  assert.match(wheelCss, /\.radial \.veil \{ position: fixed; inset: 0;[^}]*backdrop-filter: blur\(/)
  assert.doesNotMatch(/\.radial \.pie \{[^}]*\}/.exec(wheelCss)[0], /transition/, 'no fade on the pie')
})

console.log('\n3. The top corners on foot on a desk')
const play = readPlayHud()
const mapSrcOf = () => read('page/minimap/minimap.css') + read('page/minimap/system.ts') + read('../games/voxels-world/src/police-ui.ts')
const playCss = stripComments(read('page/play-hud/play-hud.css'))
check('health and the weapon strip are one height, --hud-strip-h', () => {
  assert.match(playCss, /html\[data-hud\] \{[^}]*--hud-strip-h: (\d+)px;/)
  const h = Number(/--hud-strip-h: (\d+)px/.exec(playCss)[1])
  assert.ok(h >= 24 && h <= 32, `razor slim (${h} px)`)
  assert.match(playCss, /html\[data-hud\]:not\(\.driving\) \.police-hud \.ph-health \{ height: var\(--hud-strip-h\);/)
  const pod = /html:not\(\.first\)\[data-hud="wheel"\] #realm \.held \{([^}]*)\}/.exec(playCss)?.[1] ?? ''
  assert.match(pod, /box-sizing: border-box;/, 'its height is its outside')
  assert.match(pod, /block-size: var\(--hud-strip-h, \d+px\);/)
  assert.match(pod, /min-block-size: 0;/, 'and no inherited minimum makes it taller')
  // (The strip of health is border-box too, police-ui.ts: `.police-hud *`.)
  assert.match(read('../games/voxels-world/src/police-ui.ts'), /\.police-hud, \.police-hud \* \{ box-sizing: border-box; \}/)
})
check('the weapon strip is one line, `<mag> / ∞ · NAME` and its silhouette, with no TAB and no ACC', () => {
  assert.match(playCss, /#realm \.held \.wp-read \{ display: flex; align-items: baseline;[^}]*white-space: nowrap;/)
  assert.match(playCss, /#realm \.held\.ammo \.name::before \{ content: '·';/)
  assert.doesNotMatch(play, /['"`]ACC['"`]/)
  assert.doesNotMatch(play, /held\.append\([^)]*kbd|class="kbd"[^\n]*wp-read/)
})
check('the wanted pod is the strip\'s height, on foot and driving, and tucks directly under the weapon strip', () => {
  assert.match(playCss, /html\[data-hud\] \.police-hud \.ph-wanted \{ height: var\(--hud-strip-h\);/)
  assert.match(playCss, /html\[data-hud="wheel"\]:not\(\.driving\):not\(\.holstered\):not\(\.first\) \.police-hud \.ph-wanted \{ top: calc\(var\(--wp-top, var\(--vx-hud-edge-top, 9px\)\) \+ var\(--hud-strip-h\) \+ \d+px\); \}/)
})
check('the weapon strip goes while holstered, and stays (dimmed and blurred with the other pods) while the wheel is open', () => {
  assert.match(playCss, /html:not\(\.first\)\[data-hud="wheel"\]\.holstered #realm \.held \{ display: none !important; \}/)
  assert.doesNotMatch(playCss, /\.choosing #realm \.held[^{]*\{[^}]*display: none/)
  // Only while the CSS draws the wheel: with the GPU's, the hardware pass keeps these pods on the canvas (#2414).
  const dim = /html\[data-hud\]\.choosing:not\(\[data-vx-wheel-gpu\]\) :is\(([^)]*)\) \{([^}]*)\}/.exec(playCss)
  assert.ok(dim, 'a dim and blur rule while the wheel is open')
  for (const sel of ['#minimap', '.police-hud .ph-health', '.police-hud .ph-wanted', '#realm .held', '#hood-toast']) assert.ok(dim[1].includes(sel), `it covers ${sel}`)
  assert.match(dim[2], /filter: blur\([^;]*opacity\(0\.\d+\)/, 'dimmed by a filter')
  // (An opacity set at this weight beats the district toast's own 0 between arrivals: an empty bezel at half over the sky.)
  for (const m of playCss.matchAll(/\.choosing :is\([^)]*#hood-toast[^)]*\) \{([^}]*)\}/g)) assert.doesNotMatch(m[1], /(^|;)\s*opacity:/, 'it never sets opacity, so what is hidden stays hidden')
})
check('on foot every housing wears the chosen enclosure, opaque under reduced transparency', () => {
  const sel = ':is(#minimap, .police-hud, #realm .held, #hood-toast, [data-panel="stunts"], [data-panel="bay-run"], [data-panel="north-beach"], [data-panel="free-roam"])'
  assert.ok(playCss.includes(`html[data-hud][data-vx-enclosure] ${sel} { --vx-hw-glass: var(--dh-enc-glass);`), 'the tint, on foot and driving')
  assert.ok(playCss.includes(`html[data-hud][data-vx-solid="1"][data-vx-enclosure] ${sel} { --vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid); }`))
  assert.ok(playCss.includes(`@media (prefers-reduced-transparency: reduce) { html[data-hud][data-vx-enclosure] ${sel} { --vx-hw-glass: var(--dh-enc-solid);`))
  for (const e of HARDWARE_OPTIONS.enclosure) assert.match(playCss, new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\{[^}]*--dh-enc-trim: linear-gradient`), `${e}'s standoffs`)
  for (const e of ['jade-poly', 'purple-poly']) assert.match(playCss, new RegExp(`html\\[data-vx-enclosure="${e}"\\] \\{[^}]*--dh-enc-trim: linear-gradient\\(135deg, #e3c27c`), `${e} has brass standoffs`)
})

check('every corner piece is one family: the kit\'s housing, smoked glass by the hardware pass, no bolts of its own (#2437)', () => {
  const police = read('../games/voxels-world/src/police-ui.ts'), map = read('page/minimap/system.ts')
  assert.match(play, /'vx-machined', 'sm'|vx-machined sm/, 'the weapon strip')
  for (const pod of ['ph-wanted', 'ph-health']) assert.ok(police.includes(`'${pod} vx-machined sm'`), pod)
  assert.match(map, /class="mm-housing vx-machined sm"[^>]*data-vx-glass/)
  assert.match(police, /setAttribute\('data-vx-glass', ''\)/)
  assert.match(play, /held\.setAttribute\('data-vx-glass', ''\)/)
  assert.match(read('page/living/readout.ts'), /class="dh-bezel"[^>]*data-vx-ring data-vx-glass/)
  assert.doesNotMatch(play, /vx-bolt/)
  for (const m of police.matchAll(/\.ph-(?:health|wanted|stars|health-track) \{([^}]*)\}/g)) assert.doesNotMatch(m[1], /background|border(-radius)?:|clip-path/, 'the housing is the kit\'s, and holds no black box')
})
check('the mission strips wear the HUD\'s housing and the kit\'s keys, with no colours of their own (#2437)', () => {
  const at = '../games/voxels-world/places/sf/'
  for (const f of ['north-beach-ui.ts', 'free-roam-ui.ts', 'intro/run-ui.ts']) {
    const src = read(at + f)
    assert.match(src, /class="vx-event-banner vx-machined" data-vx-glass/, f)
    assert.match(src, /vxSurface = 'hardware'/, f)
    for (const [tag] of src.matchAll(/<button[^>]*>/g)) assert.match(tag, /class="vx-hw-key"/, `${f}: ${tag}`)
  }
  for (const line of read('page/index.html').split('\n').filter((l) => /^\s*(:is\()?\[data-panel="(bay-run|north-beach|free-roam)"\]/.test(l))) assert.doesNotMatch(line.replace(/var\([^()]*\)/g, ''), /#[0-9a-f]{3,8}\b|rgba?\(|border-radius/i, line.trim().slice(0, 90))
})
check('the HUD writes in the kit\'s face: no font token that is defined nowhere (#2437)', () => {
  // The street's name fell back to the system's face for want of a --vx-font-ui.
  const css = read('kit/voxelmorphism.css') + read('page/index.html') + readPlayHud() + mapSrcOf()
  for (const [, name] of css.matchAll(/font[^;{}]*var\((--vx-(?:font|mono)[\w-]*)/g)) assert.ok(new RegExp(`${name}:`).test(css), `${name} is used and never set`)
})

console.log('\n4. The minimap\'s header and the district toast')
const { crossStreet, TOAST_MS } = await import('../page/minimap.ts')
const { gpsHeaderView } = await import('../page/hud-shell.ts')
const mapSrc = read('page/minimap/minimap.css') + read('page/minimap/system.ts')
const mapCss = stripComments(read('page/minimap/minimap.css'))
check('the header is the street and its cross street, never a house number', () => {
  const line = 'Columbus Ave · 626 Vallejo St'
  assert.equal(crossStreet(line), 'Vallejo St')
  assert.deepEqual(gpsHeaderView({ street: line, hood: crossStreet(line), driving: false, turn: null, unit: 'mph' }), { kind: 'place', words: 'Columbus Ave · Vallejo St' })
  assert.equal(crossStreet('Valencia St · 742 Valencia St'), null, 'an address on the same street is no cross street')
  assert.equal(crossStreet('24th St · 3200-3204 24th St'), null)
  assert.equal(crossStreet('Market St'), null)
  assert.equal(crossStreet('3rd St · 12B King St'), 'King St')
  assert.match(mapSrc, /gpsHeaderView\(\{ street: line, hood: crossStreet\(line\), driving, turn, unit: headUnit \}\)/, 'the header is given it')
})
check('the header sits inside one housing with the map: one shadow, no seam, no M keycap on the desk', () => {
  const over = /@media \(pointer: fine\) \{ html\.mm-headed:not\(\.first\):not\(\.scoped\) #minimap \{ --mm-over: calc\(-1 \* var\(--mm-head-h\)\); \} \}/
  assert.match(mapCss, over, 'the housing reaches up behind the header, and not through a scope')
  for (const part of ['#minimap .mm-housing', '#minimap::before']) assert.match(mapCss, new RegExp(`${part.replace(/[.]/g, '\\.')} \\{[^}]*inset: var\\(--mm-over\\) 0 0;`), `${part} is the whole housing`)
  const paint = /(^|;|\{)\s*(background|box-shadow|border(-radius)?|backdrop-filter):/
  for (const m of mapCss.matchAll(/(?:^|\n)[^\n{}]*#minimap(?: \.mm-head)?(?:\.turn)? \{([^}]*)\}/g)) assert.doesNotMatch(m[1], paint, 'only the housing is painted as one')
  assert.match(mapCss, /html\.mm-headed #minimap \.mm-key \{ display: none; \}/)
  assert.doesNotMatch(mapSrc, /mm-screw|glazed-ceramic/, 'no screws under the corners\' pips, no finish of its own')
})
// The :has() list can contain several :not([hidden]) arguments. Stop at the rule boundary.
const toastHide = /html:is\(([^)]*)\) #hood-toast,\s*html:has\(([^{}]+)\) #hood-toast \{ visibility: hidden; \}/.exec(mapCss)
check('the district toast is brief, slim, and steps aside for the intro, the map, the scope and the time-stop key', () => {
  assert.ok(TOAST_MS >= 2000 && TOAST_MS <= 3000, `${TOAST_MS} ms`)
  assert.match(mapCss, /#hood-toast \{[^}]*block-size: var\(--hud-strip-h, \d+px\);[^}]*opacity: 0;/)
  assert.match(mapCss, /#hood-toast\.on \{ opacity: 1;/)
  const hide = toastHide
  assert.ok(hide, 'a hide rule')
  for (const c of ['.first', '.map-open', '.scoped', '.auto-store-open']) assert.ok(hide[1].includes(c), c)
  assert.ok(hide[2].includes('.time-stop-pill'))
  assert.ok(hide[2].includes('[data-panel="free-roam"]:not([hidden])'), 'steps aside for free-roam dare banner (#1479)')
  assert.match(mapSrc, /const toastText = toast\.appendChild\(document\.createTextNode\(''\)\)/, 'written into a kept text node (#974)')
  assert.match(mapSrc, /seen === hoodSeen && seen !== toastHood/, 'a new neighbourhood counts once two looks agree')
  // (Its expiry is its own timer: the header's update stops while the map is docked in the car's screen or hidden, and a
  // toast put away only there would stay up.)
  assert.match(mapSrc, /toastTimer = setTimeout\(\(\) => \{ toastTimer = null; toast\.classList\.remove\('on'\) \}, TOAST_MS\)/)
  assert.doesNotMatch(mapSrc, /toastUntil/)
})

console.log('\n5. The district toast')
check('the district toast yields to a notice and to the arrival\'s title, which share the top centre', () => {
  const hide = toastHide
  assert.ok(hide, 'a hide rule')
  const has = hide[2].split(',').map((s) => s.trim())
  assert.ok(has.includes('#notices p'), 'while a notice is up')
  assert.ok(has.includes('[data-panel="powered-strike"]'), 'while charging or showing the result of a strike')
  assert.ok(has.includes('#entry-title.on'), 'while the arrival\'s title is up')
  assert.ok(hide[1].split(',').map((s) => s.trim()).includes('.arriving'), 'and through the arrival itself')
  // (What those selectors name is what the page makes.)
  const hudSrc = read('page/hud.ts'), entrySrc = read('page/entry.ts')
  assert.match(hudSrc, /notices = el\('div', 'notices'\)/)
  assert.match(hudSrc, /const n = document\.createElement\('p'\)[\s\S]{0,900}?notices\.append\(n\)/)
  assert.match(entrySrc, /titleEl\.id = 'entry-title'/)
  assert.match(entrySrc, /titleEl\.classList\.add\('on'\)/)
  assert.match(entrySrc, /classList\.toggle\('arriving', on\)/)
})

console.log(failures.length ? `\nonfoot-radial-craft: ${failures.length} failed` : `\nonfoot-radial-craft: ${passed} checks passed`)
process.exit(failures.length ? 1 : 0)
