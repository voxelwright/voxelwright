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
//     cars shows, with every garage pinned on the map.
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
import { plain } from '../player/serve.mjs'
import { colourHex, SWATCHES } from '../page/paint.ts'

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
/** The colour and finish picked: Signal red, Satin (matte). */
const RED = SWATCHES.find(([name]) => name === 'Signal red')
/** Its colour as the card's swatch has it, and the save keeps it. */
const RED_HEX = colourHex(RED[1])
const SATIN = 2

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
  return { colours: [...count].sort((a, b) => b[1] - a[1]).slice(0, 4), name: car.name }
})
const shines = (page, colour) => page.evaluate((colour) => {
  const e = globalThis.engine, car = e.alive.riding ?? e.carSummon?.car, cells = car?.fine?.[0]?.cells ?? car?.cells
  let on = 0, off = 0
  for (const k of cells ?? []) if (k && ((k >> 8) & 0xff) === colour) { if (k & 128) on++; else off++ }
  return { on, off }
}, colour)

async function deliver(name, { viewport = { width: 1280, height: 720 }, mobile = false, reload = false } = {}) {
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
    return { goal: goal && !goal.hidden ? goal.textContent.trim() : null, over, route: e.map?.destination?.name ?? null, dents: d?.dentCount ?? 0, bays: e.garages.bays.length, pins: e.garages.markers().length }
  })
  await shot('start')
  check(start.goal?.startsWith('Deliver the K3'), `the goal is shown: "${start.goal}"`)
  check(start.over.length === 0, `the goal covers none of the keys (${start.over.join(', ') || 'none'})`)
  check(start.route === 'Avenue Body Shop', `the map routes to the garage (${start.route})`)
  check(start.dents > 0, `the K3 starts dented from the chase (${start.dents} dents)`)
  check(start.pins === 1, `the garage is pinned on the map (${start.pins} pin)`)

  // In through the door, as a player would drive (a frame as its nose goes through).
  await drive(page, ROUTE, (e) => e.alive.where(e.alive.riding).at[0] > 51290 * 10)
  await shot('door')
  const drove = await drive(page, ROUTE.slice(4), (e) => e.garages.phase !== 'idle')
  const arrived = await page.evaluate(() => ({ bays: globalThis.engine.garages.bays.length, phase: globalThis.engine.garages.phase, delivery: globalThis.engine.garages.delivery, goal: !document.getElementById('garage-goal').hidden, route: globalThis.engine.map?.destination ?? null }))
  check(arrived.bays === 1, `the bay is cut into the shop's building (${arrived.bays})`)
  check(arrived.phase === 'arriving' || arrived.phase === 'repair', `the K3 drives through the door and the work begins (${arrived.phase} at ${drove.at?.map((v) => v.toFixed(1))}, after ${(drove.ms / 1000).toFixed(1)} s)`)
  check(arrived.delivery === 'done' && !arrived.goal && !arrived.route, `the delivery completes, its goal and its route go (${arrived.delivery})`)
  await page.waitForTimeout(400)
  await shot('arriving')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'repair', null, { timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(1000)
  const mechanic = await page.evaluate(() => {
    const e = globalThis.engine, [m] = e.garages.folk(1), b = e.garages.bays[0], w = e.alive.where(e.alive.riding)
    // (Where a point in cells falls in the picture, -1 to 1 across and up: the eye's pose in metres, its lens up and down.)
    const p = e.pose, cp = Math.cos(p.pitch), f = [Math.sin(p.yaw) * cp, Math.sin(p.pitch), -Math.cos(p.yaw) * cp], r = [Math.cos(p.yaw), 0, Math.sin(p.yaw)]
    const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]], k = Math.tan((e.fov * Math.PI) / 360), aspect = innerWidth / innerHeight
    const seen = (at) => { const d = [at[0] / 10 - p.x, at[1] / 10 - p.y, at[2] / 10 - p.z], z = d[0] * f[0] + d[1] * f[1] + d[2] * f[2]; return z <= 0 ? null : [(d[0] * r[0] + d[1] * r[1] + d[2] * r[2]) / (z * k * aspect), (d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / (z * k)] }
    // (Standing: not knocked over by the car as it came in, ragdoll-live.ts.)
    const down = !!m && !!e.ragdolls?.poseFor?.(m.seed)
    return m ? { at: m.at, floor: b.fit.floorYCells, move: !!m.move, standing: !down, near: Math.hypot(m.at[0] - w.at[0], m.at[2] - w.at[2]), fov: e.fov, chest: seen([m.at[0], m.at[1] + 12, m.at[2]]), feet: seen(m.at), car: seen(w.at) } : null
  })
  check(!!mechanic && mechanic.at[1] === mechanic.floor && mechanic.move && mechanic.near < 40 && mechanic.standing, `a mechanic works on the car, standing on the floor beside it (${mechanic ? `${(mechanic.near / 10).toFixed(1)} m from its middle${mechanic.standing ? "" : ", knocked over"}` : "none"})`)
  const inPicture = (q) => !!q && Math.abs(q[0]) < 0.92 && Math.abs(q[1]) < 0.92
  check(!!mechanic && inPicture(mechanic.chest) && inPicture(mechanic.feet) && inPicture(mechanic.car), `the mechanic and the car are in the picture (mechanic ${JSON.stringify(mechanic?.chest?.map((v) => +v.toFixed(2)))} to ${JSON.stringify(mechanic?.feet?.map((v) => +v.toFixed(2)))}, car ${JSON.stringify(mechanic?.car?.map((v) => +v.toFixed(2)))}, lens ${mechanic?.fov?.toFixed?.(0)}°)`)
  await page.waitForTimeout(600)
  await shot('repair')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'paint', null, { timeout: 8000 }).catch(() => {})
  const mended = await page.evaluate(() => { const e = globalThis.engine; return { phase: e.garages.phase, dents: e.alive.damage(e.alive.riding)?.dentCount ?? 0, card: !document.getElementById('garage-card').hidden } })
  check(mended.phase === 'paint' && mended.dents === 0 && mended.card, `the car is mended (${mended.dents} dents) and the respray card is up (${mended.phase})`)
  await page.waitForTimeout(500)
  await shot('paint')

  // Pick a colour and a finish on the card, and spray.
  const pick = mobile ? 'tap' : 'click'
  await page.locator(`#garage-card input[aria-label="${RED[0]}"]`).locator('..')[pick]()
  await page.locator(`#garage-card input[name="garage-finish"][value="${SATIN}"]`).locator('..')[pick]()
  await page.locator('#garage-card .spray')[pick]()
  // (Before the coat shows, garages.ts COATED_S: the jet of red on the car's own paint.)
  await page.waitForTimeout(800)
  const during = await page.evaluate(() => { const e = globalThis.engine, b = e.garages.bays[0], w = e.alive.riding && e.alive.where(e.alive.riding); return { phase: e.garages.phase, inside: !!w && w.at[1] > b.fit.floorYCells - 10 } })
  check(during.phase === 'spraying' && during.inside, `while the paint goes on, the car stands in the bay with the player in it (${during.phase})`)
  await shot('spraying')
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'paint', null, { timeout: 15_000 }).catch(() => {})
  await page.waitForTimeout(600)
  const sprayed = await paintOf(page)
  const finish = await shines(page, RED[1])
  const facing = await page.evaluate(() => { const e = globalThis.engine, w = e.alive.where(e.alive.riding), b = e.garages.bays[0]; return { front: w.front, out: [b.fit.nx, b.fit.nz] } })
  check(!!sprayed?.colours.slice(0, 2).some(([c]) => c === RED[1]), `the car made again wears the picked red (colour ${RED[1]}; its most used colours ${JSON.stringify(sprayed?.colours)})`)
  check(finish.off > 0 && finish.on === 0, `in a satin finish it does not shine (${finish.off} matte cells, ${finish.on} polished)`)
  check(facing.front[0] * facing.out[0] + facing.front[2] * facing.out[1] < -0.9, `it is sprayed where it stands, not turned round (the eye stays where it was) (${facing.front.map((v) => v.toFixed(2))})`)
  await shot('sprayed')

  // Out on the street again: turned round to face the door first.
  await page.locator('#garage-card .out')[pick]()
  await page.waitForFunction(() => globalThis.engine.garages.phase === 'leaving', null, { timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(700)
  const turned = await page.evaluate(() => { const e = globalThis.engine, w = e.alive.where(e.alive.riding), b = e.garages.bays[0]; return { front: w.front, out: [b.fit.nx, b.fit.nz] } })
  check(turned.front[0] * turned.out[0] + turned.front[2] * turned.out[1] > 0.95, `driving out, it stands facing out of the door (${turned.front.map((v) => v.toFixed(2))})`)
  const out = await drive(page, [[51283, 69775.2], [51275, 69775]], (e) => e.garages.phase === 'idle', 15_000)
  await page.waitForTimeout(800)
  const after = await page.evaluate(() => {
    const e = globalThis.engine, tip = document.getElementById('garage-tip')
    return { phase: e.garages.phase, hold: e.alive.race.hold, tip: !tip.hidden ? tip.textContent.trim() : null, work: document.documentElement.classList.contains('garage-work'), saved: e.save.get('car')?.car ?? null }
  })
  await shot('out')
  check(after.phase === 'idle' && !after.hold && !after.work, `driving out ends the work and lets the car go (${after.phase}, at ${out.at?.map((v) => v.toFixed(1))})`)
  check(!!after.tip?.includes('Garages fix and paint your car'), `the tip that garages across the city mend and paint cars shows ("${after.tip?.slice(0, 60)}…")`)
  check(after.saved?.respray?.colour === RED_HEX && after.saved?.respray?.finish === SATIN, `the paint is saved with the car (${JSON.stringify(after.saved?.respray)})`)
  await page.locator('#garage-tip .see')[pick]()
  await page.waitForTimeout(1200)
  const mapOpen = await page.evaluate(() => globalThis.engine.map?.open ?? false)
  check(mapOpen, 'Show on map opens the map')
  await shot('map')

  // The garage from across the street (its cars put away): the shop's front, the door cut through it, the bay behind.
  await page.evaluate((far) => {
    const e = globalThis.engine, f = e.garages.bays[0]?.fit
    e.map?.toggle(false)
    for (const car of [e.alive.riding, e.carSummon?.car]) if (car?.alive) e.alive.vanish(car)
    e.me.walk(false)
    if (f) Object.assign(e.pose, { x: f.doorX + f.nx * far, y: f.floorYCells / 10 + 2.2, z: f.doorZ + f.nz * far, yaw: Math.atan2(-f.nx, f.nz), pitch: -0.02 })
  }, mobile ? 19 : 16.5)
  await page.waitForTimeout(3000)
  await shot('front')
  if (reload) {
    await page.goto(`${site.url}/sf/index.html?arrival=1`)
    await page.waitForFunction(() => globalThis.engine?.homecoming?.landed && globalThis.engine.carSummon?.car, null, { timeout: 180_000 })
    await page.waitForTimeout(2500)
    const again = await paintOf(page), shine = await shines(page, RED[1])
    check(again?.colours.slice(0, 2).some(([c]) => c === RED[1]) && shine.on === 0, `after a reload the K3 made again wears its respray (${JSON.stringify(again?.colours)}, ${shine.on} polished)`)
    // The car as it was left, seen from beside it.
    await page.evaluate(() => {
      const e = globalThis.engine, w = e.alive.where(e.carSummon.car)
      if (!w) return
      const [fx, , fz] = w.front, sx = -fz, sz = fx, x = w.at[0] / 10 + fx * 4 + sx * 5, z = w.at[2] / 10 + fz * 4 + sz * 5
      e.me.walk(false)
      Object.assign(e.pose, { x, y: w.at[1] / 10 + 1.6, z, yaw: Math.atan2(w.at[0] / 10 - x, -(w.at[2] / 10 - z)), pitch: -0.18 })
    })
    await page.waitForTimeout(2500)
    await shot('restored')
  }
  check(errors.length === 0, `no page errors (${errors.slice(0, 3).join(' | ')})`)
  await ctx.close()
}

try {
  console.log('\ndesk (1280x720): the delivery, the work, the save')
  if (runs('desk')) await deliver('desk', { reload: true })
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
