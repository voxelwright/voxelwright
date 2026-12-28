// Which of the far model's faces are drawn, settled on the GPU before the pass (#2590, #2646). The page chooses by
// section (far.ts `FarDraws`): boxes of up to 500 m, so from a street between houses it asks for some three million faces
// a frame, of which a few in a hundred end in the picture. The rest stand behind the houses, look away, lie outside the
// view inside a box that is partly in it, or are smaller than the gap between two pixels' middles. Each still cost four
// runs of the vertex shader, twice over near the handover (its depth pass, then its colour).
//
// So every held face lives in a few shared pages (`FacePages`) instead of a buffer a tile, and a compute pass tests each
// asked section and face once against the shared Reversed-Z Hi-Z min-depth pyramid (`hiz-cull.ts`, `512x256` 10-mip SPD
// down to `1x1`) built from what the march met this frame (and reused downstream by `frame-overlays.ts` so the full-res
// depth buffer is reduced once per frame, not twice).
//
// Stage 1 (`cullDraws`) rejects whole occluded or off-frustum sections via their conservative anchor-relative AABB stored
// in the section slab's unused padding; Stage 2 (`compactJobs`) compacts surviving draws in deterministic order and writes
// indirect dispatch counts (zeroing empty jobs and skipping `depthSeed` when zero opaque faces survive); Stages 3-6
// (`count`, `blocks`, `whole`, `write`) run indirectly only over surviving chunks using workgroup-shared section basis
// projection and 64-thread full-warp list emission. The tests only leave out what the raster and the depth test would
// have: the picture is the same.
//
// A list keeps its order within a page, and the pages follow one another: where two faces lie at one depth the same one
// wins each frame. (Between two pages it may be the other of the two than in the frame drawn whole.)
import { createHiZPyramid, publishSharedHiZ, type HiZPyramid } from './hiz-cull.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

/** The bytes of a face (far.ts). */
export const FACE = 20
/** Faces a page holds: 64 MB of them, inside the least a storage binding may be (128 MB). */
export const PAGE_FACES = 3_200_000
/** Faces one workgroup tests: a chunk of one draw. */
export const CHUNK = 256
/** How far (cells) the vertex shader bends a tree crown's corner out of its boxes at most (far.ts `crownBend`). */
export const LEAF_BEND = 8.5
/** Draws a frame may ask, and faces: past either the frame is drawn the old way, whole. */
export const MOST_ASKED = 12_000_000
/** Maximum draws per frame accepted by `far-cull`. */
export const MOST_DRAWS = 16_384
/** Maximum jobs (page x list combinations) per frame accepted by `far-cull`. */
export const MOST_JOBS = 48
/** Word offset in `args` for the shared opaque `depthSeed` `DrawIndirectParameters` `(3, anyOpaque, 0, 0)`. */
export const SEED_ARGS_WORD = MOST_JOBS * 4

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

/** Shared conservative 1..4-tap Reversed-Z Hi-Z lookup against the unified power-of-two `r32float` min-depth pyramid. */
const HIZ_SAMPLE_WGSL = /* wgsl */ `
fn sampleFarHiz(
  farthestTex: texture_2d<f32>,
  p0: vec2u,
  p1: vec2u,
  srcSize: vec2u,
  hizSize: vec2u,
  maxMip: u32,
) -> f32 {
  let t0 = min((p0 * hizSize) / srcSize, hizSize - vec2u(1u));
  let t1 = min((p1 * hizSize) / srcSize, hizSize - vec2u(1u));
  let span = max(t1.x - t0.x, t1.y - t0.y);
  let level = min(select(0u, 32u - countLeadingZeros(span - 1u), span > 1u), maxMip);
  let mipDim = max(hizSize >> vec2u(level), vec2u(1u));
  let q0 = vec2i(min(t0 >> vec2u(level), mipDim - vec2u(1u)));
  let q1 = vec2i(min(t1 >> vec2u(level), mipDim - vec2u(1u)));
  let ilevel = i32(level);
  var met = textureLoad(farthestTex, q0, ilevel).x;
  if (q1.x != q0.x) { met = min(met, textureLoad(farthestTex, vec2i(q1.x, q0.y), ilevel).x); }
  if (q1.y != q0.y) {
    met = min(met, textureLoad(farthestTex, vec2i(q0.x, q1.y), ilevel).x);
    if (q1.x != q0.x) { met = min(met, textureLoad(farthestTex, q1, ilevel).x); }
  }
  return met;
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

// Stage 1: coarse per-draw section AABB frustum + nearest + 10-mip Reversed-Z Hi-Z rejection (#2646).
// Runs 1 thread per draw across all jobs (~5-16 workgroups total) so occluded sections emit zero face-cull chunks.
const PREP_WGSL = /* wgsl */ `
struct V { eye: vec3f, tanHalf: f32, right: vec3f, aspect: f32, up: vec3f, reach: f32, forward: vec3f, shaded: f32, sun: vec3f, pixel: f32, wedge: vec4f, bear: vec4f, light: vec4f, keep0: vec4f, keep1: vec4f, jitter: vec4f }
struct PrepU {
  // x: totalDraws, y: strideVec4, z: hizW, w: hizH
  counts: vec4u,
  // x: maxMip, y: viewWu, z: viewHu, w: unused
  hiz: vec4u,
  // x: viewW, y: viewH, z: nearest, w: unused
  view: vec4f,
}
@group(0) @binding(0) var<uniform> v: V;
@group(0) @binding(1) var<storage, read> sections: array<vec4f>;
@group(0) @binding(2) var<storage, read> draws: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> drawVis: array<u32>;
@group(0) @binding(4) var<uniform> prep: PrepU;
@group(0) @binding(5) var farthest: texture_2d<f32>;
${HIZ_SAMPLE_WGSL}
fn sectionVisible(slot: u32, stride: u32) -> bool {
  if (stride < 6u) { return true; }
  let o = slot * stride;
  let whole = bitcast<u32>(sections[o + 1u].w);
  // Landmark faces grow to 1 px in the vertex shader; keep landmarks conservatively.
  if (whole == 1u || whole == 5u) { return true; }
  let bLo = sections[o + 4u];
  let bHi = sections[o + 5u];
  if (bLo.w < 0.5) { return true; }
  // (A crown's corners are bent out of its box by up to that much.)
  let bend = select(0.0, ${LEAF_BEND.toFixed(1)}, whole == 2u);
  let loRel = bLo.xyz - v.eye - bend;
  let hiRel = bHi.xyz - v.eye + bend;
  let rx = v.right / (v.tanHalf * v.aspect);
  let uy = -v.up / v.tanHalf;
  var lo = vec2f(1e9); var hi = vec2f(-1e9);
  var near = 1e9; var furthest = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let c = vec3f(
      select(loRel.x, hiRel.x, (i & 1u) != 0u),
      select(loRel.y, hiRel.y, (i & 2u) != 0u),
      select(loRel.z, hiRel.z, (i & 4u) != 0u),
    );
    let d = dot(c, v.forward);
    near = min(near, d);
    furthest = max(furthest, dot(c, c));
    let q = vec2f(dot(c, rx), dot(c, uy)) / max(d, 1.0);
    lo = min(lo, q);
    hi = max(hi, q);
  }
  if (furthest < prep.view.z * prep.view.z) { return false; }
  if (near < 2.0) { return true; }
  let a = (lo * 0.5 + 0.5) * prep.view.xy - v.jitter.zw;
  let z1 = (hi * 0.5 + 0.5) * prep.view.xy - v.jitter.zw;
  if (z1.x <= 0.0 || z1.y <= 0.0 || a.x >= prep.view.x || a.y >= prep.view.y) { return false; }
  let p0 = vec2u(clamp(a - 1.0, vec2f(0.0), prep.view.xy - 1.0));
  let p1 = vec2u(clamp(z1 + 1.0, vec2f(0.0), prep.view.xy - 1.0));
  let srcSize = max(prep.hiz.yz, vec2u(1u));
  let met = sampleFarHiz(farthest, p0, p1, srcSize, prep.counts.zw, prep.hiz.x);
  return met <= 0.0 || 1.0 / near > met / (1.003 + 0.02 * met) * 0.997;
}
@compute @workgroup_size(64) fn cullDraws(@builtin(global_invocation_id) g: vec3u) {
  let idx = g.x;
  if (idx >= prep.counts.x) { return; }
  let d = draws[idx];
  let vis = sectionVisible(d.z, prep.counts.y);
  drawVis[idx] = select(0u, (d.y + ${CHUNK - 1}u) / ${CHUNK}u, vis);
}`

// Stage 2: deterministic per-job draw compaction & indirect dispatch argument writer (#2646).
// 1 workgroup per job compacts surviving draws in original order into `activeDraws`, stores per-job active counts
// at `activeDraws[MOST_DRAWS + jobIdx]`, writes 4 `DispatchIndirectArgs` (`count`, `blocks`, `whole`, `write`) into
// `dispatchBuf`, zeroes empty jobs' `DrawIndirectArgs`, and resets the shared `depthSeed` indirect draw count.
const COMPACT_WGSL = /* wgsl */ `
struct JobRec {
  firstDraw: u32,
  draws: u32,
  firstChunk: u32,
  args: u32,
  isOpaque: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}
@group(0) @binding(0) var<storage, read> draws: array<vec4u>;
@group(0) @binding(1) var<storage, read> drawVis: array<u32>;
@group(0) @binding(2) var<storage, read> jobTable: array<JobRec>;
@group(0) @binding(3) var<storage, read_write> activeDraws: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> dispatchBuf: array<u32>;
@group(0) @binding(5) var<storage, read_write> args: array<atomic<u32>>;
var<workgroup> scanVis: array<u32, 256>;
var<workgroup> scanChk: array<u32, 256>;
@compute @workgroup_size(256) fn compactJobs(
  @builtin(workgroup_id) g: vec3u,
  @builtin(local_invocation_index) l: u32,
) {
  let jobIdx = g.x;
  let j = jobTable[jobIdx];
  if (jobIdx == 0u && l == 0u) {
    atomicStore(&args[${SEED_ARGS_WORD}u], 3u);
    atomicStore(&args[${SEED_ARGS_WORD + 1}u], 0u);
    atomicStore(&args[${SEED_ARGS_WORD + 2}u], 0u);
    atomicStore(&args[${SEED_ARGS_WORD + 3}u], 0u);
  }
  var runningDraws = 0u;
  var runningChunks = 0u;
  let tiles = (j.draws + 255u) / 256u;
  for (var tile = 0u; tile < tiles; tile++) {
    let localIdx = tile * 256u + l;
    let inRange = localIdx < j.draws;
    let chk = select(0u, drawVis[j.firstDraw + min(localIdx, max(j.draws, 1u) - 1u)], inRange);
    let vis = select(0u, 1u, chk > 0u);
    scanVis[l] = vis;
    scanChk[l] = chk;
    workgroupBarrier();
    for (var s = 1u; s < 256u; s = s << 1u) {
      if ((l & s) != 0u) {
        let peer = (l & ~(s - 1u)) - 1u;
        scanVis[l] += scanVis[peer];
        scanChk[l] += scanChk[peer];
      }
      workgroupBarrier();
    }
    if (vis != 0u) {
      let outDraw = j.firstDraw + runningDraws + (scanVis[l] - 1u);
      let outChunk = runningChunks + (scanChk[l] - chk);
      let src = draws[j.firstDraw + localIdx];
      activeDraws[outDraw] = vec4u(src.x, src.y, src.z, outChunk);
    }
    runningDraws += scanVis[255];
    runningChunks += scanChk[255];
    workgroupBarrier();
  }
  if (l == 0u) {
    activeDraws[${MOST_DRAWS}u + jobIdx] = vec4u(j.firstDraw, runningDraws, runningChunks, 0u);
    let blocksCount = (runningChunks + 255u) / 256u;
    let writeGroups = (runningChunks + 7u) / 8u;
    let dBase = jobIdx * 16u;
    dispatchBuf[dBase + 0u] = runningChunks; dispatchBuf[dBase + 1u] = 1u; dispatchBuf[dBase + 2u] = 1u; dispatchBuf[dBase + 3u] = 0u;
    dispatchBuf[dBase + 4u] = blocksCount; dispatchBuf[dBase + 5u] = 1u; dispatchBuf[dBase + 6u] = 1u; dispatchBuf[dBase + 7u] = 0u;
    dispatchBuf[dBase + 8u] = select(0u, 1u, runningChunks > 0u); dispatchBuf[dBase + 9u] = 1u; dispatchBuf[dBase + 10u] = 1u; dispatchBuf[dBase + 11u] = 0u;
    dispatchBuf[dBase + 12u] = writeGroups; dispatchBuf[dBase + 13u] = 1u; dispatchBuf[dBase + 14u] = 1u; dispatchBuf[dBase + 15u] = 0u;
    if (runningChunks == 0u) {
      atomicStore(&args[j.args], 4u);
      atomicStore(&args[j.args + 1u], 0u);
      atomicStore(&args[j.args + 2u], 0u);
      atomicStore(&args[j.args + 3u], 0u);
    }
  }
}`

// Stages 3-6: per-face culling (`count`), two-level prefix sum (`blocks`, `whole`), and full-warp compaction (`write`)
// dispatched indirectly only over chunks surviving section-level Hi-Z culling (#2590, #2646).
const TEST_WGSL = /* wgsl */ `
struct V { eye: vec3f, tanHalf: f32, right: vec3f, aspect: f32, up: vec3f, reach: f32, forward: vec3f, shaded: f32, sun: vec3f, pixel: f32, wedge: vec4f, bear: vec4f, light: vec4f, keep0: vec4f, keep1: vec4f, jitter: vec4f }
struct B { pos: vec3f, cell: f32, nth: u32, u0: f32, w0: f32, whole: u32, c0: vec3f, born: f32, c2: vec3f, pad4: f32 }
struct Job {
  firstDraw: u32, draws: u32, chunks: u32, base: u32,
  firstChunk: u32, args: u32, stride: u32, maxMip: u32,
  size: vec2f, nearest: f32, jobIdx: u32,
  hizSize: vec2u, isOpaque: u32, blockSumsBase: u32,
}
@group(0) @binding(0) var<uniform> v: V;
@group(0) @binding(1) var<storage, read> sections: array<vec4f>;
@group(0) @binding(2) var<storage, read> activeDraws: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> shown: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> marks: array<u32>;
@group(0) @binding(5) var<storage, read_write> sums: array<u32>;
@group(0) @binding(6) var<storage, read_write> args: array<atomic<u32>>;
@group(0) @binding(7) var farthest: texture_2d<f32>;
@group(1) @binding(0) var<storage, read> faces: array<u32>;
@group(2) @binding(0) var<uniform> job: Job;
${SECTION_WGSL}
${HIZ_SAMPLE_WGSL}
/** The surviving draw a compacted chunk belongs to: draws are in order of their compacted first chunk (\`w\`). */
fn drawOfActive(chunk: u32, firstDraw: u32, drawCount: u32) -> vec4u {
  var lo = firstDraw; var hi = firstDraw + drawCount - 1u;
  while (lo < hi) { let mid = (lo + hi + 1u) / 2u; if (activeDraws[mid].w <= chunk) { lo = mid; } else { hi = mid - 1u; } }
  return activeDraws[lo];
}
var<workgroup> bits: array<atomic<u32>, ${CHUNK / 32}>;
var<workgroup> wgDraw: vec4u;
var<workgroup> wgOrigin: vec3f;
var<workgroup> wgC0s: vec3f;
var<workgroup> wgC2s: vec3f;
var<workgroup> wgOCam: vec3f;
var<workgroup> wgUCam: vec3f;
var<workgroup> wgVCam: vec3f;
var<workgroup> wgYCam: vec3f;
var<workgroup> wgC0Dots: vec4f;
var<workgroup> wgC2Dots: vec4f;
var<workgroup> wgWhole: u32;
const LEAF_BEND: f32 = ${LEAF_BEND.toFixed(1)};
fn kept(w0: u32, w1: u32, w2: u32) -> bool {
  let x = f32(w0 & 0x7ffu); let z = f32((w0 >> 11u) & 0x7ffu); let luC = f32(w0 >> 22u);
  let y0 = f32(w1 & 0xffffu); let y1 = f32(w1 >> 16u); let lwC = f32(w2 & 0x3ffu);
  let axis = (w2 >> 10u) & 3u; let side = f32((w2 >> 12u) & 1u);
  var p: vec3f; var nDotAt: f32;
  if (axis == 0u) {
    p = vec3f(x, y1, z);
    nDotAt = wgOrigin.y + wgC0s.y * x + y1 + wgC2s.y * z;
  } else if (axis == 1u) {
    p = vec3f(x + side, y0, z);
    nDotAt = (side * 2.0 - 1.0) * (wgC0Dots.x + p.x * wgC0Dots.y + y0 * wgC0Dots.z + z * wgC0Dots.w);
  } else {
    p = vec3f(x, y0, z + side);
    nDotAt = (side * 2.0 - 1.0) * (wgC2Dots.x + x * wgC2Dots.y + y0 * wgC2Dots.z + p.z * wgC2Dots.w);
  }
  // A tree's crown is bent in the vertex shader (far.ts \`crownBend\`, up to LEAF_BEND cells at a corner): its faces are asked
  // about with that much room, and only those well turned away are left out, or the crowns had holes to the sky.
  let leaf = wgWhole == 2u;
  if (nDotAt >= select(0.0, 0.5 * length(wgOrigin + p.x * wgC0s + vec3f(0.0, p.y, 0.0) + p.z * wgC2s), leaf)) { return false; }
  // A landmark's faces are grown to a pixel in the vertex shader: they are only turned away by which way they look.
  if (wgWhole == 1u) { return true; }
  let baseCam = wgOCam + p.x * wgUCam + p.y * wgYCam + p.z * wgVCam;
  var duCam: vec3f; var dvCam: vec3f;
  if (axis == 0u) { duCam = luC * wgUCam; dvCam = lwC * wgVCam; }
  else if (axis == 1u) { duCam = lwC * wgVCam; dvCam = (y1 - y0) * wgYCam; }
  else { duCam = luC * wgUCam; dvCam = (y1 - y0) * wgYCam; }
  let c00 = baseCam; let c10 = baseCam + duCam; let c01 = baseCam + dvCam; let c11 = c10 + dvCam;
  let near = min(min(c00.z, c10.z), min(c01.z, c11.z));
  // Nearer than the least the far model draws (far.ts \`ours\`): skipped whenever \`near >= job.nearest\` since |c| >= d.
  if (near < job.nearest) {
    let at = wgOrigin + p.x * wgC0s + vec3f(0.0, p.y, 0.0) + p.z * wgC2s;
    var du: vec3f; var dv: vec3f;
    if (axis == 0u) { du = wgC0s * luC; dv = wgC2s * lwC; }
    else if (axis == 1u) { du = wgC2s * lwC; dv = vec3f(0.0, y1 - y0, 0.0); }
    else { du = wgC0s * luC; dv = vec3f(0.0, y1 - y0, 0.0); }
    let w10 = at + du; let w01 = at + dv; let w11 = w10 + dv;
    let furthest = max(max(dot(at, at), dot(w10, w10)), max(dot(w01, w01), dot(w11, w11)));
    if (furthest < job.nearest * job.nearest) { return false; }
  }
  if (near < select(2.0, 2.0 + 2.0 * LEAF_BEND, leaf)) { return true; }
  let q00 = c00.xy / c00.z; let q10 = c10.xy / c10.z; let q01 = c01.xy / c01.z; let q11 = c11.xy / c11.z;
  let lo = min(min(q00, q10), min(q01, q11));
  let hi = max(max(q00, q10), max(q01, q11));
  let room = select(vec2f(0.0), 0.5 * job.size * vec2f(1.0 / v.aspect, 1.0) * (1.5 * LEAF_BEND / (v.tanHalf * near)), leaf);
  let a = (lo * 0.5 + 0.5) * job.size - v.jitter.zw - room; let z1 = (hi * 0.5 + 0.5) * job.size - v.jitter.zw + room;
  if (z1.x <= 0.0 || z1.y <= 0.0 || a.x >= job.size.x || a.y >= job.size.y) { return false; }
  // No pixel's middle inside it (a hundredth of a pixel to spare: the raster rounds corners to a 256th).
  if (any(round(a - 0.01) == round(z1 + 0.01))) { return false; }
  let p0 = vec2u(clamp(a - 1.0, vec2f(0.0), job.size - 1.0));
  let p1 = vec2u(clamp(z1 + 1.0, vec2f(0.0), job.size - 1.0));
  let srcSize = max(vec2u(job.size), vec2u(1u));
  let met = sampleFarHiz(farthest, p0, p1, srcSize, job.hizSize, job.maxMip);
  // Behind what the march met in every pixel it covers, by the seed's own margin (far.ts \`seedDepth\`).
  return met <= 0.0 || 1.0 / (near - select(0.0, 1.5 * LEAF_BEND, leaf)) > met / (1.003 + 0.02 * met) * 0.997;
}
@compute @workgroup_size(64) fn count(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  if (l == 0u) {
    let jobInfo = activeDraws[${MOST_DRAWS}u + job.jobIdx];
    let d = drawOfActive(g.x, jobInfo.x, jobInfo.y);
    let b = sectionAt(d.z, job.stride);
    let rx = v.right / (v.tanHalf * v.aspect);
    let uy = -v.up / v.tanHalf;
    let origin = b.pos - v.eye;
    let c0s = b.c0 * b.cell;
    let c2s = b.c2 * b.cell;
    wgDraw = d;
    wgOrigin = origin;
    wgC0s = c0s;
    wgC2s = c2s;
    wgOCam = vec3f(dot(origin, rx), dot(origin, uy), dot(origin, v.forward));
    wgUCam = vec3f(dot(c0s, rx), dot(c0s, uy), dot(c0s, v.forward));
    wgVCam = vec3f(dot(c2s, rx), dot(c2s, uy), dot(c2s, v.forward));
    wgYCam = vec3f(rx.y, uy.y, v.forward.y);
    wgC0Dots = vec4f(dot(b.c0, origin), dot(b.c0, c0s), b.c0.y, dot(b.c0, c2s));
    wgC2Dots = vec4f(dot(b.c2, origin), dot(b.c2, c0s), b.c2.y, dot(b.c2, c2s));
    wgWhole = b.whole;
  }
  workgroupBarrier();
  let d = wgDraw;
  let first = (g.x - d.w) * ${CHUNK}u;
  for (var k = 0u; k < ${CHUNK / 64}u; k++) {
    let i = l + k * 64u;
    if (first + i >= d.y) { break; }
    let o = (d.x + first + i) * 5u;
    if (kept(faces[o], faces[o + 1u], faces[o + 2u])) { atomicOr(&bits[i >> 5u], 1u << (i & 31u)); }
  }
  workgroupBarrier();
  if (l < ${CHUNK / 32}u) { marks[(job.firstChunk + g.x) * ${CHUNK / 32}u + l] = atomicLoad(&bits[l]); }
  if (l == 0u) {
    var n = 0u;
    for (var i = 0u; i < ${CHUNK / 32}u; i++) { n += countOneBits(atomicLoad(&bits[i])); }
    sums[job.firstChunk + g.x] = n;
  }
}
// The running sum of a list's active chunks, in two goes: by blocks of 256, then over the blocks.
// Each job owns its own 256-word block-sum slice at \`sums[job.blockSumsBase + 0..255]\` so all jobs run in parallel.
const BLOCK = 256u;
var<workgroup> part: array<u32, 256>;
@compute @workgroup_size(256) fn blocks(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  let activeChunks = activeDraws[${MOST_DRAWS}u + job.jobIdx].z;
  let i = g.x * BLOCK + l;
  part[l] = select(0u, sums[job.firstChunk + min(i, max(activeChunks, 1u) - 1u)], i < activeChunks);
  workgroupBarrier();
  for (var s = 1u; s < BLOCK; s = s << 1u) {
    if ((l & s) != 0u) { part[l] += part[(l & ~(s - 1u)) - 1u]; }
    workgroupBarrier();
  }
  if (i < activeChunks) { sums[job.firstChunk + i] = part[l]; }
}
// (At most 256 blocks a list, 16.7 M faces: \`sums\` in a block then ends with the block's own total.)
@compute @workgroup_size(256) fn whole(@builtin(local_invocation_index) l: u32) {
  let activeChunks = activeDraws[${MOST_DRAWS}u + job.jobIdx].z;
  let blocksCount = (activeChunks + BLOCK - 1u) / BLOCK;
  part[l] = select(0u, sums[job.firstChunk + min((l + 1u) * BLOCK, activeChunks) - 1u], l < blocksCount);
  workgroupBarrier();
  for (var s = 1u; s < BLOCK; s = s << 1u) {
    if ((l & s) != 0u) { part[l] += part[(l & ~(s - 1u)) - 1u]; }
    workgroupBarrier();
  }
  if (l < blocksCount) { sums[job.blockSumsBase + l] = part[l]; }
  if (l == 0u) {
    let total = part[255];
    atomicStore(&args[job.args], 4u);
    atomicStore(&args[job.args + 1u], total);
    atomicStore(&args[job.args + 2u], 0u);
    atomicStore(&args[job.args + 3u], 0u);
    if (job.isOpaque != 0u && total > 0u) {
      atomicMax(&args[${SEED_ARGS_WORD + 1}u], 1u);
    }
  }
}
// Full-warp compaction: 64 threads handle 8 active chunks per workgroup (8 lanes per chunk = 256 faces).
@compute @workgroup_size(64) fn write(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) l: u32) {
  let jobInfo = activeDraws[${MOST_DRAWS}u + job.jobIdx];
  let activeChunks = jobInfo.z;
  let c = g.x * 8u + (l >> 3u);
  let lane = l & 7u;
  if (c >= activeChunks) { return; }
  let markBase = (job.firstChunk + c) * ${CHUNK / 32}u;
  let mark = marks[markBase + lane];
  if (mark == 0u) { return; }
  let block = c / BLOCK;
  var at = job.base;
  if (block > 0u) { at += sums[job.blockSumsBase + block - 1u]; }
  if (c % BLOCK > 0u) { at += sums[job.firstChunk + c - 1u]; }
  for (var i = 0u; i < lane; i++) { at += countOneBits(marks[markBase + i]); }
  let d = drawOfActive(c, jobInfo.x, jobInfo.y);
  let first = d.x + (c - d.w) * ${CHUNK}u + lane * 32u;
  for (var m = mark; m != 0u; m &= m - 1u) { shown[at] = vec2u(first + countTrailingZeros(m), d.z); at++; }
}`

export const FAR_CULL_WGSL = { prep: PREP_WGSL, compact: COMPACT_WGSL, test: TEST_WGSL }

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

const JOB = 256
const JOB_REC_WORDS = 8
const DISPATCH_STRIDE_WORDS = 16

export interface FarCull {
  /** Tests the frame's sections and faces against `depth` using the unified Reversed-Z Hi-Z pyramid: false when it cannot, and the frame is then drawn whole. */
  test(encoder: GPUCommandEncoder, depth: GPUTextureView, size: readonly [number, number], alloc: readonly [number, number], lists: readonly { name: ListName; list: AskedList }[], sections: GPUBuffer, stride: number, nearest: number): boolean
  /** Issues the fullscreen `depthSeed` triangle indirectly so zero triangles draw when all opaque faces were culled. */
  issueSeed(pass: GPURenderPassEncoder): void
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
  const prepLayout = device.createBindGroupLayout({ label: 'far cull prep', entries: [
    { binding: 0, visibility: C, buffer: {} }, read(1), read(2), write(3), { binding: 4, visibility: C, buffer: { minBindingSize: 48 } },
    { binding: 5, visibility: C, texture: { sampleType: 'unfilterable-float' } },
  ] })
  const compactLayout = device.createBindGroupLayout({ label: 'far cull compact', entries: [
    read(0), read(1), read(2), write(3), write(4), write(5),
  ] })
  const testLayout = device.createBindGroupLayout({ label: 'far cull', entries: [
    { binding: 0, visibility: C, buffer: {} }, read(1), read(2), write(3), write(4), write(5), write(6), { binding: 7, visibility: C, texture: { sampleType: 'unfilterable-float' } },
  ] })
  const pageLayout = device.createBindGroupLayout({ label: 'far cull page', entries: [read(0)] })
  const jobLayout = device.createBindGroupLayout({ label: 'far cull job', entries: [{ binding: 0, visibility: C, buffer: { hasDynamicOffset: true, minBindingSize: 64 } }] })
  const layout = device.createBindGroupLayout({ label: 'far shown', entries: [
    { binding: 0, visibility: V | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: V, buffer: { type: 'read-only-storage' } },
    { binding: 2, visibility: V, buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: V | GPUShaderStage.FRAGMENT, buffer: { hasDynamicOffset: true, minBindingSize: 16 } },
  ] })
  const pipe = (label: string, code: string, entryPoint: string, layouts: GPUBindGroupLayout[]) => createComputePipelineAsync(device, {
    label, layout: device.createPipelineLayout({ bindGroupLayouts: layouts }), compute: { module: device.createShaderModule({ label, code }), entryPoint },
  }, { warmPhase: 'first5m' })
  const hiz: HiZPyramid = createHiZPyramid(device, { maxWidth: 512, maxHeight: 256 })
  const all = [testLayout, pageLayout, jobLayout]
  const [cullDraws, compactJobs, count, blocks, whole, lay] = await Promise.all([
    pipe('far cull draws', PREP_WGSL, 'cullDraws', [prepLayout]),
    pipe('far cull compact', COMPACT_WGSL, 'compactJobs', [compactLayout]),
    pipe('far cull count', TEST_WGSL, 'count', all),
    pipe('far cull blocks', TEST_WGSL, 'blocks', all),
    pipe('far cull whole', TEST_WGSL, 'whole', all),
    pipe('far cull write', TEST_WGSL, 'write', all),
    hiz.warm(),
  ])
  const words = new Uint32Array(MOST_DRAWS * 4)
  const prepBuf = new ArrayBuffer(48), prepU32 = new Uint32Array(prepBuf), prepF32 = new Float32Array(prepBuf)
  const jobRecWords = new Uint32Array(MOST_JOBS * JOB_REC_WORDS)
  const jobWords = new ArrayBuffer(MOST_JOBS * JOB), jobU32 = new Uint32Array(jobWords), jobF32 = new Float32Array(jobWords)
  const listWords = new Uint32Array(MOST_JOBS * JOB / 4)
  const { STORAGE, COPY_DST, UNIFORM, INDIRECT, COPY_SRC } = GPUBufferUsage
  const draws = device.createBuffer({ label: 'far cull draws', size: words.byteLength, usage: STORAGE | COPY_DST })
  const drawVis = device.createBuffer({ label: 'far cull draw vis', size: MOST_DRAWS * 4, usage: STORAGE })
  const activeDraws = device.createBuffer({ label: 'far cull active draws', size: (MOST_DRAWS + MOST_JOBS) * 16, usage: STORAGE })
  const prepUniform = device.createBuffer({ label: 'far cull prep u', size: 48, usage: UNIFORM | COPY_DST })
  const jobTable = device.createBuffer({ label: 'far cull job table', size: jobRecWords.byteLength, usage: STORAGE | COPY_DST })
  const dispatchBuf = device.createBuffer({ label: 'far cull dispatch args', size: MOST_JOBS * DISPATCH_STRIDE_WORDS * 4, usage: STORAGE | INDIRECT })
  const jobsAt = device.createBuffer({ label: 'far cull jobs', size: jobWords.byteLength, usage: UNIFORM | COPY_DST })
  const listsAt = device.createBuffer({ label: 'far shown lists', size: listWords.byteLength, usage: UNIFORM | COPY_DST })
  const args = device.createBuffer({ label: 'far cull args', size: (SEED_ARGS_WORD + 4) * 4, usage: STORAGE | INDIRECT | COPY_SRC })
  const jobBind = device.createBindGroup({ layout: jobLayout, entries: [{ binding: 0, resource: { buffer: jobsAt, size: 64 } }] })
  const compactBind = device.createBindGroup({ layout: compactLayout, entries: [
    { binding: 0, resource: { buffer: draws } },
    { binding: 1, resource: { buffer: drawVis } },
    { binding: 2, resource: { buffer: jobTable } },
    { binding: 3, resource: { buffer: activeDraws } },
    { binding: 4, resource: { buffer: dispatchBuf } },
    { binding: 5, resource: { buffer: args } },
  ] })
  let shown: GPUBuffer | null = null, marks: GPUBuffer | null = null, sums: GPUBuffer | null = null, room = 0, chunkRoom = 0
  let prepBind: GPUBindGroup | null = null, testBind: GPUBindGroup | null = null
  let boundSections: GPUBuffer | null = null, boundHizView: GPUTextureView | null = null, boundHizVersion = -1
  const pageBinds: GPUBindGroup[] = [], drawBinds: (GPUBindGroup | null)[] = []
  const pageNo = new Map<GPUBuffer, number>()
  let last: FarJobs | null = null
  const stats = { asked: 0, chunks: 0, jobs: 0, refused: '' }
  const offset = new Uint32Array(1)
  const forget = () => { prepBind = null; testBind = null; drawBinds.length = 0 }
  const screenGone = () => { hiz.releaseTarget(); boundHizView = null; boundHizVersion = -1; forget() }
  const release = () => {
    screenGone()
    for (const b of [shown, marks, sums]) b?.destroy()
    shown = marks = sums = null; room = chunkRoom = 0
    pageBinds.length = 0; pageNo.clear(); boundSections = null; last = null
  }
  return {
    layout, stats, args, screenGone, release,
    test(encoder, depth, size, _alloc, lists, sections, stride, nearest) {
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
      const snap = hiz.build(encoder, depth, size[0], size[1])
      if (!snap) { stats.refused = 'hiz unavailable'; last = null; return false }
      publishSharedHiZ(encoder, depth, size[0], size[1], snap, nearest)
      if (asked.faces > room || asked.chunks > chunkRoom) {
        shown?.destroy(); marks?.destroy(); sums?.destroy()
        room = Math.min(MOST_ASKED, Math.ceil(Math.max(asked.faces, room) * 1.25)); chunkRoom = Math.ceil(Math.max(asked.chunks, chunkRoom) * 1.25)
        shown = device.createBuffer({ label: 'far shown', size: room * 8, usage: STORAGE })
        marks = device.createBuffer({ label: 'far cull marks', size: chunkRoom * CHUNK / 8, usage: STORAGE })
        sums = device.createBuffer({ label: 'far cull sums', size: (chunkRoom + MOST_JOBS * 256) * 4, usage: STORAGE })
        forget()
      }
      if (boundSections !== sections || boundHizView !== snap.view || boundHizVersion !== snap.version) {
        boundSections = sections; boundHizView = snap.view; boundHizVersion = snap.version; forget()
      }
      prepBind ??= device.createBindGroup({ layout: prepLayout, entries: [
        { binding: 0, resource: { buffer: uniforms, size: 176 } },
        { binding: 1, resource: { buffer: sections } },
        { binding: 2, resource: { buffer: draws } },
        { binding: 3, resource: { buffer: drawVis } },
        { binding: 4, resource: { buffer: prepUniform, size: 48 } },
        { binding: 5, resource: snap.view },
      ] })
      testBind ??= device.createBindGroup({ layout: testLayout, entries: [
        { binding: 0, resource: { buffer: uniforms, size: 176 } },
        { binding: 1, resource: { buffer: sections } },
        { binding: 2, resource: { buffer: activeDraws } },
        { binding: 3, resource: { buffer: shown! } },
        { binding: 4, resource: { buffer: marks! } },
        { binding: 5, resource: { buffer: sums! } },
        { binding: 6, resource: { buffer: args } },
        { binding: 7, resource: snap.view },
      ] })
      const strideVec4 = stride / 16
      const viewW = Math.max(1, Math.floor(size[0]))
      const viewH = Math.max(1, Math.floor(size[1]))
      prepU32[0] = asked.draws; prepU32[1] = strideVec4; prepU32[2] = snap.width; prepU32[3] = snap.height
      prepU32[4] = snap.maxMip; prepU32[5] = viewW; prepU32[6] = viewH; prepU32[7] = 0
      prepF32[8] = size[0]; prepF32[9] = size[1]; prepF32[10] = nearest; prepF32[11] = 0
      for (const [i, j] of asked.jobs.entries()) {
        const isOpaque = j.list === 'opaque' ? 1 : 0
        const r = i * JOB_REC_WORDS
        jobRecWords[r] = j.firstDraw; jobRecWords[r + 1] = j.draws; jobRecWords[r + 2] = j.firstChunk; jobRecWords[r + 3] = i * 4
        jobRecWords[r + 4] = isOpaque; jobRecWords[r + 5] = 0; jobRecWords[r + 6] = 0; jobRecWords[r + 7] = 0
        const o = i * JOB / 4
        jobU32[o] = j.firstDraw; jobU32[o + 1] = j.draws; jobU32[o + 2] = j.chunks; jobU32[o + 3] = j.base
        jobU32[o + 4] = j.firstChunk; jobU32[o + 5] = i * 4; jobU32[o + 6] = strideVec4; jobU32[o + 7] = snap.maxMip
        jobF32[o + 8] = size[0]; jobF32[o + 9] = size[1]; jobF32[o + 10] = nearest; jobU32[o + 11] = i
        jobU32[o + 12] = snap.width; jobU32[o + 13] = snap.height; jobU32[o + 14] = isOpaque; jobU32[o + 15] = chunkRoom + i * 256
        listWords[o] = j.base; listWords[o + 1] = strideVec4
      }
      device.queue.writeBuffer(draws, 0, words, 0, asked.draws * 4)
      device.queue.writeBuffer(prepUniform, 0, prepBuf)
      device.queue.writeBuffer(jobTable, 0, jobRecWords, 0, asked.jobs.length * JOB_REC_WORDS)
      device.queue.writeBuffer(jobsAt, 0, jobWords, 0, asked.jobs.length * JOB)
      device.queue.writeBuffer(listsAt, 0, listWords, 0, asked.jobs.length * JOB / 4)
      const pass = encoder.beginComputePass({ label: 'far cull' })
      pass.setPipeline(cullDraws); pass.setBindGroup(0, prepBind)
      pass.dispatchWorkgroups(Math.ceil(asked.draws / 64))
      pass.setPipeline(compactJobs); pass.setBindGroup(0, compactBind)
      pass.dispatchWorkgroups(asked.jobs.length)
      pass.setBindGroup(0, testBind)
      const eachIndirect = (pipeline: GPUComputePipeline, stageSlot: number) => {
        pass.setPipeline(pipeline)
        for (const [i, j] of asked.jobs.entries()) {
          offset[0] = i * JOB
          pass.setBindGroup(1, pageBinds[j.page])
          pass.setBindGroup(2, jobBind, offset, 0, 1)
          pass.dispatchWorkgroupsIndirect(dispatchBuf, (i * DISPATCH_STRIDE_WORDS + stageSlot * 4) * 4)
        }
      }
      eachIndirect(count, 0)
      eachIndirect(blocks, 1)
      eachIndirect(whole, 2)
      eachIndirect(lay, 3)
      pass.end()
      return true
    },
    issueSeed(pass) {
      pass.drawIndirect(args, SEED_ARGS_WORD * 4)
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
      hiz.destroy()
      for (const b of [draws, drawVis, activeDraws, prepUniform, jobTable, dispatchBuf, jobsAt, listsAt, args]) b.destroy()
    },
  }
}
