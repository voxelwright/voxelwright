// Police & Health HUD layout, UI-language, and zero-overlap regression check across desktop & mobile viewports:
//   - Health meter (.ph-health) shows only while it matters (#1329): hidden at full health before any hit, shown while
//     below full (damaged, wanted), and hidden when suspended
//   - Wanted indicator (.ph-wanted) shows ONLY the 5 stepped voxel stars (no "WANTED" text, hint, or progress bar)
//   - Both use Voxelmorphism 2.0 machined hardware tokens (--vx-hw-bezel, recessed #0a0d11 well)
//   - Zero overlap with #minimap (including .mm-ov), #where, [data-panel="drive-hud"], .drive-util, [data-act="repair"],
//     [data-panel="phone-trigger"], [data-panel="radio-trigger"], #realm .fold, [data-panel="ammo-vitals"],
//     [data-panel="radio-yt"], and #realm .act buttons; every .drive-util / repair key is directly reachable by tap
//
//   node games/voxels-world/test/police-hud.mjs [--shots <dir>]
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPlaywright } from '../../../engine/test/kit.mjs'
const { chromium } = await loadPlaywright()
import { auditHudLayout } from '../../../engine/page/recorder.ts'
import { arg, serve } from '../../../engine/test/kit.mjs'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const indexHtml = readFileSync(join(import.meta.dirname, '../../../engine', 'page', 'index.html'), 'utf8')
const indexStyles = [...indexHtml.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
const hwCss = readFileSync(join(import.meta.dirname, '../../../engine', 'kit', 'css', 'hardware-v2.css'), 'utf8')
const minimapCss = readFileSync(join(import.meta.dirname, '../../../engine', 'page', 'minimap', 'minimap.css'), 'utf8')

const HARNESS = `<!doctype html>
<html data-hud="wheel" data-vx-finish="alloy" class="arrived"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
${hwCss}
${indexStyles}
${minimapCss}
body { margin: 0; background: linear-gradient(180deg, #1b2432 0%, #313b4a 48%, #262930 100%); height: 100vh; height: 100dvh; overflow: hidden; }
#c { position: fixed; inset: 0; width: 100vw; height: 100vh; }
</style></head>
<body>
<canvas id="c"></canvas>
<div id="hud">60 fps</div>
<div id="tools"></div>
<div id="where" style="position:fixed;left:16px;bottom:14px;font:600 15px system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #000c;pointer-events:none;z-index:5"><div>Columbus Ave · 524 Columbus Ave</div></div>
<div id="minimap" role="button" tabindex="0">
  <i class="mm-screw tl"></i><i class="mm-screw tr"></i><i class="mm-screw bl"></i><i class="mm-screw br"></i>
  <div class="mm-clip"><div class="mm-rim" style="background:radial-gradient(circle at 55% 45%,#324152,#182028)"></div></div>
  <canvas class="mm-ov" width="164" height="102"></canvas>
  <span class="mm-key">M</span>
</div>
<script type="module">
  import { input } from '/page/input.ts'
  import { hud } from '/page/hud.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { createPhone } from '/page/phone.ts'
  import { createPoliceHud } from '/games/voxels-world/src/police-ui.ts'
  import { driveTouch } from '/page/drive-touch.ts'

  const phoneMode = new URLSearchParams(location.search).get('coarse') === '1'
  const controls = input(document.getElementById('c'), { phone: phoneMode })
  const over = hud(controls)
  over.line.onask = () => {}
  const watchers = new Set()
  const tools = ['Hammer', 'AK47', 'Rocket', 'Wand']
  let tool = 1
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null },
    controls, hour: () => 21, setHour: () => {}, east: () => 0,
    tools, tool: () => tool, pickTool: (i) => { tool = i }, reset: () => {},
    watch: (fn) => watchers.add(fn),
  })
  ui.fold(true)
  const up = ui.root.querySelector('.act .up')
  up.before(Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' }))
  const me = { get on() { return true }, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true } }
  const hudCtrl = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => tool, pickTool: (i) => { tool = i }, watch: (fn) => watchers.add(fn), engaged: () => true })

  createPhone({
    hud: over,
    input: controls,
    hour: () => 21,
    hasWeather: () => false,
    engaged: () => true,
  })

  // Radio trigger (mirrors main.ts)
  const radioPanel = over.panel('radio-trigger')
  const radioTrig = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button rt-trig' })
  radioTrig.innerHTML = '<svg class="rt-trig-ic" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="3" y="7" width="14" height="9" rx="1.5"/></svg><span class="rt-trig-lbl">Radio</span><span class="rt-trig-kbd">N</span>'
  radioPanel.append(radioTrig)

  // Drive HUD + touch driving cluster + utility rail (mirrors living.ts)
  const drivePanel = over.panel('drive-hud')
  drivePanel.innerHTML = '<div class="dh-top"><span class="dh-spd">78</span><span class="dh-unit">km/h</span><span class="dh-gear">3</span></div><div class="dh-rpm">' + '<i class="on"></i>'.repeat(8) + '<i></i>'.repeat(4) + '</div><div class="dh-boost"><i style="width:85%"></i></div>'

  const dt = driveTouch({ input: controls, storage: null })
  const living = over.panel('living')
  const util = Object.assign(document.createElement('div'), { className: 'drive-util' })
  for (const [act, lbl] of [['horn', 'Horn'], ['radio', 'Radio'], ['cam', 'Cam'], ['leave', 'Get off'], ['repair', 'Repair']]) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button', textContent: lbl })
    b.dataset.act = act
    if (act === 'repair') b.dataset.vxKind = 'danger'
    util.append(b)
  }
  living.append(util, ...dt.show(true))

  // YouTube mini-player stub (hidden by default)
  const ytPanel = over.panel('radio-yt')
  ytPanel.hidden = true
  ytPanel.innerHTML = '<div class="ryt-bar"><span class="ryt-lbl">YouTube Music</span><button class="ryt-stop" type="button">×</button></div><div class="ryt-frame"></div>'

  const policeHud = createPoliceHud(over.panel('police'))
  const baseSnap = {
    phase: 'clear', stars: 0, heat: 0, seen: false,
    health: 100, maxHealth: 100, barProgress: 0, barKind: 'none',
    vehicleSwappedUnseen: false, layingLowIndoors: false,
    fixerReady: true, fixerCooldown: 0, fixerDialing: false,
    cruisers: 0, officers: 0, officersDown: 0, cruisersWrecked: 0,
    lastKnown: [0, 0, 0], time: 1, hitFlash: 0, outcomeTimer: 0,
  }

  window.__setState = async (st) => {
    const html = document.documentElement
    html.classList.toggle('riding', !!st.driving)
    html.classList.toggle('driving', !!st.driving)
    hudCtrl.setShooter(st.shooter ? {
      weaponName: 'AK47', active: true, spreadRad: 0.002, moveSpeed: 0, accurateThreshold: 15.5,
      accurate: true, recoilPitchDeg: 0, recoilYawDeg: 0, mag: 24, magSize: 30, reserve: 90,
      reloading: false, hasScope: false, zoomStage: 0, zoomFactor: 1, ads: false, fovDeg: 70,
    } : null)
    html.classList.toggle('yt-mini', !!st.yt)
    html.dataset.vxFinish = st.finish ?? 'alloy'
    ytPanel.hidden = !st.yt
    const rep = util.querySelector('[data-act="repair"]')
    if (rep) rep.hidden = !st.damaged
    for (const fn of watchers) fn(16)
    if (st.yt) await new Promise((r) => setTimeout(r, 120))
    dt.read()
    policeHud.update({ ...baseSnap, ...st.police }, !!st.suspended)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  }

  await window.__setState({ driving: false, police: {} })
  window.__ready = true
</script>
</body></html>`

const SCREENS = [
  { name: 'iphone-max-portrait', width: 440, height: 956, coarse: true, safe: { top: 62, right: 0, bottom: 34, left: 0 } },
  { name: 'iphone-portrait', width: 390, height: 844, coarse: true, safe: { top: 59, right: 0, bottom: 34, left: 0 } },
  { name: 'iphone-landscape', width: 844, height: 390, coarse: true, safe: { top: 0, right: 59, bottom: 21, left: 59 } },
  { name: 'desktop', width: 1280, height: 720, coarse: false, safe: { top: 0, right: 0, bottom: 0, left: 0 } },
  { name: 'narrow-desktop', width: 390, height: 844, coarse: false, safe: { top: 0, right: 0, bottom: 0, left: 0 } },
]

const CASES = [
  { name: 'clear-foot', state: { driving: false, shooter: false, damaged: false, yt: false, police: { phase: 'clear', stars: 0, health: 100 } } },
  { name: 'wanted-foot', state: { driving: false, shooter: true, damaged: false, yt: false, police: { phase: 'wanted', stars: 3, health: 74 } } },
  { name: 'wanted-driving-damaged', state: { driving: true, shooter: false, damaged: true, yt: false, police: { phase: 'wanted', stars: 3, health: 42 } } },
  { name: 'wanted-driving-yt', state: { driving: true, shooter: false, damaged: true, yt: true, police: { phase: 'searching', stars: 4, health: 25 } }, only: ['iphone-landscape'] },
  { name: 'suspended', state: { driving: false, shooter: false, damaged: false, yt: false, suspended: true, police: { phase: 'clear', stars: 0, health: 100 } } },
]

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  for (const screen of SCREENS) {
    const ctx = await browser.newContext({
      viewport: { width: screen.width, height: screen.height },
      hasTouch: screen.coarse,
      isMobile: screen.coarse,
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { console.error('pageerror:', e); errors.push(String(e)) })
    page.on('console', (m) => { if (m.type() === 'error') console.error('console.error:', m.text()) })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: screen.safe }).catch(() => null)
    await page.route('**/__police-hud__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__police-hud__?coarse=${screen.coarse ? '1' : '0'}`)
    await page.waitForFunction(() => window.__ready === true)

    console.log(`\n${screen.name} (${screen.width}x${screen.height}, coarse=${screen.coarse})`)
    for (const tc of CASES) {
      if (tc.only && !tc.only.includes(screen.name)) continue
      await page.evaluate((st) => window.__setState(st), tc.state)
      if (shots && tc.name !== 'suspended') {
        await page.screenshot({ path: `${shots}/${screen.name}-${tc.name}.png` })
      }
      const res = await page.evaluate(() => {
        const sel = [
          '#minimap',
          '#where',
          '#realm .fold',
          '#realm .act :is(.use, .shoot, .reload, .aim, .cover, .up, .down, .walks, .toolkey)',
          '#ask-row',
          '[data-panel="phone-trigger"] .ph-trig',
          '[data-panel="radio-trigger"] .rt-trig',
          '[data-panel="drive-hud"]',
          '[data-panel="ammo-vitals"]',
          '[data-panel="living"] .drive-util .vx-button',
          '[data-panel="living"] .dt-cluster .vx-button',
          '[data-panel="radio-yt"]',
          '.police-hud .ph-wanted',
          '.police-hud .ph-health',
        ].join(', ')
        const items = []
        for (const el of document.querySelectorAll(sel)) {
          if (el.closest('[hidden]') || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
          const b = el.getBoundingClientRect()
          if (b.width <= 1 || b.height <= 1) continue
          let left = b.left, top = b.top, right = b.right, bottom = b.bottom
          if (el.id === 'minimap') {
            const ov = el.querySelector('.mm-ov')
            if (ov && ov.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
              const o = ov.getBoundingClientRect()
              left = Math.min(left, o.left); top = Math.min(top, o.top)
              right = Math.max(right, o.right); bottom = Math.max(bottom, o.bottom)
            }
          }
          const name = el.id ? `#${el.id}`
            : el.dataset.act ? `[data-act=${el.dataset.act}]`
            : el.closest('[data-panel]') ? `[data-panel=${el.closest('[data-panel]').dataset.panel}]`
            : `.${[...el.classList].filter((c) => !c.startsWith('vx-')).join('.')}`
          items.push({ name, left, top, right, bottom, reticle: false, modal: false })
        }

        const wanted = document.querySelector('.police-hud .ph-wanted')
        const health = document.querySelector('.police-hud .ph-health')
        const wantedVis = !!wanted && !wanted.closest('[hidden]') && wanted.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        const healthVis = !!health && !health.closest('[hidden]') && health.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        const starsOn = wanted ? wanted.querySelectorAll('.ph-star.on').length : 0
        const starsTotal = wanted ? wanted.querySelectorAll('.ph-star').length : 0
        const wantedText = wanted ? wanted.innerText.trim() : ''

        const unreachable = []
        for (const b of document.querySelectorAll('[data-panel="living"] .drive-util .vx-button')) {
          if (b.closest('[hidden]') || !b.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
          const r = b.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          if (!hit || !b.contains(hit)) unreachable.push(b.dataset.act)
        }

        const healthStyle = health ? getComputedStyle(health) : null
        const wantedStyle = wanted ? getComputedStyle(wanted) : null
        return {
          items,
          wantedVis,
          healthVis,
          starsOn,
          starsTotal,
          wantedText,
          unreachable,
          healthBg: healthStyle?.backgroundImage || healthStyle?.backgroundColor || '',
          wantedBg: wantedStyle?.backgroundImage || wantedStyle?.backgroundColor || '',
        }
      })

      if (tc.state.suspended) {
        check(!res.healthVis && !res.wantedVis, `${tc.name}: police HUD hidden when suspended`)
        continue
      }

      const audit = auditHudLayout(res.items, [screen.width, screen.height], screen.safe)
      check(
        audit.overlaps.length === 0,
        `${tc.name}: zero HUD overlaps (${audit.overlaps.map((o) => `${o.a} x ${o.b} ${o.overlapPx}px²`).join(', ') || 'clear'})`,
      )
      check(
        audit.safeViolations.length === 0,
        `${tc.name}: zero safe-area violations (${audit.safeViolations.map((v) => `${v.element} ${v.edges}`).join(', ') || 'inside'})`,
      )
      if (tc.state.police.health >= 100 && tc.name === 'clear-foot') check(!res.healthVis, `${tc.name}: health bar stays away at full health before any hit`)
      else check(res.healthVis, `${tc.name}: health bar shows while health is below full`)
      if (tc.state.police.stars > 0) {
        check(
          res.wantedVis && res.starsTotal === 5 && res.starsOn === tc.state.police.stars && res.wantedText === '',
          `${tc.name}: wanted UI shows ONLY ${tc.state.police.stars}/5 stars with no text ("${res.wantedText}")`,
        )
      } else {
        check(!res.wantedVis, `${tc.name}: wanted stars hidden at 0 stars`)
      }
      if (tc.state.driving) {
        check(res.unreachable.length === 0, `${tc.name}: all driving utility & repair keys reachable (${res.unreachable.join(', ') || 'all'})`)
      }
    }
    await ctx.close()
  }
} finally {
  await browser.close()
  await server.close?.()
}

check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) {
  console.error(`\n${failures.length} failed`)
  process.exit(1)
}
console.log('\nall passed')
process.exit(0)
