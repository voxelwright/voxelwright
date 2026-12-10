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
//   6. `billows.ts` `FlameSiteRegistry` tracks owner-attached flame sites in place across 50 m of motion with zero
//      asphalt trail, removes them instantaneously on repair/removal, and updates refreshed world buckets in place.
//
//   node engine/test/engine-fire-attach.mjs
import assert from 'node:assert/strict'
import { FlameSiteRegistry } from '../page/billows.ts'
import {
  crashGridShown,
  crashPointCpu,
  engineLevel,
  sampleCrashGrid,
  showCrashGrid,
  VehicleDeformation,
} from '../page/crash-field.ts'
import { createLivingWiring } from '../page/main/living-wiring.ts'
import { resolveEngineOut, resolveEngineVent } from '../page/vent-face.ts'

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
const eulerQuat = (yaw, pitch, roll) => {
  const cy = Math.cos(yaw * 0.5), sy = Math.sin(yaw * 0.5)
  const cp = Math.cos(pitch * 0.5), sp = Math.sin(pitch * 0.5)
  const cr = Math.cos(roll * 0.5), sr = Math.sin(roll * 0.5)
  return [
    sr * cp * cy - cr * sp * sy,
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
    cr * cp * cy + sr * sp * sy,
  ]
}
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
  const removedAttached = []
  let garagePhase = 'idle'
  let nearGarage = false
  const moving = new Map([[42, { pos: [0, 0, 0], rot: [0, 0, 0, 1] }]])

  createLivingWiring({
    query: new URLSearchParams(),
    core: { world_kind: () => 0, ground_at: () => 0, top_at: () => 0, world_under: () => 0 },
    mover: { postMessage() {} },
    far: null,
    controls: {},
    over: {},
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    march: { rain: 0, day: 1 },
    getMe: () => ({ on: false, id: 0, feet: null, walk() {} }),
    moving,
    wheelsOff: new Map(),
    lookFaces: new WeakMap(),
    smoothing: new Map(),
    smoothen() {},
    refitNow: false,
    falling: { add: () => ({}), refit() {} },
    smoke: {
      engine(at, level, dt, out, thermal) { emitted.push({ at: [...at], level, dt, out: out ? [...out] : undefined, thermal }) },
      billows: { removeAttachedFlame(id) { removedAttached.push(id) } },
      tireSmoke() {}, exhaust() {}, glint() {}, crash() {},
    },
    debris: { spark() {}, dust() {}, burst() {} },
    roadTracks: { mark() {}, lift() {} },
    tireRubber: { lay() {}, lift() {} },
    racingMix: { crash() {} },
    hue: () => [0.5, 0.5, 0.5],
    heroRenderer: async () => ({}),
    wake() {},
    worldPace: () => 1,
    setDriveLens() {},
    setPlayerSiren() {},
    openRadioPicker() {},
    isBeforeGarageDoor: () => nearGarage,
    getMade: () => ({}),
    getStreetLife: () => null,
    getPolice: () => null,
    getGarages: () => ({ phase: garagePhase }),
    getRacing: () => null,
    getPillars: () => null,
    getEars: () => null,
    living: (opts) => { capturedOpts = opts; return { things: [], riding: null, where: () => null, chunks: () => [], wheelDrive: null, damage: () => null } },
    stunts: () => ({}),
    thing: () => ({ id: 0, cells: 0, low: [0, 0, 0], size: [1, 1, 1], com: [0, 0, 0], faces: new Uint32Array(0) }),
    refitLook() {},
    rollsOnCarWheels: () => false,
    engineVent: () => { throw new Error('living-wiring should use resolveEngineVent, not stale puffs.engineVent') },
    engineVentRest: () => { throw new Error('living-wiring should use resolveEngineVent rest, not stale puffs.engineVentRest') },
    engineOut: () => { throw new Error('living-wiring should use resolveEngineOut') },
    introPlant: () => false,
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

  // Dropping/removing car clears moving map AND removes any attached flame site in billows
  capturedOpts.dropped(42)
  check(!moving.has(42) && removedAttached.length === 1 && removedAttached[0] === 42, `living-wiring dropped(id) removes moving piece and attached billow flame site`)
}

// 7. billows.ts FlameSiteRegistry: moving attached flames leave ZERO asphalt trail & clear instantaneously on repair/removal.
{
  const reg = new FlameSiteRegistry()
  let clock = 1.0
  const eye = [516500, 410, 664020]
  let firstSeed = null
  for (let i = 0; i < 60; i++) {
    clock += 1 / 60
    const at = [516467 + i * 8.5, 406, 664023 + i * 3.2] // > 50 m driven across dozens of 4-cell buckets
    reg.setAttached(42, at, clock, 0.95, 10)
    reg.prune(clock)
    const site = reg.attached.get(42)
    assert.ok(site)
    if (firstSeed === null) firstSeed = site.seed
    assert.equal(reg.size, 1, 'exactly 1 flame site while burning car drives 50 m')
    assert.equal(site.seed, firstSeed, 'attached flame seed stays stable while car drives')
    assert.ok(dist3([site.x, site.y, site.z], at) === 0, 'attached flame tracks exact vehicle world position')
  }
  check(reg.size === 1 && reg.world.size === 0, `attached vehicle flame crosses 50 m of street with zero detached asphalt sites (size=${reg.size})`)

  // Immediate removal on repair/removal (no FLAME_TTL linger)
  reg.removeAttached(42)
  check(reg.size === 0 && !reg.hasClose(eye), `removeAttached clears vehicle flame immediately with zero TTL linger`)

  // Setting heat <= 0 also clears attached site immediately
  reg.setAttached(42, [516500, 406, 664020], clock, 0.9, 10)
  reg.setAttached(42, [516500, 406, 664020], clock + 0.016, 0, 10)
  check(reg.size === 0, `setAttached with heat=0 removes attached flame immediately`)

  // Unrefreshed attached site expires cleanly after FLAME_TTL and respects Time Rewind pruneAfter
  reg.setAttached(99, [516500, 406, 664020], clock, 0.9, 10)
  reg.pruneAfter(clock - 0.01)
  check(reg.size === 0, `pruneAfter drops future attached flame sites on Time Rewind`)
  reg.setAttached(99, [516500, 406, 664020], clock, 0.9, 10)
  reg.prune(clock + 0.25)
  check(reg.size === 0, `prune expires unrefreshed attached flame site after FLAME_TTL`)

  // Attached sites filling the registry leave no room for a new world site
  for (let i = 0; i < 512; i++) reg.setAttached(1000 + i, [516500 + i, 406, 664020], clock, 0.9, 10)
  reg.addWorld([100, 10, 200], clock, 0.9, 12)
  check(reg.size === 512 && reg.world.size === 0, `addWorld refuses a new site when attached sites fill the registry (size=${reg.size})`)
  reg.clear()

  // World-bucketed addWorld updates position/heat/height in place on newer ticks and rejects NaN
  reg.addWorld([NaN, 10, 20], clock, 0.9, 12)
  check(reg.size === 0, `addWorld rejects non-finite coordinates`)
  reg.addWorld([100.2, 10.1, 200.2], clock, 0.95, 14)
  reg.addWorld([103.4, 10.8, 203.1], clock + 0.02, 0.60, 8) // same 4-cell bucket, newer tick
  const only = [...reg.world.values()][0]
  check(reg.world.size === 1 && only.x === 103.4 && only.y === 10.8 && only.z === 203.1 && only.heat === 0.60 && only.height === 8,
    `addWorld updates bucket coordinates, heat, and height in place on refresh`)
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

console.log(failures.length ? `FAIL engine-fire-attach: ${failures.length}` : 'ok engine-fire-attach')
process.exit(failures.length ? 1 : 0)
