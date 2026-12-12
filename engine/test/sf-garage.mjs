// The K3's delivery to a garage in San Francisco (#711, page/garages.ts, features/garages.ts, `?delivery=1`): the
// player starts in the dented K3 on South Van Ness with the goal "Deliver the K3" and its route on the map, and drives
// it into Avenue Body Shop.
//
//   - The bay is cut into the shop's building and its door is drivable: the K3, driven as a player would (steered at
//     points down the street and through the door), rolls in, and the work begins.
//   - The delivery completes: the goal goes, the map's route is cleared.
//   - The car is mended (its dents gone), then resprayed in the colour and finish picked on the card: the car made
//     again wears that palette colour, matte for a satin finish, facing out of the door.
//   - Driving out ends the work, the eye goes back to the car, and the tip that garages across the city mend and paint
//     cars shows, with every garage pinned on the map (#733: the city's repair and body shops, test/sf-garage-doors.mjs).
//   - On the desk, a second garage across the city (Fix Auto Folsom, its front at 45° to the grid): the map's trip
//     there, a car on the street before it, driven in through its door, and the same work.
//   - The paint is saved with the car, and after a reload (`?arrival=1`) the car made again wears it.
//   - A phone held upright goes through the same, its card a sheet at the foot of the picture.
// Frames along the way are saved for looking at (`--shots`), and with `--video` a recording of each run.
//
//   node test/sf-garage.mjs [--no-build] [--dist dist-sf] [--shots ~/.village/engine/sf/garage] [--only desk,phone] [--video] [--headed]
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { decodePng } from '../sf/corridor-shots.mjs'
import { plain } from '../player/serve.mjs'
import { nearestColour, PAINT_FAMILIES } from '../page/paint.ts'
import { defaultCar } from '../page/summon.ts'

const dist = arg('dist', join(here, 'dist-sf'))
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'garage'))
const only = arg('only', null)?.split(',') ?? null
const runs = (name) => !only || only.includes(name)
const video = has('video')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })

/** The way into Avenue Body Shop from the K3's start (metres): up South Van Ness in the northbound lane, clear of the cars parked at the kerbs, then a right through the door. */
const ROUTE = [[51284.5, 69845], [51284.5, 69792], [51285.5, 69783], [51288.5, 69777], [51292, 69774.8], [51299, 69774.4]]
/** A curated shade as the card offers it: its name, the cell colour a car wears in it, the `#rrggbb` the save keeps, and its family. */
const shade = (family, name) => {
  const hex = PAINT_FAMILIES.find((f) => f.id === family).shades.find(([n]) => n === name)[1]
  return [name, nearestColour(hex), hex, family]
}
/** The colour and finish picked: Flare Red, Satin (which does not shine). */
const RED = shade('red', 'Flare Red')
const SATIN = 2
/** The second garage driven into (#733): Fix Auto Folsom at 11th Street, in SoMa, its front at 45° to the grid, and the colour sprayed there (the garage's coupe is red from the factory). */
const SECOND = 'Fix Auto Folsom'
const TEAL = shade('green', 'Teal')
/** Whether a car's paint is mostly `colour`: a fifth or more of its coloured cells (glass, tyres and trim are the rest). */
const wears = (paint, colour) => { const all = paint?.colours.reduce((a, [, n]) => a + n, 0) ?? 0, mine = paint?.colours.find(([c]) => c === colour)?.[1] ?? 0; return all > 0 && mine / all >= 0.2 }

/** Drives the player's car along `route` (metres) as a player would, slowly at the end; stops when `until` says so. */
async function drive(page, route, until, ms = 45_000) {
  return page.evaluate(async ({ route, until, ms }) => {
    const e = globalThis.engine, car = e.alive.riding, stop = new Function('e', `return (${until})(e)`)
    let i = 0
    const t0 = performance.now()
    return new Promise((done) => {
      const id = setInterval(() => {
        const w = car && e.alive.where(car)
        if (!w || stop(e) || performance.now() - t0 > ms) { clearInterval(id); done({ at: w ? w.at.map((v) => v / 10) : null, ms: performance.now() - t0, reached: i }); return }
        const x = w.at[0] / 10, z = w.at[2] / 10
        while (i < route.length - 1 && Math.hypot(route[i][0] - x, route[i][1] - z) < 3) i++
        const [tx, tz] = route[i]
        let d = Math.atan2(tx - x, -(tz - z)) - Math.atan2(w.front[0], -w.front[2])
        while (d > Math.PI) d -= 2 * Math.PI
        while (d < -Math.PI) d += 2 * Math.PI
        const kmh = e.alive.telemetry?.kmh ?? 0, want = i >= route.length - 2 ? 7 : i >= 3 ? 10 : 22
        e.alive.drive(car, kmh < want ? 0.55 : kmh > want + 3 ? -0.6 : 0, Math.max(-1, Math.min(1, d * 2.2)), 0)
      }, 40)
    })
  }, { route, until: until.toString(), ms })
}

/** The colour byte most of a car's paint is, and whether it shines (the kinds of its finest look). */
const paintOf = (page) => page.evaluate(() => {
  const e = globalThis.engine, car = e.alive.riding ?? e.carSummon?.car, cells = car?.fine?.[0]?.cells ?? car?.cells
  if (!cells) return null
  const count = new Map()
  for (const k of cells) if (k) count.set((k >> 8) & 0xff, (count.get((k >> 8) & 0xff) ?? 0) + 1)
  return { colours: [...count].sort((a, b) => b[1] - a[1]), name: car.name }
})
const shines = (page, colour) => page.evaluate((colour) => {
  const e = globalThis.engine, car = e.alive.riding ?? e.carSummon?.car, cells = car?.fine?.[0]?.cells ?? car?.cells
  let on = 0, off = 0
  for (const k of cells ?? []) if (k && ((k >> 8) & 0xff) === colour) { if (k & 128) on++; else off++ }
  return { on, off }
}, colour)

/** The door's middle, the way out of it (metres) and the bay's floor, for the bay at the shop named `site` (null until it is cut). */
const doorOf = (page, site) => page.evaluate((site) => {
  const b = globalThis.engine.garages.bays.find((b) => b.site.name === site)
  if (!b) return null
  const f = b.fit, dl = (b.lane - f.doorLocalX * 10) / 10
  return { x: f.doorX - f.nz * dl, z: f.doorZ + f.nx * dl, nx: f.nx, nz: f.nz, floor: f.floorYCells }
}, site)

/** Walkers within `radiusM` metres of `site`'s garage door who are knocked down or ragdolled (#738). */
const downNearDoor = (page, site, radiusM = 15) => page.evaluate(({ site, radiusM }) => {
  const e = globalThis.engine, b = e.garages.bays.find((b) => b.site.name === site), f = b?.fit
  const hasStreet = typeof e.street?.folk === 'function'
  if (!f || !hasStreet) return { bay: !!f, street: hasStreet, checked: 0, down: [] }
  const dl = (b.lane - f.doorLocalX * 10) / 10
  const dx0 = (f.doorX - f.nz * dl) * 10, dz0 = (f.doorZ + f.nx * dl) * 10
  const rad = radiusM * 10
  const people = e.street.folk(e.view())
  const down = []
  let checked = 0
  for (const p of people) {
    if (p.inCar || p.own) continue
    const pose = e.ragdolls?.poseFor(p.seed)
    const at = pose ? pose.pelvisPos : p.at
    const dist = Math.hypot(at[0] - dx0, at[2] - dz0)
    if (dist > rad) continue
    checked++
    if ((p.down ?? 0) > 0.05 || Boolean(pose && pose.mode !== 0)) {
      down.push({ seed: p.seed, distM: +(dist / 10).toFixed(1), down: p.down ?? 0, mode: pose?.mode ?? null })
    }
  }
  return { bay: true, street: true, checked, down }
}, { site, radiusM })

/**
 * The work at a garage, from the car brought in to the car driven out, as a player does it: the mechanic mends it,
 * a colour and a finish are picked on the card and sprayed, and it is driven out of the door. Frames as it goes.
 */
async function work(page, { site, shot, mobile, drove, delivery, colour = RED }) {
  const arrived = await page.evaluate((site) => { const e = globalThis.engine; return { bay: !!e.garages.bays.find((b) => b.site.name === site), phase: e.garages.phase, delivery: e.garages.delivery, goal: !document.getElementById('garage-goal').hidden, route: e.map?.destination ?? null, card: document.querySelector('#garage-card h2')?.textContent ?? null } }, site)
  check(arrived.bay, `the bay is cut into ${site}'s building`)
  check(arrived.phase === 'arriving' || arrived.phase === 'repair', `the car drives through ${site}'s door and the work begins (${arrived.phase} at ${drove.at?.map((v) => v.toFixed(1))}, after ${(drove.ms / 1000).toFixed(1)} s)`)
  check(arrived.card === site, `the card is ${site}'s ("${arrived.card}")`)
  if (delivery) check(arrived.delivery === 'done' && !arrived.goal && !arrived.route, `the delivery completes, its goal and its route go (${arrived.delivery})`)
  await page.waitForTimeout(400)
  await shot('arriving')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'repair', null, { timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(1000)
  // The mechanic is hidden for now (owner, 2026-12-05, features/garages.ts `MECHANIC_SHOWN`): no one stands in the bay,
  // and the car is still in the picture. (Turned back on, the old checks are in git: #751's sf-garage.mjs.)
  const bayView = await page.evaluate(() => {
    const e = globalThis.engine, w = e.alive.where(e.alive.riding)
    const seen = (at) => { const q = e.project(at); return q && [q[0] / innerWidth * 2 - 1, 1 - q[1] / innerHeight * 2] }
    return { folk: e.garages.folk(1).length, car: w ? seen(w.at) : null }
  })
  const inPicture = (q) => !!q && Math.abs(q[0]) < 0.92 && Math.abs(q[1]) < 0.92
  check(bayView.folk === 0, `no mechanic stands in the bay while they are hidden (${bayView.folk})`)
  check(inPicture(bayView.car), `the car is in the picture in the bay (${JSON.stringify(bayView.car?.map((v) => +v.toFixed(2)))})`)
  // On an upright phone the deck covers the lower half (#1379): the car has to be in the bay's window above it.
  if (mobile) {
    const framed = await page.evaluate(() => {
      const e = globalThis.engine, w = e.alive.where(e.alive.riding)
      const q = e.project(w.at), r = document.getElementById('garage-bay').getBoundingClientRect()
      const ends = [-22, 22].map(d => e.project(w.at.map((v, i) => v + d * w.front[i]))?.map(Math.round))
      return { car: q ? [Math.round(q[0]), Math.round(q[1])] : null, ends, window: [r.left, r.top, r.right, r.bottom].map(Math.round) }
    })
    const [left, top, right, bottom] = framed.window, c = framed.car
    const [tail, nose] = framed.ends
    check(tail && nose && nose[1] > tail[1] && Math.abs(nose[0] - tail[0]) >= (right - left) * .2 &&
      framed.ends.every(([x, y]) => x > left && x < right && y > top && y < bottom),
    `the delivery bay shows the front quarter and both ends of the car (${JSON.stringify(framed.ends)})`)
    check(!!c && bottom > top && c[0] > left && c[0] < right && c[1] > top && c[1] < bottom, `the car is in the bay's window above the deck (${JSON.stringify(framed)})`)
  }
  await page.waitForTimeout(600)
  await shot('repair')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'paint', null, { timeout: 8000 }).catch(() => {})
  const mended = await page.evaluate(() => { const e = globalThis.engine; return { phase: e.garages.phase, dents: e.alive.damage(e.alive.riding)?.impactCount ?? 0, card: !document.getElementById('garage-card').hidden, resetKey: !!document.querySelector('#garage-card .paint-reset') && !document.querySelector('#garage-card .paint-custom-btn'), factoryFinish: [...document.querySelectorAll('#garage-card .finishes > label')].some((l) => /factory/i.test(l.textContent ?? '')) } })
  check(mended.phase === 'paint' && mended.dents === 0 && mended.card, `the car is mended (${mended.dents} dents) and the respray card is up (${mended.phase})`)
  check(mended.resetKey && !mended.factoryFinish, 'the v1 respray card offers the curated selector with its FACTORY reset key, no freeform picker and no Factory finish (#1334, #1359, #1379)')
  await page.waitForTimeout(500)
  // Test the composite, including any DOM matte above the WebGPU canvas.
  // An opaque full-screen bay shadow used to hide every chip on a phone.
  const panel = await page.evaluate(() => {
    const root = document.getElementById('garage-card')
    const swatches = [...root.querySelectorAll('[data-paint-grid]:not([hidden]) .paint-swatch')]
    return {
      hud: !!globalThis.engine.playHud,
      blocked: ['[data-panel="radio-trigger"]', '#realm .act .use', '[data-panel="living"]'].filter(sel =>
        document.querySelector(sel)?.checkVisibility({ opacityProperty: true, visibilityProperty: true })),
      fits: root.scrollHeight <= root.clientHeight + 1 && root.scrollWidth <= root.clientWidth + 1,
      chips: swatches.filter(el => {
        const r = el.getBoundingClientRect(), tray = el.closest('[data-paint-grid]').getBoundingClientRect()
        return r.left >= tray.left - 1 && r.right <= tray.right + 1
      }).map(el => {
        const r = el.getBoundingClientRect()
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]
      }),
    }
  })
  check(panel.hud && !panel.blocked.length, `the full HUD loaded and yielded to the respray controls (${panel.blocked.join(', ') || 'clear'})`)
  const frame = decodePng(await shot('paint'))
  if (!mobile) {
    const extent = await page.evaluate(() => {
      const e = globalThis.engine, w = e.alive.where(e.alive.riding)
      const rail = document.getElementById('garage-card').getBoundingClientRect()
      const [x, y, z] = w.at, [fx, , fz] = w.front
      const points = []
      // Project the delivery car's 4.4 m by 1.8 m footprint at sill and roof
      // height. A centre point stays on screen even if both bumpers are lost.
      for (const end of [-22, 22]) for (const side of [-9, 9]) for (const rise of [-7, 8]) {
        points.push(e.project([x + end * fx + side * fz, y + rise, z + end * fz - side * fx]))
      }
      const xs = points.map(p => p?.[0]), ys = points.map(p => p?.[1])
      return { left: Math.round(Math.min(...xs)), right: Math.round(Math.max(...xs)), rail: Math.round(rail.left),
        top: Math.round(Math.min(...ys)), bottom: Math.round(Math.max(...ys)), height: innerHeight }
    })
    check(extent.left > extent.rail * 0.08 && extent.right < extent.rail * 0.92
      && extent.top > 0 && extent.bottom < extent.height && extent.right - extent.left > extent.rail * 0.3,
      `both bumpers and the wheels have room beside the desktop console (${JSON.stringify(extent)})`)
  }
  const colours = panel.chips.map(([x, y]) => {
    const i = 3 * (y * frame.width + x)
    return Array.from(frame.rgb.slice(i, i + 3))
  })
  const chromatic = colours.filter(rgb => Math.max(...rgb) - Math.min(...rgb) > 36).length
  check(panel.fits && colours.length === 14 && chromatic >= 3,
    `the seven-by-two tray is visible in the composited frame (${colours.length} chips, ${chromatic} coloured, fits=${panel.fits})`)

  // Pick a colour and a finish on the card, and spray.
  const pick = mobile ? 'tap' : 'click'
  await page.locator(`#garage-card [data-paint-family="${colour[3]}"]`)[pick]()
  await page.locator(`#garage-card [data-paint-grid="${colour[3]}"] input[aria-label="${colour[0]}"]`).locator('..')[pick]()
  await page.locator(`#garage-card input[name="garage-finish"][value="${SATIN}"]`).locator('..')[pick]()
  const activeCustom = await page.evaluate(() => document.querySelector('#garage-card .paint-name')?.textContent ?? '')
  check(activeCustom.includes(colour[0]), `picking ${colour[0]} updates the live colour readout (${activeCustom})`)
  await page.locator('#garage-card .spray')[pick]()
  // (Before the coat shows, garages.ts COATED_S: the jet of red on the car's own paint.)
  await page.waitForTimeout(800)
  const during = await page.evaluate((site) => { const e = globalThis.engine, b = e.garages.bays.find((b) => b.site.name === site), w = e.alive.riding && e.alive.where(e.alive.riding); return { phase: e.garages.phase, inside: !!w && w.at[1] > b.fit.floorYCells - 10 } }, site)
  check(during.phase === 'spraying' && during.inside, `while the paint goes on, the car stands in the bay with the player in it (${during.phase})`)
  await shot('spraying')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'paint', null, { timeout: 15_000 }).catch(() => {})
  await page.waitForTimeout(600)
  const sprayed = await paintOf(page)
  const finish = await shines(page, colour[1])
  const facing = await page.evaluate((site) => { const e = globalThis.engine, w = e.alive.where(e.alive.riding), b = e.garages.bays.find((b) => b.site.name === site); return { front: w.front, out: [b.fit.nx, b.fit.nz] } }, site)
  check(wears(sprayed, colour[1]), `the car made again wears the picked ${colour[0]} (colour ${colour[1]}; its most used colours ${JSON.stringify(sprayed?.colours.slice(0, 4))})`)
  check(finish.off > 0 && finish.on === 0, `in a satin finish it does not shine (${finish.off} matte cells, ${finish.on} polished)`)
  check(facing.front[0] * facing.out[0] + facing.front[2] * facing.out[1] < -0.9, `it is sprayed where it stands, not turned round (the eye stays where it was) (${facing.front.map((v) => v.toFixed(2))})`)
  await shot('sprayed')

  // Out on the street again: turned round to face the door first.
  await page.locator('#garage-card .out')[pick]()
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'leaving', null, { timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(700)
  const turned = await page.evaluate((site) => { const e = globalThis.engine, w = e.alive.where(e.alive.riding), b = e.garages.bays.find((b) => b.site.name === site); return { front: w.front, out: [b.fit.nx, b.fit.nz] } }, site)
  check(turned.front[0] * turned.out[0] + turned.front[2] * turned.out[1] > 0.95, `driving out, it stands facing out of the door (${turned.front.map((v) => v.toFixed(2))})`)
  const d = await doorOf(page, site)
  const out = await drive(page, [[d.x + d.nx * 1.5, d.z + d.nz * 1.5], [d.x + d.nx * 9, d.z + d.nz * 9]], (e) => e.garages.phase === 'idle', 15_000)
  await page.waitForTimeout(800)
  const after = await page.evaluate(() => {
    const e = globalThis.engine, tip = document.getElementById('garage-tip')
    return { phase: e.garages.phase, hold: e.alive.race.hold, tip: !tip.hidden ? tip.textContent.trim() : null, work: document.documentElement.classList.contains('garage-work'), saved: e.save.get('car')?.car ?? null }
  })
  await shot('out')
  const downOut = await downNearDoor(page, site)
  check(downOut.bay && downOut.street && downOut.down.length === 0, `no walker near ${site}'s door is down after driving out (checked ${downOut.checked}, down ${JSON.stringify(downOut.down)})`)
  check(after.phase === 'idle' && !after.hold && !after.work, `driving out ends the work and lets the car go (${after.phase}, at ${out.at?.map((v) => v.toFixed(1))})`)
  check(after.saved?.respray?.colour === colour[2] && after.saved?.respray?.finish === SATIN, `the paint is saved with the car (${JSON.stringify(after.saved?.respray)})`)
  return after
}

async function deliver(name, { viewport = { width: 1280, height: 720 }, mobile = false, reload = false, second = null } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...(mobile ? { isMobile: true, hasTouch: true } : {}), ...(video ? { recordVideo: { dir: shots, size: viewport } } : {}) })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const shot = (what) => page.screenshot({ path: join(shots, `${name}-${what}.png`) })
  await page.goto(`${site.url}/sf/index.html?delivery=1`)
  await page.waitForFunction(() => globalThis.engine?.garages?.delivery === 'going' && globalThis.engine.alive.riding?.name === 'Richter K3', null, { timeout: 180_000 })
  await page.waitForFunction(() => globalThis.engine.map?.destination, null, { timeout: 30_000 }).catch(() => {})
  await page.waitForTimeout(5000)
  const start = await page.evaluate(() => {
    const e = globalThis.engine, car = e.alive.riding, d = e.alive.damage(car)
    const goal = document.getElementById('garage-goal')
    // (Anything the player can press that the goal lies over.)
    const g = goal?.getBoundingClientRect(), over = !g ? [] : [...document.querySelectorAll('button, [role="button"], a')].filter((b) => {
      const r = b.getBoundingClientRect()
      // (Seen: neither it nor anything round it hidden or faded out, as a toast waiting to show is.)
      for (let el = b; el; el = el.parentElement) { const css = getComputedStyle(el); if (css.visibility === 'hidden' || Number(css.opacity) <= 0.05) return false }
      return r.width > 0 && r.height > 0 && r.left < g.right && r.right > g.left && r.top < g.bottom && r.bottom > g.top
    }).map((b) => b.getAttribute('aria-label') || b.textContent.trim() || b.className)
    const pins = e.garages.markers()
    return { goal: goal && !goal.hidden ? goal.textContent.trim() : null, over, route: e.map?.destination?.name ?? null, dents: d?.impactCount ?? 0, pins: pins.length, spread: pins.length ? [Math.max(...pins.map((p) => p.x)) - Math.min(...pins.map((p) => p.x)), Math.max(...pins.map((p) => p.z)) - Math.min(...pins.map((p) => p.z))] : [0, 0] }
  })
  await shot('start')
  check(start.goal?.startsWith('Deliver the K3'), `the goal is shown: "${start.goal}"`)
  check(start.over.length === 0, `the goal covers none of the keys (${start.over.join(', ') || 'none'})`)
  check(start.route === 'Avenue Body Shop', `the map routes to the garage (${start.route})`)
  check(start.dents > 0, `the K3 starts dented from the chase (${start.dents} dents)`)
  check(start.pins >= 60 && start.spread[0] > 6000 && start.spread[1] > 6000, `every garage in the city is pinned on the map (${start.pins} pins, ${(start.spread[0] / 1000).toFixed(1)} by ${(start.spread[1] / 1000).toFixed(1)} km apart)`)

  // In through the door, as a player would drive (a frame as its nose goes through).
  const first = await drive(page, ROUTE, (e) => e.alive.where(e.alive.riding).at[0] > 51290 * 10)
  await shot('door')
  const downDoor = await downNearDoor(page, 'Avenue Body Shop')
  check(downDoor.bay && downDoor.street && downDoor.down.length === 0, `no walker near Avenue Body Shop's door is down as the K3 rolls in (checked ${downDoor.checked}, down ${JSON.stringify(downDoor.down)})`)
  const drove = await drive(page, ROUTE.slice(4), (e) => e.garages.phase !== 'idle')
  const after = await work(page, { site: 'Avenue Body Shop', shot, mobile, drove, delivery: true })
  check(!!after.tip?.includes('Garages fix and paint your car'), `the tip that garages across the city mend and paint cars shows ("${after.tip?.slice(0, 60)}…")`)
  const pick = mobile ? 'tap' : 'click'
  await page.locator('#garage-tip .see')[pick]()
  await page.waitForTimeout(1200)
  const mapOpen = await page.evaluate(() => globalThis.engine.map?.open ?? false)
  check(mapOpen, 'Show on map opens the map')
  await shot('map')

  // The garage from across the street (its cars put away): the shop's front, the door cut through it, the bay behind.
  /** A frame of the garage's front from the street, `far` metres out from its door. */
  const front = async (site, what, far = mobile ? 19 : 16.5) => {
    await page.evaluate(({ site, far }) => {
      const e = globalThis.engine, b = e.garages.bays.find((b) => b.site.name === site), f = b?.fit
      e.map?.toggle(false)
      for (const car of [e.alive.riding, e.carSummon?.car]) if (car?.alive) e.alive.vanish(car)
      e.me.walk(false)
      if (f) { const dl = (b.lane - f.doorLocalX * 10) / 10, x = f.doorX - f.nz * dl, z = f.doorZ + f.nx * dl; Object.assign(e.pose, { x: x + f.nx * far, y: f.floorYCells / 10 + 2.2, z: z + f.nz * far, yaw: Math.atan2(-f.nx, f.nz), pitch: -0.02 }) }
    }, { site, far })
    await page.waitForTimeout(3000)
    await shot(what)
    const downFront = await downNearDoor(page, site)
    check(downFront.bay && downFront.street && downFront.down.length === 0, `no walker near ${site}'s door is down in the ${what} frame (checked ${downFront.checked}, down ${JSON.stringify(downFront.down)})`)
  }
  await front('Avenue Body Shop', 'front')

  if (second) {
    // A second garage, across the city at another angle to the grid (#733): the map's trip there, a car, and in.
    const g = await page.evaluate((site) => globalThis.engine.garages.markers().find((m) => m.name === site) ?? null, second)
    check(!!g, `${second} is pinned on the map`)
    await page.evaluate((g) => { const e = globalThis.engine; e.map.toggle(true); e.map.setDestination(g.x, g.z, g.name) }, g)
    await page.waitForTimeout(800)
    await page.locator('#world-map .wm-visit')[pick]()
    await page.waitForFunction((g) => Math.hypot(globalThis.engine.pose.x - g.x, globalThis.engine.pose.z - g.z) < 60, g, { timeout: 60_000 }).catch(() => {})
    await page.waitForFunction((site) => globalThis.engine.garages.bays.some((b) => b.site.name === site), second, { timeout: 60_000 }).catch(() => {})
    const d = await doorOf(page, second)
    check(!!d, `the bay is cut into ${second}'s building as the player comes (${d ? `door at ${d.x.toFixed(1)}, ${d.z.toFixed(1)}, facing ${d.nx.toFixed(2)}, ${d.nz.toFixed(2)}` : 'none'})`)
    if (d) {
      // The player's own car (the garage's coupe, summon.ts \`defaultCar\`) on the street 25 m up from it, coming down.
      const tx = -d.nz, tz = d.nx, at = (out, along) => [d.x + d.nx * out + tx * along, d.z + d.nz * out + tz * along]
      const [sx, sz] = at(9, -25)
      const ok = await page.evaluate(async ({ sx, sz, yaw, y, car }) => {
        const e = globalThis.engine, x = Math.round(sx * 10), z = Math.round(sz * 10)
        const thing = await e.carSummon.remake(car, { x, y, z, yaw })
        if (!thing) return null
        e.alive.mount(thing)
        return [sx, sz]
      }, { sx, sz, yaw: Math.atan2(tx, -tz), y: d.floor, car: defaultCar })
      check(!!ok, `the player's car is on the street before it (${ok?.map((v) => v.toFixed(1))})`)
      await page.waitForTimeout(2500)
      const route = [at(8, -12), at(6.5, -4), at(3.5, -1), at(0.5, 0), at(-6, 0)]
      const drove2 = await drive(page, route, (e) => e.garages.phase !== 'idle', 60_000)
      await work(page, { site: second, shot: (what) => shot(`second-${what}`), mobile, drove: drove2, colour: TEAL })
      // (No frame of its front from across the street: at 45° to Folsom Street the building across is too near the door.)
    }
  }
  if (reload) {
    await page.goto(`${site.url}/sf/index.html?arrival=1`)
    await page.waitForFunction(() => globalThis.engine?.homecoming?.landed && globalThis.engine.carSummon?.car, null, { timeout: 180_000 })
    await page.waitForTimeout(2500)
    // (The last car resprayed: the second garage's, in its colour, when there was one.)
    const last = second ? TEAL : RED, again = await paintOf(page), shine = await shines(page, last[1])
    check(wears(again, last[1]) && shine.on === 0, `after a reload the car made again wears its respray (${last[0]}: ${JSON.stringify(again?.colours.slice(0, 4))}, ${shine.on} polished)`)
    // What the player sees as the arrival ends, by the game's own eye. (A frame placed 4 m ahead of and 5 m beside the
    // car stood in a street tree's crown at Fix Auto Folsom, #752: the fault was the check's camera, not the arrival.)
    const notice = await page.evaluate(() => [...document.querySelectorAll('*')].map((n) => n.childElementCount ? '' : n.textContent ?? '').find((t) => /parked nearby/.test(t)) ?? '')
    check(!notice || new RegExp(last[0], 'i').test(notice), `the "parked nearby" notice names the colour it wears now ("${notice}")`)
    await page.waitForTimeout(2500)
    await shot('restored')
  }
  check(errors.length === 0, `no page errors (${errors.slice(0, 3).join(' | ')})`)
  await ctx.close()
}

try {
  console.log('\ndesk (1280x720): the delivery, the work, the save')
  if (runs('desk')) await deliver('desk', { reload: true, second: SECOND })
  console.log('\nphone upright (390x844)')
  if (runs('phone')) await deliver('phone', { viewport: { width: 390, height: 844 }, mobile: true })
} finally {
  await browser.close()
  back()
  site.stop()
}
console.log(`\nframes in ${shots}`)
if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-garage: all passed')
process.exit(0)
