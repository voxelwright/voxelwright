// node test/span-deck.mjs [--gpu]: the Golden Gate's roadway as the page lays it over its cells (#2325, page/march/span.ts).
//
//   Without --gpu, from the landmark that ships and this checkout's core: the line the shader has is the core's to 6 mm from
//   landing to landing, and the lines painted along it are told.
//   With --gpu, the shader's own `deckHit` over a deck of steps: whatever step a ray meets it is moved to the smooth deck,
//   paint is where the line is and not where its cells are, a hole stays a hole and a rail stays a rail.
//
// The first deck of it was steps of a quarter cell, which every pixel of the road had to be walked for; the second took its
// paint from the step a ray met, half a metre from what it saw.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { landmarksBin } from '../sf/landmarks.mjs'
import { stand } from '../sf/far/landmark-faces.mjs'
import { SPAN_DECK, SPAN_F32, SPAN_LINE, SPAN_STRUCT, packSpan, roadAt, spanOf } from '../page/march/span.ts'
import { has, here, start } from './kit.mjs'

const GOLDEN_GATE = 2, ASPHALT = 6, PAINT = 9, STEEL = 12
const { exports: core } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page/core.wasm'))))
const pack = landmarksBin()
core.bay_begin()
const room = core.bay_room(pack.length) // (It may move the memory, so before that is looked at.)
new Uint8Array(core.memory.buffer, room, pack.length).set(pack)
assert.ok(core.world_landmark_load() > 0, 'the core reads the landmarks that ship')
const hero = JSON.parse(readFileSync(join(here, 'sf/heroes.json'), 'utf8')).find((h) => h.sort === GOLDEN_GATE)
const { at, turn } = stand(hero)
const foot = [Math.round(at.x), Math.round(hero.foot * 10), Math.round(at.z)]
const span = spanOf(core, GOLDEN_GATE, foot, turn)

assert.ok(span && span.from < -1300 && span.to > 1400, `it runs from landing to landing: ${span?.from} to ${span?.to}`)
let high = 0, across = 0, where = 0
for (let u = -1315; u <= 1412; u += 0.5) {
  const [w, y] = roadAt(span, u)
  if (Math.abs(w - core.hero_line(GOLDEN_GATE, u, 0)) > across) { across = Math.abs(w - core.hero_line(GOLDEN_GATE, u, 0)); where = u }
  high = Math.max(high, Math.abs(y - core.hero_line(GOLDEN_GATE, u, 1)))
}
assert.ok(high < 0.006 && across < 0.03, `the shader's roadway is ${high} m off in height and ${across} m across, there at u ${where}`)
assert.deepEqual(span.marks.map((m) => Math.round(m[0] * 100)), [55, 1000, 345, 675], 'its median, edge and lane lines')
assert.ok(span.marks.every((m) => (m[6] & 15) === PAINT && m[1] > 0.1 && m[1] < 0.13))
// The Marin end's turnaround, past the landing, is told by the same line and has lines of its own.
assert.ok(span.painted[0] < -1310 && span.painted[1] > 1413 && span.painted[1] < 1423 && span.to > 1500, `its lines are told from ${span.painted}`)
assert.equal(spanOf(core, 1, foot, turn), null, 'a landmark without a line has no deck to lay')
assert.ok(packed(null).every((v) => v === 0), 'nothing is told where there is no bridge')
// A brick's mean colour (paged-bricks.ts, for far cells) has the lines painted on it in it: on the deck it was pale squares
// 1.6 m wide beside the lines, which are drawn where they are. No built city runs in CI, so this reads the shader.
const lit = readFileSync(join(here, 'page/march-shade/lit-primary.ts'), 'utf8')
assert.match(lit.slice(0, lit.indexOf('sampleDirectionalMip(')).split('\n').at(-2), /hit\.level >= 1u && !refinedRoad\(v0Center\.w, roadMeta\)/, "the deck's asphalt takes its own colour and not its brick's mean")
console.log(`its roadway is within ${(high * 1000).toFixed(0)} mm in height and ${(across * 1000).toFixed(0)} mm across, ${span.marks.length} painted lines: ok`)

function packed(of, anchor = [0, 0, 0]) {
  const f = new Float32Array(SPAN_F32)
  packSpan(f, 0, of, anchor)
  return f
}

if (has('gpu')) {
  // Rays from a car's height at the tops of the deck's steps, as the walk meets them, cells of 10 to 40 cm.
  // (HOLE: nothing of the deck is there. SHAVED: only its top cell is gone, and the ray meets the next. ISLAND: past where its lines are told.)
  const HOLE = [-590, -588], SHAVED = [-600, -598], rays = [], frame = (u, w) => [u * span.along[0] - w * span.along[1], u * span.along[1] + w * span.along[0]]
  const inFrame = (x, z) => [x * span.along[0] + z * span.along[1], z * span.along[0] - x * span.along[1]]
  const eyes = [[-612, -608], [1430, 1434]].map(([u, from]) => {
    const at = [u, roadAt(span, u)[1] + 1.4, roadAt(span, u)[0] + 4.5], [x, z] = frame(at[0], at[2])
    return { from, w: at[2], eye: [x * 10, at[1] * 10, z * 10] }
  })
  let seed = 1
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647)
  while (rays.length < 5120) {
    const { from, w: middle, eye } = eyes[rays.length < 4096 ? 0 : 1], ashore = rays.length >= 4096
    const level = rays.length % 3, size = 1 << level, rail = rays.length % 16 === 15
    const [x, z] = frame(from + random() * (rays.length % 5 ? 30 : ashore ? 60 : 200), middle + (random() - 0.5) * 12)
    const cell = [Math.floor((x * 10) / size), 0, Math.floor((z * 10) / size)]
    const [u, w] = inFrame(((cell[0] + 0.5) * size) / 10, ((cell[2] + 0.5) * size) / 10)
    const shaved = !rail && u > SHAVED[0] && u < SHAVED[1]
    cell[1] = Math.ceil((roadAt(span, u)[1] * 10) / size - 0.5) - (shaved ? 2 : 1)
    const to = [x * 10 - eye[0], (cell[1] + 1) * size - eye[1], z * 10 - eye[2]], t = Math.hypot(...to)
    if (Math.abs(w - roadAt(span, u)[0]) < 0.8 || Math.abs(w - roadAt(span, u)[0]) > 11) continue
    rays.push({ eye, rd: to.map((v) => v / t), t, cell, level, kind: rail ? STEEL : ASPHALT, shaved, ashore })
  }
  const code = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct Level { boxMin: vec3f, scale: f32, boxSize: vec3f, cells: vec3i }
${SPAN_STRUCT}
struct Given { eye: vec3f, span: Span, level: array<Level, 5> }
struct Ray { rd: vec3f, t: f32, cell: vec3i, level: u32, eye: vec3f, kind: u32 }
struct Met { at: vec2f, kind: u32, cell: vec3i }
@group(0) @binding(0) var<uniform> span: Span;
@group(0) @binding(1) var<storage, read> rays: array<Ray>;
@group(0) @binding(2) var<storage, read_write> met: array<Met>;
var<private> g: Given;
${SPAN_LINE}
// The tree: a deck of whole cells, painted white all over but for a hole.
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  let size = f32(1u << L);
  let q = spanTurn((vec3f(c + g.level[L].cells) + 0.5) * size) * 0.1;
  if (q.y + select(0.0, size * 0.1, q.x > ${SHAVED[0]}.0 && q.x < ${SHAVED[1]}.0) > spanRoad(q.x).y || (q.x > ${HOLE[0]}.0 && q.x < ${HOLE[1]}.0)) { return 0u; }
  return ${span.marks[1][6]}u;
}
${SPAN_DECK}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let r = rays[id.x];
  g.eye = r.eye;
  g.span = span;
  for (var i = 0u; i < 5u; i++) {
    let size = f32(1u << i);
    let low = vec3i(floor(g.eye / size)) - 2048;
    g.level[i] = Level(vec3f(low) * size, 1.0 / size, vec3f(4096.0), low);
  }
  let on = deckHit(r.rd, r.t, r.cell, r.level, r.kind, 3u);
  // (Whatever is laid on the deck was let through to it by its cell alone, as the flat fill asks.)
  met[id.x] = Met(select(vec2f(-1.0), on, on.y == 0.0 || deckMayBe(r.cell, r.level, r.kind)), deckKind, deckCell);
}`
  const given = new ArrayBuffer(rays.length * 48), f32 = new Float32Array(given), i32 = new Int32Array(given)
  rays.forEach((r, i) => { f32.set([...r.rd, r.t], i * 12); i32.set([...r.cell, r.level], i * 12 + 4); f32.set(r.eye, i * 12 + 8); i32[i * 12 + 11] = r.kind })
  const b64 = (view) => Buffer.from(view.buffer ?? view).toString('base64')
  const { url, page: open, finish } = await start(), page = await open()
  await page.route('**/blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(`${url}/blank`)
  const out = await page.evaluate(async ({ code, span, rays, count }) => {
    const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
    const device = await (await navigator.gpu.requestAdapter()).requestDevice()
    const buffer = (data, usage) => { const b = device.createBuffer({ size: data.length, usage: usage | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
    const module = device.createShaderModule({ code }), said = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
    if (said.length) return { said }
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module } })
    const size = count * 32, met = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), back = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [buffer(bytes(span), GPUBufferUsage.UNIFORM), buffer(bytes(rays), GPUBufferUsage.STORAGE), met].map((b, binding) => ({ binding, resource: { buffer: b } })) })
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
    pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(count / 64)); pass.end()
    encoder.copyBufferToBuffer(met, 0, back, 0, size)
    device.queue.submit([encoder.finish()])
    await back.mapAsync(GPUMapMode.READ)
    let s = ''
    for (const v of new Uint8Array(back.getMappedRange())) s += String.fromCharCode(v)
    return { met: btoa(s) }
  }, { code, span: b64(packed({ ...span, at: [0, 0, 0] })), rays: b64(given), count: rays.length })
  assert.deepEqual(out.said ?? [], [])
  const raw = Buffer.from(out.met, 'base64'), met = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length), mf = new Float32Array(met), mi = new Int32Array(met)
  let laid = 0, painted = 0, holes = 0, off = 0, furthest = 0, bare = 0, filled = 0, own = 0
  rays.forEach((r, i) => {
    const [t, grade] = mf.subarray(i * 8, i * 8 + 2), kind = mi[i * 8 + 2], p = r.eye.map((v, a) => (v + r.rd[a] * t) / 10), [u, w] = inFrame(p[0], p[2])
    if (r.kind === STEEL) { assert.ok(grade === 0 && t === Math.fround(r.t), 'a rail is met where it stands'); return }
    if (r.shaved) { bare++; if (grade !== 0) filled++; else assert.equal(t, Math.fround(r.t)); return }
    if (grade === 0) {
      assert.ok([HOLE, SHAVED].some(([a, b]) => u > a - 5 && u < b + 5) && t === Math.fround(r.t), `a step at u ${u} is left as it is`)
      holes++
      return
    }
    const [centre, y] = roadAt(span, u), aside = Math.abs(w - centre)
    furthest = Math.max(furthest, Math.abs(t - r.t) / 10)
    // (The deck is a curve and a ray is moved along its tangent: far off and nearly along it that is a few centimetres, a small part of a pixel.)
    off = Math.max(off, Math.abs(p[1] - y) / (0.01 + t / 10 * 0.0002))
    if (r.ashore) { if (mi[i * 8 + 4] !== r.cell[0] || mi[i * 8 + 6] !== r.cell[2]) { assert.equal(kind, span.marks[1][6], `at u ${u.toFixed(2)}, past where the lines are told, its cells say what is painted`); own++ } laid++; return }
    const edge = span.marks.some((m) => Math.abs(Math.abs(aside - m[0]) - m[1]) < 0.02 || Math.abs(Math.abs(((u - m[2] + 5) % 10 + 10) % 10 - 5) - 1.8) < 0.02)
    const paint = span.marks.find(([o, half, middle, long, every]) => Math.abs(aside - o) < half && Math.abs(every ? ((((u - middle + every / 2) % every) + every) % every) - every / 2 : u - middle) < long)
    if (!edge) assert.equal(kind, paint?.[6] ?? ASPHALT, `at u ${u.toFixed(2)}, ${aside.toFixed(2)} m out`)
    painted += paint ? 1 : 0
    laid++
  })
  assert.ok(laid > 3000 && painted > 40 && holes > 10, `${laid} rays laid on the deck, ${painted} on paint, ${holes} in the hole`)
  // (Where the deck is within 6 mm of the middle of the cell that is gone there is no telling.)
  assert.ok(bare > 40 && filled < bare * 0.12, `${filled} of ${bare} places with their top cell gone are filled in`)
  assert.ok(own > 100, `${own} rays past where its lines are told`)
  assert.ok(off < 1, `a ray is ${off.toFixed(2)} times as far off the deck as it may be: 1 cm, and 2 cm for every 100 m it came`)
  assert.ok(furthest > 0.3, 'some were moved far enough to matter')
  console.log(`  ${laid} rays were laid on the deck, up to ${furthest.toFixed(2)} m from their step; ${painted} on paint, ${holes} by the holes, ${bare} where its top is gone: ok`)
  await finish('span-deck')
}
