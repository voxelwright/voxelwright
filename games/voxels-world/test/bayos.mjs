// BayOS, the in-world phone (#1336), checked in Node with no browser and no GPU: which shape it takes on a desk, an
// upright phone, a phone on its side and while driving; how it stows (swipe, sky tap); the Stow key read from the live
// binding; the weather line; that every app route exists with its own icon; that no app name or header can break
// inside a word ("DoorSma / sh" in the Dec 10 landscape drawer); that the sheet and drawer rules match the numbers the
// code uses; that the combat keys fade under them and come back however the phone closes; that the driving strip
// covers nothing else on the screen and the objective steps aside for it; and that live ticks write
// in place. What it looks like is left to the batched GPU look (desktop, 390x844 portrait, 844x390 landscape).
//
//   node games/voxels-world/test/bayos.mjs
import { readPlayHud } from '../../../engine/test/lib/page-source.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createActions } from '../../../engine/page/actions.ts'
import { createDoorSmashApp } from '../places/sf/delivery-ui.ts'
import { findOverlaps, hudScaleFor } from '../../../engine/page/hud-shell.ts'
import { BAYOS_HOME_ORDER, BAYOS_ROUTES, bayosForm, DRAWER_MAX_PX, DRAWER_MIN_PX, DRAWER_SHARE, drawerWidth, isSkyTap, ROAD_AHEAD, SHEET_SHARE, sfWeatherLine, stowKey, swipeStows } from '../../../engine/page/phone.ts'
import { createFixerApp, fixerView } from '../src/police-ui.ts'
import { createGarageApp } from '../places/sf/garage.ts'
import { mackMessage } from '../places/sf/intro/messages.ts'
import { here } from '../../../engine/test/kit.mjs'

const failures = []
const check = (what, fn) => {
  try {
    fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    console.log(`  FAIL ${what}: ${(err instanceof Error ? err.message : String(err)).slice(0, 400)}`)
    failures.push(what)
  }
}
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const cssOf = (src) => (/const STYLE = \/\* css \*\/ `([\s\S]*?)`\n/.exec(src)?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
const phoneSrc = read('page/phone.ts')
const phoneCss = cssOf(phoneSrc)
const dsSrc = read('../games/voxels-world/places/sf/delivery-ui.ts')
const dsCss = cssOf(dsSrc)
const policeSrc = read('../games/voxels-world/src/police-ui.ts')
const radioSrc = read('page/radio-ui.ts')
const radioCss = cssOf(radioSrc)
/** The body of the first rule whose selector list matches `sel` exactly (whitespace-insensitive). */
const rule = (css, sel) => {
  const norm = (s) => s.replace(/\s+/g, ' ').trim()
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (norm(m[1]) === norm(sel)) return m[2]
  return null
}

// ── 1. Which shape: desk, sheet, drawer, strip, dock ──
check('a mouse gets the titanium handset at any size, driving or not', () => {
  for (const [vw, vh] of [[1280, 720], [1920, 1080], [500, 900]]) for (const driving of [false, true]) {
    assert.equal(bayosForm({ coarse: false, vw, vh, driving, app: false }), 'desk')
  }
})
check('touch upright on foot is the bottom sheet (no phone inside the phone), home or app', () => {
  assert.equal(bayosForm({ coarse: true, vw: 390, vh: 844, driving: false, app: false }), 'sheet')
  assert.equal(bayosForm({ coarse: true, vw: 390, vh: 844, driving: false, app: true }), 'sheet')
})
check('touch on its side on foot is the right drawer, home or app', () => {
  assert.equal(bayosForm({ coarse: true, vw: 844, vh: 390, driving: false, app: false }), 'drawer')
  assert.equal(bayosForm({ coarse: true, vw: 844, vh: 390, driving: false, app: true }), 'drawer')
})
check('driving on its side: the home screen is the top-centre strip, an app goes to the clear dock', () => {
  assert.equal(bayosForm({ coarse: true, vw: 844, vh: 390, driving: true, app: false }), 'strip')
  assert.equal(bayosForm({ coarse: true, vw: 844, vh: 390, driving: true, app: true }), 'dock')
})
check('driving upright keeps the dock clear of the car (#255)', () => {
  assert.equal(bayosForm({ coarse: true, vw: 390, vh: 844, driving: true, app: false }), 'dock')
})
check('the form follows the state: open on foot, get in, open an app, go home, get out', () => {
  const seq = [
    { driving: false, app: false }, { driving: true, app: false }, { driving: true, app: true },
    { driving: true, app: false }, { driving: false, app: false },
  ].map((s) => bayosForm({ coarse: true, vw: 844, vh: 390, ...s }))
  assert.deepEqual(seq, ['drawer', 'strip', 'dock', 'strip', 'drawer'])
})

// ── 2. Sizes: the CSS uses the numbers the code names ──
check('the sheet is 76% of what is seen, full width, zoom-corrected', () => {
  assert.equal(SHEET_SHARE, 0.76)
  const body = rule(phoneCss, '.form-sheet .ph-chassis')
  assert.ok(body, 'no .form-sheet .ph-chassis rule')
  assert.match(body, /width:\s*calc\(100vw \/ var\(--hud-scale, 1\)\)/)
  assert.match(body, /height:\s*calc\(var\(--ph-seen, calc\(100dvh \/ var\(--hud-scale, 1\)\)\) \* 0\.76\)/)
  assert.match(rule(phoneCss, '[data-panel="phone"].form-sheet') ?? '', /left:\s*0;[\s\S]*right:\s*0;/)
})
check('the sheet drops the second status line and notch, and shows the titanium lip', () => {
  assert.match(rule(phoneCss, '.form-sheet :is(.ph-status, .ph-notch), .form-sheet .ph-chassis::after') ?? '', /display:\s*none/)
  assert.match(rule(phoneCss, '.form-sheet .ph-lip') ?? '', /display:\s*flex/)
})
check('the drawer is about a third of the width, full height, docked right', () => {
  assert.equal(DRAWER_SHARE, 0.34)
  const body = rule(phoneCss, '.form-drawer .ph-chassis')
  assert.ok(body, 'no .form-drawer .ph-chassis rule')
  assert.match(body, new RegExp(`width:\\s*calc\\(clamp\\(${DRAWER_MIN_PX}px, calc\\(34vw \\/ var\\(--hud-scale, 1\\)\\), ${DRAWER_MAX_PX}px\\) \\+ env\\(safe-area-inset-right, 0px\\)\\)`))
  assert.match(body, /max-width:\s*min\(calc\(50vw \/ var\(--hud-scale, 1\)\), calc\(100vw \/ var\(--hud-scale, 1\) - 160px\)\)/)
  assert.match(body, /height:\s*var\(--ph-seen/)
  assert.match(rule(phoneCss, '[data-panel="phone"].form-drawer') ?? '', /top:\s*0;[\s\S]*right:\s*0;[\s\S]*bottom:\s*0;/)
  // 844x390 (a common phone on its side): the left two thirds stay on the street.
  const w = drawerWidth(844)
  assert.ok(w / 844 <= 0.35 && w / 844 >= 0.33, `drawer ${w}px is ${(w / 844 * 100).toFixed(1)}% of 844`)
  assert.equal(drawerWidth(2000), DRAWER_MAX_PX)
})
check('the strip is one row at the top centre, holds no app, and its keys are 44 px targets', () => {
  const pos = rule(phoneCss, '[data-panel="phone"].form-strip') ?? ''
  assert.match(pos, /left:\s*50%/)
  assert.match(pos, /transform:\s*translateX\(-50%\)/)
  assert.match(pos, /bottom:\s*auto/)
  assert.match(rule(phoneCss, '.form-strip .ph-chassis') ?? '', /height:\s*60px/)
  assert.match(rule(phoneCss, '.form-strip .ph-screen') ?? '', /flex-direction:\s*row/)
  assert.match(phoneCss, /\.form-strip :is\([^)]*\.ph-app-stage[^)]*\)/)
  assert.match(rule(phoneCss, '.form-strip .ph-app-btn') ?? '', /min-width:\s*44px;\s*min-height:\s*44px/)
})
check('no form keeps the desk-only centring or driving offsets', () => {
  assert.match(phoneCss, /\[data-panel="phone"\]\.form-desk \{ right: 50%; transform: translateX\(50%\); \}/)
  assert.doesNotMatch(phoneCss, /\[data-panel="phone"\]:not\(\.mobile-drive-dock\) \{ right: 50%/)
})

// ── 3. Combat keys under the sheet and drawer ──
check('Shoot, Aim, Jump, Reload and Weapon (the right arc) fade to 0 and take no touch, hit areas too', () => {
  const on = 'html.phone-open:is([data-phone-form="sheet"], [data-phone-form="drawer"])'
  assert.match(rule(phoneCss, `${on} #realm .act`) ?? '', /opacity:\s*0 !important/)
  assert.match(rule(phoneCss, `${on} :is(#realm .act, #realm .act *, #realm .act *::before, #realm .act *::after)`) ?? '', /pointer-events:\s*none !important/)
  // Keyed on phone-open, which closePhone and destroy both remove, and the form mark goes with it.
  assert.match(phoneSrc, /const closePhone[\s\S]*?classList\.remove\('phone-open', 'phone-drive-dock'\)[\s\S]*?delete document\.documentElement\.dataset\.phoneForm/)
  assert.match(phoneSrc, /destroy\(\) \{[\s\S]*?delete document\.documentElement\.dataset\.phoneForm/)
})
check('the left thumbstick, minimap and street stay live: nothing outside the right arc is faded', () => {
  for (const m of phoneCss.matchAll(/html\.phone-open:is\(\[data-phone-form="sheet"\], \[data-phone-form="drawer"\]\) ([^{]+)\{/g)) {
    assert.match(m[1], /#realm \.act/, `a rule under the sheet reaches beyond the right arc: ${m[1].trim()}`)
  }
})

// ── 4. Stowing ──
check('Escape on an open Valet option leaves native dismissal to the browser and keeps the phone open', () => {
  const handler = phoneSrc.slice(phoneSrc.indexOf('  const onKeyDown ='), phoneSrc.indexOf('  const onPhoneAlways ='))
  let stopped = false
  const select = { matches: (selector) => selector === ':open' }
  const onKeyDown = runInNewContext(`${stripTypeScriptTypes(handler)}\nonKeyDown`, {
    opts: { engaged: () => true, blocked: () => false },
    isOpen: true,
    HTMLInputElement: class {},
    CSS: { supports: (selector) => selector === 'selector(:open)' },
    closePhone: () => assert.fail('Escape stowed the phone'),
  })
  onKeyDown({
    code: 'Escape',
    target: { tagName: 'OPTION', closest: (selector) => selector === 'select' ? select : null },
    preventDefault: () => assert.fail('Escape canceled native picker dismissal'),
    stopImmediatePropagation: () => { stopped = true },
  })
  assert.equal(stopped, true, 'Escape must stay out of game and Settings handlers')
})
check('a swipe stows on distance or a flick, never on a nudge or an upward drag', () => {
  assert.equal(swipeStows({ distance: 3, speed: 0, size: 640, moved: true }), false)
  assert.equal(swipeStows({ distance: 30, speed: 0, size: 640, moved: true }), false)
  assert.equal(swipeStows({ distance: 180, speed: 0, size: 640, moved: true }), true)
  assert.equal(swipeStows({ distance: 40, speed: 1.4, size: 640, moved: true }), true, 'a flick projects past the threshold')
  assert.equal(swipeStows({ distance: -80, speed: -1, size: 640, moved: true }), false)
  assert.equal(swipeStows({ distance: 200, speed: 0, size: 640, moved: false }), false)
})
check('a tap on the sky above the sheet stows; a look drag, a long press or a tap on the sheet does not', () => {
  const sheetTop = 203 // 844 x (1 - 0.76)
  assert.equal(isSkyTap({ dx: 2, dy: 1, ms: 120, y: 90, sheetTop }), true)
  assert.equal(isSkyTap({ dx: 40, dy: 3, ms: 120, y: 90, sheetTop }), false)
  assert.equal(isSkyTap({ dx: 0, dy: 0, ms: 900, y: 90, sheetTop }), false)
  assert.equal(isSkyTap({ dx: 0, dy: 0, ms: 100, y: 400, sheetTop }), false)
  assert.equal(isSkyTap({ dx: 0, dy: 0, travel: 50, ms: 200, y: 90, sheetTop }), false, 'a look drag that returns')
  assert.match(phoneSrc, /addEventListener\('pointermove', onSkyMove, true\)/)
})
check('the sky tap is upright only, a listener (not an overlay), and leaves the minimap and keys their taps', () => {
  assert.match(phoneSrc, /const onSkyDown[\s\S]*?form !== 'sheet'/)
  assert.match(phoneSrc, /SKY_IGNORE = '[^']*#minimap/)
  assert.match(phoneSrc, /SKY_IGNORE = '[^']*button/)
  assert.match(rule(phoneCss, '[data-panel="phone-scrim"]') ?? '', /pointer-events:\s*none/)
})
check('the drawer swipes right, the others down, and the strip has no swipe', () => {
  assert.match(phoneSrc, /const axis = form === 'drawer' \? 'x' : 'y'/)
  assert.match(phoneSrc, /form === 'strip'\) return/)
  assert.match(rule(phoneCss, '[data-panel="phone"].form-drawer.open') ?? '', /translate:\s*var\(--ph-drag, 0px\) 0/)
})

// ── 5. The Stow key reads the live binding ──
check('Stow names the phone key by keyboard, B by pad on foot, the pad button driving, nothing by touch', () => {
  const store = new Map()
  const acts = createActions({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) })
  const k = (device, padMenu) => stowKey(device, { key: acts.glyph('phone', 'keyboard'), pad: acts.glyph('phone', 'pad'), padMenu })
  assert.equal(k('keys', true), 'Esc', 'the open phone takes ↑ to move its focus, so it cannot be named to stow')
  assert.equal(k('touch', true), '')
  assert.equal(k('pad', true), 'B')
  assert.equal(k('pad', false), acts.glyph('phone', 'pad'))
  assert.ok(acts.rebind('phone', 'KeyP').ok)
  assert.equal(k('keys', true), 'P', 'a rebind shows at once')
})
check('no Stow label is written by hand ([P] or [↑] in the markup)', () => {
  assert.doesNotMatch(phoneSrc, /Stow \[(?!key\])/)
  assert.match(phoneSrc, /<span class="ph-stow-key"><\/span>/)
  assert.match(phoneSrc, /const syncPhoneBinding = \(\) => \{[\s\S]*?syncStowKey\(\)/)
})
check('on foot the phone is a pad menu (B backs out to stow); driving, the pad stays play\'s', () => {
  assert.match(phoneSrc, /panel\.toggleAttribute\('data-pad-menu', isOpen && !opts\.driving\(\)\)/)
  assert.match(phoneSrc, /panel\.removeAttribute\('data-pad-menu'\)/)
})

// ── 6. Home screen ──
check('the open driving strip drops its stowed offset', () => {
  assert.match(rule(phoneCss, '[data-panel="phone"].form-strip.open') ?? '', /translate:\s*0 0/)
})
check('the Map tile joins when the minimap is made after the phone', () => {
  assert.match(phoneSrc, /const syncMapTile = [\s\S]*?renderHomeGrid\(\)/)
  assert.match(phoneSrc, /syncStowKey\(\)\n\s+syncMapTile\(\)/)
})
check('Fixer claims no payment and its button labels wrap', () => {
  assert.doesNotMatch(policeSrc, /require immediate payment/)
  assert.doesNotMatch(/\.fx-btn \{[^}]*\}/.exec(policeSrc)?.[0] ?? '', /nowrap/)
})
check('the active radio row keeps light swatch text, and Radio Off keeps a visible mark', () => {
  assert.doesNotMatch(radioSrc, /\.rp-item\.active :is\([^)]*\.rp-swatch/)
  assert.match(radioSrc, /item\.id === 'off' \? CHECK_GLYPH : EQ_GLYPH/)
})
check('Fixer says to stay unseen until the search ends, and its stars shrink to fit the landscape drawer', () => {
  assert.match(policeSrc, /class="fx-note">[^<]*until the search ends/)
  assert.match(/\.fx-stars svg \{[^}]*\}/.exec(policeSrc)?.[0] ?? '', /flex:0 1 34px;[^}]*min-width:0/)
  for (const sel of [/\.fixer-app main \{[^}]*\}/, /\.fx-card \{[^}]*\}/]) assert.match(sel.exec(policeSrc)?.[0] ?? '', /grid-template-columns:minmax\(0,1fr\)/)
})
check('the active radio station name reads at 4.5:1 or better, hovered too', () => {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const lum = (c) => c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const accent = rgb(/--rp-accent: var\(--vx-vermilion, (#[0-9a-f]{6})\)/.exec(radioSrc)[1])
  // The background the active row has under a pointer: the last matching rule wins at equal or higher specificity.
  const own = /\.rp-item\.active:hover \{ background: color-mix\(in srgb, var\(--rp-accent\) (\d+)%, (#[0-9a-f]{6})\)/.exec(radioSrc)
  const bg = own ? rgb(own[2]).map((v, i) => v + (accent[i] - v) * Number(own[1]) / 100) : rgb(/--rp-surface-hover: (#[0-9a-f]{6})/.exec(radioSrc)[1])
  const ratio = (lum(accent) + 0.05) / (lum(bg) + 0.05)
  assert.ok(ratio >= 4.5, `${ratio.toFixed(2)}:1`)
})
check('the weather line reads the world: "San Francisco · 64°F" mid-afternoon, cooler in fog and at night', () => {
  assert.equal(sfWeatherLine(15, 'clear'), 'San Francisco · 64°F')
  const t = (h, s) => Number(/(\d+)°F$/.exec(sfWeatherLine(h, s))[1])
  assert.ok(t(15, 'fog') < t(15, 'clear'))
  assert.ok(t(4, 'night') < t(15, 'clear'))
  for (let h = 0; h < 24; h++) assert.ok(t(h, null) >= 52 && t(h, null) <= 64, `${h}:00 is ${t(h, null)}°F`)
  assert.doesNotMatch(phoneSrc, /64°F'/, 'no fixed temperature written into the page')
})
check('the home grid is three columns in BayOS order with Messages\' place kept', () => {
  assert.match(rule(phoneCss, '.ph-grid') ?? '', /grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/)
  assert.deepEqual([...BAYOS_HOME_ORDER], ['doorsmash', 'garage', 'fixer', 'radio', 'map', 'messages'])
  assert.match(phoneSrc, /slot\.dataset\.slot = 'messages'/)
})
check('the status line has one 5G, and the Live Activity pill reads "DoorSmash · On shift · $75"', () => {
  const status = /<div class="ph-status"[\s\S]*?<\/div>\s*<\/div>/.exec(phoneSrc)?.[0] ?? ''
  assert.equal((status.match(/5G/g) ?? []).length, 2, 'once shown, once in its label') // `<span>5G</span>` and the aria-label
  assert.match(phoneSrc, /class="ph-live-title">DoorSmash</)
  assert.match(phoneSrc, /const sub = live \? `On shift · \$\{text\.slice\(2\)\}` : ''/)
})

// ── 7. Routes: every app BayOS opens exists, with its own tile ──
check('every route exists: home, DoorSmash, Valet, Fixer, Radio, Map, Messages', () => {
  assert.deepEqual([...BAYOS_ROUTES], ['home', 'doorsmash', 'garage', 'fixer', 'radio', 'map', 'messages'])
  assert.equal(mackMessage().id, 'messages')
  assert.equal(mackMessage().badge(), null)
  assert.equal(mackMessage(() => true).badge(), 1)
  const ctrl = { subscribe: () => () => {} }
  assert.equal(createDoorSmashApp(ctrl).id, 'doorsmash')
  assert.equal(createGarageApp({ model: 'sedan', color: 'Red' }, async () => true, () => null, () => []).id, 'garage')
  assert.equal(createFixerApp({ snapshot: () => ({}), callFixer: () => ({ ok: true, reason: '' }), routeNearestGarage: async () => ({ ok: true }), surrender: () => true }).id, 'fixer')
  assert.match(phoneSrc, /id: 'radio', name: 'Radio'/)
  assert.match(phoneSrc, /tiles\.push\(\{ id: 'map', name: 'Map'/)
})
check('each app has a bespoke BayOS glyph and tile finish', () => {
  for (const id of BAYOS_HOME_ORDER) {
    assert.match(phoneSrc, new RegExp(`\\n  ${id}: solid\\(`), `no glyph for ${id}`)
    assert.ok(rule(phoneCss, `.ph-app-btn[data-app-id="${id}"] .ph-app-ic`), `no tile for ${id}`)
  }
})

// ── 8. Nothing breaks inside a word (the "DoorSma / sh" fault) ──
/** Rules that let a word break mid-word, or a title that may wrap at all. */
const wordBreakFaults = (css, sels) => {
  const out = []
  for (const sel of sels) {
    const body = rule(css, sel)
    if (!body) { out.push(`${sel}: missing`); continue }
    if (/overflow-wrap:\s*anywhere|word-break:\s*break-all|overflow-wrap:\s*break-word/.test(body)) out.push(`${sel}: breaks inside words`)
    if (!/white-space:\s*nowrap/.test(body)) out.push(`${sel}: may wrap`)
  }
  return out
}
check('app names, the DoorSmash brand, tabs and app headers stay one line', () => {
  assert.deepEqual(wordBreakFaults(phoneCss, ['.ph-app-name', '.ph-live-title', '.ph-foot-btn']), [])
  assert.deepEqual(wordBreakFaults(dsCss, ['.ds-title', '.ds-stats', '.ds-tab', '.ds-section', '.ds-status', '.ds-pay']), [])
  assert.match(policeSrc, /\.fixer-app h2 \{[^}]*white-space:nowrap/)
  assert.match(phoneCss, /\.ph-app-root \.garage h2 \{[^}]*white-space: nowrap/)
  assert.match(radioCss, /#radio-picker\.rp-docked \.rp-title \{[^}]*white-space: nowrap/)
  // (Only chat bubbles may break long user text anywhere.)
  assert.doesNotMatch(phoneCss, /overflow-wrap:\s*anywhere|word-break:\s*break-all/)
})
check('the gate fails on the old phone (main before #1336: names broke anywhere in four columns)', () => {
  const old = '.ph-app-name { max-width: 100%; font-size: 10px; font-weight: 650; text-align: center; overflow-wrap: anywhere; }'
  assert.deepEqual(wordBreakFaults(old, ['.ph-app-name']), ['.ph-app-name: breaks inside words', '.ph-app-name: may wrap'])
})
check('in the 844 px drawer "DoorSmash" fits its column and the DoorSmash header fits its row', () => {
  // Bold system sans averages ~0.62 em a glyph; a safe over-estimate.
  const textPx = (s, px, em = 0.62) => s.length * px * em
  const w = drawerWidth(844)
  const col = (w - 3 - 32 - 8 - 2 * 8) / 3 // chassis rim, home padding, grid padding, two gaps
  assert.ok(textPx('DoorSmash', 12) <= col, `"DoorSmash" ~${textPx('DoorSmash', 12).toFixed(0)}px in a ${col.toFixed(0)}px column`)
  const row = w - 3 - 32 - 10 // rim, header padding, gap
  const header = textPx('DoorSmash', 21, 0.6) + textPx('★ 4.85 · $75', 17, 0.55)
  assert.ok(header <= row, `header ~${header.toFixed(0)}px in a ${row.toFixed(0)}px row`)
})

// ── 9. Fixer ──
check('Fixer: 0★ is clear with a green LED; wanted lights Vermilion stars and a pulsing LED', () => {
  const base = { phase: 'clear', stars: 0, cruisers: 0, officers: 0, fixerReady: false, fixerCooldown: 0, fixerDialing: false }
  const clear = fixerView(base)
  assert.deepEqual([clear.wanted, clear.stars, clear.led, clear.surrenderDisabled], [false, 0, 'clear', true])
  assert.match(clear.line, /^0★ CLEAR/)
  const hot = fixerView({ ...base, phase: 'wanted', stars: 3, cruisers: 5, fixerReady: true })
  assert.deepEqual([hot.wanted, hot.stars, hot.led, hot.clearDisabled, hot.surrenderDisabled], [true, 3, 'wanted', false, false])
  assert.equal(hot.line, '3★ WANTED · 5 cruisers')
  assert.equal(fixerView({ ...base, phase: 'wanted', stars: 5, fixerReady: false }).clearLabel, 'Too hot at 5★ (Respray or Evade)')
  assert.match(policeSrc, /\.fx-led\[data-state="wanted"\] \{[^}]*animation:fx-led/)
  assert.match(policeSrc, /prefers-reduced-motion: reduce\) \{ \.fx-led\[data-state="wanted"\] \{ animation:none; \}/)
  assert.match(policeSrc, /html\[data-vx-motion="reduce"\] \.fx-led\[data-state="wanted"\] \{ animation:none; \}/)
  assert.match(policeSrc, /class="fx-btn fx-primary" data-act="clear"[\s\S]*data-act="garage"[\s\S]*class="fx-btn fx-danger" data-act="surrender"/)
})

// ── 10. Live ticks write in place (keyboard and pad focus never drop) ──
check('DoorSmash\'s tick rewrites the shift line and countdowns in place, never rebuilds', () => {
  const tick = /onTick\(dt\) \{([\s\S]*?)\n {8}\},\n {8}destroy\(\)/.exec(dsSrc)?.[1] ?? ''
  assert.ok(tick, 'no onTick found')
  assert.doesNotMatch(tick, /render\(|replaceChildren|innerHTML/)
  assert.match(tick, /\.ds-left/)
})
check('Fixer\'s tick touches only what changed: no innerHTML, no rebuild', () => {
  const refresh = /const refresh = \(\) => \{([\s\S]*?)\n {6}\}/.exec(policeSrc.slice(policeSrc.indexOf('export function createFixerApp')))?.[1] ?? ''
  assert.ok(refresh)
  assert.doesNotMatch(refresh, /innerHTML|replaceChildren/)
})

// ── 11. Guardrails ──
check('chat and text inputs are 16 px or more unconditionally (iOS zooms into smaller)', () => {
  assert.match(rule(dsCss, '.ds-chat-input') ?? '', /font:\s*500 16px/)
  assert.match(phoneCss, /\.ph-screen :is\(input:not\(\[type="radio"\], \[type="range"\], \[type="checkbox"\], \[type="color"\]\), textarea\) \{\s*font-size: 16px;/)
})
check('motion, transparency and safe areas: the waveform and LED stop, the glass goes solid, the edges respect insets', () => {
  assert.match(radioCss, /prefers-reduced-motion: reduce\) \{ #radio-picker\[data-playing\] \.rp-wave i \{ animation: none; \} \}/)
  assert.match(phoneCss, /@media \(prefers-reduced-transparency: reduce\) \{[\s\S]*?\.ph-live \{ background: #2a2628; \}/)
  assert.match(phoneCss, /\.form-sheet \.ph-homebar \{ height: max\(18px, env\(safe-area-inset-bottom, 0px\)\); \}/)
  assert.match(phoneCss, /\.form-drawer \.ph-screen \{[^}]*padding-right: env\(safe-area-inset-right, 0px\)/)
  assert.match(phoneCss, /\[data-panel="phone"\]\.form-strip \{\s*top: calc\(env\(safe-area-inset-top, 0px\) \+ 80px\)/)
})
check('one accent: the phone, DoorSmash, Fixer and Radio take Golden Gate Vermilion, focus rings never do', () => {
  assert.match(phoneCss, /--ph-accent: var\(--vx-vermilion, #ff4f24\)/)
  assert.match(dsCss, /--ds-accent: var\(--vx-vermilion, #ff4f24\)/)
  assert.match(policeSrc, /--fx-accent: var\(--vx-vermilion, #ff4f24\)/)
  assert.match(radioCss, /--rp-accent: var\(--vx-vermilion, #ff4f24\)/)
  assert.doesNotMatch(phoneCss, /focus-visible[^{]*\{[^}]*outline: 2px solid var\(--ph-accent\)/)
  assert.doesNotMatch(dsCss, /focus-visible[^{]*\{[^}]*outline: 2px solid var\(--ds-accent\)/)
})

// ── 12. The driving strip against what else stands there ──
// Live at 844×390 (#1336): the strip stood at 231..613 × 8..68 over the speed (164..298 × 12..68), hiding the unit's
// "H", the gear and half the bars, and the garage's "DELIVER THE K3" lay on top of its five app keys. No browser runs
// here: each box is worked out from the rule of the file that places it, with the two sizes only a browser knows (the
// speed's 134×56 and the strip's 381 of content) taken from that live look.
const num = (src, re) => Number(re.exec(src ?? '')?.[1] ?? assert.fail(`no match for ${re}`))
const SPEED = { width: 134, height: 56 }, STRIP_CONTENT = 381
const indexHtml = read('page/index.html'), minimapSrc = read('page/minimap/minimap.css') + read('page/minimap/system.ts'), playHudSrc = readPlayHud(), realmSrc = read('page/realm-ui/realm-ui.css') + read('page/realm-ui/controls.ts')
const stripBox = (vw, safe) => {
  const pos = rule(phoneCss, 'html.driving [data-panel="phone"].form-strip'), chassis = rule(phoneCss, '.form-strip .ph-chassis')
  const top = safe.top + num(pos, /top:\s*calc\(env\(safe-area-inset-top, 0px\) \+ (\d+)px\)/)
  const insets = /- env\(safe-area-inset-left, 0px\) - env\(safe-area-inset-right, 0px\)/.test(chassis) ? safe.left + safe.right : 0
  // At its widest (the Live pill showing) it takes its whole max-width.
  const width = Math.min(num(chassis, /max-width:\s*min\((\d+)px/), vw - num(chassis, /100vw \/ var\(--hud-scale, 1\) - (\d+)px/) - insets)
  return { id: 'form-strip', left: (vw - width) / 2, right: (vw + width) / 2, top, bottom: top + num(chassis, /height:\s*(\d+)px/) }
}
const speedBox = (safe) => {
  const left = Math.max(14, safe.left + 14) + num(indexHtml, /orientation: landscape\) \{\s*\[data-panel="drive-hud"\] \{ left: calc\(max\(14px, env\(safe-area-inset-left, 0px\) \+ 14px\) \+ (\d+)px\)/)
  const top = safe.top + num(indexHtml, /\[data-panel="drive-hud"\] \{ right: auto; bottom: auto; left: 50%; top: calc\(env\(safe-area-inset-top, 0px\) \+ (\d+)px\)/)
  return { id: 'drive-hud', left, right: left + SPEED.width, top, bottom: top + SPEED.height }
}
const otherBoxes = (vw, safe) => {
  const map = /orientation: landscape\) \{\s*#minimap \{\s*top: calc\(env\(safe-area-inset-top, 0px\) \+ (\d+)px\);\s*bottom: auto;\s*left: max\((\d+)px[^;]*;\s*width: (\d+)px;\s*height: (\d+)px/.exec(minimapSrc)
  assert.ok(map, 'no landscape touch minimap rule')
  const [mapTop, mapLeft, mapW, mapH] = map.slice(1).map(Number)
  const left = Math.max(mapLeft, safe.left + mapLeft)
  // The car's keys along the top (Horn, Radio, Cam, Get off: four of 44 px, 8 apart), Settings at the corner, and Repair under it.
  const keysRight = vw - Math.max(14, safe.right + 14) - num(playHudSrc, /\.drive-util \{\s*top: calc\(env\(safe-area-inset-top, 0px\) \+ 14px\);\s*right: calc\(max\(14px, env\(safe-area-inset-right, 0px\) \+ 14px\) \+ (\d+)px\)/)
  const fold = num(realmSrc, /#realm \.fold \{ display: block; position: absolute; right: max\((\d+)px/)
  const foldRight = vw - Math.max(fold, safe.right)
  const repairTop = safe.top + num(playHudSrc, /\.drive-util \[data-act="repair"\] \{\s*top: calc\(env\(safe-area-inset-top, 0px\) \+ (66)px\)/)
  const repairRight = vw - Math.max(14, safe.right + 14)
  return [
    { id: 'minimap', left, right: left + mapW, top: safe.top + mapTop, bottom: safe.top + mapTop + mapH },
    { id: 'car-keys', left: keysRight - (4 * 44 + 3 * 8), right: keysRight, top: safe.top + 14, bottom: safe.top + 58 },
    { id: 'settings', left: foldRight - 44, right: foldRight, top: Math.max(fold, safe.top), bottom: Math.max(fold, safe.top) + 44 },
    { id: 'repair', left: repairRight - 44, right: repairRight, top: repairTop, bottom: repairTop + 44 },
  ]
}
const NO_INSETS = { top: 0, left: 0, right: 0 }
const SCREENS = [['844×390', 844, NO_INSETS], ['667×375 (iPhone SE)', 667, NO_INSETS], ['844×390 notched', 844, { top: 0, left: 59, right: 59 }]]

check('the driving strip covers nothing: speed, minimap, the car\'s keys, Settings and Repair all stay clear (#1336)', () => {
  assert.deepEqual(speedBox(NO_INSETS), { id: 'drive-hud', left: 164, right: 298, top: 12, bottom: 68 }, 'the speed is where the live look measured it')
  for (const [name, vw, safe] of SCREENS) {
    const strip = stripBox(vw, safe), speed = speedBox(safe)
    const hits = findOverlaps([strip, speed, ...otherBoxes(vw, safe)]).filter((o) => o.a === 'form-strip' || o.b === 'form-strip')
    assert.deepEqual(hits, [], `${name}: strip ${JSON.stringify(strip)} overlaps ${hits.map((o) => `${o.a === 'form-strip' ? o.b : o.a} (${o.area} px²)`).join(', ')}`)
    assert.ok(strip.top - speed.bottom >= 12, `${name}: ${strip.top - speed.bottom}px between the speed and the strip`)
    assert.ok(strip.left >= 0 && strip.right <= vw, `${name}: the strip is on the screen`)
  }
  for (const [name, vw] of SCREENS.slice(0, 2)) assert.ok(stripBox(vw, NO_INSETS).right - stripBox(vw, NO_INSETS).left >= STRIP_CONTENT, `${name}: all five app keys show without scrolling`)
  // The car stands from y 211 at 844×390 (test/delivery.mjs), and the road just ahead of it is kept clear too.
  assert.ok(stripBox(844, NO_INSETS).bottom <= 211 - ROAD_AHEAD, 'the strip stays off the road ahead')
})
check('while the strip is out the objective is put away, a notice drops under it and the speed cannot grow into it (#1336)', () => {
  const on = 'html.phone-open[data-phone-form="strip"]'
  const aside = rule(phoneCss, `${on} :is(#garage-goal, #garage-tip, #where)`) ?? ''
  for (const re of [/opacity:\s*0 !important/, /visibility:\s*hidden !important/, /pointer-events:\s*none !important/]) assert.match(aside, re, '#garage-goal must be put away under the strip')
  assert.match(read('../games/voxels-world/places/sf/garage-ui.ts'), /goalEl\.id = 'garage-goal'/)
  // The mark is on <html> only while the phone is open (closing and destroying delete it, checked above), and follows the form.
  assert.match(phoneSrc, /if \(isOpen\) html\.dataset\.phoneForm = form\s*else delete html\.dataset\.phoneForm/)
  const noticeTop = num(rule(phoneCss, `${on} #notices`), /top:\s*calc\(env\(safe-area-inset-top, 0px\) \+ (\d+)px\) !important/)
  assert.ok(noticeTop >= stripBox(844, NO_INSETS).bottom, `a notice at ${noticeTop}px would lie on the strip`)
  assert.match(rule(phoneCss, `${on} [data-panel="drive-hud"] :is(.dh-cam, .dh-note)`) ?? '', /display:\s*none !important/)
})

// ── 13. Desktop driving handset clears Settings (.fold) & landscape Radio volume slider clears speaker glyph ──
// The phone is in a zoomed HUD root: the CSS lays it out in `vh / zoom` px, and the answer here is in screen px.
const deskDriveBox = (css, vh, zoom) => {
  const seen = vh / zoom
  const driveBottom = num(rule(css, 'html.riding.driving [data-panel="phone"].form-desk'), /bottom:\s*max\((\d+)px/)
  const base = rule(css, '.ph-chassis')
  const baseMax = num(base, /height:\s*min\((\d+)px/), baseMargin = num(base, /-\s*(\d+)px\)\)/)
  const driveChassis = rule(css, 'html.riding.driving [data-panel="phone"].form-desk .ph-chassis')
  const height = driveChassis
    ? Math.min(num(driveChassis, /height:\s*min\((\d+)px/), seen - num(driveChassis, /max\(([1-9]\d*)px/) - num(driveChassis, /-\s*(\d+)px\)\)/))
    : Math.min(baseMax, seen - baseMargin)
  return { bottom: vh - driveBottom * zoom, height: height * zoom, top: vh - (driveBottom + height) * zoom }
}
const radioVolGap = (css) => {
  const vol = rule(css, '#radio-picker .rp-vol') ?? ''
  const range = rule(css, '#radio-picker .rp-vol input[type="range"]') ?? ''
  const gap = /gap:\s*(\d+)px/.exec(vol)?.[1] ?? 0
  const m = /margin:\s*\S+\s+\S+\s+\S+\s+(\d+)px|margin-left:\s*(\d+)px/.exec(range)
  const p = /padding-inline:\s*(\d+)px|padding-left:\s*(\d+)px/.exec(range)
  return Number(gap) + Number(m?.[1] ?? m?.[2] ?? 0) + Number(p?.[1] ?? p?.[2] ?? 0)
}
check('desktop driving handset (.form-desk) keeps its height between the top edge and the tachometer at 720px, 900px and 1080px (#1336, #1332)', () => {
  // The Settings gear, which this used to stand under, is put away while driving on a desk (#1332).
  assert.match(playHudSrc, /html\[data-hud\]\.driving #realm:not\(\.open\) > \.fold,/)
  for (const [vw, vh] of [[1280, 720], [1600, 900], [1920, 1080]]) {
    const zoom = hudScaleFor(vw, vh, 1, true)
    const box = deskDriveBox(phoneCss, vh, zoom)
    assert.ok(box.top >= 20 - 0.01, `${vw}x${vh}: top ${box.top}px must be >= 20px`)
    assert.ok(Math.abs(box.bottom - (vh - 156 * zoom)) < 0.01, `${vw}x${vh}: bottom keeps 156 layout px clearance above drive-hud`)
    assert.ok(box.height >= 530, `${vw}x${vh}: the handset keeps at least 530 screen px, got ${box.height.toFixed(0)}`)
  }
  assert.deepEqual(deskDriveBox(phoneCss, 720, 1), { bottom: 564, height: 544, top: 20 })
  // Fails without the driving cap on .ph-chassis: the top runs off the screen.
  const oldPhoneCss = phoneCss.replace(/html\.riding\.driving \[data-panel="phone"\]\.form-desk \.ph-chassis\s*\{[^}]*\}/g, '')
  assert.ok(deskDriveBox(oldPhoneCss, 720, 1).top < 20, 'uncapped CSS must fail the 720px top clearance check')
})
check('an on-screen keyboard is taken off the driving handset once, not twice (#1336)', () => {
  const selector = 'html.riding.driving [data-panel="phone"].form-desk .ph-chassis'
  // `--ph-seen` is the visual viewport, so it is already without the keyboard: only the part of the bottom offset
  // that stands above the keyboard may come off it.
  const clearance = /max\(0px, max\((\d+)px, calc\(env\(safe-area-inset-bottom, 0px\) \+ \d+px\)\) - var\(--ph-keyboard, 0px\)\) - (\d+)px\)\)/
  const bodies = [...phoneCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].replace(/\s+/g, ' ').trim().endsWith(selector)).map((m) => m[2])
  assert.equal(bodies.length, 2, 'the tall and the short window rule')
  for (const body of bodies) {
    const m = clearance.exec(body) ?? assert.fail(`the keyboard is deducted twice: ${body.trim()}`)
    const offset = Number(m[1]), top = Number(m[2])
    const height = (seen, keyboard) => Math.min(590, seen - Math.max(0, offset - keyboard) - top)
    assert.equal(height(720, 0), Math.min(590, 720 - offset - top), 'no keyboard: unchanged')
    assert.equal(height(420, 300), 420 - top, '300px keyboard: the handset fills what is seen under the top clearance')
  }
})
check('Radio volume row gives >=14px clearance and >=40px slider in 844x390 drawer with 59px safe-area insets', () => {
  const span = rule(radioCss, '#radio-picker .rp-vol span') ?? ''
  assert.match(span, /display:\s*inline-flex/)
  assert.match(span, /flex:\s*none/)
  assert.ok(radioVolGap(radioCss) >= 14, `expected >= 14px left clearance, got ${radioVolGap(radioCss)}px`)
  // Canonical iPhone landscape safe-area insets (844x390, left: 59, right: 59, bottom: 21).
  const safeRight = 59
  const drawerRadioLayout = (pCss, rCss, vw = 844, insetRight = safeRight) => {
    const chassis = rule(pCss, '.form-drawer .ph-chassis') ?? ''
    const screen = rule(pCss, '.form-drawer .ph-screen') ?? ''
    const baseW = drawerWidth(vw)
    const addsInset = /\+\s*env\(safe-area-inset-right,\s*0px\)/.test(chassis)
    const rawW = baseW + (addsInset ? insetRight : 0)
    const capsW = /max-width:\s*min\(calc\(50vw/.test(chassis)
    const outerW = capsW ? Math.min(rawW, vw * 0.5, vw - 160) : rawW
    const screenPadR = /padding-right:\s*env\(safe-area-inset-right,\s*0px\)/.test(screen) ? insetRight : 0
    const innerW = outerW - 4 - screenPadR // 1px left border + 3px left padding on .ph-chassis
    const nowInnerW = innerW - 54 // .rp-now: 12px*2 margin + 14px*2 padding + 1px*2 border
    const dockedTransport = rule(rCss, '#radio-picker.rp-docked .rp-transport') ?? ''
    const dockedVol = rule(rCss, '#radio-picker.rp-docked .rp-vol') ?? ''
    const tGap = num(dockedTransport, /gap:\s*(\d+)px/)
    const vMargin = num(dockedVol, /margin-left:\s*(\d+)px/)
    const vMin = /min-width:\s*(\d+)px/.exec(dockedVol)?.[1]
    const wraps = /flex-wrap:\s*wrap/.test(dockedTransport)
    const rowVolW = nowInnerW - (44 + 48 + 44 + 3 * tGap + vMargin)
    const volW = wraps && vMin && rowVolW < Number(vMin) ? nowInnerW - vMargin : rowVolW
    const vol = rule(rCss, '#radio-picker .rp-vol') ?? ''
    const range = rule(rCss, '#radio-picker .rp-vol input[type="range"]') ?? ''
    const volGap = Number(/gap:\s*(\d+)px/.exec(vol)?.[1] ?? 0)
    const rangeMarginL = Number(/margin:\s*\S+\s+\S+\s+\S+\s+(\d+)px|margin-left:\s*(\d+)px/.exec(range)?.[1] ?? 0)
    const sliderW = volW - (15 + volGap + rangeMarginL) // 15px speaker glyph + gap + left margin
    return { outerW, innerW, nowInnerW, volW, sliderW, wraps, vMin: Number(vMin ?? 0) }
  }
  const fixed = drawerRadioLayout(phoneCss, radioCss, 844, safeRight)
  assert.ok(fixed.innerW >= 260, `expected >= 260px usable inner width in drawer, got ${fixed.innerW}px`)
  assert.ok(fixed.volW >= 72, `expected >= 72px for .rp-vol in 844x390 drawer with ${safeRight}px inset, got ${fixed.volW}px`)
  assert.ok(fixed.sliderW >= 40, `expected >= 40px volume slider in 844x390 drawer with ${safeRight}px inset, got ${fixed.sliderW}px`)
  assert.ok(fixed.wraps && fixed.vMin >= 72, 'docked transport wraps cleanly and .rp-vol keeps >= 72px min-width')
  // Fails on the old CSS (drawer width lacked safe-area-inset-right, crushing .rp-now by 59px and slider to < 40px).
  const oldPhoneCss = phoneCss
    .replace(/width:\s*calc\(clamp\(288px, calc\(34vw \/ var\(--hud-scale, 1\)\), 440px\) \+ env\(safe-area-inset-right, 0px\)\);/, 'width: clamp(288px, calc(34vw / var(--hud-scale, 1)), 440px);')
    .replace(/max-width:\s*min\(calc\(50vw \/ var\(--hud-scale, 1\)\), calc\(100vw \/ var\(--hud-scale, 1\) - 160px\)\);/, '')
  const oldDockedRadioCss = radioCss
    .replace(/#radio-picker\.rp-docked \.rp-transport \{[^}]*\}/, '#radio-picker.rp-docked .rp-transport { justify-content: center; gap: 6px; }')
    .replace(/#radio-picker\.rp-docked \.rp-vol \{[^}]*\}/, '#radio-picker.rp-docked .rp-vol { margin-left: 2px; }')
  const crushed = drawerRadioLayout(oldPhoneCss, oldDockedRadioCss, 844, safeRight)
  assert.ok(crushed.innerW < 260 && crushed.sliderW < 40, `old CSS must fail under ${safeRight}px inset, got inner=${crushed.innerW}px slider=${crushed.sliderW}px`)
  // Fails on the old Radio CSS (gap: 7px, no margin-left or padding-inline on range).
  const oldRadioCss = '#radio-picker .rp-vol { flex: 1; display: flex; align-items: center; gap: 7px; margin-left: 6px; min-width: 0; } #radio-picker .rp-vol input[type="range"] { flex: 1; min-width: 0; }'
  assert.ok(radioVolGap(oldRadioCss) < 14, 'old CSS must fail the volume clearance check')
})

console.log(failures.length ? `bayos: ${failures.length} failed` : 'bayos: ok')
process.exit(failures.length ? 1 : 0)
