// The chase driver's work in one tick (#974): play-gate.mjs voids a run whose driver (scenarios.mjs
// runHighSpeedDriveBeat) held the page's thread for over half a frame, and the street's `roads()` copies and
// clearance-probes every road it returns, so what one tick may cost is the number of roads it asks the street for.
//
// Runs the real driver against a stand-in street (a jittered grid of a few thousand roads round the chase's
// waypoints) and a simple car, ticking its timer by hand on a fixed clock, and fails when any tick after the first,
// whole look asks for more than a quarter of the roads that look returned. (The whole look, every 1.4 s before #974,
// took 5 to 7 ms on an M1 Pro; the budget is 2 ms, so a tick may do at most about a quarter of it.) The car is held
// still twice so the driver's unstick runs too.
//
//   node engine/test/drive-road-asks.mjs                       the check (seeds 1, 2, 3)
//   node engine/test/drive-road-asks.mjs --against <file.mjs>  also drives another scenarios.mjs (kept in engine/test,
//                                                               for its imports) and says whether every input the
//                                                               two drivers gave is the same
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { arg, here } from './kit.mjs'

const SECONDS = 40
const TICK_MS = 50
// A tick may ask for at most this share of the whole look's roads (2 ms of the 5 to 7 ms a whole look took).
const TICK_SHARE = 0.25

function mulberry(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A stand-in street: a jittered grid of two-way roads (cells), with a few alleys and closed roads, in a fixed order. */
function standInStreet() {
  const rnd = mulberry(7)
  const STEP = 700, X0 = 515000, X1 = 540000, Z0 = 650000, Z1 = 690000
  const nx = Math.floor((X1 - X0) / STEP) + 1, nz = Math.floor((Z1 - Z0) / STEP) + 1
  const node = (i, j) => [X0 + i * STEP + (rnd() - 0.5) * 240, Z0 + j * STEP + (rnd() - 0.5) * 240]
  const nodes = []
  for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) nodes.push(node(i, j))
  const at = (i, j) => nodes[i * nz + j]
  const roads = [], from = new Map()
  const add = (a, b, ia, ib) => {
    const bend = (rnd() - 0.5) * 120
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2, len0 = Math.hypot(b[0] - a[0], b[1] - a[1])
    const line = [a[0], a[1], mx - ((b[1] - a[1]) / len0) * bend, mz + ((b[0] - a[0]) / len0) * bend, b[0], b[1]]
    let len = 0
    for (let k = 0; k + 3 < line.length; k += 2) len += Math.hypot(line[k + 2] - line[k], line[k + 3] - line[k + 1])
    // The arc's middle, as the street keeps it (`mx`, `mz`).
    const h0 = Math.hypot(line[2] - line[0], line[3] - line[1]), f = len / 2 <= h0 ? len / 2 / h0 : (len / 2 - h0) / Math.hypot(line[4] - line[2], line[5] - line[3])
    const mid = len / 2 <= h0 ? [line[0] + (line[2] - line[0]) * f, line[1] + (line[3] - line[1]) * f] : [line[2] + (line[4] - line[2]) * f, line[3] + (line[5] - line[3]) * f]
    const r = { key: `${ia}>${ib}`, a: ia, b: ib, flags: rnd() < 0.05 ? 4 : 0, open: rnd() < 0.03 ? false : true, line, len, mx: mid[0], mz: mid[1], next: [] }
    roads.push(r)
    let list = from.get(ia); if (!list) from.set(ia, list = []); list.push(r)
  }
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      const id = i * nz + j
      if (i + 1 < nx) { add(at(i, j), at(i + 1, j), id, id + nz); add(at(i + 1, j), at(i, j), id + nz, id) }
      if (j + 1 < nz) { add(at(i, j), at(i, j + 1), id, id + 1); add(at(i, j + 1), at(i, j), id + 1, id) }
    }
  }
  for (const r of roads) r.next = (from.get(r.b) ?? []).filter((n) => n.b !== r.a).map((n) => n.key)
  const count = { calls: 0, roads: 0, probes: 0 }
  const probed = new Set()
  return {
    count,
    roads(x, z, rad) {
      count.calls++
      const out = []
      for (const r of roads) {
        if (Math.hypot(r.mx - x, r.mz - z) > rad + r.len / 2) continue
        if (!probed.has(r.key)) { probed.add(r.key); count.probes++ }
        out.push({ key: r.key, name: 0, a: r.a, b: r.b, ctl: 0, lanes: 2, flags: r.flags, next: r.next, line: Array.from(r.line), open: r.open })
      }
      count.roads += out.length
      return out
    },
  }
}

/** Drives one chase with the scenarios module at `modPath`: every input it gave, and the roads each tick asked for. */
export async function driveStandIn(modPath, seed, seconds = SECONDS) {
  const { runHighSpeedDriveBeat, NIGHT_CHASE_WAYPOINTS } = await import(pathToFileURL(resolve(modPath)).href)
  const street = standInStreet()
  const inputs = [], keys = new Set()
  let clock = 0, tick = 0, timer = null
  // Each seed starts at another waypoint, facing another way, and meets its walls at other times.
  const start = NIGHT_CHASE_WAYPOINTS[(seed - 1) % NIGHT_CHASE_WAYPOINTS.length].at
  const car = { alive: true, motor: { front: 0 }, x: start[0] * 10 + 150, z: start[1] * 10, h: seed * 2.1, v: 300, stillUntil: 0 }
  const say = (line) => inputs.push(`${tick} ${line}`)
  const engine = {
    input: { hold(k, on) { if (on) keys.add(k); else keys.delete(k); say(`${k} ${on ? 1 : 0}`) } },
    alive: {
      riding: car,
      telemetry: { get kmh() { return car.v * 0.36 } },
      where: () => ({ at: [car.x, 0, car.z], front: [Math.cos(car.h), 0, Math.sin(car.h)] }),
      place(_c, p, q) { car.x = p[0]; car.z = p[2]; car.h = -2 * Math.atan2(q[1], q[3]); car.stillUntil = 0; say(`place ${p.map((n) => Math.round(n)).join(',')}`) },
      kick(_c, v) { car.v = Math.hypot(v[0], v[2]); say(`kick ${Math.round(car.v)}`) },
    },
    street,
    ground: () => 0,
  }
  const ctx = vm.createContext({
    engine,
    performance: { now: () => clock },
    setInterval: (f) => { timer = f; return 1 },
    clearInterval: () => { timer = null },
  })
  const perTick = []
  const page = {
    async evaluate(fn, a) {
      const src = fn.toString()
      if (src.includes('__scenarioDrive?.stop')) {
        for (tick = 1; tick * TICK_MS <= seconds * 1000; tick++) {
          clock += TICK_MS
          const dt = TICK_MS / 1000
          // Held still twice (a wall), until the driver places the car somewhere else.
          if (tick === 120 + 40 * seed || tick === 440 + 30 * seed) car.stillUntil = clock + 9000
          if (clock < car.stillUntil) car.v = 0
          else {
            if (keys.has('KeyW')) car.v += (keys.has('ShiftLeft') ? 200 : 120) * dt
            if (keys.has('KeyS')) car.v -= 300 * dt
            car.v = Math.max(0, Math.min(550, car.v * (1 - 0.05 * dt)))
            const turn = 1.6 * Math.min(1, car.v / 100) * dt
            if (keys.has('KeyD')) car.h += turn
            if (keys.has('KeyA')) car.h -= turn
            car.x += Math.cos(car.h) * car.v * dt
            car.z += Math.sin(car.h) * car.v * dt
          }
          const before = { calls: street.count.calls, roads: street.count.roads, probes: street.count.probes }
          const t0 = performance.now()
          timer?.()
          const ms = performance.now() - t0
          perTick.push({ calls: street.count.calls - before.calls, roads: street.count.roads - before.roads, probes: street.count.probes - before.probes, ms })
        }
      }
      return vm.runInContext(`(${src})`, ctx)(a)
    },
  }
  const chase = await runHighSpeedDriveBeat(page, { durationSec: 0, seed, waypoints: NIGHT_CHASE_WAYPOINTS, targetKmh: 165, weave: true })
  const first = perTick.findIndex((p) => p.calls > 0)
  const after = perTick.slice(first + 1)
  const worst = after.reduce((m, p) => (p.roads > m.roads ? p : m), { roads: 0, calls: 0, probes: 0, ms: 0 })
  return {
    chase,
    inputs,
    hash: createHash('sha256').update(inputs.join('\n')).digest('hex').slice(0, 16),
    firstLook: perTick[first]?.roads ?? 0,
    worstTick: worst,
    mostProbes: Math.max(0, ...after.map((p) => p.probes)),
    // Wall time on this machine, without the street's clearance probes (the stand-in has none): a floor, not a gate.
    // (The tick taking the most roads, and the 99th percentile of ticks after the first 100: Node's own JIT and
    // collector pauses make the slowest tick noise.)
    worstMs: Math.round(worst.ms * 1000) / 1000,
    p99Ms: Math.round((after.slice(100).map((p) => p.ms).sort((x, y) => x - y)[Math.floor((after.length - 100) * 0.99)] ?? 0) * 1000) / 1000,
    meanRoads: Math.round(after.reduce((s, p) => s + p.roads, 0) / Math.max(1, after.length)),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const against = arg('against', '')
  let failed = false
  for (const seed of [1, 2, 3]) {
    const got = await driveStandIn(resolve(here, 'test', 'scenarios.mjs'), seed)
    const { distM, unsticks, visited } = got.chase
    console.log(`seed ${seed}: drove ${distM} m, ${unsticks} unsticks, ${visited.length} waypoints; the first look returned ${got.firstLook} roads; after it the most in one tick was ${got.worstTick.roads} (${got.worstTick.calls} asks), ${got.mostProbes} new probes at most, ${got.meanRoads} a tick on average, its tick ${got.worstMs} ms here, p99 ${got.p99Ms} ms; inputs ${got.hash}`)
    assert.ok(distM > 800 && unsticks >= 1 && visited.length >= 2, `seed ${seed}: the stand-in chase did not drive, unstick and move between waypoints, so it proves nothing`)
    const bound = Math.floor(got.firstLook * TICK_SHARE)
    if (got.worstTick.roads > bound) {
      console.error(`  FAIL: one tick asked the street for ${got.worstTick.roads} roads, over ${bound} (a quarter of the whole look's ${got.firstLook}): the driver would hold the page's thread past its 2 ms budget`)
      failed = true
    }
    if (against) {
      const other = await driveStandIn(resolve(against), seed)
      const same = other.hash === got.hash && other.inputs.length === got.inputs.length
      console.log(`  against ${against}: inputs ${other.hash}, ${same ? 'the same' : 'DIFFERENT'} (${got.inputs.length} and ${other.inputs.length} inputs; the most roads in one tick there ${other.worstTick.roads}, its tick ${other.worstMs} ms, p99 ${other.p99Ms} ms)`)
      if (!same) {
        const k = got.inputs.findIndex((l, i) => l !== other.inputs[i])
        console.log(`  first difference at input ${k}: here "${got.inputs[k]}", there "${other.inputs[k]}"`)
      }
    }
  }
  if (failed) process.exit(1)
  console.log('drive-road-asks: ok')
}
