// Automated UI craft, mobile-native, action-binding, and HUD-shell regression gates (#812).
// Turns known visual/UX defects (user-scalable=no, <16px text inputs causing iOS auto-zoom,
// global user-select:none, transition:all, non-interruptible keyframe pops, missing reduced
// transparency/contrast, overlapping boxes, coverage bloat) into fast, deterministic Node checks.
//
//   node test/ui-gates.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createActions, DEFAULT_ACTIONS, formatKeyCode, isValidBindCode, KEYBINDS_PREF, unregisteredDefaultLetters } from '../page/actions.ts'
import { activeHudMode, computeCoverage, createEventQueue, createHealthVisibility, DEFAULT_SHOW_SPEEDO, DEFAULT_SPEED_UNIT, EVENT_BANNER_SLOT, EVENT_BANNER_TONES, eventBannerView, HEALTH_LINGER_MS, HUD_PREFS_EVENT, renderEventBanner, healthVisible, HUD_EDGE_PX, hudEdgeScreenPx, loadShowSpeedo, loadSpeedUnit, saveShowSpeedo, saveSpeedUnit, SHOW_SPEEDO_KEY, SPEED_UNIT_KEY, speedInUnit, speedUnitLabel, DEFAULT_SHOOTER_PREFS, DEFAULT_UI_ACCESS, EXPERIMENTAL_DRIVER_CAM_KEY, EXPERIMENTAL_TOOLS_KEY, findOverlaps, getHudMode, HUD_SLOTS, isWorstData, listHudModes, loadExperimentalDriverCam, loadExperimentalTools, loadShooterPrefs, loadUiAccess, saveExperimentalDriverCam, saveExperimentalTools, saveShooterPrefs, saveUiAccess, SHOOTER_PREFS_KEY, spreadToCrosshairGapPx, UI_ACCESS_PREF, WORST_DATA } from '../page/hud-shell.ts'
import { DEFAULT_MOUSE_PREFS, input, loadMousePrefs, MOUSE_PREFS_KEY, MOUSE_YAW_DEG, mouseDeltaRad, saveMousePrefs, zoomSensitivityScale } from '../page/input.ts'
import { PREFS } from '../page/save.ts'
import { FINISHES, SWATCHES, colourHex, hexToHsl, hslToHex, normalizeHex, paintPicker, paintPickerCss, paintPickerHtml } from '../page/paint.ts'
import { GARAGE_STYLE } from '../page/garage-ui.ts'
import { PODIUM_STYLE } from '../page/podium-ui.ts'
import { FISTS_SLOT, handleWheelKey, slotGroups, WEAPON_SLOTS, weaponSlotOf } from '../page/play-hud.ts'
import { WHEEL_TIME_SCALE, wheelTimeScale } from '../page/radial.ts'
import { generalStreet, gpsHeaderView, nextTurn, TURN_CALL_M, turnDistance } from '../page/hud-shell.ts'
import { here } from './kit.mjs'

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

check('index.html allows pinch-zoom (no user-scalable=no) and resizes with virtual keyboard', () => {
  const vp = /<meta\s+name="viewport"\s+content="([^"]+)"/i.exec(indexHtml)
  assert.ok(vp, 'viewport meta missing')
  assert.doesNotMatch(vp[1], /user-scalable\s*=\s*(no|0)/i, 'user-scalable=no blocks accessibility zoom')
  assert.doesNotMatch(vp[1], /maximum-scale\s*=\s*1(\.0+)?\b/i, 'maximum-scale=1 blocks zoom')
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
  const fbPx = ruleFontPx(fbTs, /input\.fb-text\s*\{([^}]+)\}/)
  assert.ok(fbPx >= 16, `input.fb-text font is ${fbPx}px`)

  const dsTs = read('page/delivery-ui.ts')
  const dsPx = ruleFontPx(dsTs, /\.ds-chat-input\s*\{([^}]+)\}/)
  assert.ok(dsPx >= 16, `.ds-chat-input font is ${dsPx}px`)

  const mmTs = read('page/minimap.ts')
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
  'page/garage-ui.ts',
  'page/paint.ts',
  'page/auto-store-ui.ts',
  'page/realm-ui.ts',
  'page/podium-ui.ts',
  'page/phone.ts',
  'page/delivery-ui.ts',
  'page/summon.ts',
  'page/radio-ui.ts',
  'page/carplay.ts',
  'page/minimap.ts',
  'page/map-search.ts',
  'page/police-ui.ts',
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
  const ph = read('page/play-hud.ts')
  assert.match(ph, /#realm \.float\s*\{[^}]*background:\s*transparent\s*!important/)
  assert.match(ph, /\.gimbal-ring \.gr-outer\s*\{[^}]*fill:\s*none\s*!important/)
})

check('Settings console matches e.code === Escape, yields to Phone OS, hides .fold when open, and respects safe-area insets', () => {
  const rui = read('page/realm-ui.ts')
  assert.match(rui, /e\.key\s*===\s*'Escape'\s*\|\|\s*e\.code\s*===\s*'Escape'/)
  assert.match(rui, /if\s*\(!panel\.hidden\s*&&\s*html\.classList\.contains\('phone-open'\)\)/)
  assert.match(rui, /html:not\(\.first\)\s+#realm\.open\s*>\s*\.fold\s*\{[^}]*pointer-events:\s*none/)
  assert.match(rui, /#realm\s*>\s*#realm-sky\.sky\s*\{[^}]*env\(safe-area-inset-left,\s*0px\)[^}]*env\(safe-area-inset-right,\s*0px\)/)
  assert.match(rui, /#realm\s*>\s*#realm-sky\.sky\s*\{[^}]*env\(safe-area-inset-top,\s*0px\)[^}]*env\(safe-area-inset-bottom,\s*0px\)/)
  assert.doesNotMatch(rui, /max-block-size:\s*calc\(100dvh\s*-\s*\d+px\)/)
  assert.match(rui, /<div class="esc-field esc-experimental">[\s\S]*?<h2>Experimental<\/h2>[\s\S]*?acc-experimental-tools[\s\S]*?acc-experimental-driver-cam/)
  const lw = read('page/main/living-wiring.ts')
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
  for (const k of ['vw.uiFinish', 'vw.keybinds.v1', 'vw.cuesRetired.v1', 'vw.uiAccess.v1', 'vw.mousePrefs.v1', 'vw.shooterPrefs.v1', 'vw.experimentalTools.v1', 'vw.experimentalDriverCam.v1']) {
    assert.ok(Object.hasOwn(PREFS, k), `PREFS missing ${k}`)
  }
  const playHudTs = read('page/play-hud.ts')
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

  // `both` scope conflicts and swaps with `drive` (moveForward vs headlights).
  const bothSwap = store.rebind('moveForward', 'KeyL')
  assert.deepEqual(bothSwap, { ok: true, swappedWith: 'headlights' })
  assert.equal(store.codeOf('moveForward'), 'KeyL')
  assert.equal(store.codeOf('headlights'), 'KeyW')
  store.reset('moveForward')
  store.reset('headlights')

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
  store.registerDynamic({ id: 'driveNitro', label: 'Drive nitro', defaultCode: 'KeyJ', scope: 'drive' })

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
  const cross = store.rebindDynamic('flyMode', 'KeyJ')
  assert.deepEqual(cross, { ok: true })
  assert.equal(cross.swappedWith, undefined)
  assert.equal(store.dynamicCodeOf('flyMode'), 'KeyJ')
  assert.equal(store.dynamicCodeOf('driveNitro'), 'KeyJ')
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
  assert.deepEqual(loadUiAccess(s), DEFAULT_UI_ACCESS)
  saveUiAccess({ scale: 1.9, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false, frame16x9: true }, s)
  assert.deepEqual(loadUiAccess(s), {
    scale: 1.35, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false, frame16x9: true,
  })
  s.setItem(UI_ACCESS_PREF, '{"scale":"bad","vision":"alien"}')
  assert.deepEqual(loadUiAccess(s), DEFAULT_UI_ACCESS)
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

check('contextual health bar: hidden at full rest, shown on damage and below full, hides 10 s after the last reason', () => {
  assert.equal(HEALTH_LINGER_MS, 10_000)
  assert.equal(healthVisible(1, Number.POSITIVE_INFINITY), false)
  assert.equal(healthVisible(0.5, Number.POSITIVE_INFINITY), true)
  assert.equal(healthVisible(1, 9_999), true)
  assert.equal(healthVisible(1, 10_000), false)
  const hv = createHealthVisibility()
  assert.equal(hv.update(100, 100, 0), false, 'full health at rest is hidden')
  assert.equal(hv.update(100, 100, 5_000), false)
  assert.equal(hv.update(80, 100, 6_000), true, 'a hit shows it')
  assert.equal(hv.update(90, 100, 12_000), true, 'still below full: stays')
  assert.equal(hv.update(100, 100, 20_000), true, 'back to full: lingers')
  assert.equal(hv.update(100, 100, 29_999), true)
  assert.equal(hv.update(100, 100, 30_001), false, '10 s after the last reason it hides')
  hv.hurt(40_000)
  assert.equal(hv.update(100, 100, 40_001), true, 'a hit that took no health still shows it')
  assert.equal(hv.update(100, 100, 50_001), false)
  assert.equal(hv.update(Number.NaN, 100, 60_000), false, 'bad data never pins it on')
  assert.equal(hv.update(100, 0, 60_000), false)
  assert.equal(hv.update(0, 100, 61_000), true, 'dead is below full')
  hv.reset()
  assert.equal(hv.update(100, 100, 61_001), false, 'reset (respawn) hides it')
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

const ROSTER = ['6.7 Pistol', 'Deagle .50', 'Mac-10', 'AK47', 'AWP', 'Lightsaber', 'Rocket', 'Laser', 'Charge', 'Big charge', 'Fireball', 'Cleave', 'Torch']
check('the wheel has eight slots in order from twelve o\'clock, fists fifth', () => {
  assert.deepEqual([...WEAPON_SLOTS], ['Longarm I', 'Longarm II', 'Sidearm I', 'Sidearm II', 'Fists', 'Melee', 'Throw', 'Fun'])
  assert.equal(WEAPON_SLOTS[FISTS_SLOT], 'Fists')
})
check('every weapon in the roster has a slot, and the slots read as their names say', () => {
  const at = (name) => WEAPON_SLOTS[weaponSlotOf(name)]
  assert.equal(at('AK47'), 'Longarm I')
  assert.equal(at('AWP'), 'Longarm II')
  assert.equal(at('6.7 Pistol'), 'Sidearm I')
  assert.equal(at('Deagle .50'), 'Sidearm I')
  assert.equal(at('Mac-10'), 'Sidearm II')
  assert.equal(at('Lightsaber'), 'Melee')
  assert.equal(at('Charge'), 'Throw')
  assert.equal(at('Fireball'), 'Fun')
  assert.equal(at('Something new'), 'Fun', 'an unknown tool lands in Fun, never nowhere')
  const groups = slotGroups(ROSTER)
  assert.equal(groups.length, 8)
  assert.deepEqual(groups[FISTS_SLOT], [-1], 'fists are the holster, tool -1')
  assert.equal(groups.flat().filter((i) => i >= 0).length, ROSTER.length, 'every tool sits in exactly one slot')
  assert.deepEqual(slotGroups(ROSTER, (i) => ROSTER[i] !== 'Torch').flat().includes(ROSTER.indexOf('Torch')), false, 'a tool not allowed is left out')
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
  const spells = read('page/main/combat-spells.ts')
  assert.match(spells, /const wheelPace = \(\) => wheelTimeScale\(\{ open: Boolean\(getPlayedHud\(\)\?\.choosing\), shared: far !== null, dead: deps\.isPlayerDead\?\.\(\) \}\)/, 'the wheel is told of a death')
  assert.match(spells, /const worldPace = \(\) => \(isMenuPaused\(\) \? 0 : [^\n]*\* wheelPace\(\)\)/)
  assert.match(read('page/main/tier2.ts'), /isPlayerDead: \(\) => playerHealth\.health === 0/)
  assert.match(read('page/main/tier2.ts'), /new PlayerHealth\(\(death\) => \{[^}]*playedHud\?\.choose\(false\)[^}]*recovery\?\.onDeath\(death\)/, 'death closes the wheel')
  const play = read('page/play-hud.ts')
  assert.match(play, /addEventListener\('blur', \(\) => \{[^\n]*\bif \(open\) choose\(false\) \}\)/, 'window blur closes the wheel, whatever else holds')
  assert.match(play, /visibilitychange[^\n]*choose\(false\)/, 'a hidden tab closes the wheel')
  assert.match(play, /if \(open && !o\.input\.live\('choosing'\)\) choose\(false\)/, 'a pause or menu over the wheel closes it')
})
check('every clock stepSpells keeps slows with the wheel too (rewind\'s is the folk\'s and the ragdolls\')', () => {
  const spells = read('page/main/combat-spells.ts')
  assert.match(spells, /rewind\.record\(dt \* tempo\.rate \* rate \* wheelPace\(\),/)
  assert.match(spells, /const simStep = dt \* tempo\.rate \* rate \* wheelPace\(\)/)
})
check('the wheel offers the Wand only with experimental tools on, Fists is no wand without one, and a pad\'s d-pad goes through a slot', () => {
  const play = read('page/play-hud.ts')
  assert.match(play, /slotGroups\(choices, \(i\) => experimentalEnabled \|\| !EXPERIMENTAL_TOOLS\.has\(choices\[i\]\)\)/)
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
  const play = read('page/play-hud.ts')
  assert.match(play, /name:\s*'choosing'[\s\S]*?key:\s*\(code,\s*e\)\s*=>\s*handleWheelKey\(code,\s*e,/)
  const rui = read('page/realm-ui.ts')
  assert.match(rui, /\(e\.key === 'Escape' \|\| e\.code === 'Escape'\) && !e\.repeat && !e\.defaultPrevented/)
})
check('the street line over the map goes only while the map and its header are up', () => {
  assert.match(stripCssComments(read('page/minimap.ts')), /html\.mm-headed[^{]*:has\(#minimap:not\(\[hidden\]\)\) #where > :first-child \{ opacity: 0/)
})
check('the weapon pod has no [TAB] key and no ACC readout, and hides when holstered', () => {
  const play = read('page/play-hud.ts')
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
  const police = read('page/police-ui.ts')
  assert.match(police, /import \{ createHealthVisibility \} from '\.\/hud-shell\.ts'/)
  assert.match(police, /healthShown\.hurt\(now\)/)
  assert.match(police, /v\.showHealth && healthShown\.update\(snap\.health, snap\.maxHealth, now\)/)
  assert.doesNotMatch(stripCssComments(read('page/minimap.ts')), /ph-health/, 'nothing lifts the minimap for a health bar that is no longer under it')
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

// A Tab tap holsters through pickTool(-1), which pops `fighting`: a mode without keepHeld lets go of W mid-walk (#1330).
check('drawing and holstering a weapon keeps W held', () => {
  // The mode is a local of tools-api, so its flag is read from the source and given to a real input().
  const fighting = /const fighting: Mode = \{([\s\S]*?)\n {2}\}/.exec(read('page/main/tools-api.ts'))?.[1]
  assert.ok(fighting, 'the fighting mode is in tools-api.ts')
  const keepHeld = /^ {4}keepHeld: true,/m.test(fighting)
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
    controls.hold('KeyW', true)
    const holster = controls.push({ name: 'fighting', keepHeld })
    assert.ok(controls.held('KeyW'), 'W is let go as the weapon is drawn')
    holster()
    assert.ok(controls.held('KeyW'), 'W is let go as the weapon is put away')
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k] }
  }
})

// ── 8. UI v1 Garage Respray Panel (#1334) & Car Podium Alignment (#1335) ──
/** Minimal interactive DOM harness for headless `paintPicker()` parity testing (no browser required). */
function mockPaintDom(name) {
  const mkNode = (tag) => {
    const attrs = new Map()
    const props = new Map()
    return {
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      hidden: false,
      textContent: '',
      dataset: {},
      style: {
        setProperty: (k, v) => props.set(k, String(v)),
        getPropertyValue: (k) => props.get(k) ?? '',
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      focus() {},
      onclick: null,
      oninput: null,
      onchange: null,
    }
  }
  const label = mkNode('span')
  const customBtn = mkNode('button')
  const customChip = mkNode('span')
  const customHexBadge = mkNode('span')
  const drawer = mkNode('div')
  drawer.hidden = true
  const preview = mkNode('span')
  const hexInput = mkNode('input')
  hexInput.value = '#ff4f24'
  const hexErr = mkNode('p')
  hexErr.hidden = true
  const sliderH = mkNode('input'); sliderH.value = '12'
  const sliderS = mkNode('input'); sliderS.value = '100'
  const sliderL = mkNode('input'); sliderL.value = '57'
  const outH = mkNode('output')
  const outS = mkNode('output')
  const outL = mkNode('output')
  const swatches = SWATCHES.map(([sName, c]) => {
    const el = mkNode('input')
    el.value = colourHex(c)
    el.setAttribute('aria-label', sName)
    return el
  })
  const finishes = FINISHES.map(([id, fName]) => {
    const el = mkNode('input')
    el.value = String(id)
    el.setAttribute('aria-label', fName)
    return el
  })
  const bySel = {
    '.paint-name': label,
    '.paint-custom-btn': customBtn,
    '.paint-custom-chip': customChip,
    '.paint-custom-hex': customHexBadge,
    '.paint-custom-drawer': drawer,
    '.paint-custom-preview': preview,
    'input.paint-hex': hexInput,
    '.paint-hex-err': hexErr,
    '.hsl-h': sliderH,
    '.hsl-s': sliderS,
    '.hsl-l': sliderL,
    '.hsl-h-val': outH,
    '.hsl-s-val': outS,
    '.hsl-l-val': outL,
  }
  const root = {
    querySelector: (sel) => bySel[sel] ?? null,
    querySelectorAll: (sel) => {
      if (sel === `input[name="${name}-colour"]`) return swatches
      if (sel === `input[name="${name}-finish"]`) return finishes
      return []
    },
  }
  return { root, label, customBtn, customChip, customHexBadge, drawer, preview, hexInput, hexErr, sliderH, sliderS, sliderL, outH, outS, outL, swatches, finishes }
}

check('paint.ts exposes only 5 real physical finishes (zero Factory) and Custom Colour hex/HSL picker >= 16px (#1334, #1335)', () => {
  assert.deepEqual(FINISHES.map(([, n]) => n), ['Gloss', 'Metallic', 'Pearl', 'Satin', 'Brushed'])
  assert.equal(FINISHES.some(([id, n]) => id === null || /factory/i.test(n)), false, 'Factory finish must be removed')
  assert.equal(SWATCHES.length, 14, '2 rows of 7 vertical domed paint-sample pills')

  for (const name of ['garage', 'podium', 'auto-store']) {
    const html = paintPickerHtml({ name, swatches: true })
    assert.doesNotMatch(html, /factory/i, `${name} paintPickerHtml still mentions Factory`)
    assert.doesNotMatch(html, /paint-reset/i, `${name} paintPickerHtml still has legacy paint-reset button`)
    assert.match(html, /Custom Colour/)
    assert.match(html, /class="vx-hw-key paint-custom-btn"/)
    assert.match(html, /class="paint-hex"/)
    assert.match(html, /class="paint-hsl-slider hsl-h"/)
    assert.match(html, /class="paint-hsl-slider hsl-s"/)
    assert.match(html, /class="paint-hsl-slider hsl-l"/)
    for (const [, fin] of FINISHES) assert.ok(html.includes(fin), `${name} missing finish ${fin}`)
  }

  // Custom hex input must be >= 16px unconditionally to prevent iOS Safari zoom.
  const paintCss = paintPickerCss('#garage-card')
  const hexPx = ruleFontPx(paintCss, /#garage-card\s+input\.paint-hex\s*\{([^}]+)\}/)
  assert.ok(hexPx >= 16, `input.paint-hex font is ${hexPx}px (< 16px triggers iOS zoom)`)
  assert.doesNotMatch(stripCssComments(paintCss), /cyan|#6ef7e6|110 247 230|92 242 224/i, 'shared paint picker CSS must use Vermilion, never cyan')
  assert.match(paintCss, /--vx-vermilion/)

  // Hex normalization & HSL round-trips.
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

check('shared paintPicker maintains exact DOM & state parity across Garage and Car Podium (swatches, Custom Colour hex & HSL, finishes)', () => {
  for (const surface of ['garage', 'podium']) {
    const dom = mockPaintDom(surface)
    const events = []
    const handle = paintPicker(dom.root, surface, (c) => events.push(c))

    assert.equal(handle.colour, '')
    assert.equal(handle.finish, null)
    assert.equal(handle.customOpen, false)
    assert.equal(dom.drawer.hidden, true)
    assert.equal(dom.label.textContent, 'Current coat')

    // 1. Clicking a curated swatch live-previews immediately and clears custom-active state.
    dom.swatches[10].checked = true
    dom.swatches[10].onchange()
    assert.equal(handle.colour, dom.swatches[10].value)
    assert.equal(dom.customBtn.getAttribute('data-active'), 'false')
    assert.equal(events.at(-1)?.colour, dom.swatches[10].value)

    // 2. Opening Custom Colour drawer and typing an invalid hex sets aria-invalid without firing a change.
    dom.customBtn.onclick()
    assert.equal(handle.customOpen, true)
    assert.equal(dom.drawer.hidden, false)
    assert.equal(dom.customBtn.getAttribute('aria-expanded'), 'true')
    const countBeforeBad = events.length
    assert.equal(handle.applyHex('not-a-hex'), null)
    assert.equal(dom.hexInput.getAttribute('aria-invalid'), 'true')
    assert.equal(dom.hexErr.hidden, false)
    assert.equal(events.length, countBeforeBad, 'invalid hex must not emit a paint change')

    // 3. Valid custom hex normalizes, clears error, unchecks swatches, marks Custom active, and emits live preview.
    assert.equal(handle.applyHex('  #12AB89 '), '#12ab89')
    assert.equal(handle.colour, '#12ab89')
    assert.equal(dom.hexInput.getAttribute('aria-invalid'), null)
    assert.equal(dom.hexErr.hidden, true)
    assert.equal(dom.customBtn.getAttribute('data-active'), 'true')
    assert.equal(dom.customHexBadge.textContent, '#12AB89')
    assert.equal(dom.label.textContent, 'Custom · #12AB89')
    assert.equal(dom.swatches.some((s) => s.checked), false)
    assert.equal(events.at(-1)?.colour, '#12ab89')

    // 4. Dragging HSL sliders live-previews immediately in real time.
    dom.sliderH.value = '210'
    dom.sliderS.value = '80'
    dom.sliderL.value = '50'
    dom.sliderH.oninput()
    assert.equal(handle.colour, hslToHex(210, 80, 50))
    assert.equal(dom.outH.textContent, '210°')
    assert.equal(events.at(-1)?.colour, hslToHex(210, 80, 50))

    // 5. Picking a real finish emits its OEM material id (0..4) while keeping the picked colour.
    dom.finishes[1].checked = true
    dom.finishes[1].onchange()
    assert.equal(handle.finish, FINISHES[1][0])
    assert.equal(events.at(-1)?.finish, FINISHES[1][0])
  }
})

check('Garage Respray Panel (#1334) uses v1 machined Vermilion chassis, Spray right / Drive out left, and safe mobile portrait & landscape layout', () => {
  const garageTs = read('page/garage-ui.ts')
  const css = stripCssComments(GARAGE_STYLE)
  assert.doesNotMatch(garageTs, /factory/i, 'garage-ui.ts must not mention Factory')
  assert.doesNotMatch(css, /cyan|#6ef7e6|110 247 230|92 242 224/i, 'garage-ui.ts must use Vermilion, never cyan')
  assert.match(garageTs, /card\.className\s*=\s*'vx-machined'/)
  assert.match(garageTs, /vx-bolt tl[\s\S]*vx-bolt tr[\s\S]*vx-bolt bl[\s\S]*vx-bolt br/)
  assert.match(garageTs, /class="garage-led-bar"/)
  // Footer action order: Drive out [Esc] left, Spray [Enter] Vermilion primary right.
  const outIdx = garageTs.indexOf('class="vx-hw-key out"')
  const sprayIdx = garageTs.indexOf('class="vx-hw-key spray"')
  assert.ok(outIdx > 0 && sprayIdx > outIdx, 'Drive out [Esc] must sit left of Spray [Enter]')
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
  // Physical ON/OFF slide toggles & backlit Vermilion faders.
  assert.match(podiumTs, /class="vx-slide-toggle vx-hit-44/)
  assert.match(podiumTs, /class="vx-slide-toggle-paddle"><span class="vx-led-pip"><\/span><\/span>/)
  assert.match(podiumTs, /vx-slide-toggle-label"\s+data-off>OFF</)
  assert.match(podiumTs, /vx-slide-toggle-label"\s+data-on>ON</)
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
  for (const c of ['.pod-pane', '.sec', '.paint-section', '.paint-swatches', '.paint-custom-drawer', '.finishes', '.switch-grid']) assert.ok(grids.has(c), `expected ${c} to be a grid in the rail`)
  for (const c of grids) {
    const cols = columns.get(c)
    assert.ok(cols, `#podium-panel ${c} is a grid with no grid-template-columns: its auto track grows past the rail`)
    // A bare `1fr` is minmax(auto, 1fr), which grows the same way.
    assert.doesNotMatch(cols.replace(/minmax\(\s*0\s*,[^)]*\)/g, ''), /\dfr\b/, `#podium-panel ${c} has a track that cannot shrink below its content: ${cols}`)
  }
  assert.match(css, /#podium-panel input\.paint-hex\s*\{[^}]*inline-size:\s*0\s*;/, 'the hex field must not bring its built-in width into the rail')
  assert.match(css, /#podium-panel :is\(\.pod-pane, \.sec, \.paint-section, \.paint-custom-drawer\) > \*\s*\{[^}]*min-inline-size:\s*0;[^}]*max-inline-size:\s*100%/)

  const px = (re) => Number(re.exec(css)?.[1] ?? assert.fail(`no match for ${re}`))
  const panel = px(/#podium-panel\s*\{[^}]*inline-size:\s*min\((\d+)px/)
  const rail = panel - 2 * px(/#podium-panel > \.pod-inner\s*\{[^}]*padding:\s*\d+px (\d+)px/) - 2 * px(/#podium-panel \.scroll\s*\{[^}]*padding:\s*\d+px (\d+)px/)
  assert.equal(rail, 260, 'the rail the live measurement was taken in')
  const swatch = (rail - 2 * px(/#podium-panel \.paint-swatches\s*\{ gap: \d+px; padding: (\d+)px/) - 6 * px(/#podium-panel \.paint-swatches\s*\{ gap: (\d+)px/)) / 7
  assert.ok(swatch >= 24, `7 swatches across ${rail}px leave ${swatch.toFixed(1)}px each`)
  // Five finishes: three across, then two.
  const finish = (rail - 2 * px(/#podium-panel \.finishes\s*\{[^}]*gap:\s*(\d+)px/)) / 3
  assert.ok(finish >= 64, `a finish tile is ${finish.toFixed(1)}px, too narrow for METALLIC`)
  const hexRoom = rail - 2 * px(/#podium-panel \.paint-custom-drawer\s*\{[^}]*padding:\s*(\d+)px/) - px(/#podium-panel \.paint-custom-preview\s*\{[^}]*inline-size:\s*(\d+)px/) - px(/#podium-panel \.paint-hex-row\s*\{[^}]*gap:\s*(\d+)px/)
  assert.ok(hexRoom >= 112, `the hex field gets ${hexRoom}px, too narrow for #FF4F24 at 16px`)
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
  assert.match(read('page/main/recovery.ts'), /id = 'recovery-prompt'/)
  assert.match(read('page/lobbies.ts'), /id = 'lobby-tag'/)
  assert.match(read('page/main.ts'), /classList\.add\('workbench'\)/)
  assert.match(PODIUM_STYLE, /\[data-panel="radio-trigger"\]\.podium-radio \.rt-trig:not\(\[data-vx-live\]\)::before\s*\{\s*border:\s*0/)
})

if (failures.length) {
  console.error(`\n${failures.length} ui-gate check(s) failed`)
  process.exit(1)
}
console.log('\nevery ui-gate check passed')
