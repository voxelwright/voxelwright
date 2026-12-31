// Regression check for #1296 (Engine fire and smoke detach from damaged car onto the street).
// Proves headlessly that:
//   1. Mesh-only hero/HSK1 vehicles stay anchored inside the engine bay at bonnet height across all four front axes
//      (never floating to roof-top `size[1]` at the outer nose tip).
//   2. Driving, turning, 720° spinning, sliding, and SF hill pitch/roll keep the resolved vent locked to the exact
//      same vehicle-local engine bay point on every frame, with `resolveEngineOut` tracking the horizontal nose.
//   3. Stale `piece.pos`, `piece.cell` scale transitions, in-place `born.size`/`born.com` mutations, unnormalized
//      quaternions, and non-finite coordinates never detach fire/smoke onto the asphalt behind the car.
//   4. Crash-grid updates shift the vent inward with crushed metal, and `reframeVehicle` / `clearVehicle` /
//      `repairVehicle` invalidate stale grids and clear torn `piece.opening` immediately.
//   5. `createLivingWiring` wires `fx.engine` and `dropped(id)` cleanly through driving, garage suppression, repair,
//      and removal without leaking detached emitters.
//   6. `billows.ts` `FlameSiteRegistry` updates refreshed world buckets in place, expires and rewinds them, and
//      stays within its site cap.
//   7. The real `puffs()` particles of a burning car at 10 and 20 m/s, turning and stopping dead, read back from the
//      instance buffer the GPU draws: nothing that glows is ever left behind on the street, while cold smoke trails.
//   8. A struck car's steam clears before it reaches the camera behind it, stands whole over the bonnet, and settles
//      to a wisp some seconds after the hit (#2504).
//
//   node games/voxels-world/test/engine-fire-attach.mjs
import assert from 'node:assert/strict'
import { FlameSiteRegistry } from '../../../engine/page/billows.ts'
import {
  crashGridShown,
  crashPointCpu,
  engineLevel,
  sampleCrashGrid,
  showCrashGrid,
  VehicleDeformation,
} from '../../../engine/page/crash-field.ts'
import { createLivingWiring } from '../places/sf/main/living-wiring.ts'
import { puffs } from '../../../engine/page/puffs.ts'
import { createSteam } from '../../../kits/vehicles/living/steam.ts'
import { resolveEngineOut, resolveEngineVent } from '../../../engine/page/vent-face.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const turned = (q, v) => {
  const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1
  const x = q[0] / n, y = q[1] / n, z = q[2] / n, w = q[3] / n
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}
const invTurned = (q, v) => turned([-q[0], -q[1], -q[2], q[3]], v)
const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
]
/** Y is up: yaw turns about Y, then pitch about the car's Z (its side, for a +X front), then roll about its X. */
const eulerQuat = (yaw, pitch, roll) => qmul(
  qmul([0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], [0, 0, Math.sin(pitch / 2), Math.cos(pitch / 2)]),
  [Math.sin(roll / 2), 0, 0, Math.cos(roll / 2)],
)
assert.ok(Math.hypot(...turned(eulerQuat(Math.PI / 2, 0, 0), [1, 0, 0]).map((v, i) => v - [0, 0, -1][i])) < 1e-9, 'a quarter turn of yaw heads along -Z')
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/** Encode a small float as IEEE 754 binary16 for synthetic CrashGridShown tests. */
function f32ToF16(val) {
  if (val === 0) return 0
  const sign = val < 0 ? 0x8000 : 0
  const abs = Math.abs(val)
  const exp = Math.floor(Math.log2(abs))
  const e = exp + 15
  if (e <= 0) return sign
  if (e >= 31) return sign | 0x7c00
  const mant = Math.round((abs / (2 ** exp) - 1) * 1024)
  return sign | (e << 10) | (mant & 0x3ff)
}

function makeSyntheticCrashBuild(dims, texel, dx, dy, dz) {
  const [nx, ny, nz] = dims
  const view = new Uint16Array(nx * ny * nz * 4)
  const hx = f32ToF16(dx), hy = f32ToF16(dy), hz = f32ToF16(dz), hs = f32ToF16(0.8)
  for (let i = 0; i < view.length; i += 4) {
    view[i] = hx; view[i + 1] = hy; view[i + 2] = hz; view[i + 3] = hs
  }
  return { dims, texel, view, rig: null }
}

function makeVehicleFrame(thingSize, front, wLow, wSize, per, bodyPos, rot) {
  const bodyCom = [thingSize[0] * 0.5, thingSize[1] * 0.38, thingSize[2] * 0.5]
  const placeOf = (p) => {
    const v = turned(rot, [p[0] - bodyCom[0], p[1] - bodyCom[1], p[2] - bodyCom[2]])
    return [bodyPos[0] + v[0], bodyPos[1] + v[1], bodyPos[2] + v[2]]
  }
  const f = FRONTS[front], half = (front < 2 ? thingSize[0] : thingSize[2]) * 0.5
  const bonnet = placeOf([
    thingSize[0] * 0.5 + f[0] * half * 0.82,
    thingSize[1] * 0.52,
    thingSize[2] * 0.5 + f[2] * half * 0.82,
  ])
  const piecePos = placeOf(wLow)
  return { placeOf, bonnet, piecePos, f, half }
}

/** Inert `createLivingWiring` dependencies; a test overrides the ones it watches. */
function wiringDeps() {
  return {
    query: new URLSearchParams(),
    core: { world_kind: () => 0, ground_at: () => 0, top_at: () => 0, world_under: () => 0 },
    mover: { postMessage() {} },
    far: null,
    controls: {},
    over: {},
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    march: { rain: 0, day: 1 },
    getMe: () => ({ on: false, id: 0, feet: null, walk() {} }),
    moving: new Map(),
    wheelsOff: new Map(),
    lookFaces: new WeakMap(),
    smoothing: new Map(),
    smoothen() {},
    refitNow: false,
    falling: { add: () => ({}), refit() {} },
    smoke: {},
    debris: { spark() {}, dust() {}, burst() {} },
    roadTracks: { mark() {}, lift() {} },
    tireRubber: { lay() {}, lift() {} },
    racingMix: { crash() {} },
    hue: () => [0.5, 0.5, 0.5],
    wake() {},
    worldPace: () => 1,
    setDriveLens() {},
    setPlayerSiren() {},
    openRadioPicker() {},
    isBeforeGarageDoor: () => false,
    getMade: () => ({}),
    getStreetLife: () => null,
    getPolice: () => null,
    getGarages: () => null,
    getRacing: () => null,
    getPillars: () => null,
    getEars: () => null,
    living: () => ({}),
    stunts: () => ({}),
    thing: () => ({ id: 0, cells: 0, low: [0, 0, 0], size: [1, 1, 1], com: [0, 0, 0], faces: new Uint32Array(0) }),
    refitLook() {},
    rollsOnCarWheels: () => false,
    engineVent: () => { throw new Error('living-wiring should use resolveEngineVent, not stale puffs.engineVent') },
    engineVentRest: () => { throw new Error('living-wiring should use resolveEngineVent rest, not stale puffs.engineVentRest') },
    engineOut: () => { throw new Error('living-wiring should use resolveEngineOut') },
    introPlant: () => false,
  }
}

// 1. Mesh-only SF hero/HSK1 vehicles stay anchored inside the engine bay across all 4 front axes.
{
  const specs = [
    ['saloon(+x)', [47, 14, 21], 0, [0, -1, 0], [188, 60, 84], 4],
    ['hatch(-x)', [43, 15, 20], 1, [0, 0, 0], [170, 60, 80], 4],
    ['coupe(+z)', [20, 13, 45], 2, [0, 0, 0], [80, 52, 180], 4],
    ['suv(-z)', [22, 16, 47], 3, [0, -2, 0], [88, 72, 188], 4],
    ['van(+x)', [60, 26, 21], 0, [0, 0, 0], [240, 104, 82], 4],
  ]
  let maxErr = 0, maxDy = 0
  for (const [name, thingSize, front, wLow, wSize, per] of specs) {
    const rot = [0, Math.sin(0.62), 0, Math.cos(0.62)]
    const { placeOf, bonnet, piecePos, f, half } = makeVehicleFrame(thingSize, front, wLow, wSize, per, [516467, 405, 664023], rot)
    const dents = new VehicleDeformation()
    const hitLocal = [
      thingSize[0] * 0.5 + f[0] * half * 0.96,
      thingSize[1] * 0.45,
      thingSize[2] * 0.5 + f[2] * half * 0.96,
    ]
    const state = dents.recordImpact(1, { pos: piecePos, rot, cell: 1 / per, born: { com: [0, 0, 0], size: wSize }, front }, placeOf(hitLocal), turned(rot, f), 105, 9500)
    const piece = { pos: piecePos, rot, cell: 1 / per, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
    const resolved = resolveEngineVent(piece, bonnet)
    assert.ok(resolved, `${name} resolved`)
    const err = dist3(resolved.world, bonnet)
    const dy = Math.abs(resolved.world[1] - bonnet[1])
    if (err > maxErr) maxErr = err
    if (dy > maxDy) maxDy = dy
    check(err <= 3.0 && dy <= 1.0, `${name} mesh car vent stays inside engine bay (err=${err.toFixed(2)} cells, dy=${dy.toFixed(2)})`)
  }
  check(maxErr <= 3.0 && maxDy <= 1.0, `all 5 SF hero/HSK1 silhouettes stay off roof-top fallback (worst err=${maxErr.toFixed(2)} cells)`)
}

// 2. Driving, turning, 720° spinning, sliding, and SF hill pitch/roll keep the vent locked in vehicle-local space.
{
  const thingSize = [47, 14, 21], front = 0, wLow = [0, -1, 0], wSize = [188, 60, 84], per = 4
  const dents = new VehicleDeformation()
  const initRot = [0, 0, 0, 1]
  const f0 = makeVehicleFrame(thingSize, front, wLow, wSize, per, [516467, 405, 664023], initRot)
  // Off-center front-left impact to test lateral bias + rigid rotation.
  const hitLocal = [46, 6, 4]
  const state = dents.recordImpact(7, { pos: f0.piecePos, rot: initRot, cell: 1 / per, born: { com: [0, 0, 0], size: wSize }, front }, f0.placeOf(hitLocal), [1, 0, 0], 120, 12000)
  const piece = { pos: f0.piecePos, rot: initRot, cell: 1 / per, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const first = resolveEngineVent(piece, f0.bonnet)
  const localRef = invTurned(initRot, [first.world[0] - f0.piecePos[0], first.world[1] - f0.piecePos[1], first.world[2] - f0.piecePos[2]])

  let maxLocalDrift = 0, maxOutErr = 0, maxBonnetDist = 0, missingOut = 0
  for (let step = 0; step < 120; step++) {
    const t = step / 60
    const yaw = t * Math.PI * 2 // 720° spin over 2 s
    const pitch = Math.sin(t * 2.1) * 0.28 // SF steep hill grade
    const roll = Math.cos(t * 3.4) * 0.18 // hard lateral slide/body roll
    const rot = eulerQuat(yaw, pitch, roll)
    const bodyPos = [
      516467 + t * 240 + Math.sin(t * 1.7) * 45, // driving + sliding > 50 m
      405 + Math.sin(t * 1.5) * 35,
      664023 + t * 180 + Math.cos(t * 1.3) * 60,
    ]
    const fr = makeVehicleFrame(thingSize, front, wLow, wSize, per, bodyPos, rot)
    piece.pos = fr.piecePos
    piece.rot = rot
    const res = resolveEngineVent(piece, fr.bonnet)
    assert.ok(res)
    const localNow = invTurned(rot, [res.world[0] - fr.piecePos[0], res.world[1] - fr.piecePos[1], res.world[2] - fr.piecePos[2]])
    maxLocalDrift = Math.max(maxLocalDrift, dist3(localNow, localRef))
    maxBonnetDist = Math.max(maxBonnetDist, dist3(res.world, fr.bonnet))

    const out = resolveEngineOut(piece)
    const fwd = turned(rot, [1, 0, 0])
    const flat = Math.hypot(fwd[0], fwd[2])
    if (flat > 1e-4) {
      if (out) maxOutErr = Math.max(maxOutErr, Math.hypot(out[0] - fwd[0] / flat, out[1], out[2] - fwd[2] / flat))
      else missingOut++
    }
  }
  check(maxLocalDrift < 1e-3, `vent stays rigidly locked across 120 frames of driving/720° spin/slide/hill grade (max local drift=${maxLocalDrift.toFixed(6)} cells)`)
  check(maxBonnetDist < 10.0, `vent never separates from live bonnet across full maneuver (max dist=${maxBonnetDist.toFixed(2)} cells)`)
  check(missingOut === 0 && maxOutErr < 1e-5, `resolveEngineOut tracks horizontal nose direction accurately (max err=${maxOutErr.toFixed(6)}, missing on ${missingOut} frames)`)
}

// 3. Stale piece.pos, cell-scale changes, in-place size/com edits, drifted quaternions, and NaNs never detach fire.
{
  const dents = new VehicleDeformation()
  const rot = [0, 0, 0, 1]
  const wSize = [188, 60, 84]
  const state = dents.recordImpact(11, { pos: [500, 10, 600], rot, cell: 0.25, born: { com: [0, 0, 0], size: wSize }, front: 0 }, [546, 16, 610], [1, 0, 0], 110, 10000)

  // 3a. cell transition 1 -> 0.25 must invalidate cached offset (used to detach by ~15.9 m!)
  const pCell = { pos: [500, 10, 600], rot, cell: 1, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const bonnet = [542, 16, 610]
  resolveEngineVent(pCell, bonnet)
  pCell.cell = 0.25
  const afterCell = resolveEngineVent(pCell, bonnet)
  check(dist3(afterCell.world, bonnet) < 1.0, `cell transition 1 -> 0.25 re-attaches to bonnet (err=${dist3(afterCell.world, bonnet).toFixed(2)} cells)`)

  // 3b. stale piece.pos (8 m behind live car or [0,0,0]) falls back to live bonnet instead of burning on asphalt
  const pStale = { pos: [500, 10, 600], rot, cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const drivenBonnet = [622, 16, 610]
  const afterStale = resolveEngineVent(pStale, drivenBonnet)
  check(dist3(afterStale.world, drivenBonnet) < 1e-6, `stale piece.pos 8 m behind car falls back to live bonnet (err=${dist3(afterStale.world, drivenBonnet).toFixed(6)})`)

  const pZero = { pos: [0, 0, 0], rot, cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const sfBonnet = [516473, 407, 664005]
  const afterZero = resolveEngineVent(pZero, sfBonnet)
  check(dist3(afterZero.world, sfBonnet) < 1e-6, `unplaced piece at [0,0,0] falls back to live SF bonnet`)

  // 3c. in-place born.size / born.com mutation (refitLook) invalidates cache cleanly
  const pRefit = { pos: [500, 10, 600], rot, cell: 0.25, born: { faces: new Uint32Array(0), size: [188, 60, 84], com: [0, 0, 0] }, deform: state, meshDrawn: true }
  resolveEngineVent(pRefit, bonnet)
  pRefit.born.com = [94, 24, 42]
  pRefit.pos = [500 + 94 * 0.25, 10 + 24 * 0.25, 600 + 42 * 0.25]
  const afterCom = resolveEngineVent(pRefit, bonnet)
  check(dist3(afterCom.world, bonnet) < 1.0, `in-place born.com shift invalidates cache and stays locked to bonnet (err=${dist3(afterCom.world, bonnet).toFixed(2)})`)

  // 3d. drifted non-unit quaternion (|q| = 1.4) normalizes cleanly
  const pDrift = { pos: [500, 10, 600], rot: [0, 0, 0, 1.4], cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const afterDrift = resolveEngineVent(pDrift, bonnet)
  check(dist3(afterDrift.world, bonnet) < 1.0, `non-unit quaternion |q|=1.4 normalizes without scaling vent off car (err=${dist3(afterDrift.world, bonnet).toFixed(2)})`)

  // 3e. non-finite bonnet returns null, zero quaternion falls back cleanly to bonnet
  check(resolveEngineVent(pCell, [NaN, 10, 0]) === null, `non-finite bonnet returns null (no NaN emitter)`)
  const pBadRot = { pos: [500, 10, 600], rot: [0, 0, 0, 0], cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const afterBadRot = resolveEngineVent(pBadRot, bonnet)
  check(dist3(afterBadRot.world, bonnet) < 1e-6 && resolveEngineOut(pBadRot) === undefined, `zero quaternion falls back cleanly without NaN`)
}

// 4. Crash-grid deformation tracking + invalidation on reframe, clear, repair, and NaN safety in crash-field.ts.
{
  const dents = new VehicleDeformation()
  const rot = [0, 0, 0, 1]
  const wSize = [188, 60, 84]
  const state = dents.recordImpact(21, { pos: [500, 10, 600], rot, cell: 0.25, born: { com: [0, 0, 0], size: wSize }, front: 0 }, [546, 16, 610], [1, 0, 0], 115, 11000)
  const piece = { pos: [500, 10, 600], rot, cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true }
  const bonnet = [542, 16, 610]
  const beforeGrid = resolveEngineVent(piece, bonnet)
  showCrashGrid(state, makeSyntheticCrashBuild([48, 16, 22], 4, -8, 0, 0))
  const withGrid = resolveEngineVent(piece, bonnet)
  const inwardShift = beforeGrid.world[0] - withGrid.world[0]
  check(Math.abs(inwardShift - 2.0) < 0.05, `crash grid shifts vent inward with crushed front metal (shift=${inwardShift.toFixed(2)} cells, expected 2.0)`)

  // NaN input into sampleCrashGrid / crashPointCpu stays finite
  const g = crashGridShown(state)
  const nanSample = sampleCrashGrid(g, [NaN, 10, 10])
  check(nanSample.every((v) => v === 0), `sampleCrashGrid returns zeroes on NaN input`)
  const cpuPt = crashPointCpu(state, [100, 20, 40], [1, 0, 0]).pos
  check(cpuPt.every(Number.isFinite) && cpuPt[0] < 95, `crashPointCpu returns finite crushed position`)

  // reframeVehicle invalidates stale shown crash grid
  const epochBefore = state.repairEpoch ?? 0
  dents.reframeVehicle(21, 0.5, [-2, 0, -1])
  check(crashGridShown(state) === undefined, `reframeVehicle invalidates stale CrashGridShown`)
  check(state.repairEpoch === epochBefore + 1, `reframeVehicle makes renderers drop their old-frame grid too (repairEpoch ${epochBefore} -> ${state.repairEpoch})`)

  // repairVehicle clears impacts, grid, and piece.opening
  showCrashGrid(state, makeSyntheticCrashBuild([24, 8, 11], 4, -4, 0, 0))
  piece.opening = { face: [188, 24, 42], axis: 0, sign: 1, large: true, cabin: new Float64Array(6), removed: new Set(), walls: new Uint32Array(0) }
  dents.repairVehicle(21)
  check(crashGridShown(state) === undefined && engineLevel(state.hoodDamage, { wear: 0.9, wrecked: false }, state.health) === 0, `repairVehicle clears crash grid and drops engineLevel to 0`)
  const afterRepair = resolveEngineVent(piece, bonnet)
  check(piece.opening === undefined && dist3(afterRepair.world, bonnet) < 1e-6, `repaired piece clears stale opening and resolves to bonnet`)

  // clearVehicle invalidates stale shown crash grid on removed vehicle
  const s2 = dents.recordImpact(22, { pos: [0, 0, 0], rot, cell: 0.25, born: { com: [0, 0, 0], size: wSize }, front: 0 }, [46, 6, 10], [1, 0, 0], 100, 9000)
  showCrashGrid(s2, makeSyntheticCrashBuild([48, 16, 22], 4, -6, 0, 0))
  check(crashGridShown(s2) !== undefined, `removed-vehicle test starts with live CrashGridShown`)
  dents.clearVehicle(22)
  check(crashGridShown(s2) === undefined, `clearVehicle invalidates stale CrashGridShown`)
}

// 5. Charred hulk emits at bonnet AND aligns thermal rest point to engine bay (not roof-top nose).
{
  const dents = new VehicleDeformation()
  const rot = [0, 0, 0, 1]
  const wSize = [188, 60, 84]
  const state = dents.recordImpact(31, { pos: [500, 10, 600], rot, cell: 0.25, born: { com: [0, 0, 0], size: wSize }, front: 0 }, [546, 16, 610], [1, 0, 0], 110, 10000)
  const hulk = { pos: [500, 10, 600], rot, cell: 0.25, born: { faces: new Uint32Array(0), size: wSize, com: [0, 0, 0] }, deform: state, meshDrawn: true, charred: 0.94, texOffset: [4, 2, 0] }
  const bonnet = [540, 16.5, 610.5]
  const res = resolveEngineVent(hulk, bonnet, hulk.texOffset)
  check(dist3(res.world, bonnet) < 1e-6, `charred hulk emits directly at engine bay bonnet`)
  check(res.rest[1] < 40 && Math.abs(res.rest[1] - (2 + (16.5 - 10) / 0.25)) < 1e-4, `charred hulk thermal rest point sits at bonnet height (${res.rest[1].toFixed(1)}), not roof height 60`)
}

// 6. createLivingWiring integration: driving, garage suppression, repair, and dropped-car cleanup.
{
  let capturedOpts = null
  const emitted = []
  let garagePhase = 'idle'
  let nearGarage = false
  const moving = new Map([[42, { pos: [0, 0, 0], rot: [0, 0, 0, 1] }]])

  createLivingWiring({
    ...wiringDeps(),
    moving,
    smoke: {
      engine(at, level, dt, out, thermal) { emitted.push({ at: [...at], level, dt, out: out ? [...out] : undefined, thermal }) },
      tireSmoke() {}, exhaust() {}, glint() {}, crash() {},
    },
    isBeforeGarageDoor: () => nearGarage,
    getGarages: () => ({ phase: garagePhase }),
    living: (opts) => { capturedOpts = opts; return { things: [], riding: null, where: () => null, chunks: () => [], wheelDrive: null, damage: () => null } },
  })

  assert.ok(capturedOpts?.fx?.engine, 'living-wiring registers fx.engine')
  const dents = new VehicleDeformation()
  const rot = [0, Math.sin(0.5), 0, Math.cos(0.5)]
  const fr = makeVehicleFrame([47, 14, 21], 0, [0, -1, 0], [188, 60, 84], 4, [516467, 405, 664023], rot)
  const state = dents.recordImpact(42, { pos: fr.piecePos, rot, cell: 0.25, born: { com: [0, 0, 0], size: [188, 60, 84] }, front: 0 }, fr.placeOf([46, 6, 10]), turned(rot, [1, 0, 0]), 120, 12000)
  const source = {
    pos: fr.piecePos, rot, cell: 0.25,
    born: { faces: new Uint32Array(0), size: [188, 60, 84], com: [0, 0, 0] },
    deform: state, meshDrawn: true,
    hero: { skin: { heat: { restSize: [188, 60, 84], burn() {} } } },
  }

  capturedOpts.fx.engine(fr.bonnet, 0.92, 1 / 60, source)
  check(emitted.length === 1 && dist3(emitted[0].at, fr.bonnet) < 1.0 && emitted[0].thermal?.rest[1] < 40, `living-wiring fx.engine emits locked to hood with engine-bay thermal rest`)

  // Garage phase suppresses engine emission
  garagePhase = 'repair'
  capturedOpts.fx.engine(fr.bonnet, 0.92, 1 / 60, source)
  garagePhase = 'idle'
  nearGarage = true
  capturedOpts.fx.engine(fr.bonnet, 0.92, 1 / 60, source)
  nearGarage = false
  check(emitted.length === 1, `living-wiring suppresses engine fire/smoke during garage arrival/repair`)

  // Below threshold or NaN inputs do not emit
  capturedOpts.fx.engine(fr.bonnet, 0.1, 1 / 60, source)
  capturedOpts.fx.engine([NaN, 0, 0], 0.95, 1 / 60, source)
  check(emitted.length === 1, `living-wiring rejects below-threshold and non-finite engine fire inputs`)

  // Dropping/removing car clears it from the moving map
  capturedOpts.dropped(42)
  check(!moving.has(42), `living-wiring dropped(id) removes the moving piece`)
}

// 7. billows.ts FlameSiteRegistry: world buckets refresh in place, expire, rewind and stay within the cap.
{
  const reg = new FlameSiteRegistry()
  const clock = 1.0
  const eye = [100, 10, 200]

  // World-bucketed addWorld updates position/heat/height in place on newer ticks and rejects NaN
  reg.addWorld([NaN, 10, 20], clock, 0.9, 12)
  check(reg.size === 0, `addWorld rejects non-finite coordinates`)
  reg.addWorld([100.2, 10.1, 200.2], clock, 0.95, 14)
  reg.addWorld([103.4, 10.8, 203.1], clock + 0.02, 0.60, 8) // same 4-cell bucket, newer tick
  const only = [...reg.world.values()][0]
  check(reg.size === 1 && only.x === 103.4 && only.y === 10.8 && only.z === 203.1 && only.heat === 0.60 && only.height === 8,
    `addWorld updates bucket coordinates, heat, and height in place on refresh`)
  check(reg.hasClose(eye), `a fresh site near the eye counts as work`)

  // An unrefreshed site expires after FLAME_TTL and respects Time Rewind pruneAfter
  reg.prune(clock + 0.25)
  check(reg.size === 0 && !reg.hasClose(eye), `prune expires an unrefreshed flame site after FLAME_TTL`)
  reg.addWorld([100, 10, 200], clock, 0.9, 12)
  reg.pruneAfter(clock - 0.01)
  check(reg.size === 0, `pruneAfter drops future flame sites on Time Rewind`)

  // A full registry gives up its oldest site for a new one
  for (let i = 0; i <= 512; i++) reg.addWorld([i * 4, 10, 200], clock, 0.9, 12)
  const xs = [...reg.world.values()].map((s) => s.x)
  check(reg.size === 512 && !xs.includes(0) && xs.includes(512 * 4), `addWorld stays within the site cap by dropping the oldest (size=${reg.size})`)
}

// 8. Voxel-skinned car parity: opens struck nose socket and tracks the exact same socket cells when the car turns.
{
  const size = [40, 14, 20]
  const skin = new Uint16Array(size[0] * size[1] * size[2])
  // Solid front grille/hood block at x = 34..39, y = 4..10, z = 4..15 (non-glass, unpainted metal kind 12)
  for (let y = 4; y <= 10; y++) {
    for (let z = 4; z <= 15; z++) {
      for (let x = 34; x <= 39; x++) {
        skin[x + size[0] * (z + size[2] * y)] = 12
      }
    }
  }
  const faceWords = []
  for (let y = 4; y <= 10; y++) {
    for (let z = 4; z <= 15; z++) {
      const start = 39 | (y << 10) | (z << 20)
      const packed = (1 | (0 << 8) | (1 << 10) | (12 << 16)) >>> 0
      faceWords.push(start, packed)
    }
  }
  const faces = Uint32Array.from(faceWords)
  const dents = new VehicleDeformation()
  const pos0 = [200, 10, 300], rot0 = [0, 0, 0, 1]
  // The hit is in world coordinates: the nose, 3 cells to one side of the bonnet's middle (local z = 13, bonnet z = 10).
  const state = dents.recordImpact(51, { pos: pos0, rot: rot0, cell: 1, born: { com: [0, 0, 0], size }, front: 0 }, [239, 17, 313], [1, 0, 0], 130, 14000, { min: [10, 4, 4], max: [26, 13, 16] })
  const piece = { pos: pos0, rot: rot0, cell: 1, born: { faces, size, com: [0, 0, 0] }, deform: state, skin }
  const bonnet0 = [236, 17, 310]
  const v0 = resolveEngineVent(piece, bonnet0)
  check(Boolean(piece.opening?.root) && piece.opening.removed.size > 0, `voxel-skinned car creates torn crashOpening socket (removed=${piece.opening?.removed.size ?? 0})`)
  const mouthZ = piece.opening?.face[2]
  check(Math.abs(mouthZ - 13) < Math.abs(mouthZ - 10), `torn socket follows the struck side, not the bonnet's middle (face z=${mouthZ?.toFixed(2)}, struck 13, bonnet 10)`)
  const local0 = invTurned(rot0, [v0.world[0] - pos0[0], v0.world[1] - pos0[1], v0.world[2] - pos0[2]])

  // Turn 90° and translate 30 m down the street
  const rot1 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
  const pos1 = [500, 12, 340]
  piece.pos = pos1
  piece.rot = rot1
  const bOff = turned(rot1, [36, 7, 10])
  const bonnet1 = [pos1[0] + bOff[0], pos1[1] + bOff[1], pos1[2] + bOff[2]]
  const v1 = resolveEngineVent(piece, bonnet1)
  const local1 = invTurned(rot1, [v1.world[0] - pos1[0], v1.world[1] - pos1[1], v1.world[2] - pos1[2]])
  check(dist3(local0, local1) < 1e-6, `voxel-skinned car vent follows exact same open socket across 90° turn + 30 m drive (drift=${dist3(local0, local1).toFixed(6)})`)
}

// 9. Real particles (#1296): the burning car moves, and everything that glows moves with it.
{
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= new Proxy({}, { get: () => 1 })
  globalThis.GPUTextureUsage ??= new Proxy({}, { get: () => 1 })
  let seed = 1296
  const realRandom = Math.random
  Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }

  const stub = () => new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : stub()), apply: () => stub() })
  /** Real `puffs()` on a device that keeps what is written to the instance buffer: the particles the GPU would draw. */
  async function realPuffs() {
    let drawn = new Float32Array(0)
    const queue = {
      writeTexture() {},
      writeBuffer(buffer, _at, data, from = 0, count) {
        if (buffer.label === 'puff instances') drawn = data.slice(from, from + count)
      },
    }
    const device = new Proxy({}, {
      get: (_, k) => k === 'then' ? undefined
        : k === 'queue' ? queue
        : k === 'createBuffer' ? (d) => ({ label: d.label })
        : k === 'createRenderPipelineAsync' ? async () => stub()
        : k === 'createShaderModule' ? () => ({ getCompilationInfo: async () => ({ messages: [] }) })
        : stub(),
    })
    const smoke = await puffs(device, 'rgba16float')
    smoke.billowsEnabled = false
    /** Every live particle in world cells, from the same bytes the vertex shader reads. */
    const particles = (eye) => {
      drawn = new Float32Array(0)
      smoke.prepare(stub(), { color: stub(), depth: stub(), size: [1280, 720] }, { eye, forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 })
      const out = []
      for (let o = 0; o < drawn.length; o += 12) {
        out.push({
          at: [0, 1, 2].map((i) => drawn[o + i] + Math.floor(eye[i] / 64) * 64),
          radius: drawn[o + 3], red: drawn[o + 4], blue: drawn[o + 6], cover: drawn[o + 7], heat: drawn[o + 8], late: drawn[o + 11],
        })
      }
      return out
    }
    return { smoke, particles }
  }
  // Flame tongues (`late < 0`) and anything hot enough for the shader to make it glow.
  const isFire = (p) => p.late < 0 || p.heat > 0.08
  // Which Stage-3 emitter a glowing particle came from, by how much it covers.
  const fireClass = (p) => p.late < 0 ? 'tongue' : p.cover < 0.08 ? 'ember' : p.cover < 0.18 ? 'lick' : 'glow'
  const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
  const CELLS = 10 // world cells a metre
  const ENVELOPE = 2 * CELLS // no fire 2 m or more from the vent along the ground

  // A live boost is a jet rooted at the pipe on each draw. A 95 mph
  // moving nozzle must not leave disconnected glowing balls in the road.
  {
    const { smoke, particles } = await realPuffs()
    let rooted = true
    for (const dt of [1 / 120, 1 / 30, 1 / 12, 1 / 60]) {
      const z = 500 - smoke.clock * 425, eye = [0, 18, z + 50]
      smoke.exhaust([0, 3, z], [0, 0, 1], false, true)
      smoke.step(dt)
      const jet = particles(eye).sort((a, b) => a.at[2] - b.at[2])
      rooted &&= jet.length >= 3 && Math.abs(jet[0].at[2] - z) < 0.5 &&
        jet.at(-1).at[2] - z >= 4 && jet.at(-1).at[2] - z < 12 &&
        jet.every((p, i) => p.blue > p.red && p.late === 0 && p.heat > 0.2 &&
          (i === 0 || p.at[2] - jet[i - 1].at[2] <= p.radius + jet[i - 1].radius))
    }
    smoke.step(1 / 60)
    check(rooted && smoke.live === 0, 'boost follows the current pipe through speed changes and goes dark on release')
  }

  /** A burning saloon: its engine-bay point and source piece at a body position and heading. */
  function burningCar(id) {
    const dents = new VehicleDeformation()
    const frame = (bodyPos, yaw) => makeVehicleFrame([47, 14, 21], 0, [0, -1, 0], [188, 60, 84], 4, bodyPos, eulerQuat(yaw, 0, 0))
    const f0 = frame([5000, 405, 6000], 0)
    const state = dents.recordImpact(id, { pos: f0.piecePos, rot: [0, 0, 0, 1], cell: 0.25, born: { com: [0, 0, 0], size: [188, 60, 84] }, front: 0 }, f0.placeOf([46, 6, 10]), [1, 0, 0], 120, 12000)
    const piece = { pos: f0.piecePos, rot: [0, 0, 0, 1], cell: 0.25, born: { faces: new Uint32Array(0), size: [188, 60, 84], com: [0, 0, 0] }, deform: state, meshDrawn: true }
    return {
      piece,
      pose(bodyPos, yaw) {
        const f = frame(bodyPos, yaw)
        piece.pos = f.piecePos
        piece.rot = eulerQuat(yaw, 0, 0)
        return { bonnet: f.bonnet, vent: resolveEngineVent(piece, f.bonnet).world }
      },
    }
  }

  /** `createLivingWiring`'s `fx.engine` over the real puffs, as the game calls it. */
  function wiredEngine(smoke) {
    let fx = null
    createLivingWiring({
      ...wiringDeps(),
      smoke,
      living: (opts) => { fx = opts.fx; return { things: [], riding: null, where: () => null, chunks: () => [], wheelDrive: null, damage: () => null } },
    })
    return fx.engine
  }

  // 9a. 10 and 20 m/s in a straight line, with the source piece (living cars) and without (voxel wreck hulks).
  for (const speed of [10, 20]) {
    for (const keyed of [true, false]) {
      const { smoke, particles } = await realPuffs()
      const engine = wiredEngine(smoke)
      const car = burningCar(60)
      const dt = 1 / 60
      let worst = 0, lowest = Infinity, trail = 0, bare = 0
      const seen = new Set()
      for (let step = 0; step < 180; step++) {
        const { bonnet, vent } = car.pose([5000 + speed * CELLS * step * dt, 405, 6000], 0)
        engine(bonnet, 0.95, dt, keyed ? car.piece : undefined)
        smoke.step(dt)
        const at = keyed ? vent : bonnet
        const all = particles([at[0], at[1] + 30, at[2] + 60])
        const fire = all.filter(isFire)
        if (!fire.length) bare++
        for (const p of fire) {
          seen.add(fireClass(p))
          worst = Math.max(worst, flat(p.at, at))
          lowest = Math.min(lowest, p.at[1] - at[1])
        }
        for (const p of all) if (!isFire(p)) trail = Math.max(trail, at[0] - p.at[0])
      }
      const who = `${speed} m/s ${keyed ? 'car' : 'sourceless hulk'}`
      check(bare === 0 && seen.size === 4, `${who}: fire on every frame, all four kinds seen (${[...seen].sort().join(', ')})`)
      check(worst < ENVELOPE, `${who}: every glowing particle stays in the engine-bay envelope (worst ${(worst / CELLS).toFixed(2)} m, limit 2 m)`)
      check(lowest > -4, `${who}: no flame drops to the street below the vent (lowest ${(lowest / CELLS).toFixed(2)} m)`)
      check(trail > ENVELOPE * 2, `${who}: cold smoke still trails behind (${(trail / CELLS).toFixed(1)} m)`)
    }
  }

  // 9b. A hard turn at 20 m/s, then a dead stop: flames neither swing wide nor carry on ahead. The firelight follows.
  {
    const { smoke, particles } = await realPuffs()
    const engine = wiredEngine(smoke)
    const car = burningCar(61)
    const dt = 1 / 30
    let x = 5000, z = 6000, yaw = 0, worst = 0, farLight = 0, lit = 0
    for (let step = 0; step < 150; step++) {
      const speed = step < 100 ? 20 : 0
      if (step >= 40 && step < 100) yaw += dt * 1.6
      const fwd = turned(eulerQuat(yaw, 0, 0), [1, 0, 0])
      x += fwd[0] * speed * CELLS * dt
      z += fwd[2] * speed * CELLS * dt
      const { bonnet, vent } = car.pose([x, 405, z], yaw)
      engine(bonnet, 0.95, dt, car.piece)
      smoke.step(dt)
      for (const p of particles([vent[0], vent[1] + 30, vent[2] + 60])) if (isFire(p)) worst = Math.max(worst, flat(p.at, vent))
      smoke.lights({ dark: 1, addPoint: (lx, ly, lz) => { lit++; farLight = Math.max(farLight, flat([lx, ly, lz], vent)) } })
    }
    check(worst < ENVELOPE, `20 m/s turn then dead stop: fire stays on the engine bay (worst ${(worst / CELLS).toFixed(2)} m)`)
    check(lit > 0 && farLight < ENVELOPE, `firelight stays with the car, none left on the road (worst ${(farLight / CELLS).toFixed(2)} m over ${lit} lights)`)

    // 9c. A frozen world keeps the fire, including the first frame after, when the rate is still the frozen one.
    const still = car.pose([x, 405, z], yaw)
    const burning = () => particles([still.vent[0], still.vent[1] + 30, still.vent[2] + 60]).filter((p) => isFire(p) && p.late >= 0).length
    const before = burning()
    smoke.setRate(0)
    for (let i = 0; i < 10; i++) { engine(still.bonnet, 0.95, dt, car.piece); smoke.step(0) }
    engine(still.bonnet, 0.95, dt, car.piece)
    smoke.setRate(1)
    smoke.step(dt)
    check(before > 5 && burning() > before * 0.5, `pausing and resuming does not blow the fire out (${before} -> ${burning()} glowing puffs)`)

    // 9d. Repair, garage or removal: the car is no longer fed, so nothing keeps glowing where it was.
    smoke.step(dt)
    smoke.step(dt)
    const left = particles([still.vent[0], still.vent[1] + 30, still.vent[2] + 60])
    check(left.some((p) => !isFire(p)) && !left.some(isFire), `an engine no longer fed stops glowing at once; its smoke hangs on (${left.length} cold puffs)`)
  }

  // 9e. Two burning cars passing each other keep their own flames.
  {
    const { smoke, particles } = await realPuffs()
    const engine = wiredEngine(smoke)
    const a = burningCar(62), b = burningCar(63)
    const dt = 1 / 60
    let worst = 0, fewest = Infinity
    for (let step = 0; step < 150; step++) {
      const pa = a.pose([5000 + 200 * step * dt, 405, 6000], 0)
      const pb = b.pose([5500 - 200 * step * dt, 405, 6030], Math.PI)
      engine(pa.bonnet, 0.95, dt, a.piece)
      engine(pb.bonnet, 0.95, dt, b.piece)
      smoke.step(dt)
      const fire = particles([pa.vent[0], pa.vent[1] + 30, pa.vent[2] + 60]).filter(isFire)
      let onA = 0, onB = 0
      for (const p of fire) {
        const da = flat(p.at, pa.vent), db = flat(p.at, pb.vent)
        worst = Math.max(worst, Math.min(da, db))
        if (da < ENVELOPE) onA++
        if (db < ENVELOPE) onB++
      }
      fewest = Math.min(fewest, onA, onB)
    }
    check(worst < ENVELOPE && fewest >= 6, `two cars crossing at 20 m/s each keep their own fire (worst ${(worst / CELLS).toFixed(2)} m, fewest on one car ${fewest})`)
  }

  // 9f. A puff slot a flame used before is not dragged along when something else takes it over, whoever writes it.
  const takers = [
    ['dust', (smoke, at) => smoke.dust(at, 1, 3000, [0.5, 0.5, 0.5])],
    ['tyre smoke', (smoke, at) => { for (let i = 0; i < 3000; i++) smoke.tireSmoke(at, [0, 0, 0], 1) }],
    ['nitrous', (smoke, at) => { for (let i = 0; i < 1000; i++) smoke.exhaust(at, [-1, 0, 0], false, true) }],
    ['backfire', (smoke, at) => { for (let i = 0; i < 750; i++) smoke.exhaust(at, [-1, 0, 0], true) }],
    ['exhaust', (smoke, at) => { for (let i = 0; i < 3000; i++) smoke.exhaust(at, [-1, 0, 0]) }],
  ]
  for (const [name, take] of takers) {
    const { smoke, particles } = await realPuffs()
    const car = burningCar(64)
    const dt = 1 / 60
    const burn = (x) => {
      const { vent } = car.pose([x, 405, 6000], 0)
      smoke.engine(vent, 0.95, dt, undefined, undefined, car.piece)
      smoke.step(dt)
    }
    for (let step = 0; step < 30; step++) burn(5000)
    take(smoke, [4000, 405, 6000]) // more than the ring holds: every slot is taken again
    burn(5200)
    const all = particles([4000, 435, 6060])
    const kept = all.filter((p) => Math.abs(p.at[0] - 4000) < 100).length
    const dragged = all.filter((p) => p.at[0] > 4100 && p.at[0] < 4900).length
    check(kept > 2000 && dragged === 0, `${name} in recycled flame slots stays where it was born (${kept} puffs, ${dragged} dragged)`)
  }

  // 9g. The piece that names the engine changes mid-fire (a finer look worn, another part now the hottest, a car
  // become a wreck with no piece): its flames carry over instead of going out and starting again.
  for (const [what, renamed] of [['a new piece', (piece) => ({ ...piece })], ['no piece at all', () => undefined]]) {
    const { smoke, particles } = await realPuffs()
    const car = burningCar(65)
    const dt = 1 / 60
    let name = car.piece, before = 0, after = 0, worst = 0
    for (let step = 0; step < 91; step++) {
      const { vent } = car.pose([5000 + 200 * step * dt, 405, 6000], 0)
      if (step === 90) name = renamed(car.piece)
      smoke.engine(vent, 0.95, dt, undefined, undefined, name)
      smoke.step(dt)
      const fire = particles([vent[0], vent[1] + 30, vent[2] + 60]).filter(isFire)
      if (step === 89) before = fire.length
      if (step === 90) { after = fire.length; worst = Math.max(...fire.map((p) => flat(p.at, vent))) }
    }
    check(after > before * 0.75 && worst < ENVELOPE, `renamed to ${what} at 20 m/s, the fire carries over (${before} -> ${after} glowing, worst ${(worst / CELLS).toFixed(2)} m)`)
  }

  // 9h. Time Rewind turns the clock back: smoke already let go must not light up again out on the road.
  {
    const { smoke, particles } = await realPuffs()
    const car = burningCar(66)
    const dt = 1 / 60
    let vent
    for (let step = 0; step < 90; step++) {
      vent = car.pose([5000 + 200 * step * dt, 405, 6000], 0).vent
      smoke.engine(vent, 0.95, dt, undefined, undefined, car.piece)
      smoke.step(dt)
    }
    let worst = 0, glowing = 0
    for (let back = 0.1; back < 0.95; back += 0.1) {
      smoke.setClock(1.5 - back)
      for (const p of particles([vent[0], vent[1] + 30, vent[2] + 60])) {
        if (isFire(p) && p.late >= 0) { glowing++; worst = Math.max(worst, flat(p.at, vent)) }
      }
    }
    check(glowing > 0 && worst < ENVELOPE, `rewinding relights nothing behind the car (worst ${(worst / CELLS).toFixed(2)} m over ${glowing} glowing)`)
  }

  // 9i. The camera follows 6 m behind a struck car, 2.5 m up, looking over it down the road. How much of the picture can the
  // driver not see through the steam? Every drawn puff is laid over a grid of sight lines, as the pixels lay it.
  {
    const veiled = (all, eye) => {
      let hidden = 0, rays = 0
      for (let sx = -0.95; sx < 1; sx += 0.1) {
        for (let sy = -0.95; sy < 1; sy += 0.1) {
          const across = sx * 0.7 * 16 / 9, up = sy * 0.7
          let through = 1
          for (const p of all) {
            const ahead = p.at[0] - eye[0]
            if (ahead <= 0.1) continue
            const r = Math.hypot(p.at[2] - eye[2] - across * ahead, p.at[1] - eye[1] - up * ahead) / p.radius
            if (r < 1) through *= 1 - p.cover * (1 - r) ** 1.22
          }
          rays++
          if (through < 0.5) hidden++
        }
      }
      return hidden / rays
    }
    const drive = async (speed) => {
      const { smoke, particles } = await realPuffs()
      const dt = 1 / 60
      let worst = 0, overBonnet = 0
      for (let step = 0; step < 240; step++) {
        const x = 5000 + speed * CELLS * step * dt, vent = [x, 408, 6000], eye = [x - 80, 425, 6000]
        smoke.engine(vent, 0.45, dt, [1, 0, 0])
        smoke.step(dt)
        if (step < 90) continue
        const all = particles(eye)
        worst = Math.max(worst, veiled(all, eye))
        overBonnet = Math.max(overBonnet, ...all.filter((p) => flat(p.at, vent) < 10).map((p) => p.cover))
      }
      return { worst, overBonnet }
    }
    for (const speed of [0, 3, 8, 15]) {
      const { worst, overBonnet } = await drive(speed)
      check(worst < 0.1, `${speed} m/s: a struck car's steam hides ${(worst * 100).toFixed(0)}% of the driver's picture at worst (limit 10%)`)
      check(overBonnet > 0.7, `${speed} m/s: it still stands whole over the bonnet (cover ${overBonnet.toFixed(2)})`)
    }
    const steam = createSteam(), car = {}, at = (t, level = 0.4) => steam(car, level, t)
    const early = at(0), after = []
    for (let t = 0.5; t <= 10; t += 0.5) after.push(at(t))
    check(early === 1 && after[3] === 1 && after.at(-1) > 0.05 && after.at(-1) < 0.25, `steam blows for 2 s after a hit and is a wisp at 10 s (${after.at(-1).toFixed(2)} of full)`)
    check(at(10.5, 0.5) === 1, 'a new hit lets it off again')
    check(steam(car, 0.7, 11) === 1, 'an engine that smokes or burns is not thinned')
  }

  Math.random = realRandom
}

console.log(failures.length ? `FAIL engine-fire-attach: ${failures.length}` : 'ok engine-fire-attach')
process.exit(failures.length ? 1 : 0)
