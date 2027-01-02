// Automated UI craft, mobile-native, action-binding, and HUD-shell regression gates (#812).
// Turns known visual/UX defects (page zoom during play, <16px text inputs causing iOS auto-zoom,
// global user-select:none, transition:all, non-interruptible keyframe pops, missing reduced
// transparency/contrast, overlapping boxes, coverage bloat) into fast, deterministic Node checks.
//
//   node test/ui-gates.mjs
import { readPlayHud } from '../../../engine/test/lib/page-source.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createActions, DEFAULT_ACTIONS, formatKeyCode, isValidBindCode, KEYBINDS_PREF, unregisteredDefaultLetters } from '../../../engine/page/actions.ts'
import { activeHudMode, applyUiAccess, computeCoverage, createEventQueue, createHealthVisibility, HEALTH_LOW_FRAC, DEFAULT_SHOW_SPEEDO, DEFAULT_SPEED_UNIT, EVENT_BANNER_SLOT, EVENT_BANNER_TONES, eventBannerView, HEALTH_LINGER_MS, HUD_PREFS_EVENT, renderEventBanner, healthVisible, HUD_EDGE_PX, hudEdgeScreenPx, loadShowSpeedo, loadSpeedUnit, saveShowSpeedo, saveSpeedUnit, SHOW_SPEEDO_KEY, SPEED_UNIT_KEY, speedInUnit, speedUnitLabel, DEFAULT_SHOOTER_PREFS, DEFAULT_UI_ACCESS, EXPERIMENTAL_DRIVER_CAM_KEY, EXPERIMENTAL_TOOLS_KEY, findOverlaps, getHudMode, HUD_SLOTS, isWorstData, listHudModes, loadExperimentalDriverCam, loadExperimentalTools, loadShooterPrefs, loadUiAccess, saveExperimentalDriverCam, saveExperimentalTools, saveShooterPrefs, saveUiAccess, SHOOTER_PREFS_KEY, spreadToCrosshairGapPx, UI_ACCESS_PREF, WORST_DATA } from '../../../engine/page/hud-shell.ts'
import { DEFAULT_MOUSE_PREFS, input, loadMousePrefs, MOUSE_PREFS_KEY, MOUSE_YAW_DEG, mouseDeltaRad, saveMousePrefs, zoomSensitivityScale } from '../../../engine/page/input.ts'
import { PANEL, PRESS, RELEASE, SLIDE, springCurve } from '../../../engine/kit/src/core/motion.ts'
import { PREFS } from '../../../engine/page/save.ts'
import { FINISHES, hexToHsl, hslToHex, normalizeHex, paintPickerCss, paintPickerHtml } from '../../../engine/page/paint.ts'
import { GARAGE_STYLE } from '../places/sf/garage-ui.ts'
import { PODIUM_STYLE } from '../../../engine/page/podium-ui.ts'
import { handleWheelKey } from '../../../engine/page/play-hud.ts'
import { ARSENAL, DIGGING, EARNED, EXPERIMENTAL, EXPERIMENTAL_TOOLS, FISTS_BAY, GOLDEN_RPG, NONE, offered, wheelPages } from '../../../engine/page/weapon-roster.ts'
import { WHEEL_TIME_SCALE, wheelTimeScale } from '../../../engine/page/radial.ts'
import { generalStreet, gpsHeaderView, nextTurn, TURN_CALL_M, turnDistance } from '../../../engine/page/hud-shell.ts'
import { here } from '../../../engine/test/kit.mjs'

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

const read = (rel) => readFileSync(join(here, rel), 'utf8')
const memStorage = () => {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
  }
}

/** Extracts numeric px font-size from a single CSS rule body matching `selectorRe`. */
function ruleFontPx(css, selectorRe) {
  const m = selectorRe.exec(css)
  assert.ok(m, `expected CSS rule matching ${selectorRe}`)
  const body = m[1]
  const fs = /font-size\s*:\s*([\d.]+)px/.exec(body) ?? /font\s*:[^;]*?\b([\d.]+)px(?:\s*\/|[\s;])/.exec(body)
  assert.ok(fs, `expected px font size inside rule ${selectorRe}, got: ${body.slice(0, 120)}`)
  return Number(fs[1])
}

// ── 1. Mobile-native & accessibility baseline in engine/page/index.html ──
const indexHtml = read('page/index.html')

check('index.html stops page zoom during play and resizes with virtual keyboard', () => {
  const vp = /<meta\s+name="viewport"\s+content="([^"]+)"/i.exec(indexHtml)
  assert.ok(vp, 'viewport meta missing')
  assert.match(vp[1], /user-scalable\s*=\s*no/i, 'a pinch must not zoom the page under the game')
  assert.match(vp[1], /maximum-scale\s*=\s*1(\.0+)?(?![.\d])/i, 'maximum-scale=1 keeps iOS from zooming into a field')
  assert.match(read('../games/voxels-world/places/sf/main.ts'), /^blockPageZoom\(\)$/m, 'the game must install page-zoom.ts (engine/test/page-zoom.mjs drives it)')
  assert.match(vp[1], /interactive-widget\s*=\s*resizes-content/i)
  assert.match(vp[1], /viewport-fit\s*=\s*cover/i)
})

check('index.html declares dual scheme-aware theme-color metas', () => {
  assert.match(indexHtml, /<meta\s+name="theme-color"[^>]*prefers-color-scheme:\s*dark/i)
  assert.match(indexHtml, /<meta\s+name="theme-color"[^>]*prefers-color-scheme:\s*light/i)
})

check('index.html keeps text selectable (no user-select: none on html, body) and sets overscroll/tap-highlight', () => {
  const root = /html,\s*body\s*\{([^}]+)\}/.exec(indexHtml)
  assert.ok(root, 'html, body rule missing')
  assert.doesNotMatch(root[1], /user-select\s*:\s*none/i, 'move user-select: none to controls only')
  assert.match(root[1], /overscroll-behavior\s*:\s*none/i)
  assert.match(root[1], /-webkit-tap-highlight-color\s*:\s*transparent/i)
})

/** The stylesheet's rules outside any at-rule, so one that only holds under a media query cannot pass for one that always does. */
function topLevelRules(html) {
  const css = (/<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  for (let i = 0, start = 0, depth = 0, selector = ''; i < css.length; i++) {
    if (css[i] === '{') {
      if (depth++ === 0) { selector = css.slice(start, i).trim(); start = i + 1 }
    } else if (css[i] === '}' && --depth === 0) {
      if (!selector.startsWith('@')) rules.push({ selectors: selector.split(/,(?![^(]*\))/).map((x) => x.trim()), body: css.slice(start, i) })
      start = i + 1
    }
  }
  return rules
}

check('a held touch key cannot select HUD text or open the callout; typing fields stay selectable (#1924)', () => {
  const rules = topLevelRules(indexHtml)
  const selectorsWith = (test) => new Set(rules.filter((r) => test(r.body)).flatMap((r) => r.selectors))
  const locked = selectorsWith((body) => /(?<![-\w])user-select\s*:\s*none/.test(body) && /-webkit-user-select\s*:\s*none/.test(body))
  // Every HUD panel, the speedometer among them, is in #over; the rest of these stand outside it.
  for (const root of ['canvas', '#over', '[data-panel="drive-hud"]', '#hud', '#aim', '#where', '#realm', '#minimap', '#hood-toast', '#lobby-tag', '#recovery-prompt', '#recovery-wasted', '#explore-hint', '#mack', '#drive-controls', '.vw-enter-key', '.vw-enter-hint']) {
    assert.ok(locked.has(root), `${root} needs user-select: none and -webkit-user-select: none`)
  }
  const noCallout = selectorsWith((body) => /-webkit-touch-callout\s*:\s*none/.test(body))
  for (const readout of ['canvas', '[data-panel="drive-hud"]', '[data-panel="living"]']) assert.ok(noCallout.has(readout), `${readout} needs -webkit-touch-callout: none`)
  // The callout is inherited: off on a root that holds selectable text, its Copy menu would go too (delivery chat is in #over).
  for (const holder of ['html', 'body', '#over', '#realm', '#minimap', '#mack']) assert.ok(!noCallout.has(holder), `${holder} holds selectable text, so it must not set -webkit-touch-callout: none`)
  for (const field of ['input', 'textarea', '[contenteditable]:not([contenteditable="false"])', '#said', '#notices p', '#card p']) {
    const restore = rules.find((r) => r.selectors.includes(field) && /(?<![-\w])user-select\s*:\s*text/.test(r.body))
    assert.ok(restore, `${field} must stay selectable`)
    assert.match(restore.body, /-webkit-user-select\s*:\s*text/)
  }
})

check('index.html honors prefers-reduced-transparency, data-vx-solid, and prefers-contrast', () => {
  assert.match(indexHtml, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/)
  assert.match(indexHtml, /html\[data-vx-solid="1"\]/)
  assert.match(indexHtml, /@media\s*\(prefers-contrast:\s*more\)/)
})

check('stunts combo pop uses an interruptible CSS transition instead of @keyframes st-pop', () => {
  assert.doesNotMatch(indexHtml, /@keyframes\s+st-pop\b/)
  assert.match(indexHtml, /\[data-panel="stunts"\]\.pop\s*\{[^}]*transform\s*:/)
})

check('index.html guards :hover rules behind @media (hover: hover) and (pointer: fine)', () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(indexHtml)?.[1] ?? ''
  const hoverLines = style.split('\n').filter((l) => l.includes(':hover'))
  assert.ok(hoverLines.length >= 4, 'expected guarded hover lines')
  for (const line of hoverLines) {
    assert.match(line, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/, `unguarded :hover: ${line.trim()}`)
  }
})

// ── 2. Unconditional >= 16px text inputs (prevent iOS Safari auto-zoom) ──
check('primary text inputs declare >= 16px font size unconditionally', () => {
  const linePx = ruleFontPx(indexHtml, /#line\s*\{([^}]+)\}/)
  assert.ok(linePx >= 16, `#line font is ${linePx}px (< 16px triggers iOS zoom)`)

  const fbTs = read('page/feedback.ts')
  const fbPx = ruleFontPx(fbTs, /textarea\.fb-text\s*\{([^}]+)\}/)
  assert.ok(fbPx >= 16, `textarea.fb-text font is ${fbPx}px`)

  const dsTs = read('../games/voxels-world/places/sf/delivery-ui.ts')
  const dsPx = ruleFontPx(dsTs, /\.ds-chat-input\s*\{([^}]+)\}/)
  assert.ok(dsPx >= 16, `.ds-chat-input font is ${dsPx}px`)

  const mmTs = (read('page/minimap/minimap.css') + read('page/minimap/system.ts'))
  const wmPx = ruleFontPx(mmTs, /#world-map\s+\.wm-search-input\s*\{([^}]+)\}/)
  assert.ok(wmPx >= 16, `.wm-search-input font is ${wmPx}px`)
})

// ── 3. Zero transition: all & Voxelmorphism 2.0 kit accessibility hooks ──
const hwCss = read('kit/css/hardware-v2.css')

const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')

const ALL_SURFACES = [
  'page/index.html',
  'kit/css/hardware-v2.css',
  'page/play-hud.ts',
  'page/radial.ts',
  'page/pillars-ui.ts',
  '../games/voxels-world/places/sf/garage-ui.ts',
  'page/paint.ts',
  '../games/voxels-world/places/sf/auto-store-ui.ts',
  'page/realm-ui.ts',
  'page/podium-ui.ts',
  'page/phone.ts',
  '../games/voxels-world/places/sf/delivery-ui.ts',
  'page/summon.ts',
  'page/radio-ui.ts',
  'page/carplay.ts',
  'page/minimap.ts',
  'page/map-search.ts',
  '../games/voxels-world/src/police-ui.ts',
  'sound/workbench/public/styles.css',
]

check('no transition: all across all 6 rebuilt UI surfaces', () => {
  for (const rel of ALL_SURFACES) {
    assert.doesNotMatch(stripCssComments(read(rel)), /\btransition\s*:\s*all\b/i, `found transition: all in ${rel}`)
  }
})

check('legacy neon pink (#ff4fa0) removed from rebuilt UI modules and hollow gimbal stays open under reduced transparency', () => {
  for (const rel of ALL_SURFACES) {
    assert.doesNotMatch(read(rel), /#ff4fa0/i, `legacy pink #ff4fa0 found in ${rel}`)
  }
  const ph = readPlayHud()
  assert.match(ph, /#realm \.float\s*\{[^}]*background:\s*transparent\s*!important/)
  assert.match(ph, /\.gimbal-ring \.gr-outer\s*\{[^}]*fill:\s*none\s*!important/)
})

check('Settings console matches e.code === Escape, yields to Phone OS, hides .fold when open, and respects safe-area insets', () => {
  const rui = (read('page/realm-ui/realm-ui.css') + read('page/realm-ui/controls.ts') + read('page/realm-ui/markup.ts'))
  assert.match(rui, /e\.key\s*===\s*'Escape'\s*\|\|\s*e\.code\s*===\s*'Escape'/)
  assert.match(rui, /if\s*\(!panel\.hidden\s*&&\s*html\.classList\.contains\('phone-open'\)\)/)
  assert.match(rui, /html:not\(\.first\)\s+#realm\.open\s*>\s*\.fold\s*\{[^}]*pointer-events:\s*none/)
  assert.match(rui, /#realm\s*>\s*#realm-sky\.sky\s*\{[^}]*env\(safe-area-inset-left,\s*0px\)[^}]*env\(safe-area-inset-right,\s*0px\)/)
  assert.match(rui, /#realm\s*>\s*#realm-sky\.sky\s*\{[^}]*env\(safe-area-inset-top,\s*0px\)[^}]*env\(safe-area-inset-bottom,\s*0px\)/)
  assert.doesNotMatch(rui, /max-block-size:\s*calc\(100dvh\s*-\s*\d+px\)/)
  assert.match(rui, /<div class="esc-field esc-experimental">[\s\S]*?<h2>Experimental<\/h2>[\s\S]*?acc-experimental-settings[\s\S]*?acc-experimental-tools[\s\S]*?acc-experimental-driver-cam/)
  const lw = read('../games/voxels-world/places/sf/main/living-wiring.ts')
  assert.match(lw, /loadExperimentalDriverCam\(\)/)
  assert.doesNotMatch(lw, /seat:\s*query\.get\('seat'\)\s*!==\s*'0'/)
})

check('direct-launched docked Radio closes Phone OS instead of stranding players on Phone Home', () => {
  const radioUi = read('page/radio-ui.ts')
  assert.match(radioUi, /let openedPhoneForRadio = false/)
  assert.match(radioUi, /if\s*\(openedPhoneForRadio\)\s*\{[^}]*phone\.closePhone\(\)/)
})

check('touch 36px phone and radio keys vertically center with 44px Settings gear', () => {
  const phoneTs = read('page/phone.ts')
  assert.match(phoneTs, /\[data-panel="phone-trigger"\]\s*\{\s*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*18px\)/)
  assert.match(phoneTs, /html:has\(\[data-panel="phone-trigger"\]\)\s*\[data-panel="radio-trigger"\]\s*\{\s*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*18px\)/)
})

check('hardware-v2.css exports all 4 finishes, >=44px hitboxes, and reduced-transparency/contrast/motion', () => {
  for (const fin of ['alloy', 'walnut', 'smoke', 'opal']) {
    assert.match(hwCss, new RegExp(`data-vx-finish="${fin}"`))
  }
  assert.match(hwCss, /\.vx-hit-44\b[\s\S]*?min-width:\s*44px[\s\S]*?min-height:\s*44px/)
  assert.match(hwCss, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/)
  assert.match(hwCss, /@media\s*\(prefers-contrast:\s*more\)/)
  assert.match(hwCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(hwCss, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/)
})

check('save.ts PREFS declares UI overhaul keys and play-hud.ts persists cue retirement', () => {
  for (const k of ['vw.keybinds.v1', 'vw.cuesRetired.v1', 'vw.uiAccess.v1', 'vw.mousePrefs.v1', 'vw.shooterPrefs.v1', 'vw.experimentalTools.v1', 'vw.experimentalDriverCam.v1', 'vw.experimentalSettings.v1']) {
    assert.ok(Object.hasOwn(PREFS, k), `PREFS missing ${k}`)
  }
  const playHudTs = readPlayHud()
  assert.match(playHudTs, /vw\.cuesRetired\.v1/)
})

// ── 4. Central actions.ts contract tests ──
check('every default letter binding in actions.ts is declared in keys.ts', () => {
  assert.deepEqual(unregisteredDefaultLetters(), [])
  assert.ok(DEFAULT_ACTIONS.length >= 20)
})

check('actions.ts formats glyphs across keyboard, touch, and gamepad', () => {
  const store = createActions(memStorage())
  assert.equal(store.glyph('interact', 'keyboard'), 'E')
  assert.equal(store.glyph('interact', 'pad'), 'Y')
  assert.equal(store.glyph('interact', 'touch'), 'Act')
  assert.equal(store.glyph('vehicle', 'keyboard'), 'F')
  assert.equal(store.glyph('vehicle', 'pad'), 'Y')
  assert.equal(formatKeyCode('Digit7'), '7')
  assert.equal(formatKeyCode('ArrowLeft'), '←')
  assert.equal(formatKeyCode('ShiftLeft'), 'Shift')
  assert.equal(isValidBindCode('Escape'), false)
  assert.equal(isValidBindCode('MetaLeft'), false)
  assert.equal(isValidBindCode('KeyZ'), true)
})

check('Unstuck preserves saved bindings and falls back to an unused key', () => {
  const storage = memStorage()
  const original = { vehicle: 'Backslash', 'dyn:offer': 'BracketLeft' }
  storage.setItem(KEYBINDS_PREF, JSON.stringify(original))
  const store = createActions(storage)
  assert.equal(store.codeOf('vehicle'), 'Backslash')
  assert.equal(store.codeOf('unstuck'), 'BracketRight')
  assert.equal(store.rebind('unstuck', 'BracketLeft').ok, false)
  assert.deepEqual(JSON.parse(storage.getItem(KEYBINDS_PREF)), original)
  store.registerDynamic({ id: 'another-offer', label: 'Another offer', defaultCode: 'BracketRight' })
  assert.equal(store.codeOf('unstuck'), 'Quote')
  assert.deepEqual(store.rebind('unstuck', 'F7'), { ok: true })
  assert.equal(createActions(storage).codeOf('unstuck'), 'F7')
  store.reset()
  assert.equal(store.codeOf('unstuck'), 'Backslash')
})

check('selecting the current Unstuck fallback saves it as the chosen key', () => {
  const storage = memStorage()
  storage.setItem(KEYBINDS_PREF, JSON.stringify({ vehicle: 'Backslash' }))
  const store = createActions(storage)
  assert.equal(store.codeOf('unstuck'), 'BracketLeft')
  assert.deepEqual(store.rebind('unstuck', 'BracketLeft'), { ok: true })
  store.reset('vehicle')
  assert.equal(createActions(storage).codeOf('unstuck'), 'BracketLeft')
})

check('actions.ts rebinds, swaps same-scope conflicts, persists, and resets cleanly', () => {
  const storage = memStorage()
  const store = createActions(storage)
  let changes = 0
  const stop = store.onChange(() => { changes++ })

  // Non-rebindable & reserved codes rejected.
  assert.equal(store.rebind('settings', 'F1').ok, false)
  assert.equal(store.rebind('interact', 'Escape').ok, false)
  assert.equal(changes, 0)

  // Rebinding jump onto crouch (both scope: foot) swaps cleanly.
  const swapped = store.rebind('jump', 'KeyC')
  assert.deepEqual(swapped, { ok: true, swappedWith: 'crouch' })
  assert.equal(store.codeOf('jump'), 'KeyC')
  assert.equal(store.codeOf('crouch'), 'Space')
  assert.equal(store.matches('jump', 'KeyC'), true)
  assert.equal(changes, 1)

  // Foot and drive scopes do not conflict (including special in foot vs lookBack in drive, both KeyX).
  assert.equal(store.codeOf('special'), 'KeyX')
  assert.equal(store.codeOf('lookBack'), 'KeyX')
  const cross = store.rebind('radio', 'KeyG')
  assert.equal(cross.ok, true)
  assert.equal(cross.swappedWith, undefined)
  assert.equal(store.codeOf('grab'), 'KeyG')
  const crossLook = store.rebind('lookBack', 'KeyB')
  assert.equal(crossLook.ok, true)
  assert.equal(crossLook.swappedWith, undefined)
  assert.equal(store.codeOf('fly'), 'KeyB')
  store.reset('lookBack')

  // Multi-conflict rejection: `both` scope onto KeyL conflicts with both `thermalOptic` (foot) and `headlights` (drive).
  const beforeMulti = storage.getItem(KEYBINDS_PREF)
  const multiConflict = store.rebind('moveForward', 'KeyL')
  assert.deepEqual(multiConflict, { ok: false, reason: 'Rebind Cycle thermal optic and Headlights first' })
  assert.equal(store.codeOf('moveForward'), 'KeyW')
  assert.equal(store.codeOf('thermalOptic'), 'KeyL')
  assert.equal(store.codeOf('headlights'), 'KeyL')
  assert.equal(storage.getItem(KEYBINDS_PREF), beforeMulti)

  // `both` scope conflicts and swaps cleanly with a single-conflict `drive` key (moveForward vs horn).
  const bothSwap = store.rebind('moveForward', 'KeyH')
  assert.deepEqual(bothSwap, { ok: true, swappedWith: 'horn' })
  assert.equal(store.codeOf('moveForward'), 'KeyH')
  assert.equal(store.codeOf('horn'), 'KeyW')
  assert.equal(createActions(storage).codeOf('moveForward'), 'KeyH')
  assert.equal(createActions(storage).codeOf('horn'), 'KeyW')
  store.reset('moveForward')
  store.reset('horn')

  // Clearing one of two conflicts allows `both` <-> `drive` swap onto KeyL (moveForward vs headlights).
  assert.deepEqual(store.rebind('thermalOptic', 'KeyU'), { ok: true })
  const clearedSwap = store.rebind('moveForward', 'KeyL')
  assert.deepEqual(clearedSwap, { ok: true, swappedWith: 'headlights' })
  assert.equal(store.codeOf('moveForward'), 'KeyL')
  assert.equal(store.codeOf('headlights'), 'KeyW')
  assert.equal(createActions(storage).codeOf('moveForward'), 'KeyL')
  assert.equal(createActions(storage).codeOf('headlights'), 'KeyW')
  store.reset('moveForward')
  store.reset('headlights')
  store.reset('thermalOptic')

  // Persists across reload.
  const reloaded = createActions(storage)
  assert.equal(reloaded.codeOf('jump'), 'KeyC')
  assert.equal(reloaded.codeOf('crouch'), 'Space')
  assert.equal(reloaded.codeOf('radio'), 'KeyG')

  // Reset single & reset all remove stored blob cleanly.
  store.reset('radio')
  assert.equal(store.codeOf('radio'), 'KeyQ')
  store.reset()
  assert.deepEqual(store.overrides(), {})
  assert.equal(storage.getItem(KEYBINDS_PREF), null)
  stop()

  // Corrupt storage falls back without throwing.
  storage.setItem(KEYBINDS_PREF, '{not-json')
  assert.equal(createActions(storage).codeOf('interact'), 'KeyE')
})

check('actions.ts held() reflects active and rebound bindings', () => {
  const store = createActions(memStorage())
  const holdSet = (codes) => ({ held: (c) => codes.has(c) })

  assert.equal(store.held(holdSet(new Set(['KeyW'])), 'moveForward'), true)
  assert.equal(store.held(holdSet(new Set(['KeyU'])), 'moveForward'), false)

  assert.deepEqual(store.rebind('moveForward', 'KeyU'), { ok: true })
  assert.equal(store.held(holdSet(new Set(['KeyU'])), 'moveForward'), true)
  assert.equal(store.held(holdSet(new Set(['KeyW'])), 'moveForward'), false)
})

check('actions.ts fly scope conflicts with foot and global, but not drive', () => {
  const store = createActions(memStorage())
  store.registerDynamic({ id: 'flyMode', label: 'Fly boost', defaultCode: 'KeyU', scope: 'fly' })
  store.registerDynamic({ id: 'footTrick', label: 'Foot trick', defaultCode: 'KeyY', scope: 'foot' })
  store.registerDynamic({ id: 'globalPing', label: 'Global ping', defaultCode: 'KeyZ', scope: 'global' })
  store.registerDynamic({ id: 'driveNitro', label: 'Drive nitro', defaultCode: 'Quote', scope: 'drive' })

  // Non-rebindable static global action (studio -> KeyI) blocks fly rebind.
  assert.equal(store.rebindDynamic('flyMode', 'KeyI').ok, false)

  // fly <-> foot conflicts and swaps.
  assert.deepEqual(store.rebindDynamic('flyMode', 'KeyY'), { ok: true, swappedWith: 'footTrick' })
  assert.equal(store.dynamicCodeOf('flyMode'), 'KeyY')
  assert.equal(store.dynamicCodeOf('footTrick'), 'KeyU')

  // fly <-> global conflicts and swaps.
  assert.deepEqual(store.rebindDynamic('flyMode', 'KeyZ'), { ok: true, swappedWith: 'globalPing' })
  assert.equal(store.dynamicCodeOf('flyMode'), 'KeyZ')
  assert.equal(store.dynamicCodeOf('globalPing'), 'KeyY')

  // fly does NOT conflict with drive.
  const cross = store.rebindDynamic('flyMode', 'Quote')
  assert.deepEqual(cross, { ok: true })
  assert.equal(cross.swappedWith, undefined)
  assert.equal(store.dynamicCodeOf('flyMode'), 'Quote')
  assert.equal(store.dynamicCodeOf('driveNitro'), 'Quote')
})

check('actions.ts manages dynamic sandbox action lifecycle without polluting static overrides', () => {
  const storage = memStorage()
  const store = createActions(storage)
  let changes = 0
  const stop = store.onChange(() => { changes++ })

  // Invalid or colliding static IDs are ignored.
  const noopInvalid = store.registerDynamic({ id: '', label: 'Bad', defaultCode: 'KeyY' })
  const noopStatic = store.registerDynamic({ id: 'jump', label: 'Jump clone', defaultCode: 'KeyY' })
  noopInvalid()
  noopStatic()
  assert.deepEqual(store.dynamicList(), [])
  assert.equal(changes, 0)

  const unregA = store.registerDynamic({ id: 'offer:busker/play', label: 'Play tune', defaultCode: 'KeyY', scope: 'foot' })
  const unregB = store.registerDynamic({ id: 'offer:busker/tip', label: 'Tip hat', defaultCode: 'KeyZ', scope: 'foot' })
  const unregFixed = store.registerDynamic({ id: 'offer:busker/fixed', label: 'Fixed bell', defaultCode: 'KeyU', scope: 'global', rebindable: false })
  assert.equal(changes, 3)

  assert.deepEqual(store.dynamicList().map((d) => [d.id, d.group, d.defaultCode, d.scope, d.rebindable]), [
    ['offer:busker/play', 'world', 'KeyY', 'foot', true],
    ['offer:busker/tip', 'world', 'KeyZ', 'foot', true],
    ['offer:busker/fixed', 'world', 'KeyU', 'global', false],
  ])
  assert.equal(store.dynamicCodeOf('offer:busker/play'), 'KeyY')
  assert.equal(store.dynamicMatches('offer:busker/play', 'KeyY'), true)
  assert.equal(store.dynamicMatches('offer:busker/play', 'KeyZ'), false)
  assert.equal(store.dynamicCodeOf('offer:missing'), '')
  assert.equal(store.dynamicMatches('offer:missing', ''), false)

  // Validation & conflict rejection.
  assert.equal(store.rebindDynamic('offer:missing', 'KeyJ').ok, false)
  assert.equal(store.rebindDynamic('offer:busker/fixed', 'KeyJ').ok, false)
  assert.equal(store.rebindDynamic('offer:busker/play', 'Escape').ok, false)
  assert.equal(store.rebindDynamic('offer:busker/play', 'MetaLeft').ok, false)
  assert.equal(store.rebindDynamic('offer:busker/play', 'KeyI').ok, false)
  assert.equal(store.rebindDynamic('offer:busker/play', 'KeyU').ok, false)
  const staticCollision = store.rebindDynamic('offer:busker/play', 'KeyW')
  assert.equal(staticCollision.ok, false)
  assert.match(staticCollision.reason ?? '', /already bound/i)

  // Conflicting scope swaps cleanly.
  assert.deepEqual(store.rebindDynamic('offer:busker/play', 'KeyZ'), { ok: true, swappedWith: 'offer:busker/tip' })
  assert.equal(store.dynamicCodeOf('offer:busker/play'), 'KeyZ')
  assert.equal(store.dynamicCodeOf('offer:busker/tip'), 'KeyY')
  assert.equal(store.dynamicMatches('offer:busker/play', 'KeyZ'), true)
  assert.equal(store.dynamicMatches('offer:busker/play', 'KeyY'), false)

  // Persists under KEYBINDS_PREF without polluting static overrides().
  assert.deepEqual(store.overrides(), {})
  assert.deepEqual(store.dynamicOverrides(), {
    'offer:busker/play': 'KeyZ',
    'offer:busker/tip': 'KeyY',
  })
  assert.deepEqual(JSON.parse(storage.getItem(KEYBINDS_PREF)), {
    'dyn:offer:busker/play': 'KeyZ',
    'dyn:offer:busker/tip': 'KeyY',
  })

  // Reload preserves dynamic overrides without polluting static overrides.
  const reloaded = createActions(storage)
  assert.deepEqual(reloaded.overrides(), {})
  assert.deepEqual(reloaded.dynamicOverrides(), {
    'offer:busker/play': 'KeyZ',
    'offer:busker/tip': 'KeyY',
  })
  assert.equal(reloaded.dynamicCodeOf('offer:busker/play'), 'KeyZ')
  assert.equal(reloaded.dynamicMatches('offer:busker/play', 'KeyZ'), true)

  // Reset single & reset all dynamic overrides.
  store.resetDynamic('offer:busker/play')
  assert.equal(store.dynamicCodeOf('offer:busker/play'), 'KeyY')
  assert.deepEqual(store.dynamicOverrides(), { 'offer:busker/tip': 'KeyY' })
  store.resetDynamic()
  assert.deepEqual(store.dynamicOverrides(), {})
  assert.equal(storage.getItem(KEYBINDS_PREF), null)

  // Unregister cleans up dynamicList and dynamicMatches.
  unregA()
  unregA()
  unregB()
  unregFixed()
  assert.deepEqual(store.dynamicList(), [])
  assert.equal(store.dynamicCodeOf('offer:busker/play'), '')
  assert.equal(store.dynamicMatches('offer:busker/play', 'KeyY'), false)
  stop()
})

check('actions.ts batch(fn) fires onChange once for multiple dynamic registrations', () => {
  const store = createActions(memStorage())
  let changes = 0
  const stop = store.onChange(() => { changes++ })
  let u1 = () => {}
  let u2 = () => {}
  let u3 = () => {}
  store.batch(() => {
    u1 = store.registerDynamic({ id: 'offer:batch/one', label: 'One', defaultCode: 'KeyY', scope: 'foot' })
    u2 = store.registerDynamic({ id: 'offer:batch/two', label: 'Two', defaultCode: 'KeyZ', scope: 'foot' })
    u3 = store.registerDynamic({ id: 'offer:batch/three', label: 'Three', defaultCode: 'KeyU', scope: 'foot' })
  })
  assert.equal(changes, 1)
  assert.equal(store.dynamicList().length, 3)

  // Re-registering an identical DynamicActionSpec (directly or inside batch) skips emitting onChange.
  const u1Same = store.registerDynamic({ id: 'offer:batch/one', label: 'One', defaultCode: 'KeyY', scope: 'foot' })
  let u2Same = () => {}
  let u3Same = () => {}
  store.batch(() => {
    u2Same = store.registerDynamic({ id: 'offer:batch/two', label: 'Two', defaultCode: 'KeyZ', scope: 'foot' })
    u3Same = store.registerDynamic({ id: 'offer:batch/three', label: 'Three', defaultCode: 'KeyU', scope: 'foot' })
  })
  assert.equal(changes, 1)
  assert.equal(store.dynamicList().length, 3)

  store.batch(() => {
    u1()
    u1Same()
    u2()
    u2Same()
    u3()
    u3Same()
  })
  assert.equal(changes, 2)
  assert.deepEqual(store.dynamicList(), [])
  stop()
})

// ── 5. 5-region HUD shell, priority queue, geometry & worst-data contract ──
check('hud-shell declares all 5 regions and strict unobstructed coverage caps for on-foot play', () => {
  const modes = listHudModes()
  assert.ok(modes.length >= 11)
  for (const m of modes) {
    for (const s of HUD_SLOTS) assert.ok(Array.isArray(m.slots[s]), `${m.id} missing slot ${s}`)
  }
  const foot = getHudMode('foot')
  assert.deepEqual(foot.slots.telemetry, [], 'on-foot desktop HUD must carry zero filler telemetry')
  assert.ok(foot.maxDesktopCoverage <= 0.06, `desktop on-foot coverage cap ${foot.maxDesktopCoverage} > 6%`)
  assert.ok(foot.maxMobileCoverage <= 0.11, `mobile on-foot coverage cap ${foot.maxMobileCoverage} > 11%`)
})

check('activeHudMode resolves mode precedence deterministically', () => {
  assert.equal(activeHudMode({}).id, 'foot')
  assert.equal(activeHudMode({ driving: true }).id, 'drive')
  assert.equal(activeHudMode({ driving: true, racing: true }).id, 'race')
  assert.equal(activeHudMode({ driving: true, interior: true }).id, 'interior')
  assert.equal(activeHudMode({ interior: true, garage: true }).id, 'garage')
  assert.equal(activeHudMode({ shooter: true }).id, 'shooter')
  assert.equal(activeHudMode({ driving: true, shooter: true }).id, 'drive')
  assert.equal(activeHudMode({ garage: true, override: 'plane' }).id, 'plane')
})

check('Mouse m_yaw sensitivity, zoom ratio, crosshair gap, and opt-in hitmarker defaults hold', () => {
  assert.equal(MOUSE_YAW_DEG, 0.022)
  assert.ok(Math.abs(mouseDeltaRad(100, 1.25) - 100 * 1.25 * 0.022 * (Math.PI / 180)) < 1e-12)
  const zoomFov = (2 * Math.atan(Math.tan((70 * Math.PI) / 360) / 2.2) * 180) / Math.PI
  assert.ok(Math.abs(zoomSensitivityScale(zoomFov, 70, 1.0) - 1 / 2.2) < 1e-9)
  assert.equal(spreadToCrosshairGapPx(0.0018, 70, 720), 4)
  assert.ok(spreadToCrosshairGapPx(0.045, 70, 720) > 15)
  const ms = memStorage()
  assert.deepEqual(loadMousePrefs(ms), DEFAULT_MOUSE_PREFS)
  saveMousePrefs({ sensitivity: 1.5, zoomSensitivity: 0.9 }, ms)
  assert.deepEqual(loadMousePrefs(ms), { sensitivity: 1.5, zoomSensitivity: 0.9 })
  ms.setItem(MOUSE_PREFS_KEY, '{bad')
  assert.deepEqual(loadMousePrefs(ms), DEFAULT_MOUSE_PREFS)
  const ss = memStorage()
  assert.deepEqual(loadShooterPrefs(ss), DEFAULT_SHOOTER_PREFS)
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, false)
  saveShooterPrefs({ combatHitmarkers: true }, ss)
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, true)
  ss.setItem(SHOOTER_PREFS_KEY, 'bad')
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, false)
  const es = memStorage()
  assert.equal(loadExperimentalTools(es), false)
  saveExperimentalTools(true, es)
  assert.equal(loadExperimentalTools(es), true)
  assert.equal(es.getItem(EXPERIMENTAL_TOOLS_KEY), 'true')
  saveExperimentalTools(false, es)
  assert.equal(loadExperimentalTools(es), false)
  assert.equal(loadExperimentalDriverCam(es), false)
  saveExperimentalDriverCam(true, es)
  assert.equal(loadExperimentalDriverCam(es), true)
  assert.equal(es.getItem(EXPERIMENTAL_DRIVER_CAM_KEY), 'true')
  saveExperimentalDriverCam(false, es)
  assert.equal(loadExperimentalDriverCam(es), false)
})

check('createEventQueue preserves higher-priority alerts when full', () => {
  const q = createEventQueue(2)
  const low = q.push('ambient hint', { priority: 'low', now: 1 })
  q.push('saved', { priority: 'normal', now: 2 })
  q.push('connection lost', { priority: 'critical', now: 3 })
  assert.deepEqual(q.items().map((i) => i.text), ['connection lost', 'saved'])
  assert.equal(q.dismiss(low.id), false)
  // A low-priority push does not evict normal/critical items.
  q.push('ignored chatter', { priority: 'low', now: 4 })
  assert.deepEqual(q.items().map((i) => i.text), ['connection lost', 'saved'])
})

check('findOverlaps and computeCoverage handle collisions, touching edges, clipping, and unions', () => {
  // Touching edges do not count as overlap.
  const clean = [
    { id: 'minimap', left: 16, top: 16, right: 180, bottom: 118 },
    { id: 'tab', left: 1198, top: 660, right: 1264, bottom: 704 },
  ]
  assert.deepEqual(findOverlaps(clean), [])
  const cov = computeCoverage(clean, 1280, 720)
  // 164*102 + 66*44 = 16728 + 2904 = 19632 / 921600 = 2.13%
  assert.ok(Math.abs(cov - (164 * 102 + 66 * 44) / (1280 * 720)) < 1e-9)
  assert.ok(cov <= getHudMode('foot').maxDesktopCoverage)

  // Overlapping boxes detected & NOT double-counted in coverage.
  const colliding = [
    { id: 'a', left: 0, top: 0, right: 100, bottom: 100 },
    { id: 'b', left: 50, top: 0, right: 150, bottom: 100 },
  ]
  assert.deepEqual(findOverlaps(colliding), [{ a: 'a', b: 'b', area: 5000 }])
  assert.ok(Math.abs(computeCoverage(colliding, 200, 100) - 0.75) < 1e-9)
})

check('uiAccess prefs round-trip, clamp scale, and recover from invalid payloads', () => {
  const s = memStorage()
  assert.equal(DEFAULT_UI_ACCESS.speedChromatic, 'high')
  assert.deepEqual(loadUiAccess(s), DEFAULT_UI_ACCESS)
  saveUiAccess({ scale: 1.9, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false, frame16x9: true, speedChromatic: 'low' }, s)
  assert.deepEqual(loadUiAccess(s), {
    scale: 1.35, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false, frame16x9: true, speedChromatic: 'low',
  })
  for (const level of ['off', 'low', 'high']) {
    saveUiAccess({ ...DEFAULT_UI_ACCESS, speedChromatic: level }, s)
    assert.equal(loadUiAccess(s).speedChromatic, level)
  }
  // Legacy payload missing `speedChromatic` defaults cleanly to `'high'`.
  s.setItem(UI_ACCESS_PREF, JSON.stringify({ scale: 1.2, vision: 'protanopia', captions: false, reducedMotion: false, reducedTransparency: false, clickSfx: true, frame16x9: false }))
  assert.equal(loadUiAccess(s).speedChromatic, 'high')
  // Invalid fields recover to defaults.
  s.setItem(UI_ACCESS_PREF, '{"scale":"bad","vision":"alien","speedChromatic":"extreme"}')
  assert.deepEqual(loadUiAccess(s), DEFAULT_UI_ACCESS)
  // applyUiAccess enforces `data-vx-chromatic="off"` when reducedMotion is enabled, and restores configured level otherwise.
  const fakeRoot = { style: { setProperty() {} }, dataset: {} }
  applyUiAccess({ ...DEFAULT_UI_ACCESS, reducedMotion: true, speedChromatic: 'high' }, fakeRoot)
  assert.equal(fakeRoot.dataset.vxChromatic, 'off')
  applyUiAccess({ ...DEFAULT_UI_ACCESS, reducedMotion: false, speedChromatic: 'low' }, fakeRoot)
  assert.equal(fakeRoot.dataset.vxChromatic, 'low')
  assert.equal(isWorstData('?data=worst'), true)
  assert.equal(isWorstData('?data=ok'), false)
  assert.ok(WORST_DATA.localeUa.length > 20 && WORST_DATA.counts.large === 1284)
})

// ── 6. UI v1 foundation (#1328): Vermilion accent, machined primitives, speed prefs, contextual health, event banner ──
const rootBlock = (css) => {
  const m = /:root\s*\{([^}]+)\}/.exec(stripCssComments(css))
  assert.ok(m, 'expected a :root token block')
  return m[1]
}
const ruleBody = (css, selector) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`(?:^|[},\\s])${esc}\\s*\\{([^}]*)\\}`, 'm').exec(stripCssComments(css))
  assert.ok(m, `expected a rule for ${selector}`)
  return m[1]
}

check('hardware-v2.css pins Golden Gate Vermilion #FF4F24 and its glow, LED, track and primary-cap tokens', () => {
  const root = rootBlock(hwCss)
  assert.match(root, /--vx-vermilion:\s*#ff4f24\s*;/i, '--vx-vermilion must be exactly #FF4F24')
  for (const t of ['--vx-vermilion-glow', '--vx-vermilion-led', '--vx-vermilion-led-off', '--vx-vermilion-track', '--vx-vermilion-cap', '--vx-nav-teal']) {
    assert.match(root, new RegExp(`${t}\\s*:`), `missing token ${t}`)
  }
  const kitCss = read('kit/voxelmorphism.css')
  assert.match(kitCss, /--vx-vermilion:\s*#ff4f24\s*;/i, 'voxelmorphism.css is stale: run node kit/tools/css.mjs')
})

check('primary keycap, active keys, selected swatches, faders and LED pips use Vermilion, never cyan', () => {
  const css = stripCssComments(hwCss)
  const main = ruleBody(css, '.vx-hw-key[data-vx-kind="main"]')
  assert.match(main, /var\(--vx-vermilion-cap\)/)
  const active = /\.vx-hw-key\.is-on\s*\{([^}]+)\}/.exec(css)?.[1] ?? ''
  assert.match(active, /--vx-vermilion/, 'active key LED must be Vermilion')
  assert.match(ruleBody(css, '.vx-swatch[aria-pressed="true"]'), /--vx-vermilion/)
  assert.match(ruleBody(css, '.vx-fader::before'), /--vx-vermilion-track/)
  assert.match(css, /\.vx-led-pip\[data-on\][\s\S]*?\{[^}]*--vx-vermilion-led/)
  // Cyan is navigation's colour: no action, selection or focus rule may use it.
  for (const sel of ['.vx-hw-key[data-vx-kind="main"]', '.vx-hw-key:focus-visible', '.vx-swatch[aria-pressed="true"]', '.vx-swatch:focus-visible', '.vx-fader::before', '.vx-slide-toggle:focus-visible']) {
    assert.doesNotMatch(ruleBody(css, sel), /cyan|#6ef7e6|110 247 230|92 242 224/i, `${sel} still uses cyan`)
  }
  assert.doesNotMatch(active, /cyan|110 247 230|92 242 224/i, 'active key still uses cyan')
})

check('machined primitives exist across all 4 finishes and honour reduced transparency / contrast / motion', () => {
  const css = stripCssComments(hwCss)
  for (const cls of ['.vx-machined', '.vx-bolt', '.vx-groove', '.vx-vents', '.vx-led-pip', '.vx-fader', '.vx-fader-thumb', '.vx-slide-toggle', '.vx-slide-toggle-paddle', '.vx-event-banner', '.vx-rail-key']) {
    assert.ok(css.includes(cls), `missing primitive ${cls}`)
  }
  assert.match(ruleBody(css, '.vx-machined'), /clip-path:\s*polygon\(/, 'machined housings use chamfers, not rounded pills')
  assert.doesNotMatch(ruleBody(css, '.vx-machined'), /border-radius/)
  for (const fin of ['alloy', 'walnut', 'smoke', 'opal']) {
    const block = new RegExp(`\\[data-vx-finish="${fin}"\\]\\s*\\{([^}]+)\\}`).exec(css)?.[1] ?? ''
    for (const t of ['--vx-hw-glass:', '--vx-hw-glass-blur:', '--vx-hw-focus:', '--vx-hw-trim:']) assert.ok(block.includes(t), `${fin} finish missing ${t}`)
  }
  const reduced = /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  assert.match(reduced, /--vx-hw-glass-blur:\s*none/, 'reduced transparency must drop the glass blur')
  // Solid housings take their own finish's opaque glass (opal stays light) and a live housing stays see-through.
  assert.match(reduced, /\.vx-machined:not\(\[data-vx-live\]\)\s*\{[^}]*background:\s*var\(--vx-hw-glass\)/, 'reduced transparency must solidify machined housings with --vx-hw-glass')
  for (const m of reduced.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (/\.vx-machined/.test(m[1])) assert.doesNotMatch(m[2], /!important/, `reduced-transparency rule "${m[1].trim()}" floods machined housings with !important`)
  }
  const contrast = /@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  assert.match(contrast, /\.vx-machined/)
  assert.match(contrast, /\.vx-slide-toggle/)
  const motion = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  assert.match(motion, /\.vx-slide-toggle-paddle/)
  assert.match(motion, /\.vx-led-pip/)
  assert.doesNotMatch(css, /\btransition\s*:\s*all\b/i)
})

// WCAG relative-luminance contrast, as kit/tools/contrast.mjs counts it.
const lum = (hex) => {
  const n = hex.replace('#', '')
  const c = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

check('accent text keeps 4.5:1 on every finish (opaque glass), and the primary cap legend on Vermilion', () => {
  const css = stripCssComments(hwCss)
  const reduced = /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  const token = (block, name) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})\\b`, 'i').exec(block)?.[1]
  for (const fin of ['alloy', 'walnut', 'smoke', 'opal']) {
    const block = new RegExp(`\\[data-vx-finish="${fin}"\\]\\s*\\{([^}]+)\\}`).exec(css)?.[1] ?? ''
    const glass = new RegExp(`\\[data-vx-finish="${fin}"\\]\\s*\\{\\s*--vx-hw-glass:\\s*(#[0-9a-f]{6})`, 'i').exec(reduced)?.[1]
    assert.ok(glass, `${fin}: no opaque --vx-hw-glass under reduced transparency`)
    for (const ink of ['--vx-hw-ink', '--vx-hw-accent-ink', '--vx-hw-stunt-ink', '--vx-hw-focus']) {
      const c = token(block, ink)
      assert.ok(c, `${fin}: ${ink} must be a plain hex colour`)
      const r = contrast(c, glass)
      assert.ok(r >= 4.5, `${fin}: ${ink} ${c} on ${glass} is ${r.toFixed(2)}:1 (< 4.5)`)
    }
  }
  const root = rootBlock(hwCss)
  const capInk = token(root, '--vx-vermilion-ink')
  const r = contrast(capInk, '#ff4f24')
  assert.ok(r >= 4.5, `primary cap legend ${capInk} on #ff4f24 is ${r.toFixed(2)}:1 (< 4.5)`)
  const more = /@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  assert.match(more, /\.vx-hw-key\[data-vx-kind="main"\]\s*\{/, 'prefers-contrast: more needs a primary-cap variant')
  assert.doesNotMatch(ruleBody(css, '.vx-hw-key.is-on'), /transform/, 'a latched key must not move: no layout or position change on is-on')
})

check('event banner padding stays inside its documented height and width', () => {
  assert.match(ruleBody(stripCssComments(hwCss), '.vx-event-banner'), /box-sizing:\s*border-box/)
})

check('slide toggle keeps paddle and pip in agreement and a >=44px hit target', () => {
  const css = stripCssComments(hwCss)
  assert.match(css, /\.vx-slide-toggle\[aria-checked="true"\]\s+\.vx-slide-toggle-paddle\s*\{[^}]*transform:\s*translateX\(/)
  assert.match(css, /\[aria-checked="true"\]\s+\.vx-slide-toggle-paddle\s*>\s*\.vx-led-pip/)
  assert.match(ruleBody(css, '.vx-slide-toggle'), /width:\s*44px/)
})

check('a ceramic build: smoked HUD glass keeps light words, ceramic plates dark ones, and no strip wears two sets of bolts (#2436)', () => {
  // Choosing Ceramic in Settings put Opal's dark ink on the thumb keys, the key prompts and the district's strip, and left
  // the weapon strip's count and silhouette white on white.
  const css = stripCssComments(read('page/play-hud/play-hud.css'))
  const rule = /html\[data-hud\]\[data-vx-finish="opal"\] :is\(([^{]+)\) \{([^}]*)\}/.exec(css)
  assert.ok(rule, 'no rule for the glass that stays smoked')
  for (const sel of ['#minimap', '#hood-toast', '.police-hud', '#realm .cue', '#realm .act', '#realm .wheel', '#realm .held']) assert.ok(rule[1].includes(sel), `${sel} is smoked on ceramic`)
  assert.doesNotMatch(rule[1], /data-vx-gpu/, 'the weapon strip is glass whoever draws it (#2437)')
  const glass = /data-vx-enclosure="glazed-ceramic"\] \{ --dh-enc-glass:[^}]*--dh-enc-solid: rgb\((\d+) (\d+) (\d+)\)/.exec(css).slice(1).map(Number)
  const dark = `#${glass.map((v) => v.toString(16).padStart(2, '0')).join('')}`
  for (const ink of ['--vx-hw-ink', '--vx-hw-cap-ink', '--vx-hw-accent-ink', '--vx-hw-stunt-ink']) {
    const c = new RegExp(`${ink}:\\s*(#[0-9a-f]{6})`).exec(rule[2])?.[1]
    assert.ok(c && contrast(c, dark) >= 4.5, `${ink} ${c} on ${dark}`)
  }
  // Every piece that wears the enclosure's glass has light words on ceramic (#2437): the mission and stunt strips were left
  // with Opal's dark ones. Their keys keep the finish's caps, so the ink of a cap is not theirs to change.
  const strips = /html\[data-hud\]\[data-vx-finish="opal"\] :is\((\[data-panel="stunts"\][^{]+)\) \{([^}]*)\}/.exec(css)
  const worn = /html\[data-hud\]\[data-vx-enclosure\] :is\(([^{]+)\) \{ --vx-hw-glass: var\(--dh-enc-glass\)/.exec(css)
  assert.ok(strips && worn, 'no rule for the strips, or for the pieces that wear the enclosure')
  for (const sel of worn[1].split(', ')) assert.ok(rule[1].includes(sel) || strips[1].includes(sel), `${sel} wears smoked glass with dark words on ceramic`)
  for (const ink of ['--vx-hw-ink', '--vx-hw-accent-ink', '--vx-hw-stunt-ink']) {
    const c = new RegExp(`${ink}:\\s*(#[0-9a-f]{6})`).exec(strips[2])?.[1]
    assert.ok(c && contrast(c, dark) >= 4.5, `strips: ${ink} ${c} on ${dark}`)
  }
  assert.doesNotMatch(strips[2], /--vx-hw-cap-ink/)
  assert.match(rule[2], /--lit-legend:\s*var\(--vx-hw-cap-ink\)/, 'the thumb keys read their words through --lit-legend')
  for (const sel of ['#realm .held .wp-mag', '#realm .held .ic .tool-ic']) assert.match(ruleBody(css, sel), /(color|fill):\s*var\(--vx-hw-ink/, `${sel} follows its plate`)
  // Each strip has bolts of its own; a glass build cast two more standoffs a side into it, one through the count.
  assert.match(read('page/play-hud/hud.ts'), /held\.setAttribute\('data-vx-flush', ''\)/)
  assert.match(read('../games/voxels-world/src/police-ui.ts'), /pod\.setAttribute\('data-vx-flush', ''\)/)
})

check('nothing on the page stands over the Settings console: the arrival\'s title goes too (#2436)', () => {
  const rule = /:has\(#realm\.open\) :is\(([^{]*)\{ visibility: hidden !important; \}/.exec(stripCssComments(read('page/play-hud/play-hud.css')))
  for (const sel of ['#entry-title', '#realm .held', '#ask:not(.open)']) assert.ok(rule?.[1].includes(sel), sel)
})

check('HUD edge margin is ~50% tighter: 9 px at 720p, 12-16 px at 1080p, honours safe areas', () => {
  assert.equal(HUD_EDGE_PX, 9)
  assert.equal(hudEdgeScreenPx(1280, 720), 9)
  const at1080 = hudEdgeScreenPx(1920, 1080)
  assert.ok(at1080 >= 12 && at1080 <= 16, `1080p edge ${at1080}px outside 12-16`)
  assert.equal(hudEdgeScreenPx(390, 844, 1, false), 9, 'touch keeps the unscaled edge')
  const root = rootBlock(hwCss)
  assert.match(root, new RegExp(`--vx-hud-edge:\\s*${HUD_EDGE_PX}px`), 'CSS --vx-hud-edge must match HUD_EDGE_PX')
  for (const side of ['top', 'right', 'bottom', 'left']) {
    assert.match(root, new RegExp(`--vx-hud-edge-${side}:\\s*max\\(var\\(--vx-hud-edge\\),\\s*env\\(safe-area-inset-${side}`))
  }
})

check('vw.speedUnit defaults to mph and vw.showSpeedo to on, persist, and recover from bad values', () => {
  assert.ok(Object.hasOwn(PREFS, SPEED_UNIT_KEY) && SPEED_UNIT_KEY === 'vw.speedUnit')
  assert.ok(Object.hasOwn(PREFS, SHOW_SPEEDO_KEY) && SHOW_SPEEDO_KEY === 'vw.showSpeedo')
  assert.equal(DEFAULT_SPEED_UNIT, 'mph')
  assert.equal(DEFAULT_SHOW_SPEEDO, true)
  const s = memStorage()
  assert.equal(loadSpeedUnit(s), 'mph')
  assert.equal(loadShowSpeedo(s), true)
  saveSpeedUnit('kmh', s)
  saveShowSpeedo(false, s)
  assert.equal(s.getItem(SPEED_UNIT_KEY), 'kmh')
  assert.equal(s.getItem(SHOW_SPEEDO_KEY), 'false')
  assert.equal(loadSpeedUnit(s), 'kmh')
  assert.equal(loadShowSpeedo(s), false)
  saveSpeedUnit('mph', s)
  saveShowSpeedo(true, s)
  assert.equal(loadSpeedUnit(s), 'mph')
  assert.equal(loadShowSpeedo(s), true)
  for (const bad of ['KMH', 'km/h', '{', '']) {
    s.setItem(SPEED_UNIT_KEY, bad)
    assert.equal(loadSpeedUnit(s), 'mph', `corrupt unit ${JSON.stringify(bad)} must fall back to mph`)
  }
  s.setItem(SHOW_SPEEDO_KEY, 'garbage')
  assert.equal(loadShowSpeedo(s), true)
  const throwing = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() {} }
  assert.equal(loadSpeedUnit(throwing), 'mph')
  assert.equal(loadShowSpeedo(throwing), true)
  saveSpeedUnit('kmh', throwing)
  saveShowSpeedo(false, throwing)
  assert.equal(loadSpeedUnit(null), 'mph')
  assert.equal(loadShowSpeedo(null), true)
  // Live updates: a change (and only a change) is announced on window.
  const heard = []
  const prevDispatch = globalThis.dispatchEvent
  globalThis.dispatchEvent = (ev) => { heard.push([ev.type, ev.detail]); return true }
  try {
    const live = memStorage()
    saveSpeedUnit('kmh', live)
    saveSpeedUnit('kmh', live)
    saveShowSpeedo(false, live)
    saveShowSpeedo(false, live)
    saveSpeedUnit('kmh', throwing)
    assert.deepEqual(heard, [
      [HUD_PREFS_EVENT, { speedUnit: 'kmh', showSpeedo: true }],
      [HUD_PREFS_EVENT, { speedUnit: 'kmh', showSpeedo: false }],
    ])
  } finally {
    globalThis.dispatchEvent = prevDispatch
  }
  assert.equal(speedInUnit(30, 'mph'), 67)
  assert.equal(speedInUnit(30, 'kmh'), 108)
  assert.equal(speedInUnit(-30, 'mph'), 67, 'reverse reads as a magnitude')
  assert.equal(speedInUnit(Number.NaN, 'kmh'), 0)
  assert.equal(speedUnitLabel('mph'), 'MPH')
  assert.equal(speedUnitLabel('kmh'), 'KM/H')
})

check('contextual health bar (locked Dec 11, #1378): shown only when hit within 10 s or below 50%', () => {
  assert.equal(HEALTH_LINGER_MS, 10_000)
  assert.equal(HEALTH_LOW_FRAC, 0.5)
  assert.equal(healthVisible(1, Number.POSITIVE_INFINITY), false)
  assert.equal(healthVisible(0.49, Number.POSITIVE_INFINITY), true, 'below half: always up')
  assert.equal(healthVisible(0.5, Number.POSITIVE_INFINITY), false, 'at half with no recent hit: hidden')
  assert.equal(healthVisible(0.8, Number.POSITIVE_INFINITY), false, 'damaged but above half, long ago: hidden (the old rule kept it up)')
  assert.equal(healthVisible(1, 9_999), true)
  assert.equal(healthVisible(1, 10_000), false)
  const hv = createHealthVisibility()
  assert.equal(hv.update(100, 100, 0), false, 'full health at rest is hidden')
  assert.equal(hv.update(100, 100, 5_000), false)
  assert.equal(hv.update(80, 100, 6_000), true, 'a hit shows it')
  assert.equal(hv.update(85, 100, 12_000), true, 'healing inside the 10 s: still up')
  assert.equal(hv.update(90, 100, 16_001), false, 'above half, 10 s after the hit: hidden even though not full')
  assert.equal(hv.update(100, 100, 20_000), false, 'reaching full again is not a hit')
  assert.equal(hv.update(40, 100, 30_000), true, 'a hit to below half')
  assert.equal(hv.update(45, 100, 45_000), true, 'still below half long after: stays')
  assert.equal(hv.update(60, 100, 46_000), false, 'healed past half, last hit 16 s ago: hidden')
  hv.hurt(50_000)
  assert.equal(hv.update(60, 100, 50_001), true, 'a hit that took no health still shows it')
  assert.equal(hv.update(60, 100, 60_001), false)
  assert.equal(hv.update(Number.NaN, 100, 61_000), false, 'bad data never pins it on')
  assert.equal(hv.update(100, 0, 61_000), false)
  assert.equal(hv.update(0, 100, 62_000), true, 'dead is below half')
  hv.reset()
  assert.equal(hv.update(100, 100, 62_001), false, 'reset (respawn) hides it')
  hv.reset()
  assert.equal(hv.update(70, 100, 63_000), false, 'loading in at 70% is not a hit')
})

check('top-centre slot:event banner contract: two tones, progress or draining timer fill, live politeness', () => {
  assert.equal(EVENT_BANNER_SLOT, 'event')
  assert.deepEqual([...EVENT_BANNER_TONES], ['mission', 'stunt'])
  const m = eventBannerView({ tone: 'mission', headline: 'Dispatch', progress: 0.25, priority: 'high' }, 0)
  assert.deepEqual(m, { tone: 'mission', headline: 'Dispatch', detail: '', fill: 0.25, live: 'assertive' })
  const t = eventBannerView({ tone: 'stunt', headline: 'Big air', startedAt: 1000, durationMs: 4000 }, 2000)
  assert.equal(t.tone, 'stunt')
  assert.equal(t.fill, 0.75)
  assert.equal(t.live, 'polite')
  assert.equal(eventBannerView({ tone: 'stunt', headline: 'x', startedAt: 0, durationMs: 1000 }, 5000).fill, 0)
  assert.equal(eventBannerView({ tone: 'mission', headline: 'x', progress: 7 }, 0).fill, 1)
  assert.equal(eventBannerView({ tone: 'mission', headline: 'x' }, 0).fill, null)
  assert.equal(eventBannerView({ tone: /** @type {any} */ ('bogus'), headline: 'x' }, 0).tone, 'mission')
  // renderEventBanner writes only what changed (no style churn per frame).
  const writes = []
  const kids = { '.vx-event-banner-title': { textContent: '' }, '.vx-event-banner-detail': { textContent: '' } }
  const props = new Map()
  const attrs = new Map()
  const el = {
    dataset: {},
    style: { getPropertyValue: (k) => props.get(k) ?? '', setProperty: (k, v) => { writes.push(k); props.set(k, v) } },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => { writes.push(k); attrs.set(k, v) },
    querySelector: (q) => kids[q] ?? null,
  }
  const view = eventBannerView({ tone: 'mission', headline: 'Dispatch', detail: 'Van', progress: 0.5 }, 0)
  renderEventBanner(el, view)
  assert.equal(el.dataset.tone, 'mission')
  assert.equal(el.dataset.fill, '')
  assert.equal(props.get('--vx-banner-fill'), '0.5')
  assert.equal(kids['.vx-event-banner-title'].textContent, 'Dispatch')
  assert.equal(kids['.vx-event-banner-detail'].textContent, 'Van')
  const before = writes.length
  renderEventBanner(el, view)
  assert.equal(writes.length, before, 'a repeat render must write nothing')
  renderEventBanner(el, eventBannerView({ tone: 'mission', headline: 'Dispatch', detail: 'Van' }, 0))
  assert.equal('fill' in el.dataset, false, 'no fill: data-fill removed')
  const css = stripCssComments(hwCss)
  assert.match(css, /\.vx-event-banner\[data-tone="mission"\]/)
  assert.match(css, /\.vx-event-banner\[data-tone="stunt"\]/)
  assert.match(css, /\.vx-event-banner\[data-fill\]::after\s*\{[^}]*scaleX\(var\(--vx-banner-fill\)\)/)
  assert.match(rootBlock(hwCss), /--vx-banner-h:\s*30px/)
})

// ── 7. UI v1 on-foot HUD and weapon wheel (#1329, #1330) ──
console.log('\n7. UI v1 on-foot HUD (#1329) and the eight-slot weapon wheel (#1330)')

const ROSTER = ['6.7 Pistol', 'Deagle .50', 'Mac-10', 'AK47', 'AWP', 'Lightsaber', 'Rocket', 'Laser', 'Charge', 'Big charge', 'Fireball', 'Cleave', 'Torch', GOLDEN_RPG, 'Drill']
check('every tool the realm lists has a bay of its own, and the arsenal\'s are all real (#2407)', () => {
  const source = read('../games/voxels-world/places/sf/main/tools-api.ts')
  const tools = [...source.slice(source.indexOf('const tools: ToolEntry[] = [')).split('\n  ]')[0].matchAll(/\{ name: (?:'([^']+)'|GOLDEN_RPG)/g)].map((m) => m[1] ?? GOLDEN_RPG)
  assert.deepEqual(tools, ROSTER)
  assert.deepEqual(tools.filter((t) => !ARSENAL.includes(t) && !EXPERIMENTAL.includes(t) && !DIGGING.includes(t) && !EARNED.has(t)), [])
  assert.deepEqual(ARSENAL.filter((t) => t !== 'Fists' && !tools.includes(t)), [])
})
const wheelNames = (pages, tools) => pages.map((p) => p.map((t) => (t === NONE ? '' : t === -1 ? 'Fists' : tools[t])))
check('the wheel opens on the finished arsenal, one weapon to a bay, and nothing experimental on it (#2407)', () => {
  const pages = wheelPages(ROSTER, (n) => offered(n, false, () => false))
  assert.deepEqual(wheelNames(pages, ROSTER), [['AK47', 'AWP', 'Deagle .50', '6.7 Pistol', 'Fists', 'Laser', 'Mac-10', 'Rocket']])
  assert.equal(pages[0][FISTS_BAY], -1, 'fists are the holster, tool -1')
  assert.equal(ARSENAL.some((n) => EXPERIMENTAL_TOOLS.has(n)), false)
})
check('with Experimental on, a second page holds the rest and the drill has a third, every tool in one bay, and the arsenal does not move (#2407)', () => {
  const all = [...ROSTER.filter((n) => !EARNED.has(n)), 'Wand'], pages = wheelPages(all, () => true)
  assert.deepEqual(wheelNames(pages, all), [[...ARSENAL], [...EXPERIMENTAL], ['Drill', '', '', '', 'Fists', '', '', '']])
  assert.deepEqual(pages.flat().filter((t) => t >= 0).sort((a, b) => a - b), all.map((_, i) => i), 'every tool sits in exactly one bay')
  assert.deepEqual([...EXPERIMENTAL_TOOLS].filter((n) => !EXPERIMENTAL.includes(n) && !DIGGING.includes(n)), [])
})
check('a tool no page names still gets a bay, and one not allowed leaves its bay empty (#2407)', () => {
  const pages = wheelPages([...ROSTER, 'Something new'], (n) => offered(n, false, () => false))
  assert.equal(pages.flat().includes(ROSTER.length), true, 'never nowhere')
  assert.deepEqual(wheelNames(pages, ROSTER)[0], [...ARSENAL], 'and it moves nothing')
  assert.equal(wheelPages(ROSTER, (n) => n !== 'Rocket' && !EARNED.has(n))[0][ARSENAL.indexOf('Rocket')], NONE)
})
check('the golden RPG is nowhere until it is earned; then it has the Rocket\'s bay, and the Rocket the same one a page on (#2450)', () => {
  const at = ARSENAL.indexOf('Rocket')
  for (const experimental of [false, true]) {
    assert.equal(wheelNames(wheelPages(ROSTER, (n) => offered(n, experimental, () => false)), ROSTER).flat().includes(GOLDEN_RPG), false)
    const pages = wheelNames(wheelPages(ROSTER, (n) => offered(n, experimental, () => true)), ROSTER)
    assert.equal(pages[0][at], GOLDEN_RPG)
    assert.deepEqual(pages[0].filter((_, i) => i !== at), ARSENAL.filter((_, i) => i !== at), 'nothing else moves')
    assert.deepEqual(pages.slice(1).flatMap((p) => p.flatMap((n, i) => (n === 'Rocket' ? [i] : []))), [at], 'the number of the one is the number of the other')
    assert.equal(pages.flat().filter((n) => n === GOLDEN_RPG).length, 1)
  }
})
check('slow motion while the wheel is open: 0.15x alone, 1x shared, closed, paused or dead', () => {
  assert.equal(WHEEL_TIME_SCALE, 0.15)
  assert.equal(wheelTimeScale({ open: true, shared: false }), 0.15)
  assert.equal(wheelTimeScale({ open: false, shared: false }), 1)
  assert.equal(wheelTimeScale({ open: true, shared: true }), 1, 'never in a shared world: others keep their time')
  assert.equal(wheelTimeScale({ open: true, shared: false, paused: true }), 1)
  assert.equal(wheelTimeScale({ open: true, shared: false, dead: true }), 1)
  assert.equal(wheelTimeScale({ open: true, shared: false }, 5), 0.2, 'a tuned scale is held to 0.1..0.2')
  assert.equal(wheelTimeScale({ open: true, shared: false }, Number.NaN), 0.15)
})
check('the world pace multiplies in the wheel, and every way out closes it', () => {
  const spells = read('../games/voxels-world/places/sf/main/combat-spells.ts')
  assert.match(spells, /simClock\.setRate\('wheel', wheelTimeScale\(\{ open: Boolean\(getPlayedHud\(\)\?\.choosing\), shared: far !== null, dead: deps\.isPlayerDead\?\.\(\) \}\)\)/, 'the wheel is told of a death')
  assert.match(spells, /const worldPace = \(\) => \{\s*syncPaceChannels\(\)\s*return isMenuPaused\(\) \? 0 : simClock\.unpausedRate\s*\}/)
  assert.match(read('../games/voxels-world/places/sf/main/tier2.ts'), /isPlayerDead: \(\) => playerHealth\.health === 0/)
  assert.match(read('../games/voxels-world/places/sf/main/tier2.ts'), /new PlayerHealth\(\(death\) => \{[^}]*playedHud\?\.choose\(false\)[^}]*recovery\?\.onDeath\(death\)/, 'death closes the wheel')
  const play = readPlayHud()
  assert.match(play, /addEventListener\('blur', \(\) => \{[^\n]*\bif \(open\) choose\(false\) \}\)/, 'window blur closes the wheel, whatever else holds')
  assert.match(play, /visibilitychange[^\n]*choose\(false\)/, 'a hidden tab closes the wheel')
  assert.match(play, /if \(open && !o\.input\.live\('choosing'\)\) choose\(false\)/, 'a pause or menu over the wheel closes it')
})
check('every clock stepSpells keeps slows with the wheel too (rewind\'s is the folk\'s and the ragdolls\')', () => {
  const spells = read('../games/voxels-world/places/sf/main/combat-spells.ts')
  assert.match(spells, /rewind\.record\(dt \* simClock\.unpausedRate,/)
  assert.match(spells, /const simStep = dt \* simClock\.unpausedRate/)
})
check('the wheel offers the Wand only with experimental tools on, Fists is no wand without one, and a pad\'s d-pad turns the page', () => {
  const play = readPlayHud()
  assert.equal(offered('Wand', false, () => true), false)
  assert.equal(offered('Wand', true, () => false), true)
  assert.match(play, /const has = \(n: string\) => offered\(n, experimentalEnabled, unlocked\)/)
  assert.match(play, /wheelPages\(choices, has\)/)
  assert.match(play, /const take = \(i: number\) => \{ if \(WAND >= 0 && i === WAND\)/)
  const cycled = []
  const stepped = []
  let ensured = 0
  const ev = { repeat: false, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  const ops = (isPad) => ({
    byHold: false,
    isPad,
    count: 8,
    hasSlot: () => true,
    ensureMarked: () => { ensured++ },
    point: () => {},
    step: (d) => stepped.push(d),
    cycle: (d) => cycled.push(d),
    close: () => {},
  })
  assert.equal(handleWheelKey('ArrowRight', ev, ops(true)), true)
  assert.deepEqual(cycled, [1], 'pad d-pad right cycles within the slot')
  assert.equal(ensured, 1)
  assert.deepEqual(stepped, [])
  assert.equal(handleWheelKey('ArrowRight', ev, ops(false)), true)
  assert.deepEqual(stepped, [1], 'keyboard ArrowRight steps to the next slot')
})
check('Escape closing the open radial wheel marks the event handled so Settings does not open', () => {
  const closed = []
  const ev = {
    code: 'Escape',
    key: 'Escape',
    repeat: false,
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
  }
  const handled = handleWheelKey('Escape', ev, {
    byHold: true,
    isPad: false,
    count: 8,
    hasSlot: () => true,
    ensureMarked: () => {},
    point: () => {},
    step: () => {},
    cycle: () => {},
    close: (pick = false) => closed.push(pick),
  })
  assert.equal(handled, true, 'choosing mode consumes Escape')
  assert.deepEqual(closed, [false], 'Escape closes the wheel without picking a new slot')
  assert.equal(ev.defaultPrevented, true, 'Escape calls preventDefault() so realm-ui.ts does not open Settings')
  const play = readPlayHud()
  assert.match(play, /name:\s*'choosing'[\s\S]*?key:\s*\(code,\s*e\)\s*=>\s*handleWheelKey\(code,\s*e,/)
  const rui = (read('page/realm-ui/realm-ui.css') + read('page/realm-ui/controls.ts') + read('page/realm-ui/markup.ts'))
  assert.match(rui, /setSettingsEscapeHandler\(\(source, ev\) => \{[\s\S]*?!e \|\| e\.repeat \|\| e\.defaultPrevented/)
})
check('the street line over the map goes only while the map and its header are up', () => {
  assert.match(stripCssComments((read('page/minimap/minimap.css') + read('page/minimap/system.ts'))), /html\.mm-headed[^{]*:has\(#minimap:not\(\[hidden\]\)\) #where > :first-child \{ opacity: 0/)
})
check('the weapon pod has no [TAB] key and no ACC readout, and hides when holstered', () => {
  const play = readPlayHud()
  assert.doesNotMatch(play, /['"`]ACC['"`]|av-state[^\n]*ACC/, 'no ACC state word')
  assert.doesNotMatch(play, /className = 'kbd'[^\n]*held|held\.append\([^)]*kbd/, 'no key badge in the pod')
  assert.match(play, /html\.classList\.toggle\('holstered', t < 0\)/)
  assert.match(stripCssComments(play), /\.holstered[^{]*#realm \.held[^{]*\{[^}]*display:\s*none/)
})
check('the scope hides every banner, cue, title and toast above its mask', () => {
  const html = read('page/index.html')
  const rule = /html\.scoped[^{]*:is\(([^)]*(?:\([^)]*\))*[^)]*)\)\s*\{\s*visibility:\s*hidden !important;/.exec(html)
  assert.ok(rule, 'an html.scoped hide rule')
  assert.match(rule[0], /:not\(:has\(#ask\.open\)\) :is\(/, 'with Ask open the mask is gone, so its notices show')
  for (const sel of ['#minimap .mm-head', '#notices', '#entry-title', '#cues', '#realm .cues', '#where', '#card', '[data-panel="phone-toast"]', '[data-panel="radio-toast"]', '[data-panel="stunts"]']) assert.ok(rule[1].includes(sel), `the scope hides ${sel}`)
})
check('a short desk notice is one 24 px line, under the kit banner\'s 30 px; a long one stops at two', () => {
  const css = stripCssComments(read('page/index.html'))
  const p = /html:not\(\.plain\) #notices p \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(p, /white-space:\s*normal/)
  assert.match(p, /-webkit-line-clamp:\s*2/)
  assert.match(p, /overflow:\s*hidden/)
  assert.match(p, /min-height:\s*calc\(var\(--vx-banner-h, 30px\) \* 0\.8\)/, 'a fifth slimmer than the kit banner')
  const [line, pad] = [/font:[^;]*\/(\d+)px/.exec(p)?.[1], /padding:\s*(\d+)px/.exec(p)?.[1]].map(Number)
  assert.equal(line + 2 * pad, 24, 'one line and its padding are the 24 px strip')
})
check('the health pod is wired to show only on damage', () => {
  const police = read('../games/voxels-world/src/police-ui.ts')
  assert.match(police, /import \{ createHealthVisibility \} from '\.\.\/\.\.\/\.\.\/engine\/page\/hud-shell\.ts'/)
  assert.match(police, /healthShown\.hurt\(now\)/)
  assert.match(police, /v\.showHealth && healthShown\.update\(snap\.health, snap\.maxHealth, now\)/)
  assert.doesNotMatch(stripCssComments((read('page/minimap/minimap.css') + read('page/minimap/system.ts'))), /ph-health/, 'nothing lifts the minimap for a health bar that is no longer under it')
})
check('the next turn: north then east is a right, then a left, a U-turn, and none on a straight', () => {
  const cum = new Float32Array([0, 100, 200])
  assert.deepEqual(nextTurn(new Float32Array([0, 0, 0, -100, 100, -100]), cum, 10), { dir: 'right', inM: 90 })
  assert.deepEqual(nextTurn(new Float32Array([0, 0, 0, -100, -100, -100]), cum, 10), { dir: 'left', inM: 90 })
  assert.equal(nextTurn(new Float32Array([0, 0, 0, -100, 0.5, 0]), cum, 10)?.dir, 'uturn')
  assert.equal(nextTurn(new Float32Array([0, 0, 0, -100, 0, -200]), cum, 10), null)
  assert.equal(nextTurn(new Float32Array([0, 0, 0, -100, 100, -100]), cum, 150), null, 'a turn behind is not next')
  // A gentle bend drawn as many short pieces is not a turn.
  const pts = [], c = []
  for (let i = 0; i <= 40; i++) { const a = (i / 40) * (20 * Math.PI / 180); pts.push(Math.sin(a) * 300, -Math.cos(a) * 300 + 300); c.push(i * (300 * (20 * Math.PI / 180)) / 40) }
  assert.equal(nextTurn(new Float32Array(pts), new Float32Array(c), 0), null)
})
// The North Beach run starts at START (52150, 66136.6) facing west down Union St, 1.7 m from Grant Ave's centre line: the route begins on
// Grant and steps 2.1 m to Union's, and that short piece alone used to be the heading "before" the turn, so the header said Turn Right
// 10 ft (#3303). Route from START to FINISH, computed on the real map (computeRoute on bay/map.bin, release 28814519bec3), x, z pairs.
const START_ROUTE = Float32Array.from([52151.65, 66136.32, 52152.01, 66138.43, 52123.21, 66143.10, 52114.91, 66144.47, 52083.27, 66149.69, 52042.02, 66156.28, 52010.89, 66161.50, 51927.63, 66174.96, 51853.44, 66110.96, 51823.09, 66085.97, 51806.23, 66071.69, 51797.41, 66064.00, 51782.36, 66050.81, 51759.77, 66031.35, 51764.20, 66026.20])
const START_YAW = Math.atan2(-1, -0.163)
const cumOf = (pts) => { const c = [0]; for (let i = 1; i < pts.length / 2; i++) c.push(c[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1])); return Float32Array.from(c) }
const START_CUM = cumOf(START_ROUTE)
const turnOf = (pts, along, heading) => nextTurn(Float32Array.from(pts), cumOf(pts), along, undefined, undefined, undefined, heading)
check('the next turn with the car\'s heading: the lead-in piece at the start is not a turn (#3303)', () => {
  const t = nextTurn(START_ROUTE, START_CUM, 0, undefined, undefined, undefined, START_YAW)
  assert.equal(t?.dir, 'right', 'the real turn on this route is Union St onto Columbus Ave')
  assert.ok(t && Math.abs(t.inM - 229.5) < 0.2, `it is 230 m on, not 2 m: ${t?.inM}`)
  assert.equal(gpsHeaderView({ street: 'Union St', hood: 'North Beach', driving: true, turn: t, unit: 'mph' }).kind, 'place', 'beyond 500 ft the header names the street')
  for (const jitter of [-6, 0, 6]) assert.equal(nextTurn(START_ROUTE, START_CUM, 0, undefined, undefined, undefined, START_YAW + (jitter * Math.PI) / 180)?.dir, 'right')
})
check('the next turn with the car\'s heading: a real first turn near the start is still called', () => {
  // On Grant Ave facing south, Union St 5 or 8 m ahead to the right (west); the mirror to the left; a little off straight.
  for (const L of [5, 8]) for (const off of [0, -10, 10]) {
    const yaw = Math.PI + (off * Math.PI) / 180
    assert.deepEqual(turnOf([0, 0, 0, L, -80, L], 0, yaw), { dir: 'right', inM: L }, `right after ${L} m, heading off ${off}°`)
    assert.deepEqual(turnOf([0, 0, 0, L, 80, L], 0, yaw), { dir: 'left', inM: L }, `left after ${L} m, heading off ${off}°`)
  }
})
check('the next turn with the car\'s heading: ordinary turns, U-turns and the last turn are answered as without it', () => {
  const routes = [
    [0, 0, 0, -100, 100, -100], [0, 0, 0, -100, -100, -100], [0, 0, 0, -100, 0.5, 0], [0, 0, 0, -100, 0, -200],
    [0, 0, 0, -100, 100, -100, 100, -112], [0, 0, 0, -60, -40, -60, -40, -160, 40, -160, 40, -172],
  ]
  for (const r of routes) for (let along = 0; along < 90; along += 7) {
    const want = turnOf(r, along), got = turnOf(r, along, 0)
    assert.deepEqual(got, want, `route ${r.join(',')} at ${along} m`)
  }
  assert.deepEqual(turnOf([0, 0, 0, -100, 100, -100, 100, -112], 120, 0), { dir: 'left', inM: 80 }, 'the last turn, 12 m before the destination')
  assert.equal(nextTurn(Float32Array.from([0, 0, 0, -100, 100, -100]), Float32Array.from([0, 100, 200]), 150, undefined, undefined, undefined, 0), null, 'a turn behind is not next')
  assert.equal(turnOf([0, 0, 0, -100, 100, -100], 0, Number.NaN)?.dir, 'right', 'no usable heading: the route alone')
})
check('the next turn with the car\'s heading: a car facing against the road near its first node is told to turn around', () => {
  assert.equal(turnOf([0, 0, -3, -6, 0, -12, 0, -60], 0, Math.PI)?.dir, 'uturn')
  // Farther than half of the fade from the start the road counts, whichever way they face: no turn is lost, and none made up on a straight road.
  for (const off of [-0.3, -0.1, -0.05, 0, 0.05, 0.1, 0.3]) {
    assert.deepEqual(turnOf([0, 0, 0, -15.5, 100, -15.5, 100, -115], 0, Math.PI + off), { dir: 'right', inM: 15.5 }, `a real turn 15.5 m on, facing away, ${off} off`)
    assert.equal(turnOf([0, 0, 0, -15.5, 0, -100], 0, Math.PI + off), null, `a straight road, facing away, ${off} off`)
    assert.equal(turnOf([0, 0, 0, -12, 0, -100], 0, Math.PI + off)?.dir, 'uturn', `nearer, they are told to turn around, ${off} off`)
  }
})
check('the next turn with the car\'s heading: a recalculated first piece on the cross street is not a turn (#3303)', () => {
  // Union St runs along -x (west), Grant Ave along z at x = 0. A route recomputed for a car a few metres to either side of Union's
  // middle starts with a piece of Grant of length L, then Union; a later node at L2 (collinear) and a real right turn further on.
  const west = -Math.PI / 2
  for (const side of [-1, 1]) for (const L of [0.5, 1, 2, 3, 4, 5, 5.5, 7]) for (const L2 of [L + 0.5, 12, 30]) {
    const z = side * L, pts = [0, 0, 0, z, -L2, z, -L2 - 40, z, -L2 - 100, z, -L2 - 100, z - 100]
    const got = turnOf(pts, 0, west)
    assert.equal(got?.dir, 'right', `side ${side}, stub ${L} m, next node ${L2}: the real turn`)
    assert.ok(Math.abs(got.inM - (L + L2 + 100)) < 1e-3, `and it is the later one, not the stub: ${got.inM}`)
  }
})
check('the next turn with the car\'s heading: the answer holds steady while a slow car drives the first 20 m', () => {
  for (let along = 0; along <= 20; along += 0.25) for (const jitter of [-6, 0, 6]) {
    const t = nextTurn(START_ROUTE, START_CUM, along, undefined, undefined, undefined, START_YAW + (jitter * Math.PI) / 180)
    assert.equal(t?.dir, 'right', `along ${along} m, heading off ${jitter}°`)
    assert.ok(Math.abs(t.inM + along - 229.48) < 0.1, `the same turn, shorter each step: ${t.inM} at ${along}`)
  }
})
check('the header calls a turn under 500 ft while driving, else the street in general and its neighbourhood', () => {
  assert.ok(Math.abs(TURN_CALL_M - 152.4) < 1e-9)
  assert.deepEqual(gpsHeaderView({ street: 'x', hood: null, driving: true, turn: { dir: 'right', inM: 90 }, unit: 'mph' }), { kind: 'turn', dir: 'right', words: 'Turn Right', distance: '300 ft' })
  assert.equal(gpsHeaderView({ street: 'x', hood: null, driving: true, turn: { dir: 'uturn', inM: 40 }, unit: 'kmh' }).distance, '40 m')
  assert.equal(gpsHeaderView({ street: 'Valencia St', hood: 'Mission', driving: true, turn: { dir: 'left', inM: 200 }, unit: 'mph' }).kind, 'place', 'a turn 650 ft away is not called yet')
  assert.equal(gpsHeaderView({ street: 'Valencia St', hood: 'Mission', driving: false, turn: { dir: 'left', inM: 40 }, unit: 'mph' }).kind, 'place', 'on foot the header never calls turns')
  assert.deepEqual(gpsHeaderView({ street: 'Valencia St · 742 Valencia St', hood: 'Mission', driving: false, turn: null, unit: 'mph' }), { kind: 'place', words: 'Valencia St · Mission' })
  assert.equal(generalStreet('1450 Market St'), 'Market St')
  assert.equal(generalStreet('24th St · 3200 24th St'), '24th St', 'a numbered street keeps its number, the address goes')
  assert.equal(turnDistance(152, 'mph'), '500 ft')
  assert.deepEqual(gpsHeaderView({ street: '', hood: null, driving: false, turn: null, unit: 'mph' }), { kind: 'none' })
})

// A Tab tap holsters through pickTool(-1), which pops `fighting`, and a door or a hangout offers its key as it comes near:
// a mode that let go of W stopped whoever walked or ran (#1330, #1405).
check('a weapon drawn or put away, and a prompt that comes and goes, keep W held', () => {
  const globals = {
    addEventListener: () => {},
    document: { documentElement: { dataset: {} }, addEventListener: () => {}, hidden: false },
    navigator: { getGamepads: () => [] },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  }
  const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  try {
    for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true })
    const controls = input({ addEventListener: () => {} }, { storage: null })
    for (const [mode, keeps] of [
      [{ name: 'fighting' }, true], [{ name: 'door', key: () => false }, true], [{ name: 'car-entry', keepHeld: true }, true],
      [{ name: 'menu', solid: true }, false], [{ name: 'afoot', keepHeld: false }, false], [{ name: 'mounted', solid: true, keepHeld: true }, true],
    ]) {
      const says = JSON.stringify(mode)
      controls.hold('KeyW', true)
      const leave = controls.push(mode)
      assert.equal(controls.held('KeyW'), keeps, `W as ${says} comes`)
      controls.hold('KeyW', true)
      leave()
      assert.equal(controls.held('KeyW'), keeps, `W as ${says} goes`)
      controls.hold('KeyW', false)
    }
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k] }
  }
})

// ── 8. UI v1 Garage Respray Panel (#1334) & Car Podium Alignment (#1335) ──
// The shared Paint & Finish selector's catalog, state and Podium/Garage parity are held by test/podium-craft.mjs (#1359).
check('paint.ts exposes the 6 real finishes (Matte, zero Factory) and no freeform colour picker (#1334, #1335, #1359)', () => {
  assert.deepEqual(FINISHES.map(([, n]) => n), ['Gloss', 'Metallic', 'Pearl', 'Satin', 'Matte', 'Brushed'])
  assert.equal(FINISHES.some(([id, n]) => id === null || /factory/i.test(n)), false, 'Factory finish must be removed')

  for (const name of ['garage', 'podium', 'auto-store']) {
    const html = paintPickerHtml({ name, swatches: true })
    assert.doesNotMatch(html, /factory/i, `${name} paintPickerHtml still mentions Factory`)
    assert.doesNotMatch(html, /Custom Colour|paint-hsl|paint-hex|type="color"/, `${name} paintPickerHtml still has a freeform colour picker`)
    assert.match(html, /Paint &amp; Finish/)
    assert.match(html, /data-paint-family="rec"/)
    assert.match(html, /class="paint-key paint-reset"/, `${name} needs the RESET keycap that restores stock paint`)
    for (const [, fin] of FINISHES) assert.ok(html.includes(fin), `${name} missing finish ${fin}`)
  }

  const paintCss = paintPickerCss('#garage-card')
  assert.doesNotMatch(stripCssComments(paintCss), /cyan|#6ef7e6|110 247 230|92 242 224/i, 'shared paint picker CSS must use Vermilion, never cyan')
  assert.match(paintCss, /--vx-vermilion/)

  // Hex normalization & HSL round-trips (kept for saves and code that applies a hex).
  assert.equal(normalizeHex('#FF4F24'), '#ff4f24')
  assert.equal(normalizeHex('  22aaee '), '#22aaee')
  assert.equal(normalizeHex('#f42'), '#ff4422')
  assert.equal(normalizeHex('abc'), '#aabbcc')
  for (const bad of ['', '   ', '#12345', 'blue', '#zzzzzz', 'javascript:alert(1)']) {
    assert.equal(normalizeHex(bad), null, `expected invalid hex for ${JSON.stringify(bad)}`)
  }
  assert.equal(hslToHex(0, 100, 50), '#ff0000')
  assert.equal(hslToHex(240, 100, 50), '#0000ff')
  const [h, s, l] = hexToHsl('#ff4f24')
  assert.ok(h >= 10 && h <= 14 && s >= 95 && l >= 55 && l <= 59)
})

// (#1379 moved Spray to the left, as its mockups have it, and the stock reset's wording to the bay variant in paint.ts.)
check('Garage Respray Panel (#1334, #1379) uses v1 machined Vermilion chassis, Spray left / Drive out right, and safe mobile portrait & landscape layout', () => {
  const garageTs = read('../games/voxels-world/places/sf/garage-ui.ts')
  const css = stripCssComments(GARAGE_STYLE)
  assert.doesNotMatch(paintPickerHtml({ name: 'garage', bay: true }), /name="garage-finish"[^>]*>factory/i, 'Factory is the reset key, never a finish')
  assert.doesNotMatch(css, /cyan|#6ef7e6|110 247 230|92 242 224/i, 'garage-ui.ts must use Vermilion, never cyan')
  assert.match(garageTs, /card\.className\s*=\s*'vx-machined'/)
  assert.match(garageTs, /vx-bolt tl[\s\S]*vx-bolt tr[\s\S]*vx-bolt bl[\s\S]*vx-bolt br/)
  assert.match(garageTs, /class="garage-pinhole"/)
  // Footer action order: Spray [Enter] Vermilion primary left, Drive out [Esc] right.
  const outIdx = garageTs.indexOf('class="vx-hw-key out"')
  const sprayIdx = garageTs.indexOf('class="vx-hw-key spray"')
  assert.ok(sprayIdx > 0 && outIdx > sprayIdx, 'Spray [Enter] must sit left of Drive out [Esc]')
  assert.match(garageTs, /class="vx-hw-key spray"[^>]*data-vx-kind="main"/)
  // Safe-area & zero horizontal overflow/clipping rules on desktop, mobile portrait, and landscape.
  assert.match(css, /#garage-card\s*\{[^}]*overflow-x:\s*clip/)
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*#garage-card\s*\{[^}]*env\(safe-area-inset-left[^}]*env\(safe-area-inset-right[^}]*env\(safe-area-inset-bottom/)
  assert.match(css, /@media\s*\(max-height:\s*480px\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*#garage-card\s*\{/)
})

check('Car Podium (#1335) aligns with v1 machined Vermilion hardware, physical ON/OFF slide toggles, and non-overlapping mobile portrait & landscape header', () => {
  const podiumTs = read('page/podium-ui.ts')
  const css = stripCssComments(PODIUM_STYLE)
  assert.doesNotMatch(podiumTs, /paint-reset|Restore factory paint|Factory colour/i, 'podium-ui.ts must not expose Factory colour/reset')
  assert.doesNotMatch(css, /--vx-hw-cyan|#6ef7e6|110 247 230|92 242 224|#25b3a4|#74f9ea|#2bc2b2|#7efcf0/i, 'podium-ui.ts must replace legacy cyan with Vermilion')
  assert.doesNotMatch(podiumTs, /#6ef7e6|vx-oled cyan/i, 'podium rotary encoders and OLEDs must use Vermilion, never cyan')
  assert.match(podiumTs, /root\.className\s*=\s*'vx-machined'/)
  assert.match(podiumTs, /camRail\.className\s*=\s*'vx-machined sm'/)
  assert.match(podiumTs, /vx-bolt tl[\s\S]*vx-bolt tr[\s\S]*vx-bolt bl[\s\S]*vx-bolt br/)
  // Studio fixture rows keep the physical slide toggles; LAMPS & CAMERA uses metal toggle bats (#1359, podium-craft.mjs).
  assert.match(podiumTs, /class="vx-slide-toggle vx-hit-44/)
  assert.match(podiumTs, /class="vx-slide-toggle-paddle"><span class="vx-led-pip"><\/span><\/span>/)
  assert.match(podiumTs, /class="pod-toggle-state" data-off aria-hidden="true">OFF</)
  assert.match(podiumTs, /class="pod-toggle-state" data-on aria-hidden="true">ON</)
  assert.match(podiumTs, /class="vx-fader"><span class="vx-fader-thumb"/)
  // Mobile header non-overlap: Radio trigger and #podium-name share #podium-header flex row on <= 960px (portrait 390x844 & landscape 844x390).
  assert.match(css, /#podium-header\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*8px/)
  assert.match(css, /#podium-header\s*>\s*\[data-panel="radio-trigger"\]\.podium-radio\s*\{[^}]*position:\s*static\s*!important;[^}]*flex:\s*none/)
  assert.match(css, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*#podium-name\s*\{[^}]*position:\s*static/)
  assert.match(css, /@media\s*\(max-width:\s*960px\)\s*and\s*\(min-width:\s*641px\)[\s\S]*body:has\(#podium-panel:not\(\[hidden\]\)\)\s+#podium-header\s*\{[^}]*right:\s*calc\(var\(--podium-rail/)
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*body:has\(#podium-panel:not\(\[hidden\]\)\)\s+#podium-header\s*\{[^}]*right:\s*max\(12px/)
  assert.match(podiumTs, /header\.prepend\(radio\)/, 'podium-ui must adopt .podium-radio into #podium-header so Radio and 01/03 badge sit in one flex row')
})

// Live on the ROG Ally at 1280×720 (#1335): the car pane stretched to 291px inside a 260px rail, because a grid with no
// columns named takes its widest child's min-content (the open hex field's built-in 20 characters), and .scroll clips x.
// No browser runs here: these hold the rules that make that impossible and the arithmetic of what must fit.
check('Car Podium right rail cannot overflow sideways: every grid names shrinkable columns and the fixed parts fit (#1335)', () => {
  const css = PODIUM_STYLE.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }))
  const columns = new Map(), grids = new Set()
  for (const { sel, body } of rules) {
    const group = /^#podium-panel :is\(([^)]*)\)$/.exec(sel)
    const classes = group ? group[1].split(',').map((c) => c.trim()) : [/^#podium-panel (\.[\w-]+)$/.exec(sel)?.[1]].filter(Boolean)
    const cols = /grid-template-columns\s*:\s*([^;]+)/.exec(body)?.[1].trim()
    for (const c of classes) {
      if (/display\s*:\s*grid/.test(body)) grids.add(c)
      if (cols) columns.set(c, cols)
    }
  }
  for (const c of ['.pod-pane', '.sec', '.paint-section', '.paint-chips', '.finishes', '.switch-grid']) assert.ok(grids.has(c), `expected ${c} to be a grid in the rail`)
  for (const c of grids) {
    const cols = columns.get(c)
    assert.ok(cols, `#podium-panel ${c} is a grid with no grid-template-columns: its auto track grows past the rail`)
    // A bare `1fr` is minmax(auto, 1fr), which grows the same way.
    assert.doesNotMatch(cols.replace(/minmax\(\s*0\s*,[^)]*\)/g, ''), /\dfr\b/, `#podium-panel ${c} has a track that cannot shrink below its content: ${cols}`)
  }
  assert.match(css, /#podium-panel :is\(\.pod-pane, \.sec, \.paint-section\) > \*\s*\{[^}]*min-inline-size:\s*0;[^}]*max-inline-size:\s*100%/)

  const px = (re) => Number(re.exec(css)?.[1] ?? assert.fail(`no match for ${re}`))
  const panel = px(/#podium-panel\s*\{[^}]*inline-size:\s*min\((\d+)px/)
  const rail = panel - 2 * px(/#podium-panel > \.pod-inner\s*\{[^}]*padding:\s*\d+px (\d+)px/) - 2 * px(/#podium-panel \.scroll\s*\{[^}]*padding:\s*\d+px (\d+)px/)
  assert.equal(rail, 264, 'the Podium-01 rail (#1359)')
  // Six finishes: a 2×3 bank (the chip grid's arithmetic is in podium-craft.mjs).
  const finish = (rail - 2 * px(/#podium-panel \.finishes\s*\{[^}]*gap:\s*(\d+)px/)) / 3
  assert.ok(finish >= 64, `a finish tile is ${finish.toFixed(1)}px, too narrow for METALLIC`)
})

// Live at 390×844 (#1335): the touch Enter key (hud-enter.ts, `body > .vw-enter-key`, #2f5fd0) showed behind WHEEL and
// SEAT, and the kit's enamel-blue bevel showed behind Radio.
check('Car Podium hides every game-HUD key outside #over, and its Radio key has no blue kit bevel (#1335)', () => {
  const rule = /html\.workbench :is\(([^)]*)\)\s*\{\s*display:\s*none\s*!important/.exec(indexHtml)
  assert.ok(rule, 'index.html needs an html.workbench :is(…) { display: none !important } rule for the game keys outside #over')
  const hidden = rule[1].split(',').map((s) => s.trim())
  for (const sel of ['.vw-enter-key', '.vw-enter-hint', '#realm', '#drive-controls', '#recovery-prompt', '#lobby-tag']) assert.ok(hidden.includes(sel), `podium mode must hide ${sel}`)
  // The names are the ones the game gives those keys.
  assert.match(read('page/hud-enter.ts'), /className = 'vx-button drive vw-enter-key'/)
  assert.match(read('page/drive-touch.ts'), /id = 'drive-controls'/)
  assert.match(read('../games/voxels-world/places/sf/main/recovery.ts'), /id = 'recovery-prompt'/)
  assert.match(read('page/lobbies.ts'), /id = 'lobby-tag'/)
  assert.match(read('../games/voxels-world/places/sf/main.ts'), /classList\.add\('workbench'\)/)
  assert.match(PODIUM_STYLE, /\[data-panel="radio-trigger"\]\.podium-radio \.rt-trig:not\(\[data-vx-live\]\)::before\s*\{\s*border:\s*0/)
})

// Physical iPhone landscape trace (826×378, #1658 / #1924): when the car was damaged, `[data-panel="living"]`
// Repair (44×44 at right: var(--m-right), top: var(--m-top) + 52px / + 104px with a mission banner) and
// `[data-panel="stunts"]` occupied the exact same top-right slot (1936 px² and 1393 px² overlap).
check('landscape phone driving keeps [data-panel="stunts"] clear of [data-panel="living"] Repair and keeps #notices out of the top band (#1658, #1924)', () => {
  const playHudCss = stripCssComments(read('page/play-hud/play-hud.css'))
  const idxCss = stripCssComments(/<style>([\s\S]*?)<\/style>/.exec(indexHtml)?.[1] ?? '')
  // Extract the landscape stunts block in index.html.
  const stuntBlock = /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*landscape\)\s*\{([^}]*\[data-panel="stunts"\][\s\S]*?)\n\s*\}/.exec(idxCss)?.[1]
  assert.ok(stuntBlock, 'expected landscape coarse [data-panel="stunts"] media block in index.html')

  const num = (src, re, what) => {
    const m = re.exec(src)
    assert.ok(m, `missing ${what}`)
    return Number(m[1])
  }

  // Verify Repair's top-right anchor (44x44) and stunts' shift left of Repair both with and without a mission banner.
  const repairW = num(playHudCss, /html\[data-hud\]\.driving \[data-panel="living"\] \.drive-util \.vx-button\s*\{[^}]*inline-size:\s*(\d+)px/, 'drive-util button width')
  const repairNoMissionTop = 14 + num(playHudCss, /html\[data-hud\]\.driving \[data-panel="living"\] \.drive-util \[data-act="repair"\]\s*\{\s*top:\s*calc\(var\(--m-top\)\s*\+\s*(\d+)px\)/, 'landscape repair top')
  const repairMissionTop = 14 + num(idxCss, /html\[data-hud\]\.driving:has\([^\n]*\[data-panel="free-roam"\][^\n]*\)\s*\[data-panel="living"\] \.drive-util \[data-act="repair"\]\s*\{\s*top:\s*calc\(var\(--m-top\)\s*\+\s*(\d+)px\)/, 'landscape mission repair top')

  const stuntNoMissionTop = num(stuntBlock, /\[data-panel="stunts"\]\s*\{[^}]*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*(\d+)px\)/, 'landscape stunts top')
  const stuntMissionTop = num(stuntBlock, /html:has\([^\n]*\[data-panel="free-roam"\][^\n]*\)\s*\[data-panel="stunts"\]\s*\{\s*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*(\d+)px\)/, 'landscape mission stunts top')
  const stuntShiftLeft = num(stuntBlock, /html\[data-hud\]\.driving:has\(\[data-panel="living"\] \[data-act="repair"\]:not\(\[hidden\]\)\)\s*\[data-panel="stunts"\]\s*\{\s*right:\s*calc\(var\(--m-right[^\n]*\)\s*\+\s*(\d+)px\)/, 'landscape stunts shift left of repair')
  const stuntMaxW = num(stuntBlock, /\[data-panel="stunts"\]\s*\{[^}]*max-width:\s*min\((\d+)px/, 'landscape stunts max-width')
  const popScale = num(stuntBlock, /\[data-panel="stunts"\]\.pop\s*\{[^}]*transform:\s*scale\(([\d.]+)\);\s*transform-origin:\s*right center/, 'landscape stunts .pop right-anchored scale')

  assert.ok(stuntShiftLeft >= repairW + 6, `stunts shift (${stuntShiftLeft}px) must clear ${repairW}px Repair button with breathing room`)

  // Simulate 826×378 (zero insets and notched 47/21), 812×375 notched, and 667×375 (iPhone SE) to verify stunts clear both Repair and the tachometer.
  for (const [label, vw, safeL, safeR] of [['826x378 zero-inset', 826, 0, 0], ['826x378 notched', 826, 47, 47], ['812x375 notched', 812, 47, 47], ['667x375 zero-inset', 667, 0, 0]]) {
    const driveHudRight = safeL + 14 + 138 + 86
    const mRight = safeR + 14
    for (const [rowName, repTop, stTop] of [['no-mission', repairNoMissionTop, stuntNoMissionTop], ['mission', repairMissionTop, stuntMissionTop]]) {
      for (const scale of [1, popScale]) {
        const repair = { id: 'repair', left: vw - mRight - repairW, top: repTop, right: vw - mRight, bottom: repTop + repairW }
        const stW = stuntMaxW * scale
        const stRight = vw - mRight - stuntShiftLeft
        const stunts = { id: 'stunts', left: stRight - stW, top: stTop, right: stRight, bottom: stTop + 32 * scale }
        const driveHud = { id: 'drive-hud', left: safeL + 152, top: 14, right: driveHudRight, bottom: 100 }
        const overlaps = findOverlaps([repair, stunts, driveHud])
        assert.deepEqual(overlaps, [], `${label} ${rowName} scale=${scale}: unexpected overlap ${JSON.stringify(overlaps)}`)
      }
    }
  }

  // Landscape driving notices step to the bottom edge (overriding any inline hud.ts top unless the phone strip is open) while stunts are active/banked/busted.
  assert.match(idxCss, /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*html\.driving:not\(\.phone-open\):has\([^\n]*\[data-panel="stunts"\]:is\(\[data-state="active"\],\s*\[data-state="banked"\],\s*\[data-state="busted"\]\)[^\n]*\)\s*#notices\s*\{\s*top:\s*auto\s*!important;\s*bottom:\s*calc\(env\(safe-area-inset-bottom,\s*0px\)\s*\+\s*12px\)/)
})

check("the kit's CSS springs are the ones its voxels move by", () => {
  const css = readFileSync(new URL('../../../engine/kit/css/_kit.css', import.meta.url), 'utf8')
  for (const [name, spring] of Object.entries({ press: PRESS, release: RELEASE, slide: SLIDE, panel: PANEL })) {
    const { time, easing } = springCurve(spring)
    assert.ok(css.includes(`--vx-${name}-time: ${time}ms;`), `--vx-${name}-time is ${time}ms in motion.ts`)
    assert.ok(css.includes(`--vx-${name}-ease: ${easing};`), `--vx-${name}-ease is ${easing} in motion.ts`)
  }
})

if (failures.length) {
  console.error(`\n${failures.length} ui-gate check(s) failed`)
  process.exit(1)
}
console.log('\nevery ui-gate check passed')
