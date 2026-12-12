// A car against San Francisco's street lamps, stop signs and wooden poles, in the realm itself (#1450): what a player
// must get. At 50 km/h a lamp and a sign go down whole and the car drives on; a wooden pole stops the car at 30 km/h
// and goes down at 75; what fell is one body, drawn in its true shape and not as cells; the wires it tore arc, and the
// arcs light the street round them.
//
//   node test/sf-knock.mjs [--dist dist-sf] [--only lamp,sign,pole-slow,pole] [--film <folder>] [--hour 21.5]
//
// The release folder's tiles are served with this checkout's page and core over them (test/sf-overlay.mjs). `--film`
// keeps the frames it read, named by case and by seconds after the car was let go, and beside them what it read in each.
// On the page before #1450 every case but the slow pole fails: the car stopped dead at a lamp, drove through a sign, and neither moved.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, launchChrome, parseOnly, turn } from './kit.mjs'
import { overlay } from './sf-overlay.mjs'
import { decodePng } from '../sf/corridor-shots.mjs'

const LAMP = 1, STOP = 2, POLE = 3
/**
 * Metres. `go` is the way the car is sent (x, z), `kmh` how fast, `eye` where it is watched from and `to` what is
 * looked at, both from the thing's foot. `keeps` is the least share of its speed the car has left past the thing.
 */
const CASES = [
  { id: 'lamp', what: LAMP, at: [53620.6, 67096.3], go: [1, 0], kmh: 50, falls: true, keeps: 0.6, arcs: true, eye: [-8, 2.6, -8.5], to: [1.5, 2.6, 0] },
  { id: 'lamp-near', what: LAMP, at: [53628.8, 67121.1], go: [0.35, -0.94], kmh: 50, falls: true, keeps: 0.6, arcs: true, eye: [-5.6, 2.7, 4.9], to: [0.5, 1.2, 0] },
  { id: 'sign', what: STOP, at: [52652.5, 70389.4], go: [-1, 0], kmh: 50, falls: true, keeps: 0.6, arcs: false, eye: [5, 1.9, -5.5], to: [-0.6, 1.5, 0] },
  { id: 'pole-slow', what: POLE, at: [52629, 70389.6], go: [0, 1], kmh: 30, falls: false, keeps: 0, arcs: false, lines: true, eye: [-5.5, 2.2, 2.5], to: [0, 1.5, -0.9] },
  { id: 'pole', what: POLE, at: [52629, 70389.6], go: [0, 1], kmh: 75, falls: true, keeps: 0.2, arcs: true, lines: true, eye: [-15, 4, -10], to: [0, 4.2, 0] },
]
const only = parseOnly(CASES.map((c) => c.id), has('only'), arg('only', null))
const cases = only ? CASES.filter((c) => only.includes(c.id)) : CASES
const film = arg('film', null), hour = Number(arg('hour', '21.5'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const site = await overlay(resolve(here, arg('dist', 'dist-sf')), resolve(arg('code', here)))
const giveBack = await turn()
let browser = null
try {
  browser = await launchChrome({ ...CHROME, headless: !has('headed') })
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
  const page = await context.newPage()
  page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) console.log(`  page: ${m.text().slice(0, 400)}`) })
  await page.goto(`${site.url}/sf/index.html?fly=0&headless=1&tier=desktop&scale=1&hour=${hour}&weather=clear${arg('query', '') ? `&${arg('query', '')}` : ''}`)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.realmControls), null, { timeout: 300_000 })
  await page.evaluate(async () => {
    const e = globalThis.engine, wait = (ms) => new Promise((r) => setTimeout(r, ms))
    for (let i = 0; i < 400 && !e.explore; i++) await wait(50)
    if (e.explore?.state !== 'in') await Promise.race([e.explore?.go(), wait(120_000)])
    if (e.me?.on) e.me.walk(false)
    globalThis.K = {
      wait,
      async settle(ms = 45_000) { const t = performance.now(); await wait(1500); while (performance.now() - t < ms && !(e.world.stats.wanted === 0 && e.world.stats.stale === 0)) await wait(250) },
      look([x, y, z], eye, to) {
        Object.assign(e.pose, { x: x + eye[0], y: y + eye[1], z: z + eye[2] })
        const d = [0, 1, 2].map((a) => to[a] - eye[a])
        e.pose.yaw = Math.atan2(d[0], -d[2]); e.pose.pitch = Math.atan2(d[1], Math.hypot(d[0], d[2]))
      },
    }
  })
  let car = false
  for (const c of cases) {
    console.log(`${c.id}: ${c.kmh} km/h`)
    const got = await page.evaluate(async ({ c, car, keep }) => {
      const e = globalThis.engine, K = globalThis.K, M = 10
      const rough = [c.at[0], e.ground(c.at[0], c.at[1]), c.at[1]]
      K.look(rough, c.eye, c.to)
      await K.settle()
      // (Settled may be said before the streets of a place come to are even asked for.)
      for (const t = performance.now(); e.furniture && performance.now() - t < 60_000; await K.wait(500)) {
        const there = e.furniture.near(c.at[0] * M, c.at[1] * M, 300).find((t) => t.what === c.what)
        if (there && Math.abs(e.ground(there.x / M, there.z / M) * M - there.top) < 12) break
      }
      await K.settle(20_000)
      // One with a clear run at it: the nearest to the place given that a car can be driven at and on past, over even
      // ground, and that can be watched from somewhere. A hedge in the way would be blamed on the thing. A page without
      // the list (before #1450) is asked at the place itself.
      const D = 9, air = (x, y, z) => e.kind(x * M, y * M, z * M) === 0
      const run = (t, [gx, gz]) => {
        let was = null
        for (let s = -D - 2.5; s <= 9; s += 0.25) {
          const g = e.ground(t.x / M + gx * s, t.z / M + gz * s)
          if (was !== null && Math.abs(g - was) > 0.21) return false
          was = g
          for (let w = -1.1; w <= 1.11; w += 0.275) {
            const x = t.x / M + gx * s - gz * w, z = t.z / M + gz * s + gx * w
            if (Math.hypot(x - t.x / M, z - t.z / M) < 0.5) continue
            for (const up of [0.45, 0.9, 1.5]) if (!air(x, g + up, z)) return false
          }
        }
        return true
      }
      // (Near the eye to either side too, or a tree beside it fills half the picture.)
      const sees = (at, eye) => {
        const long = Math.hypot(c.to[0] - eye[0], c.to[2] - eye[2]), aside = [-(c.to[2] - eye[2]) / long, 0, (c.to[0] - eye[0]) / long]
        for (const turned of [0, 0.3, -0.3, 0.6, -0.6]) for (let k = 0; k <= (turned ? 0.6 : 0.92); k += 0.015) if (!air(...[0, 1, 2].map((a) => at[a] + eye[a] + (c.to[a] - eye[a] + aside[a] * turned * long) * k))) return false
        return true
      }
      const near = e.furniture?.near(c.at[0] * M, c.at[1] * M, 900)?.filter((t) => t.what === c.what && !t.down && Math.abs(t.x / M - c.at[0]) < 85) ?? []
      near.sort((a, b) => Math.hypot(a.x - c.at[0] * M, a.z - c.at[1] * M) - Math.hypot(b.x - c.at[0] * M, b.z - c.at[1] * M))
      // (A pole that carries a line before one that stands alone: its line has to go down with it.)
      const tied = (t) => e.furniture.lines?.([t.x, t.y + t.high - 7, t.z], 12).length ?? 0
      if (c.lines && near.some(tied)) near.sort((a, b) => Number(!tied(a)) - Number(!tied(b)))
      let thing = null, go = c.go, eye = c.eye
      search: for (const t of near) for (const turned of [0, 4, 2, 6, 1, 7, 3, 5]) {
        // The way it is sent and where it is watched from turn together, so every film has the same staging.
        const a = (turned * Math.PI) / 4, way = ([x, z]) => [x * Math.cos(a) - z * Math.sin(a), x * Math.sin(a) + z * Math.cos(a)]
        const g = way(c.go)
        if (!run(t, g)) continue
        for (const side of [1, -1]) {
          const along = c.eye[0] * c.go[0] + c.eye[2] * c.go[1], off = (c.eye[2] * c.go[0] - c.eye[0] * c.go[1]) * side
          const from = [g[0] * along - g[1] * off, c.eye[1], g[1] * along + g[0] * off]
          if (sees([t.x / M, t.top / M, t.z / M], from)) { thing = t; go = g; eye = from; break search }
        }
      }
      if (near.length && !thing) return { lost: near.length }
      const at = thing ? [thing.x / M, thing.top / M, thing.z / M] : [c.at[0], rough[1] || e.ground(c.at[0], c.at[1]), c.at[1]]
      const foot = [Math.floor(at[0] * M), Math.round(at[1] * M), Math.floor(at[2] * M)]
      K.look(at, eye, c.to)
      await K.settle(20_000)
      const stood = e.kind(foot[0], foot[1] + 10, foot[2]) !== 0
      // (One wrecked, or left so far behind that it was let go, is not driven again.) The car a player is brought, whose body
      // is as tall as it looks: the plain `car()` is drawn 3 cells taller, and what lies on its roof is seen in its cabin.
      if (!car || !e.alive.where(globalThis.T)) {
        let made = null
        for (let k = 0; k < 12 && !made; k++) { made = await e.summonCar(); if (!made) await K.wait(1000) }
        if (!made) return { lost: 'no car was brought' }
        await K.wait(1500)
        const w = e.alive.where(made).at
        globalThis.T = made
        globalThis.LOW = w[1] - e.ground(w[0] / M, w[2] / M) * M
      }
      const t = globalThis.T
      const x = at[0] - go[0] * D, z = at[2] - go[1] * D, yaw = [0, Math.PI, -Math.PI / 2, Math.PI / 2][t.motor.front] - Math.atan2(go[1], go[0])
      e.alive.place(t, [x * M, e.ground(x, z) * M + globalThis.LOW + 1, z * M], [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)])
      await K.wait(1500)
      let place = [at[0] * M - go[0] * D * M, 0, at[2] * M - go[1] * D * M]
      const far = () => { const w = (place = e.alive.where(t)?.at ?? place); return (w[0] - at[0] * M) * go[0] + (w[2] - at[2] * M) * go[1] }
      const top = thing ? [thing.x, thing.y + thing.high - 7, thing.z] : null, lines = () => (top ? e.furniture.lines?.(top, 12).length ?? 0 : 0)
      const lit = () => (thing?.what === 1 ? e.furniture.lit?.(at[0] * M, at[2] * M, 30) ?? 0 : 0)
      const was = { lit: lit(), lines: lines() }
      const spans = () => { const all = e.furniture?.hung ?? [], out = []; for (let o = 0; o < all.length; o += 8) out.push(all.slice(o, o + 8)); return out }
      const strung = new Set(spans().map(String))
      const frames = [], log = []
      let clock = 0, last = performance.now()
      const canvas = document.querySelector('body > canvas')
      const speed = (c.kmh / 3.6) * M
      const before = e.furniture ? null : 0
      e.alive.kick(t, [go[0] * speed, 0, go[1] * speed])
      const from = e.furniture?.clock ?? 0
      await new Promise((done) => {
        const until = performance.now() + 90_000
        const off = e.watch(() => {
          const now = performance.now()
          clock = e.furniture ? e.furniture.clock - from : clock + Math.min(0.05, (now - last) / 1000)
          last = now
          const f = e.furniture?.fallen.find((f) => Math.hypot(f.at[0] - foot[0], f.at[2] - foot[2]) < 3)
          log.push({ t: +clock.toFixed(3), car: +far().toFixed(1), glow: +(e.furniture?.glow ?? 0).toFixed(2), extra: e.localLights?.extra ?? 0, sparks: e.furniture?.sparks?.sparks ?? 0, drawn: e.furniture?.drawn?.drawn ?? 0, how: f?.how ?? 0, foot: f ? f.foot.map((v) => +v.toFixed(1)) : null, under: f ? +f.under.toFixed(1) : 0, within: f ? +(f.within ?? 99).toFixed(1) : 0, post: stood && !f ? +Math.max(...[3, 5, 7].map((up) => e.furniture?.inCar?.([foot[0] + 0.5, at[1] * M + up, foot[2] + 0.5]) ?? 0)).toFixed(1) : 0, lies: f ? f.lies.map((v) => +v.toFixed(1)) : null, rot: f ? f.rot.map((v) => +v.toFixed(3)) : null, carAt: [...place, ...(e.alive.where(t)?.rot ?? [])].map((v) => +v.toFixed(3)), lean: f ? Math.round((Math.acos(Math.max(-1, 1 - 2 * (f.rot[0] ** 2 + f.rot[2] ** 2))) * 180) / Math.PI) : 0 })
          if (keep && canvas.width) {
            const pic = new OffscreenCanvas(canvas.width, canvas.height)
            frames.push(pic)
            // The frame is in the canvas once its work is handed over, at the end of this turn.
            queueMicrotask(() => pic.getContext('2d').drawImage(canvas, 0, 0))
          }
          if (clock > 6.5 || now > until) { off(); done() }
        })
      })
      globalThis.F = frames
      const stands = e.kind(foot[0], foot[1] + 10, foot[2]) !== 0
      // Where a line that hangs otherwise than it did is in a wall: not in leaves (13), nor at the poles themselves. Asked for
      // half a metre up, for the pavement of a steep street is as high as that two cells on.
      const walled = [], poles = c.lines && e.furniture.near(foot[0], foot[2], 900).filter((t) => t.what >= 3)
      if (c.lines) for (const s of spans()) if (!strung.has(String(s))) {
        const wide = Math.hypot(s[3] - s[0], s[5] - s[2]), n = Math.ceil(wide / 2)
        for (let k = 0; k <= n; k++) {
          const on = k / (n || 1), x = s[0] + (s[3] - s[0]) * on, z = s[2] + (s[5] - s[2]) * on
          const y = s[1] + (s[4] - s[1]) * on - 4 * s[6] * on * (1 - on) + 5
          // (Two cells from a house's cells is in the trim of its front.)
          const wall = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]].map(([a, b]) => e.kind(Math.floor(x + a), Math.floor(y), Math.floor(z + b))).find((of) => of !== 0 && (of & 15) !== 13)
          if (wall && poles.every((t) => Math.hypot(t.x - x, t.z - z) > 12)) walled.push([...[x, y, z].map(Math.round), wall & 15])
        }
      }
      return { thing, at, foot, go, stood, stands, log, was, before, walled, lit: lit(), unlit: e.furniture?.fallen.find((f) => Math.hypot(f.at[0] - foot[0], f.at[2] - foot[2]) < 3)?.unlit ?? false, lines: lines() }
    }, { c, car, keep: Boolean(film) })
    if (got.lost) { check(false, `${c.id}: ${typeof got.lost === 'string' ? got.lost : `none of the ${got.lost} near there has a clear run at it`}`); continue }
    car = true
    console.log(`     at ${got.at.map((v) => v.toFixed(1))}, going ${got.go.map((v) => v.toFixed(2))}`)
    const { log } = got, met = log.findIndex((l) => l.car > -24), fell = log.findIndex((l) => l.lies)
    // Its speed a little before the thing and well past it. Only their share is read: on a slow GPU the solver falls
    // behind the page's clock, both before and after.
    // Through every frame between, not from one frame to one other: read so, the same sign at the same speed cost the car
    // anything from 7% to 33%.
    const pace = (a, b) => {
      const l = log.filter((l) => l.car > a && l.car < b), mean = (of) => l.reduce((sum, v) => sum + of(v), 0) / l.length, t = mean((v) => v.t), x = mean((v) => v.car)
      return l.length < 3 ? 0 : l.reduce((sum, v) => sum + (v.t - t) * (v.car - x), 0) / l.reduce((sum, v) => sum + (v.t - t) ** 2, 0) / 10 * 3.6
    }
    const before = pace(-80, -25), after = pace(10, 75), came = before > c.kmh * 0.1 && after > 0
    console.log(`     ${log.length} frames over ${log.at(-1)?.t} s; met it at ${log[met]?.t ?? '-'} s`)
    check(got.stood, `${c.id}: it stands where the car is sent`)
    check(got.stands === !c.falls, `${c.id}: at ${c.kmh} km/h it ${c.falls ? 'comes down' : 'stands'}${fell >= 0 ? ` (by ${{ 1: 'the car', 2: 'a blow beside it', 4: 'a cut' }[log[fell].how]})` : ''}`)
    if (c.falls) {
      // (The car rolls free, uphill, and loses a fifth between the two by itself: what the thing alone costs it is the core's
      // to say, knock.rs `a_stop_sign_takes_next_to_nothing_of_a_cars_speed`.)
      check(fell >= 0, `${c.id}: it goes as one body`)
      if (c.keeps) check(came && after >= before * c.keeps, `${c.id}: the car drives on, with ${before ? Math.round((after / before) * 100) : 0}% of its speed (${came ? '' : 'too few frames to say: '}${before.toFixed(0)} to ${after.toFixed(0)} km/h, at least ${c.keeps * 100}%)`)
      // (Not by how far it drops: a sign may ride off on the bonnet, and a pole come to rest against a house.)
      const lean = Math.max(...log.map((l) => l.lean))
      check(lean > 40, `${c.id}: it falls over, to ${lean} degrees from upright`)
      const deep = Math.max(...log.map((l) => l.under))
      check(deep < 3, `${c.id}: none of it is drawn under the pavement (${deep} cells at the most)`)
      const inside = Math.max(...log.map((l) => l.within))
      check(inside < 2.5, `${c.id}: none of it is drawn in the car (${inside} cells deep at the most, in ${log.filter((l) => l.within >= 2.5).length} frames)`)
    } else {
      // (The car's middle stops half its length short of what it ran into. Rolled out before it got there, it proves nothing.)
      const end = log.at(-1).car
      check(end > -32 && end < 0, `${c.id}: the car gets to it and is stopped by it (${(end / 10).toFixed(1)} m off)`)
      // (Drawn on from its last step, a car meets any wall a frame late: where it comes to stand is what counts.)
      const stands = log.slice(-20).reduce((d, l) => Math.max(d, l.post), 0)
      check(stands < 1.5, `${c.id}: it stands before the car and not in it (${stands} cells deep)`)
    }
    if (c.what === LAMP) check(got.was.lit === 1 && got.lit === 0 && got.unlit, `${c.id}: it lit the street (${got.was.lit}) and lies dark (${got.lit}${got.unlit ? '' : ', its own cells still lit'})`)
    if (c.lines) check(got.was.lines > 0 && (c.falls ? got.lines === 0 : got.lines === got.was.lines), `${c.id}: ${c.falls ? 'its lines go down with it' : 'its lines stay up'} (${got.was.lines} tied at its top, then ${got.lines})`)
    if (c.lines && c.falls) check(got.walled.length === 0, `${c.id}: none of its lines lies in a house (${got.walled.length} places of them${got.walled.length ? `, as at ${got.walled[0]}` : ''})`)
    check(log.every((l) => l.drawn > 0), `${c.id}: it is drawn in its true shape all the while`)
    const bright = log.reduce((b, l, i) => (l.glow > (log[b]?.glow ?? 0) ? i : b), 0)
    check(c.arcs ? log[bright].glow > 0.5 && log.some((l) => l.glow > 0.3 && l.extra > 0) && Math.max(...log.map((l) => l.sparks)) > 60 : log.every((l) => l.glow === 0), `${c.id}: ${c.arcs ? `its wires arc (${log[bright].glow}), throw sparks (${Math.max(...log.map((l) => l.sparks))} at once), and light the street` : 'nothing arcs'}`)
    if (film) {
      mkdirSync(resolve(film), { recursive: true })
      writeFileSync(join(resolve(film), `${c.id}.json`), JSON.stringify({ log, walled: got.walled }))
      const n = await page.evaluate(() => globalThis.F.length)
      for (let i = Math.max(0, met - 2); i < Math.min(n, met + 70); i += i < met + 24 ? 1 : 2) {
        const b64 = await page.evaluate(async (i) => { const b = await globalThis.F[i].convertToBlob({ type: 'image/png' }), u = new Uint8Array(await b.arrayBuffer()); let s = ''; for (let k = 0; k < u.length; k += 32768) s += String.fromCharCode(...u.subarray(k, k + 32768)); return btoa(s) }, i)
        writeFileSync(join(resolve(film), `${c.id}-${String(i).padStart(3, '0')}-${log[i].t.toFixed(2)}s-g${log[i].glow}${log[i].within || log[i].post ? `-in${log[i].within || log[i].post}` : ''}.png`), Buffer.from(b64, 'base64'))
      }
    }
    await page.evaluate(() => { globalThis.F = [] })
  }
  // The world put back (`reset`): what fell stands again, and nothing of it is left lying or drawn.
  if (car) {
    const back = await page.evaluate(async () => {
      const e = globalThis.engine
      if (!e.furniture) return null
      const fell = e.furniture.fallen.map((f) => f.at), what = e.furniture.fallen.map((f) => `${['', 'lamp', 'sign', 'pole', 'steel pole'][f.what]} at ${f.at} by ${f.how}`)
      await e.reset()
      await globalThis.K.settle(20_000)
      return { what, fell: fell.length, lie: e.furniture.fallen.length, arcing: e.furniture.arcing, up: fell.filter(([x, y, z]) => {
        // (Far from the eye the core holds no tile to ask of.)
        const here = Math.hypot(x / 10 - e.pose.x, z / 10 - e.pose.z) < 150
        return (!here || e.kind(x, y + 10, z) !== 0) && e.furniture.near(x, z, 3).every((t) => !t.down)
      }).length }
    })
    if (back?.fell) console.log(`what fell: ${back.what.join('; ')}`)
    if (back?.fell) check(back.lie === 0 && back.arcing === 0 && back.up === back.fell, `the world put back: ${back.up} of the ${back.fell} that fell stand, ${back.lie} still lie`)
  }
} finally {
  await browser?.close().catch(() => {})
  giveBack?.()
  site.stop?.()
}
if (failures.length) { console.error(`\nsf-knock: ${failures.length} failed\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-knock: ok')
process.exit(0)
