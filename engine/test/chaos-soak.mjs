// Seeded chaos phone memory soak for San Francisco (#255).
//
// Finds worst-case phone memory peaks, leaks, GPU faults, and page errors by running a deterministic
// seeded bot across San Francisco (440x755 @3x, phone tier, graphics high) with weighted random
// heavy actions AND "stack" moments (several heavy actions within 2 seconds).
//
// Weighted random actions:
//   1. rockets         - fire rockets into buildings, including rapid bursts within a second
//   2. drive_fast      - drive at 110-150 km/h into traffic and pile-ups
//   3. spawn_enter_car - spawn and enter cars on the street
//   4. fly_district    - fly fast to new SF districts so tiles stream heavily
//   5. settings        - open and close Settings (including mid-blast)
//   6. graphics_scale  - switch graphics presets and render scale
//   7. time_weather    - change time of day, rain, and marine fog
//   8. map             - open, pan/hold, and close the 3D world map
//   9. wand_debris     - aim and cast the wand on rubble/buildings
//  10. stand_still     - stand still briefly to let rubble settle and watch recovery
//  11. stack           - several heavy actions stacked within 2 seconds (e.g. blast+settings+scale,
//                        crash+map+weather, fly+spawn+blast+settings, blast+wand+map)
//
// Deterministic per seed: `--seed S --minutes M` always generates the exact same action plan
// (`planChaosActions(S, M)`), logged to `actions.json` so any failure replays verbatim.
//
//   node test/chaos-soak.mjs [--dist dist-sf] [--from <scenario>] [--seed 1] [--seeds 3] [--minutes 4] [--guard] [--out DIR] [--dry-run] [--headed]
//
// Default for `sf-suite`: 3 seeds x 4 minutes (`--guard --seeds 3 --minutes 4`).
// Nightly long soak: `--seeds 3 --minutes 20`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has } from './kit.mjs'
import { mulberry32, SF_DISTRICTS } from './drive-soak.mjs'
import { SCENARIO_NAMES, setupScenario } from './scenarios.mjs'
import {
  asciiSeries,
  BUDGET,
  evaluatePhoneBudget,
  launchPhoneSession,
  MB,
  mb,
  printSummaryTable,
  sleep,
  SUMMARY_KEYS,
  summarizeSamples,
  writePlotArtifacts,
} from './phone-memory.mjs'
import { soakFaults } from './soak-faults.mjs'

export { BUDGET }

const ACTION_WEIGHTS = [
  ['rockets', 16],
  ['drive_fast', 15],
  ['spawn_enter_car', 10],
  ['fly_district', 13],
  ['settings', 9],
  ['graphics_scale', 8],
  ['time_weather', 7],
  ['map', 7],
  ['wand_debris', 6],
  ['stand_still', 5],
  ['stack', 14],
]

const STACK_COMBOS = [
  'blast+settings+scale',
  'crash+map+weather',
  'fly+spawn+blast+settings',
  'blast+wand+map',
]

const PRESETS = ['low', 'medium', 'high']
const SCALES = [0.45, 0.55, 0.65, 0.75, 0.5, 0.7]
const HOURS = [2.5, 7.5, 12.5, 17.8, 21.5]
const WAND_MODES = ['point', 'thing', 'area']

/**
 * Pure, deterministic seeded action plan generator.
 * Given `(seed, minutes)`, always returns the exact same ordered list of actions and parameters.
 */
export function planChaosActions(seed, minutes) {
  const rng = mulberry32((seed * 2654435761) >>> 0)
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  const totalWeight = ACTION_WEIGHTS.reduce((s, [, w]) => s + w, 0)
  const pickKind = () => {
    let r = rng() * totalWeight
    for (const [kind, w] of ACTION_WEIGHTS) {
      r -= w
      if (r <= 0) return kind
    }
    return ACTION_WEIGHTS[0][0]
  }

  const targetSec = Math.max(20, Math.round(minutes * 60))
  const plan = []
  let estSec = 0
  let idx = 0

  while (estSec < targetSec) {
    // Ensure early coverage of core hazards even on short runs, then pure weighted random.
    let kind = pickKind()
    if (idx === 0) kind = 'spawn_enter_car'
    else if (idx === 1) kind = 'drive_fast'
    else if (idx === 2) kind = 'rockets'
    else if (idx === 3) kind = 'stack'

    const action = { index: idx, kind }
    let dur = 5
    switch (kind) {
      case 'rockets': {
        action.burst = 3 + Math.floor(rng() * 4) // 3-6 rockets
        action.intervalMs = rng() < 0.55 ? (180 + Math.floor(rng() * 180)) : (500 + Math.floor(rng() * 500)) // rapid multi-per-sec bursts
        action.openSettingsAfter = rng() < 0.4
        action.yawJitter = Math.round((rng() - 0.5) * 0.6 * 1000) / 1000
        dur = Math.ceil((action.burst * action.intervalMs) / 1000) + (action.openSettingsAfter ? 4 : 2)
        break
      }
      case 'drive_fast': {
        action.seconds = 8 + Math.floor(rng() * 7) // 8-14 s at 110-150 km/h
        action.swerveDir = rng() < 0.5 ? 1 : -1
        action.spawnBlockers = 2 + Math.floor(rng() * 3)
        action.districtIdx = Math.floor(rng() * SF_DISTRICTS.length)
        dur = action.seconds + 3
        break
      }
      case 'spawn_enter_car': {
        action.districtIdx = Math.floor(rng() * SF_DISTRICTS.length)
        action.extraCars = 1 + Math.floor(rng() * 2)
        dur = 5
        break
      }
      case 'fly_district': {
        action.districtIdx = Math.floor(rng() * SF_DISTRICTS.length)
        action.altitudeM = 35 + Math.floor(rng() * 55)
        action.seconds = 6 + Math.floor(rng() * 5)
        dur = action.seconds + 2
        break
      }
      case 'settings': {
        action.holdMs = 1000 + Math.floor(rng() * 1500)
        action.fireBefore = rng() < 0.5
        dur = 4
        break
      }
      case 'graphics_scale': {
        action.presets = [pick(PRESETS), pick(PRESETS), 'high']
        action.scales = [pick(SCALES), pick(SCALES), pick(SCALES)]
        dur = 5
        break
      }
      case 'time_weather': {
        action.hour = pick(HOURS)
        action.rain = rng() < 0.5 ? Math.round((0.3 + rng() * 0.7) * 100) / 100 : 0
        action.fog = rng() < 0.5 ? Math.round((0.2 + rng() * 0.6) * 100) / 100 : 0
        dur = 3
        break
      }
      case 'map': {
        action.holdMs = 1500 + Math.floor(rng() * 1800)
        dur = 4
        break
      }
      case 'wand_debris': {
        action.mode = pick(WAND_MODES)
        action.casts = 1 + Math.floor(rng() * 2)
        dur = 4
        break
      }
      case 'stand_still': {
        action.seconds = 5 + Math.floor(rng() * 6)
        dur = action.seconds
        break
      }
      case 'stack': {
        action.combo = pick(STACK_COMBOS)
        action.districtIdx = Math.floor(rng() * SF_DISTRICTS.length)
        action.hour = pick(HOURS)
        action.rain = Math.round(rng() * 0.8 * 100) / 100
        action.preset = pick(['low', 'medium'])
        action.scale = pick(SCALES)
        dur = 6
        break
      }
    }
    action.estSec = dur
    plan.push(action)
    estSec += dur
    idx++
  }
  return plan
}

// ── Action primitives in the page ───────────────────────────────────────────────────────────────────

const holdKeys = (page, keys, on) => page.evaluate(([ks, v]) => {
  for (const k of ks) globalThis.engine?.input?.hold?.(k, v)
}, [keys, on]).catch(() => {})

const releaseAllInputs = (page) => holdKeys(page, ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space'], false)

/**
 * Holds the eye in the air over `(x, z)` (metres) until the ground there has loaded, as the game's own travel waits
 * (main.ts `classicVisit`): `engine.ground` reads the bed (BED = -30 cells) until the tile comes, and a body set down
 * on it is buried 5 m deep once the street streams in round it (#304, cluster 0d3b74b794). Says whether it came.
 */
async function groundAt(page, x, z, timeoutMs = 20_000) {
  return page.evaluate(async ([x, z, timeoutMs]) => {
    const e = globalThis.engine
    if (e.me.on) e.me.walk(false)
    Object.assign(e.pose, { x, y: Math.max(e.pose.y, 60), z })
    e.street?.warmAt?.(x * 10, z * 10)
    const until = performance.now() + timeoutMs
    let held = 0
    while (performance.now() < until) {
      await new Promise((r) => setTimeout(r, 250))
      // Loaded for a second on end: the main core has it, and the mover's core, told the eye's place every 500 ms, too.
      held = e.ground(x, z) * 10 > -25 ? held + 1 : 0
      if (held >= 4) return true
    }
    return false
  }, [x, z, timeoutMs]).catch(() => false)
}

async function spawnAndEnterCar(page, districtIdx, extraCars = 2) {
  const place = SF_DISTRICTS[districtIdx % SF_DISTRICTS.length].at
  await page.evaluate(() => {
    const e = globalThis.engine
    if (e.map?.open) e.map.toggle(false)
    if (e.wand?.held) e.wand.held = false
    if (e.alive.riding) e.alive.mount(null)
  }).catch(() => {})
  if (!(await groundAt(page, place[0], place[1]))) return { ok: false, blockers: 0, unloaded: true }
  return page.evaluate(async ([px, pz, extra]) => {
    const e = globalThis.engine
    const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }
    const ox = px * 10, oz = pz * 10
    let best = null, bestDist = Infinity
    for (const r of e.street?.roads?.(ox, oz, 3000) ?? []) {
      if (r.open === false || !r.line || r.line.length < 4 || (r.flags & 4)) continue
      for (let i = 0; i + 3 < r.line.length; i += 2) {
        const x0 = r.line[i], z0 = r.line[i + 1], x1 = r.line[i + 2], z1 = r.line[i + 3]
        const len = Math.hypot(x1 - x0, z1 - z0)
        if (len < 200) continue
        const dx = (x1 - x0) / len, dz = (z1 - z0) / len
        const tx = Math.round(x0 + dx * 30 - dz * 16), tz = Math.round(z0 + dz * 30 + dx * 16)
        const gy0 = Math.round(e.ground(tx / 10, tz / 10) * 10)
        if (gy0 <= -25 || solid(tx, gy0 + 10, tz)) continue
        const d = Math.hypot(tx - ox, tz - oz)
        if (d < bestDist) { bestDist = d; best = { x: tx, y: gy0 + 5, z: tz, dx, dz, heading: Math.atan2(dz, dx) } }
      }
    }
    const fallY = Math.round(e.ground(ox / 10, oz / 10) * 10)
    if (!best && fallY <= -25) return { ok: false, blockers: 0, unloaded: true }
    const spot = best ?? { x: Math.round(ox), y: fallY + 6, z: Math.round(oz), dx: 1, dz: 0, heading: 0 }
    e.me.walk(false)
    Object.assign(e.pose, { x: spot.x / 10, y: spot.y / 10 + 3, z: spot.z / 10, yaw: Math.atan2(spot.dx, -spot.dz), pitch: 0 })
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 900))
    const car = await e.alive.spawn(e.fineCar([spot.x, spot.y, spot.z]))
    let blockers = 0
    for (let k = 0; k < extra; k++) {
      const ahead = 260 + k * 240
      const bx = Math.round(spot.x + spot.dx * ahead), bz = Math.round(spot.z + spot.dz * ahead)
      const by = Math.round(e.ground(bx / 10, bz / 10) * 10) + 5
      if (by > -25 && !solid(bx, by + 10, bz)) {
        const ok = await e.alive.spawn(e.fineCar([bx, by, bz])).then((c) => Boolean(c?.alive), () => false)
        if (ok) blockers++
      }
    }
    if (car?.alive) {
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - spot.heading
      e.alive.place(car, [spot.x, spot.y + 4, spot.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      await new Promise((r) => setTimeout(r, 250))
      e.alive.mount(car)
    }
    return { ok: Boolean(car?.alive && e.alive.riding === car), blockers }
  }, [place[0], place[1], extraCars]).catch(() => ({ ok: false, blockers: 0 }))
}

async function driveFastIntoTraffic(page, action) {
  const seated = await page.evaluate(() => Boolean(globalThis.engine?.alive?.riding?.alive)).catch(() => false)
  if (!seated) await spawnAndEnterCar(page, action.districtIdx, action.spawnBlockers ?? 2)
  await holdKeys(page, ['KeyW', 'ShiftLeft'], true)
  let topKmh = 0
  for (let s = 0; s < action.seconds; s++) {
    if (s % 3 === 1) {
      const k1 = action.swerveDir > 0 ? 'KeyD' : 'KeyA'
      const k2 = action.swerveDir > 0 ? 'KeyA' : 'KeyD'
      await holdKeys(page, [k1], true); await sleep(180); await holdKeys(page, [k1], false)
      await holdKeys(page, [k2], true); await sleep(180); await holdKeys(page, [k2], false)
      await sleep(640)
    } else {
      await sleep(1000)
    }
    const kmh = await page.evaluate(() => Math.abs(globalThis.engine?.alive?.telemetry?.kmh ?? 0)).catch(() => 0)
    if (kmh > topKmh) topKmh = kmh
  }
  await releaseAllInputs(page)
  return { topKmh: Math.round(topKmh) }
}

async function faceBuildingForRocket(page) {
  return page.evaluate(async () => {
    const e = globalThis.engine
    if (e.map?.open) e.map.toggle(false)
    if (e.wand?.held) e.wand.held = false
    if (e.alive.riding) e.alive.mount(null)
    await new Promise((r) => setTimeout(r, 250))
    const rocket = 9
    let found = null
    for (let k = 0; k < 16 && !found; k++) {
      e.pose.yaw = (k * Math.PI * 2) / 16
      e.pose.pitch = 0.12
      const hit = await e.pick(0, 0).catch(() => null)
      if (hit && hit.t > 50 && hit.t < 460 && [1, 2, 3, 4, 8, 9, 10, 11, 12, 14].includes(hit.material)) {
        found = { yaw: e.pose.yaw, t: Math.round(hit.t), material: hit.material }
      }
    }
    e.pickTool(rocket)
    return { found }
  }).catch(() => ({ found: null }))
}

async function fireRocketBurst(page, burst, intervalMs, yawJitter = 0) {
  await faceBuildingForRocket(page)
  for (let i = 0; i < burst; i++) {
    await page.evaluate(([step, jit]) => {
      const e = globalThis.engine
      e.pose.yaw += jit * 0.25 + (step % 2 === 0 ? 0.06 : -0.06)
      e.pose.pitch = 0.06 + (step % 3) * 0.05
      e.input.use()
    }, [i, yawJitter]).catch(() => {})
    if (i + 1 < burst) await sleep(intervalMs)
  }
  return { burst }
}

async function toggleSettings(page, open) {
  const isOpen = await page.evaluate(() => !!document.querySelector('#realm .sky')?.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })).catch(() => false)
  if (isOpen === open) return isOpen
  const at = await page.evaluate(() => {
    const b = document.querySelector('#realm .fold')?.getBoundingClientRect()
    return b && b.width > 2 ? [b.left + b.width / 2, b.top + b.height / 2] : null
  }).catch(() => null)
  if (at) await page.touchscreen.tap(at[0], at[1]).catch(() => {})
  else await page.evaluate((v) => globalThis.engine?.realmControls?.fold?.(!v), open).catch(() => {})
  await sleep(350)
  const nowOpen = await page.evaluate(() => !!document.querySelector('#realm .sky')?.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })).catch(() => false)
  if (!open && nowOpen) await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)).catch(() => {})
  return nowOpen
}

async function flyToDistrict(page, action) {
  const dest = SF_DISTRICTS[action.districtIdx % SF_DISTRICTS.length]
  await releaseAllInputs(page)
  await page.evaluate(async ([tx, tz, alt, secs]) => {
    const e = globalThis.engine
    if (e.map?.open) e.map.toggle(false)
    if (e.alive.riding) e.alive.mount(null)
    if (e.me.on) e.me.walk(false)
    const sx = e.pose.x, sz = e.pose.z, sy = Math.max(e.pose.y, alt)
    const yaw = Math.atan2(tx - sx, -(tz - sz))
    const steps = Math.max(12, secs * 10)
    for (let i = 1; i <= steps; i++) {
      const f = i / steps
      const nx = sx + (tx - sx) * f
      const nz = sz + (tz - sz) * f
      const g = e.ground(nx, nz)
      const ny = Math.max(g + 20, sy + (alt - sy) * f)
      Object.assign(e.pose, { x: nx, y: ny, z: nz, yaw, pitch: -0.18 })
      await new Promise((r) => setTimeout(r, (secs * 1000) / steps))
    }
  }, [dest.at[0], dest.at[1], action.altitudeM, action.seconds]).catch(() => {})
  // Set down only on ground that has come: else the eye stays in the air over the district (#304).
  const landed = await groundAt(page, dest.at[0], dest.at[1])
  if (landed) {
    await page.evaluate(([tx, tz]) => {
      const e = globalThis.engine
      // On a roof where a building stands (`feet`, cells), as the game's own travel does: a district's middle may be a tower.
      const floor = Math.max(e.ground(tx, tz) * 10, e.feet(Math.round(tx * 10), Math.round(tz * 10))) / 10
      Object.assign(e.pose, { x: tx, y: floor + 3, z: tz, pitch: 0 })
      e.me.walk(true)
    }, dest.at).catch(() => {})
  }
  return { district: dest.name, landed }
}

async function changeGraphicsAndScale(page, presets, scales) {
  for (const p of presets) {
    await page.evaluate((preset) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = preset }, p).catch(() => {})
    await sleep(550)
  }
  for (const sc of scales) {
    await page.evaluate((scale) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { scale } }, sc).catch(() => {})
    await sleep(380)
  }
  await page.evaluate(() => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { auto: true } }).catch(() => {})
  return { presets, scales }
}

async function changeTimeAndWeather(page, hour, rain, fog) {
  await page.evaluate(([h, r, f]) => {
    const e = globalThis.engine
    if (!e) return
    e.hour = h
    e.rain = r
    e.fog = f
  }, [hour, rain, fog]).catch(() => {})
  await sleep(1200)
  return { hour, rain, fog }
}

async function openAndCloseMap(page, holdMs) {
  await page.evaluate(() => globalThis.engine?.map?.toggle?.(true)).catch(() => {})
  await sleep(holdMs)
  await page.evaluate(() => globalThis.engine?.map?.toggle?.(false)).catch(() => {})
  await sleep(400)
  return { holdMs }
}

async function useWandOnDebris(page, mode, casts) {
  return page.evaluate(async ([m, n]) => {
    const e = globalThis.engine
    if (!e?.wand) return { ok: false }
    if (e.map?.open) e.map.toggle(false)
    if (e.alive.riding) e.alive.mount(null)
    e.wand.held = true
    e.wand.mode = m
    e.pose.pitch = -0.25
    let hits = 0
    for (let i = 0; i < n; i++) {
      e.pose.yaw += i * 0.22
      const target = await e.wand.aim?.(e.view()).catch(() => null)
      if (target) {
        hits++
        try { e.wand.cast?.() } catch { /* ignore */ }
      }
      await new Promise((r) => setTimeout(r, 450))
    }
    e.wand.held = false
    return { ok: true, mode: m, hits }
  }, [mode, casts]).catch(() => ({ ok: false }))
}

/**
 * Stack moment: executes several heavy subsystems inside a tight <= 2 s window.
 */
async function executeStackMoment(page, action) {
  const combo = action.combo
  if (combo === 'blast+settings+scale') {
    await fireRocketBurst(page, 3, 220, 0.1)
    await toggleSettings(page, true)
    await page.evaluate(([preset, scale]) => {
      const g = globalThis.engine?.graphics
      if (g) { g.preset = preset; g.resolution = { scale } }
    }, [action.preset, action.scale]).catch(() => {})
    await sleep(900)
    await page.evaluate(() => {
      const g = globalThis.engine?.graphics
      if (g) { g.preset = 'high'; g.resolution = { auto: true } }
    }).catch(() => {})
    await toggleSettings(page, false)
  } else if (combo === 'crash+map+weather') {
    await spawnAndEnterCar(page, action.districtIdx, 2)
    await holdKeys(page, ['KeyW', 'ShiftLeft'], true)
    await sleep(1600)
    // Open map + change weather mid-speed
    await page.evaluate(([h, r]) => {
      const e = globalThis.engine
      if (!e) return
      e.hour = h
      e.rain = r
      e.map?.toggle?.(true)
    }, [action.hour, action.rain]).catch(() => {})
    await sleep(1100)
    await page.evaluate(() => globalThis.engine?.map?.toggle?.(false)).catch(() => {})
    await releaseAllInputs(page)
  } else if (combo === 'fly+spawn+blast+settings') {
    await flyToDistrict(page, { districtIdx: action.districtIdx, altitudeM: 55, seconds: 3 })
    await spawnAndEnterCar(page, action.districtIdx, 1)
    await fireRocketBurst(page, 2, 220, -0.1)
    await toggleSettings(page, true)
    await sleep(900)
    await toggleSettings(page, false)
  } else {
    // blast+wand+map
    await fireRocketBurst(page, 4, 180, 0.15)
    await useWandOnDebris(page, 'thing', 1)
    await openAndCloseMap(page, 1000)
  }
  return { combo }
}

async function runOneAction(page, action) {
  switch (action.kind) {
    case 'rockets': {
      const res = await fireRocketBurst(page, action.burst, action.intervalMs, action.yawJitter)
      if (action.openSettingsAfter) {
        await toggleSettings(page, true)
        await sleep(1000)
        await toggleSettings(page, false)
      }
      return res
    }
    case 'drive_fast':
      return driveFastIntoTraffic(page, action)
    case 'spawn_enter_car':
      return spawnAndEnterCar(page, action.districtIdx, action.extraCars)
    case 'fly_district':
      return flyToDistrict(page, action)
    case 'settings':
      if (action.fireBefore) await fireRocketBurst(page, 2, 250, 0)
      await toggleSettings(page, true)
      await sleep(action.holdMs)
      await toggleSettings(page, false)
      return { holdMs: action.holdMs, fireBefore: action.fireBefore }
    case 'graphics_scale':
      return changeGraphicsAndScale(page, action.presets, action.scales)
    case 'time_weather':
      return changeTimeAndWeather(page, action.hour, action.rain, action.fog)
    case 'map':
      return openAndCloseMap(page, action.holdMs)
    case 'wand_debris':
      return useWandOnDebris(page, action.mode, action.casts)
    case 'stand_still':
      await releaseAllInputs(page)
      await sleep(action.seconds * 1000)
      return { seconds: action.seconds }
    case 'stack':
      return executeStackMoment(page, action)
    default:
      return {}
  }
}

/** Runs one chaos soak seed in a fresh phone-emulated Chrome session. */
export async function runChaosSeed(options = {}) {
  const seed = Number(options.seed ?? 1)
  const minutes = Number(options.minutes ?? 4)
  const guard = Boolean(options.guard ?? false)
  const from = options.from ? String(options.from).trim() : ''
  if (from && !SCENARIO_NAMES.includes(from)) {
    throw new Error(`Unknown --from scenario "${from}". Available: ${SCENARIO_NAMES.join(', ')}`)
  }
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-chaos-s${seed}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  const plan = planChaosActions(seed, minutes)
  writeFileSync(join(outDir, 'plan.json'), JSON.stringify({ seed, minutes, from: from || null, actions: plan }, null, 2))

  const session = await launchPhoneSession({
    dist: options.dist ?? 'dist-sf',
    url: options.url,
    out: outDir,
    headed: Boolean(options.headed),
    maxTurnMs: Math.max(3600_000, (minutes + 5) * 60_000),
    inbox: options.inbox,
    captureAnomalies: Boolean(options.captureAnomalies),
  })

  const onSig = () => void session.close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  const actionLog = []
  let fromSetup = null
  try {
    session.startSampler(1000)
    const device = await session.openSf({ enterCity: true })
    const before = session.samples.at(-1)
    if (options.heap) await session.heapOf('before-chaos')

    if (from) {
      session.state.phase = `from:${from}`
      session.state.action = `from:${from}`
      console.log(`\nPre-seeding chaos soak from scenario "${from}" (seed=${seed})...`)
      fromSetup = await setupScenario(session.page, from, { seed })
      writeFileSync(join(outDir, 'from-state.json'), JSON.stringify(fromSetup.state, null, 2))
      session.say(session.samples.at(-1))
    }

    const deadline = Date.now() + minutes * 60_000
    console.log(`\n=== Chaos soak seed=${seed}${from ? ` from=${from}` : ''}, ${minutes} min (${plan.length} planned actions) ===`)

    for (const action of plan) {
      if (Date.now() >= deadline) break
      if (session.errors.includes('the page crashed')) break
      if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

      const tag = action.kind === 'stack' ? `stack:${action.combo}` : action.kind
      session.state.phase = `#${action.index} ${action.kind}`
      session.state.action = `#${action.index} ${tag}`
      const tStart = Math.round(((Date.now() - session.state.t0) / 1000) * 10) / 10
      const detail = await runOneAction(session.page, action)
      const sNow = session.samples.at(-1)
      actionLog.push({
        index: action.index,
        kind: action.kind,
        tag,
        tStart,
        tEnd: sNow?.t ?? tStart,
        params: action,
        detail,
        afterTotalMb: sNow ? Number(mb(sNow.totalBytes)) : null,
        afterWasmMb: sNow ? Number(mb(sNow.wasm)) : null,
        afterJsMb: sNow ? Number(mb(sNow.js)) : null,
        afterGpuMb: sNow ? Number(mb(sNow.gpuBytes)) : null,
      })
      if (action.index % 3 === 0 || action.kind === 'stack') session.say(sNow)
    }

    // Settle phase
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
    await sleep(guard ? 20_000 : 25_000)
    await session.mark('settled', 'settled')
    if (options.heap) await session.heapOf('after-chaos')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const recorded = await session.saveSessionTrace({
      reason: 'soak:chaos',
      inbox: options.inbox,
      tags: ['chaos-soak', ...(from ? [`from:${from}`] : [])],
      soakMeta: {
        runner: 'chaos-soak',
        seed,
        minutes,
        fromScenario: from || null,
        actionsExecuted: actionLog.length,
        actionsPlanned: plan.length,
      },
    })
    const rows = summarizeSamples(session.samples, before)

    printSummaryTable(rows)
    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 10 })) console.log(line)

    console.log('\nPeak attribution (action preceding each peak):')
    for (const k of ['totalBytes', 'wasm', 'js', 'gpuBytes', 'canvasBytes', 'rendererRss', 'gpuRss', 'w_bodies', 'w_rubble', 'w_tilesHeld']) {
      const r = rows[k]
      if (!r) continue
      const val = k.startsWith('w_') && k !== 'w_tilesHeld' ? String(r.most) : `${mb(r.most)} MB`
      console.log(`  ${k.padEnd(16)} ${val.padStart(10)} at ${String(r.mostAt).padStart(6)} s  <- ${r.mostAction}`)
    }

    const last = session.samples.at(-1)
    const summary = {
      scenario: 'chaos-soak',
      fromScenario: from || null,
      fromMeta: fromSetup?.meta ?? null,
      seed,
      minutes,
      actionsExecuted: actionLog.length,
      actionsPlanned: plan.length,
      device,
      told,
      inboxSession: recorded.saved ? { id: recorded.saved.id, path: recorded.saved.path, anomalies: recorded.anomaliesCount } : null,
      gpuQuiet: recorded.gpuQuiet ?? null,
      gpuPeers: recorded.gpuPeers ?? [],
      errors: session.errors,
      consoleErrors: session.consoleErrors.slice(0, 20),
      rows,
      peaks: session.peaks,
      gpuPeak: session.gpuPeak,
      top,
      workers: last?.perWorker ?? [],
      budget: BUDGET,
    }
    writeFileSync(join(outDir, 'actions.json'), JSON.stringify(actionLog, null, 2))
    writeFileSync(join(outDir, 'samples.jsonl'), session.samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    writePlotArtifacts(outDir, session.samples)
    console.log(`seed ${seed} written to ${outDir}`)

    const verdict = evaluatePhoneBudget({
      rows,
      workers: summary.workers,
      told,
      errors: session.errors,
      checkTotal: true,
      checkSettled: true,
      checkDriveGrowth: false,
      checkAnomalies: false,
    })
    // Nobody the soak sets down ends up in the ground (#304): the soak's own placements wait for the ground to come.
    const byKind = recorded.anomaliesByKind ?? {}
    const buried = (byKind.fell_under_ground ?? 0) + (byKind.inside_solid ?? 0)
    const buriedOk = buried === 0
    console.log(`  ${buriedOk ? 'ok  ' : 'FAIL'} nobody buried (fell_under_ground ${byKind.fell_under_ground ?? 0}, inside_solid ${byKind.inside_solid ?? 0})`)
    // Nor is anything the recorder filed a fault by itself (#370, soak-faults.mjs): no body asleep with nothing under it.
    const faults = soakFaults(byKind)
    const failures = [...verdict.failures, ...(buriedOk ? [] : [`nobody buried (${buried} fell_under_ground/inside_solid)`]), ...faults.failures]

    return { seed, ok: verdict.ok && buriedOk && faults.ok, failures, summary, actionLog, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

/** Runs K seeds and evaluates the guard on the worst peak across all seeds. */
export async function runChaosMultiSeed(options = {}) {
  const startSeed = Number(options.seed ?? 1)
  const seedsCount = Number(options.seeds ?? 1)
  const minutes = Number(options.minutes ?? 4)
  const outRoot = resolve(options.out || join(tmpdir(), `voxelwright-chaos-soak-${Date.now()}`))
  mkdirSync(outRoot, { recursive: true })

  const results = []
  for (let i = 0; i < seedsCount; i++) {
    const s = startSeed + i
    const subOut = seedsCount === 1 ? outRoot : join(outRoot, `seed-${s}`)
    const r = await runChaosSeed({ ...options, seed: s, minutes, out: subOut })
    results.push(r)
  }

  // Aggregate worst peaks across all seeds.
  const worst = {}
  for (const k of SUMMARY_KEYS) {
    let best = null
    for (const r of results) {
      const row = r.summary.rows[k]
      if (!row || typeof row.most !== 'number') continue
      if (!best || row.most > best.most) {
        best = { seed: r.seed, ...row }
      }
    }
    if (best) worst[k] = best
  }

  const allErrors = results.flatMap((r) => r.summary.errors.map((e) => `seed ${r.seed}: ${e}`))
  const allFailures = results.flatMap((r) => r.failures.map((f) => `[seed ${r.seed}] ${f}`))

  if (results.length > 1) {
    console.log(`\n=== Worst peaks across ${results.length} seeds (${minutes} min each) ===`)
    for (const k of ['totalBytes', 'wasm', 'js', 'gpuBytes', 'canvasBytes', 'rendererRss', 'gpuRss', 'w_rubble', 'w_tilesHeld']) {
      const w = worst[k]
      if (!w) continue
      const val = k === 'w_rubble' ? String(w.most) : `${mb(w.most)} MB`
      console.log(`  ${k.padEnd(16)} ${val.padStart(10)}  (seed ${w.seed} at ${w.mostAt} s, ${w.mostAction})`)
    }
  }

  const aggregate = {
    scenario: 'chaos-soak',
    fromScenario: options.from || null,
    seeds: results.map((r) => r.seed),
    minutes,
    ok: allFailures.length === 0,
    worst,
    errors: allErrors,
    failures: allFailures,
    perSeed: results.map((r) => ({
      seed: r.seed,
      ok: r.ok,
      actionsExecuted: r.summary.actionsExecuted,
      errors: r.summary.errors,
      anomalies: r.summary.told?.anomalies ?? null,
      totalPeakMb: Number(mb(r.summary.rows.totalBytes?.most)),
      wasmPeakMb: Number(mb(r.summary.rows.wasm?.most)),
      jsPeakMb: Number(mb(r.summary.rows.js?.most)),
      gpuPeakMb: Number(mb(r.summary.rows.gpuBytes?.most)),
      rssPeakMb: Number(mb(r.summary.rows.rendererRss?.most)),
      peakAction: r.summary.rows.totalBytes?.mostAction ?? null,
    })),
    budget: BUDGET,
  }
  writeFileSync(join(outRoot, 'aggregate.json'), JSON.stringify(aggregate, null, 2))
  return { ok: aggregate.ok, aggregate, results, outRoot }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const guard = has('guard')
  const seed = Number(arg('seed', '1'))
  const seeds = Number(arg('seeds', guard ? '3' : '1'))
  const minutes = Number(arg('minutes', '4'))
  const from = arg('from', '')
  if (from && !SCENARIO_NAMES.includes(from)) {
    console.error(`Unknown --from scenario "${from}". Available: ${SCENARIO_NAMES.join(', ')}`)
    process.exit(2)
  }

  if (has('dry-run')) {
    const out = []
    for (let i = 0; i < seeds; i++) {
      const s = seed + i
      const plan = planChaosActions(s, minutes)
      out.push({ seed: s, minutes, from: from || null, count: plan.length, actions: plan })
    }
    console.log(JSON.stringify(out, null, 2))
    process.exit(0)
  }

  const { ok, aggregate } = await runChaosMultiSeed({
    dist: arg('dist', 'dist-sf'),
    url: arg('url', ''),
    from,
    seed,
    seeds,
    minutes,
    guard,
    out: arg('out', ''),
    inbox: has('no-inbox') ? null : arg('inbox', ''),
    captureAnomalies: has('capture-anomalies'),
    heap: has('heap'),
    headed: has('headed'),
  })

  if ((guard || aggregate.errors.length > 0) && !ok) {
    console.error(`FAILED\n  ${aggregate.failures.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`chaos-soak: ${ok ? 'ok' : 'over phone budget (reported)'}`)
  process.exit(0)
}
