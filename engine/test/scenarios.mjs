// Library & CLI of named, deterministic downtown SF memory & QA scenarios (#255).
//
// Starts directly in the heaviest moments (downtown pile-ups, blasted skyscrapers, night rain rush hour,
// elevated freeway chain pile-ups, Settings mid-chaos, cross-downtown streaming dash, and multi-tower
// collapses) in seconds instead of spending minutes building up to them.
//
// Each scenario:
//   - is deterministic for a given `--seed N`;
//   - sets up the world through `globalThis.engine` (reusing `engine/page/scenarios.ts`);
//   - saves its setup state (`state.json`) so later runs can resume it (`--load-state`) and the owner
//     can inspect it directly in a browser via `?scenario=<name>[&seed=N]`;
//   - captures the opening frame (`opening.png`) and mid-beat action frame (`action.png`);
//   - samples memory through `phone-memory.mjs` against the single-owner `BUDGET` (peaks per category,
//     renderer RSS, time-to-peak, and which beat caused each peak);
//   - fails on page errors, GPU faults, or any budget breach.
//
// Usage:
//   node engine/test/scenarios.mjs --run pileup-intersection --dist <dir> [--seed 1] [--out DIR] [--headed] [--smooth-guard]
//   node engine/test/scenarios.mjs --all --dist <dir> [--seed 1] [--out DIR] [--headed] [--smooth-guard]
//   node engine/test/scenarios.mjs --list
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has, here, realmShot, turn } from './kit.mjs'
import { judgePlay } from './play-verdict.mjs'
import {
  asciiSeries,
  BUDGET,
  evaluatePhoneBudget,
  launchPhoneSession,
  MB,
  mb,
  printSummaryTable,
  sleep,
  summarizeSamples,
  writePlotArtifacts,
} from './phone-memory.mjs'
import { SCENARIO_NAMES, SCENARIO_SPECS } from '../page/scenarios.ts'

export { BUDGET, SCENARIO_NAMES, SCENARIO_SPECS }

/** Metadata & beat descriptions for every named scenario preset (exported for chaos-soak & tooling). */
export const SCENARIOS = Object.fromEntries(SCENARIO_SPECS.map((s) => [s.name, s]))

let cachedInjectedJs = null
function getBrowserScenariosSource() {
  if (cachedInjectedJs) return cachedInjectedJs
  const tsPath = join(here, 'page', 'scenarios.ts')
  const stripped = stripTypeScriptTypes(readFileSync(tsPath, 'utf8'))
  // Remove ES module `export` keywords so the stripped code runs cleanly inside `new Function` in-page.
  cachedInjectedJs = stripped.replace(/\bexport\s+(?=(?:const|let|var|function|async\s+function)\b)/g, '')
    .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '')
  return cachedInjectedJs
}

/**
 * Ensures `globalThis.engine.scenarios` is mounted on the page.
 * Works both on fresh builds (where `page/main.ts` attaches it natively) and on older static `--dist`
 * builds (injects `page/scenarios.ts` dynamically so `--all` works against origin/main builds too).
 */
export async function ensurePageScenarios(page, { force = false } = {}) {
  const already = await page.evaluate(() => Boolean(globalThis.engine?.scenarios?.setup)).catch(() => false)
  if (already && !force) return true
  const src = getBrowserScenariosSource()
  const ok = await page.evaluate(([code, replace]) => {
    const e = globalThis.engine
    if (!e) return false
    if (e.scenarios?.setup && !replace) return true
    const factory = new Function(`${code}\nreturn { createScenarios };`)
    const { createScenarios } = factory()
    e.scenarios = createScenarios(e)
    return Boolean(e.scenarios?.setup)
  }, [src, force])
  if (!ok) throw new Error('failed to initialize globalThis.engine.scenarios on page')
  return true
}

/** The night police chase's way round downtown (also what test/play-gate.mjs drives). */
export const NIGHT_CHASE_WAYPOINTS = [
  { name: 'Market & Montgomery', at: [52706, 67382] },
  { name: 'Market & Fremont', at: [52987, 67236] },
  { name: 'Embarcadero & Market', at: [53283, 66813] },
  { name: 'Embarcadero Pier 7', at: [52947, 66258] },
  { name: 'California & Battery', at: [52835, 66916] },
  { name: 'Market & 3rd', at: [52539, 67550] },
]

/** Sets up a named scenario deterministically on a live SF page (or restores a saved ScenarioState). */
export async function setupScenario(page, name, options = {}) {
  // `inject`: this checkout's scenarios over the page's own, for a page of another build (the deployed site, `--code`)
  // whose own list may not have the scenario asked for.
  await ensurePageScenarios(page, { force: Boolean(options.inject) })
  const seed = Number.isFinite(Number(options.seed)) ? Math.floor(Number(options.seed)) : 1
  if (options.state) {
    const res = await page.evaluate((st) => globalThis.engine.scenarios.restore(st), options.state)
    const state = await page.evaluate(() => globalThis.engine.scenarios.capture())
    return { ok: Boolean(res?.ok), name: state?.scenario ?? name, location: state?.location ?? SCENARIOS[name]?.location ?? '', seed: state?.seed ?? seed, setupMs: res?.restoreMs ?? 0, state, meta: res }
  }
  return page.evaluate(([n, s]) => globalThis.engine.scenarios.setup(n, { seed: s }), [name, seed])
}

/** Captures the live page's current scenario state (edits, vehicles, damage, fires, pose, time). */
export async function captureScenarioState(page) {
  await ensurePageScenarios(page)
  return page.evaluate(() => globalThis.engine.scenarios.capture())
}

/** Restores a previously saved ScenarioState JSON object onto a live SF page. */
export async function restoreScenarioState(page, state) {
  await ensurePageScenarios(page)
  return page.evaluate((st) => globalThis.engine.scenarios.restore(st), state)
}

// ── Shared in-page driving, aiming, rocketing, and Settings helpers ───────────────────────────────────

const holdKeys = (page, keys, on) => page.evaluate(([ks, v]) => {
  for (const k of ks) globalThis.engine?.input?.hold?.(k, v)
}, [keys, on]).catch(() => {})

const releaseAllInputs = (page) => holdKeys(page, ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space'], false)

async function toggleSettings(page, open) {
  const isOpen = await page.evaluate(() => !!document.querySelector('#realm .sky')?.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })).catch(() => false)
  if (isOpen === open) return isOpen
  const at = await page.evaluate(() => {
    const b = document.querySelector('#realm .fold')?.getBoundingClientRect()
    return b && b.width > 2 ? [b.left + b.width / 2, b.top + b.height / 2] : null
  }).catch(() => null)
  if (at) await page.touchscreen.tap(at[0], at[1]).catch(() => {})
  else await page.evaluate((v) => globalThis.engine?.realmControls?.fold?.(!v), open).catch(() => {})
  await sleep(380)
  const nowOpen = await page.evaluate(() => !!document.querySelector('#realm .sky')?.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })).catch(() => false)
  if (!open && nowOpen) await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)).catch(() => {})
  return nowOpen
}

/** Drives full throttle + boost while actively steering the mounted coupe toward a world target (cells). */
async function driveGuidedToward(page, targetCell, { durationMs = 5500, stopWithinCells = 110, boost = true } = {}) {
  return page.evaluate(async ([tx, ty, tz, durMs, stopDist, useBoost]) => {
    const e = globalThis.engine
    const car = e?.alive?.riding
    if (!car?.alive) return { ok: false, topKmh: 0, minDistM: Infinity }
    const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a }
    e.input.hold('KeyW', true)
    if (useBoost) e.input.hold('ShiftLeft', true)
    let steer = 0, topKmh = 0, minDist = Infinity, impacted = false
    const setSteer = (dir) => {
      if (dir === steer) return
      if (steer) e.input.hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (dir) e.input.hold(dir > 0 ? 'KeyD' : 'KeyA', true)
      steer = dir
    }
    const endAt = performance.now() + durMs
    while (performance.now() < endAt) {
      const c = e.alive?.riding
      if (!c?.alive) break
      const w = e.alive.where(c)
      if (!w) break
      const dist = Math.hypot(tx - w.at[0], tz - w.at[2])
      if (dist < minDist) minDist = dist
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > topKmh) topKmh = kmh
      const heading = Math.atan2(w.front[2], w.front[0])
      const want = Math.atan2(tz - w.at[2], tx - w.at[0])
      const err = wrap(want - heading)
      setSteer(err > 0.08 ? 1 : err < -0.08 ? -1 : 0)
      if (dist < stopDist) {
        impacted = true
        // Keep full throttle for 1.1 s through the impact so cars scatter & crumple hard!
        await new Promise((r) => setTimeout(r, 1100))
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    setSteer(0)
    e.input.hold('KeyW', false)
    e.input.hold('ShiftLeft', false)
    return { ok: true, topKmh: Math.round(topKmh), minDistM: Math.round(minDist) / 10, impacted }
  }, [targetCell[0], targetCell[1], targetCell[2], durationMs, stopWithinCells, boost]).catch(() => ({ ok: false, topKmh: 0, minDistM: Infinity }))
}

/** Dismounts, turns toward a world cell target (or sweeps for tall buildings), and fires N rockets. */
async function dismountAndRocketTarget(page, targetCell, { count = 3, intervalMs = 520, pitchBias = -0.04, yawSpread = 0.08, highAndLow = false } = {}) {
  return page.evaluate(async ([tx, ty, tz, n, gapMs, pBias, ySpread, hiLo]) => {
    const e = globalThis.engine
    if (!e) return { fired: 0 }
    if (e.map?.open) e.map.toggle(false)
    if (e.alive.riding) e.alive.mount(null)
    await new Promise((r) => setTimeout(r, 320))
    e.pickTool(9) // Rocket launcher
    const baseYaw = Math.atan2(tx / 10 - e.pose.x, -(tz / 10 - e.pose.z))
    const horiz = Math.max(5, Math.hypot(tx / 10 - e.pose.x, tz / 10 - e.pose.z))
    const basePitch = Math.max(-0.45, Math.min(0.65, Math.atan2(ty / 10 - e.pose.y, horiz) + pBias))
    let fired = 0
    for (let i = 0; i < n; i++) {
      const jitter = (i - (n - 1) / 2) * ySpread
      e.pose.yaw = baseYaw + jitter
      e.pose.pitch = hiLo ? (i % 2 === 0 ? Math.max(-0.08, basePitch) : Math.min(0.58, basePitch + 0.32)) : basePitch + (i % 2 === 0 ? 0.02 : -0.02)
      e.input.use()
      fired++
      if (i + 1 < n) await new Promise((r) => setTimeout(r, gapMs))
    }
    return { fired, baseYaw, basePitch }
  }, [targetCell[0], targetCell[1], targetCell[2], count, intervalMs, pitchBias, yawSpread, highAndLow]).catch(() => ({ fired: 0 }))
}

/** Sweeps the camera to find building walls on both sides of the street and fires rockets high & low. */
async function rocketNearbyHighrises(page, { targets = 2, rocketsPerTarget = 2 } = {}) {
  return page.evaluate(async ([numTargets, perTarget]) => {
    const e = globalThis.engine
    if (!e) return { hits: 0, fired: 0 }
    if (e.alive.riding) e.alive.mount(null)
    await new Promise((r) => setTimeout(r, 320))
    e.pickTool(9)
    const wallMats = new Set([1, 2, 3, 4, 8, 9, 10, 11, 12, 14])
    const foundYaws = []
    for (let k = 0; k < 20 && foundYaws.length < numTargets; k++) {
      const yaw = (k * Math.PI * 2) / 20
      if (foundYaws.some((y) => Math.abs(Math.atan2(Math.sin(yaw - y), Math.cos(yaw - y))) < 0.7)) continue
      e.pose.yaw = yaw
      e.pose.pitch = 0.14
      const hit = await e.pick(0, 0).catch(() => null)
      if (hit && hit.t > 45 && hit.t < 420 && wallMats.has(hit.material)) {
        foundYaws.push(yaw)
      }
    }
    let fired = 0
    for (const yaw of foundYaws) {
      for (let i = 0; i < perTarget; i++) {
        e.pose.yaw = yaw + (i % 2 === 0 ? -0.05 : 0.05)
        // Alternate low base cut and upper-floor strike for tall collapse!
        e.pose.pitch = i % 2 === 0 ? 0.05 : 0.38
        e.input.use()
        fired++
        await new Promise((r) => setTimeout(r, 520))
      }
    }
    return { hits: foundYaws.length, fired }
  }, [targets, rocketsPerTarget]).catch(() => ({ hits: 0, fired: 0 }))
}

/**
 * Installs an aggressive high-speed road-graph driver inside the page for `rush-hour-rain-night`
 * (weave & ram downtown for 60 s) and `streaming-dash` (flat-out cross-downtown tile streaming).
 */
export async function runHighSpeedDriveBeat(page, {
  durationSec,
  seed,
  waypoints,
  targetKmh = 155,
  weave = false,
  onProgress,
}) {
  await page.evaluate(({ seed, waypoints, targetKmh, weave }) => {
    let a = (seed >>> 0) || 1
    const rng = () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const e = globalThis.engine
    const wrap = (x) => { while (x > Math.PI) x -= 2 * Math.PI; while (x < -Math.PI) x += 2 * Math.PI; return x }
    const state = {
      running: true,
      wpIdx: 0,
      wpEnteredAt: performance.now(),
      visited: [waypoints[0].name],
      roadKey: null,
      visitedRoads: new Set(),
      known: new Map(),
      cells: new Map(),
      ticks: 0,
      tickRoads: 0,
      tickWhole: false,
      steering: 0,
      steerAccum: 0,
      gas: false,
      brake: false,
      boost: false,
      stuckS: 0,
      recoverUntil: 0,
      recoverDir: 1,
      recoverTries: 0,
      unsticks: 0,
      driverMs: 0,
      driverWorstMs: 0,
      driverWorstRoads: 0,
      driverMostRoads: 0,
      maxKmh: 0,
      speedSum: 0,
      speedN: 0,
      lastPos: null,
      distM: 0,
      lastTick: performance.now(),
      startedAt: performance.now(),
    }

    const setSteer = (dir) => {
      if (dir === state.steering) return
      if (state.steering) e.input.hold(state.steering > 0 ? 'KeyD' : 'KeyA', false)
      if (dir) e.input.hold(dir > 0 ? 'KeyD' : 'KeyA', true)
      state.steering = dir
    }
    const setGas = (on) => { if (on !== state.gas) { e.input.hold('KeyW', on); state.gas = on } }
    const setBrake = (on) => { if (on !== state.brake) { e.input.hold('KeyS', on); state.brake = on } }
    const setBoost = (on) => { if (on !== state.boost) { e.input.hold('ShiftLeft', on); state.boost = on } }
    const releaseAll = () => { setSteer(0); setGas(false); setBrake(false); setBoost(false) }

    // The roads the driver knows, kept between ticks and topped up a little at a time (#974). The street's `roads()`
    // copies and clearance-probes every road it returns, so one 300 m look every 1.4 s held the page's thread 5 to 7 ms
    // (M1 Pro) and up to 8.9 ms on a ROG Ally, voiding play-gate runs. Instead: one whole look on the first tick, then at
    // most two small asks a tick (the nearest cell not yet known, the stalest near one), each round one 70 m cell. The
    // driver reads roads within 160 m of the car (the fallback 160 m, the unstick 110 m, the next roads at a road's end
    // within 160 m), so every cell within that plus a cell's reach is asked again after 1.4 s, as the whole look was,
    // and cells out to KNOW_R are known ahead, so even an unstick's jump (up to 115 m) lands among known roads. Over the
    // same roads it drives as the whole look did: test/drive-road-asks.mjs.
    const ROAD_CELL = 700, ROAD_REACH = Math.ceil(ROAD_CELL / Math.SQRT2), ROAD_NEED = 1600, ROAD_FRESH_MS = 1400
    const KNOW_R = ROAD_NEED + ROAD_REACH + 1160, FORGET_R = KNOW_R + 1000
    // A cell's number (SF's cells are 0 to about 1.3 million, so i and j are under 4096 at 70 m).
    const cellKey = (i, j) => i * 4096 + j
    const drivable = (r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4
    const askRoads = (x, z, r) => {
      const got = e.street?.roads?.(x, z, r) ?? []
      state.tickRoads += got.length
      for (const road of got) {
        if (drivable(road)) state.known.set(road.key, road)
        else state.known.delete(road.key)
      }
    }
    const tendRoads = (cx, cz, now) => {
      if (!state.cells.size) {
        // The first look is whole (play-gate.mjs makes the same ask before its window, so the street has probed these).
        askRoads(cx, cz, 3000)
        state.tickWhole = true
        const i0 = Math.floor((cx - 3000) / ROAD_CELL), i1 = Math.floor((cx + 3000) / ROAD_CELL)
        const j0 = Math.floor((cz - 3000) / ROAD_CELL), j1 = Math.floor((cz + 3000) / ROAD_CELL)
        for (let i = i0; i <= i1; i++) {
          for (let j = j0; j <= j1; j++) {
            if (Math.hypot((i + 0.5) * ROAD_CELL - cx, (j + 0.5) * ROAD_CELL - cz) <= 3000 - ROAD_REACH) state.cells.set(cellKey(i, j), now)
          }
        }
        return
      }
      const i0 = Math.floor((cx - KNOW_R) / ROAD_CELL), i1 = Math.floor((cx + KNOW_R) / ROAD_CELL)
      const j0 = Math.floor((cz - KNOW_R) / ROAD_CELL), j1 = Math.floor((cz + KNOW_R) / ROAD_CELL)
      // At most two asks a tick: the nearest cell not yet known, and the stalest near one.
      let newKey = -1, newD = Infinity, newX = 0, newZ = 0, oldKey = -1, oldAge = ROAD_FRESH_MS, oldX = 0, oldZ = 0
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const x = (i + 0.5) * ROAD_CELL, z = (j + 0.5) * ROAD_CELL, d = Math.hypot(x - cx, z - cz)
          if (d > KNOW_R) continue
          const key = cellKey(i, j), at = state.cells.get(key)
          if (at === undefined) {
            if (d < newD) { newD = d; newKey = key; newX = x; newZ = z }
          } else if (d <= ROAD_NEED + ROAD_REACH && now - at >= oldAge) {
            oldAge = now - at; oldKey = key; oldX = x; oldZ = z
          }
        }
      }
      if (newKey >= 0) { askRoads(newX, newZ, ROAD_REACH); state.cells.set(newKey, now) }
      if (oldKey >= 0) { askRoads(oldX, oldZ, ROAD_REACH); state.cells.set(oldKey, now) }
      if (state.ticks % 32 === 0) {
        // Forget what is far behind: a road the driver could read has its start within ROAD_NEED + its length.
        for (const [key, r] of state.known) {
          let len = 0
          for (let i = 0; i + 3 < r.line.length; i += 2) len += Math.hypot(r.line[i + 2] - r.line[i], r.line[i + 3] - r.line[i + 1])
          if (Math.hypot(r.line[0] - cx, r.line[1] - cz) > FORGET_R + len) state.known.delete(key)
        }
        for (const key of state.cells.keys()) {
          const i = Math.floor(key / 4096), j = key % 4096
          if (Math.hypot((i + 0.5) * ROAD_CELL - cx, (j + 0.5) * ROAD_CELL - cz) > FORGET_R) state.cells.delete(key)
        }
      }
    }

    const segDir = (line, i = 0) => Math.atan2(line[i + 3] - line[i + 1], line[i + 2] - line[i])

    const pickRoad = (cx, cz, heading, goalX, goalZ) => {
      const cur = state.roadKey ? state.known.get(state.roadKey) : null
      if (cur) {
        const ex = cur.line[cur.line.length - 2], ez = cur.line[cur.line.length - 1]
        if (Math.hypot(ex - cx, ez - cz) > 160) return cur
        const cands = (cur.next ?? []).map((k) => state.known.get(k)).filter(Boolean)
        if (cands.length) {
          const goalAng = Math.atan2(goalZ - cz, goalX - cx)
          let best = null, bestScore = -Infinity
          for (const n of cands) {
            const ang = segDir(n.line, 0)
            const turnCost = Math.abs(wrap(ang - heading))
            if (turnCost > 2.3) continue
            const score = Math.cos(wrap(ang - goalAng)) * 1.6 - turnCost * 0.35 + (state.visitedRoads.has(n.key) ? -0.4 : 0) + (rng() - 0.5) * 0.1
            if (score > bestScore) { bestScore = score; best = n }
          }
          if (best) {
            state.roadKey = best.key
            state.visitedRoads.add(best.key)
            if (state.visitedRoads.size > 200) state.visitedRoads.clear()
            return best
          }
        }
      }
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.known.values()) {
        const mx = (r.line[0] + r.line[r.line.length - 2]) * 0.5
        const mz = (r.line[1] + r.line[r.line.length - 1]) * 0.5
        const d = Math.hypot(mx - cx, mz - cz)
        if (d > 1600) continue
        const ang = segDir(r.line, 0)
        const score = Math.cos(wrap(ang - goalAng)) * 1.4 - Math.abs(wrap(ang - heading)) * 0.5 - d / 550
        if (score > bestScore) { bestScore = score; best = r }
      }
      if (best) { state.roadKey = best.key; state.visitedRoads.add(best.key) }
      return best
    }

    const lookahead = (r, cx, cz, lateralShift) => {
      const line = r.line
      let bestD = Infinity, bestI = 0
      for (let i = 0; i + 1 < line.length; i += 2) {
        const d = Math.hypot(line[i] - cx, line[i + 1] - cz)
        if (d < bestD) { bestD = d; bestI = i }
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
      return { tx: px - dz * lateralShift, tz: pz + dx * lateralShift }
    }

    const unstickFast = (car, cx, cz, goalX, goalZ) => {
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.known.values()) {
        const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
        const seg = Math.hypot(x1 - x0, z1 - z0)
        if (seg < 140) continue
        const d = Math.hypot(x0 - cx, z0 - cz)
        if (d < 80 || d > 1100) continue
        const dx = (x1 - x0) / seg, dz = (z1 - z0) / seg
        const tx = Math.round(x0 + dx * 45 - dz * 14), tz = Math.round(z0 + dz * 45 + dx * 14)
        const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
        if (gy <= -25) continue
        const score = Math.cos(wrap(Math.atan2(dz, dx) - goalAng)) * 1.7 - d / 600
        if (score > bestScore) { bestScore = score; best = { x: tx, y: gy + 8, z: tz, dx, dz, heading: Math.atan2(dz, dx), key: r.key } }
      }
      if (!best) return false
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - best.heading
      e.alive.place(car, [best.x, best.y, best.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      // Re-kick straight back to cruising speed so momentum & tile streaming stay ferocious.
      e.alive.kick(car, [best.dx * 340, 0, best.dz * 340])
      state.roadKey = best.key
      state.unsticks++
      state.stuckS = 0
      state.recoverTries = 0
      return true
    }

    const step = () => {
      if (!state.running) return
      const now = performance.now()
      const dt = Math.min(0.2, Math.max(0.01, (now - state.lastTick) / 1000))
      state.lastTick = now
      const car = e.alive?.riding
      if (!car?.alive) { releaseAll(); return }
      const w = e.alive.where(car)
      if (!w) { releaseAll(); return }
      const cx = w.at[0], cz = w.at[2]
      tendRoads(cx, cz, now)
      const heading = Math.atan2(w.front[2], w.front[0])
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > state.maxKmh) state.maxKmh = kmh
      state.speedSum += kmh; state.speedN++
      if (state.lastPos) {
        const d = Math.hypot(cx - state.lastPos[0], cz - state.lastPos[1]) / 10
        if (d < 120) state.distM += d
      }
      state.lastPos = [cx, cz]

      const wp = waypoints[state.wpIdx]
      const goalX = wp.at[0] * 10, goalZ = wp.at[1] * 10
      const toGoalM = Math.hypot(goalX - cx, goalZ - cz) / 10
      if (toGoalM < 260 || now - state.wpEnteredAt > 18_000) {
        state.wpIdx = (state.wpIdx + 1) % waypoints.length
        state.wpEnteredAt = now
        const nxt = waypoints[state.wpIdx].name
        if (!state.visited.includes(nxt)) state.visited.push(nxt)
      }

      if (now < state.recoverUntil) {
        setGas(false); setBoost(false); setBrake(true); setSteer(state.recoverDir)
        return
      }

      if (kmh < 10) {
        state.stuckS += dt
        if (state.stuckS > 2.2) {
          state.recoverTries++
          state.stuckS = 0
          if (state.recoverTries >= 2) {
            releaseAll()
            unstickFast(car, cx, cz, goalX, goalZ)
            return
          }
          state.recoverDir = state.recoverTries % 2 === 1 ? 1 : -1
          state.recoverUntil = now + 900
          return
        }
      } else {
        state.stuckS = Math.max(0, state.stuckS - dt * 2)
        if (kmh > 35) state.recoverTries = 0
      }

      const road = pickRoad(cx, cz, heading, goalX, goalZ)
      const elapsedS = (now - state.startedAt) / 1000
      const lateralShift = weave ? Math.sin(elapsedS * 2.1) * 28 : 14
      let tx = goalX, tz = goalZ
      if (road) {
        const pt = lookahead(road, cx, cz, lateralShift)
        tx = pt.tx; tz = pt.tz
      }
      const err = wrap(Math.atan2(tz - cz, tx - cx) - heading)
      const absErr = Math.abs(err)

      const wantKmh = absErr > 0.65 ? 75 : absErr > 0.32 ? Math.min(115, targetKmh) : targetKmh
      if (kmh < wantKmh) {
        setBrake(false); setGas(true); setBoost(absErr < 0.35 && kmh < wantKmh)
      } else {
        setBrake(false); setGas(true); setBoost(false)
      }

      state.steerAccum += Math.max(-1, Math.min(1, err * 2.8))
      if (state.steerAccum > 0.42) { state.steerAccum -= 1; setSteer(1) }
      else if (state.steerAccum < -0.42) { state.steerAccum += 1; setSteer(-1) }
      else setSteer(0)
    }
    // The driver runs on the page's own thread, so what it costs is counted and told: a check of smoothness must not
    // be the stutter it reports (play-gate.mjs voids a run whose driver held the thread).
    const timer = setInterval(() => {
      const t0 = performance.now()
      state.tickRoads = 0
      state.tickWhole = false
      try { step() } finally {
        const took = performance.now() - t0
        state.driverMs += took
        state.ticks++
        if (took > state.driverWorstMs) { state.driverWorstMs = took; state.driverWorstRoads = state.tickRoads }
        if (!state.tickWhole && state.tickRoads > state.driverMostRoads) state.driverMostRoads = state.tickRoads
      }
    }, 50)

    globalThis.__scenarioDrive = {
      stop() {
        state.running = false
        clearInterval(timer)
        releaseAll()
        return {
          distM: Math.round(state.distM),
          avgKmh: state.speedN ? Math.round((state.speedSum / state.speedN) * 10) / 10 : 0,
          maxKmh: Math.round(state.maxKmh * 10) / 10,
          unsticks: state.unsticks,
          driverMs: Math.round(state.driverMs * 10) / 10,
          driverWorstMs: Math.round(state.driverWorstMs * 10) / 10,
          // Roads the street returned in the slowest tick, and the most in any tick after the first look (#974).
          driverWorstRoads: state.driverWorstRoads,
          driverMostRoads: state.driverMostRoads,
          visited: state.visited,
          current: waypoints[state.wpIdx].name,
        }
      },
      status() {
        return {
          distM: Math.round(state.distM),
          avgKmh: state.speedN ? Math.round((state.speedSum / state.speedN) * 10) / 10 : 0,
          maxKmh: Math.round(state.maxKmh * 10) / 10,
          unsticks: state.unsticks,
          driverMs: Math.round(state.driverMs * 10) / 10,
          driverWorstMs: Math.round(state.driverWorstMs * 10) / 10,
          // Roads the street returned in the slowest tick, and the most in any tick after the first look (#974).
          driverWorstRoads: state.driverWorstRoads,
          driverMostRoads: state.driverMostRoads,
          visited: state.visited,
          current: waypoints[state.wpIdx].name,
        }
      },
    }
  }, { seed, waypoints, targetKmh, weave })

    const startAt = Date.now()
  const endAt = startAt + durationSec * 1000
  let tick = 0
  while (Date.now() < endAt) {
    await sleep(1000)
    tick++
    const ridingAlive = await page.evaluate(() => Boolean(globalThis.engine?.alive?.riding?.alive)).catch(() => false)
    if (!ridingAlive) {
      // If a high-speed ram totaled the coupe, immediately spawn & remount a fresh coupe ahead on the street.
      await page.evaluate(async (wps) => {
        const e = globalThis.engine
        if (!e) return
        const px = e.pose.x * 10, pz = e.pose.z * 10
        const roads = (e.street?.roads?.(px, pz, 2500) ?? []).filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
        const goal = wps[0]?.at ?? [52706, 67382]
        const goalAng = Math.atan2(goal[1] * 10 - pz, goal[0] * 10 - px)
        let best = null, bestScore = -Infinity
        for (const r of roads) {
          const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
          const len = Math.hypot(x1 - x0, z1 - z0)
          if (len < 150) continue
          const dx = (x1 - x0) / len, dz = (z1 - z0) / len
          const tx = Math.round(x0 + dx * 45), tz = Math.round(z0 + dz * 45)
          const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
          if (gy <= -25) continue
          const d = Math.hypot(tx - px, tz - pz)
          const score = Math.cos(Math.atan2(dz, dx) - goalAng) * 1.5 - d / 500
          if (score > bestScore) { bestScore = score; best = { x: tx, y: gy + 6, z: tz, dx, dz, heading: Math.atan2(dz, dx) } }
        }
        const spot = best ?? { x: Math.round(px), y: Math.round(e.ground(px / 10, pz / 10) * 10) + 6, z: Math.round(pz), dx: Math.cos(goalAng), dz: Math.sin(goalAng), heading: goalAng }
        const car = await e.alive.spawn(e.fineCar([spot.x, spot.y, spot.z]))
        if (car?.alive) {
          const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
          const q = own - spot.heading
          e.alive.place(car, [spot.x, spot.y + 3, spot.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
          await new Promise((r) => setTimeout(r, 180))
          e.alive.mount(car)
          e.alive.kick(car, [spot.dx * 360, 0, spot.dz * 360])
        }
      }, waypoints).catch(() => {})
    }
    const st = await page.evaluate(() => globalThis.__scenarioDrive?.status?.() ?? null).catch(() => null)
    onProgress?.(tick, st)
  }
  return page.evaluate(() => globalThis.__scenarioDrive?.stop?.() ?? null).catch(() => null)
}

/** Captures a PNG screenshot cleanly, pausing recorder & smoothness gap sampling so capture time never masquerades as a game stall. */
async function snapShot(page, path) {
  const holdId = await page.evaluate(() => {
    globalThis.__scenarioSmooth?.setPaused?.(true)
    return globalThis.engine?.recorder?.beginHold?.('snapShot') ?? null
  }).catch(() => null)
  try {
    await realmShot(page, path)
    return path
  } catch (e) {
    try {
      await page.screenshot({ path })
      return path
    } catch {
      console.log(`  warning: screenshot failed (${path}): ${e?.message ?? e}`)
      return null
    }
  } finally {
    await page.evaluate((id) => {
      if (id !== null && id !== undefined) globalThis.engine?.recorder?.endHold?.(id)
      globalThis.__scenarioSmooth?.setPaused?.(false)
    }, holdId).catch(() => {})
  }
}

// ── Per-scenario beat runners ────────────────────────────────────────────────────────────────────────

async function runBeat(name, session, setupRes, outDir) {
  const { page, state } = session
  const scState = setupRes.state
  const shots = {}

  const setBeat = (phase, action) => {
    state.phase = phase
    state.action = action
  }

  if (name === 'pileup-intersection') {
    setBeat('beat:ram-pileup', 'drive:ram-pileup')
    const driveRes = await driveGuidedToward(page, scState.target, { durationMs: 11500, stopWithinCells: 140, boost: true })
    shots.action = await snapShot(page, join(outDir, 'action.png'))

    setBeat('beat:rockets-heap', 'rockets:heap-3x')
    const rockRes = await dismountAndRocketTarget(page, scState.target, { count: 3, intervalMs: 520, pitchBias: -0.05, yawSpread: 0.07 })
    await sleep(4000)
    shots.postBlast = await snapShot(page, join(outDir, 'post-blast.png'))
    return { driveRes, rockRes, shots }
  }

  if (name === 'blasted-block') {
    const dir = scState.approach ?? { dx: 0.96, dz: -0.27 }
    const driveTarget = [
      Math.round(scState.pose.x * 10 + dir.dx * 1500),
      Math.round(scState.pose.y * 10),
      Math.round(scState.pose.z * 10 + dir.dz * 1500),
    ]
    setBeat('beat:drive-blasted', 'drive:through-blasted-canyon')
    const driveRes = await driveGuidedToward(page, driveTarget, { durationMs: 6500, stopWithinCells: 180, boost: true })

    setBeat('beat:rocket-highrises', 'rockets:two-more-highrises')
    const rockRes = await rocketNearbyHighrises(page, { targets: 2, rocketsPerTarget: 2 })
    await sleep(1600)
    shots.action = await snapShot(page, join(outDir, 'action.png'))
    await sleep(2800)
    return { driveRes, rockRes, shots }
  }

  if (name === 'rush-hour-rain-night') {
    const downtownWaypoints = [
      { name: 'Market & Montgomery', at: [52706, 67382] },
      { name: 'Market & Fremont (Salesforce)', at: [52987, 67236] },
      { name: 'Embarcadero & Market', at: [53283, 66813] },
      { name: 'California & Battery', at: [52835, 66916] },
      { name: 'California & Montgomery', at: [52580, 66995] },
      { name: 'Howard & 2nd (SoMa)', at: [52963, 67680] },
      { name: 'Market & 3rd', at: [52539, 67550] },
    ]
    setBeat('beat:weave-ram', 'weave-ram:0-15s')
    const driveRes = await runHighSpeedDriveBeat(page, {
      durationSec: 60,
      seed: setupRes.seed,
      waypoints: downtownWaypoints,
      targetKmh: 150,
      weave: true,
      onProgress: (sec, st) => {
        const bucket = Math.floor(sec / 15) * 15
        setBeat(`beat:weave-ram-${bucket}s`, `weave-ram:${st?.current ?? `${bucket}s`}`)
        if (sec === 12 && !shots.action) void snapShot(page, join(outDir, 'action.png')).then((p) => { shots.action = p })
        if (sec % 15 === 0) session.say(session.samples.at(-1))
      },
    })
    return { driveRes, shots }
  }

  if (name === 'freeway-chain') {
    setBeat('beat:rear-end-chain', 'drive:rear-end-chain')
    const driveRes = await driveGuidedToward(page, scState.target, { durationMs: 6500, stopWithinCells: 210, boost: true })
    shots.action = await snapShot(page, join(outDir, 'action.png'))

    setBeat('beat:rockets-chain', 'rockets:chain-3x')
    const rockRes = await dismountAndRocketTarget(page, scState.target, { count: 3, intervalMs: 520, pitchBias: -0.04, yawSpread: 0.06 })
    await sleep(4000)
    shots.postBlast = await snapShot(page, join(outDir, 'post-blast.png'))
    return { driveRes, rockRes, shots }
  }

  if (name === 'settings-mid-chaos') {
    // 1. Slam closer & fire 2 rockets into the burning pile-up so active rubble + blast billows + fire are raging.
    setBeat('beat:trigger-chaos', 'blast:trigger-live-chaos')
    await driveGuidedToward(page, scState.target, { durationMs: 4200, stopWithinCells: 220, boost: true })
    await dismountAndRocketTarget(page, scState.target, { count: 3, intervalMs: 360, pitchBias: -0.03, yawSpread: 0.08 })
    await sleep(600)

    // 2. Open Settings while blast, rubble, and fire are actively live!
    setBeat('beat:settings-open', 'settings:open-mid-blast')
    const opened1 = await toggleSettings(page, true)
    await sleep(900)
    shots.action = await snapShot(page, join(outDir, 'action.png'))

    // 3. Switch graphics presets while Settings is open & chaos is live.
    setBeat('beat:graphics-sweep', 'settings:graphics-low-med-high')
    for (const preset of ['low', 'medium', 'high']) {
      await page.evaluate((p) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = p }, preset).catch(() => {})
      await sleep(750)
    }

    // 4. Sweep render scale while fire & debris are live.
    setBeat('beat:scale-sweep', 'settings:scale-sweep')
    for (const sc of [0.45, 0.65, 0.75, 0.50]) {
      await page.evaluate((s) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { scale: s } }, sc).catch(() => {})
      await sleep(500)
    }
    await page.evaluate(() => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { auto: true } }).catch(() => {})
    await toggleSettings(page, false)

    // 5. Second burst + reopen Settings mid-blast (exact owner crash loop).
    setBeat('beat:reblast-settings', 'settings:reblast-and-reopen')
    await dismountAndRocketTarget(page, scState.target, { count: 2, intervalMs: 320, pitchBias: 0.04, yawSpread: 0.1 })
    const opened2 = await toggleSettings(page, true)
    await sleep(1400)
    await toggleSettings(page, false)
    return { opened1, opened2, shots }
  }

  if (name === 'streaming-dash') {
    const dashWaypoints = [
      { name: 'Civic Center', at: [51220, 67820] },
      { name: 'Market & 5th', at: [52137, 67963] },
      { name: 'Market & Montgomery (FiDi)', at: [52706, 67382] },
      { name: 'Salesforce / Market & Fremont', at: [52987, 67236] },
      { name: 'Embarcadero & Market', at: [53283, 66813] },
      { name: 'Transamerica / North Beach', at: [52580, 66743] },
      { name: 'Columbus & Broadway', at: [52263, 66424] },
      { name: 'Russian Hill', at: [51420, 66200] },
      { name: 'Marina', at: [50320, 65880] },
    ]
    setBeat('beat:streaming-dash', 'dash:Civic Center')
    const driveRes = await runHighSpeedDriveBeat(page, {
      durationSec: 50,
      seed: setupRes.seed,
      waypoints: dashWaypoints,
      targetKmh: 185,
      weave: false,
      onProgress: (sec, st) => {
        setBeat('beat:streaming-dash', `dash:${st?.current ?? `${sec}s`}`)
        if (sec === 18 && !shots.action) void snapShot(page, join(outDir, 'action.png')).then((p) => { shots.action = p })
        if (sec % 15 === 0) session.say(session.samples.at(-1))
      },
    })
    return { driveRes, shots }
  }

  if (name === 'tower-collapse') {
    const towers = scState.towers ?? [
      { name: 'Salesforce Tower', streetAt: [531520, 673460], towerAt: [530991, 673381] },
      { name: 'Millennium Tower (301 Mission)', streetAt: [531420, 672640], towerAt: [531627, 672463] },
      { name: 'Embarcadero / California Tower', streetAt: [528340, 669200], towerAt: [528520, 668960] },
    ]
    const towerResults = []

    for (let i = 0; i < towers.length; i++) {
      const t = towers[i]
      if (i > 0) {
        // Mount coupe and drive fast to the next skyscraper!
        setBeat(`beat:drive-tower-${i + 1}`, `drive:to-${t.name}`)
        await page.evaluate(async ([destX, destZ]) => {
          const e = globalThis.engine
          if (!e) return
          if (!e.alive.riding) {
            const car = e.alive.things.find((th) => th.alive && (th.controls ?? 'drive') === 'drive')
            if (car) e.alive.mount(car)
          }
          const car = e.alive.riding
          if (car?.alive) {
            const w = e.alive.where(car)
            if (w) {
              const ang = Math.atan2(destZ - w.at[2], destX - w.at[0])
              const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
              const q = own - ang
              e.alive.place(car, [w.at[0], w.at[1] + 2, w.at[2]], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
              e.alive.kick(car, [Math.cos(ang) * 320, 0, Math.sin(ang) * 320])
            }
          }
        }, t.streetAt).catch(() => {})
        await driveGuidedToward(page, [t.streetAt[0], 80, t.streetAt[1]], { durationMs: 5500, stopWithinCells: 260, boost: true })
        // If downtown traffic or a corner blocked arrival, position the car cleanly at the tower's street corner so all 3 towers get rocketed!
        await page.evaluate(async ([sx, sz, tx, tz]) => {
          const e = globalThis.engine, car = e?.alive?.riding
          if (!car?.alive) return
          const w = e.alive.where(car)
          if (w && Math.hypot(w.at[0] - sx, w.at[2] - sz) > 380) {
            const gy = Math.round(e.ground(sx / 10, sz / 10) * 10)
            const ang = Math.atan2(tz - sz, tx - sx)
            const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
            const q = own - ang
            e.alive.place(car, [sx, Math.max(gy, 0) + 6, sz], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
            await new Promise((r) => setTimeout(r, 700))
          }
        }, [t.streetAt[0], t.streetAt[1], t.towerAt[0], t.towerAt[1]]).catch(() => {})
      }

      // Dismount and rocket the base of this tower (plus direct base undercut strikes to trigger tall collapse!).
      setBeat(`beat:rocket-tower-${i + 1}`, `rockets:base-${t.name}`)
      const towerY = await page.evaluate(([x, z]) => Math.round(globalThis.engine.ground(x / 10, z / 10) * 10) + 45, t.towerAt).catch(() => 85)
      const rockRes = await dismountAndRocketTarget(page, [t.towerAt[0], towerY, t.towerAt[1]], {
        count: 4,
        intervalMs: 420,
        pitchBias: 0.04,
        yawSpread: 0.09,
        highAndLow: true,
      })
      // Also strike the real probed base wall twice so tall collapse & far-collapse slabs run deterministically.
      const baseCut = await page.evaluate(([tx, tz]) => {
        const e = globalThis.engine
        if (!e) return 0
        const px = e.pose.x * 10, pz = e.pose.z * 10
        const dx = tx - px, dz = tz - pz, len = Math.hypot(dx, dz) || 1
        const ux = dx / len, uz = dz / len
        const gy = Math.round(e.ground(px / 10, pz / 10) * 10)
        const mats = new Set([1, 2, 3, 4, 8, 9, 10, 11, 12, 14])
        let struck = 0
        for (let d = 35; d <= 650; d += 5) {
          const cx = Math.round(px + ux * d), cz = Math.round(pz + uz * d)
          if (mats.has(e.kind(cx, gy + 45, cz) & 15)) {
            e.strike([cx, gy + 40, cz], 20, true)
            e.strike([cx - uz * 28, gy + 45, cz + ux * 28], 18, true)
            e.strike([cx + uz * 28, gy + 160, cz - ux * 28], 18, true)
            e.replayEdit?.({ op: 'ignite', at: [cx, gy + 20, cz], radius: 5 })
            struck = 3
            break
          }
        }
        return struck
      }, t.towerAt).catch(() => 0)

      await sleep(1600)
      if (i === 0) shots.action = await snapShot(page, join(outDir, 'action.png'))
      await sleep(1600)
      towerResults.push({ tower: t.name, ...rockRes, baseCut })
    }
    await sleep(2500)
    shots.postBlast = await snapShot(page, join(outDir, 'post-blast.png'))
    return { towerResults, shots }
  }

  if (name === 'night-police-chase') {
    const chaseWaypoints = NIGHT_CHASE_WAYPOINTS
    setBeat('beat:night-police-chase', 'chase:Market-3rd-to-Embarcadero')
    const driveRes = await runHighSpeedDriveBeat(page, {
      durationSec: 40,
      seed: setupRes.seed,
      waypoints: chaseWaypoints,
      targetKmh: 165,
      weave: true,
      onProgress: (sec, st) => {
        const bucket = Math.floor(sec / 10) * 10
        setBeat(`beat:night-police-chase-${bucket}s`, `chase:${st?.current ?? `${bucket}s`}`)
        if (sec === 10 && !shots.action) void snapShot(page, join(outDir, 'action.png')).then((p) => { shots.action = p })
        if (sec % 10 === 0) session.say(session.samples.at(-1))
      },
    })
    return { driveRes, shots }
  }

  return { shots }
}

/** Resets beat-window pace state and starts sampling frame gaps for the scenario action beat only. */
async function startSmoothnessWindow(page) {
  return page.evaluate(() => {
    const e = globalThis.engine
    try { e?.pace?.reset?.() } catch { /* ignore */ }
    const rec0 = e?.recorder?.summary?.()
    const gaps = []
    let active = true
    let paused = false
    let skipNext = 0
    let stopWatch = null
    let rafId = 0
    let last = 0
    const record = (gap) => {
      if (!active || paused) return
      if (skipNext > 0) { skipNext--; return }
      if (typeof gap === 'number' && Number.isFinite(gap) && gap >= 0) gaps.push(gap)
    }
    if (typeof e?.watch === 'function') {
      stopWatch = e.watch((gap) => record(gap))
    } else {
      const tick = (now) => {
        if (!active) return
        if (last > 0) record(now - last)
        last = now
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
    }
    globalThis.__scenarioSmooth = {
      baselineStalls: rec0?.stalls ?? null,
      setPaused(on) {
        paused = Boolean(on)
        if (!paused) { skipNext = 2; last = 0 }
      },
      collect() {
        active = false
        try { stopWatch?.() } catch { /* ignore */ }
        if (rafId) cancelAnimationFrame(rafId)
        const sorted = [...gaps].sort((a, b) => a - b)
        const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0)
        const r1 = (n) => Math.round(n * 10) / 10
        const structural = e?.pace?.status?.()?.structural ?? null
        const shaders = e?.shaders ? { ...e.shaders } : null
        const g = e?.governor
        return {
          frames: gaps.length,
          durationS: r1(gaps.reduce((n, x) => n + x, 0) / 1000),
          targetFps: e?.graphics?.resolution?.target ?? 60,
          stallsOver150Ms: gaps.filter((x) => x > 150).length,
          gpuMs: typeof e?.gpuMs === 'number' ? r1(e.gpuMs) : null,
          scale: typeof e?.scale === 'number' ? e.scale : null,
          governor: g ? { role: g.role, scale: g.scale, floor: g.floor, shed: g.shed } : null,
          p50Ms: r1(pct(0.5)),
          p95Ms: r1(pct(0.95)),
          p99Ms: r1(pct(0.99)),
          worstGapMs: r1(sorted.at(-1) ?? 0),
          stallsOver100Ms: gaps.filter((g) => g > 100).length,
          freezesOver250Ms: gaps.filter((g) => g > 250).length,
          structural,
          shaders,
        }
      },
    }
    return true
  }).catch(() => false)
}

async function finishSmoothnessWindow(page) {
  return page.evaluate(() => globalThis.__scenarioSmooth?.collect?.() ?? null).catch(() => null)
}

/**
 * The beat judged as a person playing it would judge it (test/play-verdict.mjs, #940): bounds from the frame rate the
 * page aims at, the same on every machine. Then the two things the page itself counts that a frame time cannot show
 * the cause of: a pipeline compiled on the page's thread after the shaders were ready, and more than one compiling at once.
 */
function evaluateSmoothnessGuard(smoothness) {
  const failures = []
  if (!smoothness || smoothness.frames === 0) {
    failures.push('smoothness guard: no frames recorded during scenario beat')
    return failures
  }
  const fps = (ms) => (ms > 0 ? Math.round(1000 / ms) : 0)
  const verdict = judgePlay({
    summary: { durationS: smoothness.durationS, frames: smoothness.frames, fpsP50: fps(smoothness.p50Ms), fpsP95: fps(smoothness.p95Ms), worstGapMs: smoothness.worstGapMs, stalls: smoothness.stallsOver150Ms },
    targetFps: smoothness.targetFps ?? 60,
    samples: smoothness.governor || smoothness.gpuMs ? [{ gpuMs: smoothness.gpuMs, scale: smoothness.scale, governor: smoothness.governor }] : [],
  })
  for (const f of verdict.failures) failures.push(`smoothness guard: ${f.rule}: ${f.message}`)
  const s = smoothness.structural
  if (s && typeof s === 'object' && !Array.isArray(s)) {
    if (Number(s.syncCompilesAfterReady ?? 0) > 0) {
      failures.push(`smoothness guard: ${s.syncCompilesAfterReady} sync pipeline compile(s) after ready`)
    }
    if (Number(s.peakInFlightPostBoot ?? 0) > 1) {
      failures.push(`smoothness guard: post-boot async compile concurrency ${s.peakInFlightPostBoot} > 1`)
    }
  }
  if (smoothness.shaders && Number(smoothness.shaders.syncAfterReady ?? 0) > 0) {
    failures.push(`smoothness guard: ${smoothness.shaders.syncAfterReady} sync shader compile(s) after ready`)
  }
  return failures
}

// ── Single-scenario & full-suite runners ──────────────────────────────────────────────────────────────

/** Runs one named scenario in a fresh phone-emulated Chrome session and evaluates against `BUDGET`. */
export async function runScenario(name, options = {}) {
  const spec = SCENARIOS[name]
  if (!spec && !options.loadState) {
    throw new Error(`Unknown scenario "${name}". Available: ${SCENARIO_NAMES.join(', ')}`)
  }
  const seed = Number.isFinite(Number(options.seed)) ? Math.floor(Number(options.seed)) : 1
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-scenario-${name}-s${seed}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  let loadedState = null
  if (options.loadState) {
    loadedState = JSON.parse(readFileSync(resolve(options.loadState), 'utf8'))
  }

  const session = await launchPhoneSession({
    dist: options.dist ?? 'dist-sf',
    url: options.url,
    overlay: Boolean(options.overlay),
    code: options.code || undefined,
    out: outDir,
    headed: Boolean(options.headed),
    maxTurnMs: 1800_000,
    inbox: options.inbox,
    captureAnomalies: Boolean(options.captureAnomalies),
  })

  const onSig = () => void session.close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  try {
    session.startSampler(1000)
    const device = await session.openSf({ enterCity: true })
    const before = session.samples.at(-1)
    const scenarioStartIdx = session.samples.length
    const scenarioStartT = before?.t ?? 0

    console.log(`\n=== Scenario: ${name} (seed=${seed}) — ${spec?.location ?? loadedState?.location ?? 'custom'} ===`)
    session.state.phase = 'setup'
    session.state.action = `setup:${name}`

    const setupRes = await setupScenario(session.page, name, { seed, state: loadedState })
    if (!setupRes?.ok) throw new Error(`scenario setup failed for ${name}`)

    // Save deterministic scenario state JSON so later tests can resume it verbatim.
    const statePath = options.saveState ? resolve(options.saveState) : join(outDir, 'state.json')
    writeFileSync(statePath, JSON.stringify(setupRes.state, null, 2))
    if (options.saveState) writeFileSync(join(outDir, 'state.json'), JSON.stringify(setupRes.state, null, 2))

    // Capture the scenario's authentic opening frame right after setup.
    await sleep(350)
    const openingShot = await snapShot(session.page, join(outDir, 'opening.png'))
    const setupSample = await session.sampleOnce({ phase: 'opening', action: `opening:${name}` })
    session.say(setupSample)
    console.log(`  setup took ${(setupRes.setupMs / 1000).toFixed(1)} s · meta=${JSON.stringify(setupRes.meta)}`)

    // Capture optional hero establishing shot for pile-up / tower / freeway inspection when requested,
    // without disturbing the live run (for pileup-intersection & settings-mid-chaos we already capture
    // close-ups during the beat right at impact & rocket blast).
    const beatStartT = session.samples.at(-1)?.t ?? scenarioStartT
    await startSmoothnessWindow(session.page)
    const beatRes = await runBeat(name, session, setupRes, outDir)
    const smoothness = await finishSmoothnessWindow(session.page)
    if (smoothness) {
      const sh = smoothness.shaders ? ` · shaders syncAfterReady=${smoothness.shaders.syncAfterReady ?? 0}` : ''
      console.log(`  smoothness: ${smoothness.frames} frames · p50 ${smoothness.p50Ms} ms · p95 ${smoothness.p95Ms} ms · p99 ${smoothness.p99Ms} ms · worst ${smoothness.worstGapMs} ms · stalls>100ms ${smoothness.stallsOver100Ms} · freezes>250ms ${smoothness.freezesOver250Ms}${sh}`)
    }
    if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

    // Release inputs & settle cleanly to measure recovery & lent-worker cleanup.
    await releaseAllInputs(session.page)
    await session.page.evaluate(() => {
      const e = globalThis.engine
      if (e?.map?.open) e.map.toggle(false)
      if (e?.wand?.held) e.wand.held = false
      if (e?.alive?.riding) e.alive.mount(null)
      e?.realmControls?.fold?.(true)
      e?.pickTool?.(1)
    }).catch(() => {})
    session.state.phase = 'settling'
    session.state.action = 'settling'
    const settleSec = Number(options.settleSec ?? 14)
    await sleep(settleSec * 1000)
    await session.mark('settled', 'settled')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const recorded = await session.saveSessionTrace({
      reason: `soak:scenario:${name}`,
      inbox: options.inbox,
      tags: ['scenarios', `scenario:${name}`],
      soakMeta: {
        runner: 'scenarios',
        scenario: name,
        location: setupRes.location ?? spec?.location ?? '',
        seed,
      },
    })
    const rows = summarizeSamples(session.samples, before)
    const scenarioRows = summarizeSamples(session.samples.slice(scenarioStartIdx), before)

    printSummaryTable(rows)
    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 8 })) console.log(line)

    const peakTimeFromScenario = (row) => (row ? Math.max(0, Math.round((row.mostAt - scenarioStartT) * 10) / 10) : null)

    console.log('\nPeak attribution (beat causing each peak during scenario):')
    for (const k of ['totalBytes', 'wasm', 'js', 'gpuBytes', 'canvasBytes', 'rendererRss', 'gpuRss', 'w_bodies', 'w_rubble', 'w_tilesHeld']) {
      const r = scenarioRows[k] ?? rows[k]
      if (!r) continue
      const val = k.startsWith('w_') && k !== 'w_tilesHeld' ? String(r.most) : `${mb(r.most)} MB`
      console.log(`  ${k.padEnd(16)} ${val.padStart(10)} at ${String(peakTimeFromScenario(r)).padStart(5)} s (boot ${r.mostAt} s)  <- ${r.mostAction}`)
    }

    const last = session.samples.at(-1)
    const verdict = evaluatePhoneBudget({
      rows,
      workers: last?.perWorker ?? [],
      told,
      errors: session.errors,
      checkTotal: true,
      checkSettled: true,
      checkDriveGrowth: false,
      checkAnomalies: false,
    })
    if (options.smoothGuard) {
      const smoothFailures = evaluateSmoothnessGuard(smoothness)
      if (smoothFailures.length) {
        verdict.failures.push(...smoothFailures)
        verdict.ok = false
      }
    }

    const scTotal = scenarioRows.totalBytes ?? rows.totalBytes
    const summary = {
      scenario: name,
      location: setupRes.location ?? spec?.location ?? '',
      seed,
      ok: verdict.ok,
      failures: verdict.failures,
      smoothness,
      setupSec: Math.round((setupRes.setupMs / 1000) * 10) / 10,
      scenarioStartT,
      beatStartT,
      totalPeakMb: Number(mb(rows.totalBytes?.most)),
      scenarioTotalPeakMb: Number(mb(scTotal?.most)),
      totalPeakAtScenarioSec: peakTimeFromScenario(scTotal),
      totalPeakAtBootSec: scTotal?.mostAt ?? null,
      totalPeakBeat: scTotal?.mostAction ?? null,
      wasmPeakMb: Number(mb(rows.wasm?.most)),
      wasmPeakBeat: (scenarioRows.wasm ?? rows.wasm)?.mostAction ?? null,
      jsPeakMb: Number(mb(rows.js?.most)),
      jsPeakBeat: (scenarioRows.js ?? rows.js)?.mostAction ?? null,
      gpuPeakMb: Number(mb(rows.gpuBytes?.most)),
      gpuPeakBeat: (scenarioRows.gpuBytes ?? rows.gpuBytes)?.mostAction ?? null,
      canvasPeakMb: Number(mb(rows.canvasBytes?.most)),
      rssPeakMb: Number(mb(rows.rendererRss?.most)),
      gpuRssPeakMb: Number(mb(rows.gpuRss?.most)),
      setupMeta: setupRes.meta,
      beatRes,
      shots: { opening: openingShot, ...(beatRes?.shots ?? {}) },
      statePath,
      device,
      told,
      inboxSession: recorded.saved ? { id: recorded.saved.id, path: recorded.saved.path, anomalies: recorded.anomaliesCount } : null,
      gpuQuiet: recorded.gpuQuiet ?? null,
      gpuPeers: recorded.gpuPeers ?? [],
      errors: session.errors,
      consoleErrors: session.consoleErrors.slice(0, 20),
      rows,
      scenarioRows,
      gpuPeak: session.gpuPeak,
      top,
      workers: last?.perWorker ?? [],
      budget: BUDGET,
    }

    writeFileSync(join(outDir, 'samples.jsonl'), session.samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    writePlotArtifacts(outDir, session.samples)
    console.log(`scenario "${name}" written to ${outDir}`)

    return { name, ok: verdict.ok, failures: verdict.failures, summary, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

/** Runs every named scenario in sequence and prints a comparison table. */
export async function runAllScenarios(options = {}) {
  const names = options.names ?? SCENARIO_NAMES
  const seed = Number.isFinite(Number(options.seed)) ? Math.floor(Number(options.seed)) : 1
  const outRoot = resolve(options.out || join(tmpdir(), `voxelwright-scenarios-s${seed}-${Date.now()}`))
  mkdirSync(outRoot, { recursive: true })

  // Hold one GPU turn lease across the entire `--all` batch so scenarios run back-to-back without re-queuing.
  const releaseSuiteTurn = await turn({ maxMs: 3600_000 })
  const results = []
  try {
    for (const name of names) {
      const subOut = join(outRoot, name)
      const r = await runScenario(name, { ...options, seed, out: subOut })
      results.push(r)
    }
  } finally {
    releaseSuiteTurn()
  }

  console.log('\n=== Downtown SF Scenarios Summary ===')
  console.log(
    `${'scenario'.padEnd(23)}${'status'.padEnd(7)}${'total'.padStart(8)}${'wasm'.padStart(8)}${'js'.padStart(8)}` +
    `${'gpu'.padStart(8)}${'rss'.padStart(8)}${'worst'.padStart(8)}${'setup'.padStart(7)}${'peak@'.padStart(7)}  peak beat`,
  )
  for (const r of results) {
    const s = r.summary
    const worstStr = s.smoothness ? `${s.smoothness.worstGapMs}ms` : '-'
    console.log(
      `${r.name.padEnd(23)}${(r.ok ? 'ok' : 'FAIL').padEnd(7)}` +
      `${`${s.totalPeakMb.toFixed(1)}`.padStart(8)}${`${s.wasmPeakMb.toFixed(1)}`.padStart(8)}` +
      `${`${s.jsPeakMb.toFixed(1)}`.padStart(8)}${`${s.gpuPeakMb.toFixed(1)}`.padStart(8)}` +
      `${`${s.rssPeakMb.toFixed(1)}`.padStart(8)}${worstStr.padStart(8)}${`${s.setupSec}s`.padStart(7)}` +
      `${`${s.totalPeakAtScenarioSec}s`.padStart(7)}  ${s.totalPeakBeat ?? '-'}`,
    )
  }
  console.log('\nLocations:')
  for (const r of results) {
    console.log(`  ${r.name.padEnd(23)} ${r.summary.location}`)
  }

  const allFailures = results.flatMap((r) => r.failures.map((f) => `[${r.name}] ${f}`))
  const aggregate = {
    scenario: 'scenarios-all',
    seed,
    ok: allFailures.length === 0,
    budget: BUDGET,
    outRoot,
    failures: allFailures,
    results: results.map((r) => ({
      name: r.name,
      location: r.summary.location,
      ok: r.ok,
      setupSec: r.summary.setupSec,
      totalPeakMb: r.summary.totalPeakMb,
      totalPeakAtScenarioSec: r.summary.totalPeakAtScenarioSec,
      totalPeakAtBootSec: r.summary.totalPeakAtBootSec,
      totalPeakBeat: r.summary.totalPeakBeat,
      wasmPeakMb: r.summary.wasmPeakMb,
      wasmPeakBeat: r.summary.wasmPeakBeat,
      jsPeakMb: r.summary.jsPeakMb,
      jsPeakBeat: r.summary.jsPeakBeat,
      gpuPeakMb: r.summary.gpuPeakMb,
      gpuPeakBeat: r.summary.gpuPeakBeat,
      canvasPeakMb: r.summary.canvasPeakMb,
      rssPeakMb: r.summary.rssPeakMb,
      gpuRssPeakMb: r.summary.gpuRssPeakMb,
      errors: r.summary.errors,
      gpuFaults: r.summary.told?.gpuFaults ?? null,
      smoothness: r.summary.smoothness ?? null,
      shots: r.summary.shots,
      statePath: r.summary.statePath,
      failures: r.failures,
    })),
  }
  writeFileSync(join(outRoot, 'scenarios-summary.json'), JSON.stringify(aggregate, null, 2))
  console.log(`\nSummary written to ${join(outRoot, 'scenarios-summary.json')}`)
  return { ok: aggregate.ok, aggregate, results, outRoot }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (has('list')) {
    for (const s of SCENARIO_SPECS) {
      console.log(`${s.name.padEnd(24)} ${s.location}\n${' '.repeat(25)}${s.summary}`)
    }
    process.exit(0)
  }

  const runName = arg('run', '')
  const runAll = has('all') || (!runName && !arg('load-state', ''))
  const seed = Number(arg('seed', '1'))
  const common = {
    dist: arg('dist', 'dist-sf'),
    url: arg('url', ''),
    overlay: has('overlay'),
    code: arg('code', ''),
    seed,
    out: arg('out', ''),
    headed: has('headed'),
    inbox: has('no-inbox') ? null : arg('inbox', ''),
    captureAnomalies: has('capture-anomalies'),
    smoothGuard: has('smooth-guard'),
    saveState: arg('save-state', ''),
    loadState: arg('load-state', ''),
  }

  if (runAll) {
    const onlyRaw = arg('only', '')
    const names = onlyRaw ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean) : SCENARIO_NAMES
    const { ok, aggregate } = await runAllScenarios({ ...common, names })
    if (!ok) {
      console.error(`\nFAILED\n  ${aggregate.failures.join('\n  ')}`)
      process.exit(1)
    }
    console.log('\nscenarios (--all): ok')
    process.exit(0)
  }

  const targetName = runName || 'custom'
  const res = await runScenario(targetName, common)
  if (!res.ok) {
    console.error(`\nFAILED\n  ${res.failures.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`\nscenario ${targetName}: ok`)
  process.exit(0)
}
