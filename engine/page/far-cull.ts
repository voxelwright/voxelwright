// Which of the far model's faces are drawn, settled on the GPU before the pass (#2590). The page chooses by section (far.ts
// `FarDraws`): boxes of up to 500 m, so from a street between houses it asks for some three million faces a frame, of which
// a few in a hundred end in the picture. The rest stand behind the houses, look away, lie outside the view inside a box that
// is partly in it, or are smaller than the gap between two pixels' middles. Each still cost four runs of the vertex shader,
// twice over near the handover (its depth pass, then its colour).
//
// So every held face lives in a few shared pages (`FacePages`) instead of a buffer a tile, and a compute pass tests each
// asked face once against what the march met this frame, taken down to its farthest depth by 8 x 8 pixels and on by
// halves. What passes is written as a list, and each list is one indirect draw that reads its faces from the page. The
// tests only leave out what the raster and the depth test would have: the picture is the same.
//
// A list keeps its order within a page, and the pages follow one another: where two faces lie at one depth the same one
// wins each frame. (Between two pages it may be the other of the two than in the frame drawn whole.)
import { createComputePipelineAsync } from './pipeline-registry.ts'

/** The bytes of a face (far.ts). */
export const FACE = 20
/** Faces a page holds: 64 MB of them, inside the least a storage binding may be (128 MB). */
export const PAGE_FACES = 3_200_000
/** Faces one workgroup tests: a chunk of one draw. */
export const CHUNK = 256
/** Draws a frame may ask, and faces: past either the frame is drawn the old way, whole. */
export const MOST_ASKED = 12_000_000

/** Hands out runs of `cap` places, first fit, and joins what is given back with what is free beside it. */
export class Runs {
  private readonly free: { at: number; n: number }[]
  constructor(cap: number) { this.free = [{ at: 0, n: cap }] }
  take(n: number): number {
    for (let i = 0; i < this.free.length; i++) {
      const f = this.free[i]
      if (f.n < n) continue
      const at = f.at
      f.at += n; f.n -= n
      if (!f.n) this.free.splice(i, 1)
      return at
    }
    return -1
  }
  give(at: number, n: number): void {
    if (!n) return
    let i = 0
    while (i < this.free.length && this.free[i].at < at) i++
    this.free.splice(i, 0, { at, n })
    const next = this.free[i + 1]
    if (next && at + n === next.at) { this.free[i].n += next.n; this.free.splice(i + 1, 1) }
    const before = this.free[i - 1]
    if (before && before.at + before.n === at) { before.n += this.free[i].n; this.free.splice(i, 1) }
  }
}

/** Where a band's faces are: a page's buffer, the first of them in it, and how to let them go. */
export interface FaceRun { readonly buffer: GPUBuffer; readonly first: number; give(): void }

export class FacePages {
  readonly pages: { buffer: GPUBuffer; runs: Runs; faces: number }[] = []
  private readonly device: GPUDevice
  constructor(device: GPUDevice) { this.device = device }
  take(bytes: number): FaceRun {
    const n = Math.max(1, Math.ceil(bytes / FACE))
    for (const p of this.pages) {
      const at = p.runs.take(n)
      if (at >= 0) return this.run(p, at, n)
    }
    const faces = Math.max(PAGE_FACES, n)
    const p = { buffer: this.device.createBuffer({ label: `far faces ${this.pages.length}`, size: faces * FACE, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }), runs: new Runs(faces), faces }
    this.pages.push(p)
    return this.run(p, p.runs.take(n), n)
  }
  private run(p: FacePages['pages'][number], first: number, n: number): FaceRun {
    let held = true
    return { buffer: p.buffer, first, give: () => { if (held) { held = false; p.runs.give(first, n) } } }
  }
  destroy(): void { for (const p of this.pages.splice(0)) p.buffer.destroy() }
}

/** Swaps a piece of the far shader for another, or says that it is no longer there. */
const swap = (src: string, from: string, to: string): string => {
  if (src.split(from).length !== 2) throw new Error(`far-cull: the far shader has no single ${JSON.stringify(from.slice(0, 60))}`)
  return src.replace(from, () => to)
}

const SECTION_WGSL = /* wgsl */ `
fn sectionAt(slot: u32, stride: u32) -> B {
  let o = slot * stride;
  let p = sections[o]; let q = sections[o + 1u]; let r = sections[o + 2u]; let s = sections[o + 3u];
  return B(p.xyz, p.w, bitcast<u32>(q.x), q.y, q.z, bitcast<u32>(q.w), r.xyz, r.w, s.xyz, s.w);
}`

/** The far model's shader with its faces read from a page by the list (`vsShown`, `vsNeonShown`), and its section by number. */
export function shownWgsl(far: string): string {
  let s = swap(far, '@group(1) @binding(0) var<uniform> b: B;', /* wgsl */ `@group(1) @binding(0) var<storage, read> sections: array<vec4f>;
@group(1) @binding(1) var<storage, read> faces: array<u32>;
@group(1) @binding(2) var<storage, read> shown: array<vec2u>;
// Where this list begins in \`shown\`, and how many vec4 a section is from the next.
@group(1) @binding(3) var<uniform> list: vec4u;
var<private> b: B;${SECTION_WGSL}`)
  s = swap(s, '  @location(8) @interpolate(flat) surveySkin: u32,', '  @location(8) @interpolate(flat) surveySkin: u32,\n  @location(10) @interpolate(flat) slot: u32,')
  for (const head of ['fn ours(in: Out) -> bool {', 'fn shadeFar(in: Out) -> vec4f {', 'fn neonFar(in: Out) -> vec4f {']) s = swap(s, head, `${head}\n  b = sectionAt(in.slot, list.y);`)
  const entry = (name: string, body: string) => /* wgsl */ `
@vertex fn ${name}(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let it = shown[list.x + ii];
  b = sectionAt(it.y, list.y);
  let o = it.x * 5u;
  var out = ${body}(vi, faces[o], faces[o + 1u], faces[o + 2u], faces[o + 3u], faces[o + 4u]);
  out.slot = it.y;
  return out;
}`
  return s + entry('vsShown', 'farVertex') + entry('vsNeonShown', 'neonVertex')
}

const COARSE_WGSL = /* wgsl */ `
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var made: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let last = vec2i(textureDimensions(depth)) - 1;
  var far = 1.0;
  for (var y = 0; y < 8; y++) { for (var x = 0; x < 8; x++) { far = min(far, textureLoad(depth, min(vec2i(id.xy) * 8 + vec2i(x, y), last), 0)); } }
  textureStore(made, id.xy, vec4f(far));
}`
const HALF_WGSL = /* wgsl */ `
@group(0) @binding(0) var was: texture_2d<f32>;
@group(0) @binding(1) var made: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let last = vec2i(textureDimensions(was)) - 1; let p = vec2i(id.xy) * 2;
  let far = min(min(textureLoad(was, min(p, last), 0).x, textureLoad(was, min(p + vec2i(1, 0), last), 0).x),
                min(textureLoad(was, min(p + vec2i(0, 1), last), 0).x, textureLoad(was, min(p + vec2i(1, 1), last), 0).x));
  textureStore(made, id.xy, vec4f(far));
}`
/** Levels of the farthest depth: 8, 16 ... 256 pixels a side. */
const LEVELS = 6

// Two dispatches a list: \`count\` marks what is kept of each chunk and how many, the page-long sums give each chunk its
// place, and \`write\` lays the faces down there in order.
const TEST_WGSL = /* wgsl */ `
struct V { eye: vec3f, tanHalf: f32, right: vec3f, aspect: f32, up: vec3f, reach: f32, forward: vec3f, shaded: f32, sun: vec3f, pixel: f32 }
struct B { pos: vec3f, cell: f32, nth: u32, u0: f32, w0: f32, whole: u32, c0: vec3f, born: f32, c2: vec3f, pad4: f32 }
struct Job { firstDraw: u32, draws: u32, chunks: u32, base: u32, firstChunk: u32, args: u32, stride: u32, levels: u32, size: vec2f, nearest: f32, pad: f32 }
@group(0) @binding(0) var<uniform> v: V;
@group(0) @binding(1) var<storage, read> sections: array<vec4f>;
@group(0) @binding(2) var<storage, read> draws: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> shown: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> marks: array<u32>;
@group(0) @binding(5) var<storage, read_write> sums: array<u32>;
@group(0) @binding(6) var<storage, read_write> args: array<u32>;
@group(0) @binding(7) var farthest: texture_2d<f32>;
@group(1) @binding(0) var<storage, read> faces: array<u32>;
@group(2) @binding(0) var<uniform> job: Job;
${SECTION_WGSL}
/** The draw a chunk is of: draws are in order of their first chunk (\`w\`). */
fn drawOf(chunk: u32) -> vec4u {
  var lo = job.firstDraw; var hi = job.firstDraw + job.draws - 1u;
  while (lo < hi) { let mid = (lo + hi + 1u) / 2u; if (draws[mid].w <= chunk) { lo = mid; } else { hi = mid - 1u; } }
  return draws[lo];
}
fn kept(w0: u32, w1: u32, w2: u32, b: B) -> bool {
  let x = f32(w0 & 0x7ffu); let z = f32((w0 >> 11u) & 0x7ffu); let lu = f32(w0 >> 22u) * b.cell;
  let y0 = f32(w1 & 0xffffu); let y1 = f32(w1 >> 16u); let lw = f32(w2 & 0x3ffu) * b.cell;
  let axis = (w2 >> 10u) & 3u; let side = f32((w2 >> 12u) & 1u);
  var n: vec3f; var p: vec3f; var du: vec3f; var dv: vec3f;
  if (axis == 0u) { n = vec3f(0.0, 1.0, 0.0); p = vec3f(x, y1, z); du = b.c0 * lu; dv = b.c2 * lw; }
  else if (axis == 1u) { n = b.c0 * (side * 2.0 - 1.0); p = vec3f(x + side, y0, z); du = b.c2 * lw; dv = vec3f(0.0, y1 - y0, 0.0); }
  else { n = b.c2 * (side * 2.0 - 1.0); p = vec3f(x, y0, z + side); du = b.c0 * lu; dv = vec3f(0.0, y1 - y0, 0.0); }
  let at = b.pos + b.c0 * (p.x * b.cell) + vec3f(0.0, p.y, 0.0) + b.c2 * (p.z * b.cell) - v.eye;
  if (dot(n, at) >= 0.0) { return false; }
  // A landmark's faces are grown to a pixel in the vertex shader: they are only turned away by which way they look.
  if (b.whole == 1u) { return true; }
  var lo = vec2f(1e9); var hi = vec2f(-1e9); var near = 1e9; var furthest = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let c = at + du * f32(i & 1u) + dv * f32(i >> 1u);
    let d = dot(c, v.forward);
    near = min(near, d); furthest = max(furthest, dot(c, c));
    let q = vec2f(dot(c, v.right) / (v.tanHalf * v.aspect), -dot(c, v.up) / v.tanHalf) / max(d, 1.0);
    lo = min(lo, q); hi = max(hi, q);
  }
  // Nearer than the least the far model draws (far.ts \`ours\`).
  if (furthest < job.nearest * job.nearest) { return false; }
  if (near < 2.0) { return true; }
  let a = (lo * 0.5 + 0.5) * job.size; let z1 = (hi * 0.5 + 0.5) * job.size;
  if (z1.x <= 0.0 || z1.y <= 0.0 || a.x >= job.size.x || a.y >= job.size.y) { return false; }
  // No pixel's middle inside it (a hundredth of a pixel to spare: the raster rounds corners to a 256th).
  if (any(round(a - 0.01) == round(z1 + 0.01))) { return false; }
  let p0 = vec2u(clamp(a - 1.0, vec2f(0.0), job.size - 1.0)); let p1 = vec2u(clamp(z1 + 1.0, vec2f(0.0), job.size - 1.0));
  let long = max(p1.x - p0.x, p1.y - p0.y);
  let level = min(select(0u, 32u - countLeadingZeros(long >> 3u), long >= 8u), job.levels - 1u);
  let t0 = vec2i(p0 >> vec2u(3u + level)); let t1 = vec2i(p1 >> vec2u(3u + level));
  if (any(t1 - t0 > vec2i(1))) { return true; }
  let met = min(min(textureLoad(farthest, t0, level).x, textureLoad(farthest, vec2i(t1.x, t0.y), level).x),
                min(textureLoad(farthest, vec2i(t0.x, t1.y), level).x, textureLoad(farthest, t1, level).x));
  // Behind what the march met in every pixel it covers, by the seed's own margin (far.ts \`seedDepth\`).
  return met <= 0.0 || 1.0 / near > met / (1.003 + 0.02 * met) * 0.997;
}
var<workgroup> bits: array<atomic<u32>, ${CHUNK / 32}>;
@compute @workgroup_size(64) fn count(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  let d = drawOf(g.x); let first = (g.x - d.w) * ${CHUNK}u;
  let b = sectionAt(d.z, job.stride);
  for (var k = 0u; k < ${CHUNK / 64}u; k++) {
    let i = l + k * 64u;
    if (first + i >= d.y) { break; }
    let o = (d.x + first + i) * 5u;
    if (kept(faces[o], faces[o + 1u], faces[o + 2u], b)) { atomicOr(&bits[i >> 5u], 1u << (i & 31u)); }
  }
  workgroupBarrier();
  if (l < ${CHUNK / 32}u) { marks[(job.firstChunk + g.x) * ${CHUNK / 32}u + l] = atomicLoad(&bits[l]); }
  if (l == 0u) {
    var n = 0u;
    for (var i = 0u; i < ${CHUNK / 32}u; i++) { n += countOneBits(atomicLoad(&bits[i])); }
    sums[job.firstChunk + g.x] = n;
  }
}
// The running sum of a list's chunks, in two goes: by blocks of 256, then over the blocks. \`sums\` past the chunks holds the blocks'.
const BLOCK = 256u;
var<workgroup> part: array<u32, 256>;
@compute @workgroup_size(256) fn blocks(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  let i = g.x * BLOCK + l;
  part[l] = select(0u, sums[job.firstChunk + min(i, job.chunks - 1u)], i < job.chunks);
  workgroupBarrier();
  for (var s = 1u; s < BLOCK; s = s << 1u) {
    if ((l & s) != 0u) { part[l] += part[(l & ~(s - 1u)) - 1u]; }
    workgroupBarrier();
  }
  if (i < job.chunks) { sums[job.firstChunk + i] = part[l]; }
}
// (At most 256 blocks a list, 16.7 M faces: \`sums\` in a block then ends with the block's own total.)
@compute @workgroup_size(256) fn whole(@builtin(local_invocation_index) l: u32) {
  let blocks = (job.chunks + BLOCK - 1u) / BLOCK;
  part[l] = select(0u, sums[job.firstChunk + min((l + 1u) * BLOCK, job.chunks) - 1u], l < blocks);
  workgroupBarrier();
  for (var s = 1u; s < BLOCK; s = s << 1u) {
    if ((l & s) != 0u) { part[l] += part[(l & ~(s - 1u)) - 1u]; }
    workgroupBarrier();
  }
  if (l < blocks) { sums[arrayLength(&sums) - 256u + l] = part[l]; }
  if (l == 0u) { args[job.args] = 4u; args[job.args + 1u] = part[255]; args[job.args + 2u] = 0u; args[job.args + 3u] = 0u; }
}
@compute @workgroup_size(${CHUNK / 32}) fn write(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  let c = g.x; let block = c / BLOCK;
  let mark = marks[(job.firstChunk + c) * ${CHUNK / 32}u + l];
  if (mark == 0u) { return; }
  var at = job.base;
  if (block > 0u) { at += sums[arrayLength(&sums) - 256u + block - 1u]; }
  if (c % BLOCK > 0u) { at += sums[job.firstChunk + c - 1u]; }
  for (var i = 0u; i < l; i++) { at += countOneBits(marks[(job.firstChunk + c) * ${CHUNK / 32}u + i]); }
  let d = drawOf(c); let first = d.x + (c - d.w) * ${CHUNK}u + l * 32u;
  for (var m = mark; m != 0u; m &= m - 1u) { shown[at] = vec2u(first + countTrailingZeros(m), d.z); at++; }
}`
export const FAR_CULL_WGSL = { coarse: COARSE_WGSL, half: HALF_WGSL, test: TEST_WGSL }

/** The lists a frame draws: past the handover, across it, and those near a neon light. */
export type ListName = 'opaque' | 'draw' | 'neon'
/** A frame's asked draws, as `FarDraws` keeps them. */
export interface AskedList { readonly n: number; readonly bufs: readonly (GPUBuffer | null)[]; readonly slot: Int32Array; readonly start: Int32Array; readonly count: Int32Array }

/** The jobs a frame's lists make: one a page and list, each a run of draws and of chunks. */
export interface FarJobs { jobs: { page: number; list: ListName; firstDraw: number; draws: number; firstChunk: number; chunks: number; base: number }[]; draws: number; chunks: number; faces: number }
/** Lays a frame's lists out by page: `words` takes four numbers a draw (first face, faces, section, first chunk of its job). */
export function layOut(lists: readonly { name: ListName; list: AskedList }[], pageOf: (b: GPUBuffer) => number, pages: number, words: Uint32Array): FarJobs | null {
  const out: FarJobs = { jobs: [], draws: 0, chunks: 0, faces: 0 }
  for (const { name, list } of lists) for (let page = 0; page < pages; page++) {
    const job = { page, list: name, firstDraw: out.draws, draws: 0, firstChunk: out.chunks, chunks: 0, base: out.faces }
    for (let i = 0; i < list.n; i++) {
      const b = list.bufs[i], of = b ? pageOf(b) : -1
      if (of < 0) return null
      if (of !== page) continue
      if (out.draws * 4 + 4 > words.length) return null
      const o = out.draws * 4
      words[o] = list.start[i]; words[o + 1] = list.count[i]; words[o + 2] = list.slot[i]; words[o + 3] = job.chunks
      job.draws++; out.draws++
      job.chunks += Math.ceil(list.count[i] / CHUNK); out.faces += list.count[i]
    }
    out.chunks += job.chunks
    if (job.chunks > 65_535 || out.faces > MOST_ASKED) return null
    if (job.draws) out.jobs.push(job)
  }
  return out
}

const MOST_DRAWS = 16_384, MOST_JOBS = 48, JOB = 256

export interface FarCull {
  /** Tests the frame's faces against `depth`, in passes of its own on `encoder`: false when it cannot, and the frame is then drawn whole. */
  test(encoder: GPUCommandEncoder, depth: GPUTextureView, size: readonly [number, number], alloc: readonly [number, number], lists: readonly { name: ListName; list: AskedList }[], sections: GPUBuffer, stride: number, nearest: number): boolean
  /** Draws a list tested this frame with the pipeline that is set (its layout: `layout` at group 1). */
  issue(pass: GPURenderPassEncoder, list: ListName): void
  has(list: ListName): boolean
  readonly layout: GPUBindGroupLayout
  /** Faces asked and chunks tested, last frame. */
  readonly stats: { asked: number; chunks: number; jobs: number; /** Why the last frame was refused, or empty. */ refused: string }
  readonly args: GPUBuffer
  screenGone(): void
  /** Lets go of everything made for the pages and the picture; the next test makes it anew. */
  release(): void
  destroy(): void
}

export async function createFarCull(device: GPUDevice, pages: FacePages, uniforms: GPUBuffer): Promise<FarCull> {
  const C = GPUShaderStage.COMPUTE, V = GPUShaderStage.VERTEX
  const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: 'read-only-storage' } })
  const write = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: 'storage' } })
  const testLayout = device.createBindGroupLayout({ label: 'far cull', entries: [
    { binding: 0, visibility: C, buffer: {} }, read(1), read(2), write(3), write(4), write(5), write(6), { binding: 7, visibility: C, texture: { sampleType: 'unfilterable-float' } },
  ] })
  const pageLayout = device.createBindGroupLayout({ label: 'far cull page', entries: [read(0)] })
  const jobLayout = device.createBindGroupLayout({ label: 'far cull job', entries: [{ binding: 0, visibility: C, buffer: { hasDynamicOffset: true, minBindingSize: 48 } }] })
  const layout = device.createBindGroupLayout({ label: 'far shown', entries: [
    { binding: 0, visibility: V | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: V, buffer: { type: 'read-only-storage' } },
    { binding: 2, visibility: V, buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: V | GPUShaderStage.FRAGMENT, buffer: { hasDynamicOffset: true, minBindingSize: 16 } },
  ] })
  const coarseLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, texture: { sampleType: 'depth' } }, { binding: 1, visibility: C, storageTexture: { format: 'r32float' } }] })
  const halfLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } }, { binding: 1, visibility: C, storageTexture: { format: 'r32float' } }] })
  const pipe = (label: string, code: string, entryPoint: string, layouts: GPUBindGroupLayout[]) => createComputePipelineAsync(device, {
    label, layout: device.createPipelineLayout({ bindGroupLayouts: layouts }), compute: { module: device.createShaderModule({ label, code }), entryPoint },
  }, { warmPhase: 'first5m' })
  const all = [testLayout, pageLayout, jobLayout]
  const [coarse, half, count, blocks, whole, lay] = await Promise.all([
    pipe('far cull coarse', COARSE_WGSL, 'main', [coarseLayout]), pipe('far cull half', HALF_WGSL, 'main', [halfLayout]),
    pipe('far cull count', TEST_WGSL, 'count', all), pipe('far cull blocks', TEST_WGSL, 'blocks', all),
    pipe('far cull whole', TEST_WGSL, 'whole', all), pipe('far cull write', TEST_WGSL, 'write', all),
  ])
  const words = new Uint32Array(MOST_DRAWS * 4), jobWords = new ArrayBuffer(MOST_JOBS * JOB), jobU32 = new Uint32Array(jobWords), jobF32 = new Float32Array(jobWords)
  const listWords = new Uint32Array(MOST_JOBS * JOB / 4)
  const { STORAGE, COPY_DST, UNIFORM, INDIRECT, COPY_SRC } = GPUBufferUsage
  const draws = device.createBuffer({ label: 'far cull draws', size: words.byteLength, usage: STORAGE | COPY_DST })
  const jobsAt = device.createBuffer({ label: 'far cull jobs', size: jobWords.byteLength, usage: UNIFORM | COPY_DST })
  const listsAt = device.createBuffer({ label: 'far shown lists', size: listWords.byteLength, usage: UNIFORM | COPY_DST })
  const args = device.createBuffer({ label: 'far cull args', size: MOST_JOBS * 16, usage: STORAGE | INDIRECT | COPY_SRC })
  const jobBind = device.createBindGroup({ layout: jobLayout, entries: [{ binding: 0, resource: { buffer: jobsAt, size: 48 } }] })
  let shown: GPUBuffer | null = null, marks: GPUBuffer | null = null, sums: GPUBuffer | null = null, room = 0, chunkRoom = 0
  let pyramid: { texture: GPUTexture; all: GPUTextureView; levels: GPUTextureView[]; halves: GPUBindGroup[]; w: number; h: number } | null = null
  let coarseBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  let testBind: GPUBindGroup | null = null, boundSections: GPUBuffer | null = null
  const pageBinds: GPUBindGroup[] = [], drawBinds: (GPUBindGroup | null)[] = []
  const pageNo = new Map<GPUBuffer, number>()
  let last: FarJobs | null = null
  const stats = { asked: 0, chunks: 0, jobs: 0, refused: '' }
  const offset = new Uint32Array(1)
  const forget = () => { testBind = null; drawBinds.length = 0 }
  const screenGone = () => { pyramid?.texture.destroy(); pyramid = null; coarseBinds = new WeakMap(); forget() }
  const pyramidOf = (alloc: readonly [number, number]) => {
    const w = Math.ceil(alloc[0] / 8), h = Math.ceil(alloc[1] / 8)
    if (pyramid && pyramid.w === w && pyramid.h === h) return pyramid
    screenGone()
    // (Sides that halve evenly: a level's cell is always two of the finer one's, as the test's shifts take it.)
    const by = 1 << (LEVELS - 1), size = [Math.ceil(w / by) * by, Math.ceil(h / by) * by]
    const texture = device.createTexture({ label: 'far cull depth', size, format: 'r32float', mipLevelCount: LEVELS, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING })
    const levels = Array.from({ length: LEVELS }, (_, i) => texture.createView({ baseMipLevel: i, mipLevelCount: 1 }))
    const halves = levels.slice(1).map((view, i) => device.createBindGroup({ layout: halfLayout, entries: [{ binding: 0, resource: levels[i] }, { binding: 1, resource: view }] }))
    return pyramid = { texture, all: texture.createView(), levels, halves, w, h }
  }
  const release = () => {
    screenGone()
    for (const b of [shown, marks, sums]) b?.destroy()
    shown = marks = sums = null; room = chunkRoom = 0
    pageBinds.length = 0; pageNo.clear(); boundSections = null; last = null
  }
  return {
    layout, stats, args, screenGone, release,
    test(encoder, depth, size, alloc, lists, sections, stride, nearest) {
      last = null
      while (pageBinds.length < pages.pages.length) {
        const buffer = pages.pages[pageBinds.length].buffer
        pageNo.set(buffer, pageBinds.length)
        pageBinds.push(device.createBindGroup({ layout: pageLayout, entries: [{ binding: 0, resource: { buffer } }] }))
      }
      const asked = layOut(lists, (b) => pageNo.get(b) ?? -1, pageBinds.length, words)
      stats.refused = asked ? asked.jobs.length > MOST_JOBS ? `${asked.jobs.length} jobs` : '' : `too many, or a band outside the pages: ${lists.map((l) => `${l.name} ${l.list.n}`).join(', ')}`
      if (!asked || stats.refused) return false
      stats.asked = asked.faces; stats.chunks = asked.chunks; stats.jobs = asked.jobs.length
      last = asked
      if (!asked.jobs.length) return true
      if (asked.faces > room || asked.chunks > chunkRoom) {
        shown?.destroy(); marks?.destroy(); sums?.destroy()
        room = Math.min(MOST_ASKED, Math.ceil(Math.max(asked.faces, room) * 1.25)); chunkRoom = Math.ceil(Math.max(asked.chunks, chunkRoom) * 1.25)
        shown = device.createBuffer({ label: 'far shown', size: room * 8, usage: STORAGE })
        marks = device.createBuffer({ label: 'far cull marks', size: chunkRoom * CHUNK / 8, usage: STORAGE })
        sums = device.createBuffer({ label: 'far cull sums', size: (chunkRoom + 256) * 4, usage: STORAGE })
        forget()
      }
      const p = pyramidOf(alloc)
      if (boundSections !== sections) { boundSections = sections; forget() }
      testBind ??= device.createBindGroup({ layout: testLayout, entries: [
        { binding: 0, resource: { buffer: uniforms, size: 80 } }, { binding: 1, resource: { buffer: sections } }, { binding: 2, resource: { buffer: draws } }, { binding: 3, resource: { buffer: shown! } },
        { binding: 4, resource: { buffer: marks! } }, { binding: 5, resource: { buffer: sums! } }, { binding: 6, resource: { buffer: args } }, { binding: 7, resource: p.all },
      ] })
      for (const [i, j] of asked.jobs.entries()) {
        const o = i * JOB / 4
        jobU32[o] = j.firstDraw; jobU32[o + 1] = j.draws; jobU32[o + 2] = j.chunks; jobU32[o + 3] = j.base
        jobU32[o + 4] = j.firstChunk; jobU32[o + 5] = i * 4; jobU32[o + 6] = stride / 16; jobU32[o + 7] = LEVELS
        jobF32[o + 8] = size[0]; jobF32[o + 9] = size[1]; jobF32[o + 10] = nearest; jobF32[o + 11] = 0
        listWords[o] = j.base; listWords[o + 1] = stride / 16
      }
      device.queue.writeBuffer(draws, 0, words, 0, asked.draws * 4)
      device.queue.writeBuffer(jobsAt, 0, jobWords, 0, asked.jobs.length * JOB)
      device.queue.writeBuffer(listsAt, 0, listWords, 0, asked.jobs.length * JOB / 4)
      let bind = coarseBinds.get(depth)
      if (!bind) coarseBinds.set(depth, bind = device.createBindGroup({ layout: coarseLayout, entries: [{ binding: 0, resource: depth }, { binding: 1, resource: p.levels[0] }] }))
      const pass = encoder.beginComputePass({ label: 'far cull' })
      pass.setPipeline(coarse); pass.setBindGroup(0, bind)
      pass.dispatchWorkgroups(Math.ceil(p.w / 8), Math.ceil(p.h / 8))
      pass.setPipeline(half)
      for (const [i, b] of p.halves.entries()) { pass.setBindGroup(0, b); pass.dispatchWorkgroups(Math.ceil(p.w / (16 << i)), Math.ceil(p.h / (16 << i))) }
      pass.setBindGroup(0, testBind)
      const each = (pipeline: GPUComputePipeline, groups: (j: FarJobs['jobs'][number]) => number) => {
        pass.setPipeline(pipeline)
        for (const [i, j] of asked.jobs.entries()) { offset[0] = i * JOB; pass.setBindGroup(1, pageBinds[j.page]); pass.setBindGroup(2, jobBind, offset, 0, 1); pass.dispatchWorkgroups(groups(j)) }
      }
      each(count, (j) => j.chunks)
      each(blocks, (j) => Math.ceil(j.chunks / 256))
      // (The blocks' sums have one place: a list is summed and laid before the next.)
      for (const [i, j] of asked.jobs.entries()) {
        offset[0] = i * JOB
        pass.setBindGroup(1, pageBinds[j.page]); pass.setBindGroup(2, jobBind, offset, 0, 1)
        pass.setPipeline(whole); pass.dispatchWorkgroups(1)
        pass.setPipeline(lay); pass.dispatchWorkgroups(j.chunks)
      }
      pass.end()
      return true
    },
    has: (list) => !!last?.jobs.some((j) => j.list === list),
    issue(pass, list) {
      if (!last) return
      for (const [i, j] of last.jobs.entries()) {
        if (j.list !== list) continue
        const bind = drawBinds[j.page] ??= device.createBindGroup({ layout, entries: [
          { binding: 0, resource: { buffer: boundSections! } }, { binding: 1, resource: { buffer: pages.pages[j.page].buffer } }, { binding: 2, resource: { buffer: shown! } }, { binding: 3, resource: { buffer: listsAt, size: 16 } },
        ] })
        offset[0] = i * JOB
        pass.setBindGroup(1, bind, offset, 0, 1)
        pass.drawIndirect(args, i * 16)
      }
    },
    destroy() {
      release()
      for (const b of [draws, jobsAt, listsAt, args]) b.destroy()
    },
  }
}
