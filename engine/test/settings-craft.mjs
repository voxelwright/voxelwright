// The Esc Settings console's hardware craft (#1372, page/settings-console.ts, page/realm-ui.ts) in plain Node, no browser:
//   - it wears each of the seven #1351 Finish & Fittings builds (`vw.hwBuild`), and follows a change from another tab
//     (`storage`), a return from `/studio/finish` (`focus`, `visibilitychange`) and a picker in this tab (`vw:hw-build`);
//     the badge names the build, and the see-through builds show their board (traces, copper, brass standoffs, stems);
//   - every tab and option key has a milled LED groove that is dark at rest and lit only when chosen, and the lit colour is
//     the colour-vision accent, else the build's LED, else Vermilion; a chosen key also presses down, so lights-off builds
//     still show it;
//   - TIME OF DAY is a metal cap in a milled slot over a segmented LED strip on a dark trough, with 00:00 to 24:00 ticks
//     and an amber OLED clock; Hold to reset world fills a red groove in its face;
//   - the header's Studio key (carved S legend, READY pinhole) and build badge lead to /studio and /studio/finish through
//     one hook, and S works only while no text field has the keys; touch shows no S;
//   - on a phone: a 3×2 tab bank, a 3×2 footer bank, a recessed aperture between them whose milled scrollbar follows the
//     scroll both ways, and side cheeks inside the safe area;
//   - #1331's rail still lights exactly one tab, the focused one, however the focus moves;
//   - by arithmetic on the sheets' own sizes: in the first view's phone and desktop docks the header's rows fit, the faders
//     keep 100px, no hour labels touch and "SF now" fits; on a phone "Hold to reset world" fits its footer key.
//
//   node test/settings-craft.mjs
import { clockFace } from '../page/hw-ui/clock.ts'
import { ENCLOSURES } from '../page/hw-ui/theme.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HARDWARE_BUILD_KEY, HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'
import {
  apertureScrollFor, apertureThumb, badgeFor, bindApertureScrollbar, bindBankCues, bindHardwareBuild, craftHeaderMarkup, createTabRail, faderMarks, FINISH_ROUTE, FINISH_TILES, finishTilesMarkup,
  HARDWARE_BADGES, HARDWARE_BUILD_EVENT, isStudioShortcut, isTextEntry, KBD_HINTS_MARKUP, navigateSettings, SETTINGS_CRAFT_CSS, SETTINGS_TABS,
  onSettingsNavigator, setSettingsNavigator, STUDIO_ROUTE, studioReachable, tabKeyMarkup, TRANSLUCENT_ENCLOSURES, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN, wearFinish,
} from '../page/settings-console.ts'
import { hardwareCss } from '../kit/tools/css.mjs'
import { here } from './kit.mjs'
import { realmSource as rui } from './realm-ui-source.mjs'

const failures = []
const check = (what, fn) => {
  try {
    fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    console.log(`  FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`)
    failures.push(what)
  }
}
const memStorage = () => {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, removeItem: (k) => { m.delete(k) } }
}
const events = () => {
  const ls = new Map()
  return {
    addEventListener: (t, f) => { if (!ls.has(t)) ls.set(t, new Set()); ls.get(t).add(f) },
    removeEventListener: (t, f) => { ls.get(t)?.delete(f) },
    fire: (t, e = {}) => { for (const f of ls.get(t) ?? []) f(e) },
    count: () => [...ls.values()].reduce((n, s) => n + s.size, 0),
  }
}
const textEl = () => {
  const attrs = new Map()
  return { textContent: '', attrs, setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: (k) => attrs.get(k) ?? null }
}
/** A stand-in for #realm-sky: attributes, inline custom properties, the badge's three parts and the finish tiles. */
function craftRoot({ software = false } = {}) {
  const attrs = new Map(), props = new Map()
  const parts = { '.esc-badge-long': [textEl()], '.esc-badge-short': [textEl()], '.esc-badge': [textEl()], '.esc-pane > .esc-field': [textEl()], '.fin-chip': FINISH_TILES.map((t) => { const el = textEl(); el.setAttribute('data-enclosure', t.enclosure); return el }) }
  return {
    attrs, props, parts,
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    toggleAttribute: (k, on) => { if (on) attrs.set(k, ''); else attrs.delete(k); return !!on },
    closest: (sel) => (software && sel.includes('software') ? {} : null),
    style: { setProperty: (k, v) => props.set(k, String(v)) },
    querySelectorAll: (sel) => parts[sel] ?? [],
  }
}
const css = SETTINGS_CRAFT_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
const rules = (selRe) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] })).filter((r) => selRe.test(r.sel))
const one = (selRe) => { const r = rules(selRe); assert.ok(r.length, `no rule matches ${selRe}`); return r.map((x) => x.body).join('\n') }
/** The body of an `@media` block (one level of nesting) whose query matches `queryRe`. */
const media = (queryRe) => {
  const out = []
  for (const m of css.matchAll(/@media([^{]+)\{/g)) {
    if (!queryRe.test(m[1])) continue
    let depth = 1, i = m.index + m[0].length
    const start = i
    while (depth && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++ }
    out.push(css.slice(start, i - 1))
  }
  assert.ok(out.length, `no @media ${queryRe}`)
  return out.join('\n')
}

// ── 1. The seven builds ──

const PRESET_ENCLOSURE = Object.fromEntries(Object.entries(HARDWARE_PRESETS).map(([id, p]) => [id, p.build.enclosure]))

check('all seven #1351 builds are named on the badge, whole on a desktop and one word on a phone', () => {
  assert.equal(Object.keys(HARDWARE_PRESETS).length, 7)
  const want = {
    'obsidian-walnut': ['Obsidian · Walnut', 'Obsidian'], 'prism-poly': ['Prism Poly', 'Prism'], 'bay-mist-horizon': ['Bay Mist Horizon', 'Bay Mist'],
    'carbon-low-pro': ['Carbon Low-Pro', 'Carbon'], 'glossy-white-ceramic': ['Glossy White Ceramic', 'Ceramic'], 'atomic-jade': ['Atomic Jade', 'Jade'],
    'atomic-purple': ['Atomic Purple', 'Purple'],
  }
  for (const [id, [long, short]] of Object.entries(want)) assert.deepEqual(badgeFor(PRESET_ENCLOSURE[id]), { long, short }, id)
  assert.equal(Object.keys(HARDWARE_BADGES).length, 7)
  assert.deepEqual(badgeFor('not-a-build'), badgeFor('graphite-walnut'), 'an unknown enclosure reads as the default build')
})

check('the console wears each saved build: hardware surface, its attributes and LED colour, badge words, see-through flag', () => {
  for (const [id, preset] of Object.entries(HARDWARE_PRESETS)) {
    const storage = memStorage()
    storage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(preset.build))
    const root = craftRoot()
    const b = bindHardwareBuild({ root, storage })
    assert.equal(root.attrs.get('data-vx-surface'), 'hardware', id)
    assert.equal(root.attrs.get('data-vx-enclosure'), preset.build.enclosure, id)
    assert.equal(root.attrs.get('data-vx-keycap-material'), preset.build.keycapMaterial, id)
    assert.equal(root.props.get('--vx-craft-led'), preset.build.lightingColor, id)
    assert.equal(root.parts['.esc-badge-long'][0].textContent, badgeFor(preset.build.enclosure).long, id)
    assert.equal(root.parts['.esc-badge-short'][0].textContent, badgeFor(preset.build.enclosure).short, id)
    assert.equal(root.parts['.esc-badge'][0].attrs.get('aria-label'), `Hardware finish: ${badgeFor(preset.build.enclosure).long}. Change it`)
    assert.deepEqual(root.parts['.fin-chip'].filter((el) => el.getAttribute('aria-pressed') === 'true').map((el) => el.getAttribute('data-enclosure')), [preset.build.enclosure], `${id}: its tile is the pressed one`)
    const seeThrough = ['prism-poly', 'atomic-jade', 'atomic-purple'].includes(id)
    assert.equal(root.attrs.has('data-esc-translucent'), seeThrough, `${id} translucent`)
    b.dispose()
  }
  assert.deepEqual([...TRANSLUCENT_ENCLOSURES].sort(), ['jade-poly', 'purple-poly', 'smoke-poly'])
})

check('the build follows storage (its own key only), focus, visibilitychange and an in-tab picker; dispose stops it', () => {
  const storage = memStorage(), win = events(), doc = events(), root = craftRoot()
  const b = bindHardwareBuild({ root, storage, win, doc })
  assert.equal(root.attrs.get('data-vx-enclosure'), 'graphite-walnut', 'nothing saved is Obsidian & Walnut')
  const swap = (id) => storage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(HARDWARE_PRESETS[id].build))
  const bay = root.parts['.esc-pane > .esc-field'][0]
  swap('atomic-jade')
  win.fire('storage', { key: 'vw.other' })
  assert.equal(root.attrs.get('data-vx-enclosure'), 'graphite-walnut', 'another key is not ours')
  win.fire('storage', { key: HARDWARE_BUILD_KEY })
  assert.equal(root.attrs.get('data-vx-enclosure'), 'jade-poly')
  assert.equal(root.props.get('--vx-craft-led'), '#FF7A2F', 'Atomic Jade lights tangerine-amber')
  assert.equal(bay.attrs.get('data-vx-hw'), 'cavity', 'the clear build draws frost below the switches')
  assert.ok(bay.attrs.has('data-vx-flush'))
  swap('glossy-white-ceramic'); win.fire('focus')
  assert.equal(bay.attrs.get('data-vx-hw'), 'none', 'the opaque finish recovers its own well')
  assert.equal(root.attrs.get('data-vx-enclosure'), 'glazed-ceramic')
  swap('carbon-low-pro'); doc.fire('visibilitychange')
  assert.equal(root.attrs.get('data-vx-enclosure'), 'forged-carbon')
  swap('atomic-purple'); win.fire(HARDWARE_BUILD_EVENT)
  assert.equal(root.attrs.get('data-vx-enclosure'), 'purple-poly')
  swap('bay-mist-horizon'); win.fire('storage', { key: null })
  assert.equal(root.attrs.get('data-vx-enclosure'), 'walnut-bronze', 'a cleared storage resyncs')
  swap('prism-poly'); assert.equal(b.sync(), 'smoke-poly', 'opening the console resyncs')
  b.dispose()
  assert.equal(win.count() + doc.count(), 0)
})

check('a software boundary keeps the build off the console, and the badge still names it', () => {
  const storage = memStorage()
  storage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(HARDWARE_PRESETS['atomic-jade'].build))
  const root = craftRoot({ software: true })
  bindHardwareBuild({ root, storage })
  assert.equal(root.attrs.has('data-vx-enclosure'), false)
  assert.equal(root.parts['.esc-badge-long'][0].textContent, 'Atomic Jade')
})

check('the console takes its colours from the build tokens, and the lit colour is accent > build LED > Vermilion', () => {
  const base = one(/^#realm-sky\[data-vx-surface="hardware"\]$/)
  assert.match(base, /--esc-lit:\s*var\(--esc-accent,\s*var\(--vx-craft-light,\s*var\(--vx-vermilion\)\)\)/)
  for (const [tok, from] of [['--vx-hw-ink', '--vx-craft-ink'], ['--vx-hw-cap-top', '--vx-craft-cap'], ['--vx-hw-cap-ink', '--vx-craft-cap-ink'], ['--vx-hw-face', '--vx-craft-plate']]) {
    assert.match(base, new RegExp(`${tok}:\\s*var\\(${from}`), tok)
  }
  assert.match(base, /background:\s*var\(--vx-craft-case\)/, 'the side cheeks are the build\'s case')
  const plate = one(/^#realm-sky\[data-vx-surface="hardware"\] \.esc-plate$/)
  assert.match(readFileSync(join(here, 'kit', 'css', 'hardware-craft.css'), 'utf8'), /--vx-craft-plate:\s*repeating-conic-gradient\([^;]*\) 0 0 \/ \d+px/, 'a build\'s plate carries layer sizes')
  assert.match(plate, /(^|[;\s])background:\s*var\(--vx-craft-plate\)/, 'so it is applied with the shorthand, which also undoes the 16px PCB tile size')
  assert.doesNotMatch(css, /background-image:[^;]*var\(--vx-craft-plate\)/, 'background-image would drop the carbon texture')
  assert.doesNotMatch(plate, /background-size/, 'nothing overrides the layers\' own sizes')
  const deck = one(/^html:not\(\.first\) #realm > #realm-sky\.sky\[data-vx-surface="hardware"\]$/)
  assert.match(deck, /padding:\s*4px var\(--vx-craft-rail/, 'the cheeks win over the two-id play deck rule (padding 3.5px)')
  for (const tok of ['--vx-hw-well', '--vx-hw-rule', '--vx-hw-rim-hi', '--vx-hw-rim-lo']) assert.match(base, new RegExp(`${tok}:`), `${tok} follows the build, not the HUD finish`)
})

check('see-through builds show traces, copper bus lines, brass standoffs and key stems; not under reduced transparency', () => {
  const board = one(/^#realm-sky\[data-esc-translucent\] \.esc-plate::before$/)
  assert.match(board, /z-index:\s*-1/, 'behind the controls')
  assert.match(board, /pointer-events:\s*none/)
  assert.ok((board.match(/radial-gradient\(circle at [^,]+, #ecd08f/g) ?? []).length >= 4, 'brass standoffs')
  assert.ok((board.match(/var\(--esc-copper\)/g) ?? []).length >= 4, 'copper bus lines')
  assert.match(board, /var\(--vx-craft-trace/, 'traces in the build\'s trace colour')
  const stems = one(/^#realm-sky\[data-esc-translucent\] :is\(\.esc-tab/)
  assert.match(stems, /linear-gradient\(var\(--esc-stem\) 0 0\), linear-gradient\(var\(--esc-stem\) 0 0\), var\(--vx-craft-cap\)/)
  assert.match(stems, /text-shadow/, 'legends keep a sharp edge')
  assert.match(media(/prefers-reduced-transparency/), /\.esc-plate::before\s*\{\s*display:\s*none/)
  assert.match(css, /html\[data-vx-solid="1"\] #realm-sky \.esc-plate::before\s*\{\s*display:\s*none/)
  assert.match(media(/prefers-reduced-transparency/), /\[data-esc-translucent\] \.esc-plate\s*\{\s*background-color:\s*#13151a/, 'an opaque backing under the resin')
  assert.match(css, /html\[data-vx-solid="1"\] #realm-sky\[data-esc-translucent\] \.esc-plate\s*\{\s*background-color:\s*#13151a/)
})

// ── 2. Grooves ──

check('every tab key has a groove; it is dark at rest and lit only by aria-selected', () => {
  const m = SETTINGS_TABS.map((t, i) => tabKeyMarkup(t, i === 0)).join('')
  assert.equal((m.match(/<i class="esc-groove" data-vx-hw="groove-led" aria-hidden="true"><\/i>/g) ?? []).length, 6)
  assert.match(one(/^#realm-sky \.esc-groove$/), /background:\s*var\(--esc-groove-dark\)/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \{?$|^#realm-sky\[data-vx-surface="hardware"\]$/), /--esc-groove-dark:\s*linear-gradient\(#0[0-9a-f]{5}, #1[0-9a-f]{5}\)/)
  const lit = one(/^#realm-sky \.esc-tab\[aria-selected="true"\] \.esc-groove$/)
  assert.match(lit, /var\(--esc-lit\)/)
  assert.match(lit, /0 0 [1-4]px var\(--esc-lit-glow\)/, 'the glow stays at the groove')
})

check('GPU rail sockets stay fixed before first paint, through selection and press, at every console size', () => {
  const selector = 'html[data-vx-hwui="1"] #realm-sky[data-vx-gpu-ready] .esc-rail .esc-tab'
  const rule = rules(/\.esc-tab$/).find(r => r.sel === selector)
  assert.ok(rule, 'all tab states must be stable before data-vx-gpu lands')
  assert.match(rule.body, /transform:\s*none;/)
  assert.match(rule.body, /transition-property:\s*opacity;/)
  const before = css.slice(0, css.indexOf(selector))
  assert.equal(before.split('{').length, before.split('}').length, 'keep the rule outside size queries')
})

check('every option key of every bank has a groove (one rule for all banks), lit only by its checked input', () => {
  const rest = one(/^#realm-sky\[data-vx-surface="hardware"\] \.vx-toggle-group > label::after$/)
  assert.match(rest, /content:\s*""/)
  assert.match(rest, /background:\s*var\(--esc-groove-dark\)/)
  assert.doesNotMatch(rest, /--esc-lit/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.vx-toggle-group > label:has\(input:checked\)::after$/), /var\(--esc-lit\)/)
  for (const bank of ['modes', 'weather', 'themes', 'window-fx', 'setups', 'limits', 'upscale-modes', 'vision-bank', 'engine-sound', 'speed-units']) {
    const src = bank === 'speed-units' ? readFileSync(join(here, 'page/settings-console.ts'), 'utf8') : rui
    assert.match(src, new RegExp(`class="vx-toggle-group ${bank}"`), `${bank} is a .vx-toggle-group bank`)
  }
})

check('only a chosen key lights: no hover, focus or press rule uses the lit colour', () => {
  const states = rules(/:(hover|focus|focus-visible|active)\b/)
  assert.ok(states.length > 0)
  for (const r of states) assert.doesNotMatch(r.body, /--esc-lit|--vx-craft-light|vermilion/i, `${r.sel} lights a key`)
})

check('a chosen tab or option rebounds and inks up, so builds with their lights off still show it', () => {
  assert.match(css, /data-vx-lighting-mode="off"\] \.esc-rail \.esc-tab:not\(\[aria-selected="true"\]\),\s*[^{}]*data-vx-lighting-mode="off"\][^{}]*label:not\(:has\(input:checked\)\)\s*\{\s*color: var\(--esc-cap-ink-dim\)/)
  for (const sel of [/^#realm-sky\[data-vx-surface="hardware"\] \.esc-tab\[aria-selected="true"\]$/, /^#realm-sky\[data-vx-surface="hardware"\] \.vx-toggle-group > label:has\(input:checked\)$/]) {
    const body = one(sel)
    assert.doesNotMatch(body, /transform:\s*translateY/)
    assert.match(body, /color:\s*var\(--esc-cap-ink\)/)
  }
})

// ── The finish is chosen here (#2436) ──

check('seven finish tiles, one per build and one pressed: picking one saves the whole build for every surface', () => {
  assert.deepEqual(FINISH_TILES.map((t) => t.id), Object.keys(HARDWARE_PRESETS))
  const m = finishTilesMarkup('walnut-bronze')
  assert.deepEqual([...m.matchAll(/data-finish="([\w-]+)"/g)].map((x) => x[1]), Object.keys(HARDWARE_PRESETS))
  assert.deepEqual([...m.matchAll(/data-finish="([\w-]+)"[^>]*aria-pressed="true"/g)].map((x) => x[1]), ['bay-mist-horizon'])
  for (const t of FINISH_TILES) assert.ok(m.includes(`aria-label="${badgeFor(t.enclosure).long}"`), t.id)
  const sheet = readFileSync(join(here, 'page/realm-ui/realm-ui.css'), 'utf8')
  for (const t of FINISH_TILES) assert.match(sheet, new RegExp(`\\.fin-chip\\[data-finish="${t.id}"\\] \\{ --fin-cheek:[^}]*--fin-plate:[^}]*--fin-cap:[^}]*--fin-lamp:`), `${t.id} has its own colours`)
  assert.match(readFileSync(join(here, 'page/realm-ui/comfort.ts'), 'utf8'), /addEventListener\('click', \(\) => \{ wearFinish\(tile\.dataset\.finish \?\? ''\) \}\)/)
})

check('wearFinish: the preset goes on whole, the player keeps their switch sound, and the build worn keeps its fittings', () => {
  const storage = memStorage(), saved = () => JSON.parse(storage.getItem(HARDWARE_BUILD_KEY))
  assert.equal(wearFinish('atomic-jade', storage), true)
  assert.deepEqual({ ...saved(), switchSound: 0 }, { ...saved(), ...HARDWARE_PRESETS['atomic-jade'].build, switchSound: 0 })
  storage.setItem(HARDWARE_BUILD_KEY, JSON.stringify({ ...saved(), switchSound: 'clicky-blue', lightingColor: '#123456' }))
  assert.equal(wearFinish('atomic-jade', storage), false, 'already on')
  assert.equal(saved().lightingColor, '#123456', 'its own fittings stay')
  assert.equal(wearFinish('atomic-purple', storage), true)
  assert.equal(saved().enclosure, 'purple-poly')
  assert.equal(saved().switchSound, 'clicky-blue')
  for (const bad of ['', 'alloy', 'toString']) assert.equal(wearFinish(bad, storage), false, bad)
  assert.equal(saved().enclosure, 'purple-poly')
})

check('words on the plate read at 4.5:1 on all seven builds: they take the plate\'s ink, never a cap\'s', () => {
  // Bay Mist Horizon's headings took the ink of its cream caps, near black on dark bronze (#2436).
  const kit = hardwareCss(), hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))
  const mix = (a, b, t) => a.map((v, i) => v * t + b[i] * (1 - t))
  const lum = (c) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0)
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const craftInk = (enc) => /--vx-craft-ink:\s*(#[0-9a-f]{6})/.exec([...kit.matchAll(new RegExp(`\\[data-vx-enclosure="${enc}"\\]\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1]).join('\n'))?.[1] ?? /--vx-craft-ink:\s*(#[0-9a-f]{6})/.exec(kit)[1]
  const token = (sel, name) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})`).exec(rules(sel).map((r) => r.body).join('\n'))?.[1]
  for (const [enc, spec] of Object.entries(ENCLOSURES)) {
    const own = new RegExp(`^#realm-sky\\[data-vx-enclosure="${enc}"\\]$`), clear = /^html:not\(\.first\) #realm-sky\[data-esc-translucent\]\[data-vx-gpu\]$/
    const plate = hex(spec.deep ?? spec.plate), bay = mix([0, 0, 0], plate, 0.18), ink = hex(craftInk(enc))
    const bright = token(own, '--esc-ink'), dim = token(own, '--esc-ink-dim') ?? token(own, '--vx-hw-ink-dim')
    const seen = { words: bright ? hex(bright) : ink, hints: dim ? hex(dim) : mix(ink, bay, 0.66) }
    if (spec.deep) { seen['words (drawn)'] = hex(token(clear, '--esc-ink')); seen['hints (drawn)'] = hex(token(clear, '--esc-ink-dim')) }
    for (const [what, c] of Object.entries(seen)) assert.ok(ratio(c, bay) >= 4.5, `${enc}: ${what} are ${ratio(c, bay).toFixed(2)}:1`)
  }
  for (const r of rules(/\.esc-pane(::before| :is\(h2, h3\))$|\.esc-toggle-copy|\.esc-fader-scale$/)) assert.doesNotMatch(r.body, /[^-]color:\s*var\(--esc-cap-ink/, r.sel)
})

// ── 3. TIME OF DAY and Hold to reset world ──

check('every wide fader, TIME OF DAY first, uses the same rounded diffusers under the fill and a faceted metal centre', () => {
  const lights = one(/\.esc-panes \.esc-fader \.esc-fader-track::before,\s*#realm-sky \.esc-panes \.esc-fader \.esc-fader-fill$/)
  assert.equal(lights.match(/radial-gradient\(circle/g)?.length, 2)
  // The first diffuser sits partly behind the stop. In the full-size
  // drawing the second starts at 1131 and the sixth at 1306.
  const pitch = Number(/background-size:\s*([\d.]+)px 100%/.exec(lights)?.[1]) * 2000 / 1300
  const offset = Number(/background-position:\s*(-?[\d.]+)px 0/.exec(lights)?.[1]) * 2000 / 1300
  for (const [i, x] of [1131, 1175, 1218, 1262, 1306].entries()) {
    assert.ok(Math.abs(1098 + offset + (i + 1) * pitch - x) < 1.5, 'diffuser at ' + x)
  }
  assert.match(one(/\.esc-panes \.esc-fader \.esc-fader-thumb$/), /var\(--vx-craft-carriage/)
  assert.match(one(/\.esc-panes \.esc-fader \.esc-fader-thumb::after$/), /content: none/)
})

check('every fader is TIME OF DAY\'s: a dark smoked trough (Ceramic too), a segmented LED strip, ticks, a metal cap; its ticks are the hours', () => {
  const track = one(/^#realm-sky \.esc-fader \.esc-fader-track$/)
  assert.match(track, /linear-gradient\(#030405, #0d0f12\)/, 'hard dark trough, not a plate token')
  assert.doesNotMatch(track, /--vx-craft-plate|--vx-hw-well/)
  assert.match(track, /repeating-linear-gradient\(90deg, #ffffff14 0 14px, #0000 14px 18px\)/, 'unlit segments')
  assert.match(one(/^#realm-sky \.esc-fader \.esc-fader-fill$/), /repeating-linear-gradient\(90deg,[^;]*var\(--esc-lit\)[^;]*0 14px, #0000 14px 18px\)/)
  const ticks = one(/^#realm-sky \.esc-fader \.esc-slider::before,\s*#realm-sky \.esc-fader \.esc-slider::after$/)
  assert.match(ticks, /calc\(\(100% - 1px\) \/ var\(--fader-minor/)
  assert.match(ticks, /calc\(\(100% - 1px\) \/ var\(--fader-major/)
  const count = (what, name) => { const n = rules(what).map((r) => new RegExp(`--fader-${name}:\\s*(\\d+)`).exec(r.body)?.[1]).filter(Boolean).at(-1); return n && Number(n) }
  assert.equal(count(/^#realm-sky \.esc-tod \.esc-fader$/, 'minor'), 24, 'a tick each hour')
  assert.match(ticks, /var\(--fader-major, 4\)/, 'a major tick each six hours')
  // A printed number has to stand on a major tick.
  for (const [what, min, max, marks] of [[/\.ui-scale\)$/, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MARKS], [/input\.res\)$/, 30, 100, [30, 50, 75, 100]]]) {
    const n = count(what, 'major')
    for (const m of marks) assert.ok(Number.isInteger((m - min) / (max - min) * n), `${m} is off the ticks of ${min}–${max} in ${n}`)
  }
  assert.match(one(/^#realm-sky \.esc-fader \.esc-fader-thumb$/), /var\(--vx-craft-carriage/)
  assert.match(rui, /<div class="esc-field esc-tod">[\s\S]*?faderMarks\(0, 24, \[0, 6, 12, 18, 24\], clock\)/)
})

check('the OLED lights seven distinct segments and the scale ends at 24:00', () => {
  const digits = Array.from({ length: 10 }, (_, i) => clockFace('00:0' + i))
  assert.equal(new Set(digits).size, 10)
  const eight = decodeURIComponent(digits[8])
  assert.ok(eight.includes('M2 1h9M12 3v7M12 14v7M2 23h9M1 14v7M1 3v7M2 12h9'))
  assert.doesNotMatch(rui.match(/const clock = .*/)[0], /% 1440/)
})

check('TIME OF DAY reads on a recessed amber OLED (and the world pane\'s first output is still that clock)', () => {
  const oled = one(/^#realm-sky output\.esc-tod-oled$/)
  assert.match(css, /prefers-contrast: more\)[\s\S]*?\.esc-tod-oled\[data-time\] \{ color: #ffac3d; \}\s*#realm-sky\[data-vx-gpu\] \.esc-tod-oled\[data-time\]::before,\s*#realm-sky \.esc-tod-oled\[data-time\]::after \{ content: none; \}/)
  assert.match(oled, /color:\s*#ffac3d/)
  assert.match(oled, /var\(--vx-mono\)/)
  assert.match(oled, /box-shadow:\s*inset 0 2px 5px #000/)
  const world = rui.slice(rui.indexOf('id="esc-pane-world"'), rui.indexOf('id="esc-pane-graphics"'))
  assert.match(world.slice(world.indexOf('<output')), /^<output class="vx-oled esc-tod-oled"/)
})

check('Hold to reset world: a dark groove in the key face (above its words) that fills red; Resume is the accent key', () => {
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.esc-hold$/), /flex-direction:\s*column-reverse/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.esc-hold-bar$/), /linear-gradient\(#030405, #101216\)/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.esc-hold-bar > \.vx-hold-fill$/), /linear-gradient\(90deg, #a3160b, #ff3a22\)/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.esc-resume$/), /background:\s*var\(--vx-craft-primary/)
})

// ── 4. Header, Studio and the S key ──

check('header: brand, build badge to the finish tiles, Studio key with a carved S and READY pinhole, close key', () => {
  for (const enc of Object.keys(HARDWARE_BADGES)) {
    const h = craftHeaderMarkup(enc)
    assert.match(h, /<span class="esc-brand">Voxels\.World<\/span>/, 'the game is called Voxels.World (#2436)')
    assert.doesNotMatch(h, /Voxelwright/)
    assert.match(h, new RegExp(`<button class="esc-badge" type="button" data-esc-nav="finish"[^>]*><span class="esc-badge-long">${badgeFor(enc).long}</span><span class="esc-badge-short">${badgeFor(enc).short}</span>`))
  }
  const h = craftHeaderMarkup('graphite-walnut')
  assert.match(h, /<button class="vx-hw-key esc-studio" type="button" data-esc-nav="studio" aria-keyshortcuts="S"[^>]*><kbd class="esc-studio-legend" aria-hidden="true">S<\/kbd>/)
  assert.match(h, /<i class="esc-ready-led"><\/i>Ready/)
  assert.ok(h.indexOf('esc-studio') < h.indexOf('esc-close'), 'Studio sits beside the close key, to its left')
  const legend = one(/^#realm-sky kbd\.esc-studio-legend$/)
  assert.match(legend, /position:\s*absolute/)
  assert.match(legend, /top:\s*4px/)
  assert.match(legend, /left:\s*6px/)
  const touch = media(/^\s*\(pointer:\s*coarse\)\s*$/)
  assert.match(touch, /kbd\.esc-studio-legend\s*\{\s*display:\s*none/, 'no S on touch')
  assert.match(touch, /\.esc-close\s*\{\s*inline-size:\s*36px;\s*block-size:\s*36px/, 'the touch close key keeps 36px')
  assert.match(touch, /\.foot > :is\(\.vx-hw-key, \.vx-button\)\s*\{\s*min-block-size:\s*44px/, 'touch footer keys keep 44px')
  // Equal specificity: the later rule wins, so the touch height has to follow the 32px base or landscape phones get 32px keys.
  const footKey = String.raw`\.foot > :is\(\.vx-hw-key, \.vx-button\)\s*\{\s*min-block-size:\s*`
  assert.ok(SETTINGS_CRAFT_CSS.search(new RegExp(`${footKey}32px`)) < SETTINGS_CRAFT_CSS.search(new RegExp(`${footKey}44px`)), 'the touch height overrides the 32px base')
})

check('S opens the Studio unless typing: text, number, search, textarea, select and editable fields keep the key', () => {
  const press = (key, mods = {}) => ({ key, ...mods })
  assert.equal(isStudioShortcut(press('s'), null), true)
  assert.equal(isStudioShortcut(press('S'), { tagName: 'BUTTON' }), true)
  for (const type of ['checkbox', 'radio', 'range', 'button']) assert.equal(isStudioShortcut(press('s'), { tagName: 'INPUT', type }), true, type)
  for (const type of ['text', 'number', 'search', 'email', 'password']) assert.equal(isStudioShortcut(press('s'), { tagName: 'INPUT', type }), false, type)
  assert.equal(isStudioShortcut(press('s'), { tagName: 'INPUT' }), false, 'an input with no type is text')
  assert.equal(isStudioShortcut(press('s'), { tagName: 'TEXTAREA' }), false)
  assert.equal(isStudioShortcut(press('s'), { tagName: 'SELECT' }), false)
  assert.equal(isStudioShortcut(press('s'), { tagName: 'DIV', isContentEditable: true }), false)
  for (const m of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }, { defaultPrevented: true }]) assert.equal(isStudioShortcut(press('s', m), null), false, JSON.stringify(m))
  assert.equal(isStudioShortcut(press('d'), null), false)
  assert.equal(isTextEntry(null), false)
})

check('the Studio key, S and Fittings go same-origin to /studio and /studio/finish, or through the #1367 hook', () => {
  assert.equal(STUDIO_ROUTE, '/studio')
  assert.equal(FINISH_ROUTE, '/studio/finish')
  const went = []
  const loc = { origin: 'https://example.test', assign: (u) => went.push(u) }
  navigateSettings(STUDIO_ROUTE, loc)
  navigateSettings(FINISH_ROUTE, loc)
  assert.deepEqual(went, ['https://example.test/studio', 'https://example.test/studio/finish'])
  const hooked = []
  setSettingsNavigator((r) => hooked.push(r))
  try { navigateSettings(STUDIO_ROUTE, loc) } finally { setSettingsNavigator(null) }
  assert.deepEqual(hooked, ['/studio'])
  assert.equal(went.length, 2, 'the hook replaces the page load')
})

check('without the Studio its key, S and Fittings are away; the finish is still chosen here, off the badge (#2436)', () => {
  assert.equal(studioReachable(''), false)
  assert.equal(studioReachable('?studio'), true)
  assert.equal(studioReachable('?x=1&studio=1'), true)
  let heard = 0
  const off = onSettingsNavigator(() => heard++)
  setSettingsNavigator(() => {})
  assert.equal(studioReachable(''), true)
  setSettingsNavigator(null)
  off()
  setSettingsNavigator(null)
  assert.equal(heard, 2, 'the console hears the hook come and go')
  assert.match(one(/^#realm-sky\[data-esc-studio="off"\] \.esc-studio-housing$/), /display:\s*none/)
  assert.match(rui, /panel\.dataset\.escStudio = on \? 'on' : 'off'\s*studioKey\.hidden = !on\s*fittingsKey\.hidden = !on/)
  assert.doesNotMatch(rui, /badgeKey\.disabled/, 'the badge always opens the tiles')
  assert.match(rui, /onSettingsNavigator\(syncStudio\)/)
  assert.match(rui, /isStudioShortcut\(e, document\.activeElement as HTMLElement \| null\) && studioReachable\(\)/)
})

check('realm-ui wires it: build binding resynced on open, S after the rebind guard, nav keys, console released from voxels', () => {
  assert.match(rui, /ensureStylesheet\(new URL\('\.\/realm-ui\.css', import\.meta\.url\)\.href, 'realm-ui'\)/)
  assert.match(rui, /style\.textContent = SETTINGS_CRAFT_CSS/)
  assert.match(rui, /const enclosure = savedEnclosure\(\)[\s\S]*\$\{craftHeaderMarkup\(enclosure\)\}[\s\S]*\$\{finishTilesMarkup\(enclosure\)\}/)
  assert.match(rui, /bindHardwareBuild\(\{ root: panel, win: window, doc: document \}\)/)
  assert.match(rui, /if \(!wasOpen && isOpen\) \{\s*craft\.sync\(\)\s*aperture\.sync\(\)/)
  const controls = readFileSync(join(here, 'page/realm-ui/controls.ts'), 'utf8')
  const handler = controls.indexOf('const handleSettingsOpenKeyDown =')
  const guard = controls.indexOf('if (panel.hidden || bindings.listening) return false', handler)
  const s = controls.indexOf('isStudioShortcut(e, document.activeElement', handler)
  assert.match(rui, /get listening\(\) \{ return listeningId !== null \}/)
  assert.ok(handler > 0 && guard > handler && s > guard, 'S is ignored while a key is being rebound')
  assert.match(controls.slice(s, s + 400), /dialog\[open\], \[popover\]:popover-open[\s\S]*navigateSettings\(STUDIO_ROUTE\)/)
  assert.match(rui, /studioKey\.addEventListener\('click', \(\) => \{ if \(studioReachable\(\)\) navigateSettings\(STUDIO_ROUTE\) \}\)/)
  assert.match(rui, /fittingsKey\.addEventListener\('click', \(\) => \{ if \(studioReachable\(\)\) navigateSettings\(FINISH_ROUTE\) \}\)/)
  assert.doesNotMatch(rui, /kit\/src\/index\.js/, 'realm-ui does not import legacy kit/src/index.js WebGPU stage (#1490)')
  assert.match(rui, /\.\.\/kit\/src\/core\/sound\.js/, 'realm-ui imports lightweight switch-click audio directly')
  const lobbies = readFileSync(join(here, 'page/lobbies.ts'), 'utf8')
  assert.doesNotMatch(lobbies, /kit\/src\/index\.js/, 'lobbies does not import legacy kit/src/index.js WebGPU stage (#1490)')
})

// ── 5. Footer and the phone ──

check('desktop footer: raised kbd hints (Esc, ↑, ↓, Tab) on the left, hidden for touch; key bank pushed right', () => {
  assert.deepEqual([...KBD_HINTS_MARKUP.matchAll(/<kbd class="vx-craft-kbd">([^<]+)<\/kbd>/g)].map((m) => m[1]), ['Esc', '↑', '↓', 'Tab'])
  assert.match(KBD_HINTS_MARKUP, /<span>Close<\/span>[\s\S]*<span>Tabs<\/span>[\s\S]*<span>Focus<\/span>/)
  assert.match(media(/pointer:\s*coarse\),/), /\.esc-kbd-hints\s*\{\s*display:\s*none/)
  const kit = hardwareCss()
  assert.match(kit, /kbd\.vx-craft-kbd\s*\{[^}]*border-block-end: 3px solid var\(--vx-craft-skirt\)/, 'the kit draws the raised kbd')
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.part\.acts \.foot$/), /margin-inline-start:\s*auto/)
  assert.match(one(/^#realm-sky\[data-vx-surface="hardware"\] \.part\.acts \.foot > \.home$/), /order:\s*-1/, 'Back to the view leads the bank')
  assert.match(rui, /<div class="esc-foot">\s*\$\{KBD_HINTS_MARKUP\}\s*<div class="part acts"/)
})

check('phone portrait: 3×2 tab bank, 3×2 footer bank with Hold and Resume last, no S, cheeks inside the safe area', () => {
  const phone = media(/max-width:\s*640px/)
  assert.match(phone, /\.esc-rail\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(phone, /\.part\.acts \.foot\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(phone, /\.esc-hold\s*\{\s*grid-area:\s*2 \/ 2/)
  assert.match(phone, /\.esc-resume\s*\{\s*grid-area:\s*2 \/ 3/)
  assert.match(phone, /min-block-size:\s*44px/, 'footer keys are thumb-sized')
  assert.match(phone, /kbd\.esc-studio-legend\s*\{\s*display:\s*none/)
  assert.match(phone, /\.esc-badge-short\s*\{\s*display:\s*inline/)
  const box = phone.match(/#realm-sky\.sky\[data-vx-surface="hardware"\]\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(box, /inline-size:[^;]*env\(safe-area-inset-left, 0px\)[^;]*env\(safe-area-inset-right, 0px\)/)
  assert.match(box, /block-size:[^;]*env\(safe-area-inset-top, 0px\)[^;]*env\(safe-area-inset-bottom, 0px\)/)
  assert.deepEqual(SETTINGS_TABS.map((t) => t.shortLabel), ['World', 'Gfx', 'Screen', 'Keys', 'Comfort', 'System'])
})

check('phone aperture: recessed window with machined lips over the scroll, native bar hidden, milled scrollbar beside it', () => {
  const phone = media(/max-width:\s*640px/)
  assert.match(phone, /\.esc-aperture\.vx-craft-aperture\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) 12px[^}]*overflow:\s*hidden/)
  assert.match(phone, /\.esc-aperture\.vx-craft-aperture::before,\s*#realm-sky \.esc-aperture\.vx-craft-aperture::after\s*\{[^}]*z-index:\s*3[^}]*pointer-events:\s*none/)
  assert.match(phone, /\.esc-aperture > \.esc-panes\s*\{[^}]*scrollbar-width:\s*none/)
  assert.match(phone, /\.esc-scroll-thumb\s*\{[^}]*block-size:\s*var\(--esc-thumb-size[^}]*translateY\(var\(--esc-thumb-at[^}]*repeating-linear-gradient\(0deg/)
  assert.match(phone, /\[data-scrollable="false"\] \.esc-scroll-thumb\s*\{\s*display:\s*none/)
  assert.match(one(/^#realm-sky \.esc-scrollbar$/), /display:\s*none/, 'desktop keeps its own scrollbar')
  assert.match(rui, /<div class="vx-craft-aperture esc-aperture" data-vx-hw="none">\s*<div class="esc-panes vx-fade-y">/)
  assert.match(rui, /<div class="esc-scrollbar" aria-hidden="true"><span class="esc-scroll-thumb"><\/span><\/div>\s*<\/div>\s*<\/div>/)
})

check('scrollbar maths: machined carriage length, never under its minimum, at the ends at the ends, and invertible', () => {
  assert.deepEqual(apertureThumb(0, 400, 400, 300), { size: 300, offset: 0, scrollable: false })
  const top = apertureThumb(0, 1200, 400, 300)
  assert.equal(top.size, 44)
  assert.equal(apertureThumb(0, 3000, 400, 300).size, 40)
  assert.equal(top.offset, 0)
  assert.equal(apertureThumb(800, 1200, 400, 300).offset, 256)
  assert.equal(apertureThumb(400, 1200, 400, 300).offset, 128)
  assert.equal(apertureThumb(0, 100000, 400, 300).size, 28, 'a long pane keeps a grabbable thumb')
  assert.equal(apertureThumb(9999, 1200, 400, 300).offset, 256, 'clamped')
  for (const top of [0, 123, 400, 800]) assert.ok(Math.abs(apertureScrollFor(apertureThumb(top, 1200, 400, 300).offset, 1200, 400, 300) - top) < 1e-9)
  assert.equal(apertureScrollFor(-50, 1200, 400, 300), 0)
  assert.equal(apertureScrollFor(999, 1200, 400, 300), 800)
  assert.equal(apertureScrollFor(50, 300, 400, 300), 0, 'nothing to scroll')
})

check('scrollbar follows the scroll and drives it: scroll, thumb drag, track press and the wheel', () => {
  const part = (h) => {
    const ev = events(), props = new Map(), attrs = new Map()
    return Object.assign(ev, { clientHeight: h, props, attrs, style: { setProperty: (k, v) => props.set(k, v) }, setAttribute: (k, v) => attrs.set(k, v), setPointerCapture() {}, getBoundingClientRect: () => ({ top: 100 }) })
  }
  const sev = events()
  const scroller = { scrollTop: 0, scrollHeight: 1200, clientHeight: 400, addEventListener: sev.addEventListener }
  const track = part(300), thumb = part(44)
  const bar = bindApertureScrollbar({ scroller, track, thumb })
  assert.equal(track.props.get('--esc-thumb-size'), '44.0px')
  const fades = () => ['top', 'bottom'].map(side => track.attrs.get('data-fade-' + side))
  assert.equal(track.attrs.get('data-scrollable'), 'true')
  assert.deepEqual(fades(), ['false', 'true'], 'the pane heading remains bright at the top')
  scroller.scrollTop = 400; sev.fire('scroll')
  assert.deepEqual(fades(), ['true', 'true'])
  assert.equal(track.props.get('--esc-thumb-at'), '128.0px', 'scrolling moves the thumb')
  const pe = (clientY, target = thumb) => ({ clientY, pointerId: 1, target, preventDefault() {} })
  thumb.fire('pointerdown', pe(200)); thumb.fire('pointermove', pe(264))
  assert.equal(scroller.scrollTop, 600, 'dragging the thumb 64px of 256 travel scrolls a quarter of 800')
  thumb.fire('pointerup', pe(264)); thumb.fire('pointermove', pe(400))
  assert.equal(scroller.scrollTop, 600, 'a released thumb does not drag')
  track.fire('pointerdown', pe(100 + 300, track))
  assert.deepEqual(fades(), ['true', 'false'], 'the last row remains bright at the foot')
  assert.equal(scroller.scrollTop, 800, 'pressing the foot of the track goes to the end')
  track.fire('wheel', { deltaY: -120, deltaMode: 0, preventDefault() {} })
  assert.equal(scroller.scrollTop, 680, 'the wheel over the bar scrolls the panes')
  assert.equal(track.props.get('--esc-thumb-at'), '217.6px')
  scroller.scrollHeight = 400; bar.sync()
  assert.equal(track.attrs.get('data-scrollable'), 'false')
  assert.deepEqual(fades(), ['false', 'false'])
})

check('scrollbar at a HUD zoom of 1.25: drag, track press and pixel wheel are measured in the element\'s own pixels', () => {
  const part = (h) => Object.assign(events(), { clientHeight: h, style: { setProperty() {} }, setAttribute() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ top: 100 }) })
  const scroller = { scrollTop: 0, scrollHeight: 1200, clientHeight: 400, addEventListener() {} }
  const track = part(300), thumb = part(44)
  bindApertureScrollbar({ scroller, track, thumb, zoom: () => 1.25 })
  const pe = (clientY, target = thumb) => ({ clientY, pointerId: 1, target, preventDefault() {} })
  thumb.fire('pointerdown', pe(200)); thumb.fire('pointermove', pe(280))
  assert.equal(scroller.scrollTop, 200, '80 screen px is 64 of the 256 px travel')
  thumb.fire('pointerup', pe(280))
  track.fire('pointerdown', pe(100 + 187.5, track))
  assert.equal(scroller.scrollTop, 400, 'a press at the middle of the zoomed track goes to the middle')
  track.fire('wheel', { deltaY: -125, deltaMode: 0, preventDefault() {} })
  assert.equal(scroller.scrollTop, 300, 'a pixel wheel step is screen pixels too')
  track.fire('wheel', { deltaY: 2, deltaMode: 1, preventDefault() {} })
  assert.equal(scroller.scrollTop, 332, 'a line step is already in local pixels')
  assert.match(readFileSync(join(here, 'page', 'realm-ui', 'panel.ts'), 'utf8'), /bindApertureScrollbar\(\{[^\n]*zoom: \(\) => hudZoom\(/, 'the console passes its zoom')
})

check('radio banks keep their click cues once released from voxels: press on pointer or Space, tick on a moved choice', () => {
  const root = events(), heard = []
  bindBankCues(root, (name) => heard.push(name))
  const radio = { type: 'radio', disabled: false, matches() { return this.disabled }, closest: (s) => (s.startsWith('.vx-toggle-group') ? seat : null) }
  const seat = { querySelector: () => radio }
  root.fire('pointerdown', { button: 0, target: radio })
  root.fire('change', { target: radio })
  root.fire('keydown', { key: ' ', repeat: false, target: radio })
  assert.deepEqual(heard, ['press', 'tick', 'press'])
  heard.length = 0
  root.fire('pointerdown', { button: 2, target: radio })
  root.fire('keydown', { key: ' ', repeat: true, target: radio })
  root.fire('keydown', { key: 'a', repeat: false, target: radio })
  root.fire('change', { target: { type: 'checkbox', closest: () => null } })
  radio.disabled = true
  root.fire('pointerdown', { button: 0, target: radio })
  assert.deepEqual(heard, [], 'other buttons, repeats, switches and disabled keys are silent')
  assert.match(readFileSync(join(here, 'page', 'realm-ui', 'controls.ts'), 'utf8'), /if \(!plainOnly\) \{\s*bindBankCues\(panel, \(name, opts\) => kitCue\(name, opts\)\)/, 'bound directly to lightweight kit/src/core/sound.js')
})

// ── 6. #1331: one lit tab, and it is the focused one ──

check('#1331 still holds under the craft: walking the rail by d-pad, arrows and clicks never lights two grooves', () => {
  const doc = { active: null }
  const key = (name) => {
    const ls = new Map(), attrs = new Map()
    const el = {
      name, dataset: {}, tabIndex: -1, attrs,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      addEventListener: (t, f) => { if (!ls.has(t)) ls.set(t, []); ls.get(t).push(f) },
      fire: (t, e = {}) => { for (const f of ls.get(t) ?? []) f(e) },
      focus: () => { const from = doc.active; if (from === el) return; doc.active = el; el.fire('focus', { relatedTarget: from }) },
    }
    return el
  }
  const studio = key('studio'), close = key('close')
  const tabs = SETTINGS_TABS.map((t) => { const el = key(t.id); el.dataset.tab = t.id; return el })
  const hostLs = []
  createTabRail({
    host: { addEventListener: (_t, f) => hostLs.push(f) },
    tabs, panes: new Map(SETTINGS_TABS.map((t) => [t.id, { hidden: false }])), order: SETTINGS_TABS.map((t) => t.id), initial: 'world',
  })
  const lit = () => tabs.filter((t) => t.attrs.get('aria-selected') === 'true')
  const invariant = (what) => {
    assert.equal(lit().length, 1, `${what}: one lit groove`)
    if (tabs.includes(doc.active)) assert.equal(doc.active, lit()[0], `${what}: the focused tab is the lit one`)
  }
  studio.focus(); close.focus(); tabs[3].focus(); invariant('pad steps down from the Studio and close keys')
  for (let i = 1; i < tabs.length; i++) { tabs[i].focus(); invariant(`pad onto ${tabs[i].name}`) }
  const arrow = (k) => { for (const f of hostLs) f({ key: k, preventDefault() {}, stopPropagation() {} }) }
  arrow('ArrowUp'); invariant('ArrowUp'); arrow('Home'); invariant('Home'); arrow('End'); invariant('End')
  tabs[2].fire('pointerdown'); tabs[2].focus(); tabs[2].fire('click', { detail: 1 }); invariant('click')
  assert.equal(lit()[0], tabs[2])
})

// ── 7. The first view's dock and the phone footer, measured ──
// No browser here, so these add up the boxes the sheets give and set the text against them at fallback-font widths.

const sheet = rui
const kitCraft = hardwareCss()
const num = (text, re, what) => { const m = text.match(re); assert.ok(m, `cannot read ${what}`); return Number(m[1]) }
/** A 320px portrait screen with no notch still needs both clearance margins. */
const firstSheet = readFileSync(join(here, 'page/first.ts'), 'utf8')
const margins = firstSheet.match(/orientation: portrait\) \{\s*html\.first #realm\.folds \.sky \{[^}]*left: max\((\d+)px,[^;]*; right: max\((\d+)px,[^;]*;\s*inline-size: auto;/)
assert.ok(margins, 'the landing dock fills the space between its safe-area margins')
const PHONE_DOCK = 320 - Number(margins[1]) - Number(margins[2])
const DESK_DOCK = num(sheet, /html\.first #realm-sky\.sky \{[^}]*inline-size: min\((\d+)px/, 'the desktop dock\'s width')
/** What is left for the header and the panes inside the case's cheeks (the widest build's) and the plate's padding. */
const inside = (dock) => dock - 2 * Math.max(...[...kitCraft.matchAll(/--vx-craft-rail:\s*(\d+)px/g)].map((m) => Number(m[1])))
  - 2 * num(sheet, /html\.first #realm-sky \.esc-plate \{ padding: \d+px (\d+)px/, 'the dock plate\'s padding')
// The panes: less the phone aperture's padding (9+7), scrollbar (12), gap (7) and pane padding (2); on a desktop the
// aperture's padding (4+4), the pane's (4+1) and a classic 15px scrollbar.
const DOCKS = [['phone dock', inside(PHONE_DOCK) - 16 - 12 - 7 - 2], ['desktop dock', inside(DESK_DOCK) - 8 - 5 - 15]]
/** A section's room: the pane less the bay's 11px sides. */
const bay = (pane) => pane - 22
/** The rules the narrow-pane container query adds at this pane width ('' when it does not apply). */
const narrowRules = (pane) => {
  const m = css.match(/@container esc-first-panes \(max-width:\s*(\d+)px\)\s*\{/)
  if (!m || pane > Number(m[1])) return ''
  let depth = 1, i = m.index + m[0].length
  const start = i
  while (depth && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++ }
  return css.slice(start, i - 1)
}

check('first view, TIME OF DAY: the fader keeps its width and no two hour labels touch, on phone and desktop', () => {
  const stacked = /html\.first #realm-sky \.esc-tod \.esc-fader-row\s*\{[^}]*flex-direction:\s*column/.test(css)
  const oled = num(css, /output\.esc-tod-oled\s*\{[^}]*min-inline-size:\s*(\d+)px/, 'the clock\'s width')
  for (const [name, pane] of DOCKS) {
    const fader = stacked ? bay(pane) : bay(pane) - oled - 10
    assert.ok(fader >= 100, `${name}: the fader is ${fader}px wide`)
    const scale = fader - 16 // .esc-fader-scale's 8px margins
    const hideEven = /\.esc-tod \.esc-fader-scale > span:nth-child\(even\)\s*\{\s*display:\s*none/.test(narrowRules(pane))
    const all = faderMarks(0, 24, [0, 6, 12, 18, 24], (h) => `${String(h % 24).padStart(2, '0')}:00`)
    const w = 5 * 0.62 * 9 // five monospaced characters at 9px
    const boxes = all.map((m, i) => {
      const x = m.pos * scale
      const left = i === 0 ? x - 8 : i === all.length - 1 ? x - w + 8 : x - w / 2
      return { text: m.text, left, right: left + w, shown: !(hideEven && i % 2 === 1) }
    }).filter((b) => b.shown)
    assert.ok(boxes.length >= 3, `${name}: the ends and noon are labelled`)
    for (let i = 1; i < boxes.length; i++) {
      const gap = boxes[i].left - boxes[i - 1].right
      assert.ok(gap >= 4, `${name}: ${boxes[i - 1].text} and ${boxes[i].text} are ${gap.toFixed(1)}px apart`)
    }
  }
})

check('first view, Sensitivity and Zoom ratio: the faders are at least 100px wide', () => {
  for (const [name, pane] of DOCKS) {
    const oneColumn = /\.aim-ctl\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)\s*;/.test(narrowRules(pane))
    const fader = oneColumn ? bay(pane) : bay(pane) - 5.2 * 16 - 10 // the number field and the gap beside it
    assert.ok(fader >= 100, `${name}: the fader is ${fader.toFixed(0)}px wide`)
  }
})

check('first view, phone dock: "SF now" fits its key', () => {
  const [, pane] = DOCKS[0]
  const narrow = narrowRules(pane)
  const cols = /:is\(\.modes, \.window-fx[^)]*\)\s*\{[^}]*grid-template-columns:\s*repeat\(2,/.test(narrow) ? 2 : 3
  const own = narrow.match(/\.vx-toggle-group > label\s*\{[^}]*padding:\s*\d+px (\d+)px/)
  const dockPad = one(/^html\.first #realm-sky\[data-vx-surface="hardware"\] \.vx-toggle-group > label$/).match(/padding-inline:\s*(\d+)px (\d+)px/)
  const pad = own ? 2 * Number(own[1]) : Number(dockPad[1]) + Number(dockPad[2])
  const room = (bay(pane) - 12 - 7 * (cols - 1)) / cols - pad // the bank's 6px sides and 7px gaps
  assert.ok(room >= 6 * 0.62 * 10, `"SF now" has ${room.toFixed(0)}px`)
})

check('first view header: brand beside the close key, build badge beside Studio, each row inside both docks', () => {
  const hdr = one(/^html\.first #realm-sky\[data-vx-surface="hardware"\] \.esc-hdr$/)
  const rows = [...(hdr.match(/grid-template-areas:\s*"([^"]+)"\s*"([^"]+)"/) ?? [])].slice(1).map((r) => r.split(' '))
  assert.equal(rows.length, 2, 'the header is two rows')
  assert.deepEqual([[...new Set(rows[0])], [...new Set(rows[1])]], [['brand', 'close'], ['badge', 'studio']])
  assert.match(one(/^html\.first #realm-sky\[data-vx-surface="hardware"\] \.esc-title$/), /display:\s*contents/)
  for (const [cls, area] of [['esc-brand', 'brand'], ['esc-badge', 'badge'], ['esc-studio-housing', 'studio'], ['esc-close', 'close']]) {
    assert.match(one(new RegExp(`^html\\.first #realm-sky(\\[data-vx-surface="hardware"\\])? \\.${cls}$`)), new RegExp(`grid-area:\\s*${area}`), cls)
  }
  const gap = num(hdr, /gap:\s*\d+px (\d+)px/, 'the header\'s column gap')
  const longest = Math.max(...Object.values(HARDWARE_BADGES).map((b) => b.short.length))
  const badge = longest * 9.5 * 0.7 + 16 + 6 + 5 // tracked mono capitals, padding, gap, pip
  const studio = 20 + 14 + 7 + 6 * 12 * 0.6 // padding, icon, gap, "Studio"
  // Where Studio sits in the close key's column and nowhere else, that column is as wide as Studio, not the 36px key.
  const closeAt = rows[0].indexOf('close')
  const shared = rows[1][closeAt] === 'studio' && rows[1].filter((x) => x === 'studio').length === 1
  for (const dock of [PHONE_DOCK, DESK_DOCK]) {
    const brandRoom = inside(dock) - (shared ? Math.max(36, studio) : 36) - gap
    assert.ok('VOXELWRIGHT /'.length * 13 * 0.76 <= brandRoom, `${dock}px: the brand's longer line has ${brandRoom}px`)
    assert.ok(badge + gap + studio <= inside(dock), `${dock}px: badge and Studio need ${(badge + gap + studio).toFixed(0)} of ${inside(dock)}px`)
  }
})

check('first view, phone dock: every word on an option key fits it in a wide fallback font', () => {
  const [, pane] = DOCKS[0]
  const narrow = narrowRules(pane)
  const side = Number(narrow.match(/\.esc-pane > \.esc-field\s*\{[^}]*padding-inline:\s*(\d+)px/)?.[1] ?? 11)
  const bank = narrow.match(/\.vx-toggle-group\s*\{([^}]*)\}/)?.[1] ?? ''
  const gap = Number(bank.match(/gap:\s*(\d+)px/)?.[1] ?? 7), edge = Number(bank.match(/padding:\s*(\d+)px/)?.[1] ?? 6)
  const key = narrow.match(/\.vx-toggle-group > label\s*\{([^}]*)\}/)?.[1] ?? ''
  const own = key.match(/padding:\s*\d+px (\d+)px/)
  const pad = own ? 2 * Number(own[1]) : 19
  const track = /letter-spacing:\s*0\s*;/.test(key) ? 0 : 0.02
  const room = (pane - 2 * side - 2 * edge - gap) / 2 - pad
  // Every three- or four-column bank of words has to be down to two here.
  for (const cls of ['modes', 'window-fx', 'upscale-modes', 'graphics']) assert.match(narrow, new RegExp(`:is\\([^)]*\\.${cls}\\b[^)]*\\)\\s*\\{[^}]*repeat\\(2,`), `.${cls} is two columns`)
  assert.match(narrow, /\.esc-row\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\)/, 'speed units go under their words')
  const record = (name) => {
    const src = sheet.match(new RegExp(`const ${name}\\b[^=]*=\\s*\\{([^}]*)\\}`))?.[1]
    assert.ok(src, `cannot read ${name}`)
    return [...src.matchAll(/: (?:'([^']*)'|"([^"]*)")/g)].map((m) => m[1] ?? m[2])
  }
  const labels = ['themeLabels', 'NAMES', 'MODE_NAMES', 'WINDOW_FX_NAMES', 'UPSCALE_NAMES', 'ENGINE_SOUND_NAMES', 'SETUP_NAMES'].flatMap(record)
  labels.push(...[...sheet.matchAll(/shortLabel: '([^']+)' \}/g)].map((m) => m[1]))
  for (const want of ['Retrowave', 'Overcast', 'SF now', 'Simulated', 'Deuteran']) assert.ok(labels.includes(want), `${want} is among the labels read`)
  // DejaVu Sans Bold's advances in em; a letter not listed counts as a wide one.
  const em = { a: 0.675, b: 0.716, c: 0.593, d: 0.716, e: 0.678, f: 0.435, g: 0.716, h: 0.712, i: 0.343, k: 0.665, l: 0.343, m: 1.042, n: 0.712, o: 0.687, p: 0.716, r: 0.493, s: 0.595, t: 0.478, u: 0.712, v: 0.652, w: 0.924, x: 0.645, y: 0.652, '-': 0.415, B: 0.762, C: 0.734, D: 0.83, F: 0.683, G: 0.821, N: 0.837, O: 0.85, R: 0.77, S: 0.72 }
  const wide = []
  for (const word of labels.flatMap((l) => l.split(/ |(?<=-)/))) {
    const w = [...word].reduce((n, c) => n + ((em[c] ?? 0.85) + track) * 10, 0)
    if (w > room) wide.push(`${word} ${w.toFixed(0)}px`)
  }
  assert.deepEqual(wide, [], `a key has ${room.toFixed(0)}px`)
})

check('phone footer: "Hold to reset world" fits its third of the bank in a wide fallback font, at 390px and 320px', () => {
  const label = 'Hold to reset world'
  assert.match(sheet, new RegExp(`<span class="reset-lbl">${label}</span>`))
  const phone = media(/max-width:\s*640px/)
  const rule = phone.match(/\.esc-hold \.reset-lbl\s*\{([^}]*)\}/)?.[1] ?? ''
  const wraps = /white-space:\s*normal/.test(rule)
  const font = Number(rule.match(/font-size:\s*([\d.]+)px/)?.[1] ?? num(css, /\.part\.acts \.foot > :is\(\.vx-hw-key, \.vx-button\) \{[^}]*font:\s*600 ([\d.]+)px/, 'the footer keys\' type'))
  // DejaVu Sans Bold's advances in em: the widest face a Linux fallback is likely to hand us.
  const em = { H: 0.837, o: 0.687, l: 0.343, d: 0.716, ' ': 0.348, t: 0.478, r: 0.493, e: 0.678, s: 0.595, w: 0.924 }
  const width = (s) => [...s].reduce((n, c) => n + (em[c] + 0.01) * font, 0)
  for (const screen of [390, 320]) {
    // Leave room for the walnut cheeks, plate and two gaps before
    // splitting the bank into three equal keys with their own insets.
    const chassis = Math.min(screen - 16, Math.max(320, .89 * screen))
    const inset = Math.max(5, Math.min(14, screen * .10 - 26))
    const room = (chassis - screen * .10 - 2 * inset - 8) / 3 - 8
    const lines = []
    for (const word of wraps ? label.split(' ') : [label]) {
      const joined = lines.length ? `${lines.at(-1)} ${word}` : word
      if (lines.length && width(joined) <= room - 2) lines[lines.length - 1] = joined
      else lines.push(word)
    }
    assert.ok(lines.length <= 2, `${screen}px: ${lines.length} lines`)
    for (const line of lines) assert.ok(width(line) <= room - 2, `${screen}px: "${line}" is ${width(line).toFixed(0)}px in ${room.toFixed(0)}px`)
  }
})

if (failures.length) {
  console.error(`settings-craft: ${failures.length} failed`)
  process.exit(1)
}
console.log('settings-craft: ok')
