// Wave 3B Crowd & Navigation Runtime Wiring Verification (#164).
// Proves with the real Rust WASM `core.wasm`:
//   1. `about.mjs` multi-actor pathfinding around a freshly blasted crater & over a newly placed
//      voxel bridge simultaneously (no 1-search/tick stall), plus `setThreats`/`fleeVector` panic
//      flow-field routing and 100% JS fallback compatibility when `core` lacks WASM exports.
//   2. `about.mjs` bidirectional narrow-doorway crossing (8 opposing actors through a 2.0 m doorway)
//      via batched WASM ORCA/RVO2 with 0 deadlocks and 0 overlaps.
//   3. `street.ts` dense Ring 1/2 SF pedestrians running batched WASM ORCA/RVO2 mutual avoidance
//      (including player obstacle avoidance) with 0 overlaps, 0 teleports, and < 1.0 ms step time.
//   4. `street.ts` blast shock triggering WASM panic flow-field fleeing + divergent
//      `{ flee, shelter, film, glance }` roles.
//   5. `street.ts` geometric rain-awning shelter seeking when `rain > 0.3` and smooth recovery
//      when rain clears.
//   6. `street.ts` walkers keep clear of people who stay put (neighborhood.ts café patrons and gathering crowds,
//      `settled`): a walker who stops where a patron sits no longer stands inside them (#255).
//
//   node kits/test/crowd-wiring.mjs
import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { about, APART } from '../../engine/about.mjs'
import { countReads } from '../../engine/test/lib/reads.mjs'
import { street } from '../open-world/street/index.ts'
import { FLOW_SLICE } from '../open-world/street/ped-flow.ts'
import { UPKEEP_CELLS, WARM_TILES } from '../../engine/page/nav-warm.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wasmPath = new URL('../../engine/page/core.wasm', import.meta.url)
const wasmBytes = await readFile(wasmPath)
async function freshCore() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  return instance.exports
}

const WOOD = 10
const BRICK = 8
const TALL = 18
const CLIMB = 2
const DROP = 30

function applyRuns(core, runs) {
  const words = [1, runs.length]
  for (const r of runs) words.push(r[0], r[1], r[2], r[3], r[4])
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

function makeFooting(core) {
  const solid = (x, y, z) => core.world_kind(x, y, z) !== 0
  return (x, y, z) => {
    x = Math.round(x); y = Math.round(y); z = Math.round(z)
    for (let up = 0; up <= CLIMB; up++) {
      let feet = y + up, room = true
      for (let k = 0; k < TALL && room; k++) room = !solid(x, feet + k, z)
      if (!room) continue
      let fell = 0
      while (!solid(x, feet - 1, z) && fell <= DROP) { feet--; fell++ }
      return fell > DROP ? null : feet
    }
    return null
  }
}

// ── 1. `about.mjs` WASM Multi-Actor Crater Detour, Bridge Crossing, Flow Field & JS Fallback ──
console.log('1. about.mjs WASM navmesh (crater detour, voxel bridge, flow field & JS fallback)')
{
  const core = await freshCore()
  const bx = 700, bz = 4070
  const craterY = core.ground_at(bx, bz)
  core.nav_bake_area(bx, bz, 3, 64)

  // Carve a deep steep crater right in the middle of the street at (700, craterY, 4070).
  const craterRuns = []
  for (let y = craterY - 40; y <= craterY + 4; y++) {
    for (let z = bz - 16; z <= bz + 16; z++) {
      craterRuns.push([bx - 16, bx + 17, y, z, 0])
    }
  }
  applyRuns(core, craterRuns)
  check(core.nav_dirty_count() >= 9, `crater edit dirtied ${core.nav_dirty_count()} nav tiles`)

  const folk = new Map()
  const footing = makeFooting(core)
  const getting = about({
    folk,
    footing,
    kind: (x, y, z) => core.world_kind(x, y, z),
    tall: TALL,
    pace: 20,
    say: () => 'crater in the way',
    hear: () => {},
    core,
  })

  // Spawn 6 actors on the West rim, all tasked simultaneously to cross to the East rim.
  const actors = []
  for (let i = 0; i < 6; i++) {
    const sx = bx - 46 - (i % 2) * 8
    const sz = bz - 15 + i * 6
    const sy = core.feet_at(sx, sz)
    const p = {
      by: `a${i}`,
      name: `Actor ${i}`,
      at: [sx, sy, sz],
      yaw: 0,
      pace: 22,
      goal: [bx + 46 + (i % 2) * 8, sz],
      stopped: '',
      down: 0,
    }
    folk.set(p.by, p)
    actors.push(p)
  }

  // First, verify multiple WASM searches execute without a 1-search/tick stall as actors meet the crater.
  let maxWasmPathsSingleTick = 0
  let droppedIntoCrater = false
  let now = 10_000
  for (let tick = 1; tick <= 140; tick++) {
    now += 100
    const beforeWasm = getting.stats.wasmWays
    for (const p of actors) getting.step(p, now, tick)
    maxWasmPathsSingleTick = Math.max(maxWasmPathsSingleTick, getting.stats.wasmWays - beforeWasm)
    for (const p of actors) {
      if (p.at[1] < craterY - 12) droppedIntoCrater = true
    }
    if (actors.every((p) => !p.goal)) break
  }
  const arrivedCrater = actors.filter((p) => !p.goal && Math.hypot(p.at[0] - (bx + 46), p.at[2] - p.at[2]) < 16 && p.at[0] > bx + 32).length
  check(
    getting.stats.wasmWays >= 4 && maxWasmPathsSingleTick >= 2,
    `WASM nav_find_path served multiple actors simultaneously (total wasmWays=${getting.stats.wasmWays}, max/tick=${maxWasmPathsSingleTick}, dirty remaining=${core.nav_dirty_count()})`,
  )
  check(
    arrivedCrater === actors.length && !droppedIntoCrater,
    `all ${arrivedCrater}/${actors.length} actors detoured cleanly around blasted crater with 0 falls`,
  )

  // Now build a player voxel bridge directly over the crater and send 4 actors straight back across it.
  const bridgeRuns = []
  for (let z = bz - 7; z <= bz + 7; z++) {
    bridgeRuns.push([bx - 20, bx + 21, craterY, z, WOOD])
  }
  applyRuns(core, bridgeRuns)
  check(core.nav_dirty_count() > 0, `voxel bridge edit dirtied ${core.nav_dirty_count()} nav tiles`)

  const bridgeActors = actors.slice(0, 4)
  for (let i = 0; i < bridgeActors.length; i++) {
    const p = bridgeActors[i]
    const row = Math.floor(i / 2), col = i % 2
    const sx = bx + 38 + row * 12
    const sz = bz - 3 + col * 6
    p.at = [sx, core.feet_at(sx, sz), sz]
    p.goal = [bx - 42 - row * 12, sz]
    p.path = undefined
    p.stopped = ''
    p.noWay = undefined
  }
  let crossedBridge = 0
  let maxBridgeZDev = 0
  for (let tick = 150; tick <= 260; tick++) {
    now += 100
    for (const p of bridgeActors) {
      getting.step(p, now, tick)
      if (Math.abs(p.at[0] - bx) < 12) maxBridgeZDev = Math.max(maxBridgeZDev, Math.abs(p.at[2] - bz))
    }
    if (bridgeActors.every((p) => !p.goal)) break
  }
  crossedBridge = bridgeActors.filter((p) => !p.goal && p.at[0] < bx - 30).length
  check(
    crossedBridge === bridgeActors.length && maxBridgeZDev <= 14,
    `all ${crossedBridge}/${bridgeActors.length} actors crossed straight over newly placed voxel bridge (max |z-bz|=${maxBridgeZDev.toFixed(1)})`,
  )

  // Panic flow-field helper (`setThreats` + `fleeVector`) around a solid wall.
  const fy0 = core.feet_at(bx, bz)
  const wallRuns = []
  for (let y = fy0; y < fy0 + 28; y++) {
    for (let z = bz - 36; z <= bz + 36; z++) wallRuns.push([bx + 20, bx + 26, y, z, BRICK])
  }
  applyRuns(core, wallRuns)
  core.nav_rebake_budget(bx, bz, 32)
  const spans = getting.setThreats([{ at: [bx, fy0, bz], radius: 180 }])
  const fv = getting.fleeVector(bx + 12, fy0, bz + 10)
  check(
    spans > 100 && Array.isArray(fv) && Math.abs(Math.hypot(fv[0], fv[1]) - 1) < 1e-2 && getting.stats.flowActive,
    `about.mjs setThreats/fleeVector returned unit escape vector (${fv ? fv.map((n) => n.toFixed(2)).join(', ') : 'null'}) over ${spans} spans`,
  )

  // Fallback compatibility when `core` is omitted or lacks WASM exports.
  const stubFolk = new Map()
  const stubWallX = 12
  const stubKind = (x, y, z) => {
    if (y < 0) return 7
    if (Math.round(x) === stubWallX && y >= 0 && y < 24 && Math.abs(z) <= 8) return 8
    return 0
  }
  const stubFooting = (x, y, z) => (stubKind(Math.round(x), 0, Math.round(z)) ? null : 0)
  const stubGetting = about({
    folk: stubFolk,
    footing: stubFooting,
    kind: stubKind,
    tall: TALL,
    pace: 20,
    say: () => 'wall in the way',
    hear: () => {},
    core: {}, // stub core with NO WASM exports
  })
  const sp = { by: 'stub', name: 'Stub', at: [0, 0, 0], yaw: 0, pace: 20, goal: [24, 0], stopped: '', down: 0 }
  stubFolk.set('stub', sp)
  for (let tick = 1; tick <= 80 && sp.goal; tick++) stubGetting.step(sp, tick * 100, tick)
  check(
    !sp.goal && Math.hypot(sp.at[0] - 24, sp.at[2]) < 2 && stubGetting.stats.wasmWays === 0 && stubGetting.stats.ways >= 1,
    `stub core without WASM exports cleanly falls back to JS A* (arrived at [${sp.at.map((v) => Math.round(v)).join(', ')}])`,
  )
}

// ── 2. `about.mjs` Bidirectional Narrow-Doorway Crossing via WASM ORCA/RVO2 ──
console.log('2. about.mjs bidirectional narrow-doorway crossing via WASM RVO2')
{
  const core = await freshCore()
  const bx = 700, bz = 4070
  const fy = core.feet_at(bx, bz)
  core.nav_bake_area(bx, bz, 3, 64)

  // Build a solid brick wall at x = 700..703 with a 2.0 m (20-cell) doorway at z in [bz-10, bz+10].
  const doorRuns = []
  for (let y = fy; y < fy + 30; y++) {
    for (let z = bz - 70; z < bz - 10; z++) doorRuns.push([bx, bx + 3, y, z, BRICK])
    for (let z = bz + 11; z <= bz + 70; z++) doorRuns.push([bx, bx + 3, y, z, BRICK])
  }
  applyRuns(core, doorRuns)
  core.nav_rebake_budget(bx, bz, 64)

  const folk = new Map()
  const footing = makeFooting(core)
  const getting = about({
    folk,
    footing,
    kind: (x, y, z) => core.world_kind(x, y, z),
    tall: TALL,
    pace: 20,
    say: () => 'brick in the way',
    hear: () => {},
    core,
  })

  // 4 West actors heading East vs 4 East actors heading West through the 2.0 m doorway.
  const actors = []
  for (let i = 0; i < 4; i++) {
    const row = Math.floor(i / 2), col = i % 2
    const wx = bx - 22 - row * 10, wz = bz - 4 + col * 8
    const w = { by: `w${i}`, name: `West ${i}`, at: [wx, core.feet_at(wx, wz), wz], yaw: 0, pace: 20, goal: [bx + 36 + row * 10, wz], stopped: '', down: 0 }
    folk.set(w.by, w); actors.push(w)

    const ex = bx + 24 + row * 10, ez = bz + 4 - col * 8
    const e = { by: `e${i}`, name: `East ${i}`, at: [ex, core.feet_at(ex, ez), ez], yaw: 0, pace: 20, goal: [bx - 36 - row * 10, ez], stopped: '', down: 0 }
    folk.set(e.by, e); actors.push(e)
  }

  let minPairDist = Infinity
  let now = 20_000
  for (let tick = 1; tick <= 160; tick++) {
    now += 100
    for (const p of actors) getting.step(p, now, tick)
    for (let i = 0; i < actors.length; i++) {
      for (let j = i + 1; j < actors.length; j++) {
        const d = Math.hypot(actors[i].at[0] - actors[j].at[0], actors[i].at[2] - actors[j].at[2])
        if (d < minPairDist) minPairDist = d
      }
    }
    if (actors.every((p) => !p.goal)) break
  }
  const crossed = actors.filter((p) => (p.by.startsWith('w') ? p.at[0] > bx + 16 : p.at[0] < bx - 16)).length
  const stuckStopped = actors.filter((p) => p.stopped && /in the way/.test(p.stopped)).length
  check(
    getting.stats.rvoSteps > 5 && crossed === actors.length && stuckStopped === 0 && minPairDist >= APART - 0.5,
    `all ${crossed}/${actors.length} opposing doorway actors crossed via WASM RVO2 (${getting.stats.rvoSteps} steps, 0 deadlocks, min pair dist ${minPairDist.toFixed(2)} cells)`,
  )
}

// ── Shared Headless `street()` + Real `core.wasm` Harness ────────────────────
function buildDenseSfSquare(cx, cz) {
  // Dense downtown SF sidewalk network around (cx, cz) with busy=95 so Ring 1 & Ring 2 hold 50-120+ pedestrians.
  const walk = []
  let nid = 100
  const gridX = [-320, -160, 0, 160, 320]
  const gridZ = [-240, -120, 0, 120, 240]
  const nodeAt = (ix, iz) => nid + iz * 10 + ix
  for (let iz = 0; iz < gridZ.length; iz++) {
    for (let ix = 0; ix < gridX.length - 1; ix++) {
      const a = nodeAt(ix, iz), b = nodeAt(ix + 1, iz)
      const x0 = cx + gridX[ix], x1 = cx + gridX[ix + 1], z = cz + gridZ[iz]
      walk.push([a, b, 0, 95, x0, z, x1, z])
      walk.push([b, a, 0, 95, x1, z + 6, x0, z + 6])
    }
  }
  for (let ix = 0; ix < gridX.length; ix++) {
    for (let iz = 0; iz < gridZ.length - 1; iz++) {
      const a = nodeAt(ix, iz), b = nodeAt(ix, iz + 1)
      const x = cx + gridX[ix], z0 = cz + gridZ[iz], z1 = cz + gridZ[iz + 1]
      walk.push([a, b, 0, 95, x, z0, x, z1])
    }
  }
  // Extra dense parallel plaza walkways right through the center (Ring 1 <= 35 m) to guarantee high crowd density & mutual encounters.
  for (let k = 0; k < 6; k++) {
    const z = cz - 15 + k * 6
    walk.push([500 + k * 2, 501 + k * 2, 0, 100, cx - 220, z, cx + 220, z])
    walk.push([600 + k * 2, 601 + k * 2, 0, 100, cx + 220, z + 2, cx - 220, z + 2])
  }
  return { walk, roads: [], park: [], rail: [], heads: [] }
}

async function runStreetWasm(core, { cx = 700, cz = 4070, rain = 0, shocks = [], bodies = [], settled = [] }, fn) {
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const sq = buildDenseSfSquare(cx, cz)

  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  const loaded = countReads()

  let clockSec = 1000
  let rainVal = rain
  const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
  const noopAlive = { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} }
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: core,
      hour: () => 13,
      rain: () => rainVal,
      clock: () => clockSec,
      shocks,
      bodies: () => bodies,
      settled: () => settled,
      feet: () => (bodies.length ? bodies[0] : null),
      pieces: noopPieces,
      alive: noopAlive,
      hud: noopHud,
      input: noopInput,
    })
    const fy = core.feet_at(cx, cz)
    const view = {
      eye: [cx, fy + 16, cz],
      forward: [1, 0, 0],
      right: [0, 0, 1],
      up: [0, 1, 0],
      tanHalf: 0.7,
    }
    st.warmAt(cx, cz)
    // Allow async mock fetch microtasks to settle so walk graph is loaded.
    await loaded(120)
    const stepFolk = (dt = 0.05) => {
      clockSec += dt
      return st.folk(view, clockSec)
    }
    await fn({
      st,
      view,
      fy,
      stepFolk,
      getClock: () => clockSec,
      setRain: (r) => { rainVal = r },
    })
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 3. `street.ts` Dense Ring 1/2 WASM ORCA/RVO2 Mutual Avoidance ────────────
console.log('3. street.ts dense Ring 1/2 WASM ORCA/RVO2 mutual avoidance')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  // Place a stationary player body right on the busy central walkway.
  const bodies = [[cx, fy, cz]]
  await runStreetWasm(core, { cx, cz, bodies }, async ({ st, stepFolk }) => {
    // Warm up 2 frames to settle initial spawn separation.
    stepFolk(0.05)
    stepFolk(0.05)
    let minPedDist = Infinity
    let minPlayerDist = Infinity
    let maxStepJump = 0
    let nanFound = false
    let rvoMsSum = 0
    let maxRvoAgents = 0
    const prevPos = new Map()
    const frames = 50

    for (let f = 0; f < frames; f++) {
      const list = stepFolk(0.05)
      const stats = st.crowdAiStats()
      rvoMsSum += stats.rvoStepMs
      maxRvoAgents = Math.max(maxRvoAgents, stats.rvoAgents)
      const r12 = []
      for (let i = 0; i < list.length; i++) {
        const p = list[i]
        if (!Number.isFinite(p.at[0]) || !Number.isFinite(p.at[1]) || !Number.isFinite(p.at[2])) nanFound = true
        if (p.lod <= 2 && p.down <= 0.3) r12.push(p)
        const prev = prevPos.get(p.seed)
        if (prev && p.lod <= 2) {
          const jump = Math.hypot(p.at[0] - prev[0], p.at[2] - prev[1])
          if (jump > maxStepJump) maxStepJump = jump
        }
        prevPos.set(p.seed, [p.at[0], p.at[2]])
      }
      for (let i = 0; i < r12.length; i++) {
        const a = r12[i]
        const dp = Math.hypot(a.at[0] - cx, a.at[2] - cz)
        if (Math.abs(a.at[1] - fy) < 18 && dp < minPlayerDist) minPlayerDist = dp
        for (let j = i + 1; j < r12.length; j++) {
          const b = r12[j]
          if (Math.abs(a.at[1] - b.at[1]) >= 18) continue
          const d = Math.hypot(a.at[0] - b.at[0], a.at[2] - b.at[2])
          if (d < minPedDist) minPedDist = d
        }
      }
    }
    const meanRvoMs = rvoMsSum / frames
    check(
      maxRvoAgents >= 30 && meanRvoMs < 1.0 && !nanFound,
      `batched WASM RVO2 stepped ${maxRvoAgents} Ring 1/2 pedestrians in ${meanRvoMs.toFixed(3)} ms/frame (< 1.0 ms, 0 NaNs)`,
    )
    check(
      minPedDist >= 5.8 && minPlayerDist >= 6.2 && maxStepJump < 12,
      `0 pedestrian overlaps (min ped-ped=${minPedDist.toFixed(2)} cells >= 5.8, min ped-player=${minPlayerDist.toFixed(2)} >= 6.2, max frame move=${maxStepJump.toFixed(2)})`,
    )
  })
}

// ── 4. `street.ts` WASM Panic Flow Fields & Divergent Blast Reactions ────────
console.log('4. street.ts WASM panic flow fields & divergent blast roles (flee/shelter/film/glance)')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  core.nav_bake_area(cx, cz, 4, 128)
  const shocks = []
  await runStreetWasm(core, { cx, cz, shocks }, async ({ st, stepFolk, getClock }) => {
    // Establish initial positions before the blast.
    stepFolk(0.05)
    stepFolk(0.05)

    // Detonate a real blast at (cx, fy, cz)!
    core.bodies_blast(cx, fy, cz, 12, -1, 0)
    shocks.push({ at: [cx, fy, cz], radius: 14, t: getClock() })

    const startDist = new Map()
    const firstBlast = stepFolk(0.05)
    for (const p of firstBlast) {
      if (p.panicRole === 'flee') startDist.set(p.seed, Math.hypot(p.at[0] - cx, p.at[2] - cz))
    }

    let lastList = firstBlast
    let lastStats = st.crowdAiStats()
    for (let f = 0; f < 30; f++) {
      lastList = stepFolk(0.05)
      lastStats = st.crowdAiStats()
    }

    let fledFurther = 0, fledTotal = 0, filmActive = 0, shelterActive = 0, glanceActive = 0
    for (const p of lastList) {
      if (p.panicRole === 'flee') {
        fledTotal++
        const d0 = startDist.get(p.seed)
        const d1 = Math.hypot(p.at[0] - cx, p.at[2] - cz)
        if (d0 !== undefined && d1 > d0 + 8 && p.running > 0.4) fledFurther++
      } else if (p.panicRole === 'film' && p.filming > 0.3) {
        filmActive++
      } else if (p.panicRole === 'shelter' && (p.move || p.flinch > 0.3)) {
        shelterActive++
      } else if (p.panicRole === 'glance' && p.flinch > 0.2) {
        glanceActive++
      }
    }

    const r = lastStats.panicRoles
    check(
      lastStats.flowActive && r.flee > 0 && r.shelter > 0 && r.film > 0 && r.glance > 0,
      `WASM panic flow active (${lastStats.flowActive}) with all 4 divergent roles: flee=${r.flee}, shelter=${r.shelter}, film=${r.film}, glance=${r.glance}`,
    )
    check(
      fledFurther >= Math.max(1, Math.floor(fledTotal * 0.5)) && filmActive > 0 && shelterActive > 0 && glanceActive > 0,
      `divergent reactions verified: ${fledFurther}/${fledTotal} fleers sprinted away, ${filmActive} filming, ${shelterActive} sheltering, ${glanceActive} startled/glancing`,
    )
  })
}

// The ground round a crash is read, and the ways out of it laid, a slice a step (#2590): all at once the first held the frame of the crash
// up for 13 ms, then a tile a step up to 10 ms of each, and the second 3 to 5 ms of the frame of every shot fired in the street.
{
  const plain = await freshCore(), cx = 700, cz = 4070, at = [cx + 420, plain.feet_at(cx + 420, cz), cz], shocks = [], steps = []
  let now = null
  const core = {
    ...plain,
    nav_bake_area: () => { now.whole++; return 0 }, nav_flow_build: () => { now.whole++; return 0 },
    nav_fill: (x, z, r, cells) => { const any = plain.nav_fill(x, z, r, cells); if (any) now.cells += cells; return any },
    nav_flow_anew: () => { now.begun++; plain.nav_flow_anew() },
    nav_flow_step: (n) => { now.edges += n; const got = plain.nav_flow_step(n); if (got >= 0) now.laid++; return got },
  }
  const step = (folk) => { now = { whole: 0, cells: 0, begun: 0, edges: 0, laid: 0 }; folk(0.016); steps.push(now) }
  let walkersHadOne = 0
  await runStreetWasm(core, { cx, cz, shocks }, async ({ stepFolk, getClock }) => {
    step(stepFolk)
    shocks.push({ at, radius: 14, t: getClock() })
    for (let i = 0; i < 400; i++) step(stepFolk)
    // Shots a third of a second apart, he runs on over ground the page has read round his feet (`warmNav`): the field is laid anew for each,
    // never at once, and the one before serves meanwhile.
    while (plain.nav_bake_area(cx + 130, cz, WARM_TILES, 64) > 0) { /* on */ }
    for (let k = 0; k < 12; k++) {
      shocks.push({ at: [cx + k * 24, plain.feet_at(cx + k * 24, cz), cz], radius: 20, t: getClock(), kind: 'gunshot' })
      for (let i = 0; i < 20; i++) { step(stepFolk); if (k) walkersHadOne += plain.nav_flow_sample(cx + 130, plain.feet_at(cx + 130, cz), cz) }
    }
    for (let i = 0; i < 400; i++) step(stepFolk)
  })
  const sum = (k) => steps.reduce((n, s) => n + s[k], 0), most = (f) => Math.max(...steps.map(f))
  check(sum('whole') === 0 && most((s) => s.cells) === UPKEEP_CELLS && most((s) => (s.cells > 0) + (s.edges > 0)) === 1 && most((s) => s.edges) === FLOW_SLICE,
    `round a blast 42 m off and 12 shots, no step reads the ground whole or lays the ways out at once (${most((s) => s.cells)} cells, ${most((s) => s.edges)} edges at most, never both)`)
  const first = steps.findIndex((s) => s.laid), laid = sum('laid')
  check(first > 0 && first < 40 && laid >= 6 && laid <= 30, `the ways out are there ${first} steps after the blast, and laid ${laid} times in all`)
  check(steps.slice(-50).every((s) => !s.edges && !s.cells) && plain.nav_bake_area(at[0], at[2], 2, 25) === 0 && plain.nav_flow_sample(at[0] + 20, at[1], at[2]) === 1, 'and once all of it is read and laid, nothing more is')
  check(walkersHadOne === 220, `while the shots come the walkers among them always have a way to go by (${walkersHadOne} of 220 steps)`)
}

// ── 5. `street.ts` Geometric Rain-Awning Shelter Seeking (`rain > 0.3`) ──────
console.log('5. street.ts geometric rain-awning shelter seeking (rain > 0.3)')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  // Build a solid overhead storefront awning/canopy slab at y = fy + 26..28 over z in [cz-26..cz-8], x in [cx-80..cx+80].
  const awningRuns = []
  for (let y = fy + 26; y <= fy + 28; y++) {
    for (let z = cz - 26; z <= cz - 8; z++) {
      awningRuns.push([cx - 80, cx + 81, y, z, WOOD])
    }
  }
  applyRuns(core, awningRuns)

  await runStreetWasm(core, { cx, cz, rain: 0 }, async ({ st, stepFolk, setRain }) => {
    stepFolk(0.05)
    const drySheltered = st.crowdAiStats().rainSheltered
    check(drySheltered === 0, `dry weather has 0 rain-sheltered pedestrians (got ${drySheltered})`)

    // Turn on heavy rain (`rain = 0.85`) and simulate 5 seconds so nearby pedestrians duck under the awning.
    setRain(0.85)
    let list = []
    for (let f = 0; f < 100; f++) list = stepFolk(0.05)
    const wetStats = st.crowdAiStats()
    let trulyUnderAwning = 0
    for (const p of list) {
      if (!p.sheltered) continue
      const ix = Math.round(p.at[0]), iz = Math.round(p.at[2]), py = core.feet_at(ix, iz)
      let covered = false
      for (let oy = 20; oy <= 56; oy += 4) if (core.world_kind(ix, py + oy, iz) !== 0) { covered = true; break }
      if (covered && p.walking === 0 && p.umbrella === false) trulyUnderAwning++
    }
    check(
      wetStats.rainSheltered >= 3 && trulyUnderAwning >= 3,
      `rain=0.85 sheltered ${wetStats.rainSheltered} pedestrians (${trulyUnderAwning} verified dry under solid overhead voxel awning with folded umbrellas)`,
    )

    // Clear rain and verify pedestrians resume walking cleanly.
    setRain(0)
    for (let f = 0; f < 20; f++) stepFolk(0.05)
    const clearedStats = st.crowdAiStats()
    check(clearedStats.rainSheltered === 0, `clearing rain released sheltered pedestrians (rainSheltered=${clearedStats.rainSheltered})`)
  })
}

// ── 6. `street.ts` Walkers Keep Clear Of Settled People (#255) ─────────────────
// The QA sweep (#255) found SF walkers standing 0.1 m from seated café patrons for 10 s and more on Columbus Ave: a
// walker pausing at home or browsing a storefront stopped right where neighborhood.ts sat a patron, and the street
// crowd never knew the patron was there. Here a settled person is put exactly where each standing walker stands.
console.log('6. street.ts walkers keep clear of settled patrons (neighborhood crowds)')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const settled = []
  await runStreetWasm(core, { cx, cz, settled }, async ({ stepFolk }) => {
    let list = []
    for (let f = 0; f < 3; f++) list = stepFolk(0.05)
    const standing = list.filter((p) => p.lod <= 2 && !(p.down > 0.3) && p.walking < 0.05)
    for (const p of standing.slice(0, 8)) settled.push({ at: [p.at[0], p.at[1], p.at[2]] })
    let minD = Infinity, worst = null
    for (let f = 0; f < 60; f++) {
      list = stepFolk(0.05)
      for (const p of list) {
        if (!(p.lod <= 2)) continue
        for (const s of settled) {
          if (Math.abs(p.at[1] - s.at[1]) >= 12) continue
          const d = Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2])
          if (d < minD) { minD = d; worst = { seed: p.seed, frame: f } }
        }
      }
    }
    check(settled.length >= 3, `${settled.length} standing walkers had a settled patron put where they stood (>= 3)`)
    check(minD >= 5.8, `walkers kept clear of settled patrons (min walker-patron=${minD.toFixed(2)} cells >= 5.8${minD < 5.8 ? `, worst #${worst.seed} at frame ${worst.frame}` : ''})`)
  })
}

// ── 7. Local-Origin SF RVO, Obstacle-Before-SoA, Fleeing-In-Lane & Ring Hysteresis (#381, #398, #400) ──
console.log('7. Local-origin SF RVO, SoA view ordering, fleeing-in-lane car braking & Ring 2/3 hysteresis')
{
  // 7A. #381 item 1 + #398 street.ts items 5 & 6: SF-scale coordinates (~516k, ~664k) + memory.grow inside crowd_add_obstacle.
  const core = await freshCore()
  const sfX = 516466, sfZ = 664022
  const expOx = Math.floor(sfX / 64) * 64 // 516416
  const expOz = Math.floor(sfZ / 64) * 64 // 663936
  let originSet = null
  let addObstAfterPtr = 0
  let maxLocalObst = 0
  let maxLocalSoa = 0
  let grewOnce = false
  let sawStep = false
  let ptrTakenThisStep = false
  const spyLand = {
    memory: core.memory,
    ground_at: () => 40,
    feet_at: () => 41,
    world_kind: (_x, y) => (y < 41 ? 6 : 0),
    top_at: () => 6,
    crowd_capacity: () => core.crowd_capacity(),
    crowd_reset: () => core.crowd_reset(),
    crowd_clear_obstacles: () => { ptrTakenThisStep = false; core.crowd_clear_obstacles() },
    crowd_set_origin: (ox, oz) => { originSet = [ox, oz]; core.crowd_set_origin(ox, oz) },
    crowd_add_obstacle: (x0, z0, x1, z1) => {
      if (ptrTakenThisStep) addObstAfterPtr++
      maxLocalObst = Math.max(maxLocalObst, Math.abs(x0), Math.abs(z0), Math.abs(x1), Math.abs(z1))
      if (!grewOnce) { grewOnce = true; core.memory.grow(1) }
      core.crowd_add_obstacle(x0, z0, x1, z1)
    },
    crowd_agents_ptr: () => { ptrTakenThisStep = true; return core.crowd_agents_ptr() },
    crowd_step: (count, dt, th) => {
      sawStep = true
      const cap = core.crowd_capacity()
      const view = new Float32Array(core.memory.buffer, core.crowd_agents_ptr() >>> 0, cap * 10)
      for (let i = 0; i < count; i++) {
        maxLocalSoa = Math.max(maxLocalSoa, Math.abs(view[i]), Math.abs(view[cap + i]))
      }
      return core.crowd_step(count, dt, th)
    },
  }
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const sfSq = buildDenseSfSquare(sfX, sfZ)
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '551.6_4183.5': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sfSq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const loaded = countReads()
  try {
    const parkedLiving = { id: 1, size: [44, 15, 18], state: { speed: 0 } }
    let tSf = 1000
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: spyLand,
      hour: () => 13,
      rain: () => 0,
      clock: () => tSf,
      shocks: [],
      bodies: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: {
        things: [parkedLiving], riding: null,
        where: () => ({ at: [sfX + 40, 48.5, sfZ + 12], front: [1, 0, 0], rot: [0, 0, 0, 1] }),
        spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
      },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    const view = { eye: [sfX, 57, sfZ], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.warmAt(sfX, sfZ)
    await loaded(120)
    let list = []
    for (let f = 0; f < 5; f++) { tSf += 0.05; list = st.folk(view, tSf) }
    const allInSf = list.length >= 10 && list.every((p) => Math.abs(p.at[0] - sfX) < 1400 && Math.abs(p.at[2] - sfZ) < 1400)
    const crowdSrc = readFileSync(new URL('../open-world/street/ped-crowd.ts', import.meta.url), 'utf8')
    const flowSrc = readFileSync(new URL('../open-world/street/ped-flow.ts', import.meta.url), 'utf8')
    const hasUnsignedPtrs =
      /wasmView\([^)]*crowd_agents_ptr/.test(crowdSrc) &&
      /wasmView\([^)]*nav_flow_vec_ptr/.test(flowSrc) &&
      !/new\s+Float32Array\s*\(\s*(?:o\.land\.memory!?|mem)\.buffer/.test(crowdSrc + flowSrc)
    check(
      sawStep && grewOnce && originSet?.[0] === expOx && originSet?.[1] === expOz &&
        addObstAfterPtr === 0 && maxLocalObst < 600 && maxLocalSoa < 1400 && allInSf && hasUnsignedPtrs,
      `street.ts uses local origin (${originSet}) + adds obstacles before SoA view across memory.grow + wasmView >>>0 ptrs (addAfterPtr=${addObstAfterPtr}, maxObst=${maxLocalObst.toFixed(0)}, maxSoa=${maxLocalSoa.toFixed(0)}, folk=${list.length}, unsigned=${hasUnsignedPtrs})`,
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }

  // 7B. #400 item 9: about.mjs prepareTick subtracts local origin at SF coordinates.
  {
    const coreAbout = await freshCore()
    let aboutOrigin = null
    let aboutMaxLocal = 0
    const sfCore = {
      memory: coreAbout.memory,
      crowd_capacity: () => coreAbout.crowd_capacity(),
      crowd_clear_obstacles: () => coreAbout.crowd_clear_obstacles(),
      crowd_set_origin: (ox, oz) => { aboutOrigin = [ox, oz]; coreAbout.crowd_set_origin(ox, oz) },
      crowd_agents_ptr: () => coreAbout.crowd_agents_ptr(),
      crowd_step: (count, dt, th) => {
        const cap = coreAbout.crowd_capacity()
        const view = new Float32Array(coreAbout.memory.buffer, coreAbout.crowd_agents_ptr() >>> 0, cap * 10)
        for (let i = 0; i < count; i++) {
          aboutMaxLocal = Math.max(aboutMaxLocal, Math.abs(view[i]), Math.abs(view[cap + i]))
        }
        return coreAbout.crowd_step(count, dt, th)
      },
    }
    const folkMap = new Map()
    const getting = about({
      folk: folkMap,
      footing: () => 41,
      kind: (_x, y) => (y < 41 ? 6 : 0),
      tall: TALL,
      pace: 20,
      say: () => 'blocked',
      hear: () => {},
      core: sfCore,
    })
    const a1 = { by: 'sf1', name: 'SF1', at: [sfX - 24, 41, sfZ], yaw: 0, pace: 20, goal: [sfX + 24, sfZ], stopped: '', down: 0 }
    const a2 = { by: 'sf2', name: 'SF2', at: [sfX + 24, 41, sfZ], yaw: Math.PI, pace: 20, goal: [sfX - 24, sfZ], stopped: '', down: 0 }
    folkMap.set('sf1', a1); folkMap.set('sf2', a2)
    let now = 1000
    for (let tick = 1; tick <= 60; tick++) {
      now += 100
      getting.step(a1, now, tick)
      getting.step(a2, now, tick)
      if (!a1.goal && !a2.goal) break
    }
    check(
      getting.stats.rvoSteps > 2 &&
        aboutOrigin && aboutOrigin[0] % 64 === 0 && aboutOrigin[1] % 64 === 0 &&
        Math.abs(aboutOrigin[0] - sfX) <= 64 && Math.abs(aboutOrigin[1] - sfZ) <= 64 &&
        aboutMaxLocal < 200 && a1.at[0] > sfX + 12 && a2.at[0] < sfX - 12,
      `about.mjs uses local origin (${aboutOrigin}) at SF coords and crosses opposing actors cleanly (maxLocal=${aboutMaxLocal.toFixed(1)}, a1x=${Math.round(a1.at[0])}, a2x=${Math.round(a2.at[0])})`,
    )
  }

  // 7C. #381 item 2: fleeing walker in an active traffic lane is added to `crossing` so approaching cars brake (`wait === 'person'`).
  {
    const coreLane = await freshCore()
    const origFetch = globalThis.fetch
    const origWorker = globalThis.Worker
    const origMatchMedia = globalThis.matchMedia
    const origDocument = globalThis.document
    const cx = 700, cz = 4070
    const encodeSingleRun = (n) => {
      const bytes = []
      let v = n
      do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
      bytes.push(0)
      return Buffer.from(bytes).toString('base64')
    }
    const saloon = {
      name: 'grey saloon', kind: 'car', size: [44, 15, 18], sculpted: { base: 'x' },
      body: { palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) },
      motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
      looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) }],
      variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }],
    }
    // Road running eastbound along z = cz - 16.5 (two-way right lane center at z = cz),
    // with dense sidewalks right south of it (`z = cz + 26`) and a blast south at `z = cz + 55`
    // so fleeing walkers sprint north straight across the lane (`z = cz`)!
    const laneSq = {
      walk: [
        [1, 2, 0, 100, cx - 220, cz + 26, cx + 220, cz + 26],
        [2, 1, 0, 100, cx + 220, cz + 30, cx - 220, cz + 30],
        [3, 4, 0, 100, cx - 220, cz + 34, cx + 220, cz + 34],
      ],
      roads: [
        [8100, 10, 11, 1, 0x30, [8101, 12], 0, cx - 400, cz - 16.5, cx + 400, cz - 16.5],
        [8101, 11, 12, 1, 0x30, [8102, 13], 0, cx + 400, cz - 16.5, cx + 400, cz + 400],
        [8102, 12, 13, 1, 0x30, [8103, 10], 0, cx + 400, cz + 400, cx - 400, cz + 400],
        [8103, 13, 10, 1, 0x30, [8100, 11], 0, cx - 400, cz + 400, cx - 400, cz - 16.5],
      ],
      park: [], rail: [], heads: [],
    }
    globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
      if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(laneSq), { status: 200 })
      if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }] }), { status: 200 })
      if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
      return new Response('{}', { status: 404 })
    }
    const loaded = countReads()
    try {
      const flatLand = {
        memory: coreLane.memory,
        ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6,
        crowd_capacity: () => coreLane.crowd_capacity(),
        crowd_reset: () => coreLane.crowd_reset(),
        crowd_clear_obstacles: () => coreLane.crowd_clear_obstacles(),
        crowd_set_origin: (ox, oz) => coreLane.crowd_set_origin(ox, oz),
        crowd_add_obstacle: (x0, z0, x1, z1) => coreLane.crowd_add_obstacle(x0, z0, x1, z1),
        crowd_agents_ptr: () => coreLane.crowd_agents_ptr(),
        crowd_step: (count, dt, th) => coreLane.crowd_step(count, dt, th),
      }
      const shocks = []
      let clk = 1000
      const st = street({
        life: new URL('http://local/life/'),
        cars: new URL('http://local/cars/'),
        land: flatLand,
        hour: () => 13, rain: () => 0, clock: () => clk,
        shocks, bodies: () => [], feet: () => null,
        pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
        alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
        hud: { cue: () => ({ remove() {} }), notice() {} },
        input: { held: () => false, always: () => () => {}, push: () => () => {} },
      })
      const view = { eye: [cx, 60, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
      st.frame(0.05, view)
      await loaded()
      st.frame(0.05, view)
      await loaded()
      st.folk(view, clk)
      // Detonate blast south of the sidewalk (`z = cz + 55`) so fleeing walkers sprint north into the road lane (`z ≈ cz`).
      shocks.push({ at: [cx, 41, cz + 55], radius: 30, t: clk })
      // Advance past the 5 s post-blast car hold while panic (22 s) is still active so fleers are standing/moving in the lane.
      let targetPed = null
      for (let f = 0; f < 130; f++) {
        clk += 0.05
        const people = st.folk(view, clk)
        st.frame(0.05, view)
        if (f >= 105) {
          targetPed = people.find((p) => p.panicRole === 'flee' && Math.abs(p.at[2] - cz) < 8 && p.at[0] > cx - 220 && p.at[0] < cx + 220)
          if (targetPed) break
        }
      }
      let startV = 0
      let minV = Infinity
      let carYieldedToFleer = false
      if (targetPed) {
        // Spawn a car 100 cells behind the fleeing walker in the exact same lane (z = cz);
        // it must detect the fleeing walker via `crossing` and brake hard (on old code it accelerates straight through).
        const spawnS = Math.max(20, (targetPed.at[0] - (cx - 400)) - 100)
        const car = st.spawnEmergency({ roadKey: '8100/10/11', s: spawnS, siren: false })
        for (let f = 0; f < 24; f++) {
          clk += 0.05
          st.folk(view, clk)
          st.frame(0.05, view)
          const snap = st.snapshot(cx, cz, 800).find((c) => c.id === car?.id)
          if (!snap) break
          if (f === 0) startV = snap.v
          if (snap.v < minV) minV = snap.v
          if (snap.wait === 'person') carYieldedToFleer = true
        }
      }
      check(
        !!targetPed && (carYieldedToFleer || (startV > 60 && minV < startV * 0.45)),
        `car detects and brakes hard for fleeing pedestrian in road lane (fleerInLane=${!!targetPed}, startV=${startV.toFixed(1)}, minV=${minV.toFixed(1)}, waitPerson=${carYieldedToFleer})`,
      )
    } finally {
      globalThis.fetch = origFetch
      globalThis.Worker = origWorker
      globalThis.matchMedia = origMatchMedia
      globalThis.document = origDocument
    }
  }

  // 7D. #381 item 3: diverged/fleeing Ring 2 walker crossing past 1100 cells stays in Ring 2 without snapping back onto its route.
  {
    const coreHyst = await freshCore()
    const cx = 700, cz = 4070
    const shocks = []
    await runStreetWasm(coreHyst, { cx, cz, shocks }, async ({ view, fy, stepFolk, getClock }) => {
      let list = stepFolk(0.05)
      shocks.push({ at: [cx, fy + 4, cz], radius: 30, t: getClock() })
      // Let fleers diverge > 25 cells away from their nominal routes.
      for (let f = 0; f < 30; f++) list = stepFolk(0.05)
      // Move camera west so east-side diverged fleers cross > 1100 cells (`RING2_RADIUS`) into raw Ring 3 while staying inside `REACH=1400`.
      const fleers = list.filter((p) => p.panicRole === 'flee' && p.lod <= 2)
      const prevBySeed = new Map(fleers.map((p) => [p.seed, { x: p.at[0], z: p.at[2] }]))
      view.eye[0] = cx - 1080
      view.eye[2] = cz
      const nextList = stepFolk(0.05)
      let stayedCount = 0
      let maxBoundaryJump = 0
      let snappedCount = 0
      for (const p of nextList) {
        const prev = prevBySeed.get(p.seed)
        if (!prev) continue
        const dEye = Math.hypot(p.at[0] - view.eye[0], p.at[2] - view.eye[2])
        if (dEye <= 1110) continue // only check fleers actually past the 1100-cell Ring 2/3 boundary
        const jump = Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z)
        if (jump > maxBoundaryJump) maxBoundaryJump = jump
        if (p.lod === 2 && jump < 12) stayedCount++
        else snappedCount++
      }
      check(
        stayedCount >= 1 && snappedCount === 0,
        `diverged fleeing walker(s) crossing 1100-cell Ring 2/3 boundary stay in Ring 2 without snapping (stayedR2=${stayedCount}, snapped=${snappedCount}, maxJump=${maxBoundaryJump.toFixed(1)} cells)`,
      )
    })
  }

  // 7E. #381 item 3 regression guard: ordinary walking walkers crossing the 1100-cell Ring 2/3 boundary
  // settle cleanly in Ring 3 and never oscillate between Ring 2 and Ring 3 over 8 s (both jump and sweep).
  {
    const cx = 700, cz = 4070
    for (const mode of ['jump', 'sweep']) {
      const coreWalk = await freshCore()
      await runStreetWasm(coreWalk, { cx, cz }, async ({ view, stepFolk }) => {
        for (let f = 0; f < 40; f++) stepFolk(0.05)
        if (mode === 'jump') view.eye[0] = cx - 1080
        const prev = new Map()
        const changes = new Map()
        let ring3Seen = 0
        let snaps = 0
        let maxJump = 0
        for (let f = 0; f < 160; f++) {
          if (mode === 'sweep') view.eye[0] -= 8
          for (const p of stepFolk(0.05)) {
            if (p.lod === 3) ring3Seen++
            const old = prev.get(p.seed)
            if (old && old.f === f - 1) {
              if (old.lod !== p.lod) changes.set(p.seed, (changes.get(p.seed) ?? 0) + 1)
              const dEye = Math.hypot(p.at[0] - view.eye[0], p.at[2] - view.eye[2])
              const jump = Math.hypot(p.at[0] - old.x, p.at[2] - old.z)
              if (dEye > 1050 && jump > maxJump) maxJump = jump
              if (dEye > 1050 && jump > 3) snaps++
            }
            prev.set(p.seed, { f, lod: p.lod, x: p.at[0], z: p.at[2] })
          }
        }
        let maxChangesPerWalker = 0
        for (const c of changes.values()) if (c > maxChangesPerWalker) maxChangesPerWalker = c
        const maxAllowedChanges = mode === 'sweep' ? 2 : 1
        check(
          ring3Seen > 0 && maxChangesPerWalker <= maxAllowedChanges && snaps === 0,
          `ordinary walkers (${mode}) settle cleanly in Ring 3 without Ring 2/3 flicker (ring3Frames=${ring3Seen}, maxRingChanges=${maxChangesPerWalker}, snaps>3=${snaps}, maxJump=${maxJump.toFixed(1)} cells)`,
        )
      })
    }
  }
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\ncrowd-wiring: ok')
process.exit(0)
