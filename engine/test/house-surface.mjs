#!/usr/bin/env node
// The mouldings of a building made whole from rules, drawn on its own grid (#2580, page/house-surface.ts).
//
//   node engine/test/house-surface.mjs   the shipped `houseHit` on a front cut in quarter cells of the world's grid, on
//                                        Chrome's software WebGPU adapter (no GPU turn), beside the front as it was told
//
// The front is told in a grid of its own, turned against the world's, and cut as core/src/houses cuts one: a quarter cell of
// the world is held when its middle is inside a solid. Every ray is asked where it meets the solids themselves, and that is
// what the picture must show: the face of the solid, where the solid is. Without `houseHit` (the picture before) it must fail.
import { createServer } from 'node:http'
import { CHROME, launchChrome } from './kit.mjs'
import { HOUSE_GRID, HOUSE_SURFACE } from '../page/house-surface.ts'
import { WALL_AT, WALL_BIN, WALL_PLANE, WALL_SIDE, WALL_SLOTS, WALL_SURFACE, WALL_WORDS } from '../page/wall-surface.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** Of the rays that meet an upright face clear of its edges: how many must be drawn facing as it does, and within a centimetre of it. */
const BOUNDS = { facing: 0.95, place: 0.95 }
const CONCRETE = 7, BRICK = 8, GLASS = 11, UNIFORM = 0x80000000, WHOLE = 0x40000000
const N = 28, Q = N * 4, RAYS = 160

/** Two grids: the front's own, and one turned a further eighth where a bay's side slants. Boxes: [grid, a, o, y] in quarter cells. */
const front = (degrees) => {
  const turn = (degrees * Math.PI) / 180, origin = [6.3 + (degrees > 0 ? 5 : 0), degrees > 0 ? 5.2 : 13.1]
  const at = (a, o, t = turn, from = origin) => [from[0] + (a * Math.cos(t) - o * Math.sin(t)) / 4, from[1] + (a * Math.sin(t) + o * Math.cos(t)) / 4]
  const grids = [
    { from: origin, turn, a: [0, 72], o: [-24, 40], y: [0, 100] },
    { from: at(48, -14), turn: turn + Math.PI / 4, a: [0, 20], o: [0, 5], y: [0, 100] },
  ]
  const boxes = [
    [0, [0, 48], [0, 40], [0, 100]], [0, [8, 20], [-4, 0], [0, 100]], [0, [11, 17], [-6, 0], [0, 100]],
    [0, [0, 48], [-7, 0], [40, 46]], [0, [0, 48], [-3, 0], [47, 49]], [0, [30, 31], [-2, 0], [0, 40]], [0, [34, 40], [-1, 0], [0, 40]],
    [1, [0, 20], [0, 5], [0, 100]],
  ]
  return { grids, boxes, degrees }
}
const local = (g, x, z) => {
  const dx = (x - g.from[0]) * 4, dz = (z - g.from[1]) * 4, c = Math.cos(g.turn), s = Math.sin(g.turn)
  return [dx * c + dz * s, dz * c - dx * s]
}
function scene(degrees, side, near, pane = 0) {
  const { grids, boxes: walls } = front(degrees), boxes = pane ? [[0, [0, 48], [4, 4 + pane], [0, 100]]] : walls, pool = new Uint32Array(N ** 3 * 3)
  const held = (x, y, z) => boxes.some(([i, a, o, h]) => {
    const [u, w] = local(grids[i], (x + 0.5) / 4, (z + 0.5) / 4)
    return u >= a[0] && u < a[1] && w >= o[0] && w < o[1] && y >= h[0] && y < h[1]
  })
  for (let y = 0; y < Q; y++) for (let z = 0; z < Q; z++) for (let x = 0; x < Q; x++) {
    if (!held(x, y, z)) continue
    const cell = (x >> 2) + N * ((z >> 2) + N * (y >> 2)), bit = (x & 3) + 4 * ((z & 3) + 4 * (y & 3))
    pool[cell * 3 + (bit >> 5)] |= 1 << (bit & 31)
    pool[cell * 3 + 2] = UNIFORM | (pane ? GLASS : BRICK)
  }
  const g = grids[0], c = Math.cos(g.turn), s = Math.sin(g.turn)
  const point = (a, o, y) => [g.from[0] + (a * c - o * s) / 4, y / 4, g.from[1] + (a * s + o * c) / 4]
  const words = [...grids.flatMap((l, i) => [l.from[0], l.from[1], Math.cos(l.turn), Math.sin(l.turn), ...l.a, ...l.o, l.y[0] / 4, l.y[1] / 4, i ? 0 : grids.length - 1, 0]), grids.length]
  return { pane, name: `${pane ? `a pane ${pane} thick at ` : ''}${degrees} degrees, seen from ${side < 0 ? 'the left' : side > 0 ? 'the right' : 'the front'}${near ? ' up close' : ''}`, grids, boxes, pool, words, eye: point(30 + side * 90, near ? -40 : -90, 36), aim: point(30, 0, 40), along: [c, 0, s] }
}
/**
 * Mixed whole-cell wall + quarter-cell sill/belt-course seam scene (#2580):
 * whole 10 cm wall rows (y = 8..39 q and 48..95 q) meet a quarter-cell trim/window band (y = 40..47 q) on a
 * rotated wall, with a flat whole-cell CONCRETE sidewalk in front (y = 4..7 q). Verifies both `wallHit` (`seamCap`)
 * and `houseHit` (`capFace`) project exposed 10 cm horizontal step dashes onto the upright wall normal while keeping
 * flat sidewalks and projecting sill ledges horizontal.
 */
function seamScene(degrees, lookUp) {
  const turn = (degrees * Math.PI) / 180, origin = [6.3 + (degrees > 0 ? 5 : 0), degrees > 0 ? 5.2 : 13.1]
  const c = Math.cos(turn), s = Math.sin(turn)
  const point = (a, o, y) => [origin[0] + (a * c - o * s) / 4, y / 4, origin[1] + (a * s + o * c) / 4]
  const grids = [{ from: origin, turn, a: [0, 72], o: [-24, 40], y: [8, 96] }]
  // Ground-truth solids: main wall [0,48]x[0,40]x[8,96], projecting belt/sill [16,32]x[-3,0]x[40,44], sidewalk [0,48]x[-24,0]x[4,8].
  const boxes = [
    [0, [0, 48], [0, 40], [8, 96]],
    [0, [16, 32], [-3, 0], [40, 44]],
    [0, [0, 48], [-24, 0], [4, 8]],
  ]
  const pool = new Uint32Array(N ** 3 * 3)
  const setWhole = (cx, cy, cz, mat) => {
    const cell = cx + N * (cz + N * cy)
    pool[cell * 3] = 0xffffffff
    pool[cell * 3 + 1] = 0xffffffff
    pool[cell * 3 + 2] = UNIFORM | WHOLE | mat
  }
  // 1. Whole-cell rows (10 cm grid, exact match to bay.rs / houses/build.rs): wall below/above seam + sidewalk at cy=1.
  for (let cy = 1; cy < 24; cy++) {
    if (cy === 10 || cy === 11) continue
    for (let cz = 0; cz < N; cz++) for (let cx = 0; cx < N; cx++) {
      const [u, w] = local(grids[0], cx + 0.5, cz + 0.5)
      if (cy === 1) {
        if (u >= 0 && u < 48 && w >= -24 && w < 0) setWhole(cx, cy, cz, CONCRETE)
      } else if (u >= 0 && u < 48 && w >= 0 && w < 40) {
        setWhole(cx, cy, cz, BRICK)
      }
    }
  }
  // 2. Quarter-cell rows (2.5 cm grid, cy=10..11 => y=40..47 q): flush wall + projecting sill/belt at [16,32]x[-3,0]x[40,44].
  for (let y = 40; y < 48; y++) for (let z = 0; z < Q; z++) for (let x = 0; x < Q; x++) {
    const [u, w] = local(grids[0], (x + 0.5) / 4, (z + 0.5) / 4)
    const inWall = u >= 0 && u < 48 && w >= 0 && w < 40
    const inSill = y < 44 && u >= 16 && u < 32 && w >= -3 && w < 0
    if (!inWall && !inSill) continue
    const cell = (x >> 2) + N * ((z >> 2) + N * (y >> 2)), bit = (x & 3) + 4 * ((z & 3) + 4 * (y & 3))
    pool[cell * 3 + (bit >> 5)] |= 1 << (bit & 31)
    pool[cell * 3 + 2] = UNIFORM | BRICK
  }
  const words = [origin[0], origin[1], c, s, 0, 72, -24, 40, 2, 24, 0, 0, 1]
  const mid = point(24, 0, 0)
  // Front wall plane (outward normal = (s, -c), half-length = 6 cells, base = 2, eave = 24).
  const plane = [mid[0], mid[2], 6.0, s, -c, 2.0, 24.0, 0, 0, 0]
  return {
    seam: true,
    lookUp,
    name: `whole-vs-quarter seam at ${degrees} degrees (${lookUp ? 'looking up' : 'looking down'})`,
    grids, boxes, pool, words, plane,
    eye: point(24, -44, lookUp ? 18 : 58),
    aim: point(24, 0, lookUp ? 44 : 29),
    along: [c, 0, s],
  }
}
/**
 * Realistic rotated facade combining whole-cell wall rows with fine-cell projecting belt, sill, lintel,
 * vertical jamb casings, and a deep 6-quarter recessed window opening (#2580). Verifies:
 * 1. Real projecting belt/sill/lintel undersides and tops keep horizontal faces (<= 1% corrupted),
 * 2. Vertical jamb edges beside recessed whole-cell walls resolve onto the upright front normal (>= 96%),
 * 3. Deep recessed window reveals keep their sideways reveal normal (>= 95%, never flattened).
 */
function facadeScene(degrees, lookUp) {
  const turn = (degrees * Math.PI) / 180, origin = [6.3 + (degrees > 0 ? 5 : 0), degrees > 0 ? 5.2 : 13.1]
  const c = Math.cos(turn), s = Math.sin(turn)
  const point = (a, o, y) => [origin[0] + (a * c - o * s) / 4, y / 4, origin[1] + (a * s + o * c) / 4]
  const grids = [{ from: origin, turn, a: [0, 72], o: [-24, 40], y: [8, 96] }]
  const boxes = [
    [0, [0, 48], [0, 40], [8, 44]],
    [0, [0, 48], [0, 40], [68, 96]],
    [0, [0, 18], [0, 40], [44, 68]],
    [0, [30, 48], [0, 40], [44, 68]],
    [0, [18, 30], [6, 40], [44, 68]],
    [0, [0, 48], [-3, 0], [24, 28]],
    [0, [15, 33], [-3, 0], [40, 44]],
    [0, [15, 33], [-2, 0], [68, 72]],
    [0, [15, 18], [-2, 2], [44, 68]],
    [0, [30, 33], [-2, 2], [44, 68]],
  ]
  const pool = new Uint32Array(N ** 3 * 3)
  const isFine = new Uint8Array(N ** 3)
  const fineTouch = (u, w, y) =>
    (y >= 24 && y < 28 && u >= 0 && u < 48 && w >= -3 && w < 2) ||
    (y >= 40 && y < 44 && u >= 15 && u < 33 && w >= -3 && w < 2) ||
    (y >= 68 && y < 72 && u >= 15 && u < 33 && w >= -2 && w < 2) ||
    (y >= 44 && y < 68 && ((u >= 15 && u < 18) || (u >= 30 && u < 33)) && w >= -2 && w < 2) ||
    (y >= 44 && y < 68 && u >= 18 && u < 30 && w >= -3 && w < 6)
  for (let y = 8; y < 96; y++) for (let z = 0; z < Q; z++) for (let x = 0; x < Q; x++) {
    const [u, w] = local(grids[0], (x + 0.5) / 4, (z + 0.5) / 4)
    if (fineTouch(u, w, y)) isFine[(x >> 2) + N * ((z >> 2) + N * (y >> 2))] = 1
  }
  for (let cy = 2; cy < 24; cy++) for (let cz = 0; cz < N; cz++) for (let cx = 0; cx < N; cx++) {
    const cell = cx + N * (cz + N * cy)
    if (isFine[cell]) continue
    const [u, w] = local(grids[0], cx + 0.5, cz + 0.5)
    if (u >= 0 && u < 48 && w >= 0 && w < 40) {
      pool[cell * 3] = 0xffffffff
      pool[cell * 3 + 1] = 0xffffffff
      pool[cell * 3 + 2] = UNIFORM | WHOLE | BRICK
    }
  }
  const heldQ = (u, w, y) => {
    if (y >= 44 && y < 68 && u >= 18 && u < 30 && w >= -3 && w < 6) return false
    if (u >= 0 && u < 48 && w >= 0 && w < 40 && y >= 8 && y < 96) return true
    if (y >= 24 && y < 28 && u >= 0 && u < 48 && w >= -3 && w < 0) return true
    if (y >= 40 && y < 44 && u >= 15 && u < 33 && w >= -3 && w < 0) return true
    if (y >= 68 && y < 72 && u >= 15 && u < 33 && w >= -2 && w < 0) return true
    if (y >= 44 && y < 68 && ((u >= 15 && u < 18) || (u >= 30 && u < 33)) && w >= -2 && w < 2) return true
    return false
  }
  for (let y = 8; y < 96; y++) for (let z = 0; z < Q; z++) for (let x = 0; x < Q; x++) {
    const cell = (x >> 2) + N * ((z >> 2) + N * (y >> 2))
    if (!isFine[cell]) continue
    const [u, w] = local(grids[0], (x + 0.5) / 4, (z + 0.5) / 4)
    if (!heldQ(u, w, y)) continue
    const bit = (x & 3) + 4 * ((z & 3) + 4 * (y & 3))
    pool[cell * 3 + (bit >> 5)] |= 1 << (bit & 31)
    pool[cell * 3 + 2] = UNIFORM | BRICK
  }
  const words = [origin[0], origin[1], c, s, 0, 72, -24, 40, 2, 24, 0, 0, 1]
  const mid = point(24, 0, 0)
  const plane = [mid[0], mid[2], 6.0, s, -c, 2.0, 24.0, 0, 0, 0]
  return {
    facade: true,
    name: `facade belt/sill/jamb at ${degrees} degrees (${lookUp ? 'looking up' : 'looking down'})`,
    grids, boxes, pool, words, plane,
    eye: point(24 + (lookUp ? 12 : -12), -52, lookUp ? 16 : 82),
    aim: point(24, 0, 50),
    along: [c, 0, s],
  }
}
/** Where a ray meets the solids themselves: how far, and which way the face looks. */
function truth({ grids, boxes }, eye, rd) {
  let best = { t: Infinity }
  for (const [i, a, o, h] of boxes) {
    const g = grids[i], e = local(g, eye[0], eye[2]), f = local(g, eye[0] + rd[0], eye[2] + rd[2])
    const from = [e[0], eye[1] * 4, e[1]], way = [f[0] - e[0], rd[1] * 4, f[1] - e[1]]
    let near = -Infinity, far = Infinity, axis = 0
    for (const [k, [lo, hi]] of [a, h, o].entries()) {
      const t0 = (lo - from[k]) / way[k], t1 = (hi - from[k]) / way[k]
      if (Math.min(t0, t1) > near) { near = Math.min(t0, t1); axis = k }
      far = Math.min(far, Math.max(t0, t1))
    }
    if (near >= far || near <= 0 || near >= best.t) continue
    const c = Math.cos(g.turn), s = Math.sin(g.turn), sign = -Math.sign(way[axis])
    best = { t: near, upright: axis !== 1, n: axis === 0 ? [c * sign, s * sign] : [-s * sign, c * sign] }
  }
  return best
}

const shader = /* wgsl */ `
struct Level { boxMin: vec3f, scale: f32, cells: vec3i, pad: i32 }
struct G { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, to: vec3f, pixel: f32, right: vec4f, sun: vec4f, level: array<Level, 1> }
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var<storage, read> roadField: array<f32>;
@group(0) @binding(2) var<storage, read> pool: array<u32>;
@group(0) @binding(3) var<storage, read_write> outs: array<vec4f>;
const UNIFORM = 0x80000000u;
const WHOLE = 0x40000000u;
const ROAD_UNIT = 1.0;
fn windowGlass(kind: u32) -> bool { return (kind & 15u) == ${GLASS}u; }
fn cellAt(c: vec3i) -> u32 { return u32(c.x + ${N} * (c.z + ${N} * c.y)); }
fn sectorOf(c: vec3i, L: u32) -> u32 { return 0u; }
fn fineWord(s: u32, c: vec3i) -> u32 { return cellAt(c) + 1u; }
fn leafFineBlock(w: u32) -> u32 { return (w - 1u) * 3u; }
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  if (any(c < vec3i(0)) || any(c >= vec3i(${N}))) { return 0u; }
  let k = cellAt(c) * 3u;
  if ((pool[k] | pool[k + 1u]) == 0u) { return 0u; }
  let word = pool[k + 2u];
  let fine = select(64u, 0u, (word & WHOLE) != 0u);
  return fine | (word & 0xffffu);
}
fn unpackFace(i: u32) -> vec3f {
  if (i == 1u) { return vec3f(1, 0, 0); } if (i == 2u) { return vec3f(-1, 0, 0); }
  if (i == 3u) { return vec3f(0, 1, 0); } if (i == 4u) { return vec3f(0, -1, 0); }
  if (i == 5u) { return vec3f(0, 0, 1); } return vec3f(0, 0, -1);
}
${WALL_SURFACE}
${HOUSE_SURFACE}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let at = (vec2f(id.xy) + 0.5) / ${RAYS}.0 * 2.0 - 1.0;
  let rd = normalize(g.to + g.right.xyz * at.x * 5.5 + vec3f(0.0, at.y * 5.5, 0.0) - g.eye);
  var c = vec3i(floor(g.eye * 4.0));
  let way = vec3i(sign(rd));
  let per = abs(0.25 / rd);
  var next = (select(vec3f(c), vec3f(c + 1), rd > vec3f(0.0)) * 0.25 - g.eye) / rd;
  var t = 0.0;
  var face = 0u;
  var met = false;
  for (var i = 0; i < 700 && !met; i++) {
    if (next.x < next.y && next.x < next.z) { t = next.x; next.x += per.x; c.x += way.x; face = select(1u, 2u, way.x > 0); }
    else if (next.y < next.z) { t = next.y; next.y += per.y; c.y += way.y; face = select(3u, 4u, way.y > 0); }
    else { t = next.z; next.z += per.z; c.z += way.z; face = select(5u, 6u, way.z > 0); }
    met = quarterHeld(c);
  }
  let k = (id.x + id.y * ${RAYS}u) * 3u;
  outs[k] = vec4f(rd, select(0.0, t, met));
  let looks = paneFace(rd, t, unpackFace(face), 0u);
  let hitCell = c >> vec3u(2u);
  let hitKind = kindExactAt(hitCell, 0u);
  var res = vec2f(t, 0.0);
  if (met) {
    if ((hitKind & 64u) == 0u) {
      res = wallHit(rd, t, hitCell, hitKind, face);
    }
    if (res.y == 0.0) {
      res = houseHit(rd, t, face);
    }
  }
  outs[k + 1u] = vec4f(res, f32(face), abs(looks.x) + 2.0 * abs(looks.z));
  // Through the pane: how many cells of glass a ray has before it on the way, and how many are left past \`paneOut\`.
  let first = min(next.x, min(next.y, next.z)) + 0.0003;
  let past = paneOut(rd, first, 0u);
  var cells = 0.0;
  var left = 0.0;
  var gap = 0.0;
  var since = 0.0;
  var last = t;
  for (var i = 0; i < 60 && met; i++) {
    if (quarterHeld(c)) {
      gap = max(gap, since - last);
      last = min(next.x, min(next.y, next.z));
      cells += 1.0;
      if (last > past + 0.001) { left += 1.0; }
    }
    since = min(next.x, min(next.y, next.z));
    if (next.x < next.y && next.x < next.z) { next.x += per.x; c.x += way.x; }
    else if (next.y < next.z) { next.y += per.y; c.y += way.y; }
    else { next.z += per.z; c.z += way.z; }
  }
  outs[k + 2u] = vec4f(cells, left, gap, f32(hitKind));
}`

const scenes = [
  ...[-9.45, 9.45, 31, 3, 45, -45].flatMap((d) => [scene(d, 0), scene(d, -1), scene(d, 1), scene(d, 0.3, true), ...[1, 2].flatMap((thick) => [scene(d, 0.5, true, thick), scene(d, 1.4, false, thick)])]),
  ...[9.45, 31].flatMap((d) => [seamScene(d, true), seamScene(d, false)]),
  ...[9.45, 31].flatMap((d) => [facadeScene(d, true), facadeScene(d, false)]),
]
const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>house</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  for (const s of scenes) {
    const outs = await page.evaluate(async ({ shader, pool, words, plane, first, head, eye, aim, along, rays, binStride, wallSlots, wallSide }) => {
      const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
      const module = device.createShaderModule({ code: shader })
      const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
      if (errors.length) throw new Error(errors.map((m) => `${m.lineNum}: ${m.message}`).join('\n'))
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      const make = (data, usage) => { const b = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
      const g = new Float32Array(32); g[27] = 1; g.set(eye); g.set([...aim, 1e-4], 12); g.set(along, 16); g.set([0.4, 0.8, 0.4, 0], 20)
      const field = new Float32Array(head[4]); field.set(head.slice(0, 4), head[5]); field.set(words, first)
      if (plane) {
        const planesAt = head[5] + head[3]
        const listRel = head[3] + plane.length
        field.set(plane, planesAt)
        field[head[5] + listRel] = 0
        for (let bz = 0; bz < 3; bz++) for (let bx = 0; bx < 3; bx++) {
          field[head[5] + 4 + bz * wallSide + bx] = listRel * wallSlots + 1
        }
      }
      const size = rays * rays * 48
      const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const buffers = [make(g, GPUBufferUsage.UNIFORM), make(field, GPUBufferUsage.STORAGE), make(new Uint32Array(pool), GPUBufferUsage.STORAGE), out]
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) }))
      pass.dispatchWorkgroups(rays / 8, rays / 8); pass.end()
      enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const got = Array.from(new Float32Array(read.getMappedRange()))
      for (const b of [...buffers, read]) b.destroy()
      return got
    }, {
      shader, pool: Array.from(s.pool), words: s.words, plane: s.plane ?? null, eye: s.eye, aim: s.aim, along: s.along, rays: RAYS,
      binStride: WALL_BIN, wallSlots: WALL_SLOTS, wallSide: WALL_SIDE,
      // The planes start 7,000 words in (past the 80x80 bin table = 6,404 words); the grids and their count lie just before them.
      first: WALL_AT + 7000 - s.words.length, head: [0, 0, WALL_SIDE, 7000, WALL_AT + WALL_WORDS, WALL_AT],
    })
    if (s.seam) {
      // Whole-vs-quarter 10 cm seam dashes: rays hitting face 3/4 right at y=10 or y=12 on the flush upright wall
      // must resolve onto the upright wall normal, while flat CONCRETE sidewalk hits (y=2) must stay horizontal.
      const seam = { all: 0, fixed: 0, paveAll: 0, paveTouched: 0 }
      for (let i = 0; i < outs.length; i += 12) {
        const rd = outs.slice(i, i + 3), t = outs[i + 3], [drawn, packed, face] = outs.slice(i + 4, i + 7), hitKind = outs[i + 11]
        if (!t || (face !== 3 && face !== 4)) continue
        const p = [s.eye[0] + rd[0] * t, s.eye[1] + rd[1] * t, s.eye[2] + rd[2] * t]
        const real = truth(s, s.eye, rd)
        if ((hitKind & 15) === CONCRETE && face === 3 && Math.abs(p[1] - 2.0) < 0.05) {
          seam.paveAll++
          if (packed > 0) seam.paveTouched++
          continue
        }
        const atSeam = Math.abs(p[1] - 10.0) < 0.06 || Math.abs(p[1] - 12.0) < 0.06
        const [u] = local(s.grids[0], p[0], p[2])
        if (!atSeam || !real.upright || (u > 14.5 && u < 33.5)) continue
        seam.all++
        if (packed > 0) {
          const angle = ((packed - 1) & 4095) * 2 * Math.PI / 4096
          if (Math.sin(angle) * real.n[0] + Math.cos(angle) * real.n[1] > 0.999) seam.fixed++
        }
      }
      const pct = (v, n) => `${n ? (100 * v / n).toFixed(1) : '0.0'}%`
      check(seam.all >= 20 && seam.fixed >= 0.95 * seam.all,
        `${s.name}: ${pct(seam.fixed, seam.all)} of ${seam.all} horizontal seam lips project onto upright wall (min 95%)`)
      if (!s.lookUp) {
        check(seam.paveAll >= 100 && seam.paveTouched === 0, `${s.name}: ${seam.paveTouched}/${seam.paveAll} sidewalk pavement pixels touched (must be 0)`)
      }
      continue
    }
    if (s.facade) {
      const f = { projAll: 0, projBad: 0, jambAll: 0, jambOk: 0, revAll: 0, revOk: 0 }
      const frontN = [Math.sin(s.grids[0].turn), -Math.cos(s.grids[0].turn)]
      for (let i = 0; i < outs.length; i += 12) {
        const rd = outs.slice(i, i + 3), t = outs[i + 3], [, packed, face] = outs.slice(i + 4, i + 7)
        if (!t) continue
        const p = [s.eye[0] + rd[0] * t, s.eye[1] + rd[1] * t, s.eye[2] + rd[2] * t]
        const [u, w] = local(s.grids[0], p[0], p[2])
        const yq = p[1] * 4
        const real = truth(s, s.eye, rd)
        if (!isFinite(real.t)) continue
        const angle = packed > 0 ? ((packed - 1) & 4095) * 2 * Math.PI / 4096 : 0
        const gotN = packed > 0 ? [Math.sin(angle), Math.cos(angle)] : null
        if (!real.upright && (face === 3 || face === 4) && w < -0.3) {
          f.projAll++
          if (packed > 0) f.projBad++
        }
        if (real.upright && face !== 3 && face !== 4 && yq >= 45 && yq <= 67) {
          const dFront = Math.abs(real.n[0] * frontN[0] + real.n[1] * frontN[1])
          if (dFront < 0.05 && w > 0.4 && w < 5.5 && (Math.abs(u - 18) < 1.2 || Math.abs(u - 30) < 1.2)) {
            f.revAll++
            if (gotN && gotN[0] * real.n[0] + gotN[1] * real.n[1] > 0.99) f.revOk++
          } else if (dFront > 0.99 && (Math.abs(u - 15) < 2.5 || Math.abs(u - 33) < 2.5) && Math.abs(u - 15) > 0.3 && Math.abs(u - 33) > 0.3) {
            f.jambAll++
            if (gotN && gotN[0] * real.n[0] + gotN[1] * real.n[1] > 0.99) f.jambOk++
          }
        }
      }
      const pct = (v, n) => `${n ? (100 * v / n).toFixed(1) : '0.0'}%`
      check(f.projAll >= 300 && f.projBad <= 0.01 * f.projAll,
        `${s.name}: ${pct(f.projBad, f.projAll)} (${f.projBad}/${f.projAll}) real projecting ledge undersides/tops corrupted (max 1%)`)
      check(f.jambAll >= 1500 && f.jambOk >= 0.96 * f.jambAll,
        `${s.name}: ${pct(f.jambOk, f.jambAll)} of ${f.jambAll} vertical jamb-edge rays face upright front (min 96%)`)
      check(f.revAll >= 200 && f.revOk >= 0.95 * f.revAll,
        `${s.name}: ${pct(f.revOk, f.revAll)} of ${f.revAll} deep recessed window reveal rays keep reveal normal (min 95%)`)
      continue
    }
    if (s.pane) {
      // One sheet: every ray that meets it finds it looking the one way, and not at its steps' short sides.
      const met = { all: 0, sheet: 0, raw: 0, more: 0, stuck: 0 }
      for (let i = 0; i < outs.length; i += 12) {
        const face = outs[i + 6]
        if (!outs[i + 3] || face === 3 || face === 4) continue
        met.all++; met.sheet += outs[i + 7] === 2; met.raw += face >= 5; met.more += outs[i + 8] > 4 || outs[i + 10] > 0.5; met.stuck += outs[i + 9] > 0
      }
      const pct = (v) => `${(100 * v / met.all).toFixed(1)}%`
      check(met.all > 3000 && met.sheet >= 0.97 * met.all, `${s.name}: ${pct(met.sheet)} of ${met.all} rays find it one sheet (min 97%); as cells ${pct(met.raw)}`)
      // The march looks through four panes at most, half a cell of air between two (PANES_MOST, `gap` in march-trace/vis.ts):
      // a ray with more glass on its way ends on it, and draws a mirror there.
      check(met.stuck <= 0.002 * met.all, `${s.name}: ${pct(met.stuck)} of them have glass left behind the pane (max 0.2%); a walk for each cell would leave ${pct(met.more)} in it`)
      continue
    }
    const count = { all: 0, facing: 0, place: 0, raw: 0, missed: 0 }
    for (let i = 0; i < outs.length; i += 12) {
      const rd = outs.slice(i, i + 3), t = outs[i + 3], [drawn, packed, face] = outs.slice(i + 4, i + 7)
      const real = truth(s, s.eye, rd)
      // Tops and undersides are flat in both grids and keep their own faces. An edge a ray only grazes is left out.
      if (!t || !real.upright || face === 3 || face === 4 || Math.abs(real.t - t) > 0.75) continue
      // (A cell's middle decides for all of it, so within half a cell's diagonal of an edge either side of it is right.)
      const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([x, y]) => {
        const by = 0.18, there = truth(s, [s.eye[0] + s.along[0] * by * x, s.eye[1] + by * y, s.eye[2] + s.along[2] * by * x], rd)
        return !there.upright || there.n[0] !== real.n[0] || there.n[1] !== real.n[1] || Math.abs(there.t - real.t) > 0.6
      })
      if (edge) continue
      count.all++
      const angle = ((packed - 1) & 4095) * 2 * Math.PI / 4096
      if (packed > 0) {
        if (Math.sin(angle) * real.n[0] + Math.cos(angle) * real.n[1] > 0.999) count.facing++
        else if (process.env.WHY) { const k = `${real.n.map((v) => v.toFixed(2))} drawn ${[Math.sin(angle), Math.cos(angle)].map((v) => v.toFixed(2))} face ${face}`; (count.why ??= {})[k] = (count.why[k] ?? 0) + 1 }
        if (Math.abs(drawn - real.t) < 0.1) count.place++
      }
      const own = [[], [1, 0], [-1, 0], [], [], [0, 1], [0, -1]][face]
      if (own[0] * real.n[0] + own[1] * real.n[1] > 0.999) count.raw++
    }
    if (count.why) console.log(count.why)
    const share = (v) => v / count.all, pct = (v) => `${(share(v) * 100).toFixed(1)}%`
    check(count.all > 3000 && share(count.facing) >= BOUNDS.facing && share(count.place) >= BOUNDS.place && share(count.raw) < BOUNDS.facing,
      `${s.name}: ${pct(count.facing)} of ${count.all} rays face as told (min ${BOUNDS.facing * 100}%), ${pct(count.place)} within 1 cm (min ${BOUNDS.place * 100}%); as cells ${pct(count.raw)}`)
  }
} finally {
  await browser.close()
  server.close()
}
if (HOUSE_GRID !== 12) check(false, 'a grid takes the 12 words core/src/bay/wall_planes.rs writes')
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1) }
