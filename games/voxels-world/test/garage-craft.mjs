// UI v1 Garage Bay Respray hardware craft (#1379), headless. What a browser would show is held here by the rules that
// make it: the garage's variant of the shared selector (paint.ts: CURATED PAINT SELECTOR, 2×7 chips in a tray, the 2×3
// FINISH MATRIX with Matte first, the FACTORY reset key), the right-docked rail and the phone's 50/50 split, the carved
// Enter/Esc legends, the bay badge's TAB and V keys (and that both keys do something), the camera angles inside the
// bay, the seven #1351 builds, and the arithmetic that says the deck fits a phone without scrolling. Frames are taken
// on a GPU host (engine/test/sf-garage.mjs).
//
//   node test/garage-craft.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BAY_FINISH_ORDER, FINISHES, MATTE_FINISH, PAINT_FAMILIES, paintBayCss, paintPicker, paintPickerHtml, paintShadeOf } from '../../../engine/page/paint.ts'
import { GARAGE_BADGE_HTML, GARAGE_CARD_HTML, GARAGE_STYLE, garageKeyAction, garageSubtitle } from '../places/sf/garage-ui.ts'
import { BAY_ANGLES, ORBIT_MOST, bayEye, fitBay, orbitEye, phoneBayView, standing, toRoom } from '../places/sf/garages.ts'
import { HARDWARE_PRESETS } from '../../../engine/kit/src/core/hardware-theme.js'

const read = (name) => readFileSync(new URL(`../../../engine/${name}`, import.meta.url), 'utf8')
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const failures = []
const check = (what, fn) => {
  try { fn(); console.log(`  ok   ${what}`) } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg.length > 400 ? `${msg.slice(0, 200)} … ${msg.slice(-160)}` : msg}`)
    failures.push(what)
  }
}
const css = stripComments(GARAGE_STYLE)
const bayCss = stripComments(paintBayCss('#garage-card'))
/** The body of the first `@media <query> {` block whose query contains `needle` (blocks end at a `}` on its own line). */
const media = (text, needle) => {
  const blocks = [...text.matchAll(/@media ([^{]+)\{([\s\S]*?)\n\}/g)].filter(([, q]) => q.includes(needle))
  assert.ok(blocks.length, `no @media block for ${needle}`)
  return blocks.map((b) => b[2]).join('\n')
}
const PHONE = '(max-width: 640px), (pointer: coarse) and (orientation: portrait)'

// ── A small DOM made from the selector's own markup, so the binder is tested against what the page mounts ──
function domFrom(html) {
  const all = []
  for (const m of html.matchAll(/<([a-z]+)([^>]*)>([^<]*)/g)) {
    const attrs = new Map()
    for (const [, k, v] of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs.set(k, v ?? '')
    all.push({
      tagName: m[1].toUpperCase(),
      attrs,
      textContent: m[3],
      value: attrs.get('value') ?? '',
      checked: false,
      disabled: false,
      hidden: attrs.has('hidden'),
      onclick: null,
      onchange: null,
      get dataset() {
        return Object.fromEntries([...attrs].filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v]))
      },
      get classList() { return (attrs.get('class') ?? '').split(/\s+/).filter(Boolean) },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      addEventListener() {},
      style: { setProperty() {} },
    })
  }
  const match = (el, sel) => {
    const cls = /^\.([\w-]+)$/.exec(sel)
    if (cls) return el.classList.includes(cls[1])
    const has = /^\[([\w-]+)\]$/.exec(sel)
    if (has) return el.attrs.has(has[1])
    const named = /^input\[name="([^"]+)"\]$/.exec(sel)
    if (named) return el.tagName === 'INPUT' && el.attrs.get('name') === named[1]
    throw new Error(`the test DOM does not know the selector ${sel}`)
  }
  return { querySelector: (sel) => all.find((el) => match(el, sel)) ?? null, querySelectorAll: (sel) => all.filter((el) => match(el, sel)) }
}

console.log('the garage\'s selector')
const bayHtml = paintPickerHtml({ name: 'garage', bay: true })
check('headings, the ten family tabs each with an unlit groove, ›, and the FACTORY reset key beside the shade readout', () => {
  assert.match(bayHtml, /class="paint-picker paint-section paint-bay"/)
  assert.match(bayHtml, />Curated Paint Selector</)
  assert.match(bayHtml, />Finish Matrix</)
  const tabs = [...bayHtml.matchAll(/data-paint-family="([a-z]+)"[^>]*>([A-Z]+)<i class="led" aria-hidden="true"><\/i>/g)].map((x) => x[2])
  assert.deepEqual(tabs, ['REC', 'RED', 'BLACK', 'GRAY', 'WHITE', 'BLUE', 'GREEN', 'ORANGE', 'YELLOW', 'PURPLE'])
  assert.match(bayHtml, /class="paint-key paint-family-more"[^>]*>›</)
  assert.match(bayHtml, /<\/output>\s*<button class="paint-key paint-reset" type="button"[^>]*>FACTORY<\/button>/)
})
check('the 2×3 matrix holds the 6 real finishes, Matte first where the mockups had a stock key, and no stock key in it', () => {
  const keys = [...bayHtml.matchAll(/name="garage-finish" value="(\d+)">(\w+)<i class="led" aria-hidden="true"><\/i>/g)]
  assert.deepEqual(keys.map((k) => k[2]), ['Matte', 'Gloss', 'Metallic', 'Pearl', 'Satin', 'Brushed'])
  assert.deepEqual(keys.map((k) => Number(k[1])), [...BAY_FINISH_ORDER])
  assert.equal(keys[0][1], String(MATTE_FINISH))
  assert.deepEqual([...BAY_FINISH_ORDER].sort((a, b) => a - b), FINISHES.map(([id]) => id).sort((a, b) => a - b))
  assert.equal((bayHtml.match(/factory/gi) ?? []).length, (bayHtml.slice(bayHtml.indexOf('paint-reset'), bayHtml.indexOf('</button>', bayHtml.indexOf('paint-reset'))).match(/factory/gi) ?? []).length, 'the word is on the reset key only')
})
check('the Podium\'s and Auto Stores\' selector is unchanged (RESET, Paint & Finish, no bay parts)', () => {
  const plain = paintPickerHtml({ name: 'podium', swatches: true })
  assert.match(plain, />Paint &amp; Finish</)
  assert.match(plain, />RESET<i class="led"/)
  assert.doesNotMatch(plain, /paint-bay|paint-tray|factory/i)
})
check('picking a shade and a finish reads out on the OLED; FACTORY puts both back to stock', () => {
  const dom = domFrom(bayHtml), events = []
  const h = paintPicker(dom, 'garage', (c) => events.push(c))
  dom.querySelectorAll('[data-paint-family]').find((t) => t.dataset.paintFamily === 'red').onclick()
  assert.deepEqual(dom.querySelectorAll('[data-paint-grid]').filter((g) => !g.hidden).map((g) => g.dataset.paintGrid), ['red'], 'a family filters the chips to itself')
  const crimson = dom.querySelectorAll('input[name="garage-colour"]').find((c) => c.dataset.family === 'red' && c.dataset.index === '1')
  crimson.checked = true
  crimson.onchange()
  const matte = dom.querySelectorAll('input[name="garage-finish"]')[0]
  matte.checked = true
  matte.onchange()
  assert.equal(`${dom.querySelector('.paint-idx').textContent} / ${dom.querySelector('.paint-count').textContent} ${dom.querySelector('.paint-name').textContent}`, '02 / 18 Signal Crimson')
  assert.deepEqual([h.colour, h.finish], ['#b5121b', MATTE_FINISH])
  dom.querySelector('.paint-reset').onclick()
  assert.deepEqual([h.colour, h.finish], ['', null])
  assert.deepEqual(events.at(-1), { colour: '', finish: null, reset: true })
})
check('REC\'s 14 chips in view are a mix of colours', () => {
  const rec = PAINT_FAMILIES[0].shades, half = Math.ceil(rec.length / 2)
  const seen = [...rec.slice(0, 7), ...rec.slice(half, half + 7)]
  assert.equal(seen.length, 14)
  assert.ok(new Set(seen.map(([, hex]) => paintShadeOf(hex).family)).size >= 6)
})
check('2 rows of 7 chips in a recessed tray, on the phone too, each in a socket that lights when picked', () => {
  const seven = /grid-template-columns: repeat\(var\(--paint-cols, 9\), calc\(\(100% - 6 \* var\(--paint-gap\)\) \/ 7\)\)/
  assert.match(bayCss, new RegExp(`#garage-card \\.paint-bay \\.paint-chips \\{[^}]*${seven.source}`), '7 in view; the family\'s other shades swipe in')
  assert.match(bayCss, /#garage-card \.paint-bay \.paint-tray \{[^}]*box-shadow:[^}]*inset/)
  assert.match(bayCss, /#garage-card \.paint-bay \.paint-swatch:has\(> input:checked\) \{[^}]*var\(--paint-accent\)/)
})
check('inactive tabs and finish keys keep a dark milled groove on desktop and phone; only the active one is lit', () => {
  // The groove is near-black with a little of the picked colour in it (#2305): enough to read as an LED that is off.
  const groove = /#garage-card \.paint-bay :is\(\.paint-family, \.finishes > label\) > \.led \{[^}]*block-size: 4px;[^}]*background: color-mix\(in srgb, var\(--paint-accent\) (\d+)%, #07080a\);[^}]*box-shadow: inset/.exec(bayCss)
  assert.ok(groove, 'no dark milled groove under the tabs and finish keys')
  assert.ok(Number(groove[1]) <= 30, `an inactive groove is ${groove[1]}% of the picked colour: it looks lit`)
  assert.match(bayCss, /#garage-card \.paint-bay \.paint-family\[aria-pressed="true"\] > \.led,\s*#garage-card \.paint-bay \.finishes > label:has\(> input:checked\) > \.led \{[^}]*background: var\(--paint-accent\)/)
  for (const text of [css, bayCss]) assert.doesNotMatch(text, /\.led[^{}]*\{[^}]*display: none/, 'no size hides a groove')
})

console.log('the card')
check('header: shop name, "street · Respray", one emerald pinhole, a milled groove', () => {
  assert.match(GARAGE_CARD_HTML, /<h2><\/h2>\s*<p class="where"><\/p>[\s\S]*<span class="garage-pinhole" aria-hidden="true"><\/span>[\s\S]*<hr class="vx-groove"/)
  assert.equal(garageSubtitle('South Van Ness Avenue'), 'South Van Ness Avenue · Respray')
  assert.equal(garageSubtitle(''), 'Respray', 'a garage with no street in the places data')
  assert.match(css, /#garage-card \.garage-pinhole \{[^}]*#36d977/)
  assert.doesNotMatch(GARAGE_CARD_HTML, /garage-led-bar/)
})
check('Spray (left, Vermilion, Enter carved top-left) beside Drive out (dark, Esc carved top-left) in deep cavities', () => {
  assert.match(GARAGE_CARD_HTML, /<button class="vx-hw-key spray" type="button" data-vx-kind="main"><kbd class="legend">Enter<\/kbd><span>Spray<\/span><\/button>[\s\S]*<button class="vx-hw-key out" type="button"><kbd class="legend">Esc<\/kbd><span>Drive out<\/span><\/button>/)
  assert.match(css, /#garage-card kbd\.legend \{[^}]*position: absolute;[^}]*top: \d+px;[^}]*left: \d+px;/)
  assert.match(css, /#garage-card \.keys button\.spray \{[^}]*var\(--vx-craft-primary, linear-gradient\([^)]*#ff4726/)
  assert.match(css, /#garage-card \.keys button\.spray kbd\.legend \{ color: rgb\(\d+ \d+ \d+ \/ 0\.65\)/)
  assert.match(css, /#garage-card \.key-well \{[^}]*box-shadow: inset/)
})
check('keyboard legends and the bay badge are for a keyboard: gone on touch and on a narrow screen', () => {
  assert.match(css, /@media \(pointer: coarse\), \(max-width: 640px\) \{\s*#garage-card kbd\.legend, #garage-badge \{ display: none !important; \}/)
})
check('the bay badge names the bay and the camera angle, with raised TAB and V keycaps', () => {
  assert.match(GARAGE_BADGE_HTML, /class="gb-title"/)
  assert.match(GARAGE_BADGE_HTML, /Camera angle/)
  assert.match(GARAGE_BADGE_HTML, /data-act="console"[^>]*><kbd class="vx-craft-kbd">Tab<\/kbd><span>Toggle console<\/span>/)
  assert.match(GARAGE_BADGE_HTML, /data-act="camera"[^>]*><kbd class="vx-craft-kbd gb-cam-key">V<\/kbd><span>Camera<\/span>/)
})
check('the keys the badge and the legends name do what they say', () => {
  const k = (key, code = key, o = {}) => ({ key, code, ...o })
  assert.equal(garageKeyAction(k('Tab'), 'paint', false), 'console')
  assert.equal(garageKeyAction(k('Tab', 'Tab', { shiftKey: true }), 'paint', false), 'back', 'Shift+Tab still walks the card\'s controls')
  assert.equal(garageKeyAction(k('v', 'KeyV'), 'paint', false), 'camera')
  assert.equal(garageKeyAction(k('v', 'KeyV'), 'repair', false), 'camera', 'the eye turns while the work goes on')
  assert.equal(garageKeyAction(k('v', 'KeyV', { ctrlKey: true }), 'paint', false), null, 'paste is not the camera')
  assert.equal(garageKeyAction(k('v', 'KeyV'), 'idle', false), null)
  assert.equal(garageKeyAction(k('Escape'), 'paint', false), 'finish')
  assert.equal(garageKeyAction(k('Escape'), 'paint', true), 'finish')
  assert.equal(garageKeyAction(k('Enter'), 'paint', false), 'enter')
  assert.equal(garageKeyAction(k('Enter'), 'paint', true), 'open', 'with the console put away, Enter brings it back before it can spray')
  assert.equal(garageKeyAction(k('ArrowDown'), 'paint', false), 'arrow')
  assert.equal(garageKeyAction(k('Enter'), 'spraying', false), null)
})

console.log('layouts')
check('desktop: an opaque rail docked right, full height, 360–400px (28% of the picture)', () => {
  assert.match(css, /#garage-card \{[^}]*top: env\(safe-area-inset-top, 0px\);\s*right: env\(safe-area-inset-right, 0px\);\s*bottom: env\(safe-area-inset-bottom, 0px\);\s*inline-size: clamp\(360px, 28vw, 400px\);/)
  assert.match(css, /#garage-card \{[^}]*background: var\(--vx-craft-plate, [^;]*\), #1c1c20;/)
  assert.match(GARAGE_CARD_HTML, /vx-bolt tl[\s\S]*vx-bolt tr[\s\S]*vx-bolt bl[\s\S]*vx-bolt br/)
})
check('phone portrait: the deck is the lower half, the bay\'s recessed window the upper, and a drag on it turns the eye', () => {
  const phone = media(css, PHONE)
  assert.match(phone, /#garage-card \{[^}]*top: 50dvh;[^}]*left: 0;[^}]*right: 0;[^}]*bottom: 0;/)
  assert.match(phone, /#garage-bay:not\(\[hidden\]\) \{[^}]*display: block;/)
  assert.match(phone, /#garage-bay \{[^}]*bottom: calc\(50dvh \+ \d+px\);/)
  assert.match(css, /#garage-bay \{[^}]*touch-action: none;/)
  assert.match(read('../games/voxels-world/places/sf/garage-ui.ts'), /bayEl\.addEventListener\('pointermove'/)
  for (const f of ['../games/voxels-world/places/sf/garage-ui.ts', 'page/paint.ts']) assert.doesNotMatch(read(f), /voxels\.world/i, `${f}: no watermark in the bay window`)
})
check('a short landscape picture keeps the side rail, even one narrow enough to match the phone rules', () => {
  assert.ok(css.indexOf('(max-height: 480px) and (orientation: landscape)') > css.indexOf(`@media ${PHONE}`), 'the landscape rules come after the phone\'s, so they win')
  const flat = media(css, '(max-height: 480px) and (orientation: landscape)')
  assert.match(flat, /#garage-card \{[^}]*top: env\(safe-area-inset-top, 0px\);[^}]*left: auto;/)
  assert.match(flat, /#garage-bay:not\(\[hidden\]\) \{ display: none; \}/)
})
/** `clamp(Apx, Bdvh, Cpx)` or `Apx`, at a viewport height. */
const px = (value, vh) => {
  const c = /^clamp\(([\d.]+)px, ([\d.]+)dvh, ([\d.]+)px\)$/.exec(value)
  if (c) return Math.max(+c[1], Math.min(+c[3], (+c[2] * vh) / 100))
  const p = /^([\d.]+)px$/.exec(value)
  assert.ok(p, `cannot size ${value}`)
  return +p[1]
}
const sizes = (block, vh) => Object.fromEntries(['head', 'tab', 'readout', 'chip', 'finish', 'key', 'gap'].map((n) => {
  const v = new RegExp(`--g-${n}: ([^;]+);`).exec(block)
  assert.ok(v, `--g-${n} is not set`)
  return [n, px(v[1], vh)]
}))
/** The paint deck's height: its rows as the CSS sizes them, and the milled paddings round them. */
const deck = (s) => {
  const num = (re, text) => Number((re.exec(text) ?? assert.fail(`no match for ${re}`))[1])
  const strip = 2 * num(/\.paint-family-row \{[^}]*padding: (\d+)px;/, bayCss)
  const tray = 2 * num(/\.paint-tray \{[^}]*padding: (\d+)px \d+px;/, bayCss) + num(/\.paint-chips \{[^}]*row-gap: (\d+)px;/, bayCss)
    + 2 * num(/\.paint-chips \{[^}]*padding: (\d+)px;/, bayCss)
    + num(/\.paint-track \{[^}]*block-size: (\d+)px;/, bayCss) + num(/\.paint-track \{[^}]*margin-block-start: (\d+)px;/, bayCss)
  const plate = 2 * num(/\.finishes \{[^}]*padding: (\d+)px;/, bayCss) + num(/\.finishes \{[^}]*row-gap: (\d+)px;/, bayCss)
  const well = 2 * num(/\.key-well \{[^}]*padding: (\d+)px;/, css)
  const groove = 2
  // 4 rows of the card (header, groove, selector, keys) and 4 of the selector (tabs, readout, tray, matrix): 6 gaps.
  return s.head + groove + (s.tab + strip) + s.readout + (2 * s.chip + tray) + (2 * s.finish + plate) + (s.key + well) + 6 * s.gap
}
check('the phone deck fits its half with no scrolling (390×844 with a home bar, 390×664 in a browser, 375×667)', () => {
  const phone = media(css, PHONE)
  const top = Number(/padding-top: (\d+)px;/.exec(phone)[1]), least = Number(/padding-bottom: max\((\d+)px, env\(safe-area-inset-bottom/.exec(phone)[1])
  for (const [w, h, inset] of [[390, 844, 34], [390, 664, 0], [375, 667, 0], [430, 932, 34]]) {
    const need = deck(sizes(phone, h)) + top + Math.max(least, inset)
    assert.ok(need <= h / 2, `${w}×${h}: the deck needs ${need.toFixed(1)}px of ${h / 2}`)
  }
})
check('the desktop rail fits 1280×720 and 1920×1080 with no scrolling', () => {
  const base = /#garage-card \{([^}]*)\}/.exec(css)[1]
  for (const h of [720, 1080]) {
    const s = sizes(base, h)
    // Past the deck's rows: the rail's padding (42), the two headings and their gaps (13 + a gap, twice).
    const need = deck(s) + 42 + 2 * (13 + s.gap)
    assert.ok(need <= h, `${h}: the rail needs ${need.toFixed(1)}px`)
  }
})
check('a 390px phone: chips are at least 44px wide, 7 to a row', () => {
  const phone = media(css, PHONE)
  const side = Number(/padding-left: max\((\d+)px, env\(safe-area-inset-left/.exec(phone)[1])
  const trayX = Number(/\.paint-tray \{[^}]*padding: \d+px (\d+)px;/.exec(bayCss)[1]) + Number(/\.paint-chips \{[^}]*padding: (\d+)px;/.exec(bayCss)[1])
  const gap = Number(/\.paint-bay \{[^}]*--paint-gap: (\d+)px/.exec(bayCss)[1])
  const chip = (390 - 2 * side - 2 * trayX - 6 * gap) / 7
  assert.ok(chip >= 44, `${chip.toFixed(1)}px`)
})

console.log('#1351 builds')
const ts = read('../games/voxels-world/places/sf/garage-ui.ts')
check('the card, the badge and the bay window are hardware surfaces that wear the saved build, again on every visit', () => {
  assert.match(ts, /el\.setAttribute\('data-vx-surface', 'hardware'\)/)
  assert.match(ts, /const surfaces = \[card, badge, bayEl\]/)
  assert.match(ts, /for \(const el of surfaces\) applyHardwareBuild\(el, build\)/)
  assert.match(ts, /if \(entering\) \{\s*wearBuild\(\)/)
  assert.match(ts, /event\.key === HARDWARE_BUILD_KEY/)
})
check('plate, ink, keycaps and LED accent come from the build; every enclosure colours the phone\'s window frame', () => {
  for (const v of ['--vx-craft-plate', '--vx-craft-ink', '--vx-craft-cap', '--vx-craft-cap-ink']) assert.ok((css + bayCss).includes(`var(${v}`), v)
  const enclosures = Object.values(HARDWARE_PRESETS).map((p) => p.build.enclosure)
  assert.equal(enclosures.length, 7)
  for (const e of enclosures) if (e !== 'graphite-walnut') assert.ok(css.includes(`[data-vx-enclosure="${e}"]`), e)
})
check('the three translucent builds frost the bay behind them, and are solid under reduced transparency', () => {
  assert.match(css, /#garage-card\[data-vx-enclosure\$="-poly"\] \{[^}]*backdrop-filter: blur\(/)
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\) \{[\s\S]*#garage-card\[data-vx-enclosure\$="-poly"\]/)
})

console.log('camera angles')
const land = {
  ground_at: () => 400,
  top_at: () => 7,
  world_kind(x, y, z) { return y <= 400 ? 7 : x >= 1000 && x <= 1200 && z >= 1900 && z <= 2100 && y <= 500 ? 9 : 0 },
}
const bay = fitBay({ id: 'test', name: 'Test Body Shop', street: 'Test St', x: 100, z: 200, nx: -1, nz: 0, widthM: 9 }, land)
/** The bay's eye in each way it is seen: a wide or a tall picture, the car nose in (as it is resprayed) or nose out. */
const eyes = () => {
  const s = standing(bay), car = [s.x, bay.fit.floorYCells + 7, s.z]
  return [false, true].flatMap((tall) => [true, false].map((noseIn) => {
    const way = noseIn ? -1 : 1
    return { what: `${tall ? 'tall' : 'wide'}, nose ${noseIn ? 'in' : 'out'}`, car, eye: bayEye(bay, car, [way * bay.fit.nx, 0, way * bay.fit.nz], tall) }
  }))
}
check('the phone keeps both bumpers inside the frame after a drag hits the bay wall', () => {
  const aspect = 390 / 844
  const room = { ...bay, fit: { ...bay.fit, widthM: 9.4, depthM: 9.6 } }
  const s = standing(room), car = [s.x, room.fit.floorYCells + 7, s.z]
  for (const sign of [-1, 1]) for (const turn of [0, -.5, .5, -.65, .65, -ORBIT_MOST, ORBIT_MOST]) {
    const fx = sign * room.fit.nx, fz = sign * room.fit.nz
    const { eye, fov } = phoneBayView(room, car, [fx, 0, fz], turn, aspect, 60)
    const { yaw, pitch } = eye
    for (const end of [-22, 22]) for (const side of [-9, 9]) for (const rise of [-7, 8]) {
      const x = car[0] + end * fx + side * fz - eye.at[0], z = car[2] + end * fz - side * fx - eye.at[2]
      const depth = (x * Math.sin(yaw) - z * Math.cos(yaw)) * Math.cos(pitch) + (car[1] + rise - eye.at[1]) * Math.sin(pitch)
      const width = depth * aspect * Math.tan(fov * Math.PI / 360)
      const lateral = x * Math.cos(yaw) + z * Math.sin(yaw)
      assert.ok(Math.abs(lateral) < width, 'turn ' + turn + ' put a corner at ' + lateral / width)
    }
  }
})
const away = (eye, car) => Math.hypot(car[0] - eye.at[0], car[2] - eye.at[2])
const moved = (a, b) => Math.hypot(a.at[0] - b.at[0], a.at[2] - b.at[2])
check('a drag starts from where the eye stands: a small turn moves it a little and keeps its distance (a phone\'s eye is out of the door)', () => {
  assert.ok(bay)
  assert.ok(eyes().some(({ eye }) => toRoom(bay.fit, eye.at[0], eye.at[2])[1] < 0), 'one of these eyes is outside the front')
  for (const { what, car, eye } of eyes()) {
    for (const turn of [0.05, -0.05]) {
      const to = orbitEye(bay, car, eye, turn), r = away(eye, car)
      assert.ok(moved(to, eye) <= Math.abs(turn) * r + 2, `${what}: turned ${turn}, it jumped ${moved(to, eye).toFixed(0)} cells (an arc of ${(Math.abs(turn) * r).toFixed(1)})`)
      assert.ok(Math.abs(away(to, car) - r) <= 2, `${what}: turned ${turn}, its distance went ${r.toFixed(0)} → ${away(to, car).toFixed(0)}`)
    }
  }
})
check('V\'s angles turn the eye round the car, keep clear of it and look at it, inside the walls or out through the door', () => {
  assert.ok(BAY_ANGLES.length >= 3 && BAY_ANGLES[0].turn === 0)
  assert.ok(BAY_ANGLES.every(({ turn }) => Math.abs(turn) <= ORBIT_MOST), 'a drag can reach every angle V does')
  const W = bay.fit.widthM * 10, D = bay.fit.depthM * 10
  for (const { what, car, eye } of eyes()) {
    assert.deepEqual(orbitEye(bay, car, eye, 0), eye, 'no turn is the eye as it was')
    for (const turn of [...BAY_ANGLES.slice(1).map((a) => a.turn), ORBIT_MOST, -ORBIT_MOST]) {
      const to = orbitEye(bay, car, eye, turn), at = `${what}, turned ${turn}`
      const [lx, lz] = toRoom(bay.fit, to.at[0], to.at[2])
      assert.ok(lz <= D - 2 && lz >= Math.min(4, toRoom(bay.fit, eye.at[0], eye.at[2])[1] - 1), `${at}: depth ${lz.toFixed(0)} of ${D}`)
      if (lz < 4) assert.ok(lx >= bay.door.left - 1 && lx <= bay.door.right + 1, `${at}: outside the front, it looks through the door (${lx.toFixed(0)}, door ${bay.door.left}–${bay.door.right})`)
      else assert.ok(lx >= 4 && lx <= W - 4, `${at}: inside the walls (${lx.toFixed(0)} of ${W})`)
      assert.ok(away(to, car) >= 28, `${at}: not inside the car (${away(to, car).toFixed(0)} cells)`)
      assert.ok(Math.abs(Math.atan2(car[0] - to.at[0], -(car[2] - to.at[2])) - to.yaw) < 1e-6 || to === eye, `${at}: looks at the car`)
      assert.ok(moved(to, eye) > 3, `${at}: moves`)
    }
  }
})

if (failures.length) { console.error(`garage-craft: ${failures.length} failed`); process.exit(1) }
console.log('garage-craft: all passed')
