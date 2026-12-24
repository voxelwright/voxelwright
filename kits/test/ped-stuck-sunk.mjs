// Deterministic CPU regression tests for SF pedestrian stuck & sunk anomalies (#255).
// Proves with the real Rust WASM `core.wasm`, `street.ts`, `sf-walks.mjs`, and `detectPedestrianGlitches` (`recorder.ts`):
//   1. Blast panic-radius boundary chatter: fleeing pedestrians crossing `th.radius` never oscillate back and forth
//      across the threat edge with `walking = 1` and `movedCells < 0.5`.
//   2. Café patio / wall confinement & walk-cadence clamp: walkers whose targets sit inside settled patrons' keep-out
//      circles or who are boxed in between patrons and a wall re-target/sidestep or idle cleanly, never animating
//      walking in place (including across `dt = 0` static snapshots).
//   3. Unloaded tile-seam 3-point footing average (`BED = -30` / `feet_at = -29` next to loaded `ground = 51`):
//      pedestrians walking across a loaded/unloaded pack boundary (`0/208_277 | 0/209_277`) never average `-29` with
//      `52` to produce `y = -2` (`deltaCells = -53`) or `y = 25` (`deltaCells = -26`), never emit on unloaded squares,
//      and snap cleanly onto live ground as adjacent tiles stream in.
//   6. A shop's stand that a car throws over somebody (#2504): every step they could take began inside it, so they stood in it
//      up to the waist for good. They step out of it, not into the wall, and round one that stands in their way.
//
//   node kits/test/ped-stuck-sunk.mjs
import { readFile } from 'node:fs/promises'
import { createWalkGraph } from '../../engine/sf-walks.mjs'
import { street } from '../open-world/street/index.ts'
import { advanceWatchTime } from '../open-world/street/ped-system.ts'
import { detectPedestrianGlitches } from '../../engine/page/recorder.ts'
import { countReads } from '../../engine/test/lib/reads.mjs'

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

function applyRuns(core, runs) {
  const words = [1, runs.length]
  for (const r of runs) words.push(r[0], r[1], r[2], r[3], r[4])
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

async function runStreet(land, { cx = 700, cz = 4070, walks, shocks = [], bodies = [], settled = [], livingThings = [], pushOutProps }, fn) {
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const sq = { walk: walks, roads: [], park: [], rail: [], heads: [] }

  globalThis.Worker = class { postMessage() {} terminate() {} }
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
  const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
  const noopAlive = {
    things: livingThings,
    riding: null,
    where: (th) => th._where ?? null,
    spawn: async () => ({ alive: false }),
    place() {},
    kick() {},
    vanish() {},
    hit() {},
    mount() {},
  }
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land,
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks,
      bodies: () => bodies,
      settled: () => settled,
      feet: () => null,
      pieces: noopPieces,
      alive: noopAlive,
      hud: noopHud,
      input: noopInput,
      pushOutProps,
    })
    const fy = land.feet_at(cx, cz)
    const view = { eye: [cx, (fy > -25 ? fy : 50) + 16, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.warmAt(cx, cz)
    await loaded(80)
    let simSec = 0
    const step = (dt = 1 / 60) => {
      simSec += dt
      clockSec += dt
      return st.folk(view, simSec)
    }
    await fn({ st, view, fy, step, getClock: () => clockSec, getSimSec: () => simSec })
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 1. Stuck: Blast panic-radius boundary chatter (60 FPS) ──────────────────
console.log('1. street.ts fleeing pedestrians never chatter/stick across blast threat radius')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  const wallRuns = []
  for (let y = fy; y < fy + 24; y++) {
    for (let z = cz - 30; z <= cz + 30; z++) wallRuns.push([cx + 10, cx + 16, y, z, 8])
  }
  applyRuns(core, wallRuns)
  core.nav_bake_area(cx, cz, 3, 64)

  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([100 + k * 2, 101 + k * 2, 0, 100, cx - 200, cz + k * 4, cx + 200, cz + k * 4])
  const shocks = []
  const settled = [{ at: [cx - 12, fy, cz - 5] }, { at: [cx - 12, fy, cz + 5] }]
  const livingThings = [{ alive: true, size: [42, 16, 20], state: { speed: 0 }, _where: { at: [cx + 8, fy + 8, cz], front: [0, 0, 1] } }]

  await runStreet(core, { cx, cz, walks, shocks, settled, livingThings }, async ({ step, getClock, getSimSec }) => {
    const prevMap = new Map(), overlapMap = new Map()
    const stuckFindings = [], teleportFindings = []
    let nextCheck = 1.0
    const dt = 1 / 60
    for (let f = 0; f < Math.round(35 / dt); f++) {
      if (f === 60) shocks.push({ at: [cx + 40, fy, cz], radius: 20, t: getClock() })
      const list = step(dt)
      if (getSimSec() >= nextCheck) {
        nextCheck += 1.0
        const findings = detectPedestrianGlitches(
          list, prevMap, overlapMap, getSimSec() * 1000,
          (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z),
          [cx, fy, cz], 600,
        )
        for (const fd of findings) {
          if (fd.subtype === 'stuck') stuckFindings.push(fd)
          if (fd.subtype === 'teleport') teleportFindings.push(fd)
        }
      }
    }
    check(
      stuckFindings.length === 0,
      `0 stuck pedestrian glitches across 35 s blast/flee/patio simulation (got ${stuckFindings.length}${stuckFindings[0] ? `: ${stuckFindings[0].summary} ${JSON.stringify(stuckFindings[0].detail)}` : ''})`,
    )
    check(
      teleportFindings.length === 0,
      `0 pedestrian teleport glitches during stuck recovery (got ${teleportFindings.length})`,
    )
  })
}

// ── 2. Stuck: Settled patio + wall confinement & dt=0 walk-cadence clamp ────
console.log('2. street.ts walkers boxed in by settled patrons + wall never animate walking in place')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([200 + k * 2, 201 + k * 2, 0, 100, cx - 180, cz + k * 4, cx + 180, cz + k * 4])
  const settled = []

  await runStreet(core, { cx, cz, walks, settled }, async ({ step, getSimSec }) => {
    // Warm up 3 frames to find active Ring-1 walking pedestrians, then box the first 2 in with settled patrons.
    let list = []
    for (let f = 0; f < 3; f++) list = step(1 / 30)
    const walkers = list.filter((p) => p.lod === 1 && (p.walking ?? 0) > 0.5 && !(p.down > 0.3))
    const boxedSeeds = new Set()
    for (const w of walkers.slice(0, 2)) {
      boxedSeeds.add(w.seed)
      const [wx, wy, wz] = w.at
      // Surround the walker tightly with 6 settled patrons (radius 7 cells) so it cannot advance along its route.
      for (let a = 0; a < 6; a++) {
        const ang = (a * Math.PI * 2) / 6
        settled.push({ at: [wx + Math.cos(ang) * 7, wy, wz + Math.sin(ang) * 7] })
      }
    }

    const prevMap = new Map(), overlapMap = new Map()
    const stuckFindings = []
    let minPatronDist = Infinity
    let dt0WalkingStuck = 0
    let nextCheck = getSimSec() + 1.0
    const dt = 1 / 30
    for (let f = 0; f < Math.round(14 / dt); f++) {
      list = step(dt)
      if (f > 5) {
        for (const p of list) {
          if (!(p.lod <= 2)) continue
          for (const s of settled) {
            if (Math.abs(p.at[1] - s.at[1]) >= 12) continue
            const d = Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2])
            if (d < minPatronDist) minPatronDist = d
          }
        }
      }
      if (getSimSec() >= nextCheck) {
        nextCheck += 1.0
        // Sample a dt=0 static snapshot right after a live tick: boxed-in walkers must stay walking=0.
        const snap = step(0)
        for (const p of snap) {
          if (!boxedSeeds.has(p.seed)) continue
          const prev = prevMap.get(p.seed)
          if (prev && Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z) < 0.4 && (p.walking ?? 0) > 0.5 && !(p.down > 0.3)) {
            dt0WalkingStuck++
          }
        }
        const findings = detectPedestrianGlitches(
          snap, prevMap, overlapMap, getSimSec() * 1000,
          (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z),
          [cx, fy, cz], 600,
        )
        for (const fd of findings) if (fd.subtype === 'stuck') stuckFindings.push(fd)
      }
    }
    check(boxedSeeds.size >= 1, `boxed ${boxedSeeds.size} active Ring-1 walker(s) with settled patio ring (>= 1)`)
    check(
      stuckFindings.length === 0 && dt0WalkingStuck === 0,
      `0 stuck walkers in settled patio ring including dt=0 snapshots (stuck=${stuckFindings.length}, dt0Walking=${dt0WalkingStuck})`,
    )
    check(
      minPatronDist >= 5.8,
      `walkers stayed clear of settled patio patrons (min dist=${minPatronDist.toFixed(2)} >= 5.8)`,
    )
  })
}

// ── 3. Sunk: Unloaded BED = -30 tile seam next to loaded ground = 51 ────────
console.log('3. sf-walks.mjs & street.ts never average unloaded BED=-30 across tile seam into sunk y=-2 / y=25')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  let leftLoaded = false
  const seamX = cx
  const groundAtSeam = (x, _z) => (!leftLoaded && x < seamX ? -30 : 51)
  const feetAtSeam = (x, _z) => (!leftLoaded && x < seamX ? -29 : 52)
  const topAtSeam = (x, _z) => (!leftLoaded && x < seamX ? 4 : 6)

  // First check sf-walks.mjs directly across the seam: a Ring-1 walker at x = seamX - 0.6 or seamX + 0.2.
  const wg = createWalkGraph()
  wg.addSquare('seam', { walk: [[300, 301, 0, 100, cx - 180, cz, cx + 180, cz]], roads: [] })
  let badSeamAvg = 0
  for (let t = 1000; t < 1060; t += 0.25) {
    const q = wg.query([cx + 40, cz], { reach: 350, t, hour: 13, rain: 0, feetAt: (x, z) => feetAtSeam(Math.round(x), Math.round(z)) })
    for (const p of q.people) {
      const gx = Math.round(p.at[0]), g = groundAtSeam(gx, Math.round(p.at[2]))
      if (g > -25 && p.at[1] < g - 2) badSeamAvg++
      if (g <= -25 && p.at[1] > -25) badSeamAvg++ // leaked unloaded walker past y <= -25 filter!
    }
  }
  check(badSeamAvg === 0, `sf-walks.mjs never blends BED=-29 with loaded ground across tile seam (bad samples=${badSeamAvg})`)

  // Now run full street.ts + WASM RVO across the same loaded/unloaded tile seam, then stream in the left tile!
  // Place seam dynamically 5 cells ahead of an active Ring-1 walker so the crossing is guaranteed deterministically.
  let dynamicSeamX = -1e9, unloadedSide = -1 // -1: x < seamX unloaded; +1: x > seamX unloaded
  const isUnloaded = (x) => !leftLoaded && (unloadedSide < 0 ? x < dynamicSeamX : x > dynamicSeamX)
  const groundAtDyn = (x, _z) => (isUnloaded(x) ? -30 : 51)
  const feetAtDyn = (x, _z) => (isUnloaded(x) ? -29 : 52)
  const topAtDyn = (x, _z) => (isUnloaded(x) ? 4 : 6)
  const seamLand = {
    ...core,
    // Query the synthetic street below for clearance. The native probe sees the unrelated Wasm terrain.
    world_ped_blocked: undefined,
    memory: core.memory,
    ground_at: (x, z) => groundAtDyn(x, z),
    feet_at: (x, z) => feetAtDyn(x, z),
    top_at: (x, z) => topAtDyn(x, z),
    world_kind: (_x, y, _z) => (y <= 51 ? 6 : 0),
  }

  const walks = [
    [400, 401, 0, 100, cx - 180, cz, cx + 180, cz],
    [402, 403, 0, 100, cx - 180, cz + 6, cx + 180, cz + 6],
    [404, 405, 0, 100, cx - 180, cz - 6, cx + 180, cz - 6],
  ]
  await runStreet(seamLand, { cx: cx + 40, cz, walks }, async ({ step, getSimSec }) => {
    const prevMap = new Map(), overlapMap = new Map()
    const sunkFindings = []
    let unloadedEmitted = 0
    let belowGroundEmitted = 0
    let crossedSeam = 0
    const dt = 0.05
    // Find any moving Ring-1 walker and place the unloaded tile seam 5 cells directly ahead of them!
    const list0 = step(dt)
    const x0BySeed = new Map(list0.map((p) => [p.seed, p.at[0]]))
    const list1 = step(dt)
    const mover = list1.find((p) => p.lod === 1 && x0BySeed.has(p.seed) && Math.abs(p.at[0] - x0BySeed.get(p.seed)) > 0.1)
    if (mover) {
      const dirX = mover.at[0] - x0BySeed.get(mover.seed)
      unloadedSide = dirX < 0 ? -1 : 1
      dynamicSeamX = Math.round(mover.at[0] + unloadedSide * 5)
    } else {
      dynamicSeamX = cx
    }
    for (let f = 0; f < 300; f++) {
      const list = step(dt)
      // Simulate left tile streaming in right after walkers reach the seam!
      if (f === 160) leftLoaded = true
      for (const p of list) {
        const gx = Math.round(p.at[0]), gz = Math.round(p.at[2])
        if (Math.abs(gx - dynamicSeamX) <= 3) crossedSeam++
        const g = groundAtDyn(gx, gz)
        if (g <= -25) unloadedEmitted++
        else if (p.at[1] < g - 2) belowGroundEmitted++
      }
      const findings = detectPedestrianGlitches(
        list, prevMap, overlapMap, getSimSec() * 1000,
        (x, z) => groundAtDyn(x, z), (x, z) => topAtDyn(x, z),
        [cx + 40, 52, cz], 600,
      )
      for (const fd of findings) if (fd.subtype === 'sunk') sunkFindings.push(fd)
    }
    check(crossedSeam > 0, `Ring-1 walker(s) reached the loaded/unloaded tile seam x=${dynamicSeamX} (samples=${crossedSeam})`)
    check(
      sunkFindings.length === 0 && unloadedEmitted === 0 && belowGroundEmitted === 0,
      `0 sunk/unloaded pedestrians emitted across tile seam & streaming arrival (sunk=${sunkFindings.length}, unloaded=${unloadedEmitted}, belowGround=${belowGroundEmitted}${sunkFindings[0] ? `, first: ${sunkFindings[0].summary} ${JSON.stringify(sunkFindings[0].detail)}` : ''})`,
    )
  })
}

// ── 4. Sloped SF street (~32% grade), curb, tile-stream height shift, and Ring-2 grounding (#1281) ─
console.log('4. street.ts keeps Ring-1 & Ring-2 walkers grounded on steep sloped SF streets, curbs, and tile-stream elevation shifts')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  let tileDropCells = 0
  const slopeGround = (x, _z) => Math.round(220 + (x - cx) * 0.32) + tileDropCells
  const slopeFeet = (x, z) => slopeGround(x, z) + (z >= cz - 4 ? 2 : 1)
  const slopeTop = (_x, z) => (z >= cz - 4 ? 7 : 6)

  const slopeLand = {
    ...core,
    memory: core.memory,
    ground_at: (x, z) => slopeGround(x, z),
    feet_at: (x, z) => slopeFeet(x, z),
    top_at: (x, z) => slopeTop(x, z),
    world_kind: (x, y, z) => (y <= slopeGround(x, z) + (z >= cz - 4 ? 1 : 0) ? 7 : 0),
  }

  // Sidewalk walks spanning Ring 1 and Ring 2 (0..600 cells from eye at cx-220) plus a stationary parked car
  // on the slope at cx+10 to exercise `probeRay` detour steering and `anyClamped` ped-ped separation on a slope.
  const walks = [
    [500, 501, 0, 100, cx - 220, cz, cx + 480, cz],
    [502, 503, 0, 100, cx - 220, cz + 3, cx + 480, cz + 3],
    [504, 505, 0, 100, cx - 220, cz - 3, cx + 480, cz - 3],
  ]
  const livingThings = [{
    alive: true,
    controls: 'drive',
    size: [42, 16, 20],
    state: { speed: 0, go: 0 },
    _where: { at: [cx + 10, slopeGround(cx + 10, cz) + 9, cz], front: [1, 0, 0], size: [42, 16, 20] },
  }]

  await runStreet(slopeLand, { cx: cx - 120, cz, walks, livingThings }, async ({ st, view, step, getSimSec }) => {
    const homeEye = view.eye
    const viewSlope = { eye: [cx - 120, slopeFeet(cx - 120, cz) + 16, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    const prevMap = new Map(), overlapMap = new Map()
    const sunkFindings = []
    let minDelta = Infinity
    let maxFloatAboveFeet = -Infinity
    let ring1Samples = 0
    let ring2Samples = 0
    let ring1Walked = 0
    let dropWindowMoved = 0
    const dropWindowPos = new Map()
    const dt = 0.05

    for (let f = 0; f < 240; f++) {
      // Simulate finer L0 tile streaming in with -12 cell drop (f=100) and +12 cell rise (f=160).
      if (f === 100) {
        tileDropCells = -12
        // The near residents are all stood still here, so the camera goes up the street to where people are walking.
        view.eye = [cx + 340, slopeFeet(cx + 340, cz) + 16, cz]
      } else if (f === 160) {
        tileDropCells = 0
        view.eye = homeEye
      } else if (f === 200) {
        // And by as little as a step: their height follows a step by degrees, and left them in the ground.
        tileDropCells = 2
      }
      // A dt=0 snapshot on the very frame the tile changes, before any moving step can correct heights.
      const still = f === 100 || f === 160 || f === 200
      const list = still ? st.folk(viewSlope, getSimSec()) : step(dt)
      if (still) {
        const grounded = (p) => {
          const gx = Math.round(p.at[0]), gz = Math.round(p.at[2])
          return p.at[1] >= slopeGround(gx, gz) && p.at[1] - slopeFeet(gx, gz) <= 10
        }
        const r1 = list.filter((p) => p.lod === 1).length, r2 = list.filter((p) => p.lod === 2).length
        const off = list.filter((p) => !grounded(p)).length
        check(r1 > 0 && r2 > 0 && off === 0, `still snapshot on tile change f=${f} keeps both rings grounded (r1=${r1}, r2=${r2}, off=${off})`)
      }
      for (const p of list) {
        const gx = Math.round(p.at[0]), gz = Math.round(p.at[2])
        const g = slopeGround(gx, gz)
        const fy = slopeFeet(gx, gz)
        const delta = p.at[1] - g
        const floatOverFeet = p.at[1] - fy
        if (delta < minDelta) minDelta = delta
        if (floatOverFeet > maxFloatAboveFeet) maxFloatAboveFeet = floatOverFeet
        if (p.lod === 1) {
          ring1Samples++
          if ((p.walking ?? 0) > 0.5) ring1Walked++
        } else if (p.lod === 2) {
          ring2Samples++
        }
        // Ring-1 walkers only, and only while the tile is still down, so a freeze there cannot be hidden.
        if (p.lod === 1 && f > 110 && f < 160) {
          const from = dropWindowPos.get(p.seed)
          if (!from) dropWindowPos.set(p.seed, [p.at[0], p.at[2]])
          else if (Math.hypot(p.at[0] - from[0], p.at[2] - from[1]) > 4) dropWindowMoved++
        }
      }
      if (f % 10 === 0) {
        const findings = detectPedestrianGlitches(
          list, prevMap, overlapMap, getSimSec() * 1000,
          (x, z) => slopeGround(x, z), (x, z) => slopeTop(x, z),
          [cx - 120, slopeFeet(cx - 120, cz), cz], 800,
        )
        for (const fd of findings) if (fd.subtype === 'sunk') sunkFindings.push(fd)
      }
    }

    check(ring1Samples > 0 && ring2Samples > 0 && ring1Walked > 0, `observed active Ring-1 & Ring-2 sloped walkers (r1=${ring1Samples}, r2=${ring2Samples}, walking=${ring1Walked})`)
    check(dropWindowMoved > 0, `Ring-1 walkers kept moving across the sloped street while the -12 cell tile-stream drop held (moved=${dropWindowMoved})`)
    check(
      sunkFindings.length === 0 && minDelta >= 0 && maxFloatAboveFeet <= 10,
      `sloped street & curb walkers never sink below ground or float mid-air (sunk=${sunkFindings.length}, minDelta=${minDelta.toFixed(2)} >= 0, maxFloatOverFeet=${maxFloatAboveFeet.toFixed(2)} <= 10)`,
    )
  })
}

// ── 5. Teleport guards: Ring 2/3 miss, stall gap, >800 diverge, & multi-shock ─
console.log('5. street.ts & sf-walks.mjs never teleport diverged pedestrians on Ring 2/3 miss, brief stall, >800 diverge, or overlapping shocks')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)

  // 5a. Diverged walker near player crossing Ring 2/3 with a 1-frame omission or 1.6 s gap must not snap to nominal route.
  const walks = [
    [600, 601, 0, 100, cx - 220, cz, cx + 1150, cz],
    [602, 603, 0, 100, cx - 220, cz + 4, cx + 1150, cz + 4],
  ]
  const shocks = []
  await runStreet(core, { cx, cz, walks, shocks }, async ({ st, view, step, getClock, getSimSec }) => {
    const prevMap = new Map(), overlapMap = new Map()
    const teleports = []
    for (let f = 0; f < 40; f++) step(0.05)
    // Trigger shock so walkers flee/diverge away from nominal route, then let them diverge ~15 s.
    shocks.push({ at: [cx + 40, fy, cz], radius: 22, t: getClock() })
    for (let f = 0; f < 280; f++) step(0.05)

    // Baseline positions near cx while nominal route is far east; verify actual divergence against nominal walk graph.
    const nomGraph5a = createWalkGraph()
    nomGraph5a.addSquare('nom5a', { walk: walks, roads: [] })
    const list0 = step(0.05)
    const nomNow5a = new Map(nomGraph5a.query([cx, cz], { reach: 1600, t: getClock(), hour: 13, rain: 0 }).people.map((p) => [p.seed, p]))
    const beforeMap = new Map()
    let maxDiv5a = 0
    for (const p of list0) {
      if (p.lod > 2 || Math.hypot(p.at[0] - cx, p.at[2] - cz) >= 550) continue
      const nom = nomNow5a.get(p.seed)
      const div = nom ? Math.hypot(p.at[0] - nom.x, p.at[2] - nom.z) : 0
      if (div > maxDiv5a) maxDiv5a = div
      if (div > 30) beforeMap.set(p.seed, { x: p.at[0], z: p.at[2], div })
    }
    detectPedestrianGlitches(list0, prevMap, overlapMap, getSimSec() * 1000, (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z), [cx, fy, cz], 600)

    // Advance simSec by 0.85 s twice while walkers are temporarily skipped (e.g. unloaded/capped frame), then restore and shift eye west so nom enters Ring 3.
    const origEyeX = view.eye[0]
    view.eye[0] = cx - 2500
    step(0.85)
    step(0.85)
    view.eye[0] = cx - 450
    const listAfter = step(0.05)
    let maxSnap = 0
    let matched5a = 0
    for (const p of listAfter) {
      const prev = beforeMap.get(p.seed)
      if (!prev) continue
      matched5a++
      const jump = Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z)
      if (jump > maxSnap) maxSnap = jump
    }
    const findings = detectPedestrianGlitches(
      listAfter, prevMap, overlapMap, getSimSec() * 1000,
      (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z),
      [cx, fy, cz], 600,
    )
    for (const fd of findings) if (fd.subtype === 'teleport') teleports.push(fd)
    view.eye[0] = origEyeX
    check(
      beforeMap.size > 0 && matched5a > 0 && maxDiv5a > 30 && teleports.length === 0 && maxSnap < 30,
      `diverged pedestrians survive 1.7 s two-stall omission + Ring 2/3 crossing without snapping (diverged=${beforeMap.size}, matched=${matched5a}, maxDiv=${maxDiv5a.toFixed(1)}, teleports=${teleports.length}, maxSnap=${maxSnap.toFixed(1)} cells)`,
    )
  })

  // 5b. sf-walks.mjs startleOf never jumps routeTime forward when a second shock hits during recovery.
  const wg = createWalkGraph()
  wg.addSquare('multi_shock', { walk: [[700, 701, 0, 100, cx - 300, cz, cx + 300, cz]], roads: [] })
  const res = wg.query([cx, cz], { reach: 350, t: 1000, hour: 13, rain: 0 })
  const target = res.people.find((p) => p.walking > 0.5) ?? res.people[0]
  const shockList = [{ at: [target.x, 50, target.z], radius: 20, t: 1000 }]
  // At t = 1006.5 (shortly after held=4.4..5.8 ends), pedestrian is ~5 s behind t; adding a second shock at t = 1006.5 must not jump routeTime forward.
  const before2 = wg.query([cx, cz], { reach: 350, t: 1006.5, hour: 13, rain: 0, shocks: shockList }).people.find((p) => p.seed === target.seed)
  shockList.push({ at: [target.x + 10, 50, target.z], radius: 20, t: 1006.5 })
  const after2 = wg.query([cx, cz], { reach: 350, t: 1006.55, hour: 13, rain: 0, shocks: shockList }).people.find((p) => p.seed === target.seed)
  const shockJump = before2 && after2 ? Math.hypot(after2.x - before2.x, after2.z - before2.z) : Infinity
  check(
    shockJump < 5,
    `overlapping second shock does not jump recovering pedestrian route position (jump=${shockJump.toFixed(2)} cells < 5)`,
  )

  // 5c. Ring 2/3 boundary 1-frame miss: diverged walker must not teleport on next frame when ev.lod === 3.
  const walks5c = [
    [800, 801, 0, 100, cx - 220, cz, cx + 1350, cz],
    [802, 803, 0, 100, cx - 220, cz + 4, cx + 1350, cz + 4],
  ]
  const shocks5c = []
  await runStreet(core, { cx, cz, walks: walks5c, shocks: shocks5c }, async ({ view, step, getClock, getSimSec }) => {
    const nomGraph5c = createWalkGraph()
    nomGraph5c.addSquare('nom5c', { walk: walks5c, roads: [] })
    for (let f = 0; f < 40; f++) step(0.05)
    shocks5c.push({ at: [cx + 40, fy, cz], radius: 22, t: getClock() })
    for (let f = 0; f < 320; f++) step(0.05)
    const list0 = step(0.05)
    const nomNow5c = new Map(nomGraph5c.query([cx, cz], { reach: 1800, t: getClock(), hour: 13, rain: 0 }).people.map((p) => [p.seed, p]))
    // Snapshot immutable coordinates immediately (shown entries are mutated in place on subsequent steps).
    const diverged0 = new Map()
    let maxDiv5c = 0
    for (const p of list0) {
      if (p.lod > 2 || Math.hypot(p.at[0] - cx, p.at[2] - cz) >= 550) continue
      const nom = nomNow5c.get(p.seed)
      const div = nom ? Math.hypot(p.at[0] - nom.x, p.at[2] - nom.z) : 0
      if (div > maxDiv5c) maxDiv5c = div
      if (div > 30) diverged0.set(p.seed, { x: p.at[0], z: p.at[2], div })
    }
    const prevMap = new Map(), overlapMap = new Map()
    detectPedestrianGlitches(list0, prevMap, overlapMap, getSimSec() * 1000, (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z), [cx, fy, cz], 600)
    // 1-frame skip (eye jumps > 2000 for 1 frame so r2Pass !== folkPass - 1), then eye sits so diverged walkers' nom is in Ring 3 (> 1100 from eye).
    const origEyeX = view.eye[0]
    view.eye[0] = cx - 2500
    step(0.05)
    view.eye[0] = cx - 950
    const listAfter = step(0.05)
    // Snapshot post-recovery positions immediately before advancing extra frames for the probe window.
    let maxSnap = 0
    let matched5c = 0
    for (const p of listAfter) {
      const prev = diverged0.get(p.seed)
      if (!prev) continue
      matched5c++
      const jump = Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z)
      if (jump > maxSnap) maxSnap = jump
    }
    // Also advance 0.25 s so pedestrian-probe dtS >= 0.2 window catches any teleport.
    for (let f = 0; f < 4; f++) step(0.05)
    const listProbe = step(0.05)
    const findings = detectPedestrianGlitches(listProbe, prevMap, overlapMap, getSimSec() * 1000, (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z), [cx, fy, cz], 600)
    const tp = findings.filter((f) => f.subtype === 'teleport')
    view.eye[0] = origEyeX
    check(
      diverged0.size > 0 && matched5c > 0 && maxDiv5c > 30 && tp.length === 0 && maxSnap < 30,
      `diverged pedestrians survive 1-frame miss + Ring 3 demotion without teleporting (diverged=${diverged0.size}, matched=${matched5c}, maxDiv=${maxDiv5c.toFixed(1)}, teleports=${tp.length}, maxSnap=${maxSnap.toFixed(1)} cells)`,
    )
  })

  // 5d. advanceWatchTime preserves accumulated recovery progress when a shock interrupts a recovering watcher.
  {
    const watch = { car: 1, when: 100, left: 105, seen: 5 }
    const beforeShock = advanceWatchTime(watch, 107, 107, 7, false, false)
    const duringShock = advanceWatchTime(watch, 107.1, 107.1, 7.1, true, false)
    const resumed = advanceWatchTime(watch, 109, 109, 9, false, false)
    const recovered = advanceWatchTime(watch, 110, 110, 10, false, false)
    check(
      Math.abs(beforeShock.rt - 103.4) < 1e-6 &&
        duringShock.rt >= beforeShock.rt - 1e-6 &&
        resumed.rt >= duringShock.rt - 1e-6 &&
        recovered.rt > resumed.rt &&
        !duringShock.deleteWatch,
      `shock interrupting watcher recovery does not rewind route time (before=${beforeShock.rt.toFixed(2)}, shock=${duringShock.rt.toFixed(2)}, resumed=${resumed.rt.toFixed(2)}, recovered=${recovered.rt.toFixed(2)})`,
    )
    // Somebody knocked down at 100 who went on at 105, and time wound back to 101: they lie there again.
    const lay = { car: null, when: 100, left: 105, seen: 5 }
    const back = advanceWatchTime(lay, 101, 101, 1, false, true), again = advanceWatchTime(lay, 103, 103, 3, false, true)
    const on = advanceWatchTime(lay, 104, 104, 4, false, false), later = advanceWatchTime(lay, 106, 106, 6, false, false)
    check(
      back.rt === 100 && again.rt === 100 && on.rt === 100 && Math.abs(later.rt - 102.4) < 1e-6,
      `time wound back to while they lay holds their route where it was (${[back, again, on, later].map((r) => r.rt.toFixed(1))})`,
    )
  }
}

// ── 6. Under a stand that was knocked over ──────────────────────────────────
console.log('6. Whoever a stand falls on steps out of it, and nobody walks into one')
for (const wall of [0, 1, -1]) {
  const core = await freshCore(), cx = 700, cz = 4070, fy = core.feet_at(cx, cz), runs = []
  // (On one side a wall, nearer than the stand's own edge.)
  if (wall) for (let y = fy; y < fy + 24; y++) for (let z = 9; z <= 14; z++) runs.push([cx - 200, cx + 200, y, cz + wall * z, 8])
  if (runs.length) applyRuns(core, runs)
  core.nav_bake_area(cx, cz, 4, 64)
  const stands = [], HALF = [12, 7]
  const inside = (x, z, room) => stands.find((s) => Math.abs(x - s.x) < HALF[0] + room && Math.abs(z - s.z) < HALF[1] + room)
  const pushOutProps = (x, _y, z, room, out) => {
    const s = inside(x, z, room)
    if (!s) return null
    const dx = x - s.x, dz = z - s.z, ex = HALF[0] + room - Math.abs(dx), ez = HALF[1] + room - Math.abs(dz)
    out[0] = ex < ez ? ex * (dx < 0 ? -1 : 1) : 0; out[1] = 0; out[2] = ex < ez ? 0 : ez * (dz < 0 ? -1 : 1)
    return out
  }
  const walks = [[400, 401, 0, 100, cx - 200, cz, cx + 200, cz]]
  await runStreet(core, { cx, cz, walks, pushOutProps }, async ({ step }) => {
    const dt = 1 / 60
    let list = [], hit = 0, stuck = 0, walled = 0, fastest = 0, walkedIn = 0
    for (let k = 0; k < 6; k++) {
      stands.length = 0
      for (let f = 0; f < 120; f++) list = step(dt)
      const one = list.filter((p) => p.lod === 1 && Math.abs(p.at[0] - cx) < 120)[k % 2]
      if (!one) continue
      stands.push({ x: one.at[0] + (k - 2.5) * 3, z: one.at[2] - wall * 2 })
      const under = new Set(list.filter((p) => inside(p.at[0], p.at[2], 1)).map((p) => p.seed)), was = new Map(list.map((p) => [p.seed, [...p.at]]))
      let tenth = was
      hit += under.size
      for (let f = 0; f < 240; f++) {
        list = step(dt)
        for (const p of list) {
          const is = inside(p.at[0], p.at[2], 1), old = was.get(p.seed)
          if (under.has(p.seed)) {
            if (is && f > 120) stuck++
            const then = tenth.get(p.seed)
            if (f % 6 === 5 && then) fastest = Math.max(fastest, Math.hypot(p.at[0] - then[0], p.at[2] - then[2]) / (6 * dt))
          } else if (is && old && !inside(old[0], old[2], 1)) walkedIn++
          if (wall && (p.at[2] - cz) * wall > 9 && (p.at[2] - cz) * wall < 14) walled++
          was.set(p.seed, [...p.at])
        }
        if (f % 6 === 5) tenth = new Map(was)
      }
    }
    const where = wall ? `beside a wall (${wall > 0 ? 'south' : 'north'})` : 'in the open'
    check(hit >= 4 && stuck === 0, `${where}: of ${hit} under a stand none is still in it after 2 s (${stuck} frames)`)
    check(fastest < 40 && walled === 0, `and they step out, no faster than ${(fastest / 10).toFixed(1)} m/s and not into the wall (${walled})`)
    check(walkedIn === 0, `nobody else walks into it (${walkedIn})`)
  })
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nped-stuck-sunk: ok')
process.exit(0)
