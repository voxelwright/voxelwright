// Automated regression gate for #1147: every mesh-car and CPU deformation consumer reads the Rust/Wasm crash field
// (`crash_field.rs`) and NEVER falls back to the retired 6-analytic-sphere evaluator (`deform.ts`).
//
// After nine blows (including repeats on one spot where legacy 6-dent merging diverged from the field), this verifies:
// * `crashPointCpu` moves every point by the exact `crash_field.rs` texel (at centres, face/edge/corner means, and
//   clamped past edges), with zero 6-dent evaluations;
// * `heroCrashMovePos` / `heroPickMove` (picking) matches `crashMove`'s panels, rigid kidneys/headlamps, bridge blend,
//   bumper spring-back, door seam gate, and hood lift against the core's own texels and rig layout;
// * `wheelCrashBend` reads zero body move round every tyre under the crash grid (the field keeps tyre envelopes still),
//   so the struck corner's wheel bends by its `cornerDamage` alone;
// * `engineVent` invalidates and updates its cached vent origin when the shown crash grid changes at the same revision;
// * burned-hulk states with a zero-volume cabin box (`[0,0,0,0,0,0]`) build valid crash grids that buckle the roof;
// * `engine/page/deform.ts` is deleted, `setCrashMode('legacy')` throws `RangeError`, no mesh/voxel renderer references
//   legacy 6-dent functions, and when no grid is shown CPU readers return rest `p` unchanged (matching the shaders).
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  buildCrashField, CRASH_MAX_IMPACTS, CRASH_RIG_IN_FLOATS, crashCpuCounts, crashFieldStatus, crashGridShown, crashPointCpu,
  hideCrashGrid, pushCrashImpact, setCrashMode, showCrashGrid, VehicleDeformation,
} from '../page/crash-field.ts'
import { getFineCore } from '../page/fine-core.ts'
import { heroCrashMovePos, heroPickMove } from '../page/hero-mesh.ts'
import { HERO_PART_ID, HERO_SUBROLES } from '../page/hero-limits.mjs'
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

test('picking moves each vertex as crashMove draws it: panels by the grid, kidneys and lamps whole, the bridge blended, the bumper sprung back, doors held under their seam, the hood lifted off its hinge', () => {
  const state = crashed(), oracle = show(state), g = crashGridShown(state)
  assert.ok(g?.rig, 'the core returned a rig')
  const origin = [7, 8, 9], scale = 0.5, t = oracle.texel
  const before = { ...crashCpuCounts }
  for (const [x, y, z] of [[40, 5, 1], [43, 4, 2], [44, 6, 8], [10, 3, 0]]) {
    const fine = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t], rest = fine.map((v, i) => origin[i] + v * scale)
    const want = oracle.at(x, y, z).map((d, i) => rest[i] + d * scale)
    close(heroCrashMovePos(g, rest, 0, 0, HERO_PART_ID.BODY, origin, scale), want, 1e-5, `body panel at texel ${x},${y},${z}`)
    close(heroPickMove(state, rest, 0, 0, HERO_PART_ID.BODY, origin, scale), want, 1e-5, `picking at texel ${x},${y},${z}`)
  }
  const R = g.rig, rest = p => p.map((v, i) => origin[i] + v * scale), fine = r => r.map((v, i) => (v - origin[i]) / scale)
  const rigid = (k, q) => {
    const b = 16 * k, c = [R[b + 3], R[b + 7], R[b + 11]], d = q.map((v, i) => v - c[i])
    return [0, 1, 2].map(a => origin[a] + (c[a] + R[b + 12 + a] + R[b + a] * d[0] + R[b + 4 + a] * d[1] + R[b + 8 + a] * d[2]) * scale)
  }
  for (const k of [0, 1, 2, 3]) assert.equal(R[16 * k + 15], 1, `rig group ${k} is present`)
  const turn = Math.max(...[0, 1, 2].flatMap(a => [0, 1, 2].map(j => Math.abs(R[a * 4 + j] - R[j * 4 + a]))))
  assert.ok(turn > 1e-4, `the low kidney turns (asymmetry ${turn}), so a transposed rotation would show`)
  const L = { BODY_PAINT: 0, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4 }, P = HERO_PART_ID
  const move = (p, layer, part, sub = 0) => heroCrashMovePos(g, rest(p), layer, sub, part, origin, scale)
  close(move([175.5, 17, 27], L.CHROME_METAL, P.FRONT_BUMPER), rigid(0, [175.5, 17, 27]), 1e-5, 'low kidney chrome')
  close(move([177, 20, 46], L.CHROME_METAL, P.FRONT_BUMPER), rigid(1, [177, 20, 46]), 1e-5, 'high kidney chrome')
  close(move([175, 19, 29], L.TRIM_MATTE, P.FRONT_BUMPER), rigid(0, [175, 19, 29]), 1e-5, 'low kidney slats inside its box')
  close(move([174, 26, 10], L.LAMP, P.LAMPS_FRONT, HERO_SUBROLES.LAMP.FL), rigid(2, [174, 26, 10]), 1e-5, 'front-left headlamp')
  close(move([174, 26, 62], L.LAMP, P.LAMPS_FRONT, HERO_SUBROLES.LAMP.FR), rigid(3, [174, 26, 62]), 1e-5, 'front-right headlamp')
  const bridge = [176, 18, 36]
  close(move(bridge, L.CHROME_METAL, P.FRONT_BUMPER), mean2(rigid(0, bridge), rigid(1, bridge)), 1e-5, "the bridge's chrome")
  for (const q of [[178, 10, 4], [178, 12, 70]]) {
    const d = sampleOracle(oracle, q), len = Math.hypot(...d), back = Math.min(R[73], R[72] / Math.max(len, 1e-4))
    assert.ok(len > 1, `the crush moved the bumper corner at ${q} (${len})`)
    close(move(q, L.BODY_PAINT, P.FRONT_BUMPER), rest(q.map((v, i) => v + d[i] * (1 - back))), 1e-4, `bumper paint at ${q}`)
  }
  assert.ok(R[75] > R[74], `the door seam is set (${R[74]}..${R[75]})`)
  let still = 0, whole = 0
  for (let z = 0; z < oracle.dims[2]; z++) for (let y = 0; y < oracle.dims[1]; y++) for (let x = 0; x < oracle.dims[0]; x++) {
    const q = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t], d = oracle.at(x, y, z), len = Math.hypot(...d)
    if (len > 1e-3 && len <= R[74]) { still++; close(move(q, L.BODY_PAINT, P.DOOR_FL), rest(q), 1e-5, `door at texel ${x},${y},${z} under the seam`) }
    else if (len >= R[75]) { whole++; close(move(q, L.BODY_PAINT, P.DOOR_FL), rest(q.map((v, i) => v + d[i])), 1e-4, `door at texel ${x},${y},${z} over the seam`) }
  }
  assert.ok(still > 0 && whole > 0, `doors checked still at ${still} texels and whole at ${whole}`)
  const hoodAt = (x, z) => [move([x, 34, z], L.BODY_PAINT, P.BODY), move([x, 34, z], L.BODY_PAINT, P.HOOD)]
  const [hingeField, hinge] = hoodAt(120, 20)
  close(hinge, hingeField, 1e-6, 'the hood at its hinge')
  for (const z of [20, 36, 60]) {
    const [lipField, lip] = hoodAt(176, z), q = fine(rest([176, 34, z]))
    const along = Math.min(1, Math.max(0, (q[0] - R[64]) / Math.max(R[65] - R[64], 1))), s = Math.min(1, Math.max(0, (q[2] - R[68]) / Math.max(R[69] - R[68], 1)))
    const lift = along * (R[66] + (R[67] - R[66]) * s) * scale
    assert.ok(lift > 0.05, `the fixture lifts the hood's lip at z ${z} (${lift})`)
    close(lip, [lipField[0], lipField[1] + lift, lipField[2]], 1e-5, `the hood's lip at z ${z}`)
  }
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
  assert.deepEqual(heroPickMove(state, p, 0, 0, HERO_PART_ID.BODY, [0, 0, 0], 1), p)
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
    'hero-mesh.ts', 'hero-mesh/format.ts', 'hero-mesh/occupancy.ts', 'hero-mesh/materials.ts', 'hero-mesh/shaders.ts', 'hero-mesh/carve.ts', 'hero-mesh/heat.ts', 'hero-mesh/renderer.ts',
    'oracle-glb.ts', 'husk-view.ts', 'husk-street.ts', 'pieces.ts', 'wheels.ts', 'puffs.ts',
    'living.ts', 'living/types.ts', 'living/cabin.ts', 'living/readout.ts', 'living/car-preset.ts', '../../kits/vehicles/living/state.ts', '../../kits/vehicles/living/controller.ts', '../../kits/vehicles/living/skin.ts', '../../kits/vehicles/living/damage.ts', '../../kits/vehicles/living/heard.ts', '../../kits/vehicles/living/frame.ts',
    'crash-field.ts',
  ]) {
    const src = readFileSync(new URL(file, pageDir), 'utf8')
    const hit = forbidden.exec(src)
    assert.equal(hit, null, `${file} must not reference retired 6-dent evaluator (found ${hit?.[0]})`)
  }
})
