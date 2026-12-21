// Automated regression gate for #1147: every mesh-car and CPU deformation consumer reads the Rust/Wasm crash field
// (`crash_field.rs`) and NEVER falls back to the retired 6-analytic-sphere evaluator (`deform.ts`).
//
// After nine blows (including repeats on one spot where legacy 6-dent merging diverged from the field), this verifies:
// * `crashPointCpu` moves every point by the exact `crash_field.rs` texel (at centres, face/edge/corner means, and
//   clamped past edges), with zero 6-dent evaluations;
// * `wheelCrashBend` reads zero body move round every tyre under the crash grid (the field keeps tyre envelopes still),
//   so the struck corner's wheel bends by its `cornerDamage` alone;
// * `engineVent` invalidates and updates its cached vent origin when the shown crash grid changes at the same revision;
// * burned-hulk states with a zero-volume cabin box (`[0,0,0,0,0,0]`) build valid crash grids that buckle the roof;
// * `engine/page/deform.ts` is deleted, `setCrashMode('legacy')` throws `RangeError`, no mesh/voxel renderer references
//   legacy 6-dent functions, and when no grid is shown CPU readers return rest `p` unchanged (matching the shaders).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { readSource } from './lib/page-source.mjs'
import {
  buildCrashField, CRASH_MAX_IMPACTS, CRASH_RIG_IN_FLOATS, crashCpuCounts, crashFieldStatus, crashGridShown, crashPointCpu,
  hideCrashGrid, pushCrashImpact, setCrashMode, showCrashGrid, VehicleDeformation,
} from '../page/crash-field.ts'
import { getFineCore } from '../page/fine-core.ts'
import { engineVent } from '../page/puffs.ts'
import { wheelCrashBend } from '../page/wheels.ts'

const core = getFineCore()
assert.ok(core && typeof core.crash_field_build === 'function', 'core.wasm with the crash field exports (npm --prefix engine run core)')

// A 4.5 m car facing +x in fine cells (4 a body cell), its tyres as `living.ts` `crashWheels` gives them.
const per = 4, size = [180, 56, 72], radius = 3.3, width = 2.4
const hubs = [[150, 13, 8], [150, 13, 64], [30, 13, 8], [30, 13, 64]]
const wheels = hubs.map(center => ({ center, radius: (radius + 0.3) * per, halfWidth: (0.5 * width + 0.3) * per, axis: 2 }))
const blows = [
  [[178, 20, 4], [1, 0, -1], 220], [[178, 22, 6], [1, 0, -0.6], 260], [[176, 18, 2], [0.6, 0, -1], 200],
  [[160, 20, 0], [0, 0, -1], 240], [[150, 22, 0], [0, 0, -1], 250], [[140, 20, 0], [0, 0, -1], 230],
  [[178, 20, 30], [1, 0, 0], 300], [[178, 20, 30], [1, 0, 0], 280], [[178, 16, 10], [1, 0, -0.3], 310],
]
function crashed() {
  const tracker = new VehicleDeformation()
  const body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / per, born: { com: [0, 0, 0], size }, front: 0 }
  let state
  for (const [p, n, v] of blows) state = tracker.recordImpact(1, body, p.map(x => x / per), n, v, 20000, undefined, wheels)
  return state
}
// The rig a hero skin asks for, in the field's fine cells: two kidneys in the grille, two headlamps, a hood hinged at
// x = 120 with its lip at 176, no fender or door edges.
const rigIn = new Float32Array(CRASH_RIG_IN_FLOATS)
rigIn.set([176, 18, 28, 2, 4, 5, 176, 18, 44, 2, 4, 5, 174, 26, 10, 2, 3, 4, 174, 26, 62, 2, 3, 4], 0)
rigIn.set([120, 176, 8, 64, 34, 0, NaN, NaN], 24)

/** Builds and shows the state's grid, returning the core's own texels (decoded by `Float16Array`, not our table). */
function show(state) {
  const built = buildCrashField(state, false, rigIn)
  assert.ok(built, 'the core builds the field')
  const texels = new Float16Array(built.view.buffer, built.view.byteOffset, built.view.length)
  const oracle = { dims: built.dims, texel: built.texel, at: (x, y, z) => { const k = ((z * built.dims[1] + y) * built.dims[0] + x) * 4; return [texels[k], texels[k + 1], texels[k + 2]] }, copy: Array.from(texels) }
  showCrashGrid(state, built)
  return oracle
}
const mean2 = (a, b) => a.map((v, i) => (v + b[i]) / 2)
/** Trilinear displacement at a fine point from the core's own texels, clamped as the sampler is. */
function sampleOracle(o, p) {
  const out = [0, 0, 0], i0 = [], f = []
  for (let a = 0; a < 3; a++) { const q = Math.min(Math.max(p[a] / o.texel - 0.5, 0), o.dims[a] - 1); i0[a] = Math.floor(q); f[a] = q - i0[a] }
  for (let k = 0; k < 8; k++) {
    const idx = [0, 1, 2].map(a => Math.min(i0[a] + (k >> a & 1), o.dims[a] - 1)), w = [0, 1, 2].reduce((m, a) => m * (k >> a & 1 ? f[a] : 1 - f[a]), 1)
    const d = o.at(idx[0], idx[1], idx[2])
    for (let a = 0; a < 3; a++) out[a] += w * d[a]
  }
  return out
}
const close = (a, b, eps, what) => { for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `${what}: ${a.map(v => v.toFixed(4))} against ${b.map(v => v.toFixed(4))}`) }

test('crashPointCpu moves a point by the grid texel it stands on, and by their mean between two', () => {
  setCrashMode('field')
  const state = crashed(), oracle = show(state)
  assert.equal(state.impactCount, 9, `all ${state.impactCount} impacts preserved without 6-slot merging`)
  const [nx, ny, nz] = oracle.dims, t = oracle.texel
  const before = { ...crashCpuCounts }
  let moved = 0
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const p = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t], d = oracle.at(x, y, z)
    close(crashPointCpu(state, p, [0, 1, 0]).pos.map((v, i) => v - p[i]), d, 1e-6, `texel ${x},${y},${z}`)
    if (Math.hypot(...d) > 1) moved++
    if (x + 1 < nx) {
      const e = oracle.at(x + 1, y, z), q = [(x + 1) * t, p[1], p[2]]
      close(crashPointCpu(state, q, [0, 1, 0]).pos.map((v, i) => v - q[i]), d.map((v, i) => (v + e[i]) / 2), 1e-5, `between ${x},${y},${z} and the next`)
    }
  }
  const mean = (...ds) => [0, 1, 2].map(a => ds.reduce((sum, d) => sum + d[a], 0) / ds.length)
  const offset = q => crashPointCpu(state, q, [0, 1, 0]).pos.map((v, i) => v - q[i])
  for (const [x, y, z] of [[40, 4, 1], [42, 5, 3], [43, 6, 8], [20, 2, 10]]) {
    const c = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t]
    close(offset([c[0], (y + 1) * t, c[2]]), mean(oracle.at(x, y, z), oracle.at(x, y + 1, z)), 1e-5, `between ${x},${y},${z} and the next up`)
    close(offset([c[0], c[1], (z + 1) * t]), mean(oracle.at(x, y, z), oracle.at(x, y, z + 1)), 1e-5, `between ${x},${y},${z} and the next across`)
    const eight = []
    for (let k = 0; k < 8; k++) eight.push(oracle.at(x + (k & 1), y + (k >> 1 & 1), z + (k >> 2 & 1)))
    close(offset([(x + 1) * t, (y + 1) * t, (z + 1) * t]), mean(...eight), 1e-5, `the corner of eight at ${x},${y},${z}`)
  }
  close(offset([-3 * t, -3 * t, -3 * t]), oracle.at(0, 0, 0), 1e-6, 'clamped below the grid')
  close(offset([(nx + 3) * t, (ny + 3) * t, (nz + 3) * t]), oracle.at(nx - 1, ny - 1, nz - 1), 1e-6, 'clamped above the grid')
  close(offset([(nx + 3) * t, 2.5 * t, -3 * t]), oracle.at(nx - 1, 2, 0), 1e-6, 'clamped on two axes')
  assert.ok(moved > 20, `the blows moved ${moved} texels more than a fine cell`)
  assert.equal(crashCpuCounts.dents - before.dents, 0, 'zero legacy dent evaluations')
})

test('wheels read no body move round a tyre under the grid: the struck corner bends by its cornerDamage alone', () => {
  const state = crashed()
  const geometry = (hub) => ({ alongX: true, outLocalLat: hub[2] < size[2] / 2 ? -1 : 1, sideSign: hub[2] < size[2] / 2 ? -1 : 1, longSign: 1, radius, width, steers: hub[0] > size[0] / 2 })
  const bend = (hub) => wheelCrashBend(state, hub, per, geometry(hub), { offset: [0, 0, 0], camber: 0, toe: 0, tilt: 0 })
  show(state)
  const before = { ...crashCpuCounts }
  assert.ok(state.cornerDamage[0] > 0.45 && state.cornerDamage[2] < 0.45, `the front-left corner is wrecked and the rear left whole (${[...state.cornerDamage]})`)
  for (const hub of hubs) {
    const geo = geometry(hub), got = bend(hub), corner = (geo.steers ? 0 : 2) + (geo.sideSign > 0 ? 1 : 0)
    const cd = state.cornerDamage[corner] > 0.45 ? Math.min(1, (state.cornerDamage[corner] - 0.45) / 0.55) : -1
    const want = cd < 0 ? { offset: [0, 0, 0], camber: 0, toe: 0 }
      : { offset: [-(0.12 + 0.10 * cd), 0.08 + 0.06 * cd, -(0.14 + 0.08 * cd) * geo.outLocalLat], camber: 0.14 + 0.04 * cd, toe: geo.sideSign * (0.05 + 0.04 * cd) }
    close(got.offset, want.offset, 1e-9, `hub ${hub} offset`)
    assert.ok(Math.abs(got.camber - want.camber) < 1e-9 && Math.abs(got.toe - want.toe) < 1e-9, `hub ${hub} camber ${got.camber}, toe ${got.toe}`)
  }
  assert.equal(crashCpuCounts.dents - before.dents, 0, 'zero legacy dent evaluations')
})

test('engineVent updates its cached origin when the crash grid arrives at the same damage revision', () => {
  const state = crashed()
  const piece = {
    pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / per,
    born: { faces: new Uint32Array(0), size, com: [0, 0, 0] },
    deform: state,
  }
  const bonnet = [40, 12, 9]
  const beforeGrid = engineVent(piece, bonnet)
  show(state)
  const afterGrid = engineVent(piece, bonnet)
  const shift = Math.hypot(afterGrid[0] - beforeGrid[0], afterGrid[1] - beforeGrid[1], afterGrid[2] - beforeGrid[2])
  assert.ok(shift > 0.5, `engineVent updates when crash grid appears at same revision (shift=${shift.toFixed(2)} cells)`)
  assert.equal(crashCpuCounts.dents, 0, 'zero legacy dent evaluations')
})

test('no mesh-car or CPU path falls back to legacy 6-dent deform.ts, and burned hulks build valid crash fields (#1147)', () => {
  // 1. Legacy deform.ts is deleted and legacy crash mode is refused.
  const pageDir = new URL('../page/', import.meta.url)
  assert.equal(existsSync(new URL('deform.ts', pageDir)), false, 'legacy engine/page/deform.ts is removed')
  assert.throws(() => setCrashMode('legacy'), RangeError, 'legacy crash mode is rejected')

  // 2. Without a shown grid, CPU readers return rest p unchanged (matching !crashActive() in every shader) with zero dent evaluations.
  const state = crashed(), p = [176, 20, 20]
  assert.equal(crashGridShown(state), undefined)
  assert.deepEqual(crashPointCpu(state, p, [0, 1, 0]).pos, p)
  show(state)
  const older = crashGridShown(state)
  show(state)
  const newer = crashGridShown(state)
  assert.notEqual(newer, older)
  hideCrashGrid(state, older)
  assert.equal(crashGridShown(state), newer, "dropping an older grid leaves the newer renderer's")
  hideCrashGrid(state, newer)
  assert.equal(crashGridShown(state), undefined, 'a dropped grid leaves rest p')
  assert.deepEqual(crashPointCpu(state, p, [0, 1, 0]).pos, p)
  assert.equal(crashCpuCounts.dents, 0, 'crashCpuCounts.dents stays 0 across all paths')

  // 3. Burned hulk state (zero-volume cabin box + blast roof impacts) builds a valid crash_field.rs grid.
  const hulk = {
    revision: 1, front: 0, health: 0, hoodDamage: 1, scuff: 1,
    glassCrack: new Float64Array([1, 1, 1, 1]), cornerDamage: new Float32Array([1, 1, 1, 1]),
    cabin: new Float64Array([0, 0, 0, 0, 0, 0]),
    impacts: new Float32Array(64), impactCount: 0,
    fineSize: new Float64Array(size), per,
  }
  pushCrashImpact(hulk, [size[0] * 0.56, size[1] * 0.94, size[2] * 0.36], [0.12, -0.96, 0.24], 38, 4000)
  pushCrashImpact(hulk, [size[0] * 0.28, size[1] * 0.90, size[2] * 0.68], [-0.14, -0.92, -0.34], 38, 4000)
  const builtHulk = buildCrashField(hulk, false)
  assert.ok(builtHulk, 'burned hulk builds a real crash_field.rs grid')
  showCrashGrid(hulk, builtHulk)
  const roof = [size[0] * 0.56, size[1] * 0.94, size[2] * 0.36]
  assert.ok(crashPointCpu(hulk, roof, [0, 1, 0]).pos[1] < roof[1] - 0.5, 'burned hulk roof buckles downward through crash_field.rs')

  // 4. Impact history caps at CRASH_MAX_IMPACTS (1024) by replacing the weakest blow, so 1025+ hits and hulks stay buildable,
  // and repairVehicle bumps repairEpoch so renderers rebuild immediately on the next hit instead of waiting 4 frames.
  const heavy = new VehicleDeformation()
  const hBody = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / per, born: { com: [0, 0, 0], size }, front: 0 }
  for (let i = 0; i < CRASH_MAX_IMPACTS + 10; i++) {
    heavy.recordImpact(9, hBody, [size[0] / per, 3, (i % 7) * 2], [1, 0, 0], 25 + (i % 40), 1500 + (i % 5) * 500)
  }
  const heavyState = heavy.get(9)
  assert.equal(heavyState.impactCount, CRASH_MAX_IMPACTS, 'impactCount caps at CRASH_MAX_IMPACTS (1024)')
  assert.ok(buildCrashField(heavyState, false), 'capped 1024-impact history still builds cleanly in crash_field.rs')
  const prevEpoch = heavyState.repairEpoch ?? 0
  heavy.repairVehicle(9)
  assert.equal(heavyState.repairEpoch, prevEpoch + 1, 'repairVehicle increments repairEpoch')
  assert.equal(heavyState.impactCount, 0)

  // 5. Refused builds (e.g. oversize texel volume) return null and surface `crashFieldStatus().last.failed` with zero 6-dent fallback.
  const oversize = { ...hulk, fineSize: new Float64Array([10000, 10000, 10000]), per: 1 }
  assert.equal(buildCrashField(oversize, false), null, 'oversize volume is refused by crash_field.rs')
  assert.ok(typeof crashFieldStatus().last?.failed === 'string' && crashFieldStatus().last.failed.length > 0, 'refused build surfaces crashFieldStatus().last.failed reason')
  assert.equal(crashCpuCounts.dents, 0, 'refused build triggers zero legacy dent evaluations')

  // 6. Static gate: zero mesh-car or voxel renderer imports deform.ts or evaluates 6-dent functions.
  const forbidden = /\b(deformPointCpu|deformPoint|deformSmooth|deformPosition|packDeformUniforms|packRestDeform|DEFORM_STRUCT|DEFORM_SMOOTH_WGSL)\b|['"]\.\.?\/deform\.ts['"]/
  for (const file of [
    'sculpted-car-runtime.ts', 'sculpted-car-runtime/damage.ts', 'sculpted-car-runtime/draw.ts', 'sculpted-view.ts', 'heat-field.ts',
    'oracle-glb.ts', 'husk-view.ts', 'husk-street.ts', 'pieces.ts', 'wheels.ts', 'puffs.ts',
    'living.ts', 'living/types.ts', 'living/cabin.ts', 'living/readout.ts', 'living/car-preset.ts', '../../kits/vehicles/living/state.ts', '../../kits/vehicles/living/controller.ts', '../../kits/vehicles/living/skin.ts', '../../kits/vehicles/living/damage.ts', '../../kits/vehicles/living/heard.ts', '../../kits/vehicles/living/frame.ts',
    'crash-field.ts',
  ]) {
    const src = readSource(new URL(file, pageDir), 'utf8')
    const hit = forbidden.exec(src)
    assert.equal(hit, null, `${file} must not reference retired 6-dent evaluator (found ${hit?.[0]})`)
  }
})
