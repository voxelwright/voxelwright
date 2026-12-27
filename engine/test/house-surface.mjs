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
import { QUARTER_LOOKUP, fineCellWgsl, treeCommonWgsl } from '../page/march-trace/common.ts'
import { HOUSE_GRID, HOUSE_SURFACE } from '../page/house-surface.ts'
import { WALL_AT, WALL_SIDE, WALL_WORDS } from '../page/wall-surface.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** Of the rays that meet an upright face clear of its edges: how many must be drawn facing as it does, and within a centimetre of it. */
const BOUNDS = { facing: 0.95, place: 0.95 }
const BRICK = 8, GLASS = 11, UNIFORM = 0x80000000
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
struct G { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, to: vec3f, pixel: f32, right: vec4f, level: array<Level, 1> }
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var<storage, read> roadField: array<f32>;
@group(0) @binding(2) var<storage, read> pool: array<u32>;
@group(0) @binding(3) var<storage, read_write> outs: array<vec4f>;
const UNIFORM = 0x80000000u;
fn windowGlass(kind: u32) -> bool { return (kind & 15u) == ${GLASS}u; }
fn cellAt(c: vec3i) -> u32 { return u32(c.x + ${N} * (c.z + ${N} * c.y)); }
fn leafFineBlock(w: u32) -> u32 { return (w - 1u) * 3u; }
var<private> lastCellRead: vec3i;
var<private> reads: u32;
var<private> repeated: bool;
fn quarterLookup(c: vec3i, L: u32) -> vec2u {
  repeated = repeated || (reads != 0u && all(lastCellRead == c));
  lastCellRead = c;
  reads++;
  if (any(c < vec3i(0)) || any(c >= vec3i(${N}))) { return vec2u(0u); }
  let k = cellAt(c) * 3u;
  let kind = select(0u, 64u | (pool[k + 2u] & 0xffffu), (pool[k] | pool[k + 1u]) != 0u);
  return vec2u(kind, cellAt(c) + 1u);
}
fn kindExactAt(c: vec3i, L: u32) -> u32 { return quarterLookup(c, L).x; }
fn unpackFace(i: u32) -> vec3f {
  if (i == 1u) { return vec3f(1, 0, 0); } if (i == 2u) { return vec3f(-1, 0, 0); }
  if (i == 3u) { return vec3f(0, 1, 0); } if (i == 4u) { return vec3f(0, -1, 0); }
  if (i == 5u) { return vec3f(0, 0, 1); } return vec3f(0, 0, -1);
}
${HOUSE_SURFACE.replace(QUARTER_LOOKUP, '')}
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
  outs[k + 1u] = vec4f(houseHit(rd, t, face), f32(face), abs(looks.x) + 2.0 * abs(looks.z));
  // Through the pane: how many cells of glass a ray has before it on the way, and how many are left past \`paneOut\`.
  let first = min(next.x, min(next.y, next.z)) + 0.0003;
  reads = 0u;
  repeated = false;
  let past = paneOut(rd, first, 0u);
  let redundant = repeated || reads == 0u;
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
  outs[k + 2u] = vec4f(cells, left, gap, f32(redundant));
}`

// Compare the paired lookup to the two existing readers, including exact uniform kinds and
// low and high leaf mask words. One wrapped sector at x=-1 has fine data at bits 3 and 63.
function lookupCases() {
  const top = new Uint32Array(66), pool = new Uint32Array(300)
  top[64] = 0b1111
  top[0] = 32
  top[1] = 0x8000004b
  top[2] = 0x80000000
  // A mixed mid and a uniform mid. The mixed one points to three different leaf records.
  pool.set([0b11, 0, 4, 0], 32)
  pool.set([0b111, 0, 0x80010, 0], 36)
  pool.set([0, 0, 0, 0x80001248], 40)
  pool[48] = 52
  pool.set([60, 66, 72], 52)
  pool.set([0b1011, 0x80000000, 0, 0, 11 << 16, 20], 60)
  pool.set([0, 0, 0, 0x8000a04b, 0, 0], 66)
  pool.set([1, 0, 0, 0x314b, 0, 0], 72)
  // Side records for a color override and fine blocks with four and eight subcells per axis.
  pool.set([0b1001, 0x80000000, 0x20000083, 0x80000070, 0xc0000080], 80)
  const cells = [
    [-65, 0, 0], [-64, 0, 0], [0, 0, 0], [64, 0, 0], [192, 0, 0],
    [-48, 0, 0], [-32, 0, 0], [-60, 0, 0], [-56, 0, 0], [-52, 0, 0],
    [-62, 0, 0], [-63, 0, 0], [-61, 0, 0], [-61, 3, 3],
  ]
  const code = /* wgsl */ `
struct Level { boxMin: vec3f, boxSize: vec3f, cells: vec3i, wrap: vec3u, reach: u32, scale: f32 }
struct G { level: array<Level,1> }
var<private> g: G;
@group(0) @binding(0) var<storage,read> top: array<u32>;
@group(0) @binding(1) var<storage,read> pool: array<u32>;
@group(0) @binding(2) var<storage,read_write> result: array<vec4u>;
${treeCommonWgsl({ options: { grid: [4, 4, 4] }, stride: 83 })}
${fineCellWgsl(16).FINER}
${QUARTER_LOOKUP}
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  g.level[0].reach = 0x80000001u;
  g.level[0].wrap = vec3u(1,0,0);
  let c = array(${cells.map(c => 'vec3i(' + c.join(',') + ')').join(',')})[id.x];
  result[id.x] = vec4u(quarterLookup(c, 0u), kindExactAt(c, 0u), fineWord(sectorOf(c, 0u), c));
}`
  return { shader: code, top: [...top], pool: [...pool], count: cells.length }
}

const scenes = [-9.45, 9.45, 31, 3].flatMap((d) => [scene(d, 0), scene(d, -1), scene(d, 1), scene(d, 0.3, true), ...[1, 2].flatMap((thick) => [scene(d, 0.5, true, thick), scene(d, 1.4, false, thick)])])
const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>house</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  const dispatch = (args) => page.evaluate(async ({ shader, pool, words, first, head, eye, aim, along, rays, top, count }) => {
    const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
    const module = device.createShaderModule({ code: shader })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
    if (errors.length) throw new Error(errors.map((m) => `${m.lineNum}: ${m.message}`).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    const make = (data, usage) => { const b = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
    const size = top ? count * 16 : rays * rays * 48
    const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const buffers = []
    if (top) {
      buffers.push(make(new Uint32Array(top), GPUBufferUsage.STORAGE))
    } else {
      const g = new Float32Array(28); g[23] = 1; g.set(eye); g.set([...aim, 1e-4], 12); g.set(along, 16)
      const field = new Float32Array(head[4]); field.set(head.slice(0, 4), head[5]); field.set(words, first)
      buffers.push(make(g, GPUBufferUsage.UNIFORM), make(field, GPUBufferUsage.STORAGE))
    }
    buffers.push(make(new Uint32Array(pool), GPUBufferUsage.STORAGE), out)
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) }))
    if (top) pass.dispatchWorkgroups(count)
    else pass.dispatchWorkgroups(rays / 8, rays / 8)
    pass.end()
    enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const got = Array.from(top ? new Uint32Array(read.getMappedRange()) : new Float32Array(read.getMappedRange()))
    for (const b of [...buffers, read]) b.destroy()
    return got
  }, args)
  const pairs = await dispatch(lookupCases())
  const expected = [
    [0, 0], [0x832b, 0], [0x4b, 0], [0, 0], [0, 0],
    [0x1248, 0], [0, 0], [0xa04b, 0], [0x314b, 0], [0, 0],
    [0, 0], [11, 0], [0x4b, 0x40000070], [0x4b, 0xc0000080],
  ]
  check(expected.every(([kind, word], i) => pairs[i * 4] === kind && pairs[i * 4 + 1] === word &&
    pairs[i * 4 + 2] === kind && pairs[i * 4 + 3] === word), 'paired kind and fine word match separate readers in all 14 cells')
  let badWalks = 0
  for (const s of scenes) {
    const outs = await dispatch({
      shader, pool: Array.from(s.pool), words: s.words, eye: s.eye, aim: s.aim, along: s.along, rays: RAYS,
      // The planes start 5,000 words in; the grids and their count lie just before them.
      first: WALL_AT + 5000 - s.words.length, head: [0, 0, WALL_SIDE, 5000, WALL_AT + WALL_WORDS, WALL_AT],
    })
    if (s.pane) {
      // One sheet: every ray that meets it finds it looking the one way, and not at its steps' short sides.
      const met = { all: 0, sheet: 0, raw: 0, more: 0, stuck: 0 }
      for (let i = 0; i < outs.length; i += 12) {
        const face = outs[i + 6]
        if (!outs[i + 3] || face === 3 || face === 4) continue
        badWalks += outs[i + 11]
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
  check(badWalks === 0, 'every pane walk reads its first cell and reuses consecutive probes of the same cell')
} finally {
  await browser.close()
  server.close()
}
if (HOUSE_GRID !== 12) check(false, 'a grid takes the 12 words core/src/bay/wall_planes.rs writes')
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1) }
