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
  const tools = ['Hammer', 'Charge', 'Big charge', 'Cannon', 'Torch', 'Cleave', 'Brick', 'Lightsaber', 'Rifle', 'Rocket', 'Laser']
  let tool = 1
  const actionsLog = { pressDown: 0, pressUp: 0, secondary: 0, reload: 0 }
  controls.push({
    name: 'test-weapons',
    pointerDown: () => { actionsLog.pressDown++; return true },
    pointerUp: () => { actionsLog.pressUp++; return true },
    rightClick: () => { actionsLog.secondary++; return true },
    key: (code) => { if (code === 'KeyR') { actionsLog.reload++; return true } return false },
  })
  const me = {
    on: true, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, view: 'behind', visible: true,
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
    onExperimentalDriverCam: (enabled) => {
      window.__driverCamEnabled = enabled
    },
  })
  window.__driverCamEnabled = ui.experimentalDriverCam
  ui.root.querySelector('.act .up')?.before(Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' }))
  const hud = playHud({
    ui,
    me,
    input: controls,
    project: ([x, y]) => window.__headY === undefined ? null : [innerWidth / 2 + x * 7, window.__headY + (20 - y) * 7],
    fine: 1,
    tools,
    tool: () => tool,
    pickTool: (i) => { tool = i },
    watch: (fn) => void watchers.add(fn),
    engaged: () => true,
  })
  hud.setHitmarkers(ui.shooterPrefs.combatHitmarkers)

  window.__tick = () => { for (const fn of watchers) fn(16) }
  window.__me = me
  window.__controls = controls
  window.__ui = ui
  window.__hud = hud
  window.__tool = () => tool
  window.__actions = actionsLog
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

  // Verify `'foot'` default unarmed hides reticle vs `'shooter'` HUD mode + 4-pip dynamic crosshair + counter-strafe snap (#1269)
  // This harness reloads into Settings. Its modal hides the entire HUD,
  // so return to play before testing visibility of individual overlays.
  await page.evaluate(() => { window.__ui.fold(true); window.__tick() })
  await page.waitForFunction(() => !document.querySelector('#realm.open > #realm-sky:not([hidden])'))
  const footState = await page.evaluate(() => ({
    hudMode: window.__hud.hudMode,
    shooterHud: document.documentElement.classList.contains('shooter-hud'),
    unarmed: document.documentElement.classList.contains('unarmed'),
    aimVis: getComputedStyle(document.getElementById('aim')).visibility,
    reticle: window.__hud.shooterState.reticle,
    ammoVisible: getComputedStyle(document.querySelector('[data-panel="ammo-vitals"]')).display !== 'none',
    pipDisplay: getComputedStyle(document.querySelector('#aim .pip.t')).display,
  }))
  check(
    footState.hudMode === 'foot' &&
      !footState.shooterHud &&
      footState.unarmed &&
      footState.aimVis === 'hidden' &&
      footState.reticle === 'none' &&
      !footState.ammoVisible &&
      footState.pipDisplay === 'none',
    `unarmed foot hides reticle while keeping foot mode (${JSON.stringify(footState)})`,
  )

  const shooterChecks = await page.evaluate(() => {
    const h = window.__hud
    const rifle = {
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
    }
    h.setShooter({ ...rifle, raised: false })
    const dot = document.getElementById('aim')
    const box = dot.getBoundingClientRect()
    const carry = h.shooterState.reticle === 'dot' && getComputedStyle(dot).visibility === 'visible' &&
      getComputedStyle(dot.querySelector('.pip')).display === 'none' && getComputedStyle(dot).backgroundColor.startsWith('rgba(255, 255, 255,') &&
      box.width === 5 && box.x + box.width / 2 === innerWidth / 2 && box.y + box.height / 2 === innerHeight / 2
    h.setShooter({ ...rifle, raised: true })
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
    // (On a desk with the wheel the weapon pod carries the magazine, and this read-out is put away, #1329.)
    const deskWheel = matchMedia('(pointer: fine)').matches && document.documentElement.dataset.hud === 'wheel'
    const pod = document.querySelector('#realm .held')
    const podShown = !!pod && getComputedStyle(pod).display !== 'none'
    return { carry, deskWheel, podShown, hudMode: h.hudMode, tightGap, wideGap, snappedGap, pipShadow, pipDisplay, ammoVisible, ammoText, ammoMag, akText, akMag, akLow }
  })
  check(
    shooterChecks.carry && shooterChecks.hudMode === 'shooter' &&
      (shooterChecks.deskWheel ? !shooterChecks.ammoVisible && shooterChecks.podShown : shooterChecks.ammoVisible) &&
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

  // Both shoulder views keep a crosshair. Only a dedicated scope replaces it (#1427).
  const scopeChecks = await page.evaluate(() => {
    const h = window.__hud
    const shoulders = [1.2, 1.5].map(zoomFactor => {
      h.setShooter({
        weaponName: 'AK47', active: true, raised: true, ads: true, spreadRad: 0.002,
        moveSpeed: 0, accurateThreshold: 15.5, accurate: true, recoilPitchDeg: 0, recoilYawDeg: 0,
        mag: 18, magSize: 30, reserve: 90, reloading: false, hasScope: false, zoomStage: 0, zoomFactor,
      })
      window.__tick()
      const aim = document.getElementById('aim')
      return {
        flyHidden: !document.querySelector('[data-cue="fly"].on'),
        noOverlay: !document.querySelector('[data-panel="optic-scope"]') &&
          getComputedStyle(document.querySelector('[data-panel="awp-scope"]')).display === 'none',
        cross: h.shooterState.reticle === 'cross' && getComputedStyle(aim).visibility === 'visible' &&
          getComputedStyle(aim.querySelector('.pip')).display === 'block',
      }
    })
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
    const lens = document.querySelector('[data-panel="awp-scope"]')
    const center = lens.querySelector('circle').getBoundingClientRect()
    const edge = getComputedStyle(lens, '::before')
    const s1 = {
      centered: Math.abs(center.x + center.width / 2 - innerWidth / 2) < 0.5 && Math.abs(center.y + center.height / 2 - innerHeight / 2) < 0.5,
      softEdge: edge.backdropFilter.includes('blur') && edge.maskImage.includes('radial-gradient'),
      scoped: document.documentElement.classList.contains('scoped'),
      scopeVis: getComputedStyle(document.querySelector('[data-panel="awp-scope"]')).display,
      aimVis: getComputedStyle(document.getElementById('aim')).visibility,
      zoomText: document.querySelector('[data-panel="awp-scope"] .scope-zoom').textContent,
      reticle: h.shooterState.reticle,
    }
    // Replacing a text node here invalidated page-wide :has() rules every frame on foot (#1924).
    const observer = new MutationObserver(() => {})
    const panel = document.querySelector('[data-panel="ammo-vitals"]')
    const pod = document.querySelector('#realm .held .wp-ammo')
    for (const el of [panel, pod, lens.querySelector('.scope-zoom')]) {
      observer.observe(el, { subtree: true, childList: true, characterData: true })
    }
    for (let i = 0; i < 120; i++) h.setShooter({ ...awpBase, zoomStage: 1, zoomFactor: 2.2, fovDeg: 35.3 })
    const steadyWrites = observer.takeRecords().length
    h.setShooter({ ...awpBase, mag: 4, reserve: 29, zoomStage: 2, zoomFactor: 4.5, fovDeg: 17.7 })
    const counts = () => ['.av-mag', '.av-res', '.wp-mag', '.wp-res'].map(sel => document.querySelector(sel).textContent).join('|')
    const counted = counts()
    h.setShooter({ ...awpBase, mag: null, magSize: null, reserve: null, zoomStage: 2, zoomFactor: 4.5 })
    const unlimited = counts()
    h.setShooter({ ...awpBase, mag: 4, reserve: null, zoomStage: 2, zoomFactor: 4.5 })
    const restored = counts()
    const replacements = observer.takeRecords().filter(r => r.type === 'childList').length
    observer.disconnect()
    const badge = panel.querySelector('.av-badge').textContent
    const s2ZoomText = document.querySelector('[data-panel="awp-scope"] .scope-zoom').textContent
    h.setShooter({ ...awpBase, zoomStage: 0, zoomFactor: 1, fovDeg: 70 })
    const s0Scoped = document.documentElement.classList.contains('scoped')
    const s0AimVis = getComputedStyle(document.getElementById('aim')).visibility
    return { shoulders, s1, s2ZoomText, s0Scoped, s0AimVis, steadyWrites, replacements, counted, unlimited, restored, badge }
  })
  check(scopeChecks.steadyWrites === 0 && scopeChecks.replacements === 0 && scopeChecks.badge === 'S2',
    `ammo and scope update in place (${scopeChecks.steadyWrites} steady writes, ${scopeChecks.replacements} replacements)`)
  check(scopeChecks.counted === '4|/ 29|4|/ 29' && scopeChecks.unlimited === '∞||∞|' && scopeChecks.restored === '4||4|/ ∞',
    `panel and weapon pod keep their reserve formats through an uncounted weapon (${scopeChecks.counted}, ${scopeChecks.unlimited}, ${scopeChecks.restored})`)
  check(
    scopeChecks.shoulders.every(s => s.flyHidden && s.noOverlay && s.cross) &&
      scopeChecks.s1.centered && scopeChecks.s1.softEdge && scopeChecks.s1.scoped &&
      scopeChecks.s1.scopeVis === 'block' &&
      scopeChecks.s1.aimVis === 'hidden' &&
      scopeChecks.s1.zoomText === '2.2×' &&
      scopeChecks.s1.reticle === 'scope' &&
      scopeChecks.s2ZoomText === '4.5×' &&
      !scopeChecks.s0Scoped &&
      scopeChecks.s0AimVis === 'visible',
    `both shoulder views keep the crosshair and only the dedicated scope has a lens (#1427) (${JSON.stringify(scopeChecks)})`,
  )

  // Verify opt-in hitmarkers: silent when off (default), flashes hit & distinct headshot when enabled
  // Let the HUD's initial 350 ms click suppression expire after the settings reload.
  await page.waitForFunction(() => performance.now() > 400)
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

  // 1 to 8 equip a bay straight away (#1330): 8 is the Rocket.
  await page.evaluate(() => { window.__hud.setShooter(null); window.__hud.choose(true) })
  await page.keyboard.press('Digit8')
  const wheelPicked = await page.evaluate(() => ({ choosing: window.__hud.choosing, tool: window.__tool() }))
  check(!wheelPicked.choosing && wheelPicked.tool >= 0, `radial wheel digit hotkey picks cleanly (${JSON.stringify(wheelPicked)})`)

  // Verify Experimental section (weapons/tools + behind-the-wheel camera, both off by default, saved for the user)
  const expDefault = await page.evaluate(() => ({
    enabled: window.__hud.experimentalEnabled,
    ui: window.__ui.experimentalTools,
    driverCamUi: window.__ui.experimentalDriverCam,
    driverCamCb: window.__driverCamEnabled,
    sectionTitle: document.querySelector('#esc-pane-controls .esc-experimental h2')?.textContent?.trim() ?? '',
    hasToolsInExp: Boolean(document.querySelector('#esc-pane-controls .esc-experimental input.acc-experimental-tools')),
    hasDriverCamInExp: Boolean(document.querySelector('#esc-pane-controls .esc-experimental input.acc-experimental-driver-cam')),
    slots: [...document.querySelectorAll('#realm .wheel.had .slot .name')].map((el) => el.textContent.trim()),
  }))
  check(
    !expDefault.enabled && !expDefault.ui && !expDefault.driverCamUi && !expDefault.driverCamCb &&
      expDefault.sectionTitle === 'Experimental' && expDefault.hasToolsInExp && expDefault.hasDriverCamInExp &&
      !expDefault.slots.includes('Tennis') && !expDefault.slots.includes('Torch'),
    `Experimental section exposes both toggles off by default (${JSON.stringify(expDefault)})`,
  )
  await page.evaluate(() => window.__ui.fold(false))
  await page.click('#esc-tab-controls')
  await page.click('label:has(input.acc-experimental-tools)')
  await page.click('label:has(input.acc-experimental-driver-cam)')
  await page.evaluate(() => window.__ui.fold(true))
  // (What is experimental is on the wheel's second page, #2407.)
  await page.evaluate(() => { window.__hud.choose(true); document.querySelector('#realm .wheel.had .hub-arrow:last-of-type').click() })
  const expEnabled = await page.evaluate(() => ({
    enabled: window.__hud.experimentalEnabled,
    ui: window.__ui.experimentalTools,
    driverCamUi: window.__ui.experimentalDriverCam,
    driverCamCb: window.__driverCamEnabled,
    slots: [...document.querySelectorAll('#realm .wheel.had .slot .name')].map((el) => el.textContent.trim()),
  }))
  check(
    expEnabled.enabled && expEnabled.ui && expEnabled.driverCamUi && expEnabled.driverCamCb && expEnabled.slots.includes('Torch'),
    `Enabling Experimental toggles in Settings updates tools wheel and driver camera (${JSON.stringify(expEnabled)})`,
  )
  await page.evaluate(() => window.__hud.choose(false))

  // Verify Experimental toggles persist across reload
  await page.waitForTimeout(2100)
  await page.reload()
  await page.waitForFunction(() => window.__ready === true)
  const expReloaded = await page.evaluate(() => ({
    tools: window.__ui.experimentalTools,
    driverCam: window.__ui.experimentalDriverCam,
    driverCamCb: window.__driverCamEnabled,
  }))
  check(
    expReloaded.tools && expReloaded.driverCam && expReloaded.driverCamCb,
    `Experimental toggles persist across reload (${JSON.stringify(expReloaded)})`,
  )

  check(errors.length === 0, `zero page errors (${errors.join('; ')})`)
  await ctx.close()

  // ── 3. Mobile touch weapon cluster (Shoot, Reload, Aim/ADS + Scope) in portrait & landscape ──
  for (const [label, vp] of [['portrait', { width: 390, height: 844 }], ['landscape', { width: 844, height: 390 }]]) {
    const mCtx = await browser.newContext({ viewport: vp, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
    const mPage = await mCtx.newPage()
    mPage.on('pageerror', (e) => errors.push(String(e)))
    await mPage.route('**/__shooter-hud-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await mPage.goto(`${server.url}/__shooter-hud-harness__`)
    await mPage.waitForFunction(() => window.__ready === true)
    await mPage.evaluate(() => { window.__ui.fold(true); window.__tick() })

    const jump = await mPage.evaluate(() => {
      window.__me.aloft = true
      window.__tick()
      const key = document.querySelector('#realm .act .use')
      const { x, y, width, height } = key.getBoundingClientRect()
      const available = key.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      const falling = document.documentElement.classList.contains('freefall')
      window.__me.aloft = false
      window.__tick()
      return available && !falling
    })
    check(jump, `mobile (${label}): a short jump keeps the normal touch action available`)

    // Non-weapon tool -> Use shown, Shoot/Reload/Aim hidden
    const nonWeapon = await mPage.evaluate(() => {
      const vis = (sel) => {
        const el = document.querySelector(sel)
        return Boolean(el && !el.hidden && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      }
      return { use: vis('#realm .act .use'), shoot: vis('#realm .act .shoot'), reload: vis('#realm .act .reload'), aim: vis('#realm .act .aim') }
    })
    check(
      nonWeapon.use && !nonWeapon.shoot && !nonWeapon.reload && !nonWeapon.aim,
      `mobile (${label}): non-weapon shows Use and hides Shoot/Reload/Aim (${JSON.stringify(nonWeapon)})`,
    )

    // Firearm equipped -> Shoot (bigger, left & higher), Reload (smaller, bottom-right), Aim (ADS) replace Use
    await mPage.evaluate(() => {
      window.__hud.setShooter({
        weaponName: 'AK47',
        active: true,
        spreadRad: 0.002,
        moveSpeed: 0,
        accurateThreshold: 15.5,
        accurate: true,
        recoilPitchDeg: 0,
        recoilYawDeg: 0,
        mag: 12,
        magSize: 30,
        reserve: 90,
        reloading: false,
        hasScope: false,
        zoomStage: 0,
        zoomFactor: 1,
        ads: false,
        fovDeg: 70,
      })
      window.__tick()
    })
    const firearmBoxes = await mPage.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel)
        if (!el || el.hidden || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: Math.round(r.width), h: Math.round(r.height), lbl: el.textContent.trim() }
      }
      const items = {
        use: box('#realm .act .use'),
        shoot: box('#realm .act .shoot'),
        reload: box('#realm .act .reload'),
        aim: box('#realm .act .aim'),
        up: box('#realm .act .up'),
        walks: box('#realm .act .walks'),
        tool: box('#realm .act .toolkey'),
      }
      const list = Object.entries(items).filter(([, b]) => b)
      const overlaps = []
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const [na, a] = list[i], [nb, b] = list[j]
          if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps.push(`${na}×${nb}`)
        }
      }
      return { items, overlaps }
    })
    const { shoot, reload, aim, up, walks, tool: toolKey } = firearmBoxes.items
    check(
      !firearmBoxes.items.use &&
        !walks &&
        !!shoot && !!reload && !!aim && !!up && !!toolKey &&
        shoot.w >= 56 && shoot.h >= 56 && shoot.w <= 64 && shoot.h <= 64 &&
        reload.w >= 44 && reload.h >= 44 && reload.w < shoot.w &&
        aim.w >= 44 && aim.h >= 44 &&
        reload.right <= shoot.left && shoot.top < reload.top &&
        aim.bottom <= shoot.top &&
        firearmBoxes.overlaps.length === 0,
      `mobile (${label}): firearm shows bigger Shoot above/right of smaller Reload, Aim above Shoot, tool key in corner, zero Fly, zero overlap (${JSON.stringify(firearmBoxes)})`,
    )

    // Tap Shoot, Reload, Aim and verify actions fire cleanly without double-triggering
    await mPage.touchscreen.tap(shoot.left + shoot.w / 2, shoot.top + shoot.h / 2)
    await mPage.touchscreen.tap(reload.left + reload.w / 2, reload.top + reload.h / 2)
    await mPage.touchscreen.tap(aim.left + aim.w / 2, aim.top + aim.h / 2)
    const tapped = await mPage.evaluate(() => ({ ...window.__actions }))
    check(
      tapped.pressDown === 1 && tapped.pressUp === 1 && tapped.reload === 1 && tapped.secondary === 1,
      `mobile (${label}): tapping Shoot, Reload, Aim fires primary press, KeyR reload, and secondary ADS once each (${JSON.stringify(tapped)})`,
    )

    // Non-scoped ADS sets Aim pressed & ADS badge without opening AWP scope
    await mPage.evaluate(() => {
      window.__hud.setShooter({
        weaponName: 'AK47',
        active: true,
        spreadRad: 0.002,
        moveSpeed: 0,
        accurateThreshold: 15.5,
        accurate: true,
        recoilPitchDeg: 0,
        recoilYawDeg: 0,
        mag: 12,
        magSize: 30,
        reserve: 90,
        reloading: false,
        hasScope: false,
        zoomStage: 0,
        zoomFactor: 1.45,
        ads: true,
        fovDeg: 51,
      })
    })
    const adsState = await mPage.evaluate(() => ({
      aimPressed: document.querySelector('#realm .act .aim')?.getAttribute('aria-pressed'),
      aimLbl: document.querySelector('#realm .act .aim .hud-lbl')?.textContent,
      scoped: document.documentElement.classList.contains('scoped'),
      scopeVis: getComputedStyle(document.querySelector('[data-panel="awp-scope"]')).display,
      badge: document.querySelector('[data-panel="ammo-vitals"] .av-badge')?.textContent,
    }))
    check(
      adsState.aimPressed === 'true' && adsState.aimLbl === 'Aim' && !adsState.scoped && adsState.scopeVis === 'none' && adsState.badge === 'ADS',
      `mobile (${label}): non-scoped Aim lights ADS without sniper scope vignette (${JSON.stringify(adsState)})`,
    )

    // Scoped AWP shows Scope label at 1x, 2.2x / 4.5x when scoped, and Rocket hides Reload
    await mPage.evaluate(() => {
      window.__hud.setShooter({
        weaponName: 'AWP',
        active: true,
        spreadRad: 0.0005,
        moveSpeed: 0,
        accurateThreshold: 12,
        accurate: true,
        recoilPitchDeg: 0,
        recoilYawDeg: 0,
        mag: 5,
        magSize: 5,
        reserve: 30,
        reloading: false,
        hasScope: true,
        zoomStage: 1,
        zoomFactor: 2.2,
        ads: true,
        fovDeg: 35.3,
      })
    })
    const awpMob = await mPage.evaluate(() => ({
      aimLbl: document.querySelector('#realm .act .aim .hud-lbl')?.textContent,
      aimPressed: document.querySelector('#realm .act .aim')?.getAttribute('aria-pressed'),
      scoped: document.documentElement.classList.contains('scoped'),
    }))
    check(
      awpMob.aimLbl === '2.2×' && awpMob.aimPressed === 'true' && awpMob.scoped,
      `mobile (${label}): AWP scoped shows 2.2× on Aim button and activates scope overlay (${JSON.stringify(awpMob)})`,
    )

    await mPage.evaluate(() => {
      window.__hud.setShooter({
        weaponName: 'Rocket',
        active: true,
        spreadRad: 0.004,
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
        ads: false,
        fovDeg: 70,
      })
    })
    const rocketMob = await mPage.evaluate(() => {
      const vis = (sel) => Boolean(document.querySelector(sel)?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      return { shoot: vis('#realm .act .shoot'), aim: vis('#realm .act .aim'), reload: vis('#realm .act .reload') }
    })
    check(
      rocketMob.shoot && rocketMob.aim && !rocketMob.reload,
      `mobile (${label}): Rocket shows Shoot & Aim and hides Reload (${JSON.stringify(rocketMob)})`,
    )

    // Verify touch look scaling when zoomed
    const touchZoomDelta = await mPage.evaluate(() => {
      const c = document.getElementById('c')
      const rx = Math.round(innerWidth * 0.75)
      const base = (() => {
        window.__controls.turn()
        c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 71, pointerType: 'touch', clientX: rx, clientY: 200 }))
        c.dispatchEvent(new PointerEvent('pointermove', { pointerId: 71, pointerType: 'touch', clientX: rx + 40, clientY: 200 }))
        c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 71, pointerType: 'touch', clientX: rx + 40, clientY: 200 }))
        return window.__controls.turn()[0]
      })()
      const zoomed = (() => {
        const fovZoom = (2 * Math.atan(Math.tan((70 * Math.PI) / 360) / 2.2) * 180) / Math.PI
        window.__controls.setZoomFov(fovZoom, 70)
        window.__controls.turn()
        c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 72, pointerType: 'touch', clientX: rx, clientY: 200 }))
        c.dispatchEvent(new PointerEvent('pointermove', { pointerId: 72, pointerType: 'touch', clientX: rx + 40, clientY: 200 }))
        c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 72, pointerType: 'touch', clientX: rx + 40, clientY: 200 }))
        const out = window.__controls.turn()[0]
        window.__controls.setZoomFov(null, 70)
        return out
      })()
      return { base, zoomed, ratio: zoomed / base }
    })
    check(
      Math.abs(touchZoomDelta.ratio - 1 / 2.2) < 1e-6,
      `mobile (${label}): touch camera pan scales proportionally with active zoom FOV (${touchZoomDelta.ratio.toFixed(4)})`,
    )

    if (label === 'landscape') {
      // Force a close obstruction through the carry dot to exercise the 300 ms
      // suppression timer. The free camera's actual clearance is checked in sf-hud.
      const overlap = await mPage.evaluate(() => {
        const visible = (headY, zoomFactor) => {
          window.__headY = innerHeight / 2 + headY
          window.__hud.setShooter({
            weaponName: '6.7 Pistol', active: true, raised: zoomFactor > 1, ads: zoomFactor > 1,
            zoomStage: 0, hasScope: false, zoomFactor, spreadRad: 0.002, fovDeg: 48,
          })
          window.__tick()
          return getComputedStyle(document.getElementById('aim')).visibility === 'visible'
        }
        return [visible(7, 1.5), visible(0, 1), visible(0, 1.2), visible(0, 1)]
      })
      check(overlap.join() === 'true,false,true,false', 'landscape shoulder crosshair stays visible over the body while the carry dot hides (' + overlap + ')')
    }
    await mCtx.close()
  }

  check(errors.length === 0, `zero page errors after mobile checks (${errors.join('; ')})`)

  // ── 4. Real local-ui.ts Settings checkbox -> onExperimentalDriverCam & lazy CarPlay startup ──
  const LOCAL_DRIVER_CAM_HARNESS = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${styles}</style>
<script type="application/json" id="realm">{"id":"test","name":"Test","rules":{"models":false}}</script></head>
<body>
<canvas id="c" width="1280" height="720"></canvas>
<div id="hud">Starting</div>
<div id="aim"></div>
<div id="tools"></div>
<script type="module">
  globalThis.engine = {}
  import { input } from '/page/input.ts'
  import { FeatureRegistry } from '/page/feature-registry.ts'
  import { carplayFeature } from '/page/features/carplay.ts'
  import { createLocalRealmUi } from '/games/voxels-world/places/sf/main/local-ui.ts'
  import { loadExperimentalDriverCam } from '/page/hud-shell.ts'

  const noop = () => {}
  const stubProxy = () => new Proxy(noop, {
    get: (_t, p) => p === 'then' ? undefined : p === Symbol.toPrimitive ? () => 0 : p === Symbol.iterator ? [][Symbol.iterator].bind([]) : stubProxy(),
    apply: () => stubProxy(),
  })
  const texStub = () => ({ createView: () => ({}), destroy: noop })
  const fakeDevice = {
    queue: { writeBuffer: noop, writeTexture: noop, copyExternalImageToTexture: noop, submit: noop },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createSampler: () => ({}),
    createTexture: texStub,
    createBuffer: () => ({ destroy: noop, getMappedRange: () => new ArrayBuffer(1024), unmap: noop }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end: noop, setPipeline: noop, setBindGroup: noop, draw: noop }), finish: () => ({}) }),
  }

  let seatEnabled = loadExperimentalDriverCam()
  let inside = false
  let camMode = 'far'
  const carThing = {
    alive: true, name: 'Marconi 3', controls: 'drive', size: [47, 14, 21],
    eye: [25.025, 9.8, 6.375], motor: { front: 0 },
    state: { at: [0, 0, 0], rot: [0, 0, 0, 1], vel: [0, 0, 0], throttle: 0, brake: 0, steer: 0 },
  }
  const lookParts = [
    { per: 4, low: [0, -1, 0], size: [188, 60, 84], pos: [0, 0, 0], rot: [0, 0, 0, 1] },
    { per: 8, low: [6.875, 0.5, 2.125], size: [236, 103, 133], pos: [0, 0, 0], rot: [0, 0, 0, 1] },
  ]
  const alive = {
    get seatEnabled() { return seatEnabled },
    get inside() { return inside },
    get riding() { return carThing },
    telemetry: { get cam() { return camMode } },
    things: [carThing],
    setSeat(on) {
      seatEnabled = Boolean(on)
      if (!seatEnabled && inside) { inside = false; camMode = 'far' }
    },
    enterSeat() {
      if (!seatEnabled) return false
      inside = true
      camMode = 'seat'
      return true
    },
    where: () => ({ at: [0, 0, 0], rot: [0, 0, 0, 1], front: [1, 0, 0], com: [2, 1, 1], size: [47, 14, 21] }),
    look: () => ({ parts: lookParts, front: 0 }),
    carved: () => false,
    corners: () => null,
    damage: () => null,
    race: { keep: false },
    touch: { open: noop },
  }
  const mmCanvas = document.createElement('canvas')
  mmCanvas.width = 164
  mmCanvas.height = 102
  const minimap = { carPlayDocked: false, canvas: mmCanvas, setCarPlayDocked(d) { this.carPlayDocked = d } }
  const features = new FeatureRegistry([carplayFeature], { frame: { paused: false, dt: 0.016, elapsed: 0 }, perf: null })
  const carplay = features.get('carplay')
  let carplayStartCalls = 0
  const ensureCarplay = () => {
    if (!alive.seatEnabled || features.started('carplay')) return
    carplayStartCalls++
    features.start('carplay', {
      device: fakeDevice, format: 'bgra8unorm', living: alive,
      minimap: () => minimap, radio: () => null, hour: () => 12,
      district: () => 'Downtown', cameraFeed: () => null, enabled: () => alive.seatEnabled,
    })
  }
  const controls = input(document.getElementById('c'))
  const graphics = { presets: [], features: [], chosen: () => 'high', choose: noop, enabled: () => true, toggle: noop }
  const baseDeps = {
    compat: { target: globalThis.engine },
    awaitBootGate: async () => {},
    query: new URLSearchParams(''), canvas: document.getElementById('c'), laid: { w: 1280, h: 720 },
    device: fakeDevice, core: stubProxy(), getInner: () => stubProxy(), world: { stats: { wanted: 0, stale: 0, ready: 1 } },
    march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0, air: {}, frameInterp: false, setLookTheme: noop, sun: { undrawn: 0, spoiled: 0 } },
    farModel: { whole: true, left: noop }, far: null, joined: null,
    over: { notice: noop, status: noop, say: noop, watch: () => noop, panel: () => document.createElement('div') }, controls, own: { keys: new Map() },
    pwa: { theme: { update: noop }, wakeLock: { release: noop, engage: noop }, install: undefined, registerSw: noop },
    pacing: { governor: { pinned: false, pin: noop, unpin: noop } }, graphics, engineGraphics: {},
    windowEffectSetting: { modes: ['off'], get: () => 'off', set: noop }, getWindowEffect: () => 'off', setWindowEffect: noop,
    onSettingsOpenChanged: noop, shooterApi: { experimentalTools: false, setExperimentalTools: noop, combatHitmarkers: false, setCombatHitmarkers: noop },
    engineSounds: ['off'], getEngineSound: () => 'off', setEngineSound: noop,
    audio: { get: () => ({ master: 1, sfx: 1, engine: 1, voice: 1, radio: 1, music: 1, muted: false }), set: () => ({}), subscribe: () => noop },
    soundEnabled: false, getSoundVoice: () => null, getEars: () => null, openRadioPicker: noop,
    podiumHost: false, agreed: () => false, grid: [16, 16, 16], nearMain: async () => true,
    first: null, firstEye: () => ({ at: [0, 0, 0], yaw: 0, pitch: 0, fov: 70 }), firstStill: () => true,
    arrivalAsked: true, boardsWanted: false, boardsPromise: Promise.resolve(null),
    directLL: false, deliveryAsked: false, introAsked: false, scenarioAsked: '', marksAsked: false, markRoads: noop,
    afterNearPaint: Promise.resolve(), neighborhoodReady: Promise.resolve(), finishLoading: noop, unveil: null, noWayIn: noop, setDeaf: noop,
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, began: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    view: () => ({ eye: [0, 0, 0], fwd: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0] }), jumpEye: noop, jumped: noop, project: () => null,
    getFov: () => 70, setFov: noop, getScale: () => 1, setScale: noop,
    getRests: () => 0, setRests: noop, getResting: () => false,
    getAhead: () => null, setAhead: noop, getAheadOn: () => false, setAheadOn: noop, setShot: noop,
    getWay: () => null, setWay: noop, getMeant: () => false, getAskedAct: () => false, setAskedAct: noop,
    watchers: new Set(), isLost: () => true, seen: { near: 1, whole: 1 }, sunRoom: () => ({}), probePixels: noop, resetTaa: noop,
    getHour: () => 12, setHour: noop, setSky: noop, ownLight: {},
    setMood: noop, getResetInProgress: () => false, askReset: noop, behindNames: () => [],
    worldOn: Object.assign(noop, { reset: noop }), lifeOn: Object.assign(noop, { reset: noop }), getStreetLife: () => null,
    setPortal: noop, getMapSys: () => minimap, ensureMapSystem: async () => minimap, ensureMap: async () => minimap,
    carplay, ensureCarplay,
    getPillars: () => null, startPillars: async () => null, makesHere: new Set(), connecting: { on: false },
    getSound: () => null, setSound: noop, getRadio: () => null, startMusic: noop, getMusic: () => null,
    alive, mover: { postMessage: noop }, getShadow: () => null, warm: async () => true, warmLife: noop, lifeWarm: {},
    getSigns: () => [], getSignboards: () => null, signs: { list: () => [] },
    carSummon: { prewarm: noop }, summonCarNow: async () => {},
    getTools: () => [{ name: 'Hammer' }], getTool: () => 0, pickTool: noop, staff: { held: false },
    falling: {}, smoke: {}, debris: {}, me: { on: true, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, view: 'behind', visible: true },
    loading: { progress: noop }, getTelemetry: () => null, ensureTelemetry: async () => null, getFeedback: () => null,
    onEntryCtrl: noop, lists: async () => ({}), resetting: new Set(), behindSettled: async () => {},
    experimentalNames: new Set(['Torch']),
    getExperimentalTools: () => false, setExperimentalTools: noop,
    getCombatHitmarkers: () => false, setCombatHitmarkers: noop,
  }
  createLocalRealmUi(new Proxy(baseDeps, { get: (t, p) => p in t ? t[p] : stubProxy() }))
  window.__localHarness = { alive, carplay, minimap, carplayStarts: () => carplayStartCalls }
</script></body></html>`

  const lCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const lPage = await lCtx.newPage()
  const lErrors = []
  lPage.on('pageerror', (e) => lErrors.push(String(e)))
  await lPage.route('**/__local-driver-cam__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: LOCAL_DRIVER_CAM_HARNESS }))
  await lPage.goto(`${server.url}/__local-driver-cam__`)
  await lPage.waitForFunction(() => Boolean(globalThis.engine?.realmControls) && performance.now() > 400, null, { timeout: 10_000 })

  const lInit = await lPage.evaluate(() => ({
    checked: Boolean(document.querySelector('.acc-experimental-driver-cam')?.checked),
    seatEnabled: window.__localHarness.alive.seatEnabled,
    hasUnit: window.__localHarness.carplay.unit !== null,
    docked: window.__localHarness.minimap.carPlayDocked,
    starts: window.__localHarness.carplayStarts(),
  }))
  check(!lInit.checked && !lInit.seatEnabled && !lInit.hasUnit && !lInit.docked && lInit.starts === 0,
    `local-ui starts with driver cam checkbox off and CarPlay unstarted (${JSON.stringify(lInit)})`)

  // Enable via the real Settings checkbox without reloading -> local-ui.ts calls ensureCarplay() & setSeat(true)
  await lPage.evaluate(() => globalThis.engine.realmControls.fold(false))
  await lPage.click('#esc-tab-controls')
  await lPage.click('label:has(input.acc-experimental-driver-cam)')
  await lPage.waitForFunction(() => Boolean(window.__localHarness.carplay.unit), null, { timeout: 5_000 })
  await lPage.evaluate(() => { window.__localHarness.alive.enterSeat(); window.__localHarness.carplay.unit?.frame(0.016, false, 12) })
  const lEnabled = await lPage.evaluate(() => ({
    checked: Boolean(document.querySelector('.acc-experimental-driver-cam')?.checked),
    seatEnabled: window.__localHarness.alive.seatEnabled,
    inside: window.__localHarness.alive.inside,
    hasUnit: window.__localHarness.carplay.unit !== null,
    enabled: Boolean(window.__localHarness.carplay.unit?.enabled),
    state: window.__localHarness.carplay.unit?.state ?? null,
    docked: window.__localHarness.minimap.carPlayDocked,
    starts: window.__localHarness.carplayStarts(),
  }))
  check(lEnabled.checked && lEnabled.seatEnabled && lEnabled.inside && lEnabled.hasUnit && lEnabled.enabled && lEnabled.state?.active && lEnabled.state?.visible && lEnabled.docked && lEnabled.starts === 1,
    `local-ui checkbox enables seat, lazily starts CarPlay, and docks minimap (${JSON.stringify(lEnabled)})`)

  // Uncheck mid-drive without reloading -> local-ui.ts exits seat, disables CarPlay, and undocks minimap
  await lPage.click('label:has(input.acc-experimental-driver-cam)')
  const lDisabled = await lPage.evaluate(() => ({
    checked: Boolean(document.querySelector('.acc-experimental-driver-cam')?.checked),
    seatEnabled: window.__localHarness.alive.seatEnabled,
    inside: window.__localHarness.alive.inside,
    hasUnit: window.__localHarness.carplay.unit !== null,
    enabled: Boolean(window.__localHarness.carplay.unit?.enabled),
    state: window.__localHarness.carplay.unit?.state ?? null,
    docked: window.__localHarness.minimap.carPlayDocked,
  }))
  check(!lDisabled.checked && !lDisabled.seatEnabled && !lDisabled.inside && lDisabled.hasUnit && !lDisabled.enabled && !lDisabled.state?.active && !lDisabled.state?.visible && !lDisabled.docked,
    `local-ui checkbox uncheck exits seat, disables CarPlay, and undocks minimap (${JSON.stringify(lDisabled)})`)

  // Re-check without reloading -> restores seat, re-enables controller without re-creating it, and re-docks minimap
  await lPage.click('label:has(input.acc-experimental-driver-cam)')
  await lPage.evaluate(() => { window.__localHarness.alive.enterSeat(); window.__localHarness.carplay.unit?.frame(0.016, false, 12) })
  const lReenabled = await lPage.evaluate(() => ({
    checked: Boolean(document.querySelector('.acc-experimental-driver-cam')?.checked),
    seatEnabled: window.__localHarness.alive.seatEnabled,
    inside: window.__localHarness.alive.inside,
    hasUnit: window.__localHarness.carplay.unit !== null,
    enabled: Boolean(window.__localHarness.carplay.unit?.enabled),
    state: window.__localHarness.carplay.unit?.state ?? null,
    docked: window.__localHarness.minimap.carPlayDocked,
    starts: window.__localHarness.carplayStarts(),
  }))
  check(lReenabled.checked && lReenabled.seatEnabled && lReenabled.inside && lReenabled.hasUnit && lReenabled.enabled && lReenabled.state?.active && lReenabled.state?.visible && lReenabled.docked && lReenabled.starts === 1,
    `local-ui checkbox re-enable restores seat, CarPlay, and minimap docking (${JSON.stringify(lReenabled)})`)

  check(lErrors.length === 0, `zero page errors in local-ui driver cam test (${lErrors.join('; ')})`)
  await lCtx.close()
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`\n${failures.length} shooter-hud-sens check(s) failed`)
  process.exit(1)
}
console.log('\nevery shooter-hud-sens check passed')
