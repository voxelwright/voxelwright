// Deterministic headless regression tests for Wave 1 Batch 1B:
//   #1132: Bounded, damped on-foot bump separation (no violent bounce or arcade chain reactions)
//   #1133: Pedestrians proactively steer around sidewalk obstacles (parked car + low overhang) without getting stuck
//   #1134: Solid obstacle collision clamping prevents clipping/tunneling even under sustained push
//   #1177: Smooth lateral avoidance for traffic cars (Kensho Pious, etc.) & pedestrians (no sideways phase-shift/strafing)
//
//   node kits/test/npc-avoid-physics.mjs
import { readFile } from 'node:fs/promises'
import { street } from '../open-world/street/index.ts'
import { stepLateralShift } from '../../engine/page/traffic-ai.ts'
import { createWalkInManager, walkInLocalToWorld } from '../../engine/page/walkin-interiors.ts'
import { synthesizeInteriorBlueprint } from '../../engine/page/interior-blueprint.ts'
import { person } from '../../engine/page/person.ts'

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

const mockCarJson = (name, kind = 'car', long = 47, wide = 21, tall = 16) => {
  const palette = [0, 8], n = long * wide * tall
  const bytes = []
  let v = n
  do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
  bytes.push(1)
  return {
    name, kind, size: [long, tall, wide], sculpted: { base: 'x' },
    body: { palette, runs: Buffer.from(bytes).toString('base64') },
    variants: [{ name: 'black', body: { palette, runs: Buffer.from(bytes).toString('base64') } }],
  }
}

async function runStreet(land, { cx = 700, cz = 4070, walks = [], roads = [], park = [], shocks = [], bodies = [], settled = [], livingThings = [], pushOutProps, across = false }, fn) {
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const sq = { walk: walks, roads, park, rail: [], heads: [] }
  const piousJson = mockCarJson('Kensho Pious', 'car', 47, 21, 16)

  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return Response.json({ life: { '500.0_4250.0': { path: 'sq.json' } } })
    if (s.endsWith('life/sq.json')) return Response.json(sq)
    if (s.endsWith('cars/index.json')) return Response.json({ cars: [{ id: 'pious', kind: 'car' }] })
    if (s.endsWith('cars/pious.json')) return Response.json(piousJson)
    return new Response('{}', { status: 404 })
  }

  let clockSec = 1000
  const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [23, 8, 10], size: [47, 16, 21], faces: new Uint32Array(0), cells: 100 }, destroy() {} }), refit() {} }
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
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10))
    // (The street a player looks along is kept clear close before them (#2504), and these streets end 35 m off.)
    if (across) { view.forward = [0, 0, 1]; view.right = [-1, 0, 0] }
    let simSec = 0
    const stepFolk = (dt = 1 / 60) => {
      simSec += dt
      clockSec += dt
      return st.folk(view, simSec)
    }
    const stepTraffic = (dt = 1 / 60) => {
      simSec += dt
      clockSec += dt
      st.frame(dt, view, { moving: false })
      return st.snapshot(cx, cz, 500)
    }
    await fn({ st, view, fy, stepFolk, stepTraffic, getClock: () => clockSec, getSimSec: () => simSec })
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// ── 1. #1132: Bounded, damped on-foot bump pushback (no pinball chain reactions) ─
console.log('1. #1132: On-foot fixture/object/NPC bump separation is bounded and does not trigger pinball chain reactions')
{
  const origDoc = globalThis.document
  const origMM = globalThis.matchMedia
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = {
    createElement: () => ({ id: '', hidden: true, style: {}, append() {}, remove() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } }),
    head: { append() {} },
    body: { append() {} },
    documentElement: { classList: { contains: () => false }, dataset: {} },
  }
  try {
    // 1A. Person footPushOut against a static fixture/car: impulse must be heavily damped (<= 12 cells/s, no struck reel).
    const kicks = []
    const folkFrom = []
    const pose = { x: 70, y: 5, z: 407, yaw: 0, pitch: 0 }
    let heldW = true
    const me = person({
      pose,
      own: true,
      send(ask) {
        if (ask.kick) kicks.push(ask.kick.speed)
      },
      wake() {},
      land: { ground_at: () => 50, top_at: () => 6, world_kind: () => 0, feet_at: () => 51 },
      input: {
        held: (c) => (c === 'KeyW' ? heldW : false),
        stick: [0, 0],
        turn: () => [0, 0],
        always: () => () => {},
        push: () => () => {},
      },
      folk: { from: folkFrom },
      view: 'behind',
    })
    me.walk(true)
    me.heard({ figure: 1, bodies: 1, steps: 2 }, {
      figures: [{ id: 1, com: [2, 9, 2] }],
      moves: [{ id: 1, pos: [700, 60, 4070] }],
      live: [{ id: 1, frame: [0, 0, 0, 1], feet: 1, aloft: false }],
    })
    // Simulate walking into a store counter / parked car with 2.0 cells overlap.
    me.footPushOut = (_x, _y, _z, _r, out) => { out[0] = -2.0; out[1] = 0; out[2] = 0; return out }
    for (let f = 0; f < 10; f++) {
      me.frame(1 / 60)
    }
    const maxKickMag = kicks.reduce((m, s) => Math.max(m, Math.hypot(s[0], s[1], s[2])), 0)
    const sumKickMag = kicks.reduce((acc, s) => acc + Math.hypot(s[0], s[1], s[2]), 0)
    check(
      maxKickMag <= 12.5 && sumKickMag <= 25,
      `person footPushOut bump impulse is strictly damped (maxKick=${maxKickMag.toFixed(1)} <= 12.5, totalKick=${sumKickMag.toFixed(1)} <= 25 cells/s, kicks=${kicks.length})`,
    )
    // A small contact nudge via me.push (<= 12 cells/s) must NOT trigger violent struck reel pose.
    me.push([-10, 0, 0])
    const shown = folkFrom[0]?.({}, 1.0)?.[0]
    check(
      !shown?.struck,
      `gentle contact nudge does not trigger violent struck hit-reel pose (struck=${Boolean(shown?.struck)})`,
    )

    // 1B. Walk-in shop interior exposes zero-bounce geometric pushOutFoot and does not blast opts.pushPlayer at 22 cells/s/frame.
    const pushedVels = []
    const noopPiece = () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} })
    const place = { id: 'shop-1', name: 'Corner Market', category: 'grocery', brandId: 'x', x: 100, z: 100, nx: 0, nz: -1, widthM: 9, heightM: 10 }
    const shopLand = {
      ground_at: () => 50,
      top_at: () => 7,
      world_kind: (cx, cy, cz) => {
        const xm = cx / 10, zm = cz / 10
        return cy >= 50 && cy <= 150 && Math.abs(xm - 100) < 8 && zm > 100 && zm < 115 ? 8 : 0
      },
    }
    const walkIn = createWalkInManager({
      device: null,
      format: 'bgra8unorm',
      pieces: { add: noopPiece, refit() {} },
      hud: { cue: () => ({ remove() {} }), notice() {}, panel: () => ({ hidden: true, replaceChildren() {}, append() {} }) },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
      land: shopLand,
      lay: () => 1,
      shellRetained: () => true,
      blueprintFor: (p, q) => synthesizeInteriorBlueprint(p, q),
      pushPlayer: (vx, vz) => pushedVels.push(Math.hypot(vx, vz)),
    })
    const fit = walkIn.ensureShop(place, 1)
    check(Boolean(fit), 'walk-in shop hydrated cleanly for bump pushback test')
    check(typeof walkIn.pushOutFoot === 'function', 'walkInManager exposes pushOutFoot for zero-bounce slide collision')
    if (fit) {
      // Enter the shop first so currentBlueprint / indoorMapState reflects the fitted room coordinates, then overlap a solid counter/shelf!
      const [enterXCells, , enterZCells] = walkInLocalToWorld(fit, fit.doorLocalX, 0.1, 1.0)
      walkIn.frame(1 / 60, { x: enterXCells / 10, y: fit.floorYCells / 10 + 0.1, z: enterZCells / 10, yaw: 0, onFoot: true, driving: false }, [place])
      const mapState = walkIn.indoorMapState()
      const firstFix = mapState?.fixtures?.[0]
      check(Boolean(firstFix), 'walk-in shop has solid fixtures in fitted room')
      const lx = firstFix ? firstFix.x : fit.widthM * 0.5
      const lz = firstFix ? firstFix.z : fit.depthM * 0.5
      const [worldXCells, , worldZCells] = walkInLocalToWorld(fit, lx, 0.1, lz)
      const worldX = worldXCells / 10, worldZ = worldZCells / 10
      const pOut = typeof walkIn.pushOutFoot === 'function' ? walkIn.pushOutFoot(worldXCells, fit.floorYCells + 1, worldZCells, 3.0, [0, 0, 0]) : null
      check(
        Boolean(pOut && Math.hypot(pOut[0], pOut[2]) > 0.1 && Math.hypot(pOut[0], pOut[2]) < 25),
        `walkIn.pushOutFoot resolves fixture overlap smoothly (${pOut ? Math.hypot(pOut[0], pOut[2]).toFixed(2) : 'null'} cells)`,
      )
      // Run 6 consecutive frames overlapping the fixture and verify pushPlayer does NOT fire repeated 22 cells/s pinball kicks.
      for (let f = 0; f < 6; f++) {
        walkIn.frame(1 / 60, { x: worldX, y: fit.floorYCells / 10 + 0.1, z: worldZ, yaw: 0, onFoot: true, driving: false }, [place])
      }
      const maxShopPush = pushedVels.reduce((m, v) => Math.max(m, v), 0)
      const totalShopPush = pushedVels.reduce((a, b) => a + b, 0)
      check(
        maxShopPush <= 8 && totalShopPush <= 12,
        `walk-in shop counter contact never fires 22 cells/s per-frame pinball kicks (max=${maxShopPush.toFixed(1)}, sum=${totalShopPush.toFixed(1)}, count=${pushedVels.length})`,
      )
    }
  } finally {
    globalThis.document = origDoc
    globalThis.matchMedia = origMM
  }

  // 1C. Player-to-NPC separation in street.ts must not teleport/blast NPCs 24 cells away in 1 frame.
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([500 + k * 2, 501 + k * 2, 0, 100, cx - 180, cz + k * 3, cx + 180, cz + k * 3])
  const bodies = []
  await runStreet(core, { cx, cz, walks, bodies }, async ({ stepFolk }) => {
    let list = []
    for (let f = 0; f < 5; f++) list = stepFolk(1 / 60)
    const target = list.find((p) => p.lod === 1 && (p.walking ?? 0) > 0.5)
    check(Boolean(target), 'found Ring-1 walker for player-NPC bump test')
    if (target) {
      const prevX = target.at[0], prevZ = target.at[2]
      // Player approaches to 9 cells (~0.9 m) beside the NPC — natural passing distance, no 24-cell teleport blast!
      bodies.push([prevX, fy, prevZ + 9.0])
      let maxJump = 0
      let prev = [prevX, prevZ]
      for (let f = 0; f < 10; f++) {
        list = stepFolk(1 / 60)
        const cur = list.find((p) => p.seed === target.seed)
        if (cur) {
          const jump = Math.hypot(cur.at[0] - prev[0], cur.at[2] - prev[1])
          if (jump > maxJump) maxJump = jump
          prev = [cur.at[0], cur.at[2]]
        }
      }
      check(
        maxJump < 3.0,
        `player approaching within 0.9 m does not teleport/blast NPC away (maxSingleFrameJump=${maxJump.toFixed(2)} < 3.0 cells)`,
      )
    }
  })
}

// ── 2. #1133 & #1134: Sidewalk obstacle (low fire-escape overhang + parked car) navigation & solid collision ─
console.log('2. #1133 & #1134: Pedestrians steer around low overhang + parked car without getting stuck or clipping through')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)

  // Build exact Video 2 geometry on the sidewalk along z = cz:
  // - Building wall on +Z side (z = cz + 8 .. cz + 14, full height y = fy .. fy + 30)
  // - Low fire-escape overhang sticking out from wall into the sidewalk (x = cx - 4 .. cx + 10, z = cz - 3 .. cz + 8,
  //   UNDERSIDE at y = fy + 13 .. fy + 18 — open air below at y + 0..12 so a naive y+6 check misses it!)
  // - Parked car on -Z kerb side at (x = cx + 2, z = cz - 14), oriented along X (halfL=23.5, halfW=10.5 -> spans z = cz - 24.5 .. cz - 3.5)
  // Together, the fire escape (z >= cz - 3) and parked car (z <= cz - 3.5) block the straight sidewalk, while
  // stepping out around the -Z side of the parked car (z < cz - 27) is completely open!
  const runs = []
  // Building wall on +Z side
  for (let y = fy; y < fy + 30; y++) {
    for (let z = cz + 8; z <= cz + 14; z++) runs.push([cx - 120, cx + 120, y, z, 8])
  }
  // Low fire-escape overhang (solid at chest/head height y = fy + 13 .. fy + 19, air below!)
  for (let y = fy + 13; y <= fy + 19; y++) {
    for (let z = cz - 3; z <= cz + 8; z++) runs.push([cx - 4, cx + 10, y, z, 8])
  }
  applyRuns(core, runs)
  core.nav_bake_area(cx, cz, 4, 64)

  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([600 + k * 2, 601 + k * 2, 0, 100, cx - 180, cz + k * 1.5, cx + 180, cz + k * 1.5])
  // Stationary parked car beside the overhang (livingThings static vehicle in ORCA + OBB)
  const carX = cx + 2, carZ = cz - 15
  const livingThings = [{
    alive: true,
    controls: 'drive',
    size: [47, 16, 21],
    state: { speed: 0, go: 0 },
    _where: { at: [carX, fy + 8, carZ], front: [1, 0, 0], size: [47, 16, 21] },
  }]

  await runStreet(core, { cx, cz, walks, livingThings }, async ({ stepFolk }) => {
    let list = []
    for (let f = 0; f < 5; f++) list = stepFolk(1 / 30)
    // Find a Ring-1 walker approaching the obstacle from either side (within 80 cells of cx).
    const candidates = list.filter((p) => p.lod === 1 && (p.walking ?? 0) > 0.5 && Math.abs(p.at[0] - cx) < 110)
    // Track ALL Ring-1 walkers for 22 seconds at 30 Hz.
    const startX = new Map()
    const crossedIds = new Set()
    let overhangClips = 0
    let carClips = 0
    let wallClips = 0
    const dt = 1 / 30

    for (let f = 0; f < Math.round(22 / dt); f++) {
      list = stepFolk(dt)
      for (const p of list) {
        if (p.lod !== 1 || (p.down ?? 0) > 0.3) continue
        const [px, py, pz] = p.at
        if (!startX.has(p.seed)) startX.set(p.seed, px)
        const sx = startX.get(p.seed)
        // Did walker successfully route past the obstacle zone (x in [cx-4, cx+10])?
        if ((sx < cx - 10 && px > cx + 20) || (sx > cx + 16 && px < cx - 14)) {
          crossedIds.add(p.seed)
        }
        // #1134 Check 1: Did walker clip into the low fire-escape overhang (x in [cx-4, cx+10], z in [cz-3, cz+8])?
        if (px >= cx - 3.5 && px <= cx + 9.5 && pz >= cz - 2.5 && pz <= cz + 7.5 && Math.abs(py - fy) < 10) {
          overhangClips++
        }
        // #1134 Check 2: Did walker clip into the parked car OBB (cx+2 ± 23.5, cz-15 ± 10.5)?
        if (Math.abs(px - carX) < 22.0 && Math.abs(pz - carZ) < 9.5 && Math.abs(py - fy) < 12) {
          carClips++
        }
        // #1134 Check 3: Did walker clip into the building wall (z in [cz + 8, cz + 14])?
        if (pz >= cz + 7.5 && pz <= cz + 14.5 && px >= cx - 118 && px <= cx + 118 && Math.abs(py - fy) < 12) {
          wallClips++
        }
      }
    }

    check(candidates.length >= 1, `spawned ${candidates.length} Ring-1 walker(s) approaching sidewalk obstacle`)
    check(
      overhangClips === 0 && carClips === 0 && wallClips === 0,
      `#1134: 0 solid obstacle clips over 22s (overhang=${overhangClips}, car=${carClips}, wall=${wallClips})`,
    )
    check(
      crossedIds.size >= 1,
      `#1133: pedestrian(s) navigated cleanly around overhang + parked car instead of getting stuck (crossed=${crossedIds.size})`,
    )
  })
}

// ── 3. #1134: Sustained push against a fully sealed solid barrier never tunnels ─
console.log('3. #1134: Sustained push against a solid thin wall barrier never clips or tunnels through')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  // Build a thin 2-cell solid wall spanning z = cz - 140 .. cz + 140 across x = cx .. cx + 1 (height fy..fy+24)
  // AND a low fire-escape overhang (solid only at y = fy + 14..18) across x = cx - 24 .. cx - 22 so walkers pushing
  // directly into either barrier cannot tunnel or clip through even under 18s of sustained push.
  const runs = []
  for (let y = fy; y < fy + 24; y++) {
    for (let z = cz - 140; z <= cz + 140; z++) runs.push([cx, cx + 2, y, z, 8])
  }
  for (let y = fy + 14; y <= fy + 18; y++) {
    for (let z = cz - 140; z <= cz + 140; z++) runs.push([cx - 24, cx - 22, y, z, 8])
  }
  applyRuns(core, runs)
  core.nav_bake_area(cx, cz, 5, 64)

  const walks = []
  for (let k = -2; k <= 2; k++) walks.push([700 + k * 2, 701 + k * 2, 0, 100, cx - 180, cz + k * 2, cx + 180, cz + k * 2])
  await runStreet(core, { cx, cz, walks }, async ({ stepFolk }) => {
    const prevXOf = new Map()
    let wallTunnels = 0
    let insideWall = 0
    const dt = 1 / 30
    for (let f = 0; f < Math.round(18 / dt); f++) {
      const list = stepFolk(dt)
      for (const p of list) {
        if (p.lod !== 1 || (p.down ?? 0) > 0.3) continue
        const [px, _py, pz] = p.at
        if (Math.abs(pz - cz) > 135) { prevXOf.set(p.seed, px); continue }
        if ((px >= cx - 0.8 && px <= cx + 2.8) || (px >= cx - 24.8 && px <= cx - 21.2)) insideWall++
        const prevX = prevXOf.get(p.seed)
        if (prevX !== undefined) {
          // Direct crossing across the full-height thin wall `[cx, cx+2]` or low overhang `[cx-24, cx-22]` within its Z span.
          if ((prevX < cx && px > cx + 2) || (prevX > cx + 2 && px < cx)) wallTunnels++
          if ((prevX < cx - 24 && px > cx - 22) || (prevX > cx - 22 && px < cx - 24)) wallTunnels++
        }
        prevXOf.set(p.seed, px)
      }
    }
    check(
      wallTunnels === 0 && insideWall === 0,
      `0 wall/overhang penetrations or tunnels under 18s sustained push (tunnels=${wallTunnels}, insideWall=${insideWall})`,
    )
  })
}

// ── 4. #1177: Smooth lateral avoidance (Kensho Pious traffic car + pedestrians) ─
console.log('4. #1177: Traffic cars (Kensho Pious) and pedestrians steer smoothly without sideways phase-shift/strafing')
{
  // 4A. Unit check on stepLateralShift acceleration smoothing: must not jump 0 -> 18 cells/s in a single 1/60s frame,
  // and must smoothly decelerate (not abruptly snap) when maxRateCellsPerSec drops while already moving!
  const step1 = stepLateralShift(0, -33, 1 / 60, 18, 0)
  const step2 = stepLateralShift(step1.value, -33, 1 / 60, 18, step1.vel)
  const latAccel1 = Math.abs(step1.vel - 0) / (1 / 60)
  check(
    Math.abs(step1.vel) <= 2.5 && latAccel1 <= 150,
    `stepLateralShift ramps lateral velocity smoothly from rest (frame1 vel=${step1.vel.toFixed(2)} cells/s, accel=${latAccel1.toFixed(1)} cells/s^2, frame2 vel=${step2.vel.toFixed(2)})`,
  )
  const decelDrop = stepLateralShift(10, 33, 1 / 60, 2, 18, 26)
  const decelZero = stepLateralShift(10, 33, 1 / 60, 0, 18, 26)
  check(
    Math.abs(decelDrop.vel - 18) <= 26 / 60 + 1e-4 && decelDrop.vel > 17 && Math.abs(decelZero.vel - 18) <= 26 / 60 + 1e-4,
    `stepLateralShift honors acceleration limit when rate cap drops (dropVel=${decelDrop.vel.toFixed(3)}, zeroCapVel=${decelZero.vel.toFixed(3)})`,
  )

  // 4B. Live street() simulation: Kensho Pious approaching a stopped/parked car in its lane must NOT crab-strafe sideways at v ~ 0!
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  // Two-way straight corridor with loop return so traffic spawns and overtakes the stopped blocker cleanly.
  const roads = [
    [100, 1, 2, 1, 0x30, [100, 3], 0, cx - 350, cz, cx + 350, cz],
    [100, 2, 3, 1, 0x30, [200, 4], 0, cx + 350, cz, cx + 700, cz],
    [200, 3, 4, 1, 0x30, [300, 1], 0, cx + 700, cz, cx + 700, cz + 300],
    [300, 4, 1, 1, 0x30, [100, 2], 0, cx + 700, cz + 300, cx - 350, cz],
  ]
  // Put a stopped living car directly in the +X lane (two-way 1-lane offset = +16.5 in +Z) at x = cx + 80
  const blocker = {
    alive: true,
    controls: 'drive',
    size: [47, 16, 21],
    state: { speed: 0, go: 0 },
    _where: { at: [cx + 80, fy + 8, cz + 16.5], front: [1, 0, 0], size: [47, 16, 21] },
  }
  await runStreet(core, { cx, cz, roads, livingThings: [blocker], across: true }, async ({ st, view, stepTraffic }) => {
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))
    const prevByCar = new Map()
    const winByCar = new Map()
    let maxCrabRatio = 0
    let worstCrabDetail = ''
    let maxYawJump = 0
    let overtakeObserved = false
    let carsSeen = 0
    const dt = 1 / 30
    for (let f = 0; f < Math.round(18 / dt); f++) {
      const snap = stepTraffic(dt)
      for (const c of snap) {
        if (c.kind !== 'traffic') continue
        carsSeen++
        const onStraightCorridor = c.road === '100/1/2' && c.x > cx - 220 && c.x < cx + 220
        const prev = prevByCar.get(c.id)
        if (prev && onStraightCorridor && prev.road === '100/1/2') {
          let dYaw = c.heading - prev.heading
          while (dYaw > Math.PI) dYaw -= Math.PI * 2
          while (dYaw < -Math.PI) dYaw += Math.PI * 2
          if (Math.abs(dYaw) > maxYawJump) maxYawJump = Math.abs(dYaw)
        }
        // Evaluate Ackermann lateral/forward displacement ratio over a >= 0.8-cell motion window on the straight corridor
        // (avoids 0.1-cell snapshot rounding noise while catching any standstill sideways crab-strafing).
        if (onStraightCorridor) {
          const win = winByCar.get(c.id)
          if (!win) {
            winByCar.set(c.id, { x: c.x, z: c.z, heading: c.heading })
          } else {
            const dx = c.x - win.x, dz = c.z - win.z
            const move = Math.hypot(dx, dz)
            if (move >= 0.8) {
              const hx = Math.cos(win.heading), hz = Math.sin(win.heading)
              const fwdDisp = Math.abs(dx * hx + dz * hz)
              const latDisp = Math.abs(dx * (-hz) + dz * hx)
              if (latDisp > 0.15) overtakeObserved = true
              if (latDisp > 0.15) {
                const ratio = latDisp / Math.max(0.05, fwdDisp)
                if (ratio > maxCrabRatio) {
                  maxCrabRatio = ratio
                  worstCrabDetail = `lat=${latDisp.toFixed(2)} fwd=${fwdDisp.toFixed(2)} v=${c.v.toFixed(1)}`
                }
              }
              winByCar.set(c.id, { x: c.x, z: c.z, heading: c.heading })
            }
          }
        } else {
          winByCar.delete(c.id)
        }
        prevByCar.set(c.id, { x: c.x, z: c.z, heading: c.heading, v: c.v, road: c.road })
      }
    }
    check(
      overtakeObserved && maxCrabRatio <= 0.65,
      `Kensho Pious traffic avoidance overtakes smoothly without crab-strafing sideways at standstill (carsSeen=${carsSeen}, overtakeSeen=${overtakeObserved}, max lat/fwd=${maxCrabRatio.toFixed(2)} <= 0.65${worstCrabDetail ? ` [${worstCrabDetail}]` : ''})`,
    )
    check(
      overtakeObserved && maxYawJump < 0.15,
      `traffic car heading turns smoothly into avoidance curve without snapping (maxYawJump=${maxYawJump.toFixed(3)} rad < 0.15)`,
    )
  })

  // 4C. Pedestrian obstacle avoidance smoothness: lateral acceleration & facing yaw align smoothly without sideways strafe snaps.
  const corePed = await freshCore()
  const fyPed = corePed.feet_at(cx, cz)
  const pillarRuns = []
  for (let y = fyPed; y < fyPed + 24; y++) {
    for (let z = cz - 4; z <= cz + 4; z++) pillarRuns.push([cx - 4, cx + 4, y, z, 8])
  }
  applyRuns(corePed, pillarRuns)
  corePed.nav_bake_area(cx, cz, 4, 64)
  const walksPed = [[800, 801, 0, 100, cx - 180, cz, cx + 180, cz]]
  await runStreet(corePed, { cx, cz, walks: walksPed }, async ({ stepFolk }) => {
    const prevPed = new Map()
    let maxYawMismatchWhileDetouring = 0
    let maxSingleFrameLatJump = 0
    let detourSamples = 0
    const dt = 1 / 60
    for (let f = 0; f < Math.round(14 / dt); f++) {
      const list = stepFolk(dt)
      for (const p of list) {
        if (p.lod !== 1 || (p.down ?? 0) > 0.3) continue
        const prev = prevPed.get(p.seed)
        if (prev) {
          const dx = p.at[0] - prev.x, dz = p.at[2] - prev.z
          const spd = Math.hypot(dx, dz) / dt
          if (prev.vx !== undefined) {
            const dv = Math.hypot(dx / dt - prev.vx, dz / dt - prev.vz)
            // Ignore zero-velocity pauses; check smoothness of active lateral steering.
            if (spd > 4 && prev.spd > 4 && dv > maxSingleFrameLatJump) maxSingleFrameLatJump = dv
          }
          // When walking actively around an obstacle (|dz/dt| > 4), body yaw must steer toward travel direction (not face dead ahead while crab-strafing).
          if (spd > 6 && Math.abs(dz / dt) > 4.5) {
            detourSamples++
            const travelYaw = Math.atan2(dx, -dz)
            let diff = travelYaw - p.yaw
            while (diff > Math.PI) diff -= Math.PI * 2
            while (diff < -Math.PI) diff += Math.PI * 2
            if (Math.abs(diff) > maxYawMismatchWhileDetouring) maxYawMismatchWhileDetouring = Math.abs(diff)
          }
          prevPed.set(p.seed, { x: p.at[0], z: p.at[2], vx: dx / dt, vz: dz / dt, spd })
        } else {
          prevPed.set(p.seed, { x: p.at[0], z: p.at[2], spd: 0 })
        }
      }
    }
    check(
      detourSamples >= 5 && maxYawMismatchWhileDetouring < 0.65,
      `pedestrian body yaw turns smoothly to match avoidance travel direction (detourSamples=${detourSamples}, maxMismatch=${maxYawMismatchWhileDetouring.toFixed(2)} rad < 0.65)`,
    )
    check(
      maxSingleFrameLatJump < 16,
      `pedestrian avoidance has no abrupt single-frame velocity phase-shift (maxDeltaV=${maxSingleFrameLatJump.toFixed(2)} < 16 cells/s)`,
    )
  })
}

// ── 5. Review regressions: walker depenetration from stopped car & close-stop traffic bypass ──
console.log('5. Review regressions: embedded walker exits stopped car OBB, and close-stopped cars bypass without deadlock')
{
  // 5A. Walker already overlapped by a stopped car OBB (e.g. slow car stopped over them) must step outward cleanly
  // without remaining permanently trapped inside the car or clipping into a nearby wall.
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)
  // Put a building wall along +Z side at z = cz + 14..20 so only the -Z side (or front/back) is open if pinned near wall.
  const wallRuns = []
  for (let y = fy; y < fy + 24; y++) {
    for (let z = cz + 14; z <= cz + 20; z++) wallRuns.push([cx - 120, cx + 120, y, z, 8])
  }
  applyRuns(core, wallRuns)
  core.nav_bake_area(cx, cz, 4, 64)
  const walks = [[900, 901, 0, 100, cx - 180, cz, cx + 180, cz]]
  const livingThings = []
  await runStreet(core, { cx, cz, walks, livingThings }, async ({ stepFolk }) => {
    let list = []
    for (let f = 0; f < 5; f++) list = stepFolk(1 / 30)
    const target = list.find((p) => p.lod === 1 && (p.down ?? 0) < 0.3)
    check(Boolean(target), 'spawned Ring-1 walker for embedded-car depenetration test')
    if (target) {
      // Stop a car directly over the walker's current position (slightly offset so it covers them inside the OBB).
      const carX = target.at[0], carZ = target.at[2] + 2
      livingThings.push({
        alive: true,
        controls: 'drive',
        size: [47, 16, 21],
        state: { speed: 0, go: 0 },
        _where: { at: [carX, fy + 8, carZ], front: [1, 0, 0], size: [47, 16, 21] },
      })
      let cleared = false
      let hitWall = false
      let finalDx = 0, finalDz = 0
      for (let f = 0; f < 20; f++) {
        list = stepFolk(1 / 30)
        const cur = list.find((p) => p.seed === target.seed)
        if (!cur) continue
        finalDx = Math.abs(cur.at[0] - carX)
        finalDz = Math.abs(cur.at[2] - carZ)
        if (cur.at[2] >= cz + 13.5 && cur.at[2] <= cz + 20.5) hitWall = true
        if (finalDx >= 23.5 + 2.5 || finalDz >= 10.5 + 2.5) {
          cleared = true
          break
        }
      }
      check(
        cleared && !hitWall,
        `walker already overlapped by a stopped car exits outward cleanly without hitting wall (cleared=${cleared}, hitWall=${hitWall}, finalDx=${finalDx.toFixed(1)}, finalDz=${finalDz.toFixed(1)})`,
      )
    }
  })

  // 5B. Close-stop single-lane overtake: traffic car stopped only 4 cells bumper-to-bumper behind a stopped living
  // vehicle must still initiate a smooth controlled pull-out bypass and pass without deadlocking at v == 0.
  const core1L = await freshCore()
  const fy1L = core1L.feet_at(cx, cz)
  const roads1L = [
    [110, 1, 2, 1, 0x30, [110, 3], 0, cx - 350, cz, cx + 350, cz],
    [110, 2, 3, 1, 0x30, [210, 4], 0, cx + 350, cz, cx + 700, cz],
    [210, 3, 4, 1, 0x30, [310, 1], 0, cx + 700, cz, cx + 700, cz + 300],
    [310, 4, 1, 1, 0x30, [110, 2], 0, cx + 700, cz + 300, cx - 350, cz],
  ]
  const living1L = []
  await runStreet(core1L, { cx, cz, roads: roads1L, livingThings: living1L, across: true }, async ({ st, view, stepTraffic }) => {
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))
    let placed = false
    let trackedId = -1
    let blockerX = 0
    let sawFullStopClose = false
    let passedBlocker = false
    let maxLatStep = 0
    let prevZ = null
    const dt = 1 / 30
    for (let f = 0; f < Math.round(24 / dt); f++) {
      const snap = stepTraffic(dt)
      if (!placed) {
        const cand = snap.find((c) => c.kind === 'traffic' && c.road === '110/1/2' && c.x > cx - 180 && c.x < cx + 80)
        if (cand) {
          // Drop a stopped blocker right in front of the car (4 cells bumper-to-bumper: halfL 23.5 + 23.5 + 4 = 51 cells ahead).
          blockerX = cand.x + 51
          living1L.push({
            alive: true,
            controls: 'drive',
            size: [47, 16, 21],
            state: { speed: 0, go: 0 },
            _where: { at: [blockerX, fy1L + 8, cand.z], front: [1, 0, 0], size: [47, 16, 21] },
          })
          trackedId = cand.id
          prevZ = cand.z
          placed = true
        }
      } else {
        const cur = snap.find((c) => c.id === trackedId)
        if (cur) {
          const bumperGap = (blockerX - 23.5) - (cur.x + 23.5)
          if (cur.v < 0.5 && bumperGap <= 5.5 && bumperGap >= -1) sawFullStopClose = true
          if (prevZ !== null) {
            const dz = Math.abs(cur.z - prevZ)
            if (dz > maxLatStep) maxLatStep = dz
          }
          prevZ = cur.z
          if (cur.x > blockerX + 35) {
            passedBlocker = true
            break
          }
        }
      }
    }
    check(placed && sawFullStopClose, `1-lane car came to a close stop behind blocker (placed=${placed}, sawFullStopClose=${sawFullStopClose})`)
    check(
      passedBlocker && maxLatStep < 1.2,
      `1-lane car stopped 4 cells behind blocker initiates smooth bypass and passes without deadlocking (passed=${passedBlocker}, maxLatStep=${maxLatStep.toFixed(2)} < 1.2 cells/frame)`,
    )
  })

  // 5C. Close-stop multi-lane lane change: traffic car stopped 4 cells bumper-to-bumper behind a stopped blocker on a
  // 2-lane one-way road must smoothly change lanes and pass without deadlocking at v == 0.
  const core2L = await freshCore()
  const fy2L = core2L.feet_at(cx, cz)
  // flags = 0x31 (bit 0 = one-way), lanes = 2
  const roads2L = [
    [120, 1, 2, 2, 0x31, [120, 3], 0, cx - 350, cz, cx + 350, cz],
    [120, 2, 3, 2, 0x31, [220, 4], 0, cx + 350, cz, cx + 700, cz],
    [220, 3, 4, 2, 0x31, [320, 1], 0, cx + 700, cz, cx + 700, cz + 300],
    [320, 4, 1, 2, 0x31, [120, 2], 0, cx + 700, cz + 300, cx - 350, cz],
  ]
  const living2L = []
  await runStreet(core2L, { cx, cz, roads: roads2L, livingThings: living2L, across: true }, async ({ st, view, stepTraffic }) => {
    st.frame(0.05, view)
    await new Promise((r) => setTimeout(r, 30))
    let placed = false
    let trackedId = -1
    let blockerX = 0
    let startZ = 0
    let sawFullStopClose = false
    let passedBlocker = false
    let shiftedLane = false
    let maxLatStep = 0
    let prevZ = null
    const dt = 1 / 30
    for (let f = 0; f < Math.round(24 / dt); f++) {
      const snap = stepTraffic(dt)
      if (!placed) {
        const cand = snap.find((c) => c.kind === 'traffic' && c.road === '120/1/2' && c.x > cx - 180 && c.x < cx + 80)
        if (cand) {
          blockerX = cand.x + 51
          startZ = cand.z
          living2L.push({
            alive: true,
            controls: 'drive',
            size: [47, 16, 21],
            state: { speed: 0, go: 0 },
            _where: { at: [blockerX, fy2L + 8, cand.z], front: [1, 0, 0], size: [47, 16, 21] },
          })
          trackedId = cand.id
          prevZ = cand.z
          placed = true
        }
      } else {
        const cur = snap.find((c) => c.id === trackedId)
        if (cur) {
          const bumperGap = (blockerX - 23.5) - (cur.x + 23.5)
          if (cur.v < 0.5 && bumperGap <= 5.5 && bumperGap >= -1) sawFullStopClose = true
          if (prevZ !== null) {
            const dz = Math.abs(cur.z - prevZ)
            if (dz > maxLatStep) maxLatStep = dz
          }
          prevZ = cur.z
          if (Math.abs(cur.z - startZ) > 18) shiftedLane = true
          if (cur.x > blockerX + 35) {
            passedBlocker = true
            break
          }
        }
      }
    }
    check(placed && sawFullStopClose, `2-lane car came to a close stop behind blocker (placed=${placed}, sawFullStopClose=${sawFullStopClose})`)
    check(
      shiftedLane && passedBlocker && maxLatStep < 1.2,
      `2-lane car stopped 4 cells behind blocker smoothly changes lanes and passes without deadlocking (shiftedLane=${shiftedLane}, passed=${passedBlocker}, maxLatStep=${maxLatStep.toFixed(2)} < 1.2 cells/frame)`,
    )
  })
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nnpc-avoid-physics: ok')
