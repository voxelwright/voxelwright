// The desktop HUD reads from a sofa and, if asked, stays near the middle of a wide screen (#1184), in headless Chrome with
// no GPU: the real HUD modules and stylesheets, measured as drawn.
//   - the minimap is between 1/7 and 1/5 of the window's height at 1080p, 1440p, 4K and the owner's 3384 x 1289;
//   - the 16:9 HUD switch is off by default, shows only on a screen wider than 16:9, and when on brings every corner
//     piece inside a 16:9 band in the middle while the crosshair stays put;
//   - by touch nothing is scaled or brought in.
//
//   node test/hud-scale.mjs [--shots <dir>]
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { auditHudLayout } from '../page/recorder.ts'
import { arg, here, serve } from './kit.mjs'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const index = readFileSync(join(here, 'page', 'index.html'), 'utf8')
const styles = [...index.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
// The minimap draws with WebGPU, so its box is stood in for; its stylesheet is the real one.
const mapStyle = readFileSync(join(here, 'page', 'minimap', 'minimap.css'), 'utf8')
if (!mapStyle?.includes('--mm-w')) throw new Error('page/minimap.ts: its stylesheet was not found')

const HARNESS = `<!doctype html>
<html data-hud class="arrived"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>${styles}</style><style>${mapStyle}</style></head>
<body><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<div id="hud" hidden></div><div id="aim"></div><div id="tools"></div>
<div id="minimap"><div class="mm-clip"></div></div>
<div id="where" style="position:fixed;left:16px;bottom:14px;font:600 15px system-ui,sans-serif;color:#fff"><div>24th Street at Valencia</div></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { hud } from '/page/hud.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { createPoliceHud } from '/games/voxels-world/src/police-ui.ts'
  import { offerEnter } from '/page/hud-enter.ts'
  const controls = input(document.getElementById('c'))
  // A headless page takes no pointer lock: the check says when the picture holds it.
  Object.defineProperty(controls, 'locked', { get: () => window.__locked === true })
  window.__tick = () => { for (const fn of watchers) fn(16) }
  const over = hud(controls)
  window.__over = over
  const watchers = new Set()
  const tools = ['Hammer', 'Charge', 'Rifle', 'Laser']
  let hour = 12, tool = 0
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => hour, setHour: (h) => { hour = h }, east: () => 0,
    tools, tool: () => tool, pickTool: (i) => { tool = i }, reset: () => {}, watch: (fn) => watchers.add(fn),
  })
  const me = { get on() { return true }, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true } }
  const play = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => tool, pickTool: (i) => { tool = i }, watch: (fn) => watchers.add(fn), engaged: () => true })
  // How the player is: in a car (as built below), on foot, or on foot with a weapon out.
  window.__be = (how) => {
    for (const c of ['riding', 'driving']) document.documentElement.classList.toggle(c, how === 'driving')
    play.setShooter(how === 'armed' ? { weaponName: 'AK47', active: true, spreadRad: 0.002, moveSpeed: 0, accurateThreshold: 15.5, accurate: true, recoilPitchDeg: 0, recoilYawDeg: 0, mag: 24, magSize: 30, reserve: 90 } : null)
    for (const fn of watchers) fn(16)
  }
  // The speed panel, the radio's card and the police marks, as the page puts them up.
  document.documentElement.classList.add('riding', 'driving')
  over.panel('drive-hud').innerHTML = '<div class="dh-top"><span class="dh-spd">42</span><span class="dh-gear">3</span></div>'
  over.panel('wand-take').innerHTML = '<button type="button">Take the wand</button>'
  over.panel('offers').innerHTML = '<button type="button">Sit down</button>'
  const radio = over.panel('radio-toast')
  radio.textContent = 'Now playing'
  radio.classList.add('show')
  createPoliceHud(over.panel('police')).update({
    phase: 'pursuit', stars: 3, heat: 3, seen: true, health: 40, maxHealth: 100, barProgress: 0, barKind: 'none',
    vehicleSwappedUnseen: false, layingLowIndoors: false, fixerReady: true, fixerCooldown: 0, fixerDialing: false,
    cruisers: 2, officers: 2, officersDown: 0, cruisersWrecked: 0, lastKnown: [0, 0, 0], time: 1, hitFlash: 0, outcomeTimer: 0,
  })
  offerEnter('beside', { verb: 'drive', name: 'Toro Furia', enter: () => {} })
  for (const fn of watchers) fn(16)
  window.__ready = true
</script></body></html>`

// What stands at a side of the screen, and must be on the page for the check to mean something.
// (The Settings gear is not among them: driving on a desk it is put away, #1332. It is measured on foot, with the tool's key.)
const CORNERS = ['#minimap', '#where', '.police-hud .ph-health', '.police-hud .ph-wanted', '[data-panel="drive-hud"]', '[data-panel="radio-toast"]', '.vw-enter-hint']

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
const open = async (options) => {
  const ctx = await browser.newContext(options)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__hud-scale__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__hud-scale__?kit=plain`)
  await page.waitForFunction(() => window.__ready === true)
  await page.waitForTimeout(700)
  return { ctx, page }
}
const measure = (page) => page.evaluate((selectors) => {
  const box = (sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none' ? { left: r.left, right: r.right, top: r.top, height: r.height, width: r.width } : null
  }
  const root = document.documentElement
  const row = document.querySelector('.acc-frame-row')
  return {
    boxes: Object.fromEntries(selectors.map((s) => [s, box(s)])),
    aim: box('#aim'),
    scale: Number(root.style.getPropertyValue('--hud-scale') || 1),
    inset: parseFloat(root.style.getPropertyValue('--hud-inset') || '0'),
    row: row ? getComputedStyle(row).display !== 'none' : null,
    checked: document.querySelector('input.acc-frame')?.checked ?? null,
  }
}, CORNERS)
// Anything the HUD shows that lies wholly outside the 16:9 band: a corner piece play-hud.ts's lists do not name.
const stragglers = (page, edge) => page.evaluate((edge) => {
  const out = []
  for (const el of document.querySelectorAll('#over *, #realm *, #minimap, #where, #lobby-tag, #tools, #tools *')) {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
    const r = el.getBoundingClientRect()
    if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue
    if (r.right <= edge || r.left >= innerWidth - edge) out.push(`${el.id || el.dataset.panel || el.getAttribute('class') || el.tagName} ${Math.round(r.left)}..${Math.round(r.right)}`)
  }
  return out.slice(0, 6)
}, edge)
const frame = async (page, on) => {
  await page.evaluate((v) => { const el = document.querySelector('input.acc-frame'); el.checked = v; el.dispatchEvent(new Event('change')) }, on)
  await page.waitForTimeout(700)
}

try {
  console.log('\nthe minimap against the height of the window')
  for (const [width, height] of [[1920, 1080], [1920, 1200], [2560, 1440], [3840, 2160], [3384, 1289]]) {
    const { ctx, page } = await open({ viewport: { width, height } })
    const map = (await measure(page)).boxes['#minimap']
    const part = map ? map.height / height : 0
    check(part >= 1 / 7 && part <= 1 / 5, `${width} x ${height}: the minimap is ${map ? Math.round(map.height) : 0} px, ${(part * 100).toFixed(1)}% of the height (14.3% to 20%)`)
    if (shots) await page.screenshot({ path: join(shots, `scale-${width}x${height}.png`) })
    await ctx.close()
  }

  console.log('\nthe 16:9 frame on 3440 x 1440')
  const wide = await open({ viewport: { width: 3440, height: 1440 } })
  const off = await measure(wide.page)
  const missing = CORNERS.filter((s) => !off.boxes[s])
  check(missing.length === 0, `every corner piece is on the page${missing.length ? `: missing ${missing.join(', ')}` : ''}`)
  check(off.checked === false && off.inset === 0, `off by default (checked ${off.checked}, inset ${off.inset})`)
  check(off.row === true, `its switch is offered on a screen wider than 16:9 (${off.row})`)
  check((off.boxes['#minimap']?.left ?? 999) < 80, `off, the minimap is at the screen's edge (${Math.round(off.boxes['#minimap']?.left ?? -1)} px in)`)
  if (shots) await wide.page.screenshot({ path: join(shots, 'frame-off.png') })
  // The crosshair is only there on foot: at the wheel both measurements were of nothing, and agreed.
  const aimOnFoot = async () => {
    await wide.page.evaluate(() => window.__be('on foot'))
    const { aim } = await measure(wide.page)
    await wide.page.evaluate(() => window.__be('driving'))
    return aim
  }
  // The held tool's key and the gear show only on foot with the menu shut, so they are measured so and not among the
  // corners.
  const heldOnFoot = async (selector = '#realm .held') => {
    const wasOpen = await wide.page.evaluate(() => {
      window.__be('on foot')
      const realm = document.getElementById('realm'), open = realm.classList.contains('open')
      realm.classList.remove('open')
      return open
    })
    await wide.page.waitForTimeout(500)
    const box = await wide.page.evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el || !el.checkVisibility({ visibilityProperty: true })) return null
      const r = el.getBoundingClientRect()
      return r.width > 0 ? { left: r.left, right: r.right } : null
    }, selector)
    await wide.page.evaluate((open) => { document.getElementById('realm').classList.toggle('open', open); window.__be('driving') }, wasOpen)
    return box
  }
  const aimOff = await aimOnFoot()
  const heldOff = await heldOnFoot()
  const gearOff = await heldOnFoot('#realm .fold')
  await frame(wide.page, true)
  const on = await measure(wide.page)
  const edge = (3440 - 1440 * 16 / 9) / 2
  for (const sel of CORNERS) {
    const b = on.boxes[sel]
    check(!!b && b.left >= edge - 1 && b.right <= 3440 - edge + 1, `on, ${sel} is inside ${edge}..${3440 - edge} (${b ? `${Math.round(b.left)}..${Math.round(b.right)}` : 'gone'})`)
  }
  const gap = (m) => m.boxes['#minimap'].left
  check(Math.abs(gap(on) - gap(off) - edge) <= 2, `the minimap came in by the frame's edge (${Math.round(gap(on) - gap(off))} of ${edge} px)`)
  const aimOn = await aimOnFoot()
  check(!!aimOff && !!aimOn && JSON.stringify(aimOn) === JSON.stringify(aimOff), `on foot, the crosshair did not move (${JSON.stringify(aimOff)} then ${JSON.stringify(aimOn)})`)
  const heldOn = await heldOnFoot()
  check(!!heldOff && !!heldOn && heldOn.right <= 3440 - edge + 1 && Math.abs(heldOff.right - heldOn.right - edge) <= 2, `on foot, #realm .held came in by the frame's edge (right ${heldOff ? Math.round(heldOff.right) : 'gone'} then ${heldOn ? Math.round(heldOn.right) : 'gone'}, band ends at ${3440 - edge})`)
  const gearOn = await heldOnFoot('#realm .fold')
  check(!!gearOff && !!gearOn && gearOn.right <= 3440 - edge + 1 && Math.abs(gearOff.right - gearOn.right - edge) <= 2, `on foot, #realm .fold came in by the frame's edge (right ${gearOff ? Math.round(gearOff.right) : 'gone'} then ${gearOn ? Math.round(gearOn.right) : 'gone'}, band ends at ${3440 - edge})`)
  if (shots) await wide.page.screenshot({ path: join(shots, 'frame-on.png') })
  for (const how of ['driving', 'on foot', 'armed']) {
    await wide.page.evaluate((h) => window.__be(h), how)
    await wide.page.waitForTimeout(500)
    const left = await stragglers(wide.page, edge)
    check(left.length === 0, `on, ${how}: nothing shown is left outside the band${left.length ? `: ${left.join('; ')}` : ''}`)
  }
  await wide.page.reload()
  await wide.page.waitForFunction(() => window.__ready === true)
  await wide.page.waitForTimeout(700)
  const again = await measure(wide.page)
  check(again.checked === true && Math.abs(gap(again) - gap(on)) <= 2, `it is remembered after a reload (checked ${again.checked})`)
  await wide.page.setViewportSize({ width: 1920, height: 1080 })
  await wide.page.waitForTimeout(700)
  const narrow = await measure(wide.page)
  check(narrow.inset === 0 && narrow.row === false && narrow.boxes['#minimap'].left < 60, `on a 16:9 window it does nothing and is not offered (inset ${narrow.inset}, switch ${narrow.row})`)
  await frame(wide.page, false)
  await wide.ctx.close()

  // The report: the pointer locks, the held tool's pod moves into the corner the gear is still fading out of.
  console.log('\nthe gear and the held tool\'s pod as the pointer locks and unlocks')
  for (const [width, height] of [[2565, 1343], [1920, 1080], [1024, 640]]) {
    const { ctx, page } = await open({ viewport: { width, height } })
    // An unread message drops the pod below the phone's key until the pointer locks: the wanted stars ride with it.
    await page.evaluate(() => { window.__be('on foot'); document.getElementById('realm').classList.remove('open'); window.__over.panel('phone-trigger').classList.add('has-unread'); window.__tick() })
    await page.waitForTimeout(700)
    for (const locked of [true, false]) {
      // Every frame of the change, as the recorder's probe would see it (`recorder/hud-probe.ts`).
      const frames = await page.evaluate(async (locked) => {
        window.__locked = locked
        window.__tick()
        const out = [], end = performance.now() + 900
        do {
          out.push(['#realm .fold', '#realm .held', '.police-hud .ph-wanted'].flatMap((name) => {
            const el = document.querySelector(name)
            if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return []
            const b = el.getBoundingClientRect()
            return b.width > 1 ? [{ name, left: b.left, top: b.top, right: b.right, bottom: b.bottom, reticle: false, modal: false }] : []
          }))
          await new Promise((r) => requestAnimationFrame(r))
        } while (performance.now() < end)
        return out
      }, locked)
      const hit = frames.flatMap((items) => auditHudLayout(items, [width, height]).overlaps)
      const last = frames.at(-1)
      check(last.some((i) => i.name === '.police-hud .ph-wanted'), `${width} x ${height}: the wanted stars are up`)
      const held = last.find((i) => i.name === '#realm .held'), gear = last.find((i) => i.name === '#realm .fold')
      check(hit.length === 0, `${width} x ${height}, ${locked ? 'locking' : 'unlocking'}: no frame of ${frames.length} has the pod over the gear or the wanted stars${hit.length ? ` (${hit.length} do, up to ${Math.max(...hit.map((o) => o.overlapPx))} px²)` : ''}`)
      if (locked) check(!gear && !!held && width - held.right < 40, `${width} x ${height}, locked: the gear is gone and the pod has the corner (${held ? Math.round(width - held.right) : 'no pod'} px in)`)
      else check(!!gear && !!held && held.right <= gear.left, `${width} x ${height}, unlocked: the pod stands left of the gear`)
      if (shots) await page.screenshot({ path: join(shots, `corner-${width}x${height}-${locked ? 'locked' : 'unlocked'}.png`) })
    }
    await ctx.close()
  }

  console.log('\nby touch, on its side')
  const phone = await open({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })
  await frame(phone.page, true)
  const t = await measure(phone.page)
  check(t.scale === 1 && t.inset === 0 && t.row === false, `no scale, no frame, no switch (scale ${t.scale}, inset ${t.inset}, switch ${t.row})`)
  await frame(phone.page, false)
  await phone.ctx.close()
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
