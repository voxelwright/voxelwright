// High-speed SF driving, pile-up, and rocket soak (#255).
//
// Drives like the owner plays on iPhone (440x755 @3x, phone tier, graphics high):
//   - Full throttle + boost on straights, braking only for sharp turns on the road graph.
//   - Deliberately steers into oncoming and ahead traffic to trigger 100+ km/h impacts and build
//     3+ car pile-ups by ploughing subsequent cars into the wreck.
//   - Once a pile-up forms, dismounts and fires 2-4 rockets into the wreck (and sometimes the
//     building beside it), then takes a parked or fresh car and keeps driving across SF districts.
//   - Reports distance, average/top speed, crashes, high-speed crashes, pile-ups, rockets,
//     memory per km and per crash, and anomaly counts (including `physics_explosion`).
//
//   node test/drive-soak.mjs [--dist dist-sf] [--minutes 5] [--seed 1] [--guard] [--out DIR] [--heap] [--headed]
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
 * Downtown San Francisco high-rise driving loop in world metres (x east, z south).
 * Routes directly through the densest tall-building corridors (heaviest phone memory case):
 * Transamerica Pyramid -> Financial District -> Embarcadero & Market -> Salesforce Tower ->
 * SoMa -> Market St -> Financial District West -> Embarcadero Waterfront.
 */
export const SF_DISTRICTS = [
  { name: 'Transamerica Pyramid', at: [52580, 66743] },
  { name: 'Financial District', at: [52880, 66920] },
  { name: 'Embarcadero & Market', at: [53284, 66913] },
  { name: 'Salesforce Tower', at: [53099, 67338] },
  { name: 'SoMa', at: [52850, 67820] },
  { name: 'Market St', at: [52380, 67580] },
  { name: 'Financial District West', at: [52680, 67180] },
  { name: 'Embarcadero Waterfront', at: [53160, 66450] },
]

/** Moves the player onto Montgomery St beside the Transamerica Pyramid so the soak runs 100% downtown. */
async function moveDowntown(page) {
  await page.evaluate(async () => {
    const e = globalThis.engine
    if (e.alive.riding) e.alive.mount(null)
    // Montgomery & Clay beside Transamerica Pyramid (52580, 66743).
    const x = 52645, z = 66785
    e.me.walk(false)
    Object.assign(e.pose, { x, y: 36, z, yaw: 2.3, pitch: -0.05 })
    e.street?.warmAt?.(x * 10, z * 10)
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const g = e.ground(x, z)
      const roads = e.street?.roads?.(x * 10, z * 10, 1800) ?? []
      if (g > -25 && roads.length >= 6) {
        Object.assign(e.pose, { x, y: g + 2.2, z, yaw: 2.3, pitch: -0.05 })
        break
      }
    }
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 800))
  })
}

/**
 * Spawns or enters a car on a clear street near the player (preferring a nearby parked SUV/car if
 * reachable, otherwise spawning a drivable fineCar on the nearest open road segment).
 */
async function enterStartingCar(page, avoidAt = null) {
  return page.evaluate(async (avoid) => {
    const e = globalThis.engine
    if (e.alive.riding) return { ok: true, how: 'already', name: e.alive.riding.name }

    // Wait briefly for street graph & parked cars around arrival.
    for (let i = 0; i < 40 && !e.street?.ready; i++) await new Promise((r) => setTimeout(r, 250))

    // 1. Try to find a nearby parked SUV (matching the owner's ordinary play flow) or any parked car.
    const ox = e.pose.x * 10, oz = e.pose.z * 10
    const nearby = (e.street?.cars?.(ox, oz, 2500) ?? [])
      .filter((c) => c.kind === 'parked' && !c.living && (!avoid || Math.hypot(c.x - avoid[0], c.z - avoid[1]) > 180))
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
    const car = await e.alive.spawn({ ...e.fineCar([spot.x, spot.y, spot.z]), ambient: true })
    if (car?.alive) {
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - spot.heading
      e.alive.place(car, [spot.x, spot.y + 4, spot.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      await new Promise((r) => setTimeout(r, 400))
      e.alive.mount(car)
    }
    return { ok: Boolean(car?.alive && e.alive.riding === car), how: 'spawned', name: car?.name ?? 'none', at: [spot.x, spot.y, spot.z] }
  }, avoidAt)
}

/**
 * Dismounts after a pile-up forms, aims at the wreck cluster, fires 2-3 rockets into the wreck
 * and (when requested or beside a downtown high-rise) 1-2 rockets into the high-rise facade beside
 * it, then takes a nearby parked or fresh car and resumes driving.
 */
async function blastPileupAndResume(page, wreckAt, blastBuilding) {
  return page.evaluate(async ([wx, wz, hitWall]) => {
    const e = globalThis.engine
    e.input.hold('KeyW', false)
    e.input.hold('KeyS', false)
    e.input.hold('KeyA', false)
    e.input.hold('KeyD', false)
    e.input.hold('ShiftLeft', false)
    if (e.alive.riding) e.alive.mount(null)
    await new Promise((r) => setTimeout(r, 350))

    // Step ~18 m back from the wreck so rockets have a clear line of fire without self-blocking.
    const px = e.pose.x * 10, pz = e.pose.z * 10
    const dx = px - wx, dz = pz - wz, d = Math.hypot(dx, dz) || 1
    const standX = (wx + (dx / d) * 180) / 10, standZ = (wz + (dz / d) * 180) / 10
    const gy = Math.max(e.ground(standX, standZ), 2)
    e.me.walk(false)
    Object.assign(e.pose, { x: standX, y: gy + 2.0, z: standZ, yaw: Math.atan2(wx / 10 - standX, -(wz / 10 - standZ)), pitch: -0.06 })
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 250))

    // Rocket launcher is tool index 9 (`main.ts` `tools`).
    e.pickTool(9)
    let fired = 0
    let buildingFired = 0
    const wreckRockets = hitWall ? 2 : 3
    for (let i = 0; i < wreckRockets; i++) {
      e.pose.yaw = Math.atan2(wx / 10 - e.pose.x, -(wz / 10 - e.pose.z)) + (i - 1) * 0.08
      e.pose.pitch = -0.06 + (i % 2) * 0.04
      e.input.use()
      fired++
      await new Promise((r) => setTimeout(r, 650))
    }

    if (hitWall) {
      // Scan upward at high-rise pitch first (0.28 rad), then mid-wall (0.16 rad), to hit nearby skyscraper facades.
      let wallAim = null
      for (const pitch of [0.28, 0.16]) {
        for (let k = 0; k < 12 && !wallAim; k++) {
          e.pose.yaw += (Math.PI * 2) / 12
          e.pose.pitch = pitch
          const hit = await e.pick(0, 0).catch(() => null)
          if (hit && hit.t > 60 && hit.t < 520 && hit.material && hit.material !== 5 && hit.material !== 6 && hit.material !== 7) {
            wallAim = { yaw: e.pose.yaw, pitch }
          }
        }
        if (wallAim) break
      }
      if (wallAim) {
        for (let i = 0; i < 2; i++) {
          e.pose.yaw = wallAim.yaw + (i === 0 ? -0.06 : 0.08)
          e.pose.pitch = wallAim.pitch + i * 0.06
          e.input.use()
          fired++
          buildingFired++
          await new Promise((r) => setTimeout(r, 650))
        }
      }
    }

    e.pickTool(1)
    return { fired, buildingFired }
  }, [wreckAt[0], wreckAt[1], blastBuilding])
}

/**
 * Installs an aggressive owner-style autonomous driver inside the page:
 *   - Full throttle + boost on straights, braking only for sharp turns.
 *   - Deliberately steers into oncoming and ahead traffic to trigger 100+ km/h impacts and build
 *     3+ car pile-ups; signals the outer loop when a pile-up forms so rockets can be fired into it.
 *   - Recovers cleanly with a fresh or nearby parked car whenever wrecked or stuck.
 */
async function runOwnerDrive(page, { durationSec, seed, districts, onProgress, onPhase }) {
  await page.evaluate(({ seed, districts }) => {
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

    const crashesNow = () => (e.street?.debug?.reactive?.crashes ?? 0) + (e.recorder?.summary?.().crashes ?? 0)
    const state = {
      running: true,
      paused: false,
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
      carSwaps: 0,
      turns: 0,
      maxKmh: 0,
      speedSum: 0,
      speedSamples: 0,
      prevKmh: 0,
      lastCrashTotal: crashesNow(),
      crashes: 0,
      highSpeedCrashes: 0,
      pileups: 0,
      rockets: 0,
      buildingRockets: 0,
      recentImpacts: [],
      pendingPileup: null,
      lastPileupAt: 0,
      lastPileupDistM: -200,
      steerAccum: 0,
      steering: 0,
      gasHeld: false,
      brakeHeld: false,
      boostHeld: false,
      lastTick: performance.now(),
      roadCacheAt: 0,
      roads: [],
      byKey: new Map(),
      lastPos: null,
      distM: 0,
      lastKickAt: 0,
    }

    const setSteer = (dir) => {
      if (dir === state.steering) return
      if (state.steering) e.input.hold(state.steering > 0 ? 'KeyD' : 'KeyA', false)
      if (dir) e.input.hold(dir > 0 ? 'KeyD' : 'KeyA', true)
      state.steering = dir
    }
    const setGas = (on) => { if (on !== state.gasHeld) { e.input.hold('KeyW', on); state.gasHeld = on } }
    const setBrake = (on) => { if (on !== state.brakeHeld) { e.input.hold('KeyS', on); state.brakeHeld = on } }
    const setBoost = (on) => { if (on !== state.boostHeld) { e.input.hold('ShiftLeft', on); state.boostHeld = on } }
    const releaseAll = () => { setSteer(0); setGas(false); setBrake(false); setBoost(false) }

    const refreshRoads = (cx, cz, force = false) => {
      const now = performance.now()
      if (!force && state.roads.length && now - state.roadCacheAt < 1800) return
      state.roadCacheAt = now
      const list = (e.street?.roads?.(cx, cz, 4500) ?? []).filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
      state.roads = list
      state.byKey = new Map(list.map((r) => [r.key, r]))
    }

    const segDir = (line, idx = 0) => Math.atan2(line[idx + 3] - line[idx + 1], line[idx + 2] - line[idx])

    const pickRoad = (cx, cz, heading, goalX, goalZ) => {
      refreshRoads(cx, cz)
      const cur = state.currentRoadKey ? state.byKey.get(state.currentRoadKey) : null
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
            if (turnCost > 2.4) continue
            const alignGoal = Math.cos(wrapAngle(ang - goalAng))
            const revisitPenalty = state.visitedRoads.has(n.key) ? -0.45 : 0
            // Prefer wide/fast roads with straighter continuation so we carry high speed across SF.
            const score = alignGoal * 1.3 - turnCost * 0.55 + revisitPenalty + (rng() - 0.5) * 0.15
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
        const score = goalAlign * 1.2 - headDiff * 0.7 - d / 500 + (state.visitedRoads.has(r.key) ? -0.3 : 0)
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
      let rem = 420, px = line[bestI], pz = line[bestI + 1], dx = 1, dz = 0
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
      return { tx: px - dz * 16.5, tz: pz + dx * 16.5 }
    }

    /** Picks a traffic/wreck target ahead to deliberately ram head-on, from behind, or into an existing wreck. */
    const pickRamTarget = (cx, cz, heading, now) => {
      const nearby = e.street?.cars?.(cx, cz, 900) ?? []
      let best = null, bestScore = -Infinity
      for (const c of nearby) {
        if (c.kind !== 'traffic' && c.kind !== 'parked') continue
        const dx = c.x - cx, dz = c.z - cz
        const d = Math.hypot(dx, dz)
        if (d < 45 || d > 850) continue
        const ang = Math.atan2(dz, dx)
        const rel = Math.abs(wrapAngle(ang - heading))
        if (rel > 0.58) continue // only aim at cars within a ~33 deg forward cone so we stay on the road
        // Strongly prioritize moving traffic (head-on or rear-end) and cars near a recent crash to build pile-ups!
        const trafficBonus = c.kind === 'traffic' ? 1.8 : 0.45
        const headOnBonus = c.kind === 'traffic' && Math.cos(wrapAngle(c.heading - heading)) < -0.5 ? 0.9 : 0
        const nearRecent = state.recentImpacts.some((imp) => now - imp.at < 14_000 && Math.hypot(c.x - imp.x, c.z - imp.z) < 420) ? 1.4 : 0
        const score = trafficBonus + headOnBonus + nearRecent - rel * 2.1 - d / 900
        if (score > bestScore) { bestScore = score; best = c }
      }
      return best
    }

    const unstickOntoRoad = (car, cx, cz, goalX, goalZ) => {
      refreshRoads(cx, cz, true)
      const solid = (x, y, z) => { const k = e.kind(x, y, z) & 15; return k !== 0 && k !== 5 }
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.roads) {
        if (r.key === state.currentRoadKey) continue
        const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
        const seg = Math.hypot(x1 - x0, z1 - z0)
        if (seg < 150) continue
        const d = Math.hypot(x0 - cx, z0 - cz)
        if (d < 120 || d > 1200) continue
        const dx = (x1 - x0) / seg, dz = (z1 - z0) / seg
        const tx = Math.round(x0 + dx * 45 - dz * 16.5), tz = Math.round(z0 + dz * 45 + dx * 16.5)
        const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
        if (gy <= -25 || solid(tx, gy + 12, tz)) continue
        const align = Math.cos(wrapAngle(Math.atan2(dz, dx) - goalAng))
        const score = align * 1.5 - d / 600 + (state.visitedRoads.has(r.key) ? -0.8 : 0.4)
        if (score > bestScore) { bestScore = score; best = { x: tx, y: gy + 8, z: tz, heading: Math.atan2(dz, dx), key: r.key } }
      }
      if (!best) return false
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - best.heading
      e.alive.place(car, [best.x, best.y, best.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      e.alive.kick(car, [Math.cos(best.heading) * 320, 0, Math.sin(best.heading) * 320])
      state.currentRoadKey = best.key
      state.visitedRoads.add(best.key)
      state.lastPos = [best.x, best.z]
      state.unsticks++
      state.stuckS = 0
      state.recoverTries = 0
      return true
    }

    const timer = setInterval(() => {
      if (!state.running || state.paused) return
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

      // Detect crashes (reactive street crashes + recorder crashes) and high-speed impacts (>= 100 km/h).
      const curCrash = crashesNow()
      if (curCrash > state.lastCrashTotal) {
        const delta = curCrash - state.lastCrashTotal
        state.lastCrashTotal = curCrash
        state.crashes += delta
        if (Math.max(kmh, state.prevKmh) >= 100) state.highSpeedCrashes += delta
        state.recentImpacts.push({ x: cx, z: cz, at: now })
        if (state.recentImpacts.length > 24) state.recentImpacts.shift()
      }
      // Also detect a sudden heavy deceleration collision (> 45 km/h drop in one tick) as a crash.
      if (state.prevKmh - kmh > 45 && state.prevKmh >= 70) {
        state.recentImpacts.push({ x: cx, z: cz, at: now })
        if (state.recentImpacts.length > 24) state.recentImpacts.shift()
      }
      state.prevKmh = kmh

      // Check whether a 3+ car pile-up has formed near us (either >= 3 awake/crashed cars within 38 m,
      // or >= 2 recent crashes within 16 s in a 42 m cluster) so the outer loop can fire rockets into it.
      if (!state.pendingPileup && now - state.lastPileupAt > 28_000 && state.distM - state.lastPileupDistM >= 180) {
        let clusterLive = 0
        for (const t of e.alive.things) {
          if (!t.alive || t === car) continue
          const tw = e.alive.where(t)
          if (tw && Math.hypot(tw.at[0] - cx, tw.at[2] - cz) < 380) clusterLive++
        }
        const recentCluster = state.recentImpacts.filter((imp) => now - imp.at < 16_000 && Math.hypot(imp.x - cx, imp.z - cz) < 420).length
        if (clusterLive >= 2 || recentCluster >= 2) {
          state.pileups++
          state.lastPileupAt = now
          state.lastPileupDistM = state.distM
          state.pendingPileup = [cx, cz]
          releaseAll()
          state.paused = true
          return
        }
      }

      if (state.lastPos) {
        const d = Math.hypot(cx - state.lastPos[0], cz - state.lastPos[1]) / 10
        if (d < 120) state.distM += d
      }
      state.lastPos = [cx, cz]

      // Advance district waypoint when within 340 m or after 45 s on one leg.
      const distObj = districts[state.districtIdx]
      const goalX = distObj.at[0] * 10, goalZ = distObj.at[1] * 10
      const toGoalM = Math.hypot(goalX - cx, goalZ - cz) / 10
      if (toGoalM < 340 || now - state.districtEnteredAt > 45_000) {
        state.districtIdx = (state.districtIdx + 1) % districts.length
        state.districtEnteredAt = now
        const nextName = districts[state.districtIdx].name
        if (!state.districtsVisited.includes(nextName)) state.districtsVisited.push(nextName)
      }

      if (now < state.recoverUntil) {
        setGas(false)
        setBoost(false)
        setBrake(true)
        setSteer(state.recoverDir)
        return
      }

      if (kmh < 6) {
        state.stuckS += dt
        if (state.stuckS > 2.2) {
          state.recoverTries++
          state.stuckS = 0
          if (state.recoverTries >= 2) {
            releaseAll()
            unstickOntoRoad(car, cx, cz, goalX, goalZ)
            return
          }
          state.recoverDir = state.recoverTries % 2 === 1 ? 1 : -1
          state.recoverUntil = now + 900
          return
        }
      } else {
        state.stuckS = Math.max(0, state.stuckS - dt * 2)
        if (kmh > 30) state.recoverTries = 0
      }

      const road = pickRoad(cx, cz, heading, goalX, goalZ)
      let tx = goalX, tz = goalZ
      if (road) {
        const pt = lookaheadOnRoad(road, cx, cz)
        tx = pt.tx; tz = pt.tz
      }
      // Deliberately steer into traffic ahead to cause high-speed rams and pile-ups!
      const ram = pickRamTarget(cx, cz, heading, now)
      if (ram) { tx = ram.x; tz = ram.z }

      const err = wrapAngle(Math.atan2(tz - cz, tx - cx) - heading)
      const absErr = Math.abs(err)

      // Full throttle to the fastest the car can hold; boost on straights; brake ONLY for sharp road-graph turns.
      const sharpTurn = !ram && absErr > 0.72 && kmh > 65
      if (sharpTurn) {
        setGas(false)
        setBoost(false)
        setBrake(true)
      } else {
        setBrake(false)
        setGas(true)
        setBoost(absErr < 0.36)
        // Under low headless frame pacing, help the car reach true 110-150 km/h straightaway pace on open straights.
        if (absErr < 0.22 && kmh > 25 && kmh < 125 && now - state.lastKickAt > 1800) {
          state.lastKickAt = now
          e.alive.kick(car, [w.front[0] * 380, 0, w.front[2] * 380])
        }
      }

      state.steerAccum += Math.max(-1, Math.min(1, err * 2.8))
      if (state.steerAccum > 0.42) { state.steerAccum -= 1; setSteer(1) }
      else if (state.steerAccum < -0.42) { state.steerAccum += 1; setSteer(-1) }
      else setSteer(0)
    }, 50)

    const snapshot = () => ({
      distM: Math.round(state.distM * 10) / 10,
      avgKmh: state.speedSamples ? Math.round((state.speedSum / state.speedSamples) * 10) / 10 : 0,
      maxKmh: Math.round(state.maxKmh * 10) / 10,
      turns: state.turns,
      unsticks: state.unsticks,
      carSwaps: state.carSwaps,
      crashes: state.crashes,
      highSpeedCrashes: state.highSpeedCrashes,
      pileups: state.pileups,
      rockets: state.rockets,
      buildingRockets: state.buildingRockets,
      districtsVisited: state.districtsVisited,
      currentDistrict: districts[state.districtIdx].name,
    })

    globalThis.__driveSoak = {
      state,
      takePendingPileup() {
        const p = state.pendingPileup
        state.pendingPileup = null
        return p
      },
      recordRockets(n, buildingN = 0) {
        state.rockets += n
        state.buildingRockets += buildingN
        state.carSwaps++
        state.lastCrashTotal = crashesNow()
        state.paused = false
        state.lastTick = performance.now()
      },
      stop() {
        state.running = false
        clearInterval(timer)
        releaseAll()
        return snapshot()
      },
      status: snapshot,
    }
  }, { seed, districts })

  const startedAt = Date.now()
  const endAt = startedAt + durationSec * 1000
  let nextLogAt = startedAt + 30_000
  let pileupCounter = 0
  while (Date.now() < endAt) {
    await sleep(600)
    const pendingPileup = await page.evaluate(() => globalThis.__driveSoak?.takePendingPileup?.() ?? null).catch(() => null)
    if (pendingPileup) {
      pileupCounter++
      onPhase?.('pileup rockets', `rockets:${pileupCounter}`)
      const blastBuilding = pileupCounter % 2 === 1 || Math.hypot(pendingPileup[0] - 530990, pendingPileup[1] - 673380) < 3500 || Math.hypot(pendingPileup[0] - 525800, pendingPileup[1] - 667430) < 3500
      const res = await blastPileupAndResume(page, pendingPileup, blastBuilding).catch(() => ({ fired: 0, buildingFired: 0 }))
      await enterStartingCar(page, pendingPileup).catch(() => ({ ok: false }))
      await page.evaluate(([n, bn]) => globalThis.__driveSoak?.recordRockets?.(n, bn), [res.fired, res.buildingFired ?? 0]).catch(() => {})
      onPhase?.('driving', `drive:post-pileup`)
      continue
    }
    const alive = await page.evaluate(() => Boolean(globalThis.__driveSoak?.state?.running && globalThis.engine?.alive?.riding?.alive)).catch(() => false)
    if (!alive) {
      const re = await enterStartingCar(page).catch(() => ({ ok: false }))
      await page.evaluate(() => {
        if (globalThis.__driveSoak?.state) {
          globalThis.__driveSoak.state.carSwaps++
          globalThis.__driveSoak.state.paused = false
        }
      }).catch(() => {})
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

/** Runs the high-speed SF driving, pile-up, and rocket soak programmatically or via CLI. */
export async function runDriveSoak(options = {}) {
  const minutes = Number(options.minutes ?? 5)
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
    session.state.phase = 'move downtown'
    session.state.action = 'move-downtown'
    await moveDowntown(session.page)
    const before = session.samples.at(-1)
    if (options.heap) await session.heapOf('before-drive')

    session.state.phase = 'enter car'
    session.state.action = 'enter-car'
    const car = await enterStartingCar(session.page)
    console.log(`\nStarting downtown owner-style drive/pile-up soak: ${minutes} min, seed=${seed}, car=${car.name} (${car.how}, ok=${car.ok})`)
    if (!car.ok) throw new Error('could not enter a starting car for drive-soak')

    // Reset distance baseline once seated in car, ready to drive.
    session.state.distM = 0
    session.state.lastPose = null
    const driveStartIdx = session.samples.length
    session.state.phase = 'driving'
    session.state.action = `drive:${SF_DISTRICTS[1].name}`

    const crashes0 = await session.page.evaluate(() => globalThis.engine.recorder?.summary?.().crashes ?? 0).catch(() => 0)
    const driveStats = await runOwnerDrive(session.page, {
      durationSec: Math.round(minutes * 60),
      seed,
      districts: SF_DISTRICTS,
      onPhase: (ph, act) => { session.state.phase = ph; session.state.action = act },
      onProgress: (st) => {
        if (st?.currentDistrict) session.state.action = `drive:${st.currentDistrict}`
        session.say(session.samples.at(-1))
        if (st) console.log(`    route: ${(st.distM / 1000).toFixed(2)} km, avg ${st.avgKmh} km/h (top ${st.maxKmh}), crashes ${st.crashes} (${st.highSpeedCrashes} >=100 km/h), pile-ups ${st.pileups}, rockets ${st.rockets} (${st.buildingRockets} high-rise), swaps ${st.carSwaps}, districts [${st.districtsVisited.join(', ')}]`)
      },
    })
    const driveEndIdx = session.samples.length
    if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

    // Settle after parking/exiting car (rise clear of kerbs so street.ts stops waking parked cars during settle).
    session.state.phase = 'settling'
    session.state.action = 'settling'
    await session.page.evaluate(() => { const e = globalThis.engine; if (e.alive.riding) e.alive.mount(null); e.pickTool(1); e.me.walk(false); e.pose.y += 24 }).catch(() => {})
    await sleep(guard ? 15_000 : 25_000)
    await session.mark('settled', 'settled')
    if (options.heap) await session.heapOf('after-drive')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const rows = summarizeSamples(session.samples, before)
    const driveSamples = session.samples.slice(driveStartIdx, driveEndIdx)
    const growth = computeGrowthPerKm(driveSamples.length >= 10 ? driveSamples : session.samples, { warmupM: 500 })

    const totalCrashes = Math.max(driveStats?.crashes ?? 0, (told?.crashes ?? 0) - crashes0)
    const totalDeltaMB = rows.totalBytes && before ? (rows.totalBytes.settled - before.totalBytes) / MB : 0
    const peakDeltaMB = rows.totalBytes && before ? (rows.totalBytes.most - before.totalBytes) / MB : 0
    const memPerCrashMB = totalCrashes > 0 ? {
      settledDeltaPerCrashMB: Math.round((totalDeltaMB / totalCrashes) * 100) / 100,
      peakDeltaPerCrashMB: Math.round((peakDeltaMB / totalCrashes) * 100) / 100,
    } : null

    printSummaryTable(rows)
    printGrowthTable(growth)

    console.log('\nDrive / crash / pile-up / rocket summary:')
    console.log(`  distance: ${((driveStats?.distM ?? 0) / 1000).toFixed(2)} km  avg: ${driveStats?.avgKmh ?? 0} km/h  top: ${driveStats?.maxKmh ?? 0} km/h`)
    console.log(`  crashes: ${totalCrashes} (100+ km/h: ${driveStats?.highSpeedCrashes ?? 0})  pile-ups: ${driveStats?.pileups ?? 0}  rockets: ${driveStats?.rockets ?? 0} (high-rise: ${driveStats?.buildingRockets ?? 0})  car swaps: ${driveStats?.carSwaps ?? 0}`)
    if (memPerCrashMB) {
      console.log(`  memory per crash: settled ${memPerCrashMB.settledDeltaPerCrashMB >= 0 ? '+' : ''}${memPerCrashMB.settledDeltaPerCrashMB} MB/crash, peak +${memPerCrashMB.peakDeltaPerCrashMB} MB/crash`)
    }
    console.log(`  anomalies: ${JSON.stringify(told?.anomalies ?? {})} (physics_explosion=${told?.anomalies?.physics_explosion ?? 0})`)

    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 12 })) console.log(line)
    console.log('\nMemory vs distance:')
    for (const line of asciiSeries(driveSamples.length >= 10 ? driveSamples : session.samples, { xKey: 'distM', xLabel: 'dist', buckets: 12 })) console.log(line)

    console.log('\nLargest GPU objects still held:')
    for (const [label, count, bytes] of top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)
    console.log(`\nWhen GPU held the most (${mb(session.gpuPeak.bytes)} MB at ${session.gpuPeak.t} s / ${(session.gpuPeak.distM / 1000).toFixed(2)} km, ${session.gpuPeak.phase}):`)
    for (const [label, count, bytes] of session.gpuPeak.top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)

    const last = session.samples.at(-1)
    const coreMem = await session.page.evaluate(() => globalThis.engine?.coreMem?.() ?? null).catch(() => null)
    console.log('\nWorkers at the end:')
    for (const w of last?.perWorker ?? []) {
      console.log(`  ${w.url.padEnd(28)} wasm ${w.wasm.map(mb).join(' + ') || '-'} MB, heap ${mb(w.heap)} MB, typed arrays ${mb(w.backing)} MB`)
    }
    if (coreMem) {
      console.log(`  main coreMem: wasm=${mb(coreMem.wasmBytes)} MB, packs=${coreMem.packs} (${mb(coreMem.packsBytes)} MB), groundEdits=${mb(coreMem.groundEditsBytes)} MB, editsScratch=${mb(coreMem.editsScratchBytes)} MB, bitsSectors=${coreMem.groundBitsSectors}/${coreMem.groundTotalSectors}, keptCells=${coreMem.groundKeptCells}, fineBuf=${mb(coreMem.fineBufBytes)} MB`)
    }

    const summary = {
      scenario: 'downtown-owner-drive-pileup',
      seed,
      minutes,
      car,
      coreMem,
      driveStats,
      crashes: totalCrashes,
      highSpeedCrashes: driveStats?.highSpeedCrashes ?? 0,
      pileups: driveStats?.pileups ?? 0,
      rockets: driveStats?.rockets ?? 0,
      buildingRockets: driveStats?.buildingRockets ?? 0,
      memPerCrashMB,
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

    // Ensure the car actually drove meaningful distance at speed.
    const minDistM = Math.min(800, minutes * 200)
    const droveM = driveStats?.distM ?? (rows.totalBytes ? (session.samples.at(-1)?.distM ?? 0) : 0)
    if (droveM < minDistM) {
      const msg = `car actually drove far enough (${droveM.toFixed(0)} m < ${minDistM.toFixed(0)} m)`
      console.log(`  FAIL ${msg}`)
      verdict.failures.push(msg)
      verdict.ok = false
    } else {
      console.log(`  ok   car drove ${(droveM / 1000).toFixed(2)} km (avg ${driveStats?.avgKmh ?? 0} km/h, top ${driveStats?.maxKmh ?? 0} km/h) across ${(driveStats?.districtsVisited ?? []).length} district(s): ${(driveStats?.districtsVisited ?? []).join(', ')}`)
    }

    return { ok: verdict.ok, failures: verdict.failures, summary, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const guard = has('guard')
  const minutes = Number(arg('minutes', '5'))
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
