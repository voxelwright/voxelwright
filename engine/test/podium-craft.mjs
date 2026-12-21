// UI v1 Car Podium `Podium-01` hardware craft and the shared curated Paint & Finish selector (#1359), headless.
// What a browser would show is held here by the rules that make it: the catalog (REC + 9 families of 18 named shades),
// the 6 real finishes with MATTE among them, RESET to stock, the selector's state on the same
// markup the Garage Respray panel and the Car Podium mount, the Podium-01 badges, the metal toggle bats, the seven
// #1351 builds, the two-state phone sheet with safe-area cheeks, and the arithmetic that keeps the 264px rail from
// overflowing. Frames are taken on a GPU host (engine/test/podium.mjs's page, guide/studio.md).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  FINISHES, FINISH_SLUGS, MATTE_FINISH, PAINT_FAMILIES, SWATCHES, coatOf, colourHex, isRespray, paintName, paintPicker,
  paintPickerCss, paintPickerHtml, paintShadeOf,
} from '../page/paint.ts'
import { PODIUM_BADGE, PODIUM_BUILDS, PODIUM_STYLE, podiumBuildId, slimFinishFor, trimHue } from '../page/podium-ui.ts'
import { HARDWARE_BUILD_KEY, HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const failures = []
const check = (what, fn) => {
  try { fn(); console.log(`  ok   ${what}`) } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg.length > 400 ? `${msg.slice(0, 200)} … ${msg.slice(-160)}` : msg}`)
    failures.push(what)
  }
}

// ── A small DOM made from the selector's own markup, so the binder is tested against what the page mounts ──
function domFrom(html) {
  const all = []
  const tagRe = /<(\/?)([a-z]+)([^>]*)>([^<]*)/g
  let m
  while ((m = tagRe.exec(html))) {
    if (m[1]) continue
    const attrs = new Map()
    for (const [, k, v] of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs.set(k, v ?? '')
    const props = new Map()
    const el = {
      tagName: m[2].toUpperCase(),
      attrs,
      textContent: m[4],
      value: attrs.get('value') ?? '',
      checked: false,
      disabled: attrs.has('disabled'),
      hidden: attrs.has('hidden'),
      onclick: null,
      onchange: null,
      get dataset() {
        return Object.fromEntries([...attrs].filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v]))
      },
      get classList() { return (attrs.get('class') ?? '').split(/\s+/).filter(Boolean) },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener() {},
      style: { setProperty: (k, v) => props.set(k, String(v)), getPropertyValue: (k) => props.get(k) ?? '' },
    }
    all.push(el)
  }
  const match = (el, sel) => {
    const cls = /^\.([\w-]+)$/.exec(sel)
    if (cls) return el.classList.includes(cls[1])
    const has = /^\[([\w-]+)\]$/.exec(sel)
    if (has) return el.attrs.has(has[1])
    const named = /^input\[name="([^"]+)"\]$/.exec(sel)
    if (named) return el.tagName === 'INPUT' && el.attrs.get('name') === named[1]
    const tagCls = /^([a-z]+)\.([\w-]+)$/.exec(sel)
    if (tagCls) return el.tagName === tagCls[1].toUpperCase() && el.classList.includes(tagCls[2])
    throw new Error(`the test DOM does not know the selector ${sel}`)
  }
  return {
    all,
    querySelector: (sel) => all.find((el) => match(el, sel)) ?? null,
    querySelectorAll: (sel) => all.filter((el) => match(el, sel)),
  }
}
/** What a person sees of the selector: the lit family, the visible grid, the checked chip, the readout, the sheen. */
function seen(dom, name) {
  const $ = (sel) => dom.querySelector(sel)
  return {
    family: dom.querySelectorAll('[data-paint-family]').filter((t) => t.getAttribute('aria-pressed') === 'true').map((t) => t.dataset.paintFamily),
    grids: dom.querySelectorAll('[data-paint-grid]').filter((g) => !g.hidden).map((g) => g.dataset.paintGrid),
    chip: dom.querySelectorAll(`input[name="${name}-colour"]`).filter((c) => c.checked).map((c) => `${c.dataset.family}:${c.value}`),
    finish: dom.querySelectorAll(`input[name="${name}-finish"]`).filter((c) => c.checked).map((c) => c.value),
    readout: `${$('.paint-idx').textContent} / ${$('.paint-count').textContent} ${$('.paint-name').textContent}`,
    sheen: $('.paint-picker').getAttribute('data-finish'),
    resetDisabled: $('.paint-reset').disabled,
  }
}

console.log('paint catalog & finishes')
check('the family bank is REC first, then RED, BLACK, GRAY, WHITE, BLUE and (past ›) GREEN, ORANGE, YELLOW, PURPLE', () => {
  assert.deepEqual(PAINT_FAMILIES.map((f) => f.id), ['rec', 'red', 'black', 'gray', 'white', 'blue', 'green', 'orange', 'yellow', 'purple'])
})
check('every family holds 18 named, lower-case #rrggbb shades (2 rows of 9), unique names within the family', () => {
  for (const f of PAINT_FAMILIES) {
    assert.equal(f.shades.length, 18, `${f.id} has ${f.shades.length} shades`)
    for (const [name, hex] of f.shades) {
      assert.match(hex, /^#[0-9a-f]{6}$/, `${f.id} ${name}`)
      assert.ok(name.length >= 3 && name.length <= 18, `${f.id} name "${name}" fits the readout`)
    }
    assert.equal(new Set(f.shades.map(([n]) => n)).size, 18, `${f.id} repeats a name`)
  }
})
check('no colour appears twice across the colour families, and every REC shade is a family shade', () => {
  const colour = PAINT_FAMILIES.filter((f) => f.id !== 'rec').flatMap((f) => f.shades)
  assert.equal(new Set(colour.map(([, h]) => h)).size, colour.length)
  assert.equal(new Set(colour.map(([n]) => n)).size, colour.length, 'names are unique across the catalog, so paintName is exact')
  for (const [name, hex] of PAINT_FAMILIES[0].shades) assert.equal(paintShadeOf(hex)?.name, name, `REC ${name}`)
})
check('paintShadeOf finds a shade by hex, preferring the family asked for; paintName names curated and older swatches', () => {
  assert.deepEqual(paintShadeOf('#B5121B'), { family: 'red', index: 1, name: 'Signal Crimson' })
  assert.deepEqual(paintShadeOf('#b5121b', 'rec'), { family: 'rec', index: 1, name: 'Signal Crimson' })
  assert.equal(paintShadeOf('#123456'), null)
  assert.equal(paintName({ colour: '#b5121b', finish: 4 }), 'Signal Crimson')
  const teal = SWATCHES.find(([n]) => n === 'Teal')
  assert.equal(paintName({ colour: colourHex(teal[1]), finish: 1 }), 'Teal', 'a respray saved from the older swatches is still named')
  assert.equal(paintName({ colour: '', finish: 2 }), null)
})
check('the 6 real finishes, in the 2×3 bank order, with MATTE its own hero OEM material (id 10) and no Factory', () => {
  assert.deepEqual(FINISHES.map(([, n]) => n), ['Gloss', 'Metallic', 'Pearl', 'Satin', 'Matte', 'Brushed'])
  assert.deepEqual(FINISHES.map(([id]) => id), [4, 0, 1, 2, MATTE_FINISH, 3])
  assert.equal(MATTE_FINISH, 10)
  for (const [id] of FINISHES) assert.ok(FINISH_SLUGS[id], `finish ${id} has a chip sheen`)
  assert.ok(isRespray({ colour: '#b5121b', finish: MATTE_FINISH }), 'a matte respray is a valid save')
  assert.ok(isRespray({ colour: '', finish: MATTE_FINISH }), 'matte alone keeps the car\'s colour')
  assert.equal(coatOf({ colour: '#b5121b', finish: MATTE_FINISH }).matte, true, 'a car drawn in cells does not shine in matte')
})
check('MATTE is accepted by the podium\'s setPaint, the husk path and the Studio list', () => {
  const vehicle = read('page/workbench-vehicle.ts')
  assert.match(vehicle, /const PAINT_MATERIAL_IDS = new Set\(FINISHES\.map\(\(\[id\]\) => id\)\)/)
  assert.match(vehicle, /!PAINT_MATERIAL_IDS\.has\(material\)/)
  assert.doesNotMatch(vehicle, /material <= 4/)
  assert.match(read('page/husk-materials.ts'), /if \(id === 10\) return HUSK_PAINT_FINISHES\.matteWrap/)
  assert.match(read('page/studio/workbench-ext.ts'), /\[10, 'Matte wrap'\]/)
})

console.log('shared Paint & Finish selector')
check('the markup: family keys with unlit grooves, ›, the shade readout with RESET, 10 chip grids of recessed sockets, the track, the 2×3 finish bank', () => {
  const html = paintPickerHtml({ name: 'podium' })
  const keys = [...html.matchAll(/data-paint-family="([a-z]+)"[^>]*>([A-Z]+)<i class="led" aria-hidden="true"><\/i>/g)].map((x) => x[2])
  assert.deepEqual(keys, ['REC', 'RED', 'BLACK', 'GRAY', 'WHITE', 'BLUE', 'GREEN', 'ORANGE', 'YELLOW', 'PURPLE'])
  assert.match(html, /class="paint-key paint-family-more"[^>]*>›</)
  assert.match(html, /<output class="paint-readout"[^>]*><span class="paint-idx">--<\/span><span class="paint-of">\/<\/span><span class="paint-count">18<\/span><span class="paint-name">Stock paint<\/span><\/output>/)
  assert.match(html, /class="paint-key paint-reset"[^>]*>RESET<i class="led"/)
  assert.equal((html.match(/data-paint-grid="/g) ?? []).length, 10)
  assert.equal((html.match(/class="paint-swatch"/g) ?? []).length, 180)
  assert.equal((html.match(/data-paint-grid="[a-z]+"[^>]*hidden>/g) ?? []).length, 9, 'only REC is shown at first')
  assert.match(html, /class="paint-track" aria-hidden="true"><i><\/i><\/div>/)
  assert.deepEqual([...html.matchAll(/name="podium-finish" value="(\d+)">(\w+)<i class="led"/g)].map((x) => x[2]), FINISHES.map(([, n]) => n))
  assert.doesNotMatch(html, /factory|Custom Colour|paint-hsl|paint-hex|type="range"|type="color"/i, 'no Factory finish and no freeform HSV picker')
})
check('the CSS: milled grooves always drawn, accent from the #1351 build, finish-aware sheen on every chip, 2×6 desktop and 1×6 phone rows', () => {
  const css = stripComments(paintPickerCss('#x'))
  assert.match(css, /#x \.paint-picker \{ --paint-accent: var\(--vx-craft-light, var\(--vx-vermilion, #ff4f24\)\)/)
  assert.match(css, /#x :is\(\.paint-key, \.finishes > label\) > \.led \{[^}]*background: color-mix\(in srgb, var\(--paint-accent\) 26%, #07080a\)/, 'an unlit groove is a dark lens in its own colour')
  assert.match(css, /#x \.paint-key\[aria-pressed="true"\] > \.led,\s*#x \.finishes > label:has\(> input:checked\) > \.led \{ background: var\(--paint-accent\)/)
  for (const slug of ['metallic', 'pearl', 'satin', 'matte', 'brushed']) assert.match(css, new RegExp(`#x \\.paint-picker\\[data-finish="${slug}"\\] \\{ --paint-sheen:`), slug)
  assert.match(css, /#x \.paint-swatch i \{[^}]*background: var\(--paint-sheen\), var\(--paint\)/)
  assert.match(css, /#x \.paint-swatch \{[^}]*background: var\(--vx-hw-well[^}]*box-shadow: 0 2px 4px rgb\(0 0 0 \/ 0\.85\) inset/, 'each chip sits in a recessed socket')
  assert.match(css, /#x \.paint-chips \{[^}]*grid-template-columns: repeat\(var\(--paint-cols, 9\), calc\(\(100% - 5 \* var\(--paint-gap\)\) \/ 6\)\)/, 'desktop: 6 columns in view, 9 per row, 2 rows')
  assert.match(css, /@media \(max-width: 640px\) \{\s*#x \.paint-chips \{ grid-template-columns: repeat\(var\(--paint-count, 18\), calc\(\(100% - 5 \* var\(--paint-gap\)\) \/ 6\)\); \}\s*#x \.paint-swatch \{ block-size: 46px; \}/, 'phone: one swipe row of 6 larger chips')
  assert.match(css, /#x \.finishes \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
})

for (const surface of ['podium', 'garage', 'auto-store']) {
  check(`the selector's state on the mounted markup (${surface}): family keys, chips, readout, finish sheen, RESET, set()`, () => {
    const dom = domFrom(paintPickerHtml({ name: surface, swatches: true }))
    const events = []
    const h = paintPicker(dom, surface, (c) => events.push(c))
    assert.deepEqual(seen(dom, surface), { family: ['rec'], grids: ['rec'], chip: [], finish: [], readout: '-- / 18 Stock paint', sheen: 'stock', resetDisabled: true })

    dom.querySelectorAll('[data-paint-family]').find((t) => t.dataset.paintFamily === 'red').onclick()
    assert.deepEqual(seen(dom, surface).grids, ['red'])
    assert.equal(h.family, 'red')
    const crimson = dom.querySelectorAll(`input[name="${surface}-colour"]`).find((c) => c.dataset.family === 'red' && c.dataset.index === '1')
    crimson.checked = true
    crimson.onchange()
    assert.deepEqual(events.at(-1), { colour: '#b5121b' })
    let now = seen(dom, surface)
    assert.equal(now.readout, '02 / 18 Signal Crimson')
    assert.deepEqual(now.chip, ['red:#b5121b'])
    assert.equal(now.resetDisabled, false)

    const matte = dom.querySelectorAll(`input[name="${surface}-finish"]`).find((x) => x.value === String(MATTE_FINISH))
    matte.checked = true
    matte.onchange()
    assert.deepEqual(events.at(-1), { finish: MATTE_FINISH })
    assert.equal(seen(dom, surface).sheen, 'matte')
    assert.equal(h.colour, '#b5121b', 'a finish keeps the picked shade')

    dom.querySelector('.paint-reset').onclick()
    assert.deepEqual(events.at(-1), { colour: '', finish: null, reset: true })
    now = seen(dom, surface)
    assert.equal(now.readout, '-- / 18 Stock paint')
    assert.deepEqual([now.chip, now.finish, now.sheen, now.resetDisabled], [[], [], 'stock', true])

    const count = events.length
    h.set({ colour: '#1f47a8', finish: 1 })
    now = seen(dom, surface)
    assert.deepEqual([now.family, now.grids, now.chip, now.finish, now.readout, now.sheen], [['blue'], ['blue'], ['blue:#1f47a8'], ['1'], '03 / 18 Cobalt', 'pearl'])
    assert.equal(events.length, count, 'set() shows a saved paint without reporting a change')
    h.set({ colour: '#123456', finish: null })
    assert.equal(seen(dom, surface).readout, '-- / 18 Custom #123456', 'a hex from an older save is shown, not hidden')
    h.set(null)
    assert.equal(seen(dom, surface).readout, '-- / 18 Stock paint')
    h.set({ colour: '#b5121b', finish: null })
    h.setFamily('blue')
    now = seen(dom, surface)
    assert.deepEqual([now.family, now.chip, now.readout], [['blue'], [], '-- / 18 Signal Crimson'], 'browsing another family keeps the worn shade named')
    assert.equal(h.colour, '#b5121b', 'browsing a family does not repaint')
  })
}
check('the Garage Respray panel, the Car Podium and Auto Stores mount the same selector; RESET sends stock paint on each', () => {
  const garage = read('../games/voxels-world/places/sf/garage-ui.ts'), podium = read('page/podium-ui.ts'), store = read('../games/voxels-world/places/sf/auto-store-ui.ts')
  for (const [file, text, name] of [['garage-ui.ts', garage, 'garage'], ['podium-ui.ts', podium, 'podium'], ['auto-store-ui.ts', store, 'auto-store']]) {
    assert.match(text, /import \{[^}]*\bpaintPicker\b[^}]*\bpaintPickerHtml\b[^}]*\} from '(?:\.\/|(?:\.\.\/){4}engine\/page\/)paint\.ts'/, file)
    assert.ok(text.includes(`paintPickerHtml({ name: '${name}'`), `${file} mounts the shared markup`)
    assert.ok(text.includes(`paintPicker(`) && text.includes(`'${name}'`), `${file} binds it`)
  }
  // Garage and stores send `null` (stock) once both are clear, which is what RESET leaves.
  for (const text of [garage, store]) assert.match(text, /picker\.colour \|\| picker\.finish !== null \? \{ colour: picker\.colour, finish: picker\.finish \} : null/)
  assert.match(podium, /if \(c\.reset\) \{ sendPaint\(\{ reset: true \}\); return \}/, 'the podium asks workbench-vehicle for the variant\'s own paint')
  assert.match(read('page/workbench-vehicle.ts'), /if \(params\.reset\) \{/)
  // Enter on a focused family key, `›` or RESET does that key's job; it must not spray the car instead.
  assert.match(garage, /if \(curInCard instanceof HTMLButtonElement\) \{\s*e\.preventDefault\(\); e\.stopPropagation\(\); curInCard\.click\(\); return/, 'garage Enter clicks the focused key')
  for (const [file, text] of [['garage-ui.ts', garage], ['auto-store-ui.ts', store]]) assert.ok(!/\.paint-swatch \{ block-size/.test(text), `${file} leaves chip sizes to paint.ts`)
})

console.log('Podium-01 rail & chrome')
const css = stripComments(PODIUM_STYLE)
const ts = read('page/podium-ui.ts')
check('Podium-01 is the badge on the rail header and the index plate; the plate has an emerald pinhole and an amber OLED counter', () => {
  assert.equal(PODIUM_BADGE, 'Podium-01')
  assert.match(ts, /<p class="pod-sub">Car Podium · <span class="pod-model-badge">\$\{PODIUM_BADGE\}<\/span><\/p>/)
  assert.match(ts, /<span class="podium-badge-dot" aria-hidden="true"><\/span><img class="car-brand-mark"[^>]*><span class="podium-badge-name">\$\{esc\(record\.carName\)\}<\/span><span class="podium-badge-tag"[^>]*>\$\{esc\(badgeTagText\(\)\)\}<\/span><span class="podium-badge-model">\$\{PODIUM_BADGE\}<\/span>/)
  assert.match(ts, /return `\$\{pad2\(idx \+ 1\)\}\/\$\{pad2\(cars\.length\)\}`/)
  assert.match(css, /:is\(#podium-panel \.pod-status, #podium-name \.podium-badge-dot\) \{[^}]*var\(--pod-emerald, #36d977\)/)
  assert.match(css, /#podium-name \.podium-badge-tag \{[^}]*color: var\(--pod-amber, #ffb43a\)/)
  assert.doesNotMatch(ts, /AW-03/, 'the reference art\'s placeholder badge is not shipped')
})
check('every tab and dock key has an always-present unlit milled groove, lit in the build\'s accent when selected', () => {
  for (const t of ['CAR', 'SCENE', 'LIGHTS', 'OPTICS']) assert.match(ts, new RegExp(`role="tab"[^>]*><i class="led" aria-hidden="true"></i>${t}</button>`), t)
  assert.match(css, /:is\(#podium-cams, #podium-panel\) \.vx-hw-key > \.led \{[^}]*bottom: 3px;[^}]*background: rgb\(0 0 0 \/ 0\.58\)/)
  assert.match(css, /:is\(#podium-cams, #podium-panel\) \.vx-hw-key:is\(\[aria-pressed="true"\], \[aria-selected="true"\], \.is-on\) > \.led \{\s*background: var\(--pod-accent/)
  assert.match(css, /--pod-accent: var\(--vx-craft-light, var\(--vx-vermilion, #ff4f24\)\)/)
  // The dock: CORNER, FRONT, REAR, SIDE, WHEEL, SEAT and +, each a grooved key.
  assert.match(ts, /\['three-quarter', 'Corner'\],\s*\['front', 'Front'\],\s*\['rear', 'Rear'\],\s*\['side', 'Side'\],\s*\['close-wheel', 'Wheel'\],\s*\['seat', 'Seat'/)
  assert.match(ts, /data-camera="\$\{id\}"[\s\S]{0,240}?><i class="led" aria-hidden="true"><\/i>\$\{esc\(label\)\}/)
  assert.match(ts, /class="vx-hw-key cam-more"[^`]*><i class="led" aria-hidden="true"><\/i>\+<\/button>/)
})
check('MODEL is a recessed selector shown for one car too; VARIANT & TRIM is a 3-wide bank with trim-tinted grooves', () => {
  assert.match(ts, /<div class="sec model-sec">\s*<span class="fld-lbl">Model<\/span>/)
  assert.match(css, /#podium-panel \.model-sec select\.podium-select \{[^}]*background: var\(--vx-hw-well[^}]*box-shadow: 0 2px 4px rgb\(0 0 0 \/ 0\.82\) inset/)
  assert.match(css, /#podium-panel \.radio-bank \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(css, /#podium-panel \.radio-bank > label > \.led \{[^}]*background: color-mix\(in srgb, var\(--trim, #000000\) 42%/)
  assert.equal(trimHue('white'), '#e9e7e1')
  assert.equal(trimHue('Midnight navy'), '#2b3f7a')
  assert.equal(trimHue('stock'), null)
})
check('LAMPS & CAMERA: four metal toggle bats in recessed collars, the bezel ring dark at rest and emerald when ON', () => {
  for (const [cls, label] of [['lamps', 'Headlamps'], ['brakes', 'Brake'], ['reverse', 'Reverse'], ['free-camera', 'Free cam']]) {
    assert.match(ts, new RegExp(`toggleHtml\\('${cls}', 'pod-sw-[a-z]+', '${label}'\\)`), label)
  }
  assert.match(ts, /<button type="button" role="switch" aria-checked="false" aria-labelledby="\$\{id\}" class="pod-toggle vx-hit-44 \$\{cls\}">\s*<span class="pod-toggle-collar" data-vx-hw="toggle" aria-hidden="true"><span class="pod-toggle-ring"><\/span><span class="pod-toggle-bat"><\/span><\/span>/)
  assert.match(css, /#podium-panel \.pod-toggle-ring \{[^}]*box-shadow: 0 0 0 2px #0a0b0d/, 'the bezel ring is drawn dark at rest')
  assert.match(css, /#podium-panel \.pod-toggle\[aria-checked="true"\] \.pod-toggle-ring \{\s*box-shadow: 0 0 0 2px var\(--pod-emerald, #36d977\)/)
  assert.match(css, /--pod-emerald: #36d977;/)
  assert.match(css, /#podium-panel \.pod-toggle-bat \{[^}]*background: [^}]*var\(--vx-craft-carriage/, 'the bat is machined metal')
  assert.match(css, /#podium-panel \.pod-toggle \{[^}]*min-block-size: 44px/)
})
check('the orbit hint has raised A and D keycaps and is hidden on touch screens', () => {
  assert.match(ts, /<p class="pod-orbit-hint">Drag or <kbd class="vx-craft-kbd">A<\/kbd> <kbd class="vx-craft-kbd">D<\/kbd> to orbit · Scroll to zoom\.<\/p>/)
  assert.match(css, /@media \(hover: none\), \(pointer: coarse\) \{\s*#podium-panel \.pod-orbit-hint \{ display: none; \}/)
  assert.match(css, /#podium-panel \.pod-orbit-hint kbd \{[^}]*box-shadow:[^}]*0 2px 0 #0b0c0f/)
})

console.log('#1351 builds')
check('the seven builds in the kit\'s order, each with its own enclosure, read and written through vw.hwBuild', () => {
  assert.deepEqual(PODIUM_BUILDS.map((b) => b.name), ['Obsidian & Walnut', 'Prism Poly', 'Bay Mist Horizon', 'Carbon Low-Pro', 'Glossy White Ceramic', 'Atomic Jade', 'Atomic Purple'])
  assert.equal(HARDWARE_BUILD_KEY, 'vw.hwBuild')
  for (const [id, preset] of Object.entries(HARDWARE_PRESETS)) assert.equal(podiumBuildId(preset.build), id)
  assert.equal(slimFinishFor(HARDWARE_PRESETS['glossy-white-ceramic'].build), 'opal', 'light ceramic gets dark ink')
  assert.equal(slimFinishFor(HARDWARE_PRESETS['obsidian-walnut'].build), 'alloy')
  assert.match(ts, /for \(const el of surfaces\) \{ el\.setAttribute\('data-vx-surface', 'hardware'\)/)
  assert.match(ts, /for \(const el of surfaces\) applyHardwareBuild\(el, build\)/)
  assert.match(ts, /wearBuild\(saveHardwareBuild\(preset\.build\)/)
  assert.match(ts, /addEventListener\('storage', \(event\) => \{ if \(event\.key === HARDWARE_BUILD_KEY\) wearBuild\(loadHardwareBuild\(\)\) \}\)/)
  assert.doesNotMatch(ts, /vw-podium-finish|HW_FINISHES/, 'one theme store, not two')
})
check('translucent enclosures (Prism Poly, Atomic Jade, Atomic Purple) get CSS frosted backdrop transmission; solid ones do not', () => {
  const poly = Object.values(HARDWARE_PRESETS).filter((p) => p.build.enclosure.endsWith('-poly')).map((p) => p.name)
  assert.deepEqual(poly, ['Prism Poly', 'Atomic Jade', 'Atomic Purple'])
  assert.match(css, /:is\(#podium-panel, #podium-cams\)\[data-vx-enclosure\$="-poly"\]:not\(\[data-vx-live\]\),\s*#podium-header\[data-vx-enclosure\$="-poly"\] #podium-name \{\s*backdrop-filter: blur\(18px\)/)
  assert.match(css, /#podium-panel\[data-vx-surface="hardware"\]:not\(\[data-vx-live\]\),\s*#podium-cams\[data-vx-surface="hardware"\]:not\(\[data-vx-live\]\) \{\s*background: var\(--vx-craft-plate/)
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\) \{[\s\S]*:is\(#podium-panel, #podium-cams\)\[data-vx-enclosure\$="-poly"\],\s*#podium-header\[data-vx-enclosure\$="-poly"\] #podium-name \{ background: #11141a !important; \}/)
})

console.log('phone portrait & safe area')
const phone = /@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g
const phoneCss = [...css.matchAll(phone)].map((x) => x[1]).join('\n')
check('collapsed: back keycap top-left, plate bottom-left, Vermilion inspector key bottom-right, full-width camera dock', () => {
  assert.ok(ts.includes("const studioHref = '/studio/'"), 'the back key quits to the Studio, framed or opened alone')
  assert.match(ts, /back\.href = studioHref[\s\S]*header\.append\(back, caption\)/)
  assert.ok(ts.includes('<a href="${studioHref}">Studio</a>'), 'the expanded inspector uses the same return route')
  assert.match(css, /#podium-back \{ display: inline-flex;/, 'the back key shows at every size, inspector open or closed')
  assert.doesNotMatch(css, /#podium-back \{ display: none/, 'no viewport hides the only way back to the Studio')
  assert.match(phoneCss, /body:has\(#podium-panel\[hidden\]\) #podium-name \{\s*position: fixed;\s*left: max\(14px, env\(safe-area-inset-left, 0px\)\);[^}]*bottom: calc\(max\(12px, env\(safe-area-inset-bottom, 0px\)\) \+ var\(--podium-cams-h, 46px\) \+ 10px\)/)
  assert.match(phoneCss, /#podium-gear \{\s*top: auto;\s*right: max\(14px, env\(safe-area-inset-right, 0px\)\);\s*bottom: calc\(/)
  assert.match(ts, /gear-cap" data-vx-kind="main">\$\{SLIDERS_SVG\}/, 'the inspector key is the Vermilion primary cap with the sliders mark')
  assert.match(phoneCss, /#podium-cams \{\s*left: max\(14px, env\(safe-area-inset-left, 0px\)\);\s*right: max\(14px, env\(safe-area-inset-right, 0px\)\);[^}]*transform: none;/)
  assert.match(phoneCss, /#podium-cams \.cam-primary-bank > \.vx-hw-key \{ flex: 1 1 0; min-inline-size: 0; \}/)
})
check('the loading screen has its own way back to the Studio, and a failed load still finds its reload link', () => {
  const loading = read('podium/loading.html')
  assert.match(loading, /<a class="podium-load-back" href="\/studio\/"[^>]*>/, 'a stalled or failed load can still quit to the Studio')
  assert.match(loading, /<a hidden href="" data-reload>Reload the podium<\/a>/)
  assert.ok(read('page/podium.ts').includes("loader.querySelector<HTMLAnchorElement>('a[data-reload]')!.hidden = false"), 'failure unhides the reload link, not the back link')
})
check('open: plate top-left with no overlap, dock right above the sheet, milled fader scrollbar with a knurled thumb', () => {
  // The plate docks into the top-left header beside Radio (#1335's rule) whenever the sheet is open.
  assert.match(css, /@media \(max-width: 960px\) \{[\s\S]*#podium-name \{[^}]*position: static/)
  assert.doesNotMatch(phoneCss, /body:has\(#podium-panel:not\(\[hidden\]\)\) #podium-name/, 'nothing pulls the plate off the header while open')
  assert.match(phoneCss, /body:has\(#podium-panel:not\(\[hidden\]\)\) #podium-cams \{\s*bottom: calc\(var\(--podium-shelf, 400px\) \+ 6px\);/)
  assert.match(phoneCss, /#podium-panel \.pod-vscroll \{ display: block; \}/)
  assert.match(phoneCss, /#podium-panel \.scroll \{ padding: 8px 16px 16px 2px; scrollbar-width: none; \}/)
  assert.match(css, /#podium-panel \.pod-vscroll-thumb \{[^}]*repeating-linear-gradient\(180deg/)
  assert.match(ts, /<div class="pod-vscroll" aria-hidden="true"><i class="pod-vscroll-thumb"><\/i><\/div>/)
  assert.match(ts, /scrollBox\.addEventListener\('scroll', syncVScroll/)
})
check('walnut/enclosure side cheeks stay strictly inside env(safe-area-inset-*) on every side', () => {
  assert.match(css, /#podium-cheeks \.cheek \{[^}]*top: env\(safe-area-inset-top, 0px\);\s*bottom: env\(safe-area-inset-bottom, 0px\);[^}]*background: var\(--vx-craft-case/)
  assert.match(css, /#podium-cheeks \.cheek-l \{ left: env\(safe-area-inset-left, 0px\); \}/)
  assert.match(css, /#podium-cheeks \.cheek-r \{ right: env\(safe-area-inset-right, 0px\); \}/)
  assert.match(phoneCss, /#podium-cheeks \.cheek \{ display: block; \}/)
  assert.match(css, /#podium-cheeks \{ position: fixed; inset: 0 auto auto 0; inline-size: 0; block-size: 0; z-index: 5; pointer-events: none; \}/, 'the cheek wrapper is zero-size and never takes a tap')
  // The phone sheet and dock sit inside the cheeks (14px gutter > 7px cheek).
  assert.match(phoneCss, /#podium-panel \{\s*top: auto;\s*left: max\(14px, env\(safe-area-inset-left/)
})

console.log('zero horizontal overflow')
check('the 264px rail: chips, family keys, readout, finishes and toggles all fit, and every grid track can shrink', () => {
  const px = (re, text = css) => Number(re.exec(text)?.[1] ?? assert.fail(`no match for ${re}`))
  const panel = px(/#podium-panel\s*\{[^}]*inline-size:\s*min\((\d+)px/)
  const rail = panel - 2 * px(/#podium-panel > \.pod-inner\s*\{[^}]*padding:\s*\d+px (\d+)px/) - 2 * px(/#podium-panel \.scroll\s*\{[^}]*padding:\s*\d+px (\d+)px/)
  assert.equal(rail, 264)
  const paint = stripComments(paintPickerCss('#podium-panel'))
  const gap = px(/--paint-gap: (\d+)px/, paint)
  const chip = (rail - 5 * gap) / 6
  assert.ok(chip >= 34, `a desktop chip is ${chip.toFixed(1)}px`)
  const famGap = px(/\.paint-families \{ display: flex; gap: (\d+)px/, paint), more = px(/\.paint-family-row \{[^}]*minmax\(0, 1fr\) (\d+)px/, paint)
  const famKey = (rail - more - famGap - 5 * famGap) / 6
  assert.ok(famKey >= 34, `a family key is ${famKey.toFixed(1)}px, too narrow for BLACK`)
  const readout = rail - px(/\.paint-reset \{ min-inline-size: (\d+)px/, paint) - 6
  assert.ok(readout >= 150, `the readout gets ${readout}px for "02 / 18 SIGNAL CRIMSON"`)
  const finish = (rail - 2 * px(/\.finishes \{[^}]*gap: (\d+)px/, paint)) / 3
  assert.ok(finish >= 64, `a finish key is ${finish.toFixed(1)}px, too narrow for METALLIC`)
  const toggle = (rail - 8) / 2 - 34 - 8 - 8
  assert.ok(toggle >= 60, `a toggle's label gets ${toggle}px, too narrow for HEADLAMPS`)
  // Phone: 390px portrait sheet, 14px gutters, 10px inner padding, 2px + 16px scroll padding (the fader's room).
  const phoneRail = 390 - 2 * 14 - 2 * 10 - 2 - 16
  const thumb = (phoneRail - 5 * gap) / 6
  assert.ok(thumb >= 44, `a phone thumb chip is ${thumb.toFixed(1)}px (< 44px touch target)`)
  for (const [sel, body] of [...paint.matchAll(/([^{}]+)\{([^{}]*grid-template-columns[^{}]*)\}/g)].map((x) => [x[1].trim(), x[2]])) {
    const cols = /grid-template-columns:\s*([^;]+)/.exec(body)[1]
    assert.doesNotMatch(cols.replace(/minmax\(\s*0\s*,[^)]*\)/g, ''), /\dfr\b/, `${sel} has a track that cannot shrink: ${cols}`)
  }
})

check('the scroll track measures again once a picker bound while hidden is laid out (Auto Stores)', () => {
  const was = globalThis.ResizeObserver
  const watched = []
  let resized = null
  globalThis.ResizeObserver = class { constructor(fn) { resized = fn } observe(el) { watched.push(el) } }
  try {
    const dom = domFrom(paintPickerHtml({ name: 'auto-store' }))
    paintPicker(dom, 'auto-store', () => {})
    const grid = dom.querySelectorAll('[data-paint-grid]').find((g) => !g.hidden)
    assert.ok(watched.includes(grid), 'the visible grid is watched for its size')
    Object.assign(grid, { scrollWidth: 600, clientWidth: 200, scrollLeft: 0 })
    resized()
    const track = dom.querySelector('.paint-track')
    assert.equal(track.getAttribute('data-full'), 'false')
    assert.equal(track.style.getPropertyValue('--track-size'), '0.3333')
  } finally {
    globalThis.ResizeObserver = was
  }
})

if (failures.length) { console.error(`podium-craft: ${failures.length} failed`); process.exit(1) }
console.log('podium-craft: all passed')
