// Plain-driving phone memory soak across San Francisco districts (#255).
//
// The owner's iPhone loses the tab (2048 MB WebKit WebContent jetsam limit) during ordinary play:
// spawn, get into a car, and drive off through San Francisco. No rockets or extreme stunts needed.
//
// This runs in phone emulation (440x755 @3x, phone tier, graphics high), enters a car, and drives
// continuously through multiple SF districts at ordinary speeds (40-100 km/h) with normal turns and
// occasional ordinary traffic bumps. It samples Wasm (page + per-worker), JS heap + typed-array
// backing, GPU buffers & textures by category, canvases, tiles, packs, street-life squares, parked
// cars, the cell pool, and process RSS every second, plots memory against time and distance, and
// reports per-category growth per km.
//
//   node test/drive-soak.mjs [--dist dist-sf] [--minutes 10] [--seed 1] [--guard] [--out DIR] [--heap] [--headed]
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has } from './kit.mjs'
import {
  asciiSeries,
  BUDGET,
  computeGrowthPerKm,
  evaluatePhoneBudget,
  launchPhoneSession,
  MB,
  mb,
  printGrowthTable,
  printSummaryTable,
  sleep,
  summarizeSamples,
  writePlotArtifacts,
} from './phone-memory.mjs'

export { BUDGET }

/** Deterministic PRNG (Mulberry32) so any seed replays the exact same route choices. */
export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Multi-district San Francisco driving loop in world metres (x east, z south).
 * Covers North Beach -> Financial District -> Union Square -> Civic Center ->
 * Western Addition -> Pacific Heights -> Marina -> Russian Hill (~11 km loop).
 */
export const SF_DISTRICTS = [
  { name: 'North Beach', at: [52136, 66351] },
  { name: 'Financial District', at: [52850, 67050] },
  { name: 'Union Square', at: [52120, 67480] },
  { name: 'Civic Center', at: [51220, 67820] },
  { name: 'Western Addition', at: [49900, 67850] },
  { name: 'Pacific Heights', at: [50380, 66780] },
  { name: 'Marina', at: [50320, 65880] },
  { name: 'Russian Hill', at: [51420, 66200] },
]

/**
 * Spawns or enters a car on a clear street near the player (preferring a nearby parked SUV/car if
 * reachable, otherwise spawning a drivable fineCar on the nearest open road segment).
 */
async function enterStartingCar(page) {
  return page.evaluate(async () => {
    const e = globalThis.engine
    if (e.alive.riding) return { ok: true, how: 'already', name: e.alive.riding.name }

    // Wait briefly for street graph & parked cars around arrival.
    for (let i = 0; i < 40 && !e.street?.ready; i++) await new Promise((r) => setTimeout(r, 250))

    // 1. Try to find a nearby parked SUV (matching the owner's ordinary play flow) or any parked car.
    const ox = e.pose.x * 10, oz = e.pose.z * 10
    const nearby = (e.street?.cars?.(ox, oz, 2500) ?? [])
      .filter((c) => c.kind === 'parked' && !c.living)
      .sort((a, b) => {
        const aSuv = /suv/i.test(a.name) || a.model === 'suv' ? 0 : 1
        const bSuv = /suv/i.test(b.name) || b.model === 'suv' ? 0 : 1
        if (aSuv !== bSuv) return aSuv - bSuv
        return Math.hypot(a.x - ox, a.z - oz) - Math.hypot(b.x - ox, b.z - oz)
      })

    if (nearby.length) {
      const target = nearby[0]
      // Walk player next to the parked car so street.ts wakes it naturally, then press E to enter.
      const gy = Math.round(e.ground(target.x / 10, target.z / 10) * 10)
      if (gy > -25) {
        const sideX = target.x - Math.sin(target.heading) * 24
        const sideZ = target.z + Math.cos(target.heading) * 24
        e.me.walk(false)
        Object.assign(e.pose, { x: sideX / 10, y: gy / 10 + 1.8, z: sideZ / 10, yaw: Math.atan2(target.x - sideX, -(target.z - sideZ)), pitch: -0.05 })
        e.me.walk(true)
        for (let t = 0; t < 24 && !e.alive.riding; t++) {
          await new Promise((r) => setTimeout(r, 250))
          const liveCar = e.alive.things.find((th) => th.alive && ['drive', 'ride'].includes(th.controls) && (() => {
            const w = e.alive.where(th)
            return w && Math.hypot(w.at[0] - target.x, w.at[2] - target.z) < 80
          })())
          if (liveCar) {
            e.alive.mount(liveCar)
            if (e.alive.riding === liveCar) return { ok: true, how: 'parked', name: liveCar.name, at: [target.x, gy, target.z] }
          }
        }
      }
    }

    // 2. Fallback: find a clear open street segment near the player and spawn a car on it.
    const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }
    let best = null, bestDist = Infinity
    for (const r of e.street?.roads?.(ox, oz, 2600) ?? []) {
      if (r.open === false || !r.line || r.line.length < 4 || (r.flags & 4)) continue
      const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
      const len = Math.hypot(x1 - x0, z1 - z0)
      if (len < 150) continue
      const dx = (x1 - x0) / len, dz = (z1 - z0) / len
      const tx = Math.round(x0 + dx * 40 - dz * 16), tz = Math.round(z0 + dz * 40 + dx * 16)
      const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
      if (gy <= -25 || solid(tx, gy + 10, tz)) continue
      const d = Math.hypot(tx - ox, tz - oz)
      if (d < bestDist) { bestDist = d; best = { x: tx, y: gy + 5, z: tz, heading: Math.atan2(dz, dx) } }
    }
    const spot = best ?? { x: Math.round(ox), y: Math.round(e.ground(ox / 10, oz / 10) * 10) + 6, z: Math.round(oz), heading: 0 }
    e.me.walk(false)
    Object.assign(e.pose, { x: spot.x / 10, y: spot.y / 10 + 3, z: spot.z / 10, yaw: Math.PI / 2, pitch: 0 })
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 800))
    const car = await e.alive.spawn(e.fineCar([spot.x, spot.y, spot.z]))
    if (car?.alive) {
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - spot.heading
      e.alive.place(car, [spot.x, spot.y + 4, spot.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      await new Promise((r) => setTimeout(r, 400))
      e.alive.mount(car)
    }
    return { ok: Boolean(car?.alive && e.alive.riding === car), how: 'spawned', name: car?.name ?? 'none', at: [spot.x, spot.y, spot.z] }
  })
}

/**
 * Installs a lightweight autonomous plain-driver controller inside the page.
 * Follows the real SF street graph toward each district waypoint at ordinary speeds (40-100 km/h),
 * takes normal turns at junctions, naturally encounters traffic (with ordinary bumps), and recovers
 * cleanly if wedged against a kerb or traffic jam.
 */
async function runPlainDrive(page, { durationSec, seed, districts, onProgress }) {
  await page.evaluate(({ seed, districts }) => {
    // Mulberry32 inside page for deterministic turn tie-breaking
    let a = seed >>> 0
    const rng = () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    const e = globalThis.engine
    const wrapAngle = (x) => {
      let d = x
      while (d > Math.PI) d -= 2 * Math.PI
      while (d < -Math.PI) d += 2 * Math.PI
      return d
    }

    const state = {
      running: true,
      districtIdx: 1 % districts.length,
      districtEnteredAt: performance.now(),
      districtsVisited: [districts[0].name],
      currentRoadKey: null,
      visitedRoads: new Set(),
      stuckS: 0,
      recoverUntil: 0,
      recoverDir: 1,
      recoverTries: 0,
      unsticks: 0,
      turns: 0,
      maxKmh: 0,
      speedSum: 0,
      speedSamples: 0,
      steerAccum: 0,
      steering: 0,
      gasHeld: false,
      brakeHeld: false,
      lastTick: performance.now(),
      roadCacheAt: 0,
      roads: [],
      byKey: new Map(),
      lastPos: null,
      distM: 0,
    }

    const setSteer = (dir) => {
      if (dir === state.steering) return
      if (state.steering) e.input.hold(state.steering > 0 ? 'KeyD' : 'KeyA', false)
      if (dir) e.input.hold(dir > 0 ? 'KeyD' : 'KeyA', true)
      state.steering = dir
    }
    const setGas = (on) => { if (on !== state.gasHeld) { e.input.hold('KeyW', on); state.gasHeld = on } }
    const setBrake = (on) => { if (on !== state.brakeHeld) { e.input.hold('KeyS', on); state.brakeHeld = on } }
    const releaseAll = () => { setSteer(0); setGas(false); setBrake(false); e.input.hold('ShiftLeft', false) }

    const refreshRoads = (cx, cz, force = false) => {
      const now = performance.now()
      if (!force && state.roads.length && now - state.roadCacheAt < 2000) return
      state.roadCacheAt = now
      const list = (e.street?.roads?.(cx, cz, 4500) ?? []).filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
      state.roads = list
      state.byKey = new Map(list.map((r) => [r.key, r]))
    }

    const segDir = (line, idx = 0) => Math.atan2(line[idx + 3] - line[idx + 1], line[idx + 2] - line[idx])

    const pickRoad = (cx, cz, heading, goalX, goalZ) => {
      refreshRoads(cx, cz)
      const cur = state.currentRoadKey ? state.byKey.get(state.currentRoadKey) : null
      // Check if we're near the end of the current road; if so, pick one of its `next` roads toward the goal.
      if (cur) {
        const ex = cur.line[cur.line.length - 2], ez = cur.line[cur.line.length - 1]
        const distEnd = Math.hypot(ex - cx, ez - cz)
        if (distEnd > 140) return cur
        const cands = (cur.next ?? []).map((k) => state.byKey.get(k)).filter(Boolean)
        if (cands.length) {
          const goalAng = Math.atan2(goalZ - cz, goalX - cx)
          let best = null, bestScore = -Infinity
          for (const n of cands) {
            const ang = segDir(n.line, 0)
            const turnCost = Math.abs(wrapAngle(ang - heading))
            if (turnCost > 2.4) continue // avoid U-turns
            const alignGoal = Math.cos(wrapAngle(ang - goalAng))
            const revisitPenalty = state.visitedRoads.has(n.key) ? -0.45 : 0
            const score = alignGoal * 1.4 - turnCost * 0.35 + revisitPenalty + (rng() - 0.5) * 0.15
            if (score > bestScore) { bestScore = score; best = n }
          }
          if (best) {
            if (Math.abs(wrapAngle(segDir(best.line, 0) - heading)) > 0.45) state.turns++
            state.currentRoadKey = best.key
            state.visitedRoads.add(best.key)
            if (state.visitedRoads.size > 200) state.visitedRoads.clear()
            return best
          }
        }
      }

      // Otherwise find nearest road aligned with heading / goal.
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.roads) {
        const sx = r.line[0], sz = r.line[1], ex = r.line[r.line.length - 2], ez = r.line[r.line.length - 1]
        const mx = (sx + ex) * 0.5, mz = (sz + ez) * 0.5
        const d = Math.hypot(mx - cx, mz - cz)
        if (d > 1400) continue
        const ang = segDir(r.line, 0)
        const headDiff = Math.abs(wrapAngle(ang - heading))
        const goalAlign = Math.cos(wrapAngle(ang - goalAng))
        const score = goalAlign * 1.2 - headDiff * 0.6 - d / 500 + (state.visitedRoads.has(r.key) ? -0.3 : 0)
        if (score > bestScore) { bestScore = score; best = r }
      }
      if (best) {
        state.currentRoadKey = best.key
        state.visitedRoads.add(best.key)
      }
      return best
    }

    const lookaheadOnRoad = (r, cx, cz) => {
      const line = r.line
      let bestDist = Infinity, bestI = 0
      for (let i = 0; i + 1 < line.length; i += 2) {
        const d = Math.hypot(line[i] - cx, line[i + 1] - cz)
        if (d < bestDist) { bestDist = d; bestI = i }
      }
      // Walk ~35 m (350 cells) forward along polyline, offset 1.65 m into right lane.
      let rem = 350, px = line[bestI], pz = line[bestI + 1], dx = 1, dz = 0
      for (let i = bestI; i + 3 < line.length; i += 2) {
        const ax = line[i], az = line[i + 1], bx = line[i + 2], bz = line[i + 3]
        const seg = Math.hypot(bx - ax, bz - az)
        if (seg < 1) continue
        dx = (bx - ax) / seg; dz = (bz - az) / seg
        if (seg >= rem) { px = ax + dx * rem; pz = az + dz * rem; rem = 0; break }
        rem -= seg; px = bx; pz = bz
      }
      if (rem > 0 && r.next?.length) {
        const nxt = state.byKey.get(r.next[0])
        if (nxt && nxt.line.length >= 4) {
          const ax = nxt.line[0], az = nxt.line[1], bx = nxt.line[2], bz = nxt.line[3]
          const seg = Math.hypot(bx - ax, bz - az) || 1
          dx = (bx - ax) / seg; dz = (bz - az) / seg
          px = ax + dx * Math.min(rem, seg); pz = az + dz * Math.min(rem, seg)
        }
      }
      // Right-hand lane offset (16.5 cells = 1.65 m)
      return { tx: px - dz * 16.5, tz: pz + dx * 16.5 }
    }

    const unstickOntoRoad = (car, cx, cz, goalX, goalZ) => {
      refreshRoads(cx, cz, true)
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.roads) {
        const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
        const seg = Math.hypot(x1 - x0, z1 - z0)
        if (seg < 120) continue
        const d = Math.hypot(x0 - cx, z0 - cz)
        if (d < 80 || d > 900) continue
        const dx = (x1 - x0) / seg, dz = (z1 - z0) / seg
        const tx = Math.round(x0 + dx * 40 - dz * 16.5), tz = Math.round(z0 + dz * 40 + dx * 16.5)
        const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
        if (gy <= -25) continue
        const align = Math.cos(wrapAngle(Math.atan2(dz, dx) - goalAng))
        const score = align * 1.5 - d / 500
        if (score > bestScore) { bestScore = score; best = { x: tx, y: gy + 8, z: tz, heading: Math.atan2(dz, dx), key: r.key } }
      }
      if (!best) return false
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - best.heading
      e.alive.place(car, [best.x, best.y, best.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      state.currentRoadKey = best.key
      state.unsticks++
      state.stuckS = 0
      state.recoverTries = 0
      return true
    }

    const timer = setInterval(() => {
      if (!state.running) return
      const now = performance.now()
      const dt = Math.min(0.2, Math.max(0.01, (now - state.lastTick) / 1000))
      state.lastTick = now

      const car = e.alive?.riding
      if (!car || !car.alive) { releaseAll(); return }
      const w = e.alive.where(car)
      if (!w) { releaseAll(); return }
      const cx = w.at[0], cz = w.at[2]
      const heading = Math.atan2(w.front[2], w.front[0])
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > state.maxKmh) state.maxKmh = kmh
      state.speedSum += kmh
      state.speedSamples++

      if (state.lastPos) {
        const d = Math.hypot(cx - state.lastPos[0], cz - state.lastPos[1]) / 10
        if (d < 100) state.distM += d
      }
      state.lastPos = [cx, cz]

      // Advance district waypoint when within 320 m or after 80 s on one leg.
      const distObj = districts[state.districtIdx]
      const goalX = distObj.at[0] * 10, goalZ = distObj.at[1] * 10
      const toGoalM = Math.hypot(goalX - cx, goalZ - cz) / 10
      if (toGoalM < 320 || now - state.districtEnteredAt > 80_000) {
        state.districtIdx = (state.districtIdx + 1) % districts.length
        state.districtEnteredAt = now
        const nextName = districts[state.districtIdx].name
        if (!state.districtsVisited.includes(nextName)) state.districtsVisited.push(nextName)
      }

      // Active reverse-recovery maneuver if bumped/blocked
      if (now < state.recoverUntil) {
        setGas(false)
        setBrake(true)
        setSteer(state.recoverDir)
        return
      }

      // Stuck detection (ordinary bumper jam or kerb snag)
      if (kmh < 5) {
        state.stuckS += dt
        if (state.stuckS > 3.0) {
          state.recoverTries++
          state.stuckS = 0
          if (state.recoverTries >= 2) {
            releaseAll()
            unstickOntoRoad(car, cx, cz, goalX, goalZ)
            return
          }
          state.recoverDir = state.recoverTries % 2 === 1 ? 1 : -1
          state.recoverUntil = now + 1200
          return
        }
      } else {
        state.stuckS = Math.max(0, state.stuckS - dt * 2)
        if (kmh > 25) state.recoverTries = 0
      }

      // Follow SF road graph toward the current district
      const road = pickRoad(cx, cz, heading, goalX, goalZ)
      let tx = goalX, tz = goalZ
      if (road) {
        const pt = lookaheadOnRoad(road, cx, cz)
        tx = pt.tx; tz = pt.tz
      }
      const err = wrapAngle(Math.atan2(tz - cz, tx - cx) - heading)
      const absErr = Math.abs(err)

      // Target ordinary city driving speed: 45 km/h in turns, 75-95 km/h on straight avenues (never > 100 km/h).
      const targetKmh = absErr > 0.55 ? 45 : absErr > 0.25 ? 65 : 85
      if (kmh < targetKmh - 4) { setBrake(false); setGas(true) }
      else if (kmh > targetKmh + 10) { setGas(false); setBrake(true) }
      else { setGas(false); setBrake(false) }

      // Proportional PWM steering
      state.steerAccum += Math.max(-1, Math.min(1, err * 2.6))
      if (state.steerAccum > 0.45) { state.steerAccum -= 1; setSteer(1) }
      else if (state.steerAccum < -0.45) { state.steerAccum += 1; setSteer(-1) }
      else setSteer(0)
    }, 50)

    globalThis.__driveSoak = {
      state,
      stop() {
        state.running = false
        clearInterval(timer)
        releaseAll()
        return {
          distM: Math.round(state.distM * 10) / 10,
          avgKmh: state.speedSamples ? Math.round((state.speedSum / state.speedSamples) * 10) / 10 : 0,
          maxKmh: Math.round(state.maxKmh * 10) / 10,
          turns: state.turns,
          unsticks: state.unsticks,
          districtsVisited: state.districtsVisited,
          currentDistrict: districts[state.districtIdx].name,
        }
      },
      status() {
        return {
          distM: Math.round(state.distM * 10) / 10,
          avgKmh: state.speedSamples ? Math.round((state.speedSum / state.speedSamples) * 10) / 10 : 0,
          maxKmh: Math.round(state.maxKmh * 10) / 10,
          turns: state.turns,
          unsticks: state.unsticks,
          districtsVisited: state.districtsVisited,
          currentDistrict: districts[state.districtIdx].name,
        }
      },
    }
  }, { seed, districts })

  const startedAt = Date.now()
  const endAt = startedAt + durationSec * 1000
  let nextLogAt = startedAt + 30_000
  while (Date.now() < endAt) {
    await sleep(1000)
    const alive = await page.evaluate(() => Boolean(globalThis.__driveSoak?.state?.running && globalThis.engine?.alive?.riding?.alive)).catch(() => false)
    if (!alive) {
      // Re-enter car if lost or dismounted unexpectedly
      const re = await enterStartingCar(page).catch(() => ({ ok: false }))
      if (!re.ok) break
    }
    if (Date.now() >= nextLogAt) {
      nextLogAt += 30_000
      const st = await page.evaluate(() => globalThis.__driveSoak?.status?.() ?? null).catch(() => null)
      onProgress?.(st)
    }
  }
  return page.evaluate(() => globalThis.__driveSoak?.stop?.() ?? null).catch(() => null)
}

/** Runs the plain-driving SF soak programmatically or via CLI. */
export async function runDriveSoak(options = {}) {
  const minutes = Number(options.minutes ?? 10)
  const seed = Number(options.seed ?? 1)
  const guard = Boolean(options.guard ?? false)
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-drive-soak-s${seed}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  const session = await launchPhoneSession({
    dist: options.dist ?? 'dist-sf',
    url: options.url,
    out: outDir,
    headed: Boolean(options.headed),
    maxTurnMs: Math.max(3600_000, (minutes + 5) * 60_000),
  })

  const onSig = () => void session.close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  try {
    session.startSampler(1000)
    const device = await session.openSf({ enterCity: true })
    const before = session.samples.at(-1)
    if (options.heap) await session.heapOf('before-drive')

    session.state.phase = 'enter car'
    session.state.action = 'enter-car'
    const car = await enterStartingCar(session.page)
    console.log(`\nStarting plain-driving soak: ${minutes} min, seed=${seed}, car=${car.name} (${car.how}, ok=${car.ok})`)
    if (!car.ok) throw new Error('could not enter a starting car for drive-soak')

    // Reset distance baseline once seated in car, ready to drive.
    session.state.distM = 0
    session.state.lastPose = null
    const driveStartIdx = session.samples.length
    session.state.phase = 'driving'
    session.state.action = `drive:${SF_DISTRICTS[1].name}`

    const crashes0 = await session.page.evaluate(() => globalThis.engine.recorder?.summary?.().crashes ?? 0).catch(() => 0)
    const driveStats = await runPlainDrive(session.page, {
      durationSec: Math.round(minutes * 60),
      seed,
      districts: SF_DISTRICTS,
      onProgress: (st) => {
        if (st?.currentDistrict) session.state.action = `drive:${st.currentDistrict}`
        session.say(session.samples.at(-1))
        if (st) console.log(`    route: ${(st.distM / 1000).toFixed(2)} km, avg ${st.avgKmh} km/h (max ${st.maxKmh}), turns ${st.turns}, unsticks ${st.unsticks}, districts [${st.districtsVisited.join(', ')}]`)
      },
    })
    const driveEndIdx = session.samples.length
    if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

    // Settle after parking/exiting car
    session.state.phase = 'settling'
    session.state.action = 'settling'
    await session.page.evaluate(() => { const e = globalThis.engine; if (e.alive.riding) e.alive.mount(null) }).catch(() => {})
    await sleep(guard ? 15_000 : 25_000)
    await session.mark('settled', 'settled')
    if (options.heap) await session.heapOf('after-drive')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const rows = summarizeSamples(session.samples, before)
    const driveSamples = session.samples.slice(driveStartIdx, driveEndIdx)
    const growth = computeGrowthPerKm(driveSamples.length >= 10 ? driveSamples : session.samples, { warmupM: 500 })

    printSummaryTable(rows)
    printGrowthTable(growth)

    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 12 })) console.log(line)
    console.log('\nMemory vs distance:')
    for (const line of asciiSeries(driveSamples.length >= 10 ? driveSamples : session.samples, { xKey: 'distM', xLabel: 'dist', buckets: 12 })) console.log(line)

    console.log('\nLargest GPU objects still held:')
    for (const [label, count, bytes] of top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)
    console.log(`\nWhen GPU held the most (${mb(session.gpuPeak.bytes)} MB at ${session.gpuPeak.t} s / ${(session.gpuPeak.distM / 1000).toFixed(2)} km, ${session.gpuPeak.phase}):`)
    for (const [label, count, bytes] of session.gpuPeak.top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)

    const last = session.samples.at(-1)
    console.log('\nWorkers at the end:')
    for (const w of last?.perWorker ?? []) {
      console.log(`  ${w.url.padEnd(28)} wasm ${w.wasm.map(mb).join(' + ') || '-'} MB, heap ${mb(w.heap)} MB, typed arrays ${mb(w.backing)} MB`)
    }

    const summary = {
      scenario: 'just-drive',
      seed,
      minutes,
      car,
      driveStats,
      crashes: (told?.crashes ?? 0) - crashes0,
      device,
      told,
      errors: session.errors,
      consoleErrors: session.consoleErrors.slice(0, 20),
      rows,
      growth,
      top,
      gpuPeak: session.gpuPeak,
      workers: last?.perWorker ?? [],
      budget: BUDGET,
    }
    writeFileSync(join(outDir, 'samples.jsonl'), session.samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    writeFileSync(join(outDir, 'growth.json'), JSON.stringify(growth, null, 2))
    writePlotArtifacts(outDir, session.samples)
    console.log(`\nwritten to ${outDir}`)

    const verdict = evaluatePhoneBudget({
      rows,
      workers: summary.workers,
      told,
      errors: session.errors,
      growth,
      checkTotal: true,
      checkSettled: true,
      checkDriveGrowth: true,
      checkAnomalies: false,
    })

    // Ensure the car actually drove meaningful distance.
    const minDistM = Math.min(400, minutes * 80)
    const droveM = driveStats?.distM ?? (rows.totalBytes ? (session.samples.at(-1)?.distM ?? 0) : 0)
    if (droveM < minDistM) {
      const msg = `car actually drove far enough (${droveM.toFixed(0)} m < ${minDistM.toFixed(0)} m)`
      console.log(`  FAIL ${msg}`)
      verdict.failures.push(msg)
      verdict.ok = false
    } else {
      console.log(`  ok   car drove ${(droveM / 1000).toFixed(2)} km across ${(driveStats?.districtsVisited ?? []).length} district(s): ${(driveStats?.districtsVisited ?? []).join(', ')}`)
    }

    return { ok: verdict.ok, failures: verdict.failures, summary, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const guard = has('guard')
  const minutes = Number(arg('minutes', guard ? '4' : '10'))
  const seed = Number(arg('seed', '1'))
  const result = await runDriveSoak({
    dist: arg('dist', 'dist-sf'),
    url: arg('url', ''),
    minutes,
    seed,
    guard,
    out: arg('out', ''),
    heap: has('heap'),
    headed: has('headed'),
  })
  if (guard && !result.ok) {
    console.error(`FAILED\n  ${result.failures.join('\n  ')}`)
    process.exit(1)
  }
  if (!result.ok && result.summary.errors.length) {
    console.error(`FAILED (page errors)\n  ${result.summary.errors.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`drive-soak: ${result.ok ? 'ok' : 'over phone budget (reported)'}`)
  process.exit(0)
}
