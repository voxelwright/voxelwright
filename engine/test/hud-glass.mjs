// The glass of the HUD in play (#2437), drawn by the hardware pass over a live HDR picture: the real health strip, stars,
// minimap housing, tachometer and street offer in the page's own styles, and frames read back from the canvas.
//
//   - every corner piece stands on one edge line, and the wanted ring goes round the minimap's whole housing;
//   - each is on the canvas, is a pane and not a slab: the street behind shows in it, and so does a lamp;
//   - a pod is drawn in the first frame it is up, never its stars or its bar alone over the street;
//   - on every enclosure, and in Opal, whose own panels take dark ink, what a pod says stands 4.5:1 off it over a white
//     street and over lamps;
//   - with reduced transparency (the OS's or the Comfort switch) and on the lowest tier the page's own housings are whole,
//     opaque where that was asked for, and nothing moves.
//
//   node engine/test/hud-glass.mjs [--shots <dir>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, start } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { STAGE, STAGE_IMPORTS } from './lib/glass-stage.mjs'
import { HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const pageCss = [...read('page/index.html').matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
const mapMarkup = /mmRoot\.innerHTML = \/\* html \*\/ `([\s\S]*?)`/.exec(read('page/minimap/system.ts'))[1]
const { url, browser, check, finish } = await start()

const HARNESS = `<!doctype html><html class="plain mm-headed riding driving away arrived" data-hud="wheel"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/kit/voxelmorphism.css"><style>${pageCss}</style><link rel="stylesheet" href="/page/play-hud/play-hud.css"><link rel="stylesheet" href="/page/minimap/minimap.css">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000; } #view { position: fixed; inset: 0; width: 100vw; height: 100vh; } #over { position: fixed; inset: 0; } * { transition: none !important; animation: none !important; }</style></head>
<body><canvas id="view"></canvas><div id="minimap" class="vx-on-glass">${mapMarkup}</div>
<div id="over"><div data-panel="drive-hud"></div><div data-panel="north-beach" hidden></div></div>
<script type="module">
  import { driveReadout } from '/page/living.ts'
  import { createPoliceHud } from '/games/voxels-world/src/police-ui.ts'
  import { applyHudEnclosure } from '/page/hud-shell.ts'
  import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY } from '/kit/src/core/hardware-theme.js'
  import { runBanner } from '/games/voxels-world/places/sf/north-beach-ui.ts'
  ${STAGE_IMPORTS}
  const html = document.documentElement, one = (s) => document.querySelector(s), no = () => {}
  const police = createPoliceHud(document.body)
  const snap = { phase: 'wanted', stars: 3, heat: 0.5, seen: true, health: 40, maxHealth: 100, barProgress: 0, barKind: 'none', vehicleSwappedUnseen: false, layingLowIndoors: false, fixerReady: false, fixerCooldown: 0, fixerDialing: false, cruisers: 1, officers: 2, officersDown: 0, cruisersWrecked: 0 }
  window.__police = (more = {}) => police.update({ ...snap, ...more, time: performance.now() / 1000 })
  __police()
  driveReadout(one('[data-panel="drive-hud"]'), { storage: null, events: null }).update?.(74, 3, 0.6, false, 0.8)
  one('.mm-words').textContent = 'Columbus Ave · Vallejo St'
  one('#minimap').classList.add('police-wanted')
  const offer = runBanner({ panel: () => one('[data-panel="north-beach"]') }, no, no, no, no, no)
  offer.invite()
  ${STAGE}
  window.__mount = mount
  window.__low = (on) => { low = on }
  window.__wait = (ms) => new Promise((r) => setTimeout(r, ms))
  window.__box = (s) => { const r = one(s).getBoundingClientRect(); return { left: r.left, top: r.top, right: innerWidth - r.right, bottom: innerHeight - r.bottom, x: r.x, y: r.y, w: r.width, h: r.height } }
  /** The words themselves, not the box that holds them. */
  window.__words = (s) => { const e = one(s), range = document.createRange(); range.selectNodeContents(e); const r = (e.textContent.trim() ? range : e).getBoundingClientRect(); return [r.x, r.y + r.height * 0.15, Math.max(2, r.width), Math.max(2, r.height * 0.7)] }
  /** A build picked in Settings, by the page's own road: saved, then told to the HUD. */
  applyHudEnclosure(html, '')
  window.__wear = async (build) => {
    if (build) localStorage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(build)); else localStorage.removeItem(HARDWARE_BUILD_KEY)
    dispatchEvent(new Event(HARDWARE_BUILD_EVENT))
    await __wait(280)
  }
  window.__look = (s) => { const e = one(s), c = getComputedStyle(e); return { gpu: !!e.closest('[data-vx-gpu]'), background: c.backgroundColor, image: c.backgroundImage, blur: c.backdropFilter, ink: (e instanceof SVGElement ? c.fill : c.color).match(/[\\d.]+/g).map(Number) } }
  window.__ready = true
</script></body></html>`

const PODS = { health: '.ph-health', stars: '.ph-wanted', minimap: '.mm-housing', offer: '.vx-event-banner', dial: '.dh-bezel' }
const SAID = { street: '.mm-words', offer: '.vx-event-banner-title', terms: '.vx-event-banner-detail', speed: '.dh-spd', unit: '.dh-unit', gear: '.dh-gear', figure: '.tc-num', redline: '.tc-num.red', health: '.ph-health-ic' }
const KEYS = { yes: '[data-panel="north-beach"] .vx-hw-key[data-vx-kind="main"]', later: '[data-panel="north-beach"] .vx-hw-key:not([data-vx-kind])' }

const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
if (shots) await mirrorPage(context)
const page = await context.newPage()
page.on('console', (m) => { if (m.type() === 'error') console.log(`  page error: ${m.text().slice(0, 600)}`) })
page.on('pageerror', (e) => check(false, `page error: ${e.message}`))
await page.route('**/__hud__', (r) => r.fulfill({ contentType: 'text/html', body: HARNESS }))
await page.goto(`${url}/__hud__`)
await page.waitForFunction(() => window.__ready, null, { timeout: 60_000 })
try {
  const lum = ({ w, h, rgb }) => { const lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; return Array.from({ length: w * h }, (_, i) => 0.2126 * lin(rgb[i * 3]) + 0.7152 * lin(rgb[i * 3 + 1]) + 0.0722 * lin(rgb[i * 3 + 2])) }
  const mean = (list) => list.reduce((sum, v) => sum + v, 0) / list.length
  const frame = (scene = {}) => page.evaluate((s) => __frame(s), scene)
  const box = (s) => page.evaluate((s) => __box(s), s)
  const look = (s) => page.evaluate((s) => __look(s), s)
  await frame({ settle: 40 })
  if (shots) {
    for (const [name, scene] of Object.entries({ street: { field: [0.7, 0.72, 0.75] }, white: { field: [2.4, 2.4, 2.4] }, night: { field: [0.02, 0.02, 0.03], night: 1 } })) {
      await frame({ ...scene, settle: 4 }); await page.waitForTimeout(100)
      writeFileSync(join(shots, `${name}.png`), await page.screenshot())
    }
  }

  // ── Where they stand ──
  const at = Object.fromEntries(await Promise.all(Object.entries({ ...PODS, panel: '[data-panel="drive-hud"]' }).map(async ([k, s]) => [k, await box(s)])))
  const EDGE = 9, near = (v) => Math.abs(v - EDGE) < 0.6
  check(near(at.health.left) && near(at.health.bottom) && near(at.minimap.left) && near(at.stars.top) && near(at.stars.right) && near(at.offer.top) && near(at.panel.right) && near(at.panel.bottom),
    `every piece stands ${EDGE} px from its edges (health ${at.health.left},${at.health.bottom}; minimap ${at.minimap.left}; stars ${at.stars.right},${at.stars.top}; offer ${at.offer.top}; dial ${at.panel.right},${at.panel.bottom})`)
  check(Math.abs(at.health.w - at.minimap.w) < 0.6 && at.health.y >= at.minimap.y + at.minimap.h + 2, `the health strip is the minimap's width and clear under it (${at.health.w.toFixed(1)}, ${at.minimap.w.toFixed(1)})`)
  const keys = await page.evaluate(() => [...document.querySelectorAll('[data-panel="north-beach"] .vx-hw-key')].map((k) => k.getBoundingClientRect()).map((r) => [r.y, r.height]))
  check(keys.length === 2 && keys.every(([y, h]) => Math.abs(y - at.offer.y) < 0.6 && Math.abs(h - at.offer.h) < 0.6), `the offer's keys are its strip's height, in its row (${JSON.stringify(keys)} beside ${at.offer.y}, ${at.offer.h})`)
  const ring = await page.evaluate(() => { const m = document.querySelector('#minimap'), s = getComputedStyle(m, '::after'), r = m.getBoundingClientRect(); return { y: r.y + parseFloat(s.top), h: r.height - parseFloat(s.top) - parseFloat(s.bottom), shadow: s.boxShadow } })
  check(ring.shadow !== 'none' && Math.abs(ring.y - at.minimap.y) < 0.6 && Math.abs(ring.h - at.minimap.h) < 0.6, `the wanted ring goes round the street's name and the map as one (${ring.y.toFixed(1)}+${ring.h.toFixed(1)}, housing ${at.minimap.y.toFixed(1)}+${at.minimap.h.toFixed(1)})`)

  // ── Panes, not slabs ──
  // (A bare patch of each: beside the glyph, the stars and the words, inside the rim.)
  const patch = { health: [at.health.x + 3, at.health.y + 3, 3, at.health.h - 6], stars: [at.stars.x + 3, at.stars.y + 5, 4, at.stars.h - 10], minimap: [at.minimap.x + at.minimap.w - 40, at.minimap.y + 5, 30, 10], offer: [at.offer.x + 4, at.offer.y + 6, 8, at.offer.h - 12], dial: [at.dial.x + at.dial.w * 0.3, at.dial.y + at.dial.h * 0.62, 10, 10] }
  const level = async (b, scene) => mean(lum(await frame({ ...scene, read: b.map(Math.round) })))
  for (const [name, sel] of Object.entries(PODS)) {
    const b = patch[name], on = (await look(sel)).gpu
    const none = await level(b, { field: [0, 0, 0] }), street = await level(b, { field: [0.5, 0.5, 0.5] })
    const lamp = await level(b, { field: [0, 0, 0], lamps: [{ x: b[0] + b[2] / 2, y: b[1] + b[3] / 2, r: 5, rgb: [30, 26, 20] }] })
    check(on && street - none > 0.008 && lamp - none > 0.008, `${name}: on the canvas, and glass: the street behind shows in it, and a lamp (${none.toFixed(3)} over nothing, ${street.toFixed(3)} over a street, ${lamp.toFixed(3)} over a lamp)`)
    check(street < 0.12, `  and it is smoked (${street.toFixed(3)} at most 0.12)`)
  }

  // ── The first frame ──
  // (Found in a game frame: five stars over the street and no housing yet.)
  const mid = [at.stars.x + 3, at.stars.y + 5, 4, at.stars.h - 10]
  await page.evaluate(() => { document.querySelector('.ph-wanted').hidden = true })
  await frame({ field: [0.8, 0.8, 0.8], settle: 3 })
  const bare = await level(mid, { field: [0.8, 0.8, 0.8] })
  await page.evaluate(async () => { document.querySelector('.ph-wanted').hidden = false })
  const first = await level(mid, { field: [0.8, 0.8, 0.8] }), marked = (await look('.ph-wanted')).gpu
  check(bare > 0.3 && (first < 0.12 || !marked), `the stars come up in their housing: their first frame has the pass's glass or still the page's (street ${bare.toFixed(3)}, first frame ${first.toFixed(3)}, ${marked ? 'the pass has it' : 'the page has it'})`)

  // ── Read over anything ──
  // (In every build Settings can pick, with the slim finish the page reads off it: Ceramic's own words are dark.)
  // (The gear, the speed and its unit are written in the dial's dark pocket, which the page lays over the glass.)
  const pocket = (await look('.tc-bay')).ink, INSET = ['speed', 'unit', 'gear']
  const said = await page.evaluate((said) => Object.fromEntries(Object.entries(said).map(([k, s]) => { return [k, __words(s)] })), SAID)
  const finishes = [...Object.entries(HARDWARE_PRESETS).map(([id, { build }]) => [id, () => page.evaluate((b) => __wear(b), build)]),
    // (The Studio picks caps apart from the enclosure: dark ones in ceramic, pale ones in smoke.)
    ['ceramic with dark caps', () => page.evaluate(() => __wear({ enclosure: 'glazed-ceramic', keycapMaterial: 'sculpted-pbt' }))],
    ['smoke with pale caps', () => page.evaluate(() => __wear({ enclosure: 'smoke-poly', keycapMaterial: 'ridgeline-pbt' }))],
    ['no build', () => page.evaluate(() => __wear(null))]]
  for (const [id, wear] of finishes) {
    await wear()
    // (A finish worn for the first time may have to build its pipelines: the page's own housings stand in meanwhile.)
    for (let i = 0; i < 40; i++) { await frame({ settle: 3 }); if ((await look('.ph-health')).gpu) break }
    if (!(await look('.ph-health')).gpu) { check(false, `${id}: the pass draws the HUD in it`); continue }
    const worst = []
    for (const [name, sel] of Object.entries(SAID)) {
      const b = said[name].map(Math.round), { ink } = await look(sel), alpha = ink[3] ?? 1
      let least = 99
      for (const scene of [{ field: [2.4, 2.4, 2.4] }, { field: [0.3, 0.3, 0.3], lamps: [{ x: b[0] + b[2] / 2, y: b[1] + b[3] / 2, r: 12, rgb: [40, 40, 40] }] }]) {
        const seen = await frame({ ...scene, read: b })
        if (INSET.includes(name)) seen.rgb = seen.rgb.map((v, k) => pocket[k % 3] * pocket[3] + v * (1 - pocket[3]))
        const under = lum(seen), i = under.indexOf(Math.max(...under))
        const text = lum({ w: 1, h: 1, rgb: ink.slice(0, 3).map((v, c) => v * alpha + seen.rgb[i * 3 + c] * (1 - alpha)) })[0]
        least = Math.min(least, (text + 0.05) / (under[i] + 0.05))
      }
      worst.push([name, least])
    }
    // The keys' words on their caps, which may be pale: off the cap's middle tone.
    const keys = []
    for (const [name, sel] of Object.entries(KEYS)) {
      const seen = await frame({ field: [0.3, 0.3, 0.3], read: (await page.evaluate((s) => __words(s), sel)).map(Math.round) })
      const cap = lum(seen).sort((a, b) => a - b), under = cap[cap.length >> 1], text = lum({ w: 1, h: 1, rgb: (await look(sel)).ink })[0]
      keys.push([name, (Math.max(text, under) + 0.05) / (Math.min(text, under) + 0.05)])
    }
    check(keys.every(([, v]) => v >= 4.5), `${id}: a strip's keys read off their caps (${keys.map(([n, v]) => `${n} ${v.toFixed(1)}`).join(', ')})`)
    check(worst.every(([, v]) => v >= 4.5), `${id}: all it says stands 4.5:1 off its glass, over a white street and over lamps (${worst.map(([n, v]) => `${n} ${v.toFixed(1)}`).join(', ')})`)
  }

  // ── Every way out of the pass ──
  const cdp = await context.newCDPSession(page)
  const media = async (features) => { await cdp.send('Emulation.setEmulatedMedia', { features }); await page.waitForTimeout(120) }
  const housings = Object.entries(PODS).filter(([k]) => k !== 'dial')
  for (const [name, on, off, solid] of [
    ['with reduced transparency', () => media([{ name: 'prefers-reduced-transparency', value: 'reduce' }]), () => media([]), true],
    ['with transparency off in Comfort', () => page.evaluate(() => { document.documentElement.dataset.vxSolid = '1' }), () => page.evaluate(() => { delete document.documentElement.dataset.vxSolid }), true],
    ['on the lowest tier', () => page.evaluate(() => __low(true)), () => page.evaluate(() => __low(false)), false],
  ]) {
    for (const enclosure of [null, 'jade-poly']) {
      await page.evaluate((e) => __wear(e && { enclosure: e }), enclosure)
      await on()
      await frame({ settle: 2 })
      const faults = []
      for (const [pod, sel] of housings) {
        const s = await look(sel), alpha = Number(s.background.match(/[\d.]+/g)[3] ?? 1), now = await box(sel)
        if (s.gpu || (solid ? alpha < 1 || !/none/.test(s.blur) : alpha < 0.55)) faults.push(`${pod} ${JSON.stringify(s)}`)
        if (['x', 'y', 'w', 'h'].some((k) => Math.abs(now[k] - at[pod][k]) > 0.6)) faults.push(`${pod} moved`)
      }
      check(faults.length === 0, `${name}, ${enclosure ?? 'no enclosure chosen'}: the page draws every housing${solid ? ', opaque' : ''}, and nothing moves (${faults.join('; ') || 'whole'})`)
      await off()
    }
  }
} finally { await context.close() }
await finish('hud-glass')
