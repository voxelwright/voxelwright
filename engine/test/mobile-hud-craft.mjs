// The phone's HUD in the v1 hardware craft (#1333, the owner's refs 50, 54 and 55), on foot and driving, upright
// (390 x 844) and on its side (844 x 390), with real safe areas:
//
//   - Every touch key is a chamfered octagonal lens of frosted smoked glass painted on a child (.hud-lens), never
//     clipped on the key itself, so the key's whole box still takes the thumb, corners included. Reduced transparency
//     and the Comfort switch make it opaque. A press sinks it to 0.96 and blooms its accent (Gas Emerald, Brake
//     Vermilion, Boost Ice Cyan).
//   - On foot: no Make, Car or Fly key; Shoot, Aim, Jump, Reload and the weapon key in the right thumb's arc (Aim and
//     Reload only while armed), the get-in lens only beside a car; Radio (a waveform that moves only while music
//     plays), Phone and Settings in one row at the top right, the weapon strip under them while armed and the stars
//     under that; the shooter's other read-out, which stood under the arrival banner on a phone on its side, is gone.
//   - Driving: the rail in two rows upright (Phone and Settings over Horn, Radio, Camera and Exit) and one row of six on its
//     side; the round tachometer docked just right of the 2:1 minimap; Exit is the door and arrow, Radio the waveform.
//   - Nothing meets anything (the flight recorder's own overlap test), every key is 44 px or more, all inside the safe
//     area.
//
// It lays out the real keys (realm-ui.ts, play-hud.ts, drive-touch.ts), the real tachometer (living.ts) and police
// read-outs (police-ui.ts), with index.html's, the kit's, the minimap's, the phone's and the arrival's styles, in headless
// Chromium; the phone's and radio's keys, the minimap's frame and the street's name are their markup alone. No GPU.
// Presses are real touches (CDP), held while the lens is read.
//
//   node test/mobile-hud-craft.mjs [--shots <dir>]
import { chromium } from 'playwright'
import { readFileSync, mkdirSync } from 'node:fs'
import { auditHudLayout } from '../page/recorder.ts'
import { arg, here, serve } from './kit.mjs'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// index.html's own styles (the tachometer's dock, the drive-hud panel), as the page has them.
const pageCss = [...readFileSync(`${here}page/index.html`, 'utf8').matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
// The kit's sheet, which realm-ui.ts links after them (the test server does not serve .css): the machined housings'
// smoked glass (.vx-machined) and the finish's tokens come from it.
const kitCss = readFileSync(`${here}kit/voxelmorphism.css`, 'utf8')
// The styles of the modules whose panels stand in the HUD and are not built here (the arrival's title, the minimap's
// frame, the phone's key): each module's STYLE template, which has no interpolation, evaluated as the module does.
const moduleCss = (name) => {
  if (name === 'minimap') return readFileSync(`${here}page/minimap/minimap.css`, 'utf8')
  const body = /const STYLE = \/\* css \*\/ `([\s\S]*?)\n`/.exec(readFileSync(`${here}page/${name}.ts`, 'utf8'))[1]
  return Function(`return \`${body}\``)()
}
const entryCss = ['entry', 'minimap', 'phone'].map(moduleCss).join('\n')
const mapMarkup = /mmRoot\.innerHTML = \/\* html \*\/ `([\s\S]*?)`/.exec(readFileSync(here + 'page/minimap/system.ts', 'utf8'))[1]
const radioTunerCss = /style\.textContent = `([\s\S]*?)\n`/.exec(readFileSync(`${here}page/radio-tuner.ts`, 'utf8'))[1]

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>${pageCss}</style>
<style>${kitCss}</style>
<style>${entryCss}</style>
<style>${radioTunerCss}</style>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  /* A busy street to frost: sky, facades and a white crosswalk. */
  body { background: linear-gradient(180deg, #7fb4e6 0 34%, transparent 34%), repeating-linear-gradient(90deg, #e9d6a8 0 60px, #b8564a 60px 120px, #6f8f7c 120px 170px), #444; }
  body::after { content: ''; position: fixed; left: 0; right: 0; bottom: 0; height: 46%; background: repeating-linear-gradient(90deg, #fafafa 0 34px, #55595e 34px 62px); }
  canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }
  /* Stand-ins for panels other modules own: as they stand before play-hud places them. */
  /* (The minimap's frame is minimap.ts's own; the map in it is not drawn here.) */
</style></head>
<body><canvas id="c"></canvas>
<div id="minimap">${mapMarkup}</div>
<div id="over">
  <div data-panel="phone-trigger"><button class="vx-button ph-trig" type="button" aria-label="Open phone"><svg class="ph-ic" viewBox="0 0 20 20" width="18" height="18"><rect x="6" y="2" width="8" height="16" rx="2" fill="none" stroke="currentColor"/></svg><span class="ph-trig-badge">3</span></button></div>
  <div data-panel="radio-trigger"><button class="vx-button rt-trig" type="button" aria-label="Open Radio" data-radio-waveform="1"></button></div>
  <div data-panel="radio-toast" hidden><span class="rt-note">♪</span><div class="rt-copy"><div class="rt-top"><span class="rt-name">BAY FM</span></div></div></div>
  <div data-panel="summon"><button class="vx-button" type="button">Car</button></div>
  <div data-panel="living"></div>
  <div data-panel="drive-hud"></div>
  <div data-panel="north-beach" hidden></div>
  <div data-panel="free-roam" hidden><div class="vx-event-banner vx-machined" data-vx-glass><span class="vx-event-banner-title">COLUMBUS DRIFT</span><span class="vx-event-banner-detail">Hold a 40 m slide</span></div><div class="nb-actions"><button class="vx-hw-key" data-vx-kind="main" type="button">Line up</button><button class="vx-hw-key" type="button">Later</button></div></div>
  <div data-panel="stunts" data-state="active" data-slot="event" data-tone="stunt" data-hud-clear><div class="st-row"><span class="st-label">Drift chain</span><span class="st-score">12,450</span><span class="st-mult" data-tier="3">x3</span></div><div class="st-chain">Near miss + Air + Drift</div><div class="st-bar"><i></i></div></div>
</div>
<div id="ask"><div id="ask-row"><span class="ask-voxel"></span></div></div>
<div id="entry-title"><div class="et-main">Welcome back</div><div class="et-sub">Washington Square</div></div>
<div id="where" style="position:fixed;left:16px;bottom:14px;font:600 15px system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #000c;pointer-events:none;z-index:5"><div>Columbus Ave · 626 Vallejo St</div></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { offerEnter, offerInteraction } from '/page/hud-enter.ts'
  window.__offer = offerInteraction
  import { driveTouch } from '/page/drive-touch.ts'
  import { driveReadout } from '/page/living.ts'
  import { createPoliceHud } from '/games/voxels-world/src/police-ui.ts'
  import { garageUi } from '/games/voxels-world/places/sf/garage-ui.ts'
  import { runBanner } from '/games/voxels-world/places/sf/north-beach-ui.ts'
  import { wrapLabel } from '/kit/src/components/util.js'
  import { createRadioWaveMarkup } from '/page/radio-tuner.ts'
  // Radio's key on foot as main/local-ui.ts fills it when the quick tuner is there.
  document.querySelector('.rt-trig').innerHTML = createRadioWaveMarkup('Radio').replace('rt-oct-lbl', 'rt-trig-lbl') + '<span class="rt-trig-kbd">N</span><span class="rt-trig-dot" hidden></span>'
  // The police's read-outs as police-ui.ts builds them: two stars, and health at 40% (shown below half).
  const police = createPoliceHud(document.body)
  const snap = { phase: 'wanted', stars: 2, heat: 0.5, seen: true, health: 40, maxHealth: 100, barProgress: 0, barKind: 'none', vehicleSwappedUnseen: false, layingLowIndoors: false, fixerReady: false, fixerCooldown: 0, fixerDialing: false, cruisers: 1, officers: 2, officersDown: 0, cruisersWrecked: 0, lastKnown: [0, 0, 0], time: 0, hitFlash: 0, outcomeTimer: 0 }
  police.update(snap)
  window.__police = () => police.update({ ...snap, time: performance.now() / 1000 })
  // The tachometer as living.ts builds it, at 74 mph in third with most of the boost left.
  const tach = driveReadout(document.querySelector('[data-panel="drive-hud"]'), { storage: null, events: null })
  tach.update(119, 3, 0.62, true, 0.7)
  // The garage's goal line as features/garages.ts sets it for the K3's delivery.
  const garage = garageUi({ pick() {}, spray() {}, finish() {} })
  window.__goal = (g) => garage.goal(g)
  // The live voxel kit taking keys up: its own wrapLabel moves every child but its canvas into .vx-label.
  window.__wrap = (selector) => [...document.querySelectorAll(selector)].map((el) => { wrapLabel(el) }).length
  window.__beside = (on) => offerEnter('beside', on ? { verb: 'drive', name: 'Toro Furia', enter: () => {} } : null)
  const controls = input(document.getElementById('c'), { phone: true })
  const watchers = new Set()
  const tools = ['Hammer', 'Charge', 'Rifle', 'Laser']
  let hour = 12, tool = 2
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => hour, setHour: (h) => { hour = h }, east: () => 0,
    tools, tool: () => tool, pickTool: (i) => { tool = i }, reset: () => {}, watch: (fn) => watchers.add(fn),
  })
  const up = ui.root.querySelector('.act .up')
  up.before(Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' }))
  ui.root.querySelector('.act .down').hidden = true
  const me = { get on() { return true }, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true } }
  const hud = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => tool, pickTool: (i) => { tool = i }, watch: (fn) => watchers.add(fn), engaged: () => true })
  window.__hud = hud
  window.__tool = (i) => { tool = i }
  // The car's keys as living.ts makes them: the rail, then the thumbs' clusters (drive-touch.ts).
  const touch = driveTouch({ input: controls, storage: null })
  const util = Object.assign(document.createElement('div'), { className: 'drive-util' })
  for (const [act, words] of [['horn', 'Horn'], ['radio', 'Radio'], ['cam', 'Cam'], ['leave', 'Get off'], ['repair', 'Repair']]) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button', textContent: words })
    b.dataset.act = act
    if (act === 'repair') b.hidden = true
    // Radio's, as living.ts makes it for the quick tuner.
    if (act === 'radio') { b.dataset.radioWaveform = '1'; b.innerHTML = createRadioWaveMarkup() }
    util.append(b)
  }
  window.__drive = (on) => {
    const html = document.documentElement
    html.classList.toggle('riding', on)
    html.classList.toggle('driving', on)
    const living = document.querySelector('[data-panel="living"]')
    if (on) living.replaceChildren(util, ...touch.show(true))
    else { touch.show(false); living.replaceChildren() }
  }
  window.__repair = (on) => {
    const btn = util.querySelector('[data-act="repair"]')
    if (btn) btn.hidden = !on
  }
  window.__mission = (on) => {
    const panel = document.querySelector('[data-panel="free-roam"]')
    if (panel) panel.hidden = !on
  }
  // The street offer as its own module builds it (#2437).
  const strip = document.querySelector('[data-panel="north-beach"]'), no = () => {}
  const offer = runBanner({ panel: () => strip }, no, no, no, no, no)
  window.__street = (on) => { if (on) offer.invite(); else strip.hidden = true }
  window.__stuntPop = (on) => {
    document.querySelector('[data-panel="stunts"]')?.classList.toggle('pop', on)
  }
  window.__stuntText = (label, score, mult) => {
    const p = document.querySelector('[data-panel="stunts"]')
    if (!p) return
    p.querySelector('.st-label').textContent = label
    p.querySelector('.st-score').textContent = score
    p.querySelector('.st-mult').textContent = mult
  }
  window.__driveTouch = (patch) => {
    touch.set(patch)
    const living = document.querySelector('[data-panel="living"]')
    if (document.documentElement.classList.contains('driving')) living.replaceChildren(util, ...touch.show(true))
  }
  window.__hudMode = (mode) => {
    document.documentElement.dataset.hud = mode
  }
  window.__tick = async () => {
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 270))
      for (const fn of watchers) fn(16)
      window.__police()
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    }
  }
  window.__ready = true
</script></body></html>`

const SCREENS = [
  { name: '390 x 844 upright', width: 390, height: 844, safe: { top: 47, right: 0, bottom: 34, left: 0 }, portrait: true },
  { name: '844 x 390 on its side', width: 844, height: 390, safe: { top: 0, right: 47, bottom: 21, left: 47 }, portrait: false },
  // The phones the field recorder saw collide (#1734, #1924): 826 x 378 both with zero insets (physical iPhone trace) and notched, plus 932 x 430.
  { name: '826 x 378 on its side (zero insets)', width: 826, height: 378, safe: { top: 0, right: 0, bottom: 0, left: 0 }, portrait: false },
  { name: '826 x 378 on its side', width: 826, height: 378, safe: { top: 0, right: 47, bottom: 21, left: 47 }, portrait: false },
  { name: '932 x 430 on its side', width: 932, height: 430, safe: { top: 0, right: 59, bottom: 21, left: 59 }, portrait: false },
]
const ARMED = { weaponName: 'Rifle', active: true, spreadRad: 0.002, moveSpeed: 0, accurateThreshold: 15.5, accurate: true, recoilPitchDeg: 0, recoilYawDeg: 0, mag: 28, magSize: 30, reserve: 90, reloading: false, hasScope: false, zoomStage: 0, zoomFactor: 1, ads: false, fovDeg: 70 }

const ARC = '#realm .act :is(.use, .shoot, .reload, .aim, .cover, .up, .down, .walks, .toolkey, .drive)'
const TOP = '#realm .fold, [data-panel="phone-trigger"] .ph-trig, [data-panel="radio-trigger"] .rt-trig'
const PODS = '#realm .held, #minimap, .police-hud .ph-health, .police-hud .ph-wanted, [data-panel="ammo-vitals"], #where'
const DRIVE = '#garage-goal, [data-panel="free-roam"] :is(.vx-event-banner, .vx-hw-key), [data-panel="north-beach"] :is(.vx-event-banner, .vx-hw-key), [data-panel="stunts"], [data-panel="living"] .vx-button, [data-panel="living"] .dt-wheel, #realm .fold, [data-panel="phone-trigger"] .ph-trig, [data-panel="radio-trigger"] .rt-trig, #minimap, .police-hud .ph-health, .police-hud .ph-wanted, [data-panel="drive-hud"] :is(.dh-dial, .dh-drift, .dh-cam, .dh-note), #where'

/** What is shown of `selector`: name, box, whether it is a key (a lens is expected) and what its lens looks like. */
const look = (page, selector) => page.evaluate((selector) => {
  const name = (el) => el.dataset.act ? `[${el.dataset.act}]` : el.id ? `#${el.id}` : el.matches('.held') ? '.held' : el.matches('[data-panel="stunts"]') ? '#stunts' : `.${[...el.classList].filter((c) => !c.startsWith('vx-'))[0] ?? el.tagName}`
  return [...document.querySelectorAll(selector)]
    .filter((el) => !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 1)
    .map((el) => {
      const b = el.getBoundingClientRect()
      const lenses = el.querySelectorAll(':scope > .hud-lens')
      const lens = el.firstElementChild?.classList.contains('hud-lens') ? el.firstElementChild : null
      const ls = lens && getComputedStyle(lens)
      // The key's corner, 3 px in: still the key's (the octagon is painted, not cut).
      const hit = document.elementFromPoint(b.left + 3, b.top + 3)
      return {
        name: name(el), left: b.left, top: b.top, right: b.right, bottom: b.bottom, reticle: false, modal: false,
        // (The weapon strip is a button on a desk; by touch it is a read-out and takes no touch.)
        key: el.matches('.vx-button, button') && !el.matches('.held'), lenses: lenses.length, firstIsLens: !!lens,
        keyClip: getComputedStyle(el).clipPath, lensClip: ls?.clipPath ?? '', blur: ls ? (ls.backdropFilter || ls.webkitBackdropFilter || '') : '', glass: ls?.backgroundColor ?? '',
        // A mission strip's key is the kit's own keycap, not a lens.
        cap: el.matches('.vx-hw-key'),
        corner: !!hit && (hit === el || el.contains(hit)), hit: hit ? name(hit) : 'nothing',
      }
    })
}, selector)

/**
 * The kit wraps every key's children (its lens and gear with them) into .vx-label, and the HUD's next passes (every
 * 250 ms) must leave each key one lens, its first child again, and Settings one gear: counted over all descendants, as a
 * copy left inside .vx-label is still painted.
 */
const wrapped = async (page, selector, what) => {
  const n = await page.evaluate(async (s) => { const n = window.__wrap(s); await window.__tick(); return n }, selector)
  const keys = await page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => ({
    name: el.dataset.act ?? [...el.classList].filter((c) => !c.startsWith('vx-'))[0] ?? el.tagName,
    wrapped: !!el.querySelector(':scope > .vx-label'), lenses: el.querySelectorAll('.hud-lens').length,
    first: !!el.firstElementChild?.classList.contains('hud-lens'), fold: el.matches('.fold'), gears: el.querySelectorAll('.ic-gear').length,
  })), selector)
  const bad = keys.filter((k) => !(k.wrapped && k.lenses === 1 && k.first && k.gears === (k.fold ? 1 : 0)))
  check(n > 0 && keys.some((k) => k.fold) && bad.length === 0, `${what}: wrapped by the kit, each key still has one lens, first, and Settings one gear (${bad.map((k) => `${k.name} lenses ${k.lenses} gears ${k.gears} first ${k.first}`).join('; ') || `${keys.length} keys`})`)
}

/** A thumb held on `selector`'s middle (a real touch, not a state set by hand): what its lens shows meanwhile. */
const thumbOn = async (page, cdp, selector) => {
  const [x, y] = await page.evaluate((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2] }, selector)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
  await new Promise((r) => setTimeout(r, 200))
  const out = await page.evaluate((s) => { const k = document.querySelector(s), lens = k.querySelector(':scope > .hud-lens'); return { scale: getComputedStyle(lens).transform, accent: getComputedStyle(k).getPropertyValue('--lens-accent').trim() } }, selector)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await new Promise((r) => setTimeout(r, 200))
  return out
}

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  for (const screen of SCREENS) {
    const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, hasTouch: true, isMobile: true })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => errors.push(String(e)))
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: screen.safe }).catch(() => null)
    await page.route('**/__mobile-hud__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__mobile-hud__?kit=plain`)
    await page.waitForFunction(() => window.__ready === true)
    console.log(`\n${screen.name}`)
    const shot = async (what) => { if (shots) await page.screenshot({ path: `${shots}/${screen.name.replace(/[^a-z0-9]+/gi, '-')}-${what}.png` }) }
    const layout = (items, what) => {
      const audit = auditHudLayout(items, [screen.width, screen.height], screen.safe)
      check(audit.overlaps.length === 0, `${what}: nothing meets anything (${audit.overlaps.map((o) => `${o.a} x ${o.b} ${o.overlapPx} px²`).join(', ') || 'clear'})`)
      check(audit.safeViolations.length === 0, `${what}: all inside the safe area (${audit.safeViolations.map((v) => `${v.element} ${v.edges}`).join(', ') || 'inside'})`)
      const small = items.filter((k) => k.key && Math.min(k.right - k.left, k.bottom - k.top) < 44)
      check(small.length === 0, `${what}: every key 44 px or more (${small.map((k) => `${k.name} ${Math.round(k.right - k.left)}x${Math.round(k.bottom - k.top)}`).join(', ') || 'all'})`)
      const keys = items.filter((k) => k.key && !k.cap)
      const bad = keys.filter((k) => !(k.lenses === 1 && k.firstIsLens && /polygon/.test(k.lensClip) && /blur/.test(k.blur) && k.keyClip === 'none' && k.corner))
      check(keys.length > 0 && bad.length === 0, `${what}: each key is one frosted octagonal lens, its corners still the key's (${bad.map((k) => `${k.name} lenses ${k.lenses} clip ${k.lensClip.slice(0, 12)} blur ${k.blur || 'none'} key-clip ${k.keyClip} corner ${k.corner ? 'own' : k.hit}`).join('; ') || `${keys.length} keys`})`)
    }

    // ── On foot, armed, beside a car ──
    // (Just arrived: the arrival's title is up at the top, #1333's banner that stood on the weapon read-out on its side.)
    await page.evaluate(async (armed) => { document.getElementById('entry-title').classList.add('on'); window.__hud.setShooter(armed); window.__tool(2); window.__beside(true); await window.__tick() }, ARMED)
    const foot = await look(page, `${ARC}, ${TOP}, ${PODS}, #entry-title`)
    await shot('on-foot-armed')
    layout(foot, 'on foot, armed, beside a car')
    // The station notice shows as the place loads, gun in hand: a pill, never stretched between a top and a bottom,
    // and clear of the weapon strip and wanted stars in both upright and landscape layouts.
    const armedToast = await page.evaluate(async () => {
      const el = document.querySelector('[data-panel="radio-toast"]')
      el.hidden = false
      el.classList.add('show')
      await new Promise((r) => requestAnimationFrame(r))
      const r = el.getBoundingClientRect()
      const held = document.querySelector('#realm .held')?.getBoundingClientRect()
      const wanted = document.querySelector('.police-hud .ph-wanted')?.getBoundingClientRect()
      const arcTop = Math.min(...[...document.querySelectorAll('#realm .act button')].filter((b) => b.checkVisibility()).map((b) => b.getBoundingClientRect().top))
      const out = {
        armed: document.documentElement.classList.contains('shooter-hud'),
        height: Math.round(r.height),
        belowHeld: held ? Math.round(r.top - held.bottom) : null,
        belowWanted: wanted && wanted.height > 0 ? Math.round(r.top - wanted.bottom) : null,
        aboveArc: Number.isFinite(arcTop) ? Math.round(arcTop - r.bottom) : null,
      }
      el.classList.remove('show')
      el.hidden = true
      return out
    })
    check(armedToast.armed && armedToast.height > 0 && armedToast.height < 64, `armed on foot, radio-toast does not stretch vertically (${JSON.stringify(armedToast)})`)
    check((armedToast.belowHeld ?? 0) >= 0 && (armedToast.belowWanted ?? 0) >= 0 && (armedToast.aboveArc ?? 0) >= 0, `armed on foot, radio-toast clears the weapon strip, wanted stars, and thumb arc (${JSON.stringify(armedToast)})`)
    const names = foot.map((k) => k.name)
    check(['.shoot', '.aim', '.reload', '.up', '.toolkey', '.drive'].every((n) => names.includes(n)), `the arc: Shoot, Aim, Reload, Jump, the weapon key and the get-in lens (${names.join(' ')})`)
    const gone = await page.evaluate(() => ['#ask', '#ask-row', '[data-panel="summon"] button', '#realm .act .walks', '[data-panel="ammo-vitals"]'].filter((s) => document.querySelector(s)?.checkVisibility({ visibilityProperty: true, opacityProperty: true })))
    check(gone.length === 0, `no Make, no Car, no Fly, and no second weapon read-out (${gone.join(', ') || 'none shown'})`)
    const top = (n) => foot.find((k) => k.name === n)
    const row = ['.rt-trig', '.ph-trig', '.fold'].map(top)
    check(row.every(Boolean) && row.every((k) => Math.abs(k.top - row[0].top) < 1) && row[0].right <= row[1].left && row[1].right <= row[2].left && Math.abs(row[2].right - (screen.width - screen.safe.right - 14)) < 1.5,
      `Radio, Phone, Settings in one row in the top right corner (${row.map((k) => k && `${k.name}@${Math.round(k.left)},${Math.round(k.top)}`).join(' ')})`)
    const held = top('.held'), wanted = top('.ph-wanted')
    check(!!held && held.top >= row[0].bottom && held.right > screen.width - screen.safe.right - 20, `the weapon strip under the row (${held ? `${Math.round(held.left)},${Math.round(held.top)}` : 'not shown'})`)
    check(!!wanted && !!held && wanted.top >= held.bottom && wanted.right > screen.width - screen.safe.right - 20, `the stars under the weapon strip (${wanted ? `${Math.round(wanted.left)},${Math.round(wanted.top)}` : 'not shown'})`)
    // The weapon strip is smoked glass, dark under its words, as on a desk (#1376), not a bare light plate.
    const strip = await page.evaluate(() => getComputedStyle(document.querySelector('#realm .held')).backgroundColor)
    const [sr, sg, sb] = (strip.match(/[\d.]+/g) ?? []).map(Number)
    check(sr + sg + sb < 200, `the weapon strip is dark smoked glass under its words (${strip})`)
    const map = top('#minimap'), health = top('.ph-health')
    check(!!map && Math.abs((map.right - map.left) / (map.bottom - map.top) - 2) < 0.02 && map.left < screen.width / 3, `the minimap is 2:1 at the top left (${map ? `${Math.round(map.right - map.left)}x${Math.round(map.bottom - map.top)}` : 'not shown'})`)
    check(!!health && !!map && health.top >= map.bottom && health.top - map.bottom <= 8 && Math.abs((health.right - health.left) - (map.right - map.left)) < 1, 'health is tucked right under it, its width')
    const shoot = await page.evaluate(() => getComputedStyle(document.querySelector('#realm .act .shoot > .hud-lens')).backgroundColor)
    check(/^rgba?\(255, 79, 36/.test(shoot), `Shoot is the Vermilion primary (${shoot})`)

    // Radio's waveform moves only while music plays, and its five bars are staggered rather than in lockstep.
    const wave = (playing) => page.evaluate(async (playing) => {
      document.querySelector('.rt-trig').classList.toggle('playing', playing)
      await new Promise((r) => requestAnimationFrame(r))
      const bars = [...document.querySelectorAll('[data-panel="radio-trigger"] .rt-wave i')]
      return {
        bars: bars.length,
        moving: bars.filter((i) => getComputedStyle(i).animationName === 'rt-wave').length,
        delays: new Set(bars.map((i) => getComputedStyle(i).animationDelay)).size,
        icon: document.querySelector('.rt-trig-ic')?.checkVisibility(),
      }
    }, playing)
    const still = await wave(false), live = await wave(true)
    check(still.bars === 5 && still.moving === 0 && live.moving === 5 && live.delays === 5 && !still.icon, `Radio is the waveform: still while off, all five bars moving with staggered delays while music plays (${JSON.stringify({ still, live })})`)
    await wave(false)

    // Held Radio key routes vermilion glow/fill through the octagonal .hud-lens instead of a rectangular box-shadow/background.
    const heldRadio = await page.evaluate(async () => {
      const btn = document.querySelector('[data-panel="radio-trigger"] .rt-trig')
      btn.classList.add('is-radio-held')
      await new Promise((r) => requestAnimationFrame(r))
      const bs = getComputedStyle(btn)
      const ls = getComputedStyle(btn.querySelector(':scope > .hud-lens'))
      const out = { bg: bs.backgroundColor, shadow: bs.boxShadow, accent: bs.getPropertyValue('--lens-accent').trim(), lensBg: ls.backgroundColor }
      btn.classList.remove('is-radio-held')
      return out
    })
    check(heldRadio.bg === 'rgba(0, 0, 0, 0)' && heldRadio.shadow === 'none' && /255,\s*79,\s*36/.test(heldRadio.accent) && /255,\s*79,\s*36/.test(heldRadio.lensBg),
      `held Radio key routes vermilion through .hud-lens with no rectangular background/box-shadow (${JSON.stringify(heldRadio)})`)

    // The press, by a real thumb held on Jump: the lens sinks to 0.96 and its accent blooms.
    const jump = await thumbOn(page, cdp, '#realm .act .up')
    check(/matrix\(0\.96, 0, 0, 0\.96/.test(jump.scale) && jump.accent !== 'transparent', `a thumb held on Jump sinks its lens to 0.96 and blooms it (${jump.scale}, ${jump.accent})`)

    // Reduced transparency (the Comfort switch): the same lens, opaque; the floating stick is not a lens.
    const solid = await page.evaluate(async () => {
      const html = document.documentElement
      html.dataset.vxSolid = '1'
      await new Promise((r) => requestAnimationFrame(r))
      const s = getComputedStyle(document.querySelector('#realm .act .up > .hud-lens'))
      const out = { glass: s.backgroundColor, blur: s.backdropFilter, stickLens: !!document.querySelector('#realm .float .hud-lens') }
      delete html.dataset.vxSolid
      return out
    })
    check(/^rgb\(/.test(solid.glass) && (solid.blur === 'none' || solid.blur === '') && !solid.stickLens, `reduced transparency: opaque lenses, the stick untouched (${JSON.stringify(solid)})`)

    // ── Holstered, away from the car: lean ──
    await page.evaluate(async () => { document.getElementById('entry-title').classList.remove('on'); window.__hud.setShooter(null); window.__tool(-1); window.__beside(false); await window.__tick() })
    const lean = await look(page, `${ARC}, ${TOP}, ${PODS}`)
    await shot('on-foot-holstered')
    layout(lean, 'on foot, holstered')
    const contextKey = await page.evaluate(async () => {
      let taps = 0
      const remove = window.__offer('Enter shop', () => taps++)
      await window.__tick()
      const key = document.querySelector('.vw-enter-key')
      const first = key.dataset.icon
      key.click()
      window.__beside(true)
      const wheel = key.dataset.icon
      window.__beside(false)
      const hand = key.dataset.icon
      remove()
      return [first, taps, wheel, hand, key.hidden, key.querySelectorAll('.hud-lens').length]
    })
    check(contextKey.join() === 'hand,1,wheel,hand,true,1', 'one lens follows the nearby interaction, yields to a car and clears on departure')
    const prompts = await page.evaluate(async () => {
      const remove = window.__offer('Enter shop', () => {})
      const result = []
      for (const input of ['keys', 'pad', 'touch']) {
        document.documentElement.dataset.input = input
        await window.__tick()
        result.push(document.querySelector('.vw-enter-hint:not([hidden]) kbd')?.textContent ?? '')
      }
      remove()
      return result
    })
    check(prompts.join() === 'E,Y,', 'the interaction hint follows keyboard, gamepad and touch on the same phone')
    const leanNames = lean.map((k) => k.name)
    const mapState = await page.evaluate(() => {
      const html = document.documentElement, map = document.getElementById('minimap')
      const housing = map.querySelector('.mm-housing'), realm = document.getElementById('realm')
      html.classList.add('mm-headed')
      housing.dataset.vxGpu = '1'
      const terrain = map.querySelector('.mm-gpu').getBoundingClientRect()
      const overlay = map.querySelector('.mm-ov').getBoundingClientRect()
      const head = map.querySelector('.mm-head').getBoundingClientRect()
      const aligned = terrain.top >= head.bottom - 1 &&
        Math.abs(terrain.top + terrain.bottom - overlay.top - overlay.bottom) < 1
      const ring = ['police-wanted', 'police-searching'].every(state => {
        const saved = map.className
        map.classList.remove('police-wanted', 'police-searching')
        map.classList.add(state)
        // Round the whole housing, header and map, not the map alone (#2437).
        const mark = getComputedStyle(map, '::after')
        const visible = mark.content !== 'none' && mark.boxShadow !== 'none' && ['top', 'right', 'bottom', 'left'].every((side) => parseFloat(mark[side]) === parseFloat(getComputedStyle(housing)[side]))
        map.className = saved
        return visible
      })
      realm.classList.add('choosing')
      const street = getComputedStyle(document.querySelector('#where > :first-child')).visibility === 'visible'
      realm.classList.remove('choosing')
      html.classList.remove('mm-headed')
      delete housing.dataset.vxGpu
      return { aligned, ring, street }
    })
    check(mapState.aligned, 'touch map and indicators share a viewport below the header')
    check(mapState.ring, 'both minimap status rings survive GPU handoff')
    check(mapState.street, 'the street line remains available when choosing hides the map')
    check(!leanNames.some((n) => ['.aim', '.reload', '.held', '.drive'].includes(n)), `holstered and away from cars: no Aim, Reload, weapon strip or get-in lens (${leanNames.join(' ')})`)

    // ── Driving ──
    // (Drifting, with the camera's name and a hint up under the dial: everything that stands round it at once.)
    await page.evaluate(async () => {
      window.__tool(2); window.__drive(true)
      window.__goal({ title: 'Deliver the K3', sub: 'Avenue Body Shop, South Van Ness Avenue' })
      for (const [sel, words] of [['.dh-cam', 'Close chase'], ['.dh-note', 'Hold Gas to drive']]) { const el = document.querySelector(`[data-panel="drive-hud"] ${sel}`); el.textContent = words; el.hidden = false }
      await window.__tick()
    })
    const drive = await look(page, DRIVE)
    await shot('driving')
    layout(drive, 'driving')
    const at = (n) => drive.find((k) => k.name === n)
    const goal = at('#garage-goal')
    check(!!goal, `the delivery's goal line is up while driving (${goal ? `${Math.round(goal.left)},${Math.round(goal.top)} ${Math.round(goal.right - goal.left)}x${Math.round(goal.bottom - goal.top)}` : 'not shown'})`)
    const rail = ['[horn]', '[radio]', '[cam]', '[leave]', '.ph-trig', '.fold'].map(at)
    check(rail.every(Boolean), `the rail: Horn, Radio, Camera, Exit, Phone, Settings (${drive.map((k) => k.name).join(' ')})`)
    if (rail.every(Boolean)) {
      const [horn, radio, cam, leave, phone, gear] = rail
      const same = (ks) => ks.every((k) => Math.abs(k.top - ks[0].top) < 1)
      if (screen.portrait) check(same([phone, gear]) && same([horn, radio, cam, leave]) && horn.top >= gear.bottom && cam.right <= leave.left && leave.right <= gear.right + 1, 'upright: Phone and Settings over Horn, Radio, Camera and Exit')
      else check(same(rail) && horn.right <= radio.left && radio.right <= cam.left && cam.right <= leave.left && leave.right <= phone.left && phone.right <= gear.left, 'on its side: one row of six, Horn to Settings')
    }
    const dial = at('.dh-dial'), dmap = at('#minimap')
    check(!!dial && !!dmap && dial.left >= dmap.right && dial.left - dmap.right <= 10 && Math.abs(dial.top - dmap.top) < 1 && dial.right - dial.left >= 76, `the tachometer is docked right of the minimap, as tall as it and the health strip (${dial ? `${Math.round(dial.left)},${Math.round(dial.top)} ${Math.round(dial.right - dial.left)} px` : 'not shown'})`)
    const pedals = await page.evaluate(() => ['gas', 'drift', 'brake', 'boost'].every(act => {
      const key = document.querySelector('.dt-cluster [data-act="' + act + '"]')
      const icon = key.querySelector('.hud-ic').getBoundingClientRect()
      const label = key.querySelector('.hud-lbl').getBoundingClientRect()
      return act === 'boost' ? icon.right <= label.left && label.height >= 13 : icon.bottom <= label.top
    }))
    check(pedals, 'pedal legends sit below their icons and Boost is beside its bolt')
    const engravings = await page.evaluate(() => {
      const pedal = document.querySelector('.dt-cluster .ic-gas')
      const holes = [...pedal.querySelectorAll('circle')].filter(c => c.getBoundingClientRect().width > 1)
      const bolt = document.querySelector('.dt-cluster [data-act="boost"] .hud-ic path')
      return holes.length === 8 && new Set(holes.map(c => c.cx.baseVal.value)).size === 2
        && getComputedStyle(bolt).fill === 'rgb(108, 234, 255)'
    })
    check(engravings, 'the accelerator has twin rows of perforations and Boost carries the solid cyan bolt')
    const tag = at('.dh-drift')
    check(!!dial && !!tag && Math.abs((tag.left + tag.right) / 2 - (dial.left + dial.right) / 2) < 2 && tag.top >= dial.bottom, `DRIFT stands centred under the dial (${tag ? `${Math.round(tag.left)}..${Math.round(tag.right)} under ${Math.round(dial?.left)}..${Math.round(dial?.right)}` : 'not shown'})`)
    if (screen.portrait) {
      for (const width of [375, 400, 412]) {
        await page.setViewportSize({ width, height: screen.height })
        await page.evaluate(() => window.__tick())
        const all = await look(page, DRIVE)
        const [d, h] = ['.dh-dial', '[horn]'].map(n => all.find(k => k.name === n))
        check(d && h && h.left - d.right >= 3, `${width}px: leave at least 3px between dial and the Horn target (${h && d ? h.left - d.right : 'missing'})`)
      }
      await page.setViewportSize({ width: screen.width, height: screen.height })
      await page.evaluate(() => window.__tick())
    }
    // On its side the goal keeps to the rail's row, between the dial and Horn: any taller, it hangs into the band where
    // notices and phone messages start. Also on the narrowest notched phone, 812 x 375.
    if (!screen.portrait) {
      // (The 812 x 375 squeeze keeps this screen's safe area, so only the phones narrower than 932 are squeezed to it.)
      for (const [width, height] of [[screen.width, screen.height], ...(screen.width < 900 ? [[812, 375]] : [])]) {
        await page.setViewportSize({ width, height })
        await page.evaluate(() => window.__tick())
        const all = await look(page, DRIVE)
        const [g, d, h] = ['#garage-goal', '.dh-dial', '[horn]'].map((n) => all.find((k) => k.name === n))
        const whole = await page.evaluate(() => { const b = document.querySelector('#garage-goal b'); return b.scrollWidth <= b.clientWidth })
        check(!!g && !!d && !!h && g.left >= d.right && g.right <= h.left && g.bottom <= h.bottom + 0.5 && whole,
          `${width} x ${height}: the goal line keeps to the rail's row, between the dial and Horn, its title whole${whole ? '' : ' (cut)'} (${g && d && h ? `x ${Math.round(g.left)}..${Math.round(g.right)} in ${Math.round(d.right)}..${Math.round(h.left)}, bottom ${Math.round(g.bottom)} of ${Math.round(h.bottom)}` : 'not shown'})`)
      }
      await page.setViewportSize({ width: screen.width, height: screen.height })
      await page.evaluate(() => window.__tick())
    }
    // Damaged car (#1658 / #1924): Repair joins under the top-right rail while stunts are active or popping.
    // On landscape test both no-mission and mission-banner rows across arrows (buttons), wheel, and tilt schemes.
    await page.evaluate(async () => {
      window.__goal(null)
      window.__repair(true)
      window.__stuntText('CLOSE NEAR MISS!', '112,480', '×3')
      await window.__tick()
    })
    const damagedDrive = await look(page, DRIVE)
    await shot('driving-damaged-stunt')
    layout(damagedDrive, 'driving damaged with stunts active')
    await page.evaluate(async () => { window.__stuntPop(true); await new Promise((r) => setTimeout(r, 80)) })
    const damagedPop = await look(page, DRIVE)
    layout(damagedPop, 'driving damaged with stunts .pop')
    await page.evaluate(() => window.__stuntPop(false))
    // An offer, wanted, with a score running: upright the score lay over the offer's key (#2437).
    for (const [what, on] of [['a street offer', '__street'], ['a dare', '__mission']]) {
      await page.evaluate(async (on) => { window[on](true); await window.__tick() }, on)
      const up = await look(page, DRIVE)
      await shot(`driving-${on.slice(2)}-stunt`)
      layout(up, `driving wanted + ${what} with stunts active`)
      const keys = up.filter((k) => k.cap)
      check(keys.length === 2 && keys.every((k) => k.bottom - k.top >= 43.9), `${what}: its strip and two keys at least 44 px tall are up (${keys.map((k) => `${k.name} ${Math.round(k.right - k.left)}x${Math.round(k.bottom - k.top)}`).join(', ') || up.map((k) => k.name).join(' ')})`)
      await page.evaluate((on) => window[on](false), on)
    }
    if (!screen.portrait) {
      await page.evaluate(async () => { window.__mission(true); await window.__tick() })
      const damagedMission = await look(page, DRIVE)
      await shot('driving-damaged-mission-stunt')
      layout(damagedMission, 'driving damaged + mission banner with stunts active')
      await page.evaluate(async () => { window.__stuntPop(true); await new Promise((r) => setTimeout(r, 80)) })
      const damagedMissionPop = await look(page, DRIVE)
      layout(damagedMissionPop, 'driving damaged + mission banner with stunts .pop')
      await page.evaluate(() => window.__stuntPop(false))
      for (const [label, hudMode, steer] of [
        ['hud=wheel + wheel steer', 'wheel', 'wheel'],
        ['hud=quiet + arrows steer', 'quiet', 'arrows'],
        ['hud=context + slide steer', 'context', 'slide'],
        ['hud=wheel + tilt fallback', 'wheel', 'tilt'],
      ]) {
        await page.evaluate(async ({ hudMode, steer }) => {
          window.__hudMode(hudMode)
          window.__driveTouch({ steer })
          window.__stuntPop(true)
          await window.__tick()
        }, { hudMode, steer })
        const schemeItems = await look(page, DRIVE)
        layout(schemeItems, `driving damaged + mission (${label}, .pop)`)
      }
      await page.evaluate(async () => {
        window.__stuntPop(false)
        window.__mission(false)
        window.__hudMode('wheel')
        window.__driveTouch({ steer: 'arrows' })
        await window.__tick()
      })
    }
    await page.evaluate(async () => {
      window.__repair(false)
      window.__stuntText('Drift chain', '12,450', 'x3')
      window.__goal({ title: 'Deliver the K3', sub: 'Avenue Body Shop, South Van Ness Avenue' })
      await window.__tick()
    })
    const icons = await page.evaluate(() => ({ exit: !!document.querySelector('[data-act="leave"] .ic-exit'), radio: [...document.querySelectorAll('[data-act="radio"] .rt-wave i')].filter((i) => i.checkVisibility()).length, kept: !!document.querySelector('[data-act="radio"] .rt-oct-lbl'), onFootRadio: document.querySelector('[data-panel="radio-trigger"]').checkVisibility() }))
    check(icons.exit && icons.radio === 5 && icons.kept && !icons.onFootRadio, `Exit is the door and arrow, Radio the waveform in its own markup, and the on-foot Radio key steps aside (${JSON.stringify(icons)})`)
    // Driving radio-toast keeps bottom: auto on coarse pointer so it never stretches vertically across the viewport.
    const toast = await page.evaluate(async () => {
      const el = document.querySelector('[data-panel="radio-toast"]')
      el.hidden = false
      el.classList.add('show')
      await new Promise((r) => requestAnimationFrame(r))
      const s = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      const key = document.querySelector('.drive-util [data-act="radio"]').getBoundingClientRect()
      const out = { bottom: s.bottom, height: Math.round(r.height), clearance: r.top - key.bottom }
      el.classList.remove('show')
      el.hidden = true
      return out
    })
    check(toast.clearance >= 0, `station notice clears the drive rail, so Radio can still be held (${toast.clearance}px)`)
    check(toast.height > 0 && toast.height < 64, `driving radio-toast does not stretch vertically (${JSON.stringify(toast)})`)
    const accents = {}
    for (const act of ['gas', 'brake', 'boost']) accents[act] = await thumbOn(page, cdp, `.dt-cluster [data-act="${act}"]`)
    check(/46 229 120/.test(accents.gas.accent) && /255 71 38/.test(accents.brake.accent) && /75 232 255/.test(accents.boost.accent) && Object.values(accents).every((a) => /matrix\(0\.96/.test(a.scale)),
      `held by a thumb, Gas blooms Emerald, Brake Vermilion, Boost Ice Cyan, each sunk to 0.96 (${JSON.stringify(accents)})`)
    await wrapped(page, `#realm .fold, [data-panel="phone-trigger"] .ph-trig, [data-panel="living"] .vx-button`, 'driving')
    await page.evaluate(async () => { window.__goal(null); window.__drive(false); await window.__tick() })
    await wrapped(page, `${ARC}, ${TOP}`, 'on foot again')
    await ctx.close()
  }
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nmobile-hud-craft: all passed')
process.exit(0)
