// Hero mesh GPU volume/occupancy packing, surface mask decoding, and device asset cache (#1500).
import { HERO_ALL_PARTS, HERO_FLAG_ALBEDO_ATLAS, HERO_PART_ID, MAX_HMS_BYTES, MODULAR_PART_START } from "../hero-limits.mjs"
import { DEVICE } from "../bay.ts"
import { compressedMipChainBytes, getTextureCompressor } from "../tex-compress.ts"
import { releaseBuffer } from "../wasm.ts"
import {
  HERO_BACKING_OFFSETS, HERO_COWL_BACKING, HERO_GPU_FLAG_BASELINE_SUPPORTED,
  MAX_SURFACE_MASK_BYTES, MAX_SURFACE_MASK_SIDE, PHONE_SURFACE_MASK_SIDE, VERTEX_BYTES, readHalf, attachDriverGlass,
  surfaceMaskOn, surfaceMaskSide,
  decodeMesh, crashRigOf, windscreenFritOf, doorFLHingeOf,
  type V3, type HeroAssetInput, type HeroChart, type HeroGet, type HeroGrid, type HeroSurfaceMaskDescriptor, type HeroLamp, type HeroWindscreenFrit, type DrawRange, type MeshData,
} from "./format.ts"
import { HERO_LAYER_ID } from "./materials.ts"

export function uploadBuffer(device: GPUDevice, label: string, data: Float32Array<ArrayBuffer> | Uint8Array<ArrayBuffer>, usage: GPUBufferUsageFlags) {
  const buffer = device.createBuffer({ label, size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(buffer, 0, data)
  return buffer
}

export function extent(device: GPUDevice, size: V3) {
  if (size.some(n => !Number.isSafeInteger(n) || n <= 0 || n > device.limits.maxTextureDimension3D)) {
    throw new RangeError('Hero fine grid extent exceeds the device limit')
  }
  return size[0] * size[1] * size[2]
}

export function packVolumeBytes(
  size: V3,
  values: ArrayLike<number>,
  isMask: boolean,
  box: { readonly low: V3; readonly size: V3 } = { low: [0, 0, 0], size },
  alreadyBinary = false,
  scratch?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const [sx, , sz] = size
  const [ox, oy, oz] = box.low
  const [w, h, d] = box.size
  const bytes = scratch && scratch.length >= w * h * d ? scratch.subarray(0, w * h * d) : new Uint8Array(w * h * d)
  const sliceStride = sz * sx
  if ((!isMask || alreadyBinary) && values instanceof Uint8Array) {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        bytes.set(values.subarray(srcRow, srcRow + w), dstZ + y * w)
      }
    }
    return bytes
  }
  if (isMask) {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        const dstRow = dstZ + y * w
        for (let x = 0; x < w; x++) bytes[dstRow + x] = values[srcRow + x] !== 0 ? 1 : 0
      }
    }
  } else {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        const dstRow = dstZ + y * w
        for (let x = 0; x < w; x++) bytes[dstRow + x] = values[srcRow + x]
      }
    }
  }
  return bytes
}
export function writeVolume(device: GPUDevice, texture: GPUTexture, size: V3, values: ArrayLike<number>,
  box: { readonly low: V3; readonly size: V3 } = { low: [0,0,0], size },
  alreadyBinary = false,
  scratch?: Uint8Array<ArrayBuffer>,
) {
  const [w, h] = box.size
  const bytes = packVolumeBytes(size, values, texture.format === 'r8uint', box, alreadyBinary, scratch)
  // writeTexture accepts tightly packed rows. Atlas and occupancy never go through a staging buffer.
  device.queue.writeTexture({ texture, origin: box.low }, bytes, { bytesPerRow: w, rowsPerImage: h }, box.size)
}
export function volume(device: GPUDevice, size: V3, format: 'r8uint' | 'r8unorm', values: ArrayLike<number>, alreadyBinary = false) {
  if (values.length !== extent(device,size)) throw new RangeError('Hero fine grid length does not match extent')
  const texture = device.createTexture({ label: `hero-${format}`, size, dimension: '3d', format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  writeVolume(device, texture, size, values, undefined, alreadyBinary)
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

function atlasMip(bytes: Uint8Array<ArrayBuffer>, side: number, isAlbedo = false) {
  const nextSide = side / 2
  const mip = new Uint8Array(nextSide * nextSide * 4)
  if (isAlbedo) {
    // Albedo + roughness texels average directly: there is no tangent normal to renormalise.
    for (let y = 0; y < nextSide; y++) for (let x = 0; x < nextSide; x++) for (let c = 0; c < 4; c++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += bytes[((y * 2 + (k >> 1)) * side + x * 2 + (k & 1)) * 4 + c]
      mip[(y * nextSide + x) * 4 + c] = Math.round(sum / 4)
    }
    return mip
  }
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
  readonly surfaceMask: number
  readonly total: number
}
export interface Asset {
  lampSources?: HeroLamp[]
  readonly mesh: MeshData
  readonly draws: readonly DrawRange[]
  /** HMS1 rest-space extent (e.g. `[195, 58, 80]`). */
  readonly size: V3
  /** Coarse (or 1:1) baseline occupancy grid dimensions (`backing`). */
  readonly gridSize: V3
  /** Rest units per baseline grid cell (`4` for 10 cm coarse core under 2.5 cm HMS1; `1` for 1:1 tests). */
  readonly gridPer: number
  /** Origin of HMS1 rest `(0,0,0)` in baseline grid coordinates (typically `look.low`, default `[0,0,0]`). */
  readonly gridOrigin: V3
  readonly vertex: GPUBuffer
  readonly index: GPUBuffer
  /** Exact 16-bit index count stored at upload time so merged/shadow `drawIndexed` never depends on CPU buffer state. */
  readonly indexCount: number
  readonly chart: GPUBuffer
  /** Each draw range's chart rectangle (u, v, w, h), as `chart` holds them. */
  readonly rects: Float32Array<ArrayBuffer>
  /**
   * The same rectangles a vertex, so a skin drawn whole (`opaqueGlass`) is one call a pass, not one a range (#957).
   * Made the first time it is drawn so; null when a vertex is shared by two charts and the skin keeps its range draws.
   */
  vertexCharts?: GPUBuffer | null
  readonly atlas: GPUTexture
  atlasView?: GPUTextureView
  readonly surfaceMask: GPUTexture | null
  surfaceMaskView?: GPUTextureView
  readonly backing: Uint8Array<ArrayBuffer>
  /** Full solid mask of the coarse/baseline grid (1 where solid, 0 where empty) for crater-rim detection (#1141). */
  readonly solidMask: Uint8Array<ArrayBuffer>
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
const OCC_TILT = 38 * Math.PI / 180
const OCC_COS_TILT = Math.cos(OCC_TILT)
const OCC_RIM_X = Float64Array.from({ length: 6 }, (_, i) => Math.sin(OCC_TILT) * Math.cos(i * Math.PI / 3))
const OCC_RIM_Y = Float64Array.from({ length: 6 }, (_, i) => Math.sin(OCC_TILT) * Math.sin(i * Math.PI / 3))

function vertexOcclusionRange(
  v: DataView<ArrayBuffer>,
  backing: Uint8Array,
  w: number,
  h: number,
  d: number,
  invPer: number,
  gox: number,
  goy: number,
  goz: number,
  startByte: number,
  endByte: number,
) {
  const slice = d * w
  for (let i = startByte; i < endByte; i += VERTEX_BYTES) {
    const px = readHalf(v.getUint16(i, true))
    const py = readHalf(v.getUint16(i + 2, true))
    const pz = readHalf(v.getUint16(i + 4, true))
    let nx = v.getInt16(i + 8, true) / 32767
    let ny = v.getInt16(i + 10, true) / 32767
    let nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) {
      const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
      ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
      nx = ox0
    }
    const nInv = 1 / Math.hypot(nx, ny, nz)
    nx *= nInv; ny *= nInv; nz *= nInv
    // cross(Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0], n)
    let t0x = 0, t0y = 0, t0z = 0
    if (Math.abs(ny) < 0.9) { t0x = nz; t0z = -nx } else { t0y = -nz; t0z = ny }
    const tInv = 1 / Math.hypot(t0x, t0y, t0z)
    const tx = t0x * tInv, ty = t0y * tInv, tz = t0z * tInv
    const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx
    const ox = px + nx * 1.5, oy = py + ny * 1.5, oz = pz + nz * 1.5
    let blocked = 0
    // Center ray along normal (radii 2, 4, 7 rest cells, scaled into baseline grid)
    for (let r = 0; r < 3; r++) {
      const rad = r === 0 ? 2 : r === 1 ? 4 : 7
      const x = Math.floor((ox + nx * rad) * invPer + gox)
      const y = Math.floor((oy + ny * rad) * invPer + goy)
      const z = Math.floor((oz + nz * rad) * invPer + goz)
      if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && backing[y * slice + z * w + x]) {
        blocked++
        break
      }
    }
    // 6 tilted rim rays
    const cnx = nx * OCC_COS_TILT, cny = ny * OCC_COS_TILT, cnz = nz * OCC_COS_TILT
    for (let k = 0; k < 6; k++) {
      const rx = OCC_RIM_X[k], ry = OCC_RIM_Y[k]
      const dx = cnx + tx * rx + bx * ry
      const dy = cny + ty * rx + by * ry
      const dz = cnz + tz * rx + bz * ry
      for (let r = 0; r < 3; r++) {
        const rad = r === 0 ? 2 : r === 1 ? 4 : 7
        const x = Math.floor((ox + dx * rad) * invPer + gox)
        const y = Math.floor((oy + dy * rad) * invPer + goy)
        const z = Math.floor((oz + dz * rad) * invPer + goz)
        if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && backing[y * slice + z * w + x]) {
          blocked++
          break
        }
      }
    }
    const ao = 1 - 0.35 * blocked / 7
    // Half-floats on [.5,1] have a uniform step of 1/2048.
    v.setUint16(i + 6, 0x3800 + Math.round((ao - 0.5) * 2048), true)
  }
}

// Bake coarse hemisphere visibility from the intact shell at upload. The GPU
// copy uses position.w for AO; the validated HMS1 bytes stay intact.
// Zero per-vertex heap allocations so streaming a new hero vehicle archetype never triggers GC hitches.
export function vertexOcclusion(
  vertices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  size: V3,
  per = 1,
  gridOrigin: V3 = [0, 0, 0],
) {
  const result = vertices.slice()
  const v = new DataView(result.buffer)
  vertexOcclusionRange(v, backing, size[0], size[1], size[2], 1 / (per || 1), gridOrigin[0], gridOrigin[1], gridOrigin[2], 0, result.length)
  return result
}

const HERO_OCC_CHUNK_BYTES = 2048 * VERTEX_BYTES

async function vertexOcclusionPaced(
  vertices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  size: V3,
  per: number,
  gridOrigin: V3,
  checkLive: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const result = await scheduleHeroSlice(() => {
    checkLive()
    return vertices.slice()
  })
  const v = new DataView(result.buffer)
  const w = size[0], h = size[1], d = size[2]
  const invPer = 1 / (per || 1)
  const gox = gridOrigin[0], goy = gridOrigin[1], goz = gridOrigin[2]
  try {
    for (let start = 0; start < result.length; start += HERO_OCC_CHUNK_BYTES) {
      const end = Math.min(result.length, start + HERO_OCC_CHUNK_BYTES)
      await scheduleHeroSlice(() => {
        checkLive()
        vertexOcclusionRange(v, backing, w, h, d, invPer, gox, goy, goz, start, end)
      })
    }
    return result
  } catch (err) {
    releaseBuffer(result.buffer)
    throw err
  }
}

/**
 * Encodes each vertex's inward backing depth (`0..15`, in 0.25-baseline-cell steps along `-restNormal`) into
 * bits `4..7` of the GPU vertex copy's `flags` byte (wire HMS1 uses only bits `0..2`). Replaces the 27-297 tap
 * `supportedCell()` baseline-texture lookup with a 1-2 tap coarse occupancy check on carved cars (#1141).
 */
export function encodeBackingDepth(
  vertices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  gridSize: V3,
  per = 1,
  gridOrigin: V3 = [0, 0, 0],
): Uint8Array<ArrayBuffer> {
  const [sx, sy, sz] = gridSize
  const slice = sx * sz
  const vCount = vertices.byteLength / VERTEX_BYTES
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const invPer = 1 / (per || 1)
  const gox = gridOrigin[0], goy = gridOrigin[1], goz = gridOrigin[2]
  const solidAt = (gx: number, gy: number, gz: number) => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz && backing[y * slice + z * sx + x] !== 0
  }
  for (let i = 0; i < vCount; i++) {
    const off = i * VERTEX_BYTES
    if ((vertices[off + 17] & 0xf8) !== 0) {
      throw new RangeError('Wire HMS1 vertex uses reserved GPU flag bits')
    }
    const px = readHalf(v.getUint16(off, true))
    const py = readHalf(v.getUint16(off + 2, true))
    const pz = readHalf(v.getUint16(off + 4, true))
    let nx = v.getInt16(off + 8, true) / 32767
    let ny = v.getInt16(off + 10, true) / 32767
    let nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) {
      const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
      ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
      nx = ox0
    }
    const nInv = 1 / Math.hypot(nx, ny, nz)
    nx *= nInv; ny *= nInv; nz *= nInv
    const gx0 = px * invPer + gox, gy0 = py * invPer + goy, gz0 = pz * invPer + goz
    const bestK = Math.max(0, heroBackingStep(solidAt, gx0, gy0, gz0, nx, ny, nz))
    vertices[off + 17] = (vertices[off + 17] & 0x0f) | (bestK << 4)
  }
  return vertices
}

/**
 * The inward backing search every caller shares (#1148): how many 0.25-grid-cell steps along `-n` from grid point
 * `(gx0, gy0, gz0)` reach a backing cell, `0..15`, or `-1` when none within 3.75 cells. k=1 is tried first so
 * boundary-aligned faces avoid float-rounding jitter. `encodeBackingDepth` stores `max(0, k)`; the GPU and the pick
 * path then look for the support point `p - n * k * 0.25 * gridPer` in the live coarse grid (`heroSupportCovered`).
 */
export function heroBackingStep(
  solidAt: (gx: number, gy: number, gz: number) => boolean,
  gx0: number, gy0: number, gz0: number, nx: number, ny: number, nz: number,
): number {
  if (solidAt(gx0 - nx * 0.25, gy0 - ny * 0.25, gz0 - nz * 0.25)) return 1
  if (solidAt(gx0, gy0, gz0)) return 0
  for (let k = 2; k <= 15; k++) {
    const d = k * 0.25
    if (solidAt(gx0 - nx * d, gy0 - ny * d, gz0 - nz * d)) return k
  }
  return -1
}

/**
 * Whether a rest-space support point `sup` (with rest normal `n`) lands on a live coarse cell: the shader's
 * `occStatus` two taps (the cell, then one 0.25-cell inward nudge), mirrored on the CPU for picking and the bake gate.
 * `live.origin` is the live grid's offset in coarse cells and `scale` its cells per rest unit (`1 / gridPer`).
 */
export function heroSupportCovered(
  live: { readonly kinds: ArrayLike<number>; readonly size: readonly [number, number, number]; readonly origin: readonly [number, number, number] },
  scale: number, sx0: number, sy0: number, sz0: number, nx: number, ny: number, nz: number,
): boolean {
  const [sx, sy, sz] = live.size
  const qx = sx0 * scale - live.origin[0], qy = sy0 * scale - live.origin[1], qz = sz0 * scale - live.origin[2]
  const has = (cx: number, cy: number, cz: number) =>
    cx >= 0 && cx < sx && cy >= 0 && cy < sy && cz >= 0 && cz < sz && live.kinds[(cy * sz + cz) * sx + cx] !== 0
  const c0x = Math.floor(qx), c0y = Math.floor(qy), c0z = Math.floor(qz)
  if (has(c0x, c0y, c0z)) return true
  const c1x = Math.floor(qx - nx * 0.25), c1y = Math.floor(qy - ny * 0.25), c1z = Math.floor(qz - nz * 0.25)
  return (c1x !== c0x || c1y !== c0y || c1z !== c0z) && has(c1x, c1y, c1z)
}

/**
 * Skin the occupancy test never reads, kept or dropped by part and crop bounds alone (the shader's `occStatus`
 * exemption): the engine bay, the cockpit, modular sub-meshes, grille intakes (TRIM_MATTE sub 9) and wheel-arch liners.
 */
export function heroCropExempt(layer: number, subrole: number, part: number, flags: number): boolean {
  return part === HERO_PART_ID.ENGINE_BAY || part === HERO_PART_ID.COCKPIT || part >= MODULAR_PART_START
    || (layer === 2 && subrole === 9) || (flags & 4) !== 0
}

/** What `heroSkinBacking` measures. Areas are in square rest cells; `worstPatch` is the largest connected unbacked patch. */
export interface HeroSkinBacking {
  readonly triangles: number
  readonly unbacked: number
  readonly area: number
  readonly unbackedArea: number
  readonly worstPatch: { readonly area: number; readonly triangles: number; readonly centre: V3; readonly part: number; readonly layer: number } | null
}

/**
 * How much of an intact exterior skin has no coarse core behind it, judged by the rule a carved or cropped car draws
 * with (#1148): each vertex's backing depth from `encodeBackingDepth` against the core's surface cells, then
 * `heroSupportCovered` on the full core at each corner's and the centroid's support point. A triangle that misses
 * vanishes from a car the moment it is cut anywhere, so this is the bake-time count of future holes. Area weights a
 * triangle by its share of missing samples; `worstPatch` joins missing triangles that share a welded corner.
 */
export function heroSkinBacking(
  payload: ArrayBuffer,
  grid: { readonly size: V3; readonly kinds: ArrayLike<number>; readonly per: number; readonly origin: V3 },
): HeroSkinBacking {
  const mesh = decodeMesh(payload)
  const vertices = encodeBackingDepth(mesh.vertices.slice(), heroSurfaceOccupancy({ size: grid.size, kinds: grid.kinds }), grid.size, grid.per, grid.origin)
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const idx = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vCount = vertices.byteLength / VERTEX_BYTES
  const pos = new Float32Array(vCount * 3), sup = new Float32Array(vCount * 3), nrm = new Float32Array(vCount * 3)
  for (let i = 0; i < vCount; i++) {
    const off = i * VERTEX_BYTES
    let nx = v.getInt16(off + 8, true) / 32767, ny = v.getInt16(off + 10, true) / 32767
    const nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) [nx, ny] = [(1 - Math.abs(ny)) * Math.sign(nx || 1), (1 - Math.abs(nx)) * Math.sign(ny || 1)]
    const l = Math.hypot(nx, ny, nz) || 1
    const depth = (vertices[off + 17] >> 4) * 0.25 * grid.per
    const n = [nx / l, ny / l, nz / l]
    for (let k = 0; k < 3; k++) {
      pos[i * 3 + k] = readHalf(v.getUint16(off + k * 2, true))
      nrm[i * 3 + k] = n[k]
      sup[i * 3 + k] = pos[i * 3 + k] - n[k] * depth
    }
  }
  const live = { kinds: grid.kinds, size: grid.size, origin: [-grid.origin[0], -grid.origin[1], -grid.origin[2]] as V3 }
  const scale = 1 / (grid.per || 1)
  const covered = (s: ArrayLike<number>, n: ArrayLike<number>) => heroSupportCovered(live, scale, s[0], s[1], s[2], n[0], n[1], n[2])
  const weld = new Map<string, number>(), root = new Int32Array(vCount)
  for (let i = 0; i < vCount; i++) {
    const key = `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`
    root[i] = weld.get(key) ?? (weld.set(key, i), i)
  }
  // Union-find over welded corners with path halving and union by size, so a long unbacked strip stays near-linear.
  const parent = new Int32Array(vCount).map((_, i) => i), rank = new Uint32Array(vCount).fill(1)
  const find = (a: number): number => {
    while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a] }
    return a
  }
  const union = (a: number, b: number) => {
    let ra = find(a), rb = find(b)
    if (ra === rb) return
    if (rank[ra] < rank[rb]) [ra, rb] = [rb, ra]
    parent[rb] = ra
    rank[ra] += rank[rb]
  }
  const missTris: { t: number; area: number; a: number }[] = []
  let triangles = 0, area = 0, unbackedArea = 0
  for (const range of mesh.ranges) {
    for (let t = range.first / 3; t < (range.first + range.count) / 3; t++) {
      const a = idx.getUint16(t * 6, true), b = idx.getUint16(t * 6 + 2, true), c = idx.getUint16(t * 6 + 4, true)
      if (heroCropExempt(range.layer, range.subrole, vertices[a * VERTEX_BYTES + 19], vertices[a * VERTEX_BYTES + 17])) continue
      const e1 = [0, 1, 2].map(k => pos[b * 3 + k] - pos[a * 3 + k]), e2 = [0, 1, 2].map(k => pos[c * 3 + k] - pos[a * 3 + k])
      const triArea = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2
      triangles++
      area += triArea
      let bad = 0
      for (const i of [a, b, c]) if (!covered(sup.subarray(i * 3, i * 3 + 3), nrm.subarray(i * 3, i * 3 + 3))) bad++
      const mid = (arr: Float32Array) => [0, 1, 2].map(k => (arr[a * 3 + k] + arr[b * 3 + k] + arr[c * 3 + k]) / 3)
      if (!covered(mid(sup), mid(nrm))) bad++
      if (!bad) continue
      unbackedArea += triArea * bad / 4
      missTris.push({ t, area: triArea * bad / 4, a })
      union(root[a], root[b]); union(root[a], root[c])
    }
  }
  const patches = new Map<number, { area: number; triangles: number; sum: number[]; a: number }>()
  for (const m of missTris) {
    const r = find(root[m.a])
    const p = patches.get(r) ?? { area: 0, triangles: 0, sum: [0, 0, 0], a: m.a }
    p.area += m.area; p.triangles++
    for (let k = 0; k < 3; k++) p.sum[k] += pos[m.a * 3 + k]
    patches.set(r, p)
  }
  let worst: HeroSkinBacking['worstPatch'] = null
  for (const p of patches.values()) {
    if (worst && p.area <= worst.area) continue
    worst = { area: p.area, triangles: p.triangles, centre: [p.sum[0] / p.triangles, p.sum[1] / p.triangles, p.sum[2] / p.triangles],
      part: vertices[p.a * VERTEX_BYTES + 19], layer: vertices[p.a * VERTEX_BYTES + 16] }
  }
  return { triangles, unbacked: missTris.length, area, unbackedArea, worstPatch: worst }
}

/** Shared baseline occupancy + 3x3x3 dilation keyed by the immutable baseline grid (`#929`). */
const baselineOccCache = new WeakMap<object, { readonly size: V3; readonly backing: Uint8Array<ArrayBuffer> }>()
const dilatedByBacking = new WeakMap<Uint8Array, { readonly size: V3; readonly dilated: Uint8Array }>()

export function heroBaselineOccupancy(grid: HeroGrid): Uint8Array<ArrayBuffer> {
  const key = typeof grid.kinds === 'object' && grid.kinds !== null ? grid.kinds : null
  if (key) {
    const cached = baselineOccCache.get(key)
    if (cached && cached.size[0] === grid.size[0] && cached.size[1] === grid.size[1] && cached.size[2] === grid.size[2]) {
      return cached.backing
    }
  }
  const backing = heroSurfaceOccupancy(grid)
  if (key) baselineOccCache.set(key, { size: [grid.size[0], grid.size[1], grid.size[2]], backing })
  return backing
}

/** Separable 3x3x3 OR dilation of fine occupancy in (y, z, x) order so interior `hasCell` checks are O(1). */
function dilateOccupancy3x3x3(backing: Uint8Array, sx: number, sy: number, sz: number): Uint8Array {
  const cached = dilatedByBacking.get(backing)
  if (cached && cached.size[0] === sx && cached.size[1] === sy && cached.size[2] === sz) {
    return cached.dilated
  }
  const n = sx * sy * sz
  const slice = sx * sz
  const a = new Uint8Array(n)
  const b = new Uint8Array(n)
  // Pass 1: X
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      if (sx === 1) { a[row] = backing[row] ? 1 : 0; continue }
      a[row] = (backing[row] | backing[row + 1]) ? 1 : 0
      for (let x = 1; x < sx - 1; x++) a[row + x] = (backing[row + x - 1] | backing[row + x] | backing[row + x + 1]) ? 1 : 0
      a[row + sx - 1] = (backing[row + sx - 2] | backing[row + sx - 1]) ? 1 : 0
    }
  }
  // Pass 2: Z
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      const prev = z > 0 ? row - sx : row
      const next = z + 1 < sz ? row + sx : row
      for (let x = 0; x < sx; x++) b[row + x] = a[prev + x] | a[row + x] | a[next + x]
    }
  }
  // Pass 3: Y (reuse `a`)
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    const prev = y > 0 ? yOff - slice : yOff
    const next = y + 1 < sy ? yOff + slice : yOff
    for (let i = 0; i < slice; i++) a[yOff + i] = b[prev + i] | b[yOff + i] | b[next + i]
  }
  releaseBuffer(b.buffer)
  if (DEVICE !== 'phone') dilatedByBacking.set(backing, { size: [sx, sy, sz], dilated: a })
  return a
}

/**
 * Mark vertices of intact triangles whose corners and centroid all find support in `backing` (+ `HERO_BACKING_OFFSETS`)
 * with `HERO_GPU_FLAG_BASELINE_SUPPORTED` on the GPU vertex copy (never mutating wire HMS1 bytes).
 */
export function markBaselineSupported(
  vertices: Uint8Array<ArrayBuffer>,
  indices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  size: V3,
): Uint8Array<ArrayBuffer> {
  const [sx, sy, sz] = size
  const slice = sx * sz
  const vCount = vertices.byteLength / VERTEX_BYTES
  // decodeMesh aligns the index buffer slice to 4 bytes, so odd triangle counts carry 2 trailing pad bytes.
  const triCount = Math.floor(indices.byteLength / 6)
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const idx = new DataView(indices.buffer, indices.byteOffset, indices.byteLength)
  const dilated = backing.length === sx * sy * sz && backing.length > 0 && vCount >= 64 ? dilateOccupancy3x3x3(backing, sx, sy, sz) : null
  const hasCell = (px: number, py: number, pz: number) => {
    const ox = Math.floor(px), oy = Math.floor(py), oz = Math.floor(pz)
    if (ox >= 0 && ox < sx && oy >= 0 && oy < sy && oz >= 0 && oz < sz) {
      if (dilated) return dilated[oy * slice + oz * sx + ox] !== 0
    } else if (ox < -1 || ox > sx || oy < -1 || oy > sy || oz < -1 || oz > sz) {
      return false
    }
    const y0 = oy > 0 ? oy - 1 : 0, y1 = oy + 1 < sy ? oy + 1 : sy - 1
    const z0 = oz > 0 ? oz - 1 : 0, z1 = oz + 1 < sz ? oz + 1 : sz - 1
    const x0 = ox > 0 ? ox - 1 : 0, x1 = ox + 1 < sx ? ox + 1 : sx - 1
    for (let y = y0; y <= y1; y++) {
      const yOff = y * slice
      for (let z = z0; z <= z1; z++) {
        const row = yOff + z * sx
        for (let x = x0; x <= x1; x++) {
          if (backing[row + x]) return true
        }
      }
    }
    return false
  }
  const hasSupport = (px: number, py: number, pz: number, nx: number, ny: number, nz: number, layer: number) => {
    if (hasCell(px, py, pz)) return true
    if (layer === HERO_LAYER_ID.BODY_PAINT || layer === HERO_LAYER_ID.TRIM_MATTE || layer === HERO_LAYER_ID.CHROME_METAL || layer === HERO_LAYER_ID.LAMP || layer === HERO_LAYER_ID.CABIN_SHELL) {
      for (let k = 0; k < HERO_BACKING_OFFSETS.length; k++) {
        const off = HERO_BACKING_OFFSETS[k]
        if (hasCell(px + nx * off, py + ny * off, pz + nz * off)) return true
      }
    }
    return false
  }
  const pos = new Float32Array(vCount * 3)
  const norm = new Float32Array(vCount * 3)
  const vOk = new Uint8Array(vCount)
  let sup: Uint8Array<ArrayBuffer> | null = null
  try {
    for (let i = 0; i < vCount; i++) {
      const off = i * VERTEX_BYTES
      if ((vertices[off + 17] & HERO_GPU_FLAG_BASELINE_SUPPORTED) !== 0) {
        throw new RangeError('Wire HMS1 vertex uses reserved GPU flag bit 3')
      }
      const px = readHalf(v.getUint16(off, true))
      const py = readHalf(v.getUint16(off + 2, true))
      const pz = readHalf(v.getUint16(off + 4, true))
      let nx = v.getInt16(off + 8, true) / 32767
      let ny = v.getInt16(off + 10, true) / 32767
      let nz = 1 - Math.abs(nx) - Math.abs(ny)
      if (nz < 0) {
        const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
        ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
        nx = ox0
      }
      const nInv = 1 / Math.hypot(nx, ny, nz)
      nx *= nInv; ny *= nInv; nz *= nInv
      pos[i * 3] = px; pos[i * 3 + 1] = py; pos[i * 3 + 2] = pz
      norm[i * 3] = nx; norm[i * 3 + 1] = ny; norm[i * 3 + 2] = nz
      vOk[i] = hasSupport(px, py, pz, nx, ny, nz, v.getUint8(off + 16)) ? 1 : 0
    }
    sup = Uint8Array.from(vOk)
    for (let t = 0; t < triCount; t++) {
      const a = idx.getUint16(t * 6, true), b = idx.getUint16(t * 6 + 2, true), c = idx.getUint16(t * 6 + 4, true)
      if (!vOk[a] || !vOk[b] || !vOk[c]) {
        sup[a] = 0; sup[b] = 0; sup[c] = 0
        continue
      }
      const cx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3
      const cy = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3
      const cz = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) / 3
      const nxs = norm[a * 3] + norm[b * 3] + norm[c * 3]
      const nys = norm[a * 3 + 1] + norm[b * 3 + 1] + norm[c * 3 + 1]
      const nzs = norm[a * 3 + 2] + norm[b * 3 + 2] + norm[c * 3 + 2]
      const nl = Math.hypot(nxs, nys, nzs) || 1
      const layer = v.getUint8(a * VERTEX_BYTES + 16)
      if (!hasSupport(cx, cy, cz, nxs / nl, nys / nl, nzs / nl, layer)) {
        sup[a] = 0; sup[b] = 0; sup[c] = 0
      }
    }
    for (let i = 0; i < vCount; i++) {
      if (sup[i]) vertices[i * VERTEX_BYTES + 17] |= HERO_GPU_FLAG_BASELINE_SUPPORTED
    }
  } finally {
    releaseBuffer(pos.buffer)
    releaseBuffer(norm.buffer)
    releaseBuffer(vOk.buffer)
    releaseBuffer(sup?.buffer)
    if (DEVICE === 'phone' && dilated) releaseBuffer(dilated.buffer as ArrayBuffer)
  }
  return vertices
}
/** Box-filtered mip step for a row slice `[y0..y1)` of a square RGBA8 mask. */
function maskMipRows(from: Uint8Array<ArrayBuffer>, to: Uint8Array<ArrayBuffer>, size: number, y0: number, y1: number) {
  const half = size >> 1
  const rowStride = size * 4
  for (let y = y0; y < y1; y++) {
    let p0 = (y * 2) * rowStride
    let p1 = p0 + rowStride
    let dst = y * half * 4
    for (let x = 0; x < half; x++, p0 += 8, p1 += 8, dst += 4) {
      to[dst]     = (from[p0]     + from[p0 + 4] + from[p1]     + from[p1 + 4] + 2) >> 2
      to[dst + 1] = (from[p0 + 1] + from[p0 + 5] + from[p1 + 1] + from[p1 + 5] + 2) >> 2
      to[dst + 2] = (from[p0 + 2] + from[p0 + 6] + from[p1 + 2] + from[p1 + 6] + 2) >> 2
      to[dst + 3] = (from[p0 + 3] + from[p0 + 7] + from[p1 + 3] + from[p1 + 7] + 2) >> 2
    }
  }
}

/** Box-filtered mip chain of a square RGBA8 mask, level 0 first. */
function maskMips(pixels: Uint8Array<ArrayBuffer>, side: number) {
  const levels = [pixels]
  for (let size = side; size > 1; size >>= 1) {
    const from = levels[levels.length - 1], half = size >> 1, to = new Uint8Array(half * half * 4)
    maskMipRows(from, to, size, 0, half)
    levels.push(to)
  }
  return levels
}
/** The mask's mip chain from the first level no larger than `maxSide`: a 2048 mask on a phone starts at its 1024. */
export function surfaceMaskLevels(pixels: Uint8Array<ArrayBuffer>, side: number, maxSide: number) {
  const levels = maskMips(pixels, side)
  let first = 0
  while ((side >> first) > maxSide && first < levels.length - 1) first++
  for (let i = 0; i < first; i++) {
    if (levels[i] !== pixels) releaseBuffer(levels[i].buffer)
  }
  return { side: side >> first, levels: levels.slice(first) }
}

const MASK_MIP_ROW_CHUNK = 128

async function surfaceMaskLevelsPaced(
  pixels: Uint8Array<ArrayBuffer>,
  side: number,
  maxSide: number,
  checkLive: () => void,
) {
  const levels: Uint8Array<ArrayBuffer>[] = [pixels]
  try {
    for (let size = side; size > 1; size >>= 1) {
      const from = levels[levels.length - 1], half = size >> 1
      const to = new Uint8Array(half * half * 4)
      levels.push(to)
      if (half <= MASK_MIP_ROW_CHUNK) {
        await scheduleHeroSlice(() => { checkLive(); maskMipRows(from, to, size, 0, half) })
      } else {
        for (let y0 = 0; y0 < half; y0 += MASK_MIP_ROW_CHUNK) {
          const y1 = Math.min(half, y0 + MASK_MIP_ROW_CHUNK)
          await scheduleHeroSlice(() => { checkLive(); maskMipRows(from, to, size, y0, y1) })
        }
      }
    }
    let first = 0
    while ((side >> first) > maxSide && first < levels.length - 1) first++
    for (let i = 0; i < first; i++) {
      if (levels[i] !== pixels) releaseBuffer(levels[i].buffer)
    }
    return { side: side >> first, levels: levels.slice(first) }
  } catch (err) {
    for (let i = 1; i < levels.length; i++) releaseBuffer(levels[i].buffer)
    throw err
  }
}
/**
 * Fetches, verifies and decodes a hero surface mask. Any failure but an abort warns once and returns null: the skin
 * then draws its coarse paint/trim layers, as an older bake without a mask does, instead of failing as a whole.
 */
/** How a hero's files are read: `fetch`, or stored.ts's `fetchStored` for a release's cars (#1113). */
export async function loadSurfaceMask(get: HeroGet, mask: HeroSurfaceMaskDescriptor, signal: AbortSignal,
    decode: (payload: ArrayBuffer, side: number) => Promise<Uint8Array<ArrayBuffer>> = decodeSurfaceMask): Promise<Uint8Array<ArrayBuffer> | null> {
  let payload: ArrayBuffer | null = null
  try {
    payload = await fetchVerified(get, mask.url, mask.byteLength, mask.sha256, signal, 'Hero surface mask')
    return await decode(payload, mask.side)
  } catch (error) {
    if (!signal.aborted) console.warn(`Hero surface mask unavailable, drawing coarse paint and trim: ${error instanceof Error ? error.message : String(error)}`)
    return null
  } finally {
    if (payload) releaseBuffer(payload)
  }
}
/** Decode the PNG mask without premultiplying or colour-converting it; its alpha is 0 or 255 only. */
export async function decodeSurfaceMask(payload: ArrayBuffer, side: number, maxSide = surfaceMaskSide): Promise<Uint8Array<ArrayBuffer>> {
  const cap = DEVICE === 'phone' ? Math.min(maxSide, PHONE_SURFACE_MASK_SIDE) : maxSide
  const targetSide = Math.min(side, cap)
  const blob = new Blob([payload], { type: 'image/png' })
  let image: ImageBitmap
  if (targetSide < side) {
    try {
      image = await createImageBitmap(blob, {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
        resizeWidth: targetSide,
        resizeHeight: targetSide,
        resizeQuality: 'medium',
      })
    } catch {
      image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
    }
  } else {
    image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
  }
  try {
    const validNative = image.width === side && image.height === side
    const validResized = targetSide < side && image.width === targetSide && image.height === targetSide
    if (!validNative && !validResized) throw new Error('Hero surface mask size mismatch')
    return await scheduleHeroSlice(() => {
      const canvas = new OffscreenCanvas(targetSide, targetSide)
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('Hero surface mask cannot be decoded')
      context.drawImage(image, 0, 0, targetSide, targetSide)
      return new Uint8Array(context.getImageData(0, 0, targetSide, targetSide).data.buffer)
    })
  } finally {
    image.close()
  }
}
async function fetchVerified(get: HeroGet, url: string, byteLength: number, sha256: string, signal: AbortSignal, what: string) {
  const response = await get(url, { signal })
  if (!response.ok) throw new Error(`${what} fetch failed (${response.status})`)
  const payload = await response.arrayBuffer()
  if (payload.byteLength !== byteLength) throw new Error(`${what} byte length mismatch`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  if (Array.from(digest, v => v.toString(16).padStart(2, '0')).join('') !== sha256) throw new Error(`${what} SHA-256 mismatch`)
  return payload
}
interface PreparedAsset {
  readonly mesh: MeshData
  readonly draws: readonly DrawRange[]
  readonly rects: Float32Array<ArrayBuffer>
  readonly vertices: Uint8Array<ArrayBuffer>
  readonly atlasMips: Uint8Array<ArrayBuffer>[]
  readonly maskData: { side: number; levels: Uint8Array<ArrayBuffer>[] } | null
  readonly backing: Uint8Array<ArrayBuffer>
  readonly solidMask: Uint8Array<ArrayBuffer>
  readonly size: V3
  readonly gridSize: V3
  readonly gridPer: number
  readonly gridOrigin: V3
}

/** Number of active 3D baseline textures on `device` — always 0 under coarse-core architecture (#1141). */
export function heroBaselineTextureCount(_device: GPUDevice): number {
  return 0
}

/**
 * Paces hero archetype CPU prep/uploads across animation frames so encountering several mesh cars while driving
 * stays within a small main-thread slice budget (`HERO_SLICE_BUDGET_MS`). Tiny meshes (< 4 ms) finish in one frame.
 */
const HERO_SLICE_BUDGET_MS = 4
let heroUploadChain: Promise<void> = Promise.resolve()
let heroSliceSpentMs = 0
let heroSliceFrameAt = -1e9
function scheduleHeroSlice<T>(fn: () => T): Promise<T> {
  const next = heroUploadChain.then(async () => {
    const now = performance.now()
    if (now - heroSliceFrameAt >= 14) {
      heroSliceSpentMs = 0
      heroSliceFrameAt = now
    } else if (heroSliceSpentMs >= HERO_SLICE_BUDGET_MS) {
      await new Promise<void>((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0)))
      heroSliceSpentMs = 0
      heroSliceFrameAt = performance.now()
    }
    const t0 = performance.now()
    try {
      return fn()
    } finally {
      heroSliceSpentMs += Math.max(0, performance.now() - t0)
    }
  })
  heroUploadChain = next.then(() => undefined, () => undefined)
  return next
}

async function prepareAssetPaced(
  device: GPUDevice,
  payload: ArrayBuffer,
  input: HeroAssetInput,
  mask: Uint8Array<ArrayBuffer> | null,
  checkLive: () => void,
): Promise<PreparedAsset> {
  const { baseline, charts = [] } = input
  const gridSize: V3 = [baseline.size[0], baseline.size[1], baseline.size[2]]
  const restSize: V3 = baseline.restSize ? [baseline.restSize[0], baseline.restSize[1], baseline.restSize[2]] : [...gridSize]
  const gridPer = baseline.per ?? (baseline.restSize ? restSize[0] / Math.max(1, gridSize[0]) : 1)
  const gridOrigin: V3 = baseline.origin ? [baseline.origin[0], baseline.origin[1], baseline.origin[2]] : [0, 0, 0]
  const step1 = await scheduleHeroSlice(() => {
    checkLive()
    const rawMesh = decodeMesh(payload)
    if (extent(device, gridSize) !== baseline.kinds.length) throw new RangeError('Invalid hero baseline grid')
    const { draws, rects } = resolveDrawCharts(rawMesh, charts)
    const backing = heroBaselineOccupancy(baseline)
    // Mark only non-glass solid cells (`(kind & 15) !== 11`) for crater rim detection so shattering a window never paints soot around paint/trim (#1141).
    const solidMask = new Uint8Array(baseline.kinds.length)
    for (let i = 0; i < baseline.kinds.length; i++) {
      const k = baseline.kinds[i]
      if (k !== 0 && (k & 15) !== 11) solidMask[i] = 1
    }
    // Copy only compact vertices + indices out of the raw HMS1 payload so the raw HMS1 `ArrayBuffer` (including
    // `atlas` bytes) is NOT pinned in JS heap after GPU upload (every CPU consumer only reads vertices/indices/ranges, #544).
    const mesh: MeshData = {
      vertices: rawMesh.vertices.slice(),
      indices: rawMesh.indices.slice(),
      atlas: new Uint8Array(0),
      atlasSide: rawMesh.atlasSide,
      ranges: rawMesh.ranges,
      hasEngineBay: rawMesh.hasEngineBay,
      hasAlbedoAtlas: rawMesh.hasAlbedoAtlas,
    }
    return { mesh, rawAtlas: rawMesh.atlas, draws, rects, backing, solidMask }
  })
  let vertices: Uint8Array<ArrayBuffer> | null = null
  let maskData: { side: number; levels: Uint8Array<ArrayBuffer>[] } | null = null
  let atlasMips: Uint8Array<ArrayBuffer>[] | null = null
  try {
    // The crash rig and windscreen frit bounds are found here, a slice of their own, not in the first frame (#958, #1137).
    await scheduleHeroSlice(() => {
      checkLive()
      crashRigOf(step1.mesh)
      windscreenFritOf(step1.mesh, restSize, false, false)
    })
    const occluded = await vertexOcclusionPaced(step1.mesh.vertices, step1.backing, gridSize, gridPer, gridOrigin, checkLive)
    vertices = occluded
    // `encodeBackingDepth` mutates `occluded` in place and returns the same `Uint8Array`; keep its buffer intact
    // until `releasePreparedStaging` runs right after `uploadPreparedAsset` (#544).
    vertices = await scheduleHeroSlice(() => {
      checkLive()
      attachDriverGlass(step1.mesh, restSize, occluded)
      return encodeBackingDepth(occluded, step1.backing, gridSize, gridPer, gridOrigin)
    })
    const maskSide = mask ? Math.round(Math.sqrt(mask.byteLength / 4)) : 0
    if (mask && input.surfaceMask && maskSide > 0) {
      const res = await surfaceMaskLevelsPaced(mask, maskSide, input.streetMask ? 512 : surfaceMaskSide, checkLive)
      if (!res.levels.includes(mask)) releaseBuffer(mask.buffer)
      maskData = res
    } else {
      maskData = null
    }
    if (mask && !maskData) releaseBuffer(mask.buffer)
    atlasMips = await scheduleHeroSlice(() => {
      checkLive()
      const totalMips = Math.log2(step1.mesh.atlasSide) + 1
      const levels: Uint8Array<ArrayBuffer>[] = []
      let mip = step1.rawAtlas
      for (let level = 0; level < totalMips; level++) {
        const side = step1.mesh.atlasSide >> level
        levels.push(mip)
        if (side > 1) mip = atlasMip(mip, side, step1.mesh.hasAlbedoAtlas)
      }
      return levels
    })
    return {
      mesh: step1.mesh, draws: step1.draws, rects: step1.rects, vertices,
      atlasMips, maskData, backing: step1.backing, solidMask: step1.solidMask, size: restSize, gridSize, gridPer, gridOrigin,
    }
  } catch (err) {
    if (vertices) releaseBuffer(vertices.buffer)
    if (atlasMips) for (const level of atlasMips) releaseBuffer(level.buffer)
    if (maskData) for (const level of maskData.levels) releaseBuffer(level.buffer)
    releaseBuffer(step1.mesh.vertices.buffer)
    releaseBuffer(step1.mesh.indices.buffer)
    releaseBuffer(step1.rects.buffer)
    releaseBuffer(step1.solidMask.buffer)
    throw err
  }
}

function releasePreparedStaging(prep: PreparedAsset) {
  releaseBuffer(prep.vertices.buffer)
  for (const level of prep.atlasMips) releaseBuffer(level.buffer)
  if (prep.maskData) {
    for (const level of prep.maskData.levels) releaseBuffer(level.buffer)
  }
}

function uploadPreparedAsset(device: GPUDevice, prep: PreparedAsset): Asset {
  const { mesh, draws, rects, vertices, atlasMips, maskData, backing, solidMask, size, gridSize, gridPer, gridOrigin } = prep
  if (vertices.byteLength === 0 || vertices.byteLength !== mesh.vertices.byteLength) {
    throw new Error(`HMS1 vertex staging buffer invalid (${vertices.byteLength} vs ${mesh.vertices.byteLength} B)`)
  }
  if (mesh.indices.byteLength === 0 || (mesh.indices.byteLength & 1) !== 0) {
    throw new Error(`HMS1 index buffer invalid (${mesh.indices.byteLength} B)`)
  }
  const indexCount = draws.reduce((sum, r) => sum + r.count, 0)
  if (indexCount === 0 || indexCount * 2 > mesh.indices.byteLength) {
    throw new Error(`HMS1 index range count invalid (${indexCount} vs ${mesh.indices.byteLength} B)`)
  }
  const vertex = uploadBuffer(device, 'hero-vertices', vertices, GPUBufferUsage.VERTEX)
  const index = uploadBuffer(device, 'hero-indices', mesh.indices, GPUBufferUsage.INDEX)
  const chart = uploadBuffer(device, 'hero-charts', rects, GPUBufferUsage.VERTEX)
  const compressor = getTextureCompressor(device)
  const atlasSpec = { ...compressor.choose(mesh.atlasSide, mesh.atlasSide, false, 'detail'), mipLevelCount: atlasMips.length }
  const atlas = device.createTexture({ label: 'hero-atlas', size: [atlasSpec.width, atlasSpec.height], mipLevelCount: atlasSpec.mipLevelCount,
    format: atlasSpec.format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  compressor.encodeRawLevels(atlasMips, atlas, atlasSpec)
  const mipBytes = compressedMipChainBytes(atlasSpec)
  let surfaceMask: GPUTexture | null = null, maskBytes = 0
  if (maskData) {
    // Keep semantic surface mask uncompressed `rgba8unorm` so gutter alpha == 0 stays exact (shaders divide by alpha > 0.001, #1613).
    const { side, levels } = maskData
    surfaceMask = device.createTexture({ label: 'hero-surface-mask', size: [side, side], mipLevelCount: levels.length,
      format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    for (let i = 0; i < levels.length; i++) {
      const sz = side >> i
      device.queue.writeTexture({ texture: surfaceMask, mipLevel: i }, levels[i], { bytesPerRow: sz * 4 }, [sz, sz])
      maskBytes += levels[i].byteLength
    }
  }
  if (atlasSpec.compressed) compressor.trim()
  const bytes = { vertices: vertex.size, indices: index.size, atlas: mipBytes, charts: chart.size, baseline: 0, surfaceMask: maskBytes }
  return { mesh, draws, vertex, index, indexCount, chart, rects, atlas, surfaceMask, backing, solidMask, size, gridSize, gridPer, gridOrigin,
    bytes: { ...bytes, total: bytes.vertices + bytes.indices + bytes.atlas + bytes.charts + bytes.baseline + bytes.surfaceMask } }
}

export function destroyAsset(asset: Asset) {
  asset.vertex.destroy()
  asset.index.destroy()
  asset.chart.destroy()
  asset.vertexCharts?.destroy()
  asset.atlas.destroy()
  asset.surfaceMask?.destroy()
  releaseBuffer(asset.mesh.vertices.buffer)
  releaseBuffer(asset.mesh.indices.buffer)
  releaseBuffer(asset.rects.buffer)
  releaseBuffer(asset.backing.buffer)
  releaseBuffer(asset.solidMask.buffer)
}

interface CacheEntry {
  readonly abort: AbortController
  readonly loaded: Promise<Asset>
  readonly hasSurfaceMask: boolean
  refs: number
  asset?: Asset
}
export const deviceAssets = new WeakMap<GPUDevice, Map<string, CacheEntry>>()

/** Serializes phone HMS1 fetch + mask decode + GPU upload so concurrent car loads never stack 30-50 MB in `jsPageBacking` (#544). */
let phoneHeroLoadChain: Promise<void> = Promise.resolve()
function withPhoneHeroLoadSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (DEVICE !== 'phone') return fn()
  const prev = phoneHeroLoadChain
  let release!: () => void
  phoneHeroLoadChain = new Promise<void>((r) => { release = r })
  return prev.then(async () => {
    try {
      if (signal.aborted) throw new Error('HMS1 load superseded')
      return await fn()
    } finally {
      release()
    }
  })
}

export function cacheFor(device: GPUDevice) {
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

export function acquire(device: GPUDevice, input: HeroAssetInput, get: HeroGet) {
  const { descriptor } = input
  if (descriptor.version !== 1 || !/^[a-f0-9]{64}$/.test(descriptor.sha256)
      || !Number.isSafeInteger(descriptor.byteLength) || descriptor.byteLength < 32 || descriptor.byteLength > MAX_HMS_BYTES) {
    throw new Error('Invalid HMS1 descriptor')
  }
  const { surfaceMask } = input
  if (surfaceMask !== undefined && (!/^[a-f0-9]{64}$/.test(surfaceMask.sha256) || !Number.isSafeInteger(surfaceMask.byteLength)
      || surfaceMask.byteLength < 1 || surfaceMask.byteLength > MAX_SURFACE_MASK_BYTES
      || !Number.isSafeInteger(surfaceMask.side) || surfaceMask.side < 1 || surfaceMask.side > MAX_SURFACE_MASK_SIDE)) {
    throw new Error('Invalid hero surface mask descriptor')
  }
  // The same HMS1 with and without its mask are different GPU assets.
  const maskInput = surfaceMaskOn ? surfaceMask : undefined
  // Eight 512² mip chains cost the same as two 1024² chains. Keep the player
  // asset distinct so loading a parked model first cannot lower the player's detail.
  const streetMask = maskInput && input.streetMask && maskInput.side > 512
  const cache = cacheFor(device), key = maskInput ? `${descriptor.sha256}:${maskInput.sha256}${streetMask ? ':street' : ''}` : descriptor.sha256
  let entry = cache.get(key)
  if (!entry) {
    const abort = new AbortController()
    const created: CacheEntry = { abort, hasSurfaceMask: Boolean(maskInput), refs: 0, loaded: Promise.resolve().then(() => withPhoneHeroLoadSlot(abort.signal, async () => {
      // Entry identity is the generation tag. An abandoned fetch can never publish to a replacement.
      const checkLive = () => {
        if (cache.get(key) !== created || abort.signal.aborted) throw new Error('HMS1 load superseded')
      }
      checkLive()
      const [payload, mask] = await Promise.all([
        fetchVerified(get, descriptor.url, descriptor.byteLength, descriptor.sha256, abort.signal, 'HMS1'),
        maskInput ? loadSurfaceMask(get, maskInput, abort.signal,
          streetMask ? (bytes, side) => decodeSurfaceMask(bytes, side, 512) : undefined) : null,
      ])
      checkLive()
      // Pace decode/prep/upload across frame-budgeted slices so newly encountered mesh cars never stall one frame.
      let prep: PreparedAsset | null = null
      try {
        prep = await prepareAssetPaced(device, payload, input, mask, checkLive)
        const readyPrep = prep
        const { asset, failure, scopePromises } = await scheduleHeroSlice(() => {
          checkLive()
          device.pushErrorScope('out-of-memory')
          device.pushErrorScope('validation')
          let uploaded: Asset | undefined
          let err: unknown
          try {
            uploaded = uploadPreparedAsset(device, readyPrep)
          } catch (error) {
            err = error
          } finally {
            // Release all CPU-only staging buffers (`vertices`, `atlasMips`, `maskData`, raw HMS1 `payload`) right after GPU upload (#544).
            releasePreparedStaging(readyPrep)
            releaseBuffer(payload)
          }
          // Pop both scopes synchronously before any await so concurrent uploads cannot nest them.
          return { asset: uploaded, failure: err, scopePromises: [device.popErrorScope(), device.popErrorScope()] as const }
        })
        const errors = (await Promise.all(scopePromises)).filter(e => e !== null)
        if (!asset) throw failure
        if (errors.length || cache.get(key) !== created || abort.signal.aborted) {
          destroyAsset(asset)
          throw new Error(errors.length ? errors.map(e => e.message).join(', ') : 'HMS1 upload superseded')
        }
        created.asset = asset
        return asset
      } catch (err) {
        if (prep) releasePreparedStaging(prep)
        releaseBuffer(payload)
        if (mask) releaseBuffer(mask.buffer)
        throw err
      }
    })) }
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

// EPFL RGL dual-lobe GGX automotive material catalog (tools/hms1/results/oem.wgsl, 48-byte packed stride).
