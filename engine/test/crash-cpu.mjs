// The CPU reads the crash grid the car is drawn with (#1147). A mesh car's skin is bent by the core's crash field
// (`crash_field.rs`, drawn by `hero-mesh.ts`), while its wheels, picking and the engine vent bent by the six analytic
// dents of `deform.ts`, so after a few blows the wheels and the pick bounds drifted off the crumpled bodywork. Here a
// car takes nine blows (repeats on one spot, so the dents merge and the two models part) and every CPU reader is held
// against the grid's own texels, read straight from the core's memory:
//
// * `crashPointCpu` moves a point by the texel it stands on (texel centres) and by their mean between two;
// * `heroCrashMovePos` (picking) does the same for plain body panels in rest space, and matches the rig's documented
//   layout for the kidneys, the headlamps, the bridge between the kidneys, the bumper's spring-back, the door seam and
//   the hood's lift;
// * `wheelCrashBend` reads zero body move round every tyre (the field keeps their envelopes still), so the struck
//   corner's wheel bends by its `cornerDamage` alone, where the dents had pushed it into the arch;
// * while a grid is shown none of them evaluates the six dents, and without one (refused, legacy mode) they do, as
//   the renderer does.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VehicleDeformation, deformPointCpu } from '../page/deform.ts'
import { buildCrashField, CRASH_RIG_IN_FLOATS, crashCpuCounts, crashGridShown, crashPointCpu, hideCrashGrid, setCrashMode, showCrashGrid } from '../page/crash-field.ts'
import { getFineCore } from '../page/fine-core.ts'
import { heroCrashMovePos, heroPickMove } from '../page/hero-mesh.ts'
import { HERO_PART_ID, HERO_SUBROLES } from '../page/hero-limits.mjs'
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
  assert.ok(state.impactCount === 9 && state.dentCount <= 6, `${state.impactCount} impacts in ${state.dentCount} dents`)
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
  // Between texels on every axis (y and z as well as x), at the corner of eight, and clamped past the grid's edges.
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
  assert.equal(crashCpuCounts.dents - before.dents, 0, 'no dent evaluation while a grid is shown')
  // The two models part here: a point the grid crushed 8 fine cells that the dents move 2.
  const p = [176, 20, 20], field = crashPointCpu(state, p, [0, 1, 0]).pos, dents = deformPointCpu(p, [0, 1, 0], state).pos
  assert.ok(Math.hypot(...field.map((v, i) => v - dents[i])) > 2, `grid and dents disagree at ${p}: ${field} against ${dents}`)
})

test('picking moves each vertex as crashMove draws it: panels by the grid, kidneys and lamps whole, the bridge blended, the bumper sprung back, doors held under their seam, the hood lifted off its hinge', () => {
  setCrashMode('field')
  const state = crashed(), oracle = show(state), g = crashGridShown(state)
  assert.ok(g?.rig, 'the core returned a rig')
  const origin = [7, 8, 9], scale = 0.5, t = oracle.texel
  const before = { ...crashCpuCounts }
  // A plain body panel: rest = origin + fine * scale, moved by the texel's displacement times scale.
  for (const [x, y, z] of [[40, 5, 1], [43, 4, 2], [44, 6, 8], [10, 3, 0]]) {
    const fine = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t], rest = fine.map((v, i) => origin[i] + v * scale)
    const want = oracle.at(x, y, z).map((d, i) => rest[i] + d * scale)
    close(heroCrashMovePos(g, rest, 0, 0, HERO_PART_ID.BODY, origin, scale), want, 1e-5, `body panel at texel ${x},${y},${z}`)
    close(heroPickMove(state, rest, 0, 0, HERO_PART_ID.BODY, origin, scale), want, 1e-5, `picking at texel ${x},${y},${z}`)
  }
  // The rig as `crash_field.rs` documents it (RIG_OUT_FLOATS): group g's rotation columns at 16g (centre in each
  // fourth lane), translation at 16g + 12, presence at 16g + 15; the hood at 64; the seams at 72.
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
  // Kidneys and headlamps move whole, each by its own group.
  close(move([175.5, 17, 27], L.CHROME_METAL, P.FRONT_BUMPER), rigid(0, [175.5, 17, 27]), 1e-5, 'low kidney chrome')
  close(move([177, 20, 46], L.CHROME_METAL, P.FRONT_BUMPER), rigid(1, [177, 20, 46]), 1e-5, 'high kidney chrome')
  close(move([175, 19, 29], L.TRIM_MATTE, P.FRONT_BUMPER), rigid(0, [175, 19, 29]), 1e-5, 'low kidney slats inside its box')
  close(move([174, 26, 10], L.LAMP, P.LAMPS_FRONT, HERO_SUBROLES.LAMP.FL), rigid(2, [174, 26, 10]), 1e-5, 'front-left headlamp')
  close(move([174, 26, 62], L.LAMP, P.LAMPS_FRONT, HERO_SUBROLES.LAMP.FR), rigid(3, [174, 26, 62]), 1e-5, 'front-right headlamp')
  // At the grille's bridge (the kidneys' bisector, z = 36) chrome takes the mean of both kidneys' moves.
  const bridge = [176, 18, 36]
  close(move(bridge, L.CHROME_METAL, P.FRONT_BUMPER), mean2(rigid(0, bridge), rigid(1, bridge)), 1e-5, "the bridge's chrome")
  // Bumper paint far from the kidneys springs back out of the crush: the field's move less min(pop gain, cap / move).
  for (const q of [[178, 10, 4], [178, 12, 70]]) {
    const d = sampleOracle(oracle, q), len = Math.hypot(...d), back = Math.min(R[73], R[72] / Math.max(len, 1e-4))
    assert.ok(len > 1, `the crush moved the bumper corner at ${q} (${len})`)
    close(move(q, L.BODY_PAINT, P.FRONT_BUMPER), rest(q.map((v, i) => v + d[i] * (1 - back))), 1e-4, `bumper paint at ${q}`)
  }
  // A door holds still under the fender's bleed (move under seam z) and takes a real dent whole (over seam w).
  assert.ok(R[75] > R[74], `the door seam is set (${R[74]}..${R[75]})`)
  let still = 0, whole = 0
  for (let z = 0; z < oracle.dims[2]; z++) for (let y = 0; y < oracle.dims[1]; y++) for (let x = 0; x < oracle.dims[0]; x++) {
    const q = [(x + 0.5) * t, (y + 0.5) * t, (z + 0.5) * t], d = oracle.at(x, y, z), len = Math.hypot(...d)
    if (len > 1e-3 && len <= R[74]) { still++; close(move(q, L.BODY_PAINT, P.DOOR_FL), rest(q), 1e-5, `door at texel ${x},${y},${z} under the seam`) }
    else if (len >= R[75]) { whole++; close(move(q, L.BODY_PAINT, P.DOOR_FL), rest(q.map((v, i) => v + d[i])), 1e-4, `door at texel ${x},${y},${z} over the seam`) }
  }
  assert.ok(still > 0 && whole > 0, `doors checked still at ${still} texels and whole at ${whole}`)
  // The hood: at the hinge exactly the field's move; at the lip lifted by t * mix(low lift, high lift, s) body cells.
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
  assert.equal(crashCpuCounts.dents - before.dents, 0, 'no dent evaluation while a grid is shown')
})

test('wheels read no body move round a tyre under the grid: the struck corner bends by its cornerDamage alone', () => {
  setCrashMode('field')
  const state = crashed()
  const geometry = (hub) => ({ alongX: true, outLocalLat: hub[2] < size[2] / 2 ? -1 : 1, sideSign: hub[2] < size[2] / 2 ? -1 : 1, longSign: 1, radius, width, steers: hub[0] > size[0] / 2 })
  const bend = (hub) => wheelCrashBend(state, hub, per, geometry(hub), { offset: [0, 0, 0], camber: 0, toe: 0, tilt: 0 })
  // Without a grid (before the renderer's first build) the dents push the front-left tyre into its arch.
  const dentBend = bend(hubs[0])
  show(state)
  const before = { ...crashCpuCounts }
  const fl = bend(hubs[0])
  assert.ok(state.cornerDamage[0] > 0.45 && state.cornerDamage[2] < 0.45, `the front-left corner is wrecked and the rear left whole (${[...state.cornerDamage]})`)
  // Each hub's bend is its cornerDamage branch alone (zero when under 0.45): the samples round the tyre read nothing.
  for (const hub of hubs) {
    const geo = geometry(hub), got = bend(hub), corner = (geo.steers ? 0 : 2) + (geo.sideSign > 0 ? 1 : 0)
    const cd = state.cornerDamage[corner] > 0.45 ? Math.min(1, (state.cornerDamage[corner] - 0.45) / 0.55) : -1
    const want = cd < 0 ? { offset: [0, 0, 0], camber: 0, toe: 0 }
      : { offset: [-(0.12 + 0.10 * cd), 0.08 + 0.06 * cd, -(0.14 + 0.08 * cd) * geo.outLocalLat], camber: 0.14 + 0.04 * cd, toe: geo.sideSign * (0.05 + 0.04 * cd) }
    close(got.offset, want.offset, 1e-9, `hub ${hub} offset`)
    assert.ok(Math.abs(got.camber - want.camber) < 1e-9 && Math.abs(got.toe - want.toe) < 1e-9, `hub ${hub} camber ${got.camber}, toe ${got.toe}`)
  }
  assert.ok(Math.abs(dentBend.camber - fl.camber) > 0.01 || Math.abs(dentBend.offset[2] - fl.offset[2]) > 0.01,
    `the dents bent the front-left wheel differently (camber ${dentBend.camber.toFixed(3)} against ${fl.camber.toFixed(3)}, lateral ${dentBend.offset[2].toFixed(3)} against ${fl.offset[2].toFixed(3)})`)
  assert.equal(crashCpuCounts.dents - before.dents, 0, 'no dent evaluation while a grid is shown')
})

test('with no grid shown (refused, legacy mode, never struck through the core) the CPU follows the dents as the renderer does', () => {
  const state = crashed(), p = [176, 20, 20]
  show(state)
  setCrashMode('legacy')
  assert.equal(crashGridShown(state), undefined, 'legacy mode draws the dents')
  let before = crashCpuCounts.dents
  assert.deepEqual(crashPointCpu(state, p, [0, 1, 0]).pos, deformPointCpu(p, [0, 1, 0], state).pos)
  assert.equal(crashCpuCounts.dents, before + 1)
  setCrashMode('field')
  assert.ok(crashGridShown(state), 'field mode shows the grid again')
  // A renderer drops only the grid it showed: a replacement renderer's newer grid stays (a lost device's late teardown).
  const older = crashGridShown(state)
  show(state)
  const newer = crashGridShown(state)
  assert.notEqual(newer, older)
  hideCrashGrid(state, older)
  assert.equal(crashGridShown(state), newer, "dropping an older grid leaves the newer renderer's")
  hideCrashGrid(state, newer)
  assert.equal(crashGridShown(state), undefined, 'a dropped grid leaves the dents')
  // Dent-only states (blasts, splits: no impacts) never read a grid.
  const blast = { ...state, impactCount: 0 }
  before = crashCpuCounts.dents
  crashPointCpu(blast, p, [0, 1, 0])
  assert.equal(crashCpuCounts.dents, before + 1)
})
