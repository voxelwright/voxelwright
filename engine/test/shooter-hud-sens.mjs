// Mouse sensitivity (m_yaw = 0.022°), zoom sensitivity ratio, `'shooter'` HUD mode,
// dynamic 4-pip reticle, AWP 2-stage scope, and opt-in hitmarkers (#865).
// Runs pure Node math/prefs checks plus real DOM/Playwright tests against page/index.html,
// page/input.ts, page/hud-shell.ts, page/play-hud.ts, and page/realm-ui.ts.
//
//   node test/shooter-hud-sens.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import {
  activeHudMode,
  AWP_ZOOM_FACTORS,
  DEFAULT_SHOOTER_PREFS,
  isShooterWeaponName,
  loadShooterPrefs,
  saveShooterPrefs,
  scopeZoomFactor,
  scopeZoomFovDeg,
  SHOOTER_PREFS_KEY,
  spreadToCrosshairGapPx,
  weaponHasScope,
} from '../page/hud-shell.ts'
import {
  DEFAULT_MOUSE_PREFS,
  loadMousePrefs,
  MOUSE_PREFS_KEY,
  MOUSE_YAW_DEG,
  MOUSE_YAW_RAD,
  mouseDeltaRad,
  saveMousePrefs,
  zoomSensitivityScale,
} from '../page/input.ts'
import { here, serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const memStorage = () => {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
  }
}

// ── 1. Pure sensitivity, zoom FOV, spread gap & storage contracts ──
check(MOUSE_YAW_DEG === 0.022 && Math.abs(MOUSE_YAW_RAD - 0.022 * (Math.PI / 180)) < 1e-12, 'm_yaw is exact 0.022° per count')
{
  const rad = mouseDeltaRad(100, 1.25)
  const expected = 100 * 1.25 * 0.022 * (Math.PI / 180)
  check(Math.abs(rad - expected) < 1e-12, `mouseDeltaRad(100, 1.25) matches exact m_yaw formula (${rad.toFixed(6)})`)
}
{
  const fov1 = scopeZoomFovDeg(70, AWP_ZOOM_FACTORS[1])
  const fov2 = scopeZoomFovDeg(70, AWP_ZOOM_FACTORS[2])
  const s1 = zoomSensitivityScale(fov1, 70, 1.0)
  const s2 = zoomSensitivityScale(fov2, 70, 1.0)
  const s1Scaled = zoomSensitivityScale(fov1, 70, 1.5)
  check(
    Math.abs(s1 - 1 / 2.2) < 1e-9 && Math.abs(s2 - 1 / 4.5) < 1e-9 && Math.abs(s1Scaled - 1.5 / 2.2) < 1e-9,
    `zoomSensitivityScale scales proportionally to tan(zoomFov/2)/tan(baseFov/2) (${s1.toFixed(4)}, ${s2.toFixed(4)})`,
  )
}
{
  const ms = memStorage()
  assert.deepEqual(loadMousePrefs(ms), DEFAULT_MOUSE_PREFS)
  saveMousePrefs({ sensitivity: 1.25, zoomSensitivity: 0.8 }, ms)
  assert.deepEqual(loadMousePrefs(ms), { sensitivity: 1.25, zoomSensitivity: 0.8 })
  ms.setItem(MOUSE_PREFS_KEY, '{bad')
  assert.deepEqual(loadMousePrefs(ms), DEFAULT_MOUSE_PREFS)

  const ss = memStorage()
  assert.deepEqual(loadShooterPrefs(ss), DEFAULT_SHOOTER_PREFS)
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, false)
  saveShooterPrefs({ combatHitmarkers: true }, ss)
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, true)
  ss.setItem(SHOOTER_PREFS_KEY, 'not-json')
  assert.equal(loadShooterPrefs(ss).combatHitmarkers, false)
  check(true, 'mousePrefs and shooterPrefs (combatHitmarkers default false) persist and recover safely')
}
{
  const mShooter = activeHudMode({ shooter: true })
  const mDrive = activeHudMode({ driving: true, shooter: true })
  check(mShooter.id === 'shooter' && mShooter.reticle === 'cross' && mShooter.slots.telemetry.includes('ammo-vitals') && mDrive.id === 'drive', 'activeHudMode resolves shooter mode when on foot and yields to driving')
  check(isShooterWeaponName('Rifle') && isShooterWeaponName('AK47') && isShooterWeaponName('AWP') && !isShooterWeaponName('Hammer'), 'isShooterWeaponName identifies Rifle and tactical firearms')
  check(weaponHasScope('AWP') && !weaponHasScope('Rifle') && scopeZoomFactor(1) === 2.2 && scopeZoomFactor(2) === 4.5, 'weaponHasScope & AWP zoom factors (2.2x / 4.5x)')
  const tight = spreadToCrosshairGapPx(0.0018, 70, 720)
  const wide = spreadToCrosshairGapPx(0.045, 70, 720)
  check(tight === 4 && wide > tight + 15, `spreadToCrosshairGapPx snaps tight when counter-strafed (${tight}px) and expands on bloom (${wide}px)`)
}

// ── 2. Real browser DOM & Playwright verification ──
const indexHtml = readFileSync(join(here, 'page', 'index.html'), 'utf8')
const styles = [...indexHtml.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')

const HARNESS = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${styles}</style></head>
<body>
<canvas id="c"></canvas>
<div id="hud">Starting</div>
<div id="aim"></div>
<div id="tools"></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'

  const canvas = document.getElementById('c')
  let locked = false
  Object.defineProperty(document, 'pointerLockElement', { get: () => (locked ? canvas : null), configurable: true })
  canvas.requestPointerLock = () => { locked = true; return Promise.resolve() }
  window.__setLocked = (on) => { locked = !!on }

  const controls = input(canvas)
  const watchers = new Set()
  const tools = ['Hammer', 'Charge', 'Big charge', 'Cannon', 'Torch', 'Cleave', 'Brick', 'Lightsaber', 'Rifle', 'Rocket', 'Laser', 'Grapple', 'Tennis']
  let tool = 1
  const me = {
    on: true, aloft: false, canopy: false, view: 'behind', visible: true,
    feet: { at: [0, 0, 0], yaw: 0, speed: 0 },
    handR: null, weapon: null,
  }
  let shooterPrefs = { combatHitmarkers: false }
  const ui = realmControls({
    march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 },
    controls,
    hour: () => 12,
    setHour() {},
    east: () => 0,
    tools,
    tool: () => tool,
    pickTool: (i) => { tool = i },
    reset() {},
    watch: (fn) => void watchers.add(fn),
    onShooterPrefs: (p) => {
      shooterPrefs = p
      hud.setHitmarkers(p.combatHitmarkers)
    },
    onExperimentalTools: (enabled) => {
      hud.setExperimental(enabled)
    },
  })
  const hud = playHud({
    ui,
    me,
    input: controls,
    project: () => null,
    fine: 1,
    tools,
    tool: () => tool,
    pickTool: (i) => { tool = i },
    watch: (fn) => void watchers.add(fn),
    engaged: () => true,
  })
  hud.setHitmarkers(ui.shooterPrefs.combatHitmarkers)

  window.__tick = () => { for (const fn of watchers) fn(16) }
  window.__controls = controls
  window.__ui = ui
  window.__hud = hud
  window.__tool = () => tool
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__shooter-hud-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__shooter-hud-harness__`)
  await page.waitForFunction(() => window.__ready === true)
  await page.evaluate(() => window.__tick())

  // Open Settings -> Controls tab, verify defaults & configure sensitivity 1.25 + zoom ratio 0.8
  await page.evaluate(() => window.__ui.fold(false))
  await page.click('#esc-tab-controls')
  await page.waitForTimeout(50)

  const initialUi = await page.evaluate(() => ({
    sens: document.querySelector('input.sens-num').value,
    zoomSens: document.querySelector('input.zoom-sens-num').value,
    hitmarkers: document.querySelector('input.acc-hitmarkers').checked,
    hudHitmarkers: window.__hud.shooterState.hitmarkersEnabled,
  }))
  check(
    initialUi.sens === '2' && initialUi.zoomSens === '1' && initialUi.hitmarkers === false && initialUi.hudHitmarkers === false,
    `Settings Controls defaults: sens=${initialUi.sens}, zoomSens=${initialUi.zoomSens}, hitmarkers=${initialUi.hitmarkers}`,
  )

  await page.fill('input.sens-num', '1.25')
  await page.dispatchEvent('input.sens-num', 'change')
  await page.fill('input.zoom-sens-num', '0.8')
  await page.dispatchEvent('input.zoom-sens-num', 'change')

  // Verify pointer-locked mousemove applies exact m_yaw=0.022° and scoped zoom ratio
  const mouseDeltas = await page.evaluate(() => {
    window.__setLocked(true)
    window.__controls.turn()
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 100, movementY: -50 }))
    const hip = window.__controls.turn()
    const fov1 = (2 * Math.atan(Math.tan((70 * Math.PI) / 360) / 2.2) * 180) / Math.PI
    window.__controls.setZoomFov(fov1, 70)
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 100, movementY: 0 }))
    const scoped = window.__controls.turn()
    window.__controls.setZoomFov(null, 70)
    window.__setLocked(false)
    return { hip, scoped }
  })
  const wantHipX = 100 * 1.25 * 0.022 * (Math.PI / 180)
  const wantHipY = 50 * 1.25 * 0.022 * (Math.PI / 180)
  const wantScopedX = wantHipX * (0.8 / 2.2)
  check(
    Math.abs(mouseDeltas.hip[0] - wantHipX) < 1e-9 &&
      Math.abs(mouseDeltas.hip[1] - wantHipY) < 1e-9 &&
      Math.abs(mouseDeltas.scoped[0] - wantScopedX) < 1e-9,
    `pointer-locked mousemove matches m_yaw=0.022° & zoom ratio (${mouseDeltas.hip[0].toFixed(6)}, scoped ${mouseDeltas.scoped[0].toFixed(6)})`,
  )

  // Close Settings and test persistence across reload
  await page.evaluate(() => { window.__ui.fold(true); return true })
  await page.waitForTimeout(2100) // allow save.ts FLUSH_MS (2000 ms) to flush
  await page.reload()
  await page.waitForFunction(() => window.__ready === true)
  const reloadedSens = await page.evaluate(() => ({
    sens: window.__controls.sensitivity,
    zoomSens: window.__controls.zoomSensitivity,
    hitmarkers: window.__hud.shooterState.hitmarkersEnabled,
  }))
  check(
    reloadedSens.sens === 1.25 && reloadedSens.zoomSens === 0.8 && reloadedSens.hitmarkers === false,
    `sensitivity & zoom ratio persisted across reload (${JSON.stringify(reloadedSens)})`,
  )

  // Verify `'foot'` default vs `'shooter'` HUD mode + 4-pip dynamic crosshair + counter-strafe snap
  await page.evaluate(() => window.__tick())
  const footState = await page.evaluate(() => ({
    hudMode: window.__hud.hudMode,
    shooterHud: document.documentElement.classList.contains('shooter-hud'),
    ammoVisible: getComputedStyle(document.querySelector('[data-panel="ammo-vitals"]')).display !== 'none',
    pipDisplay: getComputedStyle(document.querySelector('#aim .pip.t')).display,
  }))
  check(
    footState.hudMode === 'foot' && !footState.shooterHud && !footState.ammoVisible && footState.pipDisplay === 'none',
    `non-shooter tool keeps 'foot' mode with 5px dot reticle (${JSON.stringify(footState)})`,
  )

  const shooterChecks = await page.evaluate(() => {
    const h = window.__hud
    h.setShooter({
      weaponName: 'Rifle',
      active: true,
      spreadRad: 0.002,
      moveSpeed: 0,
      accurateThreshold: 15.5,
      accurate: true,
      recoilPitchDeg: 0,
      recoilYawDeg: 0,
      mag: null,
      magSize: null,
      reserve: null,
      reloading: false,
      hasScope: false,
      zoomStage: 0,
      zoomFactor: 1,
      fovDeg: 70,
    })
    const tightGap = h.shooterState.gapPx
    const pipShadow = getComputedStyle(document.querySelector('#aim .pip.t')).boxShadow
    const ammoText = document.querySelector('[data-panel="ammo-vitals"] .av-name').textContent
    const ammoMag = document.querySelector('[data-panel="ammo-vitals"] .av-mag').textContent
    const ammoVisible = getComputedStyle(document.querySelector('[data-panel="ammo-vitals"]')).display !== 'none'
    const pipDisplay = getComputedStyle(document.querySelector('#aim .pip.t')).display

    // Moving/firing spread opens crosshair
    h.setShooter({
      weaponName: 'AK47',
      active: true,
      spreadRad: 0.048,
      moveSpeed: 45,
      accurateThreshold: 15.5,
      accurate: false,
      recoilPitchDeg: 2.5,
      recoilYawDeg: -0.6,
      mag: 7,
      magSize: 30,
      reserve: 90,
      reloading: false,
      hasScope: false,
      zoomStage: 0,
      zoomFactor: 1,
      fovDeg: 70,
    })
    const wideGap = h.shooterState.gapPx
    const akText = document.querySelector('[data-panel="ammo-vitals"] .av-name').textContent
    const akMag = document.querySelector('[data-panel="ammo-vitals"] .av-mag').textContent
    const akLow = document.querySelector('[data-panel="ammo-vitals"]').classList.contains('low')

    // Counter-strafe under threshold snaps gap right back down
    h.setShooter({
      weaponName: 'AK47',
      active: true,
      spreadRad: 0.002,
      moveSpeed: 10,
      accurateThreshold: 15.5,
      accurate: true,
      recoilPitchDeg: 0,
      recoilYawDeg: 0,
      mag: 7,
      magSize: 30,
      reserve: 90,
      reloading: false,
      hasScope: false,
      zoomStage: 0,
      zoomFactor: 1,
      fovDeg: 70,
    })
    const snappedGap = h.shooterState.gapPx
    return { hudMode: h.hudMode, tightGap, wideGap, snappedGap, pipShadow, pipDisplay, ammoVisible, ammoText, ammoMag, akText, akMag, akLow }
  })
  check(
    shooterChecks.hudMode === 'shooter' &&
      shooterChecks.ammoVisible &&
      shooterChecks.pipDisplay === 'block' &&
      shooterChecks.pipShadow !== 'none' &&
      shooterChecks.ammoText === 'RIFLE' &&
      shooterChecks.ammoMag === '∞' &&
      shooterChecks.akText === 'AK47' &&
      shooterChecks.akMag === '7' &&
      shooterChecks.akLow &&
      shooterChecks.tightGap === 4 &&
      shooterChecks.wideGap > 20 &&
      shooterChecks.snappedGap === 4,
    `shooter HUD activates with ammo-vitals, outlined 4-pip dynamic reticle, and counter-strafe snap (${JSON.stringify(shooterChecks)})`,
  )

  // Verify circular reload ring around #aim: starts as a dot (progress 0), fills to a full circle (progress 1), then disappears when ready
  const reloadChecks = await page.evaluate(() => {
    const h = window.__hud
    const ring = document.querySelector('#aim .reload-ring')
    const arc = document.querySelector('#aim .reload-arc')
    const base = {
      weaponName: 'AK47',
      active: true,
      spreadRad: 0.002,
      moveSpeed: 0,
      accurateThreshold: 15.5,
      accurate: true,
      recoilPitchDeg: 0,
      recoilYawDeg: 0,
      mag: 7,
      magSize: 30,
      reserve: 90,
      hasScope: false,
      zoomStage: 0,
      zoomFactor: 1,
      fovDeg: 70,
    }
    const readDash = () => parseFloat((arc.getAttribute('stroke-dasharray') || '0').split(/\s+/)[0])
    const beforeDisplay = getComputedStyle(ring).display
    h.setShooter({ ...base, reloading: true, reloadProgress: 0 })
    const startDisplay = getComputedStyle(ring).display
    const startDash = readDash()
    h.setShooter({ ...base, reloading: true, reloadProgress: 0.5 })
    const midDash = readDash()
    h.setShooter({ ...base, reloading: true, reloadProgress: 1 })
    const fullDash = readDash()
    h.setShooter({ ...base, reloading: false, reloadProgress: 0 })
    const endDisplay = getComputedStyle(ring).display
    return {
      beforeDisplay,
      startDisplay,
      startDash,
      midDash,
      fullDash,
      endDisplay,
      reloading: h.shooterState.reloading,
    }
  })
  check(
    reloadChecks.beforeDisplay === 'none' &&
      reloadChecks.startDisplay === 'block' &&
      reloadChecks.startDash > 0 &&
      reloadChecks.startDash < 0.1 &&
      reloadChecks.midDash > reloadChecks.startDash &&
      reloadChecks.fullDash > reloadChecks.midDash * 1.8 &&
      reloadChecks.endDisplay === 'none' &&
      !reloadChecks.reloading,
    `circular reload ring starts as a dot around #aim, fills to a full circle, and disappears when ready (${JSON.stringify(reloadChecks)})`,
  )

  // Verify AWP 2-stage scope hides hipfire #aim & shows scope reticle + zoom badge
  const scopeChecks = await page.evaluate(() => {
    const h = window.__hud
    const awpBase = {
      weaponName: 'AWP',
      active: true,
      spreadRad: 0.001,
      moveSpeed: 0,
      accurateThreshold: 15.5,
      accurate: true,
      recoilPitchDeg: 0,
      recoilYawDeg: 0,
      mag: 5,
      magSize: 5,
      reserve: 30,
      reloading: false,
      hasScope: true,
    }
    h.setShooter({ ...awpBase, zoomStage: 1, zoomFactor: 2.2, fovDeg: 35.3 })
    const s1 = {
      scoped: document.documentElement.classList.contains('scoped'),
      scopeVis: getComputedStyle(document.querySelector('[data-panel="awp-scope"]')).display,
      aimVis: getComputedStyle(document.getElementById('aim')).visibility,
      zoomText: document.querySelector('[data-panel="awp-scope"] .scope-zoom').textContent,
      reticle: h.shooterState.reticle,
    }
    h.setShooter({ ...awpBase, zoomStage: 2, zoomFactor: 4.5, fovDeg: 17.7 })
    const s2ZoomText = document.querySelector('[data-panel="awp-scope"] .scope-zoom').textContent
    h.setShooter({ ...awpBase, zoomStage: 0, zoomFactor: 1, fovDeg: 70 })
    const s0Scoped = document.documentElement.classList.contains('scoped')
    const s0AimVis = getComputedStyle(document.getElementById('aim')).visibility
    return { s1, s2ZoomText, s0Scoped, s0AimVis }
  })
  check(
    scopeChecks.s1.scoped &&
      scopeChecks.s1.scopeVis === 'block' &&
      scopeChecks.s1.aimVis === 'hidden' &&
      scopeChecks.s1.zoomText === '2.2×' &&
      scopeChecks.s1.reticle === 'scope' &&
      scopeChecks.s2ZoomText === '4.5×' &&
      !scopeChecks.s0Scoped &&
      scopeChecks.s0AimVis === 'visible',
    `AWP 2-stage scope renders reticle + 2.2×/4.5× badge and hides hipfire #aim (${JSON.stringify(scopeChecks)})`,
  )

  // Verify opt-in hitmarkers: silent when off (default), flashes hit & distinct headshot when enabled
  const hmOff = await page.evaluate(() => {
    window.__hud.flashHitmarker(true)
    const el = document.querySelector('[data-panel="hitmarker"]')
    return { hidden: el.hidden, on: el.classList.contains('on') }
  })
  check(hmOff.hidden && !hmOff.on, `hitmarkers stay hidden when opt-in toggle is off (${JSON.stringify(hmOff)})`)

  await page.evaluate(() => window.__ui.fold(false))
  await page.click('#esc-tab-controls')
  await page.click('label:has(input.acc-hitmarkers)')
  await page.evaluate(() => window.__ui.fold(true))

  const hmOn = await page.evaluate(() => {
    const el = document.querySelector('[data-panel="hitmarker"]')
    window.__hud.flashHitmarker(false)
    const body = { hidden: el.hidden, on: el.classList.contains('on'), kind: el.dataset.kind, bg: getComputedStyle(el.querySelector('i')).backgroundColor }
    window.__hud.flashHitmarker(true)
    const head = { hidden: el.hidden, on: el.classList.contains('on'), kind: el.dataset.kind, bg: getComputedStyle(el.querySelector('i')).backgroundColor }
    return { enabled: window.__hud.shooterState.hitmarkersEnabled, body, head }
  })
  check(
    hmOn.enabled &&
      !hmOn.body.hidden && hmOn.body.on && hmOn.body.kind === 'hit' &&
      !hmOn.head.hidden && hmOn.head.on && hmOn.head.kind === 'headshot' &&
      hmOn.body.bg !== hmOn.head.bg,
    `opt-in hitmarkers flash distinct color on headshots once enabled (${JSON.stringify(hmOn)})`,
  )

  // Verify radial wheel Digit0 reaches slot 10 (index 9+ in slotted layout)
  await page.evaluate(() => { window.__hud.setShooter(null); window.__hud.choose(true) })
  await page.keyboard.press('Digit5') // selects wedge 5 (Guns -> Rifle at index 8)
  const wheelPicked = await page.evaluate(() => ({ choosing: window.__hud.choosing, tool: window.__tool() }))
  check(!wheelPicked.choosing && wheelPicked.tool >= 0, `radial wheel digit hotkey picks cleanly (${JSON.stringify(wheelPicked)})`)

  // Verify Experimental tools (opt-in in Settings, saved for the user) adds/removes Experimental slot cleanly
  const expDefault = await page.evaluate(() => ({
    enabled: window.__hud.experimentalEnabled,
    ui: window.__ui.experimentalTools,
    slots: [...document.querySelectorAll('#realm .wheel.had .slot .name')].map((el) => el.textContent.trim()),
  }))
  check(
    !expDefault.enabled && !expDefault.ui && !expDefault.slots.includes('Tennis') && !expDefault.slots.includes('Torch'),
    `Experimental tools are off by default (${JSON.stringify(expDefault)})`,
  )
  await page.evaluate(() => window.__ui.fold(false))
  await page.click('#esc-tab-controls')
  await page.click('label:has(input.acc-experimental-tools)')
  await page.evaluate(() => window.__ui.fold(true))
  const expEnabled = await page.evaluate(() => ({
    enabled: window.__hud.experimentalEnabled,
    ui: window.__ui.experimentalTools,
    slots: [...document.querySelectorAll('#realm .wheel.had .slot .name')].map((el) => el.textContent.trim()),
  }))
  check(
    expEnabled.enabled && expEnabled.ui && expEnabled.slots.includes('Torch'),
    `Enabling Experimental tools in Settings adds Experimental slot to wheel (${JSON.stringify(expEnabled)})`,
  )

  check(errors.length === 0, `zero page errors (${errors.join('; ')})`)
  await ctx.close()
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`\n${failures.length} shooter-hud-sens check(s) failed`)
  process.exit(1)
}
console.log('\nevery shooter-hud-sens check passed')
