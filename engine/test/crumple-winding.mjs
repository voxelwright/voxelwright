// No plate of a crumpled car may turn its skin inside out (#2590): a turned triangle is drawn from behind, as a dark hole
// or a spike. The crash grid squeezes steel to a third of its length, and there a fold that is a little too steep carries
// one corner of a long thin triangle past the other two.
//
// The blows go through the page's own `recordImpact` and the real grid of core.wasm; the vertices move by the CPU mirror
// that `vehicle-damage-crumple.mjs` holds against the shader. Counted are triangles 3 mm high or more (less is not seen)
// that the grid alone leaves facing well forward and the plates turn over. Two meshes: long thin triangles laid over the
// car's box, which any checkout can run, and the car's own model where its package is on this machine.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildCrashField, sampleCrashGrid, showCrashGrid, VehicleDeformation } from '../page/crash-field.ts'
import { useFineCore } from '../page/fine-core.ts'
import { decodeSculptedGlb, decodeSculptedVlod, SCULPTED_VERTEX_STRIDE } from '../page/sculpted-car-decode.ts'
import { VALOR_DUELIST_MANIFEST as CAR } from '../page/sculpted-car-manifest.ts'
import { computeSculptedCrashTransform } from '../page/vehicle-damage-bridge.ts'
import { sculptedCrashRestBox } from '../page/vehicle-damage-map.ts'
import { crumpled, facets, isRigid, withPanelFold } from './lib/crumple-mirror.mjs'

const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../page/core.wasm', import.meta.url)), {})
useFineCore(instance.exports)

const SIZE = [48, 17, 21], MM = 25 // a fine cell is 25 mm
const twice = (...blow) => [blow, blow]
/** Where on the car's box, which way the push goes, how fast (cells a second: 220 is 79 km/h). */
const BLOWS = {
  'two rear left': twice([0, 0.4, 0.05], [1, 0, 0], 220),
  'three rear': [...twice([0, 0.4, 0.5], [1, 0, 0], 150), [[0, 0.4, 0.5], [1, 0, 0], 150]],
  'two on the nose': twice([1, 0.4, 0.5], [-1, 0, 0], 200),
  'two on a front corner, askew': twice([1, 0.3, 0.9], [-0.8, 0, -0.6], 180),
  'two on a door': twice([0.5, 0.4, 1], [0, 0, -1], 180),
  'all round': [[[0, 0.4, 0.05], [1, 0, 0], 200], [[1, 0.4, 0.9], [-1, 0, 0], 200], [[0.3, 0.4, 0], [0, 0, 1], 200], [[0.2, 1, 0.5], [0, -1, 0], 160]],
}
const rest = sculptedCrashRestBox(SIZE, undefined, CAR.id)
function crash(blows) {
  const hits = new VehicleDeformation()
  let s
  for (const [where, into, speed] of blows) {
    s = hits.recordImpact(1, { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / rest.per, born: { com: [0, 0, 0], size: rest.size }, front: 0 },
      where.map((v, a) => v * rest.size[a] / rest.per), into.map((v) => -v), speed, 40_000)
  }
  const grid = showCrashGrid(s, buildCrashField(s, false))
  return { grid, extent: grid.dims.map((d) => d * grid.texel), to: computeSculptedCrashTransform(CAR, SIZE, s, rest.low) }
}

/** Long thin triangles of a pressed panel, 3 to 12 mm high and 4 to 30 cm long, lying every way over five sides of the box. */
function sheets(extent) {
  let seed = 0x2590
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
  const pos = []
  for (const [axis, side] of [[0, 0.02], [0, 0.98], [1, 0.75], [2, 0.03], [2, 0.97]]) {
    const [u, v] = [0, 1, 2].filter((a) => a !== axis)
    for (let i = 0; i < 8000; i++) {
      const turn = rnd() * Math.PI, long = (40 + 260 * rnd()) / MM, high = (3 + 9 * rnd()) / MM, foot = rnd() * long
      const at = [0, 0, 0]
      at[axis] = side * extent[axis]; at[u] = (0.05 + 0.9 * rnd()) * extent[u]; at[v] = (0.05 + 0.9 * rnd()) * extent[v]
      for (const [a, b] of [[0, 0], [long, 0], [foot, high]]) {
        const p = [...at]
        p[u] += a * Math.cos(turn) - b * Math.sin(turn); p[v] += a * Math.sin(turn) + b * Math.cos(turn)
        pos.push(...p)
      }
    }
  }
  const n = pos.length / 3
  return { pos, ids: new Uint8Array(n * 2), idx: Uint32Array.from({ length: n }, (_, i) => i), n, placed: true }
}
function fromModel(geo, idx) {
  const d = new DataView(geo), n = geo.byteLength / SCULPTED_VERTEX_STRIDE, pos = new Float32Array(n * 3), ids = new Uint8Array(n * 2)
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) pos[i * 3 + a] = d.getFloat32(i * SCULPTED_VERTEX_STRIDE + a * 4, true)
    ids[i * 2] = d.getUint8(i * SCULPTED_VERTEX_STRIDE + 40); ids[i * 2 + 1] = d.getUint8(i * SCULPTED_VERTEX_STRIDE + 43)
  }
  return { pos, ids, idx, n, placed: false }
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
/** The normal of a triangle, twice its area long. */
const facing = (P, i, j, k) => {
  const a = [0, 1, 2].map((c) => P[j * 3 + c] - P[i * 3 + c]), b = [0, 1, 2].map((c) => P[k * 3 + c] - P[i * 3 + c])
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
const apart = (P, i, j) => Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2])

function turned(mesh, { grid, extent, to }) {
  const whole = new Float64Array(mesh.n * 3), byGrid = new Float64Array(mesh.n * 3), drawn = new Float64Array(mesh.n * 3), hit = new Uint8Array(mesh.n)
  for (let i = 0; i < mesh.n; i++) {
    const p = [0, 1, 2].map((a) => (mesh.placed ? mesh.pos[i * 3 + a] : to.crashOrigin[a] + mesh.pos[i * 3 + a] * to.crashScale)), bone = mesh.ids[i * 2], part = mesh.ids[i * 2 + 1]
    let g = [0, 0, 0], d = g
    if (!isRigid(bone, part)) {
      const push = sampleCrashGrid(grid, p)
      if (Math.hypot(push[0], push[1], push[2]) > 0.4) hit[i] = 1
      g = withPanelFold(p, push, part, bone, extent); d = crumpled(p, push, part, bone, extent)
    }
    for (let a = 0; a < 3; a++) { whole[i * 3 + a] = p[a]; byGrid[i * 3 + a] = p[a] + g[a]; drawn[i * 3 + a] = p[a] + d[a] }
  }
  const r = { moved: 0, over: 0, cm2: 0 }
  for (let k = 0; k < mesh.idx.length; k += 3) {
    const t = [mesh.idx[k], mesh.idx[k + 1], mesh.idx[k + 2]]
    if (!hit[t[0]] && !hit[t[1]] && !hit[t[2]]) continue
    const n = facing(whole, ...t), area = Math.hypot(...n)
    if (area / Math.max(apart(whole, t[0], t[1]), apart(whole, t[1], t[2]), apart(whole, t[0], t[2])) * MM < 2.99) continue
    r.moved++
    const g = facing(byGrid, ...t), d = facing(drawn, ...t)
    if (dot(g, n) > 0.3 * area * Math.hypot(...g) && dot(d, n) < 0) { r.over++; r.cm2 += area / 2 * (MM / 10) ** 2 }
  }
  return r
}

const crashes = Object.entries(BLOWS).map(([name, blows]) => [name, crash(blows)])
function check(what, mesh) {
  const all = { moved: 0, over: 0, cm2: 0 }
  for (const [name, c] of crashes) {
    const r = turned(mesh ?? sheets(c.extent), c)
    all.moved += r.moved; all.over += r.over; all.cm2 += r.cm2
    if (process.env.VW_WINDING) console.log(`       ${what}, ${name}: ${r.over} of ${r.moved}, ${r.cm2.toFixed(0)} cm2`)
  }
  console.log(`       ${what}: ${all.over} of ${all.moved} (${(all.over / all.moved * 1000).toFixed(2)} in 1,000), ${all.cm2.toFixed(0)} cm2`)
  return all
}
const all = {}
all.sheets = check('sheets')
const dir = join(homedir(), '.cache/vw-ship-valor/valor_duelist')
const file = (name) => { const b = readFileSync(join(dir, name)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }
if (existsSync(join(dir, 'valor_duelist_hi.glb'))) {
  const hero = await decodeSculptedGlb(file('valor_duelist_hi.glb'), { materials: CAR.materials, rig: CAR.rig, display: CAR.display, defaultDoorOpenDegrees: CAR.door.defaultOpenDegrees, tierKind: 'hero', plates: CAR.plates })
  all.L0 = check('model L0', fromModel(hero.geo, hero.indices))
  for (const tier of (await decodeSculptedVlod(file('valor_duelist_base.vlod'), { manifest: CAR, plates: CAR.plates })).tiers) all[`L${tier.level}`] = check(`model L${tier.level}`, fromModel(tier.geo, tier.indices))
}

// The plates' own slope. The grid may leave a third of a panel's length, so plates steeper than a third could carry one
// end of a triangle past the other by themselves.
let steepest = 0
{
  const extent = crashes[0][1].extent, step = 0.05
  let seed = 7
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
  for (let i = 0; i < 200_000; i++) {
    const p = extent.map((e) => rnd() * e), way = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5], far = 30 * rnd() / Math.hypot(...way), push = way.map((v) => v * far)
    const off = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5], by = step / Math.hypot(...off), a = facets(p, push, extent), b = facets(p.map((v, c) => v + off[c] * by), push, extent)
    steepest = Math.max(steepest, Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / step)
  }
}
console.log(`       steepest slope of the plates under any one push: ${steepest.toFixed(3)}`)
assert.ok(steepest < 1 / 3, `the plates' own slope stays under the third of its length the grid leaves a panel: ${steepest.toFixed(3)}`)
// Near the eye (the sheets, L0, L1) two triangles in a thousand; the coarse levels, whose triangles are longer and are
// drawn from 20 m, five. The plates of the first version turned 5 to 43 in a thousand over.
for (const [name, most] of [['sheets', 2], ['L0', 2], ['L1', 2], ['L2', 5], ['L3', 5], ['L4', 5]]) {
  const r = all[name]
  if (!r) continue
  assert.ok(r.moved >= (name === 'L4' ? 300 : 5000), `${name}: the blows move enough skin to judge: ${r.moved}`)
  assert.ok(r.over / r.moved * 1000 <= most, `${name}: the plates turn at most ${most} triangles in 1,000 inside out: ${(r.over / r.moved * 1000).toFixed(2)}`)
}
console.log(`crumple-winding ok${all.L0 ? '' : ' (no car package here: sheets alone)'}`)
