#!/usr/bin/env node
// Smooth San Francisco walls and the shade under their trim (#1440).
//
//   node engine/test/style-c-finish.mjs               the shipped `wallHit` on stepped walls, on Chrome's software
//                                                     WebGPU adapter (no GPU turn), and the field's layout against Rust
//   node engine/test/style-c-finish.mjs --png DIR     also a captured columbus.png (High, 1920x1080, style-c-anchors.mjs)
//   node engine/test/style-c-finish.mjs --self-check  the judges on made-up input
//
// Every wall is drawn twice: as the voxels have it (the picture before #1440, which must fail) and through `wallHit`
// (which must pass). A wall here is cut as bay.rs cuts one: a cell is wall when its middle is inside the plane.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CHROME, launchChrome } from './kit.mjs'
import { decodePng } from './sf-towers.mjs'
import { WALL_AT, WALL_BIN, WALL_PLANE, WALL_SIDE, WALL_SLOTS, WALL_SURFACE, WALL_FINISH_WGSL, WALL_WORDS, PAINT_HEAD, PAINT_MATERIALS, PAINT_SIDE, PAINT_TABLE, wallFieldUpdater } from '../page/wall-surface.ts'
import { VIS_PACK_WGSL } from '../page/march-trace/common.ts'
import { BRICK_SURFACE_SHADE_WGSL, brickSurfaceBindings } from '../page/brick-surface-wgsl.ts'
import { PAINT } from '../page/march/materials.ts'
import { readSource } from './lib/page-source.mjs'

const args = process.argv.slice(2)
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** What a person must get. A step of a tenth of a cell is 1 cm; a one per cent ripple in light is the least an eye sees. */
export const BOUNDS = Object.freeze({ offPlaneCells: 0.1, smoothShare: 0.98, underBelt: 0.75, openWall: 0.95, ripple: 1.2, seam: 0.8 })

/** Reads a wall's hits: the share drawn on its plane, the furthest of those from it, and the directions they face. */
export function judgeWall(hits) {
  const on = hits.filter((h) => h.smooth), far = on.reduce((m, h) => Math.max(m, Math.abs(h.off)), 0)
  const share = on.length / Math.max(hits.length, 1), facings = new Set(on.map((h) => h.facing)).size
  const fails = []
  if (!(share >= BOUNDS.smoothShare)) fails.push(`${(share * 100).toFixed(1)}% of the wall is smooth (min ${BOUNDS.smoothShare * 100}%)`)
  if (far > BOUNDS.offPlaneCells) fails.push(`${far.toFixed(2)} cells off its plane (max ${BOUNDS.offPlaneCells})`)
  if (on.length && facings > 1) fails.push(`faces ${facings} ways`)
  return { share, far, facings, fails }
}

/** The vertical ripple of a plain wall box, in per cent of its light: column medians against their own 25 px mean. */
export function ripple({ w, h, data }, [x0, y0, x1, y1]) {
  const ch = data.length / (w * h), cols = []
  for (let x = x0; x < x1; x++) {
    const v = []
    for (let y = y0; y < y1; y++) { const i = (y * w + x) * ch; v.push(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) }
    cols.push(v.sort((a, b) => a - b)[v.length >> 1])
  }
  const mean = cols.reduce((a, b) => a + b, 0) / cols.length
  let sum = 0
  for (let i = 0; i < cols.length; i++) {
    let near = 0
    for (let k = -12; k <= 12; k++) near += cols[Math.min(cols.length - 1, Math.max(0, i + k))]
    sum += (cols[i] - near / 25) ** 2
  }
  return (Math.sqrt(sum / cols.length) / mean) * 100
}

/** The light of the darkest column in a box of one wall, over the box's median column: a dark seam pulls it down. */
export function seam({ w, h, data }, [x0, y0, x1, y1]) {
  const ch = data.length / (w * h), mid = (v) => v.sort((a, b) => a - b)[v.length >> 1], cols = []
  for (let x = x0; x < x1; x++) cols.push(mid(Array.from({ length: y1 - y0 }, (_, k) => { const i = ((y0 + k) * w + x) * ch; return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2] })))
  return Math.min(...cols) / mid([...cols])
}

if (args.includes('--self-check')) {
  const flat = (n, f) => Array.from({ length: n }, (_, i) => f(i))
  check(!judgeWall(flat(100, () => ({ smooth: true, off: 0.01, facing: 'a' }))).fails.length, 'a wall on its plane passes')
  check(judgeWall(flat(100, (i) => ({ smooth: true, off: (i % 10) / 10, facing: i % 10 ? 'a' : 'b' }))).fails.length === 2, 'a stepped wall fails by distance and by facing')
  check(judgeWall(flat(100, (i) => ({ smooth: i > 9, off: 0, facing: 'a' }))).fails.length === 1, 'a wall a tenth of which keeps its steps fails')
  const box = (f) => ({ w: 200, h: 40, data: Uint8Array.from({ length: 200 * 40 * 3 }, (_, i) => f(Math.floor(i / 3) % 200)) })
  check(ripple(box(() => 120), [0, 0, 200, 40]) < 0.01, 'an even wall has no ripple')
  check(ripple(box((x) => (Math.floor(x / 8) % 2 ? 112 : 128)), [0, 0, 200, 40]) > BOUNDS.ripple, 'an 8 px pinstripe is over the bound')
  check(seam(box(() => 120), [0, 0, 200, 40]) === 1 && seam(box((x) => (x === 90 ? 60 : 120)), [0, 0, 200, 40]) < BOUNDS.seam, 'one dark column is a seam')
  process.exit(failures.length ? 1 : 0)
}

// --- The field is laid out twice, in Rust and here. ---------------------------------------------------------------
const rust = readFileSync(new URL('../core/src/bay/wall_planes.rs', import.meta.url), 'utf8')
const constant = (name) => Number(new RegExp(`const ${name}: \\w+ = (\\d+);`).exec(rust)?.[1])
for (const [name, ours] of [['BIN', WALL_BIN], ['SIDE', WALL_SIDE], ['PLANE', WALL_PLANE], ['SLOTS', WALL_SLOTS], ['CAPACITY', WALL_WORDS]]) {
  check(constant(name) === ours, `${name} is ${ours} in the page and in Rust`)
}

const paints = readFileSync(new URL('../core/src/bay/wall_paints.rs', import.meta.url), 'utf8')
for (const [name, ours] of [['HEAD', PAINT_HEAD], ['SIDE', PAINT_SIDE], ['TABLE', PAINT_TABLE], ['TILE_WORDS', 341]]) {
  check(Number(new RegExp(`const ${name}: \\w+ = (\\d+);`).exec(paints)?.[1]) === ours, `a front's own paints: ${name} is ${ours} in the page and in Rust`)
}
check(/MATERIALS: u32 = ([^;]+);/.exec(paints)?.[1].split('|').reduce((a, t) => a | 1 << Number(t.split('<<')[1]), 0) === PAINT_MATERIALS, "a front's own paints are on the same materials in the page and in Rust")

// --- The shipped function, over small walls of cells. -------------------------------------------------------------
const N = 96, TALL = 64, DEEP = 3, BASE = 0, EAVE = 60, STOREY = 30
const HOLE = { u: 14, y: 20, half: 5 }, PANE = { u: -14, y: 20, half: 5 }, CHIP = { u: 0, y: 42, half: 4 }, NICK = { u: 17, y: 44, half: 4 }
const PLASTER = 9, GLASS = 11
/** bay.rs `probe`: a middle exactly on an edge is inside only where the building lies to its +X. */
const outside = (out, n) => (n[0] < 0 ? out > 1e-6 : out > -1e-6)
/** One wall on a bearing with a room's back wall behind it, a hole through it, a chip
 * 2 cells deep, a nick of the outermost cells alone and a pane; `n` faces
 * out of it, toward the eye. */
function scene(degrees, mid = [48.3, 48.7]) {
  const a = degrees * Math.PI / 180, n = [Math.sin(a), Math.cos(a)], half = 34
  const cells = new Uint32Array(N * N * TALL)
  for (let y = 0; y < EAVE; y++) for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
    const d = [x + 0.5 - mid[0], z + 0.5 - mid[1]], out = d[0] * n[0] + d[1] * n[1], u = d[0] * n[1] - d[1] * n[0]
    const back = out < -10 && out > -13
    if (outside(out, n) || (out < -DEEP && !back) || Math.abs(u) > half) continue
    if (back) { cells[x + N * (z + N * y)] = PLASTER; continue }
    // The outermost: the cell before it, along the axis the wall faces most, is already outside.
    if (outside(out + Math.max(Math.abs(n[0]), Math.abs(n[1])), n) && Math.abs(u - NICK.u) < NICK.half && Math.abs(y - NICK.y) < NICK.half) continue
    if (out > -2 && Math.abs(u - CHIP.u) < CHIP.half && Math.abs(y - CHIP.y) < CHIP.half) continue
    if (Math.abs(u - HOLE.u) < HOLE.half && Math.abs(y - HOLE.y) < HOLE.half) continue
    cells[x + N * (z + N * y)] = Math.abs(u - PANE.u) < PANE.half && Math.abs(y - PANE.y) < PANE.half ? GLASS : PLASTER
  }
  const field = new Float32Array(WALL_AT + WALL_WORDS), bins = WALL_SIDE * WALL_SIDE, planes = 4 + bins + 1
  field.set([0, 0, WALL_SIDE, planes], WALL_AT)
  for (let i = 0; i < bins; i++) field[WALL_AT + 4 + i] = (4 + bins) * WALL_SLOTS + 1
  field.set([mid[0], mid[1], half, n[0], n[1], BASE, EAVE, STOREY | (1 << 8) | (1 << 16), 7, 30], WALL_AT + planes)
  return { degrees, n, mid, half, cells, field, eye: [mid[0] + n[0] * 45 + n[1] * 9, 14, mid[1] + n[1] * 45 - n[0] * 9] }
}
/** Two walls that meet before the eye: a bay's front and cheek (`bend` > 0), or a cheek and the wall it stands on (< 0). */
function corner(degrees, bend, aside = 4) {
  const face = (d) => [Math.sin(d * Math.PI / 180), Math.cos(d * Math.PI / 180)]
  const at = [48.3, 48.7], walls = [face(degrees), face(degrees + bend)], long = 30
  // The first wall runs up to the corner, the second on from it.
  const along = (n, side) => [n[1] * side, -n[0] * side]
  const ends = [along(walls[0], -1), along(walls[1], 1)]
  const cells = new Uint32Array(N * N * TALL)
  for (let y = 0; y < EAVE; y++) for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
    const d = [x + 0.5 - at[0], z + 0.5 - at[1]], out = walls.map((n) => d[0] * n[0] + d[1] * n[1])
    const skin = bend > 0 ? Math.max(...out) : Math.min(...out)
    if (skin <= 0 && skin > -DEEP && Math.hypot(...d) < long) cells[x + N * (z + N * y)] = PLASTER
  }
  const field = new Float32Array(WALL_AT + WALL_WORDS), bins = WALL_SIDE * WALL_SIDE, planes = 4 + bins + 2
  field.set([0, 0, WALL_SIDE, planes], WALL_AT)
  for (let i = 0; i < bins; i++) field[WALL_AT + 4 + i] = (4 + bins) * WALL_SLOTS + 2
  field[WALL_AT + 5 + bins] = 1
  walls.forEach((n, i) => field.set([at[0] + ends[i][0] * long / 2, at[1] + ends[i][1] * long / 2, long / 2, n[0], n[1], BASE, EAVE, STOREY | (255 << 8), 7, 30], WALL_AT + planes + i * WALL_PLANE))
  const n = face(degrees + bend / 2)
  return { degrees, bend, n, walls, mid: at, cells, field, planes: 2, aside, eye: [at[0] + n[0] * 45 + n[1] * aside, 14, at[1] + n[1] * 45 - n[0] * aside] }
}
/** A wall with the eye inside one of its steps, short of its plane. */
function nose(degrees, back) {
  const s = scene(degrees)
  // The first place along the wall where that depth is still air: inside a cell every ray ends before it starts.
  for (let u = 2; u < 14; u += 0.1) {
    const eye = [s.mid[0] - s.n[0] * back + s.n[1] * u, 14.5, s.mid[1] - s.n[1] * back - s.n[0] * u]
    if (!s.cells[Math.floor(eye[0]) + N * (Math.floor(eye[2]) + N * 14)]) return { ...s, nose: true, back, aim: [s.mid[0] - s.n[0] * 30, s.mid[1] - s.n[1] * 30], eye }
  }
  return null
}
// A wall a hair off the grid, whose nick takes out a cell with its middle 0.0015 inside the plane.
const HAIR = Math.atan(1 / 200) * 180 / Math.PI
const scenes = [...[0, 8, 27, 45, 63, 81, 135, 200].map((d) => scene(d)), scene(HAIR, [48.3, 48.5875]), ...[8, 27, 63].flatMap((d) => [0.05, 0.15, 0.3, 0.45].map((b) => nose(d, b))).filter(Boolean), ...[[0, 45], [17, 45], [90, 45], [122, 45], [0, 90], [0, -45], [33, -45], [200, -45], [9, 4],
  // As they are seen from down the street.
  [0, 45, 70], [17, 45, 70], [90, 45, -70], [0, 90, 35], [0, -45, 35], [33, -45, -35]].map((c) => corner(...c))]
// A projecting storey must not move cells on either side of its height interval.
const upper = scene(4.6)
upper.field.set([12, 42, 0, 0, 0], WALL_AT + upper.field[WALL_AT + 3] + 5)
// The baker counts at least one survey word for a pack with walls and no finishes; the stock city has none.
upper.rebuilt = 1
scenes.push(upper)
// A stock wall near a reconstructed one is drawn by the same shader, so it must come out as it does alone.
const beside = { ...scenes[2], rebuilt: 1, beside: 2 }
scenes.push(beside)
const RAYS = 160
const shader = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct Level { cells: vec3i, pad: i32 }
struct G { eye: vec3f, sea: f32, sun: vec4f, fog: vec4f, fogTint: vec4f, level: array<Level, 1> }
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var<storage, read> roadField: array<f32>;
@group(0) @binding(2) var<storage, read> cells: array<u32>;
@group(0) @binding(3) var<storage, read_write> outs: array<vec4f>;
struct View { to: vec4f, right: vec4f }
@group(0) @binding(4) var<uniform> view: View;
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  if (any(c < vec3i(0)) || any(c >= vec3i(${N}, ${TALL}, ${N}))) { return 0u; }
  return cells[u32(c.x + ${N} * (c.z + ${N} * c.y))];
}
${VIS_PACK_WGSL}
${WALL_SURFACE}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= vec2u(${RAYS}))) { return; }
  let at = (vec2f(id.xy) + 0.5) / ${RAYS}.0 * 2.0 - 1.0;
  let aim = view.to.xyz + view.right.xyz * at.x * 33.0 + vec3f(0.0, 30.0 + at.y * 29.0, 0.0);
  let rd = normalize(aim - g.eye);
  var c = vec3i(floor(g.eye));
  let way = vec3i(sign(rd));
  let per = abs(1.0 / rd);
  var next = (select(vec3f(c) , vec3f(c + 1), rd > vec3f(0.0)) - g.eye) / rd;
  var t = 0.0;
  var face = 0u;
  var kind = 0u;
  for (var i = 0; i < 400; i++) {
    kind = kindExactAt(c, 0u);
    if (kind != 0u) { break; }
    if (next.x < next.y && next.x < next.z) { t = next.x; next.x += per.x; c.x += way.x; face = select(1u, 2u, way.x > 0); }
    else if (next.y < next.z) { t = next.y; next.y += per.y; c.y += way.y; face = select(3u, 4u, way.y > 0); }
    else { t = next.z; next.z += per.z; c.z += way.z; face = select(5u, 6u, way.z > 0); }
  }
  let k = (id.x + id.y * ${RAYS}u) * 3u;
  let hit = wallHit(rd, t, c, kind, face);
  outs[k] = vec4f(rd, t);
  outs[k + 1u] = vec4f(hit.xy, f32(kind), f32(face));
  outs[k + 2u] = vec4f(vec3f(c), 0.0);
}`

// One wall, one recess and a view through glass. Compare the actual shading
// with unit albedo so a change of paint cannot hide a change of relief.
async function checkCladding(page) {
  const code = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct Level { cells: vec3i }
struct G { eye: vec3f, sea: f32, sun: vec4f, fog: vec4f, fogTint: vec4f, level: array<Level, 1>, day: f32 }
var<private> g: G;
@group(0) @binding(0) var<storage, read> roadField: array<f32>;
@group(0) @binding(3) var<storage, read> marks: array<u32>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4f>;
fn kindExactAt(c: vec3i, level: u32) -> u32 { return 9u; }
${VIS_PACK_WGSL}
${WALL_SURFACE}
${PAINT.split('fn paintBase(')[0]}
${WALL_FINISH_WGSL}
${brickSurfaceBindings(0, 2)}
${BRICK_SURFACE_SHADE_WGSL}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id: vec3u) {
  let tint = array(5u, 153u, 20u)[id.y % 3u];
  let kind = 9u | (tint << 8u);
  let slot = id.y / 3u;
  let pane = slot == 2u;
  let level = u32(pane);
  let x = 2 + 4 * i32(id.z);
  let cell = vec3i(x, 5, select(4, 9, slot == 0u)) >> vec3u(level);
  g.eye = vec3f(f32(x) + 0.5, 5.5, 15.0);
  let wall = wallHit(vec3f(0, 0, -1), 5.0, cell, kind, 5u);
  let on = wall.y > 0.0;
  let w = packVis0W(kind, level, 5u, true, pane, select(0u, 1u, pane))
    | select(0u, wallBits(wall.y), on);
  let f = plasterFinish(cell, level, kind, select(wall.z - 1.0, 2.0, pane));
  let n = vec3f(0, 0, 1);
  let p = vec3f(2.5, 1.4 * (f32(id.x) + 0.5) / 32.0, 10.0);
  let v = wallFinish(kind, f, vec3f(1), p, n, vec2f(0.02));
  let detail = archTriplanarDetail(vec3i(0), p, n, 9u, tint, 10.0, on || f != 0u);
  let valid = on == (slot == 0u) && f == id.z && (w & 65535u) == kind && (!pane || ((w >> 25u) & 15u) == 1u)
    && plasterFinish(vec3i(x, 15, 9), 0u, kind, wall.z - 1.0) == 0u
    && plasterFinish(cell, level, kind | 16u, -1.0) == 0u;
  result[(id.z * 9u + id.y) * 32u + id.x] = vec4f(select(-1.0, v.r, valid), detail.albedoMul.r, detail.normalTilt.xy);
}`
  const planes = [], runs = []
  for (let tag = 0; tag < 4; tag++) {
    const x = 2 + 4 * tag
    planes.push(x + 0.5, 10, 1.5, 0, 1, 0, 16, 0, 0, 4096 | tag << 10)
    // A different fallback on the outer cell ensures the winning plane takes precedence.
    runs.push([x | 9 << 10, 13 << 10 | (3 - tag) << 20], [x | 4 << 10, 13 << 10 | tag << 20],
      [x / 2 | 2 << 10 | 1 << 20, 6 << 10 | tag << 20])
  }
  const columns = Array(16 * 16 + 8 * 8).fill(0)
  for (const [i, [key]] of runs.entries()) {
    const level = key >> 20
    columns[level * 256 + (key >> 10 & 1023) * (16 >> level) + (key & 1023)] = i + 1
  }
  const tail = [1, 0, 0, 0, 16, 16, 16, runs.length, ...columns, ...runs.map(([, span]) => span | 1 << 22)]
  const data = await page.evaluate(async ({ code, start, end, field, tail }) => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw new Error(errors.map(m => m.lineNum + ' ' + m.message).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main', constants: { WALL_FINISH_WORDS: tail.length } } })
    const size = 4 * 9 * 32 * 16
    const survey = device.createBuffer({ size: (end + tail.length) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(survey, start * 4, new Float32Array(field))
    device.queue.writeBuffer(survey, end * 4, new Float32Array(tail))
    const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: [survey, out, survey].map((buffer, i) => ({ binding: [0, 1, 3][i], resource: { buffer } })) }))
    pass.dispatchWorkgroups(1, 9, 4); pass.end()
    enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const result = Array.from(new Float32Array(read.getMappedRange()))
    device.destroy()
    return result
  }, { code, start: WALL_AT, end: WALL_AT + WALL_WORDS, field: [0, 0, WALL_SIDE, 9, 5 * WALL_SLOTS + 4, 0, 1, 2, 3, ...planes], tail })
  check(data.every((v, i) => Number.isFinite(v) && (i % 4 || v > 0)), 'planes, returns and panes preserve finish, kind, holes, rubble and pane level')
  const strip = (f, i) => data.slice((f * 9 + i) * 128, (f * 9 + i + 1) * 128)
  const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-5)
  const lap = a => a[16 * 4] - a[1 * 4]
  check(Math.abs(lap(strip(0, 0))) < 0.08 && lap(strip(0, 1)) > 0.2 && lap(strip(0, 2)) > 0.2, 'legacy 5 smooth, 153 and red 20 lapped')
  for (const [f, name] of [[1, 'smooth'], [2, 'boards'], [3, 'brick']]) {
    const ref = strip(f, 0)
    check(Array.from({ length: 9 }, (_, i) => same(strip(f, i), ref)).every(Boolean), name + ' matches at 5, 153 and red 20 on wall, return and behind glass')
    check(f === 3 ? !same(ref, strip(1, 0)) && !same(ref, strip(2, 0)) : same(ref, strip(0, f - 1)), name + ' has its own joint pattern')
  }
}

/**
 * The survey's brick (#1867) is laid as brick is: courses of 7.5 cm with a mortar bed about 1 cm deep at the foot of each,
 * bricks 22 cm long with a head joint of about 1 cm, and each course moved half a brick from the one under it. In cells:
 * courses .75, bricks 2.2, joints .1. Mortar is warmer than the brick, so on a white wall it is where red is over blue.
 */
async function checkBrick(page) {
  const points = [] // [u along the wall, y up it, whether mortar is there, what it is]
  for (const k of [0, 1, 2, 3]) {
    const foot = 0.75 * k, moved = k % 2 ? 1.1 : 0
    for (const u of [4.95, 6.05]) points.push([u, foot + 0.05, true, `bed joint, course ${k}`])
    for (const n of [2, 3]) {
      const head = 2.2 * n + moved + 0.05
      points.push([head, foot + 0.4, true, `head joint, course ${k}`], [head + 1.1, foot + 0.4, false, `half a brick on, course ${k}`])
      points.push([head - 0.3, foot + 0.4, false, `before a head joint, course ${k}`], [head + 0.3, foot + 0.4, false, `past a head joint, course ${k}`])
      points.push([head + 0.55, foot + 0.2, false, `over a bed joint, course ${k}`], [head + 0.55, foot + 0.7, false, `under the next course, course ${k}`])
    }
  }
  const code = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct G { eye: vec3f, sea: f32, sun: vec4f, fog: vec4f, fogTint: vec4f, day: f32 }
var<private> g: G;
@group(0) @binding(0) var<storage, read> marks: array<u32>;
@group(0) @binding(1) var<storage, read> asked: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> result: array<vec4f>;
fn kindExactAt(c: vec3i, level: u32) -> u32 { return 9u; }
${VIS_PACK_WGSL}
${PAINT.split('fn paintBase(')[0]}
${WALL_FINISH_WGSL}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let at = asked[id.x];
  // Plaster the survey read as brick (finish 3), and brick itself.
  let surveyed = wallFinish(9u | (5u << 8u), 3u, vec3f(1), vec3f(at, 10.0), vec3f(0, 0, 1), vec2f(0.002));
  let own = wallFinish(8u | (5u << 8u), 0u, vec3f(1), vec3f(at, 10.0), vec3f(0, 0, 1), vec2f(0.002));
  result[id.x] = vec4f(surveyed.r - surveyed.b, own.r - own.b, 0.0, 0.0);
}`
  const got = await page.evaluate(async ({ code, asked }) => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
    if (errors.length) throw new Error(errors.map((m) => m.lineNum + ' ' + m.message).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    const make = (data) => { const b = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
    const size = asked.length * 8
    const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
    pass.setPipeline(pipeline)
    const buffers = [[1, make(new Float32Array(asked))], [2, out]]
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map(([binding, buffer]) => ({ binding, resource: { buffer } })) }))
    pass.dispatchWorkgroups(asked.length / 2); pass.end()
    enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const got = Array.from(new Float32Array(read.getMappedRange()))
    device.destroy()
    return got
  }, { code, asked: points.flatMap(([u, y]) => [u, y]) })
  for (const [k, name] of [[0, "the survey's brick"], [1, 'brick']]) {
    const wrong = points.filter(([, , mortar], i) => (got[i * 4 + k] > 0.02) !== mortar).map(([u, y, , what]) => `${what} at ${u.toFixed(2)}, ${y.toFixed(2)}`)
    check(!wrong.length, `${name}: 7.5 cm courses of 22 cm bricks in running bond, at ${points.length} points${wrong.length ? `, but not ${wrong.slice(0, 4).join('; ')} (${wrong.length} in all)` : ''}`)
  }
}

/** The exact paints of a reconstructed front (#1867): the shipped `ownPaint` over a small field, cell by cell. */
async function checkPaints(page) {
  const FLOOR = 200, TINT = 28, OTHER = 133, CODE = 700 | 512 << 10 | 341 << 20, NEXT = 1023 | 5 << 20
  const g = (x, y, z, level, kind) => [x, y, z, level, kind]
  const brick = 8 | TINT << 8, paintOf = (c) => [0, 10, 20].map((s) => ((c >> s & 1023) / 1023) ** 2)
  // A front on cells (3, 2) and (4, 2) of the tile west of the origin, its neighbour on (15, 2).
  const cases = [
    ['a cell of the front', g(-13, 210, 18, 0, brick), CODE], ['its lowest cell', g(-13, 205, 18, 0, brick), CODE], ['its highest', g(-13, 220, 18, 0, brick), CODE],
    ['the cell under it', g(-13, 204, 18, 0, brick), 0], ['the cell over it', g(-13, 221, 18, 0, brick), 0], ['the column beside it', g(-14, 210, 18, 0, brick), 0],
    ["the neighbour's own table", g(-1, 210, 18, 0, brick), NEXT], ['a tint nobody named', g(-13, 210, 18, 0, 8 | OTHER << 8), 0],
    ...[9, 10, 12].map((m) => [`material ${m}`, g(-13, 210, 18, 0, m | TINT << 8), CODE]), ...[4, 11].map((m) => [`material ${m}`, g(-13, 210, 18, 0, m | TINT << 8), 0]),
    ['rubble', g(-13, 210, 18, 0, brick | 16), 0], ['no tint', g(-13, 210, 18, 0, 8), 0], ['a tile with no front', g(40, 210, 18, 0, brick), 0], ['a place outside the field', g(90000, 210, 18, 0, brick), 0],
    ['20 cm cells', g(-7, 105, 9, 1, brick), CODE], ['40 cm', g(-4, 52, 4, 2, brick), CODE], ['80 cm', g(-2, 26, 2, 3, brick), CODE], ['1.6 m', g(-1, 13, 1, 4, brick), CODE], ['3.2 m', g(-1, 6, 0, 5, brick), 0],
  ]
  const tail = [(-PAINT_SIDE / 2) >>> 0, (-PAINT_SIDE / 2) >>> 0, PAINT_SIDE, 0, ...Array(PAINT_SIDE ** 2 + 2 * PAINT_TABLE + 341).fill(0)]
  const tables = PAINT_HEAD + PAINT_SIDE ** 2, tile = tables + 2 * PAINT_TABLE
  tail[PAINT_HEAD + (PAINT_SIDE / 2 + 1) * PAINT_SIDE + PAINT_SIDE / 2 - 1] = tile
  tail[tables] = tail[tables + PAINT_TABLE] = FLOOR
  tail[tables + TINT] = CODE | 1 << 30; tail[tables + PAINT_TABLE + TINT] = NEXT | 1 << 30
  for (const [u, v, table] of [[3, 2, 1], [4, 2, 1], [15, 2, 2]]) for (const [level, start] of [0, 256, 320, 336, 340].entries()) {
    tail[tile + start + (v >> level) * (16 >> level) + (u >> level)] ||= 5 | 20 << 10 | table << 20
  }
  const code = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct G { eye: vec3f, sea: f32, sun: vec4f, fog: vec4f, fogTint: vec4f, day: f32 }
var<private> g: G;
@group(0) @binding(0) var<storage, read> marks: array<u32>;
@group(0) @binding(1) var<storage, read> asked: array<i32>;
@group(0) @binding(2) var<storage, read_write> result: array<vec4f>;
fn kindExactAt(c: vec3i, level: u32) -> u32 { return 9u; }
${VIS_PACK_WGSL}
${PAINT.split('fn paintBase(')[0]}
${WALL_FINISH_WGSL}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x * 5u;
  result[id.x] = ownPaint(vec3i(asked[i], asked[i + 1u], asked[i + 2u]), u32(asked[i + 3u]), u32(asked[i + 4u]));
}`
  const ask = (words) => page.evaluate(async ({ code, tail, asked, words }) => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
    if (errors.length) throw new Error(errors.map((m) => m.lineNum + ' ' + m.message).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main', constants: { WALL_PAINT_WORDS: words } } })
    const make = (data) => { const b = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
    const n = asked.length / 5, size = n * 16
    const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
    pass.setPipeline(pipeline)
    // Marks stand before the field, as in the game.
    const buffers = [make(new Uint32Array([7, 7, 7, 7, ...tail])), make(new Int32Array(asked)), out]
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) }))
    pass.dispatchWorkgroups(n); pass.end()
    enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const got = Array.from(new Float32Array(read.getMappedRange()))
    device.destroy()
    return got
  }, { code, tail, asked: cases.flatMap(([, a]) => a), words })
  const got = await ask(tail.length)
  const wrong = cases.filter(([, , want], i) => {
    const [r, gr, b, w] = got.slice(i * 4, i * 4 + 4)
    return want ? w !== 1 || paintOf(want).some((v, k) => Math.abs(v - [r, gr, b][k]) > 1e-5) : w !== 0
  }).map(([name]) => name)
  check(!wrong.length, `a front's own paints: ${cases.length} cells take the paint of their front, or keep their tint${wrong.length ? `, but not ${wrong.join(', ')}` : ''}`)
  check((await ask(0)).every((v) => v === 0), 'a pack without paints of its own draws its tints')
}

const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>walls</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
const results = []
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await checkCladding(page)
  await checkBrick(page)
  await checkPaints(page)
  // One scene a call: all of them at once are more than a message can carry.
  for (const one of scenes) results.push(...await page.evaluate(async ({ shader, scenes, size, rays, rebuilt }) => {
    const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
    const module = device.createShaderModule({ code: shader })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
    if (errors.length) throw new Error(errors.map((m) => `${m.lineNum}: ${m.message}`).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main', constants: { WALL_FINISH_WORDS: rebuilt } } })
    const outs = []
    for (const s of scenes) {
      const make = (data, usage) => { const b = device.createBuffer({ size: Math.max(data.byteLength, 16), usage: usage | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
      const g = new Float32Array(20); g.set(s.eye); g.set(s.sun, 4)
      const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const field = new Float32Array(s.words); for (const [i, v] of s.set) field[i] = v
      field.fill(s.bins[2], s.bins[0], s.bins[1])
      const buffers = [make(g, GPUBufferUsage.UNIFORM), make(field, GPUBufferUsage.STORAGE), make(new Uint32Array(s.cells), GPUBufferUsage.STORAGE), out,
        make(new Float32Array([s.aim[0], 0, s.aim[1], 0, s.n[1], 0, -s.n[0], 0]), GPUBufferUsage.UNIFORM)]
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) }))
      pass.dispatchWorkgroups(Math.ceil(rays / 8), Math.ceil(rays / 8)); pass.end()
      enc.copyBufferToBuffer(out, 0, read, 0, size); device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ); outs.push(Array.from(new Float32Array(read.getMappedRange())))
      for (const b of [...buffers, read]) b.destroy()
    }
    return outs
  }, {
    shader, size: RAYS * RAYS * 48, rays: RAYS, rebuilt: one.rebuilt ?? 0,
    scenes: [one].map((s) => ({
      eye: s.eye, aim: s.aim ?? s.mid, n: s.n, cells: Array.from(s.cells), words: s.field.length,
      // A sun 50 degrees up, over the eye's shoulder.
      sun: [s.n[0] * 0.64, 0.77, s.n[1] * 0.64, 0],
      bins: [WALL_AT + 4, WALL_AT + 4 + WALL_SIDE * WALL_SIDE, s.field[WALL_AT + 4]],
      set: [...s.field.subarray(WALL_AT, WALL_AT + 4)].map((v, i) => [WALL_AT + i, v])
        .concat([...s.field.subarray(WALL_AT + 4 + WALL_SIDE ** 2, WALL_AT + 4 + WALL_SIDE ** 2 + (s.planes ?? 1) * (WALL_PLANE + 1))].map((v, i) => [WALL_AT + 4 + WALL_SIDE ** 2 + i, v])),
    })),
  }))
} finally { await browser.close(); server.close() }

for (const [k, s] of scenes.entries()) {
  if (s.nose) continue
  if (s === beside) {
    check(results[k].length === results[s.beside].length && results[k].every((v, i) => Object.is(v, results[s.beside][i])), 'a stock wall is the same wall in a bundle with reconstructed ones')
    continue
  }
  if (s === upper) {
    let wrong = 0, projected = 0
    for (let i = 0; i < results[k].length; i += 12) {
      const code = results[k][i + 5], y = results[k][i + 9]
      if (!code) continue
      projected++
      if (y < 12 || y >= 42 || ((code - 1) >> 12) !== 2047) wrong++
    }
    check(projected > 1000 && !wrong, `reconstruction: ${projected} rays on its own storey, ${wrong} outside or shaded by generated trim`)
    continue
  }
  if (s.bend) {
    let seen = 0, stepped = 0, far = 0
    for (let i = 0; i < RAYS * RAYS; i++) {
      const [rx, ry, rz, t, t2, code, kind, face] = results[k].slice(i * 12, i * 12 + 8)
      const q = [s.eye[0] + rx * t - s.mid[0], s.eye[2] + rz * t - s.mid[1]]
      if (!kind || face === 3 || face === 4 || Math.hypot(...q) > 12 || s.eye[1] + ry * t > EAVE - 1) continue
      seen++
      if (!code) { stepped++; continue }
      const p = [s.eye[0] + rx * t2 - s.mid[0], s.eye[2] + rz * t2 - s.mid[1]], out = s.walls.map((n) => p[0] * n[0] + p[1] * n[1])
      far = Math.max(far, Math.abs(s.bend > 0 ? Math.max(...out) : Math.min(...out)))
    }
    check(seen > 1000 && stepped / seen <= 1 - 0.995 && far <= 0.35, `two walls meeting at ${s.degrees} degrees with a ${s.bend} degree turn, from ${s.aside} cells aside: no seam (${stepped} of ${seen} rays stepped, ${far.toFixed(2)} cells off; max 0.5% and 0.35)`)
    continue
  }
  const raw = [], smooth = [], under = [], middle = []
  let covered = 0, throughHole = 0, glass = 0, glassMoved = 0, inside = 0, insideMoved = 0
  for (let i = 0; i < RAYS * RAYS; i++) {
    const [rx, ry, rz, t, t2, code, kind, face, cx, , cz] = results[k].slice(i * 12, i * 12 + 11)
    if (!kind) continue
    const at = (d) => [s.eye[0] + rx * d, s.eye[1] + ry * d, s.eye[2] + rz * d]
    // y as the openings count it: by the middle of a row.
    const split = (p) => { const d = [p[0] - s.mid[0], p[2] - s.mid[1]]; return { out: d[0] * s.n[0] + d[1] * s.n[1], u: d[0] * s.n[1] - d[1] * s.n[0], y: p[1] - 0.5 } }
    const before = split(at(t)), after = split(at(t2)), cell = split([cx + 0.5, 0, cz + 0.5])
    const inHole = (q) => Math.abs(q.u - HOLE.u) < HOLE.half - 1 && Math.abs(q.y - HOLE.y) < HOLE.half - 1
    if (kind === GLASS) { glass++; if (code) glassMoved++; continue }
    // Where the plane itself is open, nothing may be drawn on it.
    const plane = -((s.eye[0] - s.mid[0]) * s.n[0] + (s.eye[2] - s.mid[1]) * s.n[1]) / (rx * s.n[0] + rz * s.n[1])
    const q = split(at(plane)), chipped = [CHIP, NICK].some((o) => Math.abs(q.u - o.u) < o.half - 1 && Math.abs(q.y - o.y) < o.half - 1)
    if (inHole(q) || chipped) { throughHole++; if (code) covered++; continue }
    if (cell.out < -1.5) { inside++; if (code) insideMoved++; continue }
    // Plain wall: clear of the openings, the ends and the top.
    const plain = Math.abs(before.u) < s.half - 3 && before.y < EAVE - 1 && face !== 3 && face !== 4
      && [HOLE, PANE, CHIP, NICK].every((o) => Math.abs(before.u - o.u) > o.half + 3 || Math.abs(before.y - o.y) > o.half + 3)
    if (!plain) continue
    raw.push({ smooth: true, off: before.out, facing: face })
    smooth.push({ smooth: code > 0, off: after.out, facing: (code - 1) & 4095 })
    if (code) {
      const shade = (((code - 1) >> 12) & 31) / 31, sun = (((code - 1) >> 17) & 63) / 63, below = BASE + STOREY - 0.35 - after.y
      if (below > 0.1 && below < 1) under.push([shade, sun])
      if (after.y > 6 && after.y < 14) middle.push([shade, sun])
    }
  }
  const name = `a wall at ${+s.degrees.toFixed(2)} degrees`, old = judgeWall(raw), now = judgeWall(smooth)
  if (s.degrees % 90 && s.degrees !== HAIR) check(old.fails.length > 0, `${name}, as voxels: fails, as it must (${old.fails.join('; ')})`)
  check(!now.fails.length, `${name}: ${now.fails.join('; ') || `${(now.share * 100).toFixed(1)}% smooth, within ${now.far.toFixed(3)} cells, one facing (${smooth.length} rays)`}`)
  check(throughHole > 50 && covered === 0, `${name}: its hole, chip and nick stay open (${covered} of ${throughHole} rays covered)`)
  check(glass > 50 && glassMoved === 0, `${name}: its glass keeps its own surface (${glassMoved} of ${glass} rays moved)`)
  check(insideMoved === 0, `${name}: what a hole shows of its depth stays voxels (${insideMoved} of ${inside} rays moved)`)
  const mean = (list, i) => list.reduce((a, v) => a + v[i], 0) / Math.max(list.length, 1)
  check(under.length > 20 && mean(under, 0) < BOUNDS.underBelt && mean(under, 1) < BOUNDS.underBelt, `${name}: shaded under its belt (ambient ${mean(under, 0).toFixed(2)}, sun ${mean(under, 1).toFixed(2)}; max ${BOUNDS.underBelt})`)
  check(middle.length > 20 && mean(middle, 0) > BOUNDS.openWall && mean(middle, 1) > BOUNDS.openWall, `${name}: open below it (ambient ${mean(middle, 0).toFixed(2)}, sun ${mean(middle, 1).toFixed(2)}; min ${BOUNDS.openWall})`)
}

// The eye in the gap between a step and the plane: the corrected surface would be behind it, which reads as open sky.
const near = scenes.map((s, k) => [s, results[k]]).filter(([s]) => s.nose)
const behind = near.map(([s, r]) => { let n = 0; for (let i = 0; i < r.length; i += 12) if (r[i + 6] && r[i + 7] && r[i + 3] > 0 && r[i + 3] < 3) n++; return n })
check(near.length >= 8 && behind.every((n) => n > 100), `${near.length} eyes stand in the air between a step and the plane, and see the step (fewest ${Math.min(...behind)} rays)`)
check(results.every((r) => { for (let i = 0; i < r.length; i += 12) if (r[i + 5] && !(r[i + 4] > 0)) return false; return true }), 'no smooth wall is drawn behind the eye')
// The street still shows through the windows of a room, so its planes follow the packs and the core there too.
{
  const sent = [], update = wallFieldUpdater()
  const core = (epoch) => ({ memory: new WebAssembly.Memory({ initial: 1 }), epoch, bay_road_epoch() { return this.epoch }, bay_wall_field: () => 0, bay_wall_field_words: () => 4 })
  let now = core(1)
  const tick = (active) => { const n = sent.length; update(now, { wallField: (f) => sent.push(f) }, 100, 100, active); return sent.length - n }
  const seen = [tick(true), tick(true), tick(false)]
  now.epoch = 2; seen.push(tick(false), tick(false))
  now = core(2); seen.push(tick(false), tick(false))
  check(seen.join() === '1,0,0,1,0,1,0', `indoors the planes are sent again for a new pack and a new core, and only then (${seen.join()})`)
}
// Rules of the pass around the function, read from its text.
// The stock city must not pay for reconstructed walls: each candidate plane's trim is read behind the override.
check(WALL_SURFACE.includes('if (WALL_FINISH_WORDS != 0u && roadField[k + 7u] == 0.0)') && WALL_SURFACE.split('roadField[k + 7u]').length === 2, 'only a bundle with reconstructed walls reads the trim of every candidate plane')
const trace = readSource(new URL('../page/march-trace.ts', import.meta.url), 'utf8')
// The pick guard encloses both the window branch and the opaque wall branch.
const guard = trace.split('if (hit.y == 0.0 && (g.flags & 16u) == 0u) {')[1] ?? ''
check(/^\s*if \(isSealedUpperWindow\(kind\)\) \{[^{}]*\} else if [^{}]+\{\s*let wall = wallHit/.test(guard), 'a pick keeps the cell it met, so damage and edits land on it')
check((0x20000607 & 0x210f000f) !== 6 && (0x20000607 & 0x210fff1f) !== 0x0607 && /0x210f000fu\) == 6u \|\| \(packed & 0x210fff1fu\) == 0x0607u/.test(trace), 'a smooth concrete wall is never a road')

const dir = args.includes('--png') ? args[args.indexOf('--png') + 1] : null
if (args.includes('--png') && !dir) { console.error('--png needs the folder with columbus.png'); process.exit(2) }
if (dir) {
  const shot = decodePng(readFileSync(join(resolve(dir), 'columbus.png')))
  const r = ripple(shot, [1690, 300, 1900, 440])
  const s = seam(shot, [132, 268, 152, 279])
  check(s >= BOUNDS.seam, `Columbus, the near blue bay's corner: its darkest column is ${(s * 100).toFixed(0)}% of the wall (min ${BOUNDS.seam * 100}%)`)
  check(r <= BOUNDS.ripple, `Columbus, the corner house's plain wall: ${r.toFixed(2)}% ripple (max ${BOUNDS.ripple}%)`)
}
console.log(failures.length ? `\n${failures.length} FAILED` : '\nsmooth walls: all checks passed')
process.exit(failures.length ? 1 : 0)
