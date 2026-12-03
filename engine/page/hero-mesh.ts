// HMS1 exterior skins. Drawn over the authoritative fine core in its original rest coordinates.
import { MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from './hero-limits.mjs'
import { DEPTH, shader } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { DEFORM_STRUCT, DEFORM_WGSL, DEFORM_SMOOTH_WGSL, deformPointCpu, packRestDeform, type DeformState, type DeformVec3 } from './deform.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { TUBE_LIGHTS_STRUCT, TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_BYTES } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT, WORKBENCH_KNOBS_BYTES } from './workbench-knobs.ts'
import { SHADER_PROBE_STRUCTS_WGSL, SHADER_PROBE_FIND_WGSL, SHADER_PROBE_QUERY_BYTES, type ShaderProbeGpu } from './shader-probe.ts'

export const HERO_INSTANCE_BYTES = 704
export const HERO_VIEW_BYTES = 224
export const HERO_CUT_CORE = 7
export const HERO_SOOT = [0.022,0.019,0.016] as const
/** Rest-normal offsets for authored fascia/trim whose primary backing is recessed. */
export const HERO_BACKING_OFFSETS = [-.5,-1,-1.5,-2,1,-2.5,2,-3,3,-4] as const
const SIDE = 128
const VERTEX_BYTES = 20
const ATLAS_BYTES = SIDE * SIDE * 4
const MIPS = 8
const CAP_VERTEX_BYTES = 36
const align = (bytes: number, step: number) => Math.ceil(bytes / step) * step
type V3 = readonly [number, number, number]
type V4 = readonly [number, number, number, number]
export type HeroPlane = V4
export type ShaderDebugView = 'beauty' | 'role' | 'material' | 'atlas' | 'normal' | 'deform'
export const HERO_DEBUG_VIEWS = ['beauty', 'role', 'material', 'atlas', 'normal', 'deform'] as const satisfies readonly ShaderDebugView[]
export const heroDebugMode = (mode: ShaderDebugView) => HERO_DEBUG_VIEWS.indexOf(mode)

export interface HeroDescriptor {
  readonly version: 1
  readonly url: string
  readonly sha256: string
  readonly byteLength: number
}
export type HeroChart = readonly [layer: number, subrole: number, u: number, v: number, width: number, height: number]
export interface HeroGrid {
  readonly size: V3
  /** Authoritative x-fastest, then z, then y fine kinds. */
  readonly kinds: ArrayLike<number>
}
export interface HeroCrop extends HeroGrid {
  readonly origin: V3
  /** Replace all contents as one revision with the corresponding core and pose. */
  readonly revision: number
  /** Dirty local texture box from the preceding revision, when dimensions and crop origin match. */
  readonly dirty?: { readonly low: V3; readonly size: V3 }
}
export interface HeroAssetInput {
  readonly descriptor: HeroDescriptor
  readonly baseline: HeroGrid
  readonly charts?: readonly HeroChart[]
}
interface DrawRange {
  readonly first: number
  readonly count: number
  readonly layer: number
  readonly subrole: number
}
interface MeshData {
  readonly vertices: Uint8Array<ArrayBuffer>
  readonly indices: Uint8Array<ArrayBuffer>
  readonly atlas: Uint8Array<ArrayBuffer>
  readonly ranges: readonly DrawRange[]
}

function decodeMesh(buffer: ArrayBuffer): MeshData {
  const words = new DataView(buffer)
  const word = (at: number) => words.getUint32(at, true)
  const fail = () => new Error('Invalid HMS1 payload')
  if (buffer.byteLength < 32 || buffer.byteLength > MAX_HMS_BYTES || word(0) !== 0x31534d48
      || word(4) !== buffer.byteLength || word(20) !== SIDE || word(24) !== SIDE || word(28) !== 0) throw fail()
  const vertexCount = word(8), indexCount = word(12), rangeCount = word(16)
  const vertexOffset = 32 + rangeCount * 16
  const indexOffset = vertexOffset + vertexCount * VERTEX_BYTES
  const indexEnd = indexOffset + indexCount * 2
  const atlasOffset = align(indexEnd, 4)
  if (!vertexCount || vertexCount > 65_536 || !indexCount || indexCount % 3
      || indexCount / 3 > MAX_HMS_TRIANGLES || !rangeCount || rangeCount > indexCount / 3 || atlasOffset + ATLAS_BYTES !== buffer.byteLength) throw fail()
  const vertices = new Uint8Array(buffer, vertexOffset, indexOffset - vertexOffset)
  const indices = new Uint8Array(buffer, indexOffset, atlasOffset - indexOffset)
  const half = (at: number) => words.getUint16(at, true)
  if (new Uint8Array(buffer, indexEnd, atlasOffset - indexEnd).some(x => x !== 0)) throw fail()
  for (let p = vertexOffset; p < indexOffset; p += VERTEX_BYTES) {
    if ([0, 2, 4].some(i => (half(p + i) & 0x7c00) === 0x7c00) || half(p + 6) !== 0x3c00
        || half(p + 8) === 0x8000 || half(p + 10) === 0x8000
        || words.getUint8(p + 16) > 6 || words.getUint8(p + 17) > 7
        || words.getUint8(p + 18) > 9 || words.getUint8(p + 19) !== 0) throw fail()
  }
  const ranges: DrawRange[] = []
  let next = 0
  for (let p = 32; p < vertexOffset; p += 16) {
    const [first, count, layer, subrole] = [word(p), word(p + 4), word(p + 8), word(p + 12)]
    if (first !== next || !count || count % 3 || count > indexCount - next || layer > 6 || subrole > 9) throw fail()
    for (let i = first; i < first + count; i += 3) {
      const [a, b, c] = [0, 1, 2].map(k => half(indexOffset + (i + k) * 2))
      if (a === b || b === c || c === a || [a, b, c].some(id =>
        id >= vertexCount || vertices[id * VERTEX_BYTES + 16] !== layer
        || vertices[id * VERTEX_BYTES + 18] !== subrole)) throw fail()
      if (subrole) {
        const [ua, ub, uc] = [a, b, c].map(id => vertexOffset + id * VERTEX_BYTES + 12)
        if ((half(ub) - half(ua)) * (half(uc + 2) - half(ua + 2))
            === (half(uc) - half(ua)) * (half(ub + 2) - half(ua + 2))) throw fail()
      }
    }
    ranges.push({ first, count, layer, subrole })
    next += count
  }
  if (next !== indexCount) throw fail()
  return { vertices, indices, atlas: new Uint8Array(buffer, atlasOffset, ATLAS_BYTES), ranges }
}

function uploadBuffer(device: GPUDevice, label: string, data: Float32Array<ArrayBuffer> | Uint8Array<ArrayBuffer>, usage: GPUBufferUsageFlags) {
  const buffer = device.createBuffer({ label, size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(buffer, 0, data)
  return buffer
}

function extent(device: GPUDevice, size: V3) {
  if (size.some(n => !Number.isSafeInteger(n) || n <= 0 || n > device.limits.maxTextureDimension3D)) {
    throw new RangeError('Hero fine grid extent exceeds the device limit')
  }
  return size[0] * size[1] * size[2]
}

function writeVolume(device: GPUDevice, texture: GPUTexture, size: V3, values: ArrayLike<number>,
  box: { readonly low: V3; readonly size: V3 } = { low: [0,0,0], size },
) {
  const [sx,,sz] = size
  const [ox,oy,oz] = box.low
  const [w,h,d] = box.size
  const bytes = new Uint8Array(w*h*d)
  for (let z = 0; z < d; z++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const value = values[((y+oy)*sz+z+oz)*sx+x+ox]
        bytes[(z*h+y)*w+x] = texture.format === 'r8uint' ? Number(value !== 0) : value
      }
    }
  }
  // writeTexture accepts tightly packed rows. Atlas and occupancy never go through a staging buffer.
  device.queue.writeTexture({ texture, origin: box.low }, bytes, { bytesPerRow: w, rowsPerImage: h }, box.size)
}
function volume(device: GPUDevice, size: V3, format: 'r8uint' | 'r8unorm', values: ArrayLike<number>) {
  if (values.length !== extent(device,size)) throw new RangeError('Hero fine grid length does not match extent')
  const texture = device.createTexture({ label: `hero-${format}`, size, dimension: '3d', format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  writeVolume(device,texture,size,values)
  return texture
}

/** Keep original boundary cells in fine storage order, including internal cavity walls. */
export function heroSurfaceOccupancy(grid: HeroGrid): Uint8Array<ArrayBuffer> {
  const [sx,sy,sz] = grid.size
  const cells = new Uint8Array(grid.kinds.length)
  const row = sx, slice = sx*sz
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const i = y*slice+z*row+x
        if (grid.kinds[i] && (x === 0 || x === sx-1 || z === 0 || z === sz-1 || y === 0 || y === sy-1
            || !grid.kinds[i-1] || !grid.kinds[i+1] || !grid.kinds[i-row] || !grid.kinds[i+row]
            || !grid.kinds[i-slice] || !grid.kinds[i+slice])) cells[i] = 1
      }
    }
  }
  return cells
}

function atlasMip(bytes: Uint8Array<ArrayBuffer>, side: number) {
  const nextSide = side / 2
  const mip = new Uint8Array(nextSide * nextSide * 4)
  for (let y = 0; y < nextSide; y++) {
    for (let x = 0; x < nextSide; x++) {
      let nx = 0, ny = 0, nz = 0, r = 0, a = 0
      for (let k = 0; k < 4; k++) {
        const p = ((y * 2 + (k >> 1)) * side + x * 2 + (k & 1)) * 4
        const vx = bytes[p] / 127.5 - 1, vy = bytes[p + 1] / 127.5 - 1
        nx += vx; ny += vy; nz += Math.sqrt(Math.max(0, 1 - vx * vx - vy * vy))
        r += bytes[p + 2]; a += bytes[p + 3]
      }
      const length = Math.hypot(nx, ny, nz) || 1, p = (y * nextSide + x) * 4
      mip.set([Math.round((nx / length + 1) * 127.5), Math.round((ny / length + 1) * 127.5),
        Math.round(r / 4), Math.round(a / 4)], p)
    }
  }
  return mip
}

export interface HeroArchetypeBytes {
  readonly vertices: number
  readonly indices: number
  readonly atlas: number
  readonly charts: number
  readonly baseline: number
  readonly total: number
}
interface Asset {
  readonly mesh: MeshData
  readonly draws: readonly DrawRange[]
  readonly size: V3
  readonly vertex: GPUBuffer
  readonly index: GPUBuffer
  readonly chart: GPUBuffer
  readonly atlas: GPUTexture
  readonly backing: Uint8Array<ArrayBuffer>
  readonly baseline: GPUTexture
  readonly bytes: HeroArchetypeBytes
}
function resolveDrawCharts(mesh: MeshData, charts: readonly HeroChart[]) {
  for (const chart of charts) {
    if (!Array.isArray(chart) || chart.length !== 6 || !chart.every(Number.isFinite)) throw new Error('Invalid hero chart')
    const [, , u, v, w, h] = chart
    if (Math.min(u, v) < 0 || Math.min(w, h) <= 0 || u + w > 1 || v + h > 1) throw new Error('Invalid hero chart rectangle')
  }
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vertices = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const draws: DrawRange[] = []
  const rects: number[] = []
  const push = (range: DrawRange, first: number, end: number, chart?: HeroChart) => {
    draws.push({ ...range, first, count: end - first })
    rects.push(...(chart ? chart.slice(2) : [0, 0, 1, 1]))
  }
  for (const range of mesh.ranges) {
    const choices = charts.filter(c => c[0] === range.layer && c[1] === range.subrole)
    const end = range.first + range.count
    if (choices.length < 2) { push(range, range.first, end, choices[0]); continue }
    // One semantic subrole can own separate charts, e.g. the two roundels.
    // HMS1 stores atlas UVs, which identify the chart without changing its format.
    let first = range.first, previous: HeroChart | undefined
    for (let i = first; i < end; i += 3) {
      let u = 0, v = 0
      for (let j = 0; j < 3; j++) {
        const offset = indices.getUint16((i + j) * 2, true) * VERTEX_BYTES
        u += vertices.getUint16(offset + 12, true) / (3 * 65535)
        v += vertices.getUint16(offset + 14, true) / (3 * 65535)
      }
      const chart = choices.find(([, , x, y, w, h]) => u >= x - .00002 && v >= y - .00002 && u <= x + w + .00002 && v <= y + h + .00002)
      if (!chart) throw new Error('Hero triangle falls outside its detail charts')
      if (chart !== previous && i > first) { push(range, first, i, previous); first = i }
      previous = chart
    }
    push(range, first, end, previous)
  }
  return { draws, rects: Float32Array.from(rects) }
}
function uploadAsset(device: GPUDevice, mesh: MeshData, input: HeroAssetInput): Asset {
  const { baseline, charts = [] } = input
  if (extent(device, baseline.size) !== baseline.kinds.length) throw new RangeError('Invalid hero baseline grid')
  const { draws, rects } = resolveDrawCharts(mesh, charts)
  const vertex = uploadBuffer(device, 'hero-vertices', mesh.vertices, GPUBufferUsage.VERTEX)
  const index = uploadBuffer(device, 'hero-indices', mesh.indices, GPUBufferUsage.INDEX)
  const chart = uploadBuffer(device, 'hero-charts', rects, GPUBufferUsage.VERTEX)
  const atlas = device.createTexture({ label: 'hero-atlas', size: [SIDE, SIDE], mipLevelCount: MIPS,
    format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  let mip = mesh.atlas, mipBytes = 0
  for (let level = 0; level < MIPS; level++) {
    const side = SIDE >> level
    device.queue.writeTexture({ texture: atlas, mipLevel: level }, mip, { bytesPerRow: side * 4 }, [side, side])
    mipBytes += mip.byteLength
    if (side > 1) mip = atlasMip(mip, side)
  }
  const backing = heroSurfaceOccupancy(baseline)
  const baselineTexture = volume(device, baseline.size, 'r8uint', backing)
  const bytes = { vertices: vertex.size, indices: index.size, atlas: mipBytes, charts: chart.size, baseline: baseline.kinds.length }
  return { mesh, draws, vertex, index, chart, atlas, backing, baseline: baselineTexture, size: [...baseline.size],
    bytes: { ...bytes, total: bytes.vertices + bytes.indices + bytes.atlas + bytes.charts + bytes.baseline } }
}

function destroyAsset(asset: Asset) {
  asset.vertex.destroy()
  asset.index.destroy()
  asset.chart.destroy()
  asset.atlas.destroy()
  asset.baseline.destroy()
}

interface CacheEntry {
  readonly abort: AbortController
  readonly loaded: Promise<Asset>
  refs: number
  asset?: Asset
}
const deviceAssets = new WeakMap<GPUDevice, Map<string, CacheEntry>>()

function cacheFor(device: GPUDevice) {
  let cache = deviceAssets.get(device)
  if (cache) return cache
  const entries = new Map<string, CacheEntry>()
  deviceAssets.set(device, entries)
  void device.lost.then(() => {
    for (const entry of entries.values()) {
      entry.abort.abort()
      if (entry.asset) destroyAsset(entry.asset)
    }
    entries.clear()
  })
  return entries
}

function acquire(device: GPUDevice, input: HeroAssetInput, get: typeof fetch) {
  const { descriptor } = input
  if (descriptor.version !== 1 || !/^[a-f0-9]{64}$/.test(descriptor.sha256)
      || !Number.isSafeInteger(descriptor.byteLength) || descriptor.byteLength < 32 || descriptor.byteLength > MAX_HMS_BYTES) {
    throw new Error('Invalid HMS1 descriptor')
  }
  const cache = cacheFor(device), key = descriptor.sha256
  let entry = cache.get(key)
  if (!entry) {
    const abort = new AbortController()
    const created: CacheEntry = { abort, refs: 0, loaded: Promise.resolve().then(async () => {
      const response = await get(descriptor.url, { signal: abort.signal })
      if (!response.ok) throw new Error(`HMS1 fetch failed (${response.status})`)
      const payload = await response.arrayBuffer()
      if (payload.byteLength !== descriptor.byteLength) throw new Error('HMS1 byte length mismatch')
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
      if (Array.from(digest, v => v.toString(16).padStart(2, '0')).join('') !== key) throw new Error('HMS1 SHA-256 mismatch')
      // Entry identity is the generation tag. An abandoned fetch can never publish to a replacement.
      if (cache.get(key) !== created || abort.signal.aborted) throw new Error('HMS1 load superseded')
      const mesh = decodeMesh(payload)
      device.pushErrorScope('out-of-memory')
      device.pushErrorScope('validation')
      let asset: Asset | undefined
      let failure: unknown
      try {
        asset = uploadAsset(device,mesh,input)
      } catch (error) {
        failure = error
      }
      // Pop both scopes synchronously so concurrent uploads cannot nest them.
      const errors = (await Promise.all([device.popErrorScope(),device.popErrorScope()])).filter(e => e !== null)
      if (!asset) throw failure
      if (errors.length || cache.get(key) !== created || abort.signal.aborted) {
        destroyAsset(asset)
        throw new Error(errors.length ? errors.map(e => e.message).join(', ') : 'HMS1 upload superseded')
      }
      created.asset = asset
      return asset
    }) }
    cache.set(key, created)
    entry = created
  }
  entry.refs++
  const kept = entry
  let released = false
  return {
    loaded: kept.loaded,
    release() {
      if (released) return
      released = true
      if (--kept.refs === 0 && cache.get(key) === kept) {
        cache.delete(key)
        kept.abort.abort()
        if (kept.asset) destroyAsset(kept.asset)
      }
    },
  }
}

export function heroCacheStats(device: GPUDevice) {
  return [...(deviceAssets.get(device) ?? [])].map(([sha256, entry]) => ({ sha256, refs: entry.refs, bytes: entry.asset?.bytes }))
}

const HERO_SHADER = /* wgsl */ `
${DEFORM_STRUCT}
${DEFORM_WGSL}
${DEFORM_SMOOTH_WGSL}
${TUBE_LIGHTS_STRUCT}
${TUBE_LIGHTS_EVAL_WGSL}
${WORKBENCH_KNOBS_STRUCT}
${SHADER_PROBE_STRUCTS_WGSL}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}

struct View {
  vp: mat4x4f, prevVP: mat4x4f, jitterSize: vec4f, eye: vec4f,
  sun: vec4f, sunColour: vec4f, ambient: vec4f, tubeAnchor: vec4f,
}
struct Instance {
  worldMat: mat4x4f, prevWorldMat: mat4x4f, planes: array<vec4f,4>,
  deform: Deform, prevDeform: Deform, paintTint: vec4f, lampMask: vec4f, state: vec4f,
  crop: vec4i, sizeMode: vec4u, crackCenter: vec4f,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> tubeLights: TubeLights;
@group(0) @binding(2) var<uniform> knobs: WorkbenchKnobs;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;
@group(0) @binding(5) var<uniform> localLights: LocalLights;
${SUNLIT}
${localLightsEval()}
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var atlasSampler: sampler;
@group(1) @binding(2) var opaqueScene: texture_2d<f32>;
@group(1) @binding(3) var baseline: texture_3d<u32>;
@group(2) @binding(0) var<uniform> obj: Instance;
@group(2) @binding(1) var occupancy: texture_3d<u32>;
@group(2) @binding(2) var heatGrid: texture_3d<f32>;
@group(3) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(3) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(3) @binding(2) var finalDepth: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
override DEBUG: u32 = 0u;
override PREVIOUS: bool = false;
override CAP: bool = false;
override SCENE_LIGHTING: bool = false;
override PANE_SIDE: u32 = 0u;
const CUT_CORE = ${HERO_CUT_CORE}u;
const PI = 3.14159265;

struct SurfaceVertex {
  @builtin(position) position: vec4f,
  @location(0) rest: vec3f,
  @location(1) world: vec3f,
  @location(2) normal: vec3f,
  @location(3) uv: vec2f,
  @location(4) current: vec4f,
  @location(5) previous: vec4f,
  @location(6) @interpolate(flat) tags: vec4u,
  @location(7) @interpolate(flat) rect: vec4f,
  @location(8) supportScuff: vec4f,
  @location(9) restNormal: vec3f,
}
fn octNormal(o: vec2f) -> vec3f {
  var n = vec3f(o, 1.0 - abs(o.x) - abs(o.y));
  if (n.z < 0.0) { n = vec3f((1.0-abs(o.yx))*select(vec2f(-1), vec2f(1), o >= vec2f(0)), n.z); }
  return normalize(n);
}
fn vertexAt(p: vec3f, n: vec3f, uv: vec2f, tags: vec4u, rect: vec4f, supportP: vec3f) -> SurfaceVertex {
  let bent = deformSmooth(p, n, obj.deform, obj.state.w > 0.5);
  let world = obj.worldMat * vec4f(bent.pos, 1);
  let cur = view.vp * world;
  var prev = vec4f(0);
  if (PREVIOUS && obj.state.x > 0.5 && tags.x != CUT_CORE) {
    let prevP = deformPosition(p, obj.prevDeform, obj.state.w > 0.5);
    prev = view.prevVP * (obj.prevWorldMat * vec4f(prevP, 1));
  }
  let clip = vec4f(cur.xy - view.jitterSize.xy * cur.w, cur.zw);
  return SurfaceVertex(clip, p, world.xyz, (obj.worldMat * vec4f(bent.norm, 0)).xyz,
    uv, cur, prev, tags, rect, vec4f(supportP, bent.scuff), n);
}
@vertex fn meshVertex(@location(0) p: vec4f, @location(1) n: vec2f, @location(2) uv: vec2f,
                     @location(3) tags: vec4u, @location(4) rect: vec4f) -> SurfaceVertex {
  return vertexAt(p.xyz, octNormal(n), uv, tags, rect, p.xyz);
}
@vertex fn capVertex(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) supportP: vec3f) -> SurfaceVertex {
  return vertexAt(p, n, vec2f(0), vec4u(CUT_CORE,0,0,0), vec4f(0,0,1,1), supportP);
}

fn supportedCell(p: vec3f) -> vec3i {
  let origin = vec3i(floor(p));
  let size = vec3i(textureDimensions(baseline));
  var best = vec3i(-1);
  var bestDist = 1e6;
  // y,z,x iteration is increasing original fine linear index, including distance ties.
  for (var y = -1; y <= 1; y++) {
    for (var z = -1; z <= 1; z++) {
      for (var x = -1; x <= 1; x++) {
        let cell = origin + vec3i(x,y,z);
        if (any(cell < vec3i(0)) || any(cell >= size)) { continue; }
        let d = vec3f(cell) + 0.5 - p;
        let d2 = dot(d,d);
        if (d2 < bestDist && textureLoad(baseline, cell, 0).r != 0u) {
          best = cell; bestDist = d2;
        }
      }
    }
  }
  return best;
}
fn covered(in: SurfaceVertex, front: bool) -> bool {
  if (in.world.y < view.tubeAnchor.w) { return false; }
  let layer = in.tags.x;
  if (layer == 1u && ((PANE_SIDE == 1u && front) || (PANE_SIDE == 2u && !front))) { return false; }
  if (!front && layer != 1u && layer != 5u && layer != CUT_CORE && (obj.sizeMode.w & 4u) == 0u && (in.tags.y & 4u) == 0u) { return false; }
  for (var i = 0; i < obj.crop.w; i++) {
    if (dot(obj.planes[i], vec4f(in.rest, 1)) < -0.0001) { return false; }
  }
  var cell = supportedCell(in.supportScuff.xyz);
  // Rounded inward fascia and recessed trim may sit farther from the primary
  // backing than a plain exterior face. Resolve the backing using the source
  // fan and the immutable grid only.
  if (cell.x < 0 && (layer == 2u || layer == 5u)) {
    let offsets = array<f32,${HERO_BACKING_OFFSETS.length}>(${HERO_BACKING_OFFSETS.map(n => n.toFixed(1)).join(',')});
    for (var i = 0u; i < ${HERO_BACKING_OFFSETS.length}u && cell.x < 0; i++) {
      cell = supportedCell(in.rest + in.restNormal*offsets[i]);
    }
  }
  if (cell.x < 0) { return false; }
  if ((obj.sizeMode.w & 1u) == 0u) { return true; }
  let live = cell - obj.crop.xyz;
  if (any(live < vec3i(0)) || any(live >= vec3i(obj.sizeMode.xyz))) { return false; }
  return textureLoad(occupancy, live, 0).r != 0u;
}
fn charAt(p: vec3f) -> f32 {
  if ((obj.sizeMode.w & 2u) == 0u) { return 0.0; }
  let index = vec3i(floor(p));
  if (any(index < vec3i(0)) || any(index >= vec3i(textureDimensions(heatGrid)))) { return 0.0; }
  return smoothstep(0.20, 0.85, textureLoad(heatGrid, index, 0).r * obj.state.z * knobs.fx1.x);
}
fn motion(in: SurfaceVertex) -> vec2f {
  if (min(in.previous.w, in.current.w) <= 0.0001) { return vec2f(2); }
  return (in.previous.xy / in.previous.w - in.current.xy / in.current.w) * vec2f(0.5, -0.5);
}

fn aaEdge(d: f32, footprint: f32) -> f32 {
  let w = max(footprint*0.75, 0.0001);
  return 1.0 - smoothstep(-w, w, d);
}
fn boxDist(p: vec2f, s: vec2f) -> f32 {
  let d = abs(p) - s;
  return length(max(d, vec2f(0))) + min(max(d.x,d.y),0.0);
}
fn lineDist(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let d = b-a;
  return length(p-a-d*clamp(dot(p-a,d)/max(dot(d,d),1e-7),0,1));
}
fn hexU(p: vec2f) -> f32 {
  let q = vec2f(abs(p.x), p.y);
  return min(lineDist(q, vec2f(0,-0.19), vec2f(0.12,-0.19)),
    min(lineDist(q, vec2f(0.12,-0.19), vec2f(0.20,-0.05)),
        lineDist(q, vec2f(0.20,-0.05), vec2f(0.15,0.16))));
}
fn lampShape(uv: vec2f, rear: bool, aa: f32) -> vec3f {
  let p = uv-0.5;
  let side = vec2f(abs(p.x)-0.235,p.y+0.07);
  let drl = aaEdge(hexU(side)-0.018,aa);
  let projector = aaEdge(length((side-vec2f(0,0.03))*vec2f(1.7,1))-0.10,aa);
  let brow = aaEdge(boxDist(vec2f(p.x,p.y-0.27-0.13*abs(p.x)),vec2f(0.45,0.042)),aa);
  let louver = smoothstep(0.06,0.25,abs(sin(p.x*105.0)));
  let blade = max(aaEdge(boxDist(vec2f(p.x,p.y-0.12-0.16*p.x),vec2f(0.43,0.045)),aa),
    0.66*aaEdge(boxDist(vec2f(p.x,p.y+0.045-0.12*p.x),vec2f(0.35,0.026)),aa));
  return select(vec3f(brow*louver,drl,projector), vec3f(blade,0,0), rear);
}
// Seven-segment-style plate face with diagonals for V and X. Distances are in glyph space.
fn plateGlyph(p: vec2f, glyph: i32) -> f32 {
  let masks = array<u32,7>(127u,0u,0u,48u|8u,6u|32u|64u,6u,109u);
  let ends = array<vec4f,7>(
    vec4f(-.25,.38,.25,.38), vec4f(.25,.38,.25,0), vec4f(.25,0,.25,-.38),
    vec4f(-.25,-.38,.25,-.38), vec4f(-.25,0,-.25,-.38), vec4f(-.25,.38,-.25,0),
    vec4f(-.25,0,.25,0));
  var d = 1.0;
  if (glyph == 1) {
    d = lineDist(vec2f(abs(p.x),p.y), vec2f(0,-.38), vec2f(.26,.38));
  } else if (glyph == 2) {
    d = lineDist(vec2f(abs(p.x),abs(p.y)), vec2f(0,0), vec2f(.26,.38));
  } else {
    for (var k = 0u; k < 7u; k++) {
      if ((masks[glyph] & (1u << k)) != 0u) { d = min(d,lineDist(p,ends[k].xy,ends[k].zw)); }
    }
  }
  return d-0.055;
}
fn plateMark(uv: vec2f, aa: f32) -> f32 {
  let x = (uv.x-0.12)*7.0/0.76;
  return aaEdge(plateGlyph(vec2f(fract(x)-.5,(uv.y-.5)*1.25),clamp(i32(floor(x)),0,6)),aa*7.0/0.76)
    * step(0.0,x)*step(x,7.0);
}
fn crackMask(p: vec2f, scale: f32, seed: f32, aa: f32) -> f32 {
  let r = length(p);
  let a = atan2(p.y,p.x+1e-6);
  let phase = a * 7.0 + 0.21*sin(r*47.0+seed);
  let spoke = aaEdge(abs(sin(phase))*max(r,0.015)-0.0027,aa);
  let stagger = deformHash(vec3f(floor((a+PI)*2.23),seed,1.0));
  let arc = aaEdge(abs(sin(r*91.0+stagger*2.5+0.19*sin(5.0*a)))*0.012-0.0015,aa);
  return max(spoke, arc*step(0.24,stagger)*0.76) * (1.0-smoothstep(0.1,0.52,r)) * scale;
}

struct Material {
  albedo: vec3f, emission: vec3f, dispersion: vec3f, rough: f32, metal: f32,
  coat: f32, ao: f32, reactive: f32, optics: f32, normal: vec3f,
}
fn heroAtlas(uv: vec2f) -> vec4f {
  let x = dpdx(uv);
  let y = dpdy(uv);
  // Keep footprints within the two-texel base chart gutters.
  let scale = min(1.0, (2.0/128.0) / max(max(length(x),length(y)),1e-7));
  return textureSampleGrad(atlas,atlasSampler,uv,x*scale,y*scale);
}
fn material(in: SurfaceVertex, front: bool) -> Material {
  let layer = in.tags.x;
  let sub = in.tags.z;
  let uv = (in.uv - in.rect.xy) / max(in.rect.zw, vec2f(0.00001));
  let n = normalize(in.normal) * select(-1.0,1.0,front);
  let dpX = dpdx(in.world);
  let dpY = dpdy(in.world);
  let du = dpdx(uv);
  let dv = dpdy(uv);
  // Cotangent chart basis; a UV fold retains its chart handedness.
  let determinant = du.x*dv.y - dv.x*du.y;
  let t0 = (dpX*dv.y - dpY*du.y) * sign(determinant);
  let b0 = (dpY*du.x - dpX*dv.x) * sign(determinant);
  let t = t0 - n*dot(n,t0);
  let b = b0 - n*dot(n,b0);
  var texel = vec4f(0);
  if (!CAP) { texel = heroAtlas(in.uv); }
  // Paint and glass use the smooth mesh normal. Authored shutlines
  // and cracks are evaluated separately from the scanned tangent map.
  let mapXY = texel.rg * 2 - 1;
  var normal = n;
  if (dot(t,t) > 1e-14 && dot(b,b) > 1e-14 && layer != CUT_CORE && layer > 1u) {
    normal = normalize(n*sqrt(max(0.02,1.0-dot(mapXY,mapXY))) + normalize(t)*mapXY.x + normalize(b)*mapXY.y);
  }
  let localX = dpdx(in.rest);
  let localY = dpdy(in.rest);
  let aa = length(du)+length(dv);
  var m = Material(vec3f(.8,.81,.82),vec3f(0),vec3f(0),.27,.05,1,1,.55,0,normal);
  switch layer {
    case 0u: {
      m.albedo *= obj.paintTint.rgb * (texel.a/.85);
      m.rough = .27*knobs.paint0.x + knobs.paint0.y + (texel.b-.5)*.24 + in.supportScuff.w*.4;
      m.metal *= knobs.paint1.x;
      m.coat = clamp(obj.paintTint.w * knobs.paint0.z,0,1);
      if (sub == 9u) {
        let seam = abs(uv.x-0.5);
        let width = abs(du.x) + abs(dv.x);
        let shut = aaEdge(seam-.018,width);
        let bevel = sign(uv.x-0.5)*(aaEdge(seam-.035,width)-shut);
        m.albedo *= 1.0 - clamp(.26 * knobs.paint1.z,0,.9) * shut;
        m.ao -= .10 * shut;
        m.normal = normalize(normal + .12*bevel*t*inverseSqrt(max(dot(t,t),1e-14)));
      }
      if (!front) { m.albedo = vec3f(.30,.32,.34); m.metal = .78; m.rough = .46; m.coat = 0; }
    }
    case 1u: {
      m = Material(vec3f(.04),vec3f(0),vec3f(.84,.91,.89),.065,0,0,1,.85,1,normal);
      m.dispersion = mix(vec3f(1),m.dispersion,knobs.glass0.x);
      if (obj.state.y > 0.0) {
        let delta = in.rest-obj.crackCenter.xyz;
        let g00 = dot(localX,localX);
        let g11 = dot(localY,localY);
        let g01 = dot(localX,localY);
        let uvImpact = mat2x2f(du,dv) * (mat2x2f(vec2f(g11,-g01),vec2f(-g01,g00))
            * vec2f(dot(delta,localX),dot(delta,localY)) / max(g00*g11-g01*g01,1e-12));
        let crackP = select(delta.xy*0.065, uvImpact, g00*g11-g01*g01 > 1e-12 && abs(determinant) > 1e-9);
        let crack = crackMask(crackP,obj.state.y,obj.crackCenter.w,aa);
        m.dispersion *= (1.0-0.56*crack);
        m.rough += crack*.29;
        m.emission = vec3f(.19,.20,.20)*crack;
        m.reactive = .90;
      }
    }
    case 2u: {
      m = Material(vec3f(.023,.025,.027),vec3f(0),vec3f(0),.72,0,0,1,.10,0,normal);
      if (sub == 8u) {
        let edge = min(min(uv.x,1-uv.x),min(uv.y,1-uv.y));
        let dots = aaEdge(length(fract(uv*vec2f(19,23))-.5)-.20,aa*23.0);
        let frit = max(aaEdge(edge-0.32,aa),aaEdge(edge-0.45,aa)*dots);
        m.albedo = mix(m.albedo,vec3f(.009,.011,.013),frit);
        m.rough = mix(.72,.29,frit);
      }
    }
    case 3u: {
      m = Material(vec3f(.78,.81,.84),vec3f(0),vec3f(0),.16,1,0,1,.80,0,normal);
    }
    case 4u: {
      m = Material(vec3f(.015,.018,.022),vec3f(0),vec3f(0),.34,0,0,1,.25,2,normal);
      // Intersect the sight ray with the recessed emitter plane. The lens
      // remains on the exterior skin and can reflect when the emitter is out.
      let ray = normalize(in.world-view.eye.xyz);
      let lensDenom = max(abs(dot(ray,n)),0.24);
      let setback = ray*(0.12/lensDenom);
      let xx = dot(dpX,dpX);
      let yy = dot(dpY,dpY);
      let xy = dot(dpX,dpY);
      let relative = mat2x2f(du,dv)*(mat2x2f(vec2f(yy,-xy),vec2f(-xy,xx))
        *vec2f(dot(setback,dpX),dot(setback,dpY))/max(xx*yy-xy*xy,1e-12));
      let lamp = lampShape(uv+clamp(relative,vec2f(-.16),vec2f(.16)),sub>=3u,aa);
      let lens = max(lamp.x,max(lamp.y,lamp.z));
      m.rough = mix(.34,.075,lens);
      let gain = select(0.0,obj.lampMask[clamp(sub,1u,4u)-1u],sub >= 1u && sub <= 4u && (obj.sizeMode.w&4u)==0u);
      let amber = 2.0*vec3f(1,.32,.025)*lamp.x;
      let white = 3.0*vec3f(.92,.96,1)*(lamp.y*knobs.lamps0.y+lamp.z*.56);
      let red = 3.0*vec3f(1,.014,.008)*lamp.x;
      m.emission = gain * knobs.lamps0.x * select(amber+white,red,sub>=3u);
      if (dot(m.emission,m.emission)>1e-6) { m.reactive = .90; }
    }
    case 5u: {
      m = Material(vec3f(.055,.052,.050),vec3f(0),vec3f(0),.72,0,0,1,.10,0,n);
    }
    case 6u: {
      m = Material(vec3f(.79,.81,.76),
        vec3f(0),vec3f(0),.42,.15,0,1,.35,0,normal);
      if (sub == 5u) {
        let radius = length(uv-.5);
        let rim = aaEdge(radius-.49,aa) - aaEdge(radius-.40,aa);
        let roundel = roundelMark(uv);
        m.albedo = mix(mix(vec3f(.022,.041,.09),vec3f(.72,.76,.8),roundel),vec3f(.71,.75,.80),rim);
        m.metal = mix(.24,1,rim);
        m.rough = mix(.24,.19,rim);
      } else if (sub == 6u || sub == 7u) {
        m.albedo = mix(vec3f(.72,.75,.70),vec3f(.012,.017,.022),plateMark(vec2f(1.0-uv.x,uv.y),aa));
      }
    }
    default: {
      // CUT_CORE is generated geometry. Its material never takes an atlas or exterior projection.
      let shear = .06 * deformNoise(in.rest * vec3f(4,19,4));
      m = Material(vec3f(.22,.23,.24)+shear,vec3f(0),vec3f(0),.49,.79,0,.78,.90,0,n);
    }
  }
  let char = charAt(in.rest);
  m.albedo = mix(m.albedo,vec3f(${HERO_SOOT.join(',')}),char);
  m.rough = clamp(mix(m.rough,.90,char),.045,1);
  m.coat *= 1.0-char;
  m.emission *= 1.0-char;
  m.dispersion *= 1.0-char;
  m.metal *= 1.0-char;
  m.ao = mix(1,m.ao,knobs.paint1.w);
  if (obj.state.x < .5 || obj.state.x > 1.5 || char > 0.0) { m.reactive = .90; }
  return m;
}

fn schlick(f0: vec3f, c: f32) -> vec3f {
  return f0+(1.0-f0)*pow(1.0-clamp(c,0,1),5);
}
fn specular(rough: f32, nv: f32, nl: f32, nh: f32) -> f32 {
  let a = rough*rough;
  let a2 = a*a;
  let d = 1.0+(a2-1.0)*nh*nh;
  let gV = nl*sqrt(nv*nv*(1.0-a2)+a2);
  let gL = nv*sqrt(nl*nl*(1.0-a2)+a2);
  return a2/(PI*d*d)*0.5/max(gV+gL,1e-5);
}
struct LightTerms { hdr: vec3f, diffuse: vec3f, coat: vec3f, env: vec3f, trans: vec3f, opacity: f32 }
fn shade(in: SurfaceVertex,m: Material,front: bool) -> LightTerms {
  let n = m.normal;
  let v = normalize(view.eye.xyz-in.world);
  let l = view.sun.xyz;
  let h0 = v+l;
  let h = h0*inverseSqrt(max(dot(h0,h0),1e-12));
  let nl = max(dot(n,l),0.0);
  let nv = max(dot(n,v),.001);
  let nh = max(dot(n,h),0.0);
  let vh = max(dot(v,h),0.0);
  let f0 = mix(vec3f(.04),m.albedo,m.metal);
  let f = clamp(schlick(f0,vh)*knobs.paint1.y,vec3f(0),vec3f(1));
  let coatF = clamp(schlick(vec3f(.04),vh).r*m.coat*knobs.paint1.y,0,1);
  let coatR = clamp(select(.095,knobs.paint0.w,knobs.paint0.w>=0),.045,1);
  let studio = 1.0 - min(tubeLights.header.w,1.0)*.90;
  let anchorP = in.world-view.tubeAnchor.xyz;
  var visibility = 1.0;
  if (SCENE_LIGHTING && nl > 0.0 && studio > .11 && view.sun.w > 0.0) {
    let shadow = sunlit(anchorP,n,0u);
    visibility = select(shadow,1.0,shadow < 0.0);
  }
  let sun = view.sunColour.rgb * view.sun.w * knobs.lighting0.y * nl * studio * visibility;
  var fill = view.ambient.xyz;
  if (SCENE_LIGHTING) {
    let skyLuma = dot(fill,vec3f(.2126,.7152,.0722));
    fill = mix(fill,vec3f(skyLuma*1.42),smoothstep(.15,.55,view.sunColour.w)*.72);
  }
  let amb = fill * knobs.lighting0.z * studio;
  let reflectionDir = reflect(-v,n);
  let horizon = mix(.40,1.75,smoothstep(-.3,.75,reflectionDir.y));
  let zebra = tubeLights.header.w > 1.2;
  var skyBase = amb*horizon;
  if (SCENE_LIGHTING) {
    skyBase = mix(g.skyHorizon.rgb*.13,g.skyZenith.rgb*1.1,smoothstep(-.06,.85,reflectionDir.y))*studio;
  }
  let sky = select(skyBase,evalZebraDome(reflectionDir,m.rough*m.rough),zebra)*knobs.lamps0.w;
  let exposure = view.ambient.w * knobs.lighting0.x;
  var diffuse = m.albedo*(1.0-m.metal)*(1.0-coatF)*(sun*(1.0-f)/PI + amb*m.ao)*exposure;
  let coat = sun * specular(coatR,nv,nl,nh)*coatF*exposure;
  var env = ((sun*specular(m.rough,nv,nl,nh)*f+sky*schlick(f0,nv))*(1.0-coatF)
      + evalTubeLights(anchorP,n,-v,m.albedo,m.rough,m.metal,m.coat,0)*knobs.lighting0.w*select(1.0,.32,SCENE_LIGHTING))*exposure;
  if (SCENE_LIGHTING && studio > .11) {
    diffuse += evalLocalLights(anchorP,n,-v,m.albedo,m.rough,m.coat,0)*knobs.lighting1.x*exposure;
  }
  if (in.tags.x == 5u) {
    // The cabin receives bounced daylight even where the dash occludes sun.
    // Keep the grazing lobe neutral and broad on the charcoal plastic.
    diffuse += m.albedo * dot(amb,vec3f(.2126,.7152,.0722)) * .45 * exposure;
    env = vec3f(dot(env,vec3f(.2126,.7152,.0722))) * .28;
  }
  var trans = vec3f(0);
  var opacity = 1.0;
  if (m.optics > 0.5) {
    let ior = select(1.58,1.52,m.optics==1.0);
    let fLens = pow((ior-1.0)/(ior+1.0),2);
    let lens = schlick(vec3f(fLens),nv).r;
    if (m.optics == 1.0) {
      let reflected = clamp(lens*knobs.glass0.z,0,1);
      opacity = clamp(select(reflected,knobs.glass0.y,knobs.glass0.y>=0),0,1);
      let pixel = clamp(vec2i(in.position.xy),vec2i(0),vec2i(textureDimensions(opaqueScene))-1);
      trans = textureLoad(opaqueScene,pixel,0).rgb * (1.0-opacity) * m.dispersion * knobs.glass0.w;
      // The exterior sky lookup represents an unoccluded environment.
      // At a pane's inside face, the reflected hemisphere is the cabin.
      let glassSky = select(vec3f(dot(amb,vec3f(.2126,.7152,.0722)))*.08,sky,front);
      env = (glassSky*reflected + evalTubeGlass(anchorP,n,-v,reflected)*knobs.lighting0.w)*exposure;
      diffuse = m.albedo*amb*(1.0-max(max(m.dispersion.r,m.dispersion.g),m.dispersion.b))*exposure;
    } else {
      env += (sky*lens+evalTubeGlass(anchorP,n,-v,lens)*knobs.lighting0.w)*knobs.lamps0.z*exposure;
    }
  }
  return LightTerms(diffuse+coat+env+trans+m.emission*exposure,diffuse,coat,env,trans,opacity);
}
fn display(in: SurfaceVertex,m: Material,front: bool) -> vec4f {
  switch DEBUG {
    case 1u: {
      let col = array<vec3f,8>(vec3f(.85,.21,.24),vec3f(.08,.65,.76),vec3f(.23,.37,.71),vec3f(.54,.57,.65),
        vec3f(1,.67,.13),vec3f(.38,.24,.16),vec3f(.84,.18,.50),vec3f(.34,.32,.30));
      return vec4f(col[in.tags.x],1);
    }
    case 2u: { return vec4f(m.albedo,1); }
    case 3u: { if (CAP) { return vec4f(.22,.23,.24,1); } return heroAtlas(in.uv); }
    case 4u: { return vec4f(m.normal*.5+.5,1); }
    case 5u: { return vec4f(in.supportScuff.w,clamp(length(in.world-(obj.worldMat*vec4f(in.rest,1)).xyz),0,1),0,1); }
    default: {
      let terms = shade(in,m,front);
      if (m.optics == 1.0) {
        let pixel = clamp(vec2i(in.position.xy),vec2i(0),vec2i(textureDimensions(opaqueScene))-1);
        let behind = textureLoad(opaqueScene,pixel,0).a;
        let coverage = max(.06,terms.opacity);
        return vec4f(terms.hdr,coverage + behind*(1.0-coverage));
      }
      return vec4f(terms.hdr,1);
    }
  }
}
struct WithVelocity { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn colour(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in,front);
  let rgb = display(in,m,front);
  if (!covered(in,front)) { discard; }
  return rgb;
}
@fragment fn colourVel(in: SurfaceVertex,@builtin(front_facing) front: bool) -> WithVelocity {
  let m = material(in,front);
  let rgb = display(in,m,front);
  if (!covered(in,front)) { discard; }
  return WithVelocity(rgb,motion(in));
}
@fragment fn aux(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in,front);
  if (!covered(in,front)) { discard; }
  let optic = in.tags.x==1u || m.metal>=.6 || in.tags.x==CUT_CORE || dot(m.emission,m.emission)>1e-6;
  return vec4f(select(clamp(m.albedo,vec3f(.25),vec3f(1)),vec3f(1),optic),m.reactive);
}
@fragment fn probe(in: SurfaceVertex,@builtin(front_facing) front: bool) {
  let m = material(in,front);
  let slot = findProbeSlot(in.position.xy);
  if (slot < 0 || !covered(in,front)) { return; }
  let depth = textureLoad(finalDepth,vec2i(in.position.xy),0);
  if (abs(depth-in.position.z)>0.00000018) { return; }
  let terms = shade(in,m,front);
  let source = select(5.0,6.0,in.tags.x==1u);
  probeOut[slot] = ProbeSample(vec4f(m.albedo,m.rough),vec4f(terms.diffuse,source),
    vec4f(terms.coat,m.coat),vec4f(terms.env,1),vec4f(terms.trans,terms.opacity),vec4f(terms.hdr,0),
    vec4f(1,0,f32(in.tags.x),f32(in.tags.z)),vec4f(motion(in),in.position.z,0));
}
`

// Monochrome relief from sf/badges/richter.png (128 bytes of mark data).
const ROUNDEL_WGSL = /* wgsl */ `
fn roundelBit(p: vec2i) -> f32 {
  let rows = array<u32,32>(
    0x00000000u,0x000c1000u,0x00600000u,0x01800000u,
    0x02400000u,0x04800000u,0x08000000u,0x10000000u,
    0x14800000u,0x29c00004u,0x21c00000u,0x53800000u,
    0x43800002u,0x47800002u,0x47000002u,0x00000000u,
    0x00000000u,0x40000002u,0x40000002u,0x40000002u,
    0x0000000au,0x00000004u,0x20000014u,0x00000028u,
    0x00000008u,0x00000010u,0x00000120u,0x00000240u,
    0x00000180u,0x00000600u,0x00083000u,0x00000000u);
  let xy = clamp(p,vec2i(0),vec2i(31));
  return f32((rows[xy.y] >> u32(xy.x)) & 1u);
}
fn roundelMark(uv: vec2f) -> f32 {
  let p = vec2f(uv.x,1-uv.y)*32.0-.5;
  let xy = vec2i(floor(p));
  let f = fract(p);
  return mix(mix(roundelBit(xy),roundelBit(xy+vec2i(1,0)),f.x),
    mix(roundelBit(xy+vec2i(0,1)),roundelBit(xy+vec2i(1,1)),f.x),f.y);
}
`


const dot = (a: V3, b: V3) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
const add = (a: V3, b: V3, bScale = 1): V3 => [a[0]+b[0]*bScale,a[1]+b[1]*bScale,a[2]+b[2]*bScale]
const mul = (a: V3, k: number): V3 => [a[0]*k,a[1]*k,a[2]*k]
const length = (a: V3) => Math.hypot(...a)
const planeNormal = (plane: HeroPlane): V3 => [plane[0],plane[1],plane[2]]
const distance = (plane: HeroPlane, p: V3) => dot(planeNormal(plane),p)+plane[3]

function readHalf(bits: number) {
  const exponent = (bits >> 10) & 31
  const fraction = (bits & 1023) / 1024
  return (bits & 0x8000 ? -1 : 1) * (exponent ? (1 + fraction) * 2 ** (exponent - 15) : fraction * 2 ** -14)
}

interface CapCorner { readonly rest: V3; readonly support: V3 }
function interpolate(a: CapCorner, b: CapCorner, t: number): CapCorner {
  return { rest: add(a.rest, add(b.rest,a.rest,-1),t), support: add(a.support,add(b.support,a.support,-1),t) }
}
function clipPolygon(poly: CapCorner[], plane: HeroPlane) {
  const out: CapCorner[] = []
  for (const [i,a] of poly.entries()) {
    const b = poly[(i+1)%poly.length], da = distance(plane,a.rest), db = distance(plane,b.rest)
    if (da >= 0) out.push(a)
    if ((da < 0) !== (db < 0)) out.push(interpolate(a,b,da/(da-db)))
  }
  return out
}

function makeCaps(mesh: MeshData, planes: readonly HeroPlane[], thickness: number): Float32Array<ArrayBuffer> {
  if (!planes.length || thickness <= 0) return new Float32Array()
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const positions: V3[] = []
  const normals: V3[] = []
  for (let i = 0; i < v.byteLength; i += VERTEX_BYTES) {
    positions.push([readHalf(v.getUint16(i,true)),readHalf(v.getUint16(i+2,true)),readHalf(v.getUint16(i+4,true))])
    let x = v.getInt16(i+8,true)/32767, y = v.getInt16(i+10,true)/32767
    const z = 1-Math.abs(x)-Math.abs(y)
    if (z < 0) [x,y] = [(1-Math.abs(y))*Math.sign(x || 1),(1-Math.abs(x))*Math.sign(y || 1)]
    normals.push(mul([x,y,z],1/Math.hypot(x,y,z)))
  }

  const out: number[] = []
  for (const plane of planes) {
    const n = planeNormal(plane), faceNormal = mul(n,-1)
    interface Junction { readonly point: V3; normal: V3 }
    const joints = new Map<string,Junction>()
    const segments = new Map<string,readonly [Junction,Junction]>()
    const keyFor = (p: V3) => p.map(x => Math.round(x*10000)).join(',')
    // Charts and smooth fans duplicate vertices. Weld the intersections in rest space.
    for (const range of mesh.ranges) {
      if (range.layer === 1 || range.layer === 5 || range.layer === 6) continue
      for (let i = range.first; i < range.first+range.count; i += 3) {
        const ids = [0,1,2].map(k => indices.getUint16((i+k)*2,true))
        const ds = ids.map(id => distance(plane,positions[id]))
        if (ds.every(d => d >= 0) || ds.every(d => d < 0)) continue
        const edge: { key: string; joint: Junction }[] = []
        for (let j = 0; j < 3; j++) {
          const k = (j+1)%3
          if ((ds[j] < 0) === (ds[k] < 0)) continue
          const a = ids[j], b = ids[k], t = ds[j]/(ds[j]-ds[k])
          const p = add(positions[a],add(positions[b],positions[a],-1),t)
          const normal = add(mul(normals[a],1-t),normals[b],t)
          const key = keyFor(p)
          let joint = joints.get(key)
          if (joint) joint.normal = add(joint.normal,normal)
          else { joint = { point: p, normal }; joints.set(key,joint) }
          edge.push({ key, joint })
        }
        if (edge.length !== 2 || edge[0].key === edge[1].key) continue
        const key = [edge[0].key,edge[1].key].sort().join(':')
        segments.set(key, [edge[0].joint,edge[1].joint])
      }
    }
    const corners = (joint: Junction): readonly [CapCorner, CapCorner] => {
      const inward = add(joint.normal,n,-dot(joint.normal,n))
      const len = length(inward)
      const support = add(joint.point,n,0.55)
      const inset = len > 1e-5 ? add(joint.point,inward,-thickness/len) : joint.point
      return [{ rest: joint.point, support }, { rest: inset, support }]
    }
    for (const [a,b] of segments.values()) {
      const [aOuter,aInner] = corners(a), [bOuter,bInner] = corners(b)
      const edge = add(b.point,a.point,-1)
      const strip = add(aInner.rest,a.point,-1)
      const cross: V3 = [edge[1]*strip[2]-edge[2]*strip[1],edge[2]*strip[0]-edge[0]*strip[2],edge[0]*strip[1]-edge[1]*strip[0]]
      let poly = dot(cross,faceNormal) >= 0
        ? [aOuter,bOuter,bInner,aInner] : [bOuter,aOuter,aInner,bInner]
      for (const other of planes) if (other !== plane) poly = clipPolygon(poly,other)
      for (let i = 1; i + 1 < poly.length; i++) {
        for (const c of [poly[0],poly[i],poly[i+1]]) out.push(...c.rest,...faceNormal,...c.support)
      }
    }
  }
  return Float32Array.from(out)
}

/** Per-lineage fine-cell thermal dose. Positions and sigma are in original primary fine cells. */
export interface HeroHit {
  triangle: number | null
  rest: [number, number, number]
  uv: [number, number]
  layer: number
  subrole: number
  instanceId: HeroSkin['id']
  distanceCells: number
}

function pickAsset(asset: Asset, instance: HeroInstance, eye: V3, direction: V3, maxDistance: number): HeroHit | undefined {
  const { mesh, backing, size: [w, h, d] } = asset
  const planes = normalizePlanes(instance.planes ?? [])
  const restOrigin = instance.deformOrigin ?? [0, 0, 0], scale = instance.deformScale ?? 1
  const m = instance.worldMat
  const transform = (p: V3): V3 => {
    const warped = deformPointCpu(mul(add(p, restOrigin, -1), 1 / scale), [0, 1, 0], instance.deform).pos
    const [x, y, z] = add(restOrigin, warped, scale)
    return [m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14]]
  }
  const backingCell = (p: V3): V3 | undefined => {
    const [ox, oy, oz] = p.map(Math.floor)
    let closest: V3 | undefined
    let best = Infinity
    for (let y = oy - 1; y <= oy + 1; y++) for (let z = oz - 1; z <= oz + 1; z++) for (let x = ox - 1; x <= ox + 1; x++) {
      if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d || !backing[(y*d+z)*w+x]) continue
      const distance = (x+.5-p[0])**2 + (y+.5-p[1])**2 + (z+.5-p[2])**2
      if (distance < best) { best = distance; closest = [x, y, z] }
    }
    return closest
  }
  const cross = (a: V3, b: V3): V3 => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
  const ray = mul(direction, 1 / (Math.hypot(...direction) || 1))
  type Vertex = { p: V3; q: V3; n: V3; uv: readonly [number, number]; support: V3; flags: number }
  let hit: HeroHit | undefined
  let best = maxDistance
  const test = (a: Vertex, b: Vertex, c: Vertex, layer: number, subrole: number, triangle: number | null) => {
    const e = add(b.q, a.q, -1), f = add(c.q, a.q, -1)
    const perpendicular = cross(ray, f)
    const det = dot(e, perpendicular)
    if (Math.abs(det) < 1e-9 || (det < 0 && layer !== 1 && layer !== 5 && layer !== HERO_CUT_CORE && !instance.ejected && !(a.flags & 4))) return
    const rel = add(eye, a.q, -1), q = cross(rel, e)
    const u = dot(rel, perpendicular) / det, v = dot(ray, q) / det
    if (u < 0 || v < 0 || u + v > 1) return
    const distance = dot(f, q) / det
    if (distance <= 0 || distance >= best) return
    const interp = (p: V3, r: V3, s: V3) => add(add(mul(p, 1-u-v), r, u), s, v)
    const point = interp(a.p, b.p, c.p)
    if (planes.slice(-4).some(plane => dot(planeNormal(plane), point) + plane[3] < -.0001)) return
    let cell = backingCell(interp(a.support, b.support, c.support))
    if (!cell && (layer === 2 || layer === 5)) {
      const normal = interp(a.n, b.n, c.n)
      for (const offset of HERO_BACKING_OFFSETS) {
        cell = backingCell(add(point, normal, offset))
        if (cell) break
      }
    }
    const live = instance.live
    if (!cell) return
    if (live) {
      const [x, y, z] = add(cell, live.origin, -1), [sx, sy, sz] = live.size
      if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz || !live.kinds[(y*sz+z)*sx+x]) return
    }
    best = distance
    hit = { triangle, rest: [...point], uv: [a.uv[0]*(1-u-v)+b.uv[0]*u+c.uv[0]*v, a.uv[1]*(1-u-v)+b.uv[1]*u+c.uv[1]*v],
      layer, subrole, instanceId: instance.skin.id, distanceCells: distance }
  }
  const bytes = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vertices: Vertex[] = []
  for (let i = 0; i < bytes.byteLength; i += VERTEX_BYTES) {
    const p: V3 = [readHalf(bytes.getUint16(i, true)), readHalf(bytes.getUint16(i+2, true)), readHalf(bytes.getUint16(i+4, true))]
    let x = Math.max(-1, bytes.getInt16(i+8, true)/32767), y = Math.max(-1, bytes.getInt16(i+10, true)/32767)
    const z = 1-Math.abs(x)-Math.abs(y)
    if (z < 0) [x,y] = [(1-Math.abs(y))*Math.sign(x || 1), (1-Math.abs(x))*Math.sign(y || 1)]
    vertices.push({ p, q: transform(p), support: p, n: mul([x,y,z], 1/Math.hypot(x,y,z)),
      uv: [bytes.getUint16(i+12, true)/65535, bytes.getUint16(i+14, true)/65535], flags: bytes.getUint8(i+17) })
  }
  for (const range of mesh.ranges) for (let i = range.first; i < range.first + range.count; i += 3) {
    test(vertices[indices.getUint16(i*2, true)], vertices[indices.getUint16(i*2+2, true)], vertices[indices.getUint16(i*2+4, true)],
      range.layer, range.subrole, i/3)
  }
  if (planes.length) {
    const caps = makeCaps(mesh, planes, Math.max(0, Math.min(1, instance.sheetThickness ?? 1)))
    const cap = (i: number): Vertex => {
      const p: V3 = [caps[i], caps[i+1], caps[i+2]]
      return { p, q: transform(p), support: [caps[i+6], caps[i+7], caps[i+8]], n: [caps[i+3], caps[i+4], caps[i+5]], uv: [0, 0], flags: 0 }
    }
    for (let i = 0; i < caps.length; i += 27) test(cap(i), cap(i+9), cap(i+18), HERO_CUT_CORE, 0, null)
  }
  return hit
}

export class HeroHeat {
  readonly size: V3
  private bytes?: Uint8Array<ArrayBuffer>
  private exposure?: Float32Array<ArrayBuffer>
  revision = 0

  constructor(size: V3) {
    this.size = [...size]
  }

  /** Absent until the first deposit. Healthy lineages only need the shared dummy texture. */
  get values() { return this.bytes }

  at(rest: V3): number {
    const [x,y,z] = rest.map(Math.floor), [sx,sy,sz] = this.size
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return 0
    return (this.bytes?.[(y*sz+z)*sx+x] ?? 0)/255
  }

  /** Integrate simulated exposure, keeping the strongest local Gaussian contribution. */
  deposit(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const [sx,sy,sz] = this.size
    const from = center.map(p => Math.max(0,Math.floor(p-sigma*3.5)))
    const to = center.map((p,i) => Math.min(this.size[i],Math.ceil(p+sigma*3.5)))
    if (from.some((n,i) => n >= to[i])) return
    const values = this.bytes ??= new Uint8Array(sx*sy*sz)
    const dose = this.exposure ??= new Float32Array(values.length)
    const inv = 0.5/(sigma*sigma)
    let changed = false
    for (let y = from[1]; y < to[1]; y++) {
      const yy = (y+.5-center[1])**2
      for (let z = from[2]; z < to[2]; z++) {
        const yz = yy+(z+.5-center[2])**2
        for (let x = from[0]; x < to[0]; x++) {
          const i = (y*sz+z)*sx+x
          if (values[i] === 255) continue
          const peak = gain*Math.exp(-((x+.5-center[0])**2+yz)*inv)
          const next = Math.max(dose[i],Math.min(1,peak,dose[i]+peak*seconds))
          dose[i] = next
          const byte = Math.round(next*255)
          if (values[i] === byte) continue
          values[i] = byte
          changed = true
        }
      }
    }
    if (changed) this.revision++
  }
}

export interface HeroSkin {
  readonly id: number | string
  readonly generation: number
  readonly skinParent: number | string
  readonly heat: HeroHeat
  readonly bytes: HeroArchetypeBytes
  pick(instance: HeroInstance, eye: V3, dir: V3, maxDistance: number): HeroHit | undefined
  release(): void
}
export interface HeroInstance {
  readonly skin: HeroSkin
  /** Column-major, original primary fine coordinates to world cells relative to the current view origin. */
  readonly worldMat: ArrayLike<number>
  readonly deform?: DeformState
  readonly deformScale?: number
  readonly deformOrigin?: V3
  readonly live?: HeroCrop
  /** All retained half-spaces, in chronological order. Live kinds carry every cut. */
  readonly planes?: readonly HeroPlane[]
  readonly sheetThickness?: number
  readonly ejected?: boolean
  readonly frontZ?: boolean
  readonly paintTint?: V4
  /** Per-corner emission after running, brake, indicator, and damage state. */
  readonly lampMask?: V4
  readonly glassCrack?: number
  readonly crackCenter?: V4
  readonly heatGain?: number
}
export interface HeroView {
  readonly vp: ArrayLike<number>
  /** Eye, tube anchor and current instance matrices use this same origin. */
  readonly origin?: V3
  readonly eye: V3
  readonly sun: V4
  readonly sunColour: V4
  readonly ambient: V4
  readonly tubeAnchor: V3
  readonly clipBelowY?: number
  readonly tubeLights: GPUBuffer
  readonly knobs: GPUBuffer
  readonly mirrored?: boolean
  readonly lighting?: { readonly globals: GPUBuffer; readonly sunMap: GPUTextureView; readonly localLights: GPUBuffer; readonly reflected?: boolean }
}
export interface HeroTarget {
  readonly width: number
  readonly height: number
  readonly format: GPUTextureFormat
  /** Copy of colour after all behind-pane draws. May be populated after prepare, before recordGlass. */
  readonly opaqueScene?: GPUTextureView
}
export interface HeroTemporal {
  readonly ndcJitter: readonly [number,number]
  readonly prevVP?: ArrayLike<number>
  /** Origin used by prevVP. Pose history is rebased from the previous submitted view's origin. */
  readonly previousOrigin?: V3
  readonly writeVelocity: boolean
  readonly cameraCut?: boolean
  /** Reflection and probe views cannot advance pose history. */
  readonly main: boolean
}

interface Pose {
  readonly world: Float32Array<ArrayBuffer>
  readonly deform: Float32Array<ArrayBuffer>
  readonly origin: V3
  readonly lamps: V4
}
interface Held<T> {
  readonly value: T
  readonly exclusive: boolean
  retain(): () => void
  release(): void
}
function hold<T>(value: T, destroy: (value: T) => void): Held<T> {
  let refs = 1
  const release = () => { if (--refs === 0) destroy(value) }
  return { value, release, get exclusive() { return refs === 1 }, retain() { refs++; return release } }
}
interface Lineage {
  readonly originId: HeroSkin['id']
  readonly asset: Asset
  readonly heat: HeroHeat
  heatTexture?: { revision: number; gpu: Held<GPUTexture> }
}
interface SkinState {
  readonly skin: HeroSkin
  readonly lineage: Held<Lineage>
  /** Keep just the old pose key. The parent may release its own GPU resources on split. */
  readonly parent?: HeroSkin
  live?: { readonly grid: HeroCrop; readonly revision: number; readonly gpu: Held<GPUTexture> }
  cap?: { readonly key: string; readonly gpu: Held<GPUBuffer> | null }
}
interface Draw {
  readonly asset: Asset
  readonly skin: HeroSkin
  readonly opaqueGroup: GPUBindGroup
  readonly glassGroup: GPUBindGroup
  readonly objectGroup: GPUBindGroup
  readonly offset: number
  readonly cap: GPUBuffer | null
}
interface Slot {
  readonly view: GPUBuffer
  readonly instances: GPUBuffer
}

export interface HeroFrame {
  readonly count: number
  recordOpaque(pass: GPURenderPassEncoder): void
  /** Supply the latest behind-pane copy for layered coloured transmission. */
  recordGlass(pass: GPURenderPassEncoder, sceneCopy?: GPUTextureView, skins?: ReadonlySet<HeroSkin>, side?: 0 | 1 | 2): void
  /** Attach surfaceAux with load/store and the final depth attachment as read-only. */
  recordAux(pass: GPURenderPassEncoder): void
  /** Attach a scratch rgba16float colour target, with no depth attachment. */
  recordProbe(pass: GPURenderPassEncoder, query: ShaderProbeGpu, finalDepth: GPUTextureView,
    scissor: readonly [number,number,number,number]): void
  /** Call immediately after queue.submit. Only a main frame advances history. */
  submitted(): void
  /** Return this frame slot when an encoded frame is abandoned. */
  discard(): void
}

export interface HeroRenderer {
  loadSkin(id: HeroSkin['id'], generation: number, input: HeroAssetInput): Promise<HeroSkin>
  forkSkin(parent: HeroSkin, id: HeroSkin['id'], generation: number): HeroSkin
  releaseSkin(id: HeroSkin['id'], generation: number): void
  prepare(view: HeroView, target: HeroTarget, temporal: HeroTemporal, instances: readonly HeroInstance[],
    debug?: ShaderDebugView): HeroFrame
  destroy(): void
}

const vStage = () => GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
const fStage = () => GPUShaderStage.FRAGMENT
const uniform = (binding: number, minBindingSize: number, visibility: GPUShaderStageFlags, hasDynamicOffset = false): GPUBindGroupLayoutEntry =>
  ({ binding, visibility, buffer: { type: 'uniform', minBindingSize, hasDynamicOffset } })
const tex = (binding: number, sampleType: GPUTextureSampleType, viewDimension: GPUTextureViewDimension = '2d'): GPUBindGroupLayoutEntry =>
  ({ binding, visibility: fStage(), texture: { sampleType, viewDimension } })
const meshLayout: GPUVertexBufferLayout[] = [
  { arrayStride: VERTEX_BYTES, attributes: [
    { shaderLocation: 0, offset: 0, format: 'float16x4' },
    { shaderLocation: 1, offset: 8, format: 'snorm16x2' },
    { shaderLocation: 2, offset: 12, format: 'unorm16x2' },
    { shaderLocation: 3, offset: 16, format: 'uint8x4' },
  ] },
  { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x4' }] },
]
const capLayout: GPUVertexBufferLayout[] = [{ arrayStride: CAP_VERTEX_BYTES, attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
  { shaderLocation: 1, offset: 12, format: 'float32x3' },
  { shaderLocation: 2, offset: 24, format: 'float32x3' },
] }]
type PassKind = 'colour' | 'colourVel' | 'aux' | 'probe'

function normalizePlanes(planes: readonly HeroPlane[]): HeroPlane[] {
  return planes.map(p => {
    const len = length(planeNormal(p))
    if (!Number.isFinite(len+p[3]) || len < 1e-8) throw new RangeError('Invalid hero cut plane')
    return [p[0]/len,p[1]/len,p[2]/len,p[3]/len]
  })
}

function checkCrop(crop: HeroCrop, original: V3) {
  if (!Number.isSafeInteger(crop.revision) || crop.origin.some((n,i) =>
    !Number.isSafeInteger(n) || n < 0 || n + crop.size[i] > original[i])) throw new RangeError('Invalid hero occupancy crop')
}

/** A new device gets a fresh renderer. Reuse validated descriptors and the authoritative fine grids. */
export async function createHeroRenderer(device: GPUDevice, get: typeof fetch = fetch): Promise<HeroRenderer> {
  const module = await shader(device,'hero-mesh',ROUNDEL_WGSL+HERO_SHADER)
  const viewLayout = device.createBindGroupLayout({ label: 'hero-view', entries: [
    uniform(0,HERO_VIEW_BYTES,vStage()), uniform(1,TUBE_LIGHTS_BYTES,fStage()), uniform(2,WORKBENCH_KNOBS_BYTES,fStage()),
    uniform(3,GLOBALS_BYTES,fStage()), tex(4,'unfilterable-float','2d-array'), uniform(5,LIGHTS_BYTES,fStage()),
  ] })
  const assetLayout = device.createBindGroupLayout({ label: 'hero-asset', entries: [
    tex(0,'float'), { binding: 1, visibility: fStage(), sampler: { type: 'filtering' } }, tex(2,'unfilterable-float'), tex(3,'uint','3d'),
  ] })
  const objectLayout = device.createBindGroupLayout({ label: 'hero-object', entries: [
    uniform(0,HERO_INSTANCE_BYTES,vStage(),true), tex(1,'uint','3d'), tex(2,'unfilterable-float','3d'),
  ] })
  const probeLayout = device.createBindGroupLayout({ label: 'hero-probe', entries: [
    uniform(0,SHADER_PROBE_QUERY_BYTES,fStage()), { binding: 1, visibility: fStage(), buffer: { type: 'storage' } }, tex(2,'depth'),
  ] })
  const beautyLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout] })
  const probePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout,probeLayout] })
  const pipes = new Map<string,GPURenderPipeline>()
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' })
  const empty = [1,1,1] as const
  const dummyOcc = volume(device,empty,'r8uint',[0])
  const dummyHeat = volume(device,empty,'r8unorm',[0])
  const dummyScene = device.createTexture({ label: 'hero-no-transmission', size: [1,1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyOccView = dummyOcc.createView(), dummyHeatView = dummyHeat.createView(), dummySceneView = dummyScene.createView()
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummyLights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummySunView = dummySun.createView({ dimension: '2d-array' })
  const stride = align(HERO_INSTANCE_BYTES,device.limits.minUniformBufferOffsetAlignment)
  const freeSlots: Slot[] = []
  const pending = new Map<HeroSkin['id'], { generation: number; release(): void }>()
  const skins = new Map<HeroSkin['id'],SkinState>()
  const activeFrames = new Set<() => void>()
  let history = new Map<HeroSkin,Pose>()
  let dead = false

  function requireAlive() {
    if (dead) throw new Error('Hero renderer is destroyed')
  }
  function pipe(kind: PassKind, format: GPUTextureFormat, mirrored: boolean, cap: boolean, debug: ShaderDebugView, sceneLighting: boolean, side: number) {
    const key = `${kind}/${format}/${mirrored}/${cap}/${debug}/${sceneLighting}/${side}`
    let pipeline = pipes.get(key)
    if (pipeline) return pipeline
    const targets: GPUColorTargetState[] = [{ format, writeMask: kind === 'probe' ? 0 : GPUColorWrite.ALL }]
    if (kind === 'colourVel') targets.push({ format: VELOCITY_FORMAT })
    pipeline = device.createRenderPipeline({
      label: `hero-${key}`, layout: kind === 'probe' ? probePipeLayout : beautyLayout,
      vertex: { module, entryPoint: cap ? 'capVertex' : 'meshVertex', buffers: cap ? capLayout : meshLayout,
        constants: { PREVIOUS: Number(kind === 'colourVel' || kind === 'probe') } },
      fragment: { module, entryPoint: kind, targets,
        constants: { CAP: Number(cap), PANE_SIDE: side, ...(kind !== 'aux' ? { SCENE_LIGHTING: Number(sceneLighting) } : {}),
          ...(kind === 'colour' || kind === 'colourVel' ? { DEBUG: heroDebugMode(debug) } : {}) } },
      primitive: { topology: 'triangle-list', frontFace: mirrored ? 'cw' : 'ccw' },
      depthStencil: kind === 'probe' ? undefined : {
        format: DEPTH, depthWriteEnabled: kind !== 'aux', depthCompare: kind === 'aux' ? 'equal' : 'less',
      },
    })
    pipes.set(key,pipeline)
    return pipeline
  }
  function assetGroup(asset: Asset, scene: GPUTextureView) {
    return device.createBindGroup({ layout: assetLayout, entries: [
      { binding: 0, resource: asset.atlas.createView() }, { binding: 1, resource: sampler },
      { binding: 2, resource: scene }, { binding: 3, resource: asset.baseline.createView() },
    ] })
  }

  function dropSkin(state: SkinState) {
    if (skins.get(state.skin.id) !== state) return
    skins.delete(state.skin.id)
    state.live?.gpu.release()
    state.cap?.gpu?.release()
    state.lineage.release()
  }
  function register(id: HeroSkin['id'], generation: number, lineage: Held<Lineage>, parent?: HeroSkin): HeroSkin {
    const old = skins.get(id)
    if (old) dropSkin(old)
    const skin: HeroSkin = { id, generation, skinParent: lineage.value.originId, heat: lineage.value.heat,
      bytes: lineage.value.asset.bytes, pick: (instance, eye, dir, max) => pickAsset(requireSkin(skin).lineage.value.asset, instance, eye, dir, max), release: () => dropSkin(state) }
    const state: SkinState = { skin, lineage, parent }
    skins.set(id,state)
    return skin
  }
  function requireSkin(skin: HeroSkin): SkinState {
    const state = skins.get(skin.id)
    if (!state || state.skin !== skin) throw new Error('Hero skin generation is no longer active')
    return state
  }
  function destroySlot(slot: Slot) { slot.view.destroy(); slot.instances.destroy() }
  function destroy() {
    if (dead) return
    dead = true
    for (const entry of pending.values()) entry.release()
    pending.clear()
    for (const state of skins.values()) dropSkin(state)
    for (const release of activeFrames) release()
    for (const slot of freeSlots) destroySlot(slot)
    freeSlots.length = 0
    pipes.clear()
    history.clear()
    dummyOcc.destroy(); dummyHeat.destroy(); dummyScene.destroy()
    dummyGlobals.destroy(); dummySun.destroy(); dummyLights.destroy()
  }
  void device.lost.then(destroy)

  return {
    async loadSkin(id,generation,input) {
      requireAlive()
      // Acquire before releasing an older request so a same-hash update coalesces.
      const request = { ...acquire(device,input,get), generation }
      pending.get(id)?.release()
      pending.set(id,request)
      try {
        const asset = await request.loaded
        if (pending.get(id) !== request || dead) throw new Error('Hero skin generation superseded')
        if (asset.size.some((n,i) => n !== input.baseline.size[i])) throw new Error('Hero baseline extent differs for the same hash')
        const lineage = hold<Lineage>({ originId: id, asset, heat: new HeroHeat(asset.size) }, value => {
          value.heatTexture?.gpu.release()
          request.release()
        })
        return register(id,generation,lineage)
      } catch (error) {
        request.release()
        throw new Error(`Hero ${id} generation ${generation} (${input.descriptor.sha256}): ${String(error)}`, { cause: error })
      } finally {
        if (pending.get(id) === request) pending.delete(id)
      }
    },
    forkSkin(parent,id,generation) {
      requireAlive()
      const { lineage } = requireSkin(parent)
      lineage.retain()
      pending.get(id)?.release()
      pending.delete(id)
      return register(id,generation,lineage,parent)
    },
    releaseSkin(id,generation) {
      const loading = pending.get(id)
      if (loading?.generation === generation) {
        pending.delete(id)
        loading.release()
      }
      const state = skins.get(id)
      if (state?.skin.generation === generation) dropSkin(state)
    },
    prepare(view,target,temporal,instances,debug = 'beauty') {
      requireAlive()
      if (view.vp.length !== 16 || (temporal.prevVP && temporal.prevVP.length !== 16)) throw new RangeError('Hero view requires 4x4 projection matrices')
      const required = Math.max(1,instances.length)*stride
      const i = freeSlots.findIndex(s => s.instances.size >= required)
      const slot = i >= 0 ? freeSlots.splice(i,1)[0] : {
        view: device.createBuffer({ label: 'hero-view-uniforms', size: HERO_VIEW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        instances: device.createBuffer({ label: 'hero-instance-uniforms', size: required, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      }
      const releases: (() => void)[] = []
      const poses = new Map<HeroSkin,Pose>()
      const draws: Draw[] = []
      const sceneGroups = new Map<Asset, Map<GPUTextureView,GPUBindGroup>>()
      const paneCopies = new Map<HeroSkin,Map<number,GPUTextureView>>()
      let ended = false
      const release = () => {
        activeFrames.delete(release)
        for (const drop of releases.splice(0)) drop()
        if (dead) destroySlot(slot)
        else freeSlots.push(slot)
      }
      activeFrames.add(release)
      const groupFor = (asset: Asset, scene: GPUTextureView) => {
        let groups = sceneGroups.get(asset)
        if (!groups) { groups = new Map(); sceneGroups.set(asset,groups) }
        let group = groups.get(scene)
        if (!group) { group = assetGroup(asset,scene); groups.set(scene,group) }
        return group
      }
      const origin = view.origin ?? [0,0,0]
      const viewWords = new Float32Array(HERO_VIEW_BYTES/4)
      viewWords.set(view.vp,0)
      viewWords.set(temporal.prevVP ?? view.vp,16)
      viewWords.set([...temporal.ndcJitter,target.width,target.height],32)
      viewWords.set(view.eye,36)
      viewWords.set(view.sun,40)
      viewWords.set(view.sunColour,44)
      viewWords.set(view.ambient,48)
      viewWords.set([...view.tubeAnchor, view.clipBelowY ?? -1e9],52)
      device.queue.writeBuffer(slot.view,0,viewWords)
      const viewGroup = device.createBindGroup({ layout: viewLayout, entries: [
        { binding: 0, resource: { buffer: slot.view } }, { binding: 1, resource: { buffer: view.tubeLights } },
        { binding: 2, resource: { buffer: view.knobs } },
        { binding: 3, resource: { buffer: view.lighting?.globals ?? dummyGlobals } },
        { binding: 4, resource: view.lighting && !view.lighting.reflected ? view.lighting.sunMap : dummySunView },
        { binding: 5, resource: { buffer: view.lighting && !view.lighting.reflected ? view.lighting.localLights : dummyLights } },
      ] })

      const words = new Float32Array(required/4)
      const ints = new Int32Array(words.buffer)
      const uints = new Uint32Array(words.buffer)
      try {
        for (const [j, instance] of instances.entries()) {
          const state = requireSkin(instance.skin)
          const lineage = state.lineage.value, { asset, heat } = lineage
          const { live } = instance
          const allPlanes = normalizePlanes(instance.planes ?? [])
          if (allPlanes.length > 4 && !live) throw new Error('More than four hero cuts require authoritative occupancy')
          const priorLive = state.live
          if (priorLive && !live) throw new Error('Repair a damaged hero with a fresh skin generation')
          if (live) {
            checkCrop(live,asset.size)
            if (priorLive && priorLive.revision > live.revision) throw new Error('Stale hero occupancy revision')
            const sameLayout = priorLive && priorLive.grid.origin.every((n,i) => n === live.origin[i])
              && priorLive.grid.size.every((n,i) => n === live.size[i])
            if (!sameLayout || priorLive.revision !== live.revision) {
              const validContents = live.kinds.length === extent(device,live.size)
              const dirty = live.dirty
              if (!validContents || (dirty && dirty.low.some((n,i) => !Number.isSafeInteger(n) || n < 0
                || !Number.isSafeInteger(dirty.size[i]) || dirty.size[i] <= 0 || n+dirty.size[i] > live.size[i]))) {
                throw new RangeError('Invalid hero occupancy update')
              }
              if (sameLayout && priorLive.gpu.exclusive) {
                writeVolume(device,priorLive.gpu.value,live.size,live.kinds,
                  priorLive.revision+1 === live.revision ? dirty : undefined)
                state.live = { grid: live, revision: live.revision, gpu: priorLive.gpu }
              } else {
                const texture = volume(device,live.size,'r8uint',live.kinds)
                priorLive?.gpu.release()
                state.live = { grid: live, revision: live.revision, gpu: hold(texture,t => t.destroy()) }
              }
            }
          }
          const field = heat.values
          if (field && heat.revision > 0 && lineage.heatTexture?.revision !== heat.revision) {
            const texture = volume(device,heat.size,'r8unorm',field)
            lineage.heatTexture?.gpu.release()
            lineage.heatTexture = { revision: heat.revision, gpu: hold(texture,t => t.destroy()) }
          }
          const thick = Math.max(0,Math.min(instance.sheetThickness ?? 1,1))
          const capKey = JSON.stringify([allPlanes,thick])
          if (state.cap?.key !== capKey) {
            const data = makeCaps(asset.mesh,allPlanes,thick)
            const cap = data.length ? hold(uploadBuffer(device,'hero-cut-strip',data,GPUBufferUsage.VERTEX),b => b.destroy()) : null
            state.cap?.gpu?.release()
            state.cap = { key: capKey, gpu: cap }
          }

          const offset = j*stride
          const base = offset/4
          if (instance.worldMat.length !== 16 || poses.has(instance.skin)) throw new Error('Hero frame needs one matrix per unique skin')
          words.set(instance.worldMat,base)
          const previous = temporal.prevVP && !temporal.cameraCut
            ? history.get(instance.skin) ?? (state.parent ? history.get(state.parent) : undefined)
            : undefined
          const lamps = instance.lampMask ?? [0,0,0,0]
          if (previous) {
            words.set(previous.world,base+16)
            const oldOrigin = temporal.previousOrigin ?? previous.origin
            for (let a = 0; a < 3; a++) words[base+28+a] += previous.origin[a]-oldOrigin[a]
            words.set(previous.deform,base+100)
          }
          const planes = allPlanes.slice(-4)
          for (const [k, plane] of planes.entries()) words.set(plane,base+32+k*4)
          packRestDeform(instance.deform,words,base+48,instance.deformScale,instance.deformOrigin)
          words.set(instance.paintTint ?? [1,1,1,1],base+152)
          words.set(lamps,base+156)
          const status = previous ? (lamps.some((value,k) => value !== previous.lamps[k]) ? 2 : 1) : 0
          words.set([status,instance.glassCrack ?? 0,instance.heatGain ?? 1,Number(instance.frontZ ?? ((instance.deform?.front ?? 0) >= 2))],base+160)
          ints.set([...(live?.origin ?? [0,0,0]),planes.length],base+164)
          uints.set([...(live?.size ?? empty),Number(!!live) | (Number(heat.revision > 0)<<1) | (Number(!!instance.ejected)<<2)],base+168)
          words.set(instance.crackCenter ?? [0,0,0,0],base+172)
          poses.set(instance.skin,{ world: words.slice(base,base+16), deform: words.slice(base+48,base+100),
            origin: [...origin], lamps: [...lamps] })

          const occupancy = live ? state.live?.gpu : undefined
          const heatGpu = lineage.heatTexture?.gpu
          const cap = state.cap?.gpu
          releases.push(state.lineage.retain())
          if (occupancy) releases.push(occupancy.retain())
          if (heatGpu) releases.push(heatGpu.retain())
          if (cap) releases.push(cap.retain())
          const objectGroup = device.createBindGroup({ layout: objectLayout, entries: [
            { binding: 0, resource: { buffer: slot.instances, size: HERO_INSTANCE_BYTES } },
            { binding: 1, resource: occupancy?.value.createView() ?? dummyOccView },
            { binding: 2, resource: heatGpu?.value.createView() ?? dummyHeatView },
          ] })
          draws.push({ asset, skin: instance.skin, opaqueGroup: groupFor(asset,dummySceneView), glassGroup: groupFor(asset,target.opaqueScene ?? dummySceneView),
            objectGroup, offset, cap: cap?.value ?? null })
        }
        if (draws.length) device.queue.writeBuffer(slot.instances,0,words)
      } catch (error) {
        release()
        throw error
      }

      const mirrored = view.mirrored ?? false
      const beauty = temporal.writeVelocity ? 'colourVel' : 'colour'
      const requireFrame = () => {
        requireAlive()
        if (ended) throw new Error('Hero frame slot already released')
      }
      function record(pass: GPURenderPassEncoder, kind: PassKind, glass: boolean, scene?: GPUTextureView, only?: ReadonlySet<HeroSkin>, side = 0) {
        requireFrame()
        if (!draws.length) return
        const format = kind === 'aux' || kind === 'probe' ? VIS_NORMAL_FORMAT : target.format
        pass.setPipeline(pipe(kind,format,mirrored,false,debug,!!view.lighting,side))
        pass.setBindGroup(0,viewGroup)
        for (const draw of draws) {
          if (only && !only.has(draw.skin)) continue
          const paneCopy = scene ?? (kind === 'probe' ? paneCopies.get(draw.skin)?.get(side) : undefined)
          if (glass && scene && kind !== 'probe') {
            let copies = paneCopies.get(draw.skin)
            if (!copies) { copies = new Map(); paneCopies.set(draw.skin,copies) }
            copies.set(side,scene)
          }
          pass.setBindGroup(1,glass ? (paneCopy ? groupFor(draw.asset,paneCopy) : draw.glassGroup) : draw.opaqueGroup)
          pass.setBindGroup(2,draw.objectGroup,[draw.offset])
          pass.setVertexBuffer(0,draw.asset.vertex)
          pass.setIndexBuffer(draw.asset.index,'uint16')
          for (const [k,range] of draw.asset.draws.entries()) {
            if ((range.layer === 1) !== glass) continue
            pass.setVertexBuffer(1,draw.asset.chart,k*16,16)
            pass.drawIndexed(range.count,1,range.first)
          }
        }
        if (!glass && draws.some(draw => draw.cap)) {
          pass.setPipeline(pipe(kind,format,mirrored,true,debug,!!view.lighting,0))
          for (const draw of draws) {
            if (!draw.cap) continue
            pass.setBindGroup(1,draw.opaqueGroup)
            pass.setBindGroup(2,draw.objectGroup,[draw.offset])
            pass.setVertexBuffer(0,draw.cap)
            pass.draw(draw.cap.size/CAP_VERTEX_BYTES)
          }
        }
      }

      return {
        count: draws.length,
        recordOpaque(pass) { record(pass,beauty,false) },
        recordGlass(pass,sceneCopy,only,side) {
          if (!sceneCopy && !target.opaqueScene && draws.some(d => (!only || only.has(d.skin)) && d.asset.mesh.ranges.some(r => r.layer === 1))) {
            throw new Error('Hero glass requires a distinct behind-pane colour copy')
          }
          record(pass,beauty,true,sceneCopy,only,side)
        },
        recordAux(pass) { record(pass,'aux',false); record(pass,'aux',true) },
        recordProbe(pass,query,finalDepth,scissor) {
          requireFrame()
          if (!draws.length) return
          pass.setScissorRect(...scissor)
          pass.setBindGroup(3,device.createBindGroup({ layout: probeLayout, entries: [
            { binding: 0, resource: { buffer: query.queryBuffer } }, { binding: 1, resource: { buffer: query.outBuffer } },
            { binding: 2, resource: finalDepth },
          ] }))
          record(pass,'probe',false)
          if ([...paneCopies.values()].some(copies => copies.has(1))) {
            record(pass,'probe',true,undefined,undefined,1)
            record(pass,'probe',true,undefined,undefined,2)
          } else record(pass,'probe',true)
        },
        submitted() {
          requireFrame()
          ended = true
          if (temporal.main) history = poses
          void device.queue.onSubmittedWorkDone().then(
            () => { if (activeFrames.has(release)) release() },
            () => { if (activeFrames.has(release)) release() },
          )
        },
        discard() { requireFrame(); ended = true; release() },
      }
    },
    destroy,
  }
}
