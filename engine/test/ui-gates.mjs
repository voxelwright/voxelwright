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
import { activeHudMode, computeCoverage, createEventQueue, DEFAULT_SHOOTER_PREFS, DEFAULT_UI_ACCESS, EXPERIMENTAL_TOOLS_KEY, findOverlaps, getHudMode, HUD_SLOTS, isWorstData, listHudModes, loadExperimentalTools, loadShooterPrefs, loadUiAccess, saveExperimentalTools, saveShooterPrefs, saveUiAccess, SHOOTER_PREFS_KEY, spreadToCrosshairGapPx, UI_ACCESS_PREF, WORST_DATA } from '../page/hud-shell.ts'
import { DEFAULT_MOUSE_PREFS, loadMousePrefs, MOUSE_PREFS_KEY, MOUSE_YAW_DEG, mouseDeltaRad, saveMousePrefs, zoomSensitivityScale } from '../page/input.ts'
import { PREFS } from '../page/save.ts'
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
  for (const k of ['vw.uiFinish', 'vw.keybinds.v1', 'vw.cuesRetired.v1', 'vw.uiAccess.v1', 'vw.mousePrefs.v1', 'vw.shooterPrefs.v1', 'vw.experimentalTools.v1']) {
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
  assert.equal(formatKeyCode('Digit7'), '7')
  assert.equal(formatKeyCode('ArrowLeft'), '←')
  assert.equal(formatKeyCode('ShiftLeft'), 'Shift')
  assert.equal(isValidBindCode('Escape'), false)
  assert.equal(isValidBindCode('MetaLeft'), false)
  assert.equal(isValidBindCode('KeyZ'), true)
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

  // Foot and drive scopes do not conflict.
  const cross = store.rebind('radio', 'KeyW')
  assert.equal(cross.ok, true)
  assert.equal(cross.swappedWith, undefined)
  assert.equal(store.codeOf('moveForward'), 'KeyW')

  // Persists across reload.
  const reloaded = createActions(storage)
  assert.equal(reloaded.codeOf('jump'), 'KeyC')
  assert.equal(reloaded.codeOf('crouch'), 'Space')
  assert.equal(reloaded.codeOf('radio'), 'KeyW')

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
  saveUiAccess({ scale: 1.9, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false }, s)
  assert.deepEqual(loadUiAccess(s), {
    scale: 1.35, vision: 'deuteranopia', captions: true, reducedMotion: true, reducedTransparency: true, clickSfx: false,
  })
  s.setItem(UI_ACCESS_PREF, '{"scale":"bad","vision":"alien"}')
  assert.deepEqual(loadUiAccess(s), DEFAULT_UI_ACCESS)
  assert.equal(isWorstData('?data=worst'), true)
  assert.equal(isWorstData('?data=ok'), false)
  assert.ok(WORST_DATA.localeUa.length > 20 && WORST_DATA.counts.large === 1284)
})

if (failures.length) {
  console.error(`\n${failures.length} ui-gate check(s) failed`)
  process.exit(1)
}
console.log('\nevery ui-gate check passed')
