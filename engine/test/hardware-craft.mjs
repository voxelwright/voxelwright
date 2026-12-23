import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { components, listeners } from '../kit/src/index.js'
import {
  HARDWARE_BUILD_KEY, HARDWARE_OPTIONS, HARDWARE_PICKED_KEY, HARDWARE_PRESETS, SWITCH_SOUNDS,
  applyHardwareBuild, hardwareSwitchSound, linkWithFinish, loadHardwareBuild, resolveHardwareBuild, saveHardwareBuild, takeFinish,
} from '../kit/src/core/hardware-theme.js'
import { bindHardwareRange, mountStereoVu } from '../kit/src/core/hardware-controls.js'
import { HARDWARE_CSS_FILES, hardwareCss } from '../kit/tools/css.mjs'
import { auditionSwitchSound, cue, sound, synthesizeSwitchStroke, volume } from '../kit/src/core/sound.js'

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
const cssSource = hardwareCss()
const css = cssSource.replace(/\/\*[\s\S]*?\*\//g, '')
const attrs = {
  enclosure: 'enclosure', keycapMaterial: 'keycap-material', lightingMode: 'lighting-mode',
  lightingColor: 'lighting-color', lightingBrightness: 'lighting-brightness', hardwareFinish: 'hardware-finish',
  deskMat: 'desk-mat', syncMatToEnclosure: 'sync-mat-to-enclosure', switchSound: 'switch-sound',
}

const expected = {
  'obsidian-walnut': ['Obsidian & Walnut', 'graphite-walnut', 'sculpted-pbt', 'steady', '#FF4726', 'brass-gunmetal', 'dark-weave'],
  'prism-poly': ['Prism Poly', 'smoke-poly', 'clear-poly', 'spectrum', '#4BE8FF', 'silver-chrome', 'slate-navy'],
  'bay-mist-horizon': ['Bay Mist Horizon', 'walnut-bronze', 'ridgeline-pbt', 'steady', '#FF9E3B', 'brushed-brass', 'oatmeal'],
  'carbon-low-pro': ['Carbon Low-Pro', 'forged-carbon', 'low-profile-pbt', 'steady', '#4BE8FF', 'silver-titanium', 'sf-topo'],
  'glossy-white-ceramic': ['Glossy White Ceramic', 'glazed-ceramic', 'glazed-ceramic', 'steady', '#FF4726', 'mirror-chrome', 'dove-felt'],
  'atomic-jade': ['Atomic Jade', 'jade-poly', 'frosted-jade', 'steady', '#FF7A2F', 'satin-brass', 'dark-weave'],
  'atomic-purple': ['Atomic Purple', 'purple-poly', 'frosted-purple', 'steady', '#4BE8FF', 'blasted-chrome', 'plum'],
}

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...css.matchAll(new RegExp(`(?<=^|[{},])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))]
  assert.ok(matches.length, `missing CSS rule ${selector}`)
  return matches.map((match) => match[1]).join('\n')
}

const ownerDocument = { createElement: () => new ElementStub() }
class ElementStub extends EventTarget {
  ownerDocument = ownerDocument
  attributes = new Map()
  children = []
  properties = new Map()
  style = { setProperty: (key, value) => this.properties.set(key, value) }
  append(child) { this.children.push(child); child.parentElement = this }
  replaceChildren(...children) { this.children = []; for (const child of children) this.append(child) }
  setAttribute(key, value) { this.attributes.set(key, value) }
  getAttribute(key) { return this.attributes.get(key) ?? null }
  toggleAttribute(key, enabled) { if (enabled) this.setAttribute(key, ''); else this.attributes.delete(key) }
  closest(selector) {
    const match = /^\[([\w-]+)="([^"]+)"\]$/.exec(selector)
    assert.ok(match, `unsupported test DOM selector ${selector}`)
    return this.getAttribute(match[1]) === match[2] ? this : this.parentElement?.closest(selector) ?? null
  }
}

function surface(kind = 'hardware') {
  const root = new ElementStub()
  root.setAttribute('data-vx-surface', kind)
  return root
}

function memoryStorage() {
  const values = new Map()
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
}

test('seven complete, validated presets match the launch palette', () => {
  assert.deepEqual(Object.keys(HARDWARE_PRESETS), Object.keys(expected))
  assert.deepEqual(resolveHardwareBuild(), HARDWARE_PRESETS['obsidian-walnut'].build)
})

for (const [id, [name, enclosure, keycapMaterial, lightingMode, lightingColor, hardwareFinish, deskMat]] of Object.entries(expected)) {
  test(`${name} maps all nine axes to storage and to the hardware root`, () => {
    const { name: label, build } = HARDWARE_PRESETS[id]
    assert.equal(label, name)
    assert.deepEqual([build.enclosure, build.keycapMaterial, build.lightingMode, build.lightingColor, build.hardwareFinish, build.deskMat],
      [enclosure, keycapMaterial, lightingMode, lightingColor, hardwareFinish, deskMat])
    assert.equal(build.switchSound, 'tactile-brown')
    assert.deepEqual(Object.keys(build), Object.keys(attrs))
    const storage = memoryStorage()
    const root = surface()
    assert.deepEqual(saveHardwareBuild(build, storage), build)
    assert.deepEqual(JSON.parse(storage.getItem('vw.hwBuild')), build)
    assert.deepEqual(applyHardwareBuild(root, loadHardwareBuild(storage)), build)
    for (const [key, attribute] of Object.entries(attrs)) assert.equal(root.getAttribute('data-vx-' + attribute), String(build[key]))
    assert.equal(root.properties.get('--vx-craft-led'), lightingColor)
    assert.equal(root.properties.get('--vx-craft-brightness'), String(build.lightingBrightness))
    assert.equal(root.getAttribute('data-vx-mat'), id === 'atomic-jade' ? 'forest-weave' : deskMat)
    for (const key of ['enclosure', 'keycapMaterial', 'hardwareFinish', 'deskMat']) {
      const token = key === 'deskMat' ? 'mat' : attrs[key]
      const defaultValue = HARDWARE_PRESETS['obsidian-walnut'].build[key]
      if (build[key] !== defaultValue) assert.ok(css.includes(`[data-vx-${token}="${build[key]}"]`), `unpainted ${key}`)
    }
  })
}

test('changing one axis preserves every other axis and the independent mat choice', () => {
  const root = surface()
  const { build } = HARDWARE_PRESETS['atomic-jade']
  const custom = {
    enclosure: 'glazed-ceramic', keycapMaterial: 'clear-poly', lightingMode: 'off', lightingColor: '#733BDD',
    lightingBrightness: 0, hardwareFinish: 'silver-titanium', deskMat: 'plum',
    syncMatToEnclosure: false, switchSound: 'silent-thock',
  }
  for (const [key, value] of Object.entries(custom)) {
    assert.deepEqual(resolveHardwareBuild({ ...build, [key]: value }), { ...build, [key]: value })
  }
  assert.deepEqual(applyHardwareBuild(root, custom), custom)
  assert.equal(root.getAttribute('data-vx-mat'), 'plum')
  assert.equal(hardwareSwitchSound(root), 'silent-thock')
  applyHardwareBuild(root, { ...custom, syncMatToEnclosure: true })
  assert.equal(root.getAttribute('data-vx-mat'), 'dove-felt')
  assert.equal(root.getAttribute('data-vx-desk-mat'), 'plum')
  assert.match(rule(':scope[data-vx-lighting-mode="off"]'), /--vx-craft-power: 0;/)
  assert.match(rule('.vx-craft-led::after'), /var\(--vx-lamp-2/, 'spectrum works without a smoke enclosure')
})

test('missing or broken storage falls back and bad axes normalize independently', () => {
  const defaults = HARDWARE_PRESETS['obsidian-walnut'].build
  const storage = memoryStorage()
  for (const payload of ['{', 'null', '[]', '{"enclosure":"__proto__","switchSound":"toString","lightingColor":"red"}']) {
    storage.setItem(HARDWARE_BUILD_KEY, payload)
    assert.deepEqual(loadHardwareBuild(storage), defaults)
  }
  const blocked = { getItem() { throw Error('blocked') }, setItem() { throw Error('blocked') } }
  assert.deepEqual(loadHardwareBuild(blocked), defaults)
  assert.deepEqual(saveHardwareBuild({ lightingBrightness: 3, lightingColor: '#fF2300' }, blocked), {
    ...defaults, lightingBrightness: 1, lightingColor: '#FF2300',
  })
  assert.equal(resolveHardwareBuild({ lightingBrightness: -3 }).lightingBrightness, 0)
  assert.deepEqual(resolveHardwareBuild({ enclosure: 'smoke-poly', switchSound: { toString: null } }), {
    ...defaults, enclosure: 'smoke-poly',
  })
  assert.equal(HARDWARE_OPTIONS.lightingMode.length, 3)
})

// Two sites, each with a storage of its own (#2436): the finish goes from one to the other on a link.
const site = (href = 'https://b.example/blog/') => {
  const win = { location: new URL(href), history: { state: { kept: 1 }, replaceState(state, _, to) { assert.equal(state, this.state); win.location = new URL(to, win.location) } }, localStorage: memoryStorage() }
  return win
}
const arrive = (win, href) => { win.location = new URL(href); return takeFinish(win) }
const wears = (win) => loadHardwareBuild(win.localStorage).enclosure
const pickedAt = (win, at) => win.localStorage.setItem(HARDWARE_PICKED_KEY, String(at))

test('every finish crosses to another site on a link, and leaves nothing in the address', () => {
  for (const [id, { build }] of Object.entries(HARDWARE_PRESETS)) {
    const game = site(), blog = site()
    assert.equal(linkWithFinish('https://b.example/blog/', game.localStorage), 'https://b.example/blog/', 'never picked: the plain address')
    saveHardwareBuild(build, game.localStorage)
    const href = linkWithFinish('https://b.example/blog/?a=1', game.localStorage)
    assert.match(href, new RegExp(`^https://b\\.example/blog/\\?a=1#finish=${id}\\.[0-9a-z]+$`))
    assert.equal(arrive(blog, href), id)
    assert.equal(blog.location.href, 'https://b.example/blog/?a=1')
    assert.deepEqual(loadHardwareBuild(blog.localStorage), build)
    assert.equal(blog.localStorage.getItem(HARDWARE_PICKED_KEY), game.localStorage.getItem(HARDWARE_PICKED_KEY), 'it stays as old as the pick')
  }
})

test('the newest pick wins, whichever site it was made on', () => {
  const game = site(), blog = site()
  saveHardwareBuild(HARDWARE_PRESETS['atomic-jade'].build, game.localStorage); pickedAt(game, 2000)
  saveHardwareBuild({ ...HARDWARE_PRESETS['atomic-purple'].build, switchSound: 'clicky-blue' }, blog.localStorage); pickedAt(blog, 1000)
  // The blog's older pick does not undo the game's.
  assert.equal(arrive(game, linkWithFinish('https://a.example/', blog.localStorage)), null)
  assert.equal(wears(game), 'jade-poly')
  // The game's newer one is put on the blog, whose switch sound stays its own.
  assert.equal(arrive(blog, linkWithFinish('https://b.example/blog/', game.localStorage)), 'atomic-jade')
  assert.equal(wears(blog), 'jade-poly')
  assert.equal(loadHardwareBuild(blog.localStorage).switchSound, 'clicky-blue')
  // A link pressed twice says what is worn when it is pressed.
  const first = linkWithFinish('https://b.example/blog/', game.localStorage)
  saveHardwareBuild(HARDWARE_PRESETS['prism-poly'].build, game.localStorage)
  assert.match(linkWithFinish(first, game.localStorage), /^https:\/\/b\.example\/blog\/#finish=prism-poly\.[0-9a-z]+$/)
})

test('fittings of the same build survive the trip, and a bad address changes nothing', () => {
  const blog = site(), mine = { ...HARDWARE_PRESETS['atomic-jade'].build, keycapMaterial: 'clear-poly' }
  saveHardwareBuild(mine, blog.localStorage); pickedAt(blog, 1000)
  assert.equal(arrive(blog, 'https://b.example/blog/#finish=atomic-jade.zzzz'), null)
  assert.deepEqual(loadHardwareBuild(blog.localStorage), mine)
  for (const hash of ['#finish=nope.zzzz', '#finish=constructor.zzzz']) {
    pickedAt(blog, 1000)
    assert.equal(arrive(blog, 'https://b.example/blog/' + hash), null, hash)
    assert.equal(blog.location.hash, '')
  }
  // A clock far ahead does not lock the finish: the next pick is still newer, or as new.
  assert.equal(arrive(blog, 'https://b.example/blog/#finish=bay-mist-horizon.zzzzzzzzz'), 'bay-mist-horizon')
  assert.ok(Number(blog.localStorage.getItem(HARDWARE_PICKED_KEY)) <= Date.now() / 1000)
  // Another fragment is the page's own.
  assert.equal(arrive(blog, 'https://b.example/blog/#notes'), null)
  assert.equal(blog.location.hash, '#notes')
  assert.equal(linkWithFinish('https://a.example/#world=abc', blog.localStorage), 'https://a.example/#world=abc')
  const blocked = { getItem() { throw Error('blocked') }, setItem() { throw Error('blocked') } }
  assert.equal(linkWithFinish('https://a.example/', blocked), 'https://a.example/')
  assert.equal(takeFinish({ ...site('https://b.example/#finish=atomic-jade.zz'), localStorage: blocked, history: { replaceState() {} } }), null)
})

test('BayOS and the world map keep software styling even when nested under a build', () => {
  const hardware = surface()
  applyHardwareBuild(hardware, HARDWARE_PRESETS['glossy-white-ceramic'].build)
  for (const id of ['bayos', 'world-map']) {
    const software = surface('software')
    software.setAttribute('id', id)
    hardware.append(software)
    assert.equal(applyHardwareBuild(software, HARDWARE_PRESETS['prism-poly'].build), null)
    const inner = surface()
    software.append(inner)
    assert.equal(applyHardwareBuild(inner), null)
    assert.equal(hardwareSwitchSound(inner), undefined)
    assert.equal(software.attributes.size, 2)
    assert.equal(inner.properties.size, 0)
  }
  for (const page of ['phone', 'minimap']) {
    assert.doesNotMatch(read(`../page/${page}.ts`), /data-vx-surface=["']hardware|applyHardwareBuild|vx-craft-/)
  }
  assert.match(css.trim(), /^@scope \(\[data-vx-surface="hardware"\]:not\(\[data-vx-surface="software"\] \*\)\) to \(\[data-vx-surface="software"\], :scope \[data-vx-surface="hardware"\]\) \{/)
  assert.doesNotMatch(css, /--vx-vermilion:|--vx-hw-ink:|--vx-ink:/)
})

test('dark fittings are present on inactive tabs, unselected rows and unchecked toggles', () => {
  assert.match(rule('.vx-craft-led::before'), /background: [^;]*var\(--vx-lens-dark\)/)
  assert.match(rule('.vx-craft-led'), /--vx-on: 0;/)
  assert.match(rule('.vx-craft-led'), /--_drive: var\(--vx-on\);/)
  assert.match(rule('.vx-craft-led::after'), /opacity: calc\(var\(--_drive\) \*/)
  assert.match(rule('.vx-craft-toggle > input:checked + .vx-craft-toggle-slot .vx-craft-led'), /--vx-on: var\(--vx-craft-power\)/)
})

test('a lamp that is off is still a lens in its own colour, wherever a page styles one', () => {
  const paint = [...read('../page/paint.ts').matchAll(/> \.led(?:,[^{]*)? \{([^}]*(?:\}[^}`]*)?)/g)].map(([, body]) => body)
    .filter((body) => /background:/.test(body))
  assert.ok(paint.length >= 4, 'the paint picker styles its lamps, lit and unlit')
  for (const body of paint) assert.match(/background: ([^;]+);/.exec(body)[1], /--paint-accent/)
  const audio = read('../sound/workbench/public/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
  for (const [, selector, body] of audio.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (/\.vx-craft-led\s*$/.test(selector.trim())) assert.doesNotMatch(body, /background/, `${selector.trim()} leaves its lens to the kit`)
})

test('only a physical press moves the cap, behind the fixed plate lip', () => {
  assert.match(rule('.vx-craft-key'), /box-shadow: var\(--vx-bore\)/)
  assert.match(rule('.vx-craft-cap'), /border-color: var\(--vx-face\)/)
  assert.match(rule('.vx-craft-cap'), /translate: 0 calc\(var\(--vx-press\) \* var\(--vx-craft-rise\)\)/)
  assert.match(rule('.vx-craft-cap'), /clip-path: inset\([^;]*var\(--vx-press\)/)
  for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    // a finger, or the panel it opened: a disclosure trigger stays down while its panel is open (SPEC.md)
    if (/--vx-press: 1/.test(match[2])) assert.match(match[1].trim(), /\.vx-craft-key:active:not\(:disabled|^\.vx-craft-key\[aria-expanded="true"\], \[open\] > summary\.vx-craft-key$/)
    if (/vx-craft-key.*\[aria-(?:selected|pressed)/.test(match[1])) assert.doesNotMatch(match[2], /transform:|translate:|--vx-press/)
  }
})

test('unlit selections, disabled controls and text-only tab panels remain readable', () => {
  const tab = rule('.vx-craft-key:is([aria-selected="true"], [aria-pressed="true"], [aria-current="true"]) .vx-craft-legend')
  const row = rule('.vx-craft-row:is([aria-selected="true"], [aria-current="true"])::after')
  // a chosen key is underlined as its lamp goes dark, and only then: at no power the clamp is 100%
  assert.match(tab, /text-decoration: underline solid 2px/)
  assert.match(tab, /currentColor clamp\(0%, 100% - var\(--vx-craft-power\) \* 1000%, 100%\)/)
  assert.match(row, /background: currentColor/)
  assert.doesNotMatch(row, /vx-craft-(power|light)/)
  assert.match(rule(':is(.vx-craft-toggle, .vx-craft-range):has(> input:disabled)'), /opacity: .62;\s*cursor: default;/)
})

test('two calibrated VU rows retain their lenses, headroom, and semantic zones in every build', () => {
  for (const { build } of Object.values(HARDWARE_PRESETS)) {
    const root = surface()
    const host = new ElementStub()
    root.append(host)
    applyHardwareBuild(root, { ...build, lightingMode: 'off', lightingBrightness: 0 })
    const meter = mountStereoVu(host)
    assert.equal(host.children.length, 2)
    const [left, right] = host.children
    for (const row of [left, right]) {
      assert.equal(row.getAttribute('role'), 'meter')
      assert.equal(row.getAttribute('aria-valuemin'), '-24')
      assert.equal(row.getAttribute('aria-valuemax'), '0')
      assert.equal(row.children.length, 13)
      assert.ok(row.children.every((lens) => lens.getAttribute('data-on') === null))
      assert.deepEqual(row.children.map((lens) => lens.getAttribute('data-vx-zone')),
        [...Array(8).fill('emerald'), ...Array(3).fill('amber'), ...Array(2).fill('vermilion')])
    }
    const lit = (row) => row.children.filter((lens) => lens.getAttribute('data-on') !== null).length
    meter(-8, -2)
    assert.deepEqual([lit(left), lit(right)], [9, 12])
    meter(-25, 6)
    assert.deepEqual([lit(left), lit(right)], [0, 13])
    assert.match(left.getAttribute('aria-valuetext'), /Below/)
    assert.equal(right.getAttribute('aria-valuenow'), '0')
    meter(-24, NaN)
    assert.deepEqual([lit(left), lit(right)], [1, 0])
  }
  const rowRule = rule('.vx-craft-vu-row .vx-craft-led')
  assert.match(rowRule, /border-radius: 50%/)
  assert.match(rowRule, /--vx-craft-power: 1;/)
  for (const [zone, fill] of Object.entries({ emerald: '#36d977', amber: '#ffbe56', vermilion: '#ff4726' })) {
    assert.ok(rule(`.vx-craft-vu-row [data-vx-zone="${zone}"]`).includes(`--vx-craft-light: ${fill};`))
  }
})

test('clear-cap north and south emitters stop before the legend and white ink clears 4.5:1', () => {
  const scope = ':scope[data-vx-keycap-material="clear-poly"]'
  assert.match(rule(`${scope} .vx-craft-cap::after`), /inset: 0 8% auto;\s*block-size: 23%;/)
  assert.match(rule(`${scope} [data-vx-emitter="south"] .vx-craft-cap::after`), /inset-block: auto 0;/)
  assert.match(rule(`${scope} .vx-craft-legend`), /color: #fff;\s*background: var\(--vx-craft-clear-legend-bed\);/)
  const channels = rule(scope).match(/--vx-craft-clear-legend-bed: #(\w{2})(\w{2})(\w{2});/).slice(1)
  const [r, g, b] = channels.map((hex) => ((parseInt(hex, 16) / 255 + .055) / 1.055) ** 2.4)
  assert.ok(1.05 / (.05 + .2126 * r + .7152 * g + .0722 * b) >= 4.5)
  assert.match(rule(':scope:is([data-vx-keycap-material="frosted-jade"], [data-vx-keycap-material="frosted-purple"]) .vx-craft-key:not([data-cap]) > .vx-craft-cap::before'), /--_stem: url\(/)
  assert.match(rule(':scope[data-vx-enclosure="glazed-ceramic"]'), /--vx-craft-bounce: 35%/)
})

test('a cap moulded in its own colour is opaque and picks the ink that reads on it', () => {
  const moulded = rule('.vx-craft-key[data-cap]')
  const [, dark, turn] = moulded.match(/oklch\(from var\(--cap\) clamp\((\.\d+), \((\.\d+) - l\) \* 1000, 1\)/).map(Number)
  const linear = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
  const lightness = ([r, g, b]) => .2104542553 * Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b)
    + .793617785 * Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b) - .0040720468 * Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b)
  // the four caps of the finish bench, then a deep navy, a deep green and a pale cream
  for (const hex of ['#c47c3c', '#3a95ac', '#aa86c9', '#da5b35', '#22335c', '#1d4a36', '#e8dcc0']) {
    const [r, g, b] = linear(hex), cap = .2126 * r + .7152 * g + .0722 * b
    const ink = lightness([r, g, b]) > turn ? dark ** 3 : 1
    assert.ok((Math.max(cap, ink) + .05) / (Math.min(cap, ink) + .05) >= 4.5, `the legend is lost on ${hex}`)
  }
  assert.match(rule(':scope[data-vx-keycap-material="clear-poly"] .vx-craft-key[data-cap] .vx-craft-legend'), /background: none/)
})

test('3D shortcuts and the aperture use fixed top faces and clipping lips', () => {
  assert.match(rule('kbd.vx-craft-kbd'), /background: var\(--vx-craft-cap\);/)
  assert.match(rule('kbd.vx-craft-kbd'), /border-block-end: 3px solid var\(--vx-craft-skirt\)/)
  assert.match(rule('.vx-craft-aperture .vx-scroll-well'), /overflow: hidden/)
  assert.match(rule('.vx-craft-aperture .vx-scroll-well::after'), /inset-block: auto 0/)
  assert.match(rule('.vx-craft-aperture .vx-scroll-bar:not([data-vx-live])'), /repeating-linear-gradient/)
  assert.match(rule('.vx-craft-aperture .vx-scroll-bar:not([data-vx-live])::after'), /clip-path: polygon/)
  assert.match(read('../kit/css/scroll-area.css'), /\.vx-scroll-bar:not\(\[data-vx-live\]\)::after\s*\{[^}]*--_len[^}]*--_at/)
})

test('a knob turns under a light that stays put', () => {
  for (const part of ['.vx-craft-knob', '.vx-craft-knob::before']) assert.doesNotMatch(rule(part), /(?:^|[;\s])(?:rotate|transform):/, `${part} carries the sheen round with it`)
  assert.match(rule('.vx-craft-knob::after'), /rotate: calc\(-135deg \+ 270deg \* var\(--vx-craft-position, 0\)\)/)
})

test('the ribs of a roller run on from band to band as it turns', () => {
  const ribs = rule('.vx-craft-cylinder::before')
  const pitch = Object.fromEntries([...ribs.matchAll(/--_([a-d]): calc\(([.\d]+) \* var\(--_n\)/g)].map(([, band, share]) => [band, Number(share)]))
  const bands = [...ribs.matchAll(/var\(--_r([a-d])\) ([.\d]+)% \S+ \/ ([.\d]+)%/g)].map(([, band, at, size]) => {
    const start = at / 100 * (100 - size)
    return { band, start, end: start + Number(size), size: Number(size) }
  }).sort((a, b) => a.start - b.start)
  assert.equal(bands.length, 7)
  for (const [i, { band, start, size }] of bands.entries()) {
    // --_n divides the ribs by up to 4 on a short barrel, and each band still holds a whole number
    const count = size / pitch[band]
    assert.ok(Math.abs(count / 4 - Math.round(count / 4)) < .01, `band ${band} holds ${count} ribs`)
    if (i) assert.ok(Math.abs(start - bands[i - 1].end) < .02, `a seam before band ${band}`)
  }
  assert.ok(pitch.a > pitch.b && pitch.b > pitch.c && pitch.c > pitch.d, 'the ribs crowd together toward the ends')
})

test('the recessed smoked scrub strip lights by segment and tracks native range input', () => {
  // a slim slot, dark in every case, with its unlit lamps still in it and a cap that stands out of it
  assert.match(rule('.vx-craft-track'), /background: #0c0e11;/)
  assert.match(rule('.vx-craft-range:not(.vx-craft-roller) > .vx-craft-track:not(:has(> .vx-craft-segments))::before'), /var\(--vx-lens\) var\(--_at\), var\(--vx-lens-dark\) 0/)
  assert.match(rule('.vx-craft-fader-thumb'), /box-shadow: var\(--vx-raised\)/)
  assert.match(rule('.vx-craft-dial-face'), /repeating-conic-gradient/)
  assert.match(rule('.vx-craft-cylinder'), /--vx-craft-position/)

  const segments = Array.from({ length: 8 }, () => new ElementStub())
  const housing = new ElementStub()
  housing.querySelectorAll = () => segments
  housing.classList = { contains: () => false }
  const input = new ElementStub()
  input.closest = () => housing
  Object.assign(input, { min: '-10', max: '10', valueAsNumber: -5 })
  const binding = bindHardwareRange(input)
  const lit = () => segments.filter((segment) => segment.getAttribute('data-on') !== null).length
  assert.equal(lit(), 2)
  input.valueAsNumber = 10
  input.dispatchEvent(new Event('input'))
  assert.equal(housing.properties.get('--vx-craft-position'), '1')
  assert.equal(lit(), 8)
  input.valueAsNumber = -10
  binding.sync()
  assert.equal(lit(), 0)
  binding.dispose()
  input.valueAsNumber = 10
  input.dispatchEvent(new Event('input'))
  assert.equal(lit(), 0)
})

test('a form reset repaints after the default value returns, and never after dispose', async () => {
  const segments = Array.from({ length: 8 }, () => new ElementStub())
  const housing = new ElementStub()
  housing.querySelectorAll = () => segments
  housing.classList = { contains: () => false }
  const input = new ElementStub()
  input.closest = () => housing
  input.form = new ElementStub()
  Object.assign(input, { min: '0', max: '10', valueAsNumber: 10 })
  const binding = bindHardwareRange(input)
  const position = () => housing.properties.get('--vx-craft-position')
  const nextTask = () => new Promise((resolve) => setTimeout(resolve, 5))
  // A browser runs the listener, then its microtasks, and only then restores the default.
  input.form.dispatchEvent(new Event('reset'))
  await Promise.resolve()
  input.valueAsNumber = 5
  await nextTask()
  assert.equal(position(), '0.5')
  input.form.dispatchEvent(new Event('reset'))
  input.valueAsNumber = 0
  binding.dispose()
  await nextTask()
  assert.equal(position(), '0.5')
})

test('the aperture focus ring contrasts with its dark frame in every build', () => {
  const frame = rule('.vx-craft-aperture')
  const luminance = (hex) => [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
    .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0)
  // A literal, so no enclosure's ink can darken it.
  const ring = frame.match(/--vx-focus: (#[0-9a-f]{6});/i)?.[1]
  const back = frame.match(/background: (#[0-9a-f]{6});/i)?.[1]
  assert.ok(ring && back, 'the frame sets a literal focus colour and background')
  assert.ok((luminance(ring) + .05) / (luminance(back) + .05) >= 3, `${ring} on ${back}`)
  assert.match(rule('.vx-craft-aperture .vx-scroll-well:has(.vx-scroll-view:focus-visible)'), /outline: 2px solid var\(--vx-focus\)/)
})

const names = {
  'tactile-brown': 'Tactile Brown', 'linear-red': 'Linear Red',
  'clicky-blue': 'Clicky Blue', 'silent-thock': 'Silent Thock',
}
for (const [id, name] of Object.entries(names)) {
  test(`${name} synthesizes short, finite, unclipped and distinct press/release strokes`, () => {
    assert.deepEqual(SWITCH_SOUNDS, names)
    const stroke = (selected, edge) => synthesizeSwitchStroke(selected, edge, 48000, () => .41)
    const press = stroke(id, 'press')
    const release = stroke(id, 'release')
    for (const pcm of [press, release]) {
      assert.equal(pcm.length, 3600)
      assert.ok(pcm.every((n) => Number.isFinite(n) && Math.abs(n) < 1))
      assert.ok(pcm.some((n) => Math.abs(n) > .05))
      assert.equal(pcm[0], 0)
      assert.equal(Math.abs(pcm.at(-1)), 0)
    }
    assert.notDeepEqual(press, release)
    for (const other of Object.keys(names).filter((key) => key !== id)) assert.notDeepEqual(press, stroke(other, 'press'))
  })
}

test('audition and adopted keys play the same selected profile and the preview stops when hidden', async () => {
  const calls = []
  let stops = 0
  const node = () => ({ connect(destination) { return destination }, disconnect() {} })
  class AudioContext {
    state = 'suspended'
    currentTime = 2
    sampleRate = 44100
    destination = node()
    resumes = 0
    resume() { this.resumes++; this.state = 'running'; return Promise.resolve() }
    suspend() { this.state = 'suspended'; return Promise.resolve() }
    createGain() { return { ...node(), gain: { setValueAtTime() {} } } }
    createBiquadFilter() { return { ...node(), frequency: {}, gain: {} } }
    createBuffer(channels, length, sampleRate) {
      return { channels, length, sampleRate, copyToChannel(pcm) { this.pcm = pcm } }
    }
    createBufferSource() {
      return { ...node(), playbackRate: {}, start(at) { calls.push([at, this.buffer]) }, stop() { stops++ } }
    }
  }
  const view = Object.assign(new EventTarget(), { hidden: false })
  const page = Object.assign(new EventTarget(), { AudioContext })
  const globals = { window: page, document: view, addEventListener: page.addEventListener.bind(page),
    fetch: async () => ({ ok: false, status: 404 }) }
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true })
  try {
    assert.equal(sound(), false)
    assert.equal(await auditionSwitchSound('unknown'), false)
    volume(0)
    assert.equal(await auditionSwitchSound('linear-red'), false)
    volume(1)
    assert.equal(await auditionSwitchSound('clicky-blue'), true)
    assert.equal(sound(), false)
    cue('press', { switchSound: 'clicky-blue' })
    assert.equal(calls.length, 2)
    assert.ok(Math.abs(calls[1][0] - calls[0][0] - .12) < 1e-9)
    assert.ok(calls.every(([, buffer]) => buffer.channels === 1 && buffer.pcm.length === buffer.length))

    const root = surface()
    const key = Object.assign(new ElementStub(), { matches: () => false, type: 'button' })
    root.append(key)
    applyHardwareBuild(root, { switchSound: 'clicky-blue' })
    const on = listeners()
    const reset = components.find(({ name }) => name === 'hardware-stroke').plain(key, on)
    sound(true)
    const send = (type, props) => key.dispatchEvent(Object.assign(new Event(type), props))
    send('pointerdown', { button: 0, pointerId: 1 })
    send('pointerup', { pointerId: 1 })
    assert.deepEqual(calls.slice(2).map(([, buffer]) => buffer), calls.slice(0, 2).map(([, buffer]) => buffer))
    applyHardwareBuild(root, { switchSound: 'linear-red' })
    send('keydown', { key: ' ', repeat: false })
    send('blur')
    send('keyup', { key: ' ' })
    assert.equal(calls.length, 5, 'a cancelled stroke has no release')
    assert.notEqual(calls[4][1], calls[0][1], 'changing the root switches profiles live')
    reset()
    on.done()
    view.hidden = true
    view.dispatchEvent(new Event('visibilitychange'))
    assert.equal(stops, 2)
    assert.equal(await auditionSwitchSound('linear-red'), false)
    sound(false)
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('the generated stylesheet carries the same scoped hardware layer', () => {
  const sheet = read('../kit/voxelmorphism.css')
  for (const name of HARDWARE_CSS_FILES) assert.ok(sheet.includes(read(`../kit/css/${name}`).trim()), `${name}: run node engine/kit/tools/css.mjs`)
  const entry = read('../kit/src/index.js')
  for (const api of ['applyHardwareBuild', 'mountStereoVu', 'bindHardwareRange', 'auditionSwitchSound']) assert.ok(entry.includes(api))
})
