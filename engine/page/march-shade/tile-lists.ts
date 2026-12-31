// Disjoint 16x16 shade-class tile lists and DrawIndirectParameters layout (WS1 slice S5, #2646, #2855).
// Six disjoint buckets (0..5): pure sky (1), pure ground (2), pure wall or wall+surveyed (3), pure soft (4),
// pure surveyed wall (5, incl. single-hit opaque glass), and fallback monolith (0) for tiles holding water,
// multi-pane glass, or any other multi-class mix. Every in-bounds 16x16 tile lands in exactly one bucket.
import {
  CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, shadeClassOf,
} from './shade-class.ts'

/** Tile-only pixel class tag for single-hit surveyed walls (`0x20000000u`, `!hasPane`, wall/window materials `>= 7 && != 13`). */
export const TILE_CLASS_SURVEYED = 6

/** Full-resolution pixel width and height of one shading tile (matches one 8x8 half-res cs_refl_classify workgroup). */
export const SHADE_TILE_SIZE = 16

/** Maximum tile columns supported by the 10-bit `tx0`/`spanLen-1` span packing (1024 x 16 = 16,384 px wide). */
export const SHADE_TILE_MAX_COLS = 1024

/** Maximum tile rows supported by the single-workgroup `cs_shade_tile_spans` (256 rows x 16 px = 4,096 px tall). */
export const SHADE_TILE_SPAN_MAX_ROWS = 256

/** Six disjoint buckets: 0 = fallback (CLASS_ALL), 1 = sky, 2 = ground, 3 = wall (incl. wall+surveyed), 4 = soft, 5 = surveyed. */
export const SHADE_TILE_BUCKETS = 6
export const SHADE_TILE_BUCKET_NAMES = ['fallback', 'sky', 'ground', 'wall', 'soft', 'surveyed'] as const
export const SHADE_TILE_BUCKET_SURVEYED = 5

/** Two triangles (6 vertices) per instanced 16x16 tile quad in `drawIndirect`. */
export const SHADE_TILE_DRAW_VERTICES = 6

/** Four u32 words per WebGPU `DrawIndirectParameters` record: { vertexCount, instanceCount, firstVertex, firstInstance }. */
export const SHADE_TILE_ARGS_STRIDE_U32 = 4

/** Byte stride of one `DrawIndirectParameters` record in `tileArgsBuf` (4 x 4 = 16 bytes). */
export const SHADE_TILE_ARGS_STRIDE_BYTES = SHADE_TILE_ARGS_STRIDE_U32 * 4

/** Byte size of the 6-bucket `drawIndirect` argument buffer (6 x 16 = 96 bytes). */
export const SHADE_TILE_ARGS_BYTES = SHADE_TILE_BUCKETS * SHADE_TILE_ARGS_STRIDE_BYTES

/** Initial words copied into `tileArgsBuf` before `cs_refl_classify` each frame: vertexCount = 6, instanceCount = 0. */
export const SHADE_TILE_ARGS_RESET = new Uint32Array([
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
])

/** The `engine.off` name (`march.ablate`) that turns 16x16 tile-list emission off in `cs_surface` for a paired A/B. */
export const SHADE_TILE_LISTS_OFF = 'tileListsOff'

/** The `engine.off` name (`march.ablate`) that forces full-screen monolith shading instead of 5-bucket tiled class drawing (#2646, slice S7b). */
export const SHADE_CLASS_OFF = 'classShade'

/** Diagnostic override: `?tile_lists=0` disables 16x16 shade-class tile-list emission in `cs_surface`. */
export const tileListsAsked = (search: string): boolean => new URLSearchParams(search).get('tile_lists') !== '0'

/** Tile grid `[tilesX, tilesY]` covering a full-resolution `width x height` viewport in 16x16 tiles. */
export function shadeTileGrid(width: number, height: number): [number, number] {
  return [
    Math.ceil(Math.max(1, width) / SHADE_TILE_SIZE),
    Math.ceil(Math.max(1, height) / SHADE_TILE_SIZE),
  ]
}

/**
 * Packs one horizontal tile span `[tx0 .. tx0 + spanLen)` on tile row `ty` into one u32 word:
 *   bits  0..9  : `tx0` (`0..1023`, up to 16,384 px wide)
 *   bits 10..19 : `spanLen - 1` (`0..1023`, span length `1..1024` tiles)
 *   bits 20..29 : `ty` (`0..1023`; `cs_shade_tile_spans` takes no more than `SHADE_TILE_SPAN_MAX_ROWS`)
 *   bits 30..31 : which pipeline set draws it (`SHADE_TILE_LAMP_*`, 0 from this function)
 */
export function packShadeTileSpan(tx0: number, spanLen: number, ty: number): number {
  return ((tx0 & 0x3ff) | (((Math.max(1, spanLen) - 1) & 0x3ff) << 10) | ((ty & 0x3ff) << 20)) >>> 0
}

/** Unpacks one packed horizontal tile span word back into `[tx0, spanLen, ty]`. */
export function unpackShadeTileSpan(packed: number): [number, number, number] {
  return [packed & 0x3ff, ((packed >>> 10) & 0x3ff) + 1, (packed >>> 20) & 0x3ff]
}

/**
 * Bits 30..31 of a span (#2855). By day, with only a shop's lamps to need the night set, `lamp-tiles.ts` sends each span to
 * one of the two sets, and `vsTile` of the other puts it off the screen. On every other frame a span is marked for neither.
 */
export const SHADE_TILE_LAMP_SHIFT = 30
export const SHADE_TILE_LAMP_ANY = 0
export const SHADE_TILE_LAMP_UNLIT = 1
export const SHADE_TILE_LAMP_LIT = 2

/** Whether the class pipelines of the day (`night` false) or the night set draw a packed span: `vsTile`'s own test. */
export function shadeTileSpanDrawnBy(packed: number, night: boolean): boolean {
  const set = packed >>> SHADE_TILE_LAMP_SHIFT
  return set === SHADE_TILE_LAMP_ANY || set === (night ? SHADE_TILE_LAMP_LIT : SHADE_TILE_LAMP_UNLIT)
}

export interface ShadeTileNdcQuad {
  /** Pixel-space bounds `[x0, y0, x1, y1]` clamped to `[0, width] x [0, height]`. */
  readonly px: readonly [number, number, number, number]
  /** WebGPU NDC bounds `[ndcX0, ndcY0, ndcX1, ndcY1]` where `y = +1` is top (`fb.y = 0`). */
  readonly ndc: readonly [number, number, number, number]
  /** Six quad vertices `(x, y, z, w)` matching `vsTile` (`vid = 0..5`) in f32 precision. */
  readonly vertices: readonly (readonly [number, number, number, number])[]
}

/**
 * Pure f32 CPU mirror of `vsTile` in `march-shade/finish.ts` (WS1 slice S7b, #2646).
 * Returns the exact NDC quad and 6-vertex triangle-list positions for horizontal tile span `[tx0 .. tx0 + spanLen)`
 * on row `ty` of a `width x height` render target, matching WebGPU's top-left viewport convention (`ndcY = +1` at `y = 0`).
 */
export function shadeTileSpanNdcQuad(tx0: number, spanLen: number, ty: number, width: number, height: number): ShadeTileNdcQuad | null {
  const w = Math.fround(width), h = Math.fround(height)
  if (!(w > 0 && h > 0 && spanLen >= 1)) return null
  const startCol = tx0 >>> 0
  const endCol = (startCol + (spanLen >>> 0)) >>> 0
  const x0 = Math.fround(startCol * SHADE_TILE_SIZE)
  const y0 = Math.fround((ty >>> 0) * SHADE_TILE_SIZE)
  const x1 = Math.fround(Math.min(Math.fround(endCol * SHADE_TILE_SIZE), w))
  const y1 = Math.fround(Math.min(Math.fround(y0 + SHADE_TILE_SIZE), h))
  if (!(x1 > x0 && y1 > y0)) return null
  const ndcX0 = Math.fround(Math.fround(Math.fround(x0 / w) * 2) - 1)
  const ndcX1 = Math.fround(Math.fround(Math.fround(x1 / w) * 2) - 1)
  const ndcY0 = Math.fround(1 - Math.fround(Math.fround(y0 / h) * 2))
  const ndcY1 = Math.fround(1 - Math.fround(Math.fround(y1 / h) * 2))
  const vertices: [number, number, number, number][] = []
  for (let vid = 0; vid < SHADE_TILE_DRAW_VERTICES; vid++) {
    const isRight = vid === 1 || vid === 4 || vid === 5
    const isBottom = vid === 2 || vid === 3 || vid === 5
    vertices.push([isRight ? ndcX1 : ndcX0, isBottom ? ndcY1 : ndcY0, 0.5, 1.0])
  }
  return { px: [x0, y0, x1, y1], ndc: [ndcX0, ndcY0, ndcX1, ndcY1], vertices }
}

/** Single-tile convenience wrapper (`spanLen = 1`) around `shadeTileSpanNdcQuad`. */
export function shadeTileNdcQuad(tileX: number, tileY: number, width: number, height: number): ShadeTileNdcQuad | null {
  return shadeTileSpanNdcQuad(tileX, 1, tileY, width, height)
}

/**
 * Pure f32 CPU mirror of one `vsTile(vid, iid)` invocation reading packed horizontal spans from `tileLists` with
 * stride `Math.floor(tileLists.length / SHADE_TILE_BUCKETS)`. Out-of-range lookups return offscreen `(2, 2, 0.5, 1)`.
 */
export function shadeTileVertexNdc(
  vid: number,
  iid: number,
  tileLists: Uint32Array,
  bucket: number,
  width: number,
  height: number,
): readonly [number, number, number, number] {
  const bucketStride = Math.floor(tileLists.length / SHADE_TILE_BUCKETS)
  const safeBucket = bucket >= SHADE_TILE_BUCKETS ? CLASS_ALL : bucket
  const idx = safeBucket * bucketStride + iid
  if (!(bucketStride > 0 && idx >= 0 && idx < tileLists.length)) return [2, 2, 0.5, 1]
  const [tx0, spanLen, ty] = unpackShadeTileSpan(tileLists[idx]!)
  const quad = shadeTileSpanNdcQuad(tx0, spanLen, ty, width, height)
  return quad?.vertices[vid] ?? [2, 2, 0.5, 1]
}

const WALL_SURVEYED_MASK = (1 << CLASS_WALL) | (1 << TILE_CLASS_SURVEYED)

/**
 * Tile-level pixel class (`1..6`):
 * - promotes upright single-hit surveyed wall pixels (`0x20000000u`, `!hasPane`, `face !== 3`, `stuff >= 7 && != 13`) to `TILE_CLASS_SURVEYED` (6),
 * - routes single-hit water (`stuff === 5`) and non-surveyed single-hit glass (`stuff === 11`) into `CLASS_WALL` (3) so
 *   skylines over Bay water and single-hit windows escape the fallback monolith (`b0`) with exact parity (#2855).
 */
export function shadeTileClassOf(packed: number, hitT: number, hasPane: boolean): number {
  const stuff = packed & 15
  const face = (packed >>> 20) & 7
  const hit = ((packed >>> 23) & 1) !== 0 && hitT >= 0
  if (!hasPane && hit) {
    if ((packed & 0x20000000) !== 0 && face !== 3 && stuff >= 7 && stuff !== 13) return TILE_CLASS_SURVEYED
    if (stuff === 5 || stuff === 11) return CLASS_WALL
  }
  return shadeClassOf(packed, hitT, hasPane)
}

/**
 * Maps a 6-bit tile class mask (`1 << c` for each class `c` in `1..6` seen in the 16x16 tile) to its unique disjoint
 * bucket `0..5`. Pure sky/ground/soft land in `1/2/4`, pure surveyed wall lands in `5`, pure wall or `wall+surveyed`
 * lands in `3`, and water/multi-pane/other mixed tiles land in `0` (monolith).
 */
export function shadeTileBucketOfMask(tileMask: number): number {
  if (tileMask === (1 << CLASS_SKY)) return CLASS_SKY
  const solid = tileMask & ~(1 << CLASS_SKY)
  if (solid === (1 << CLASS_GROUND)) return CLASS_GROUND
  if (solid === (1 << TILE_CLASS_SURVEYED)) return SHADE_TILE_BUCKET_SURVEYED
  if (solid !== 0 && (solid & ~WALL_SURVEYED_MASK) === 0) return CLASS_WALL
  if (solid === (1 << CLASS_SOFT)) return CLASS_SOFT
  return CLASS_ALL
}

/** Needs `SHADE_CLASS_WGSL` ahead of it. Single-exit helpers matching the TypeScript functions above. */
export const SHADE_TILE_BUCKET_WGSL = /* wgsl */ `
const SHADE_TILE_BUCKETS = ${SHADE_TILE_BUCKETS}u;
const SHADE_TILE_DRAW_VERTICES = ${SHADE_TILE_DRAW_VERTICES}u;
const SHADE_TILE_MAX_COLS = ${SHADE_TILE_MAX_COLS}u;
const SHADE_TILE_SPAN_MAX_ROWS = ${SHADE_TILE_SPAN_MAX_ROWS}u;
const TILE_CLASS_SURVEYED = ${TILE_CLASS_SURVEYED}u;
const SHADE_TILE_BUCKET_SURVEYED = ${SHADE_TILE_BUCKET_SURVEYED}u;
const WALL_SURVEYED_MASK = (1u << CLASS_WALL) | (1u << TILE_CLASS_SURVEYED);
fn shadeTileClassOf(packed: u32, hitT: f32, hasPane: bool) -> u32 {
  let base = shadeClassOf(packed, hitT, hasPane);
  let stuff = packed & 15u;
  let face = (packed >> 20u) & 7u;
  let singleHit = !hasPane && ((packed >> 23u) & 1u) != 0u && hitT >= 0.0;
  let isSurveyed = singleHit && (packed & 0x20000000u) != 0u && face != 3u && stuff >= 7u && stuff != 13u;
  let isWallAux = singleHit && (stuff == 5u || stuff == 11u);
  return select(select(base, CLASS_WALL, isWallAux), TILE_CLASS_SURVEYED, isSurveyed);
}
fn shadeTileBucketOfMask(tileMask: u32) -> u32 {
  var bucket = CLASS_ALL;
  let solid = tileMask & ~(1u << CLASS_SKY);
  if (tileMask == (1u << CLASS_SKY)) { bucket = CLASS_SKY; }
  else if (solid == (1u << CLASS_GROUND)) { bucket = CLASS_GROUND; }
  else if (solid == (1u << TILE_CLASS_SURVEYED)) { bucket = SHADE_TILE_BUCKET_SURVEYED; }
  else if (solid != 0u && (solid & ~WALL_SURVEYED_MASK) == 0u) { bucket = CLASS_WALL; }
  else if (solid == (1u << CLASS_SOFT)) { bucket = CLASS_SOFT; }
  return bucket;
}
fn packShadeTileSpan(tx0: u32, spanLen: u32, ty: u32) -> u32 {
  return (tx0 & 1023u) | (((spanLen - 1u) & 1023u) << 10u) | ((ty & 1023u) << 20u);
}
`

export interface ShadeTileClassification {
  readonly grid: readonly [number, number]
  readonly maxTiles: number
  /** Linear `cols * rows` tile-bucket grid (`0..5`, row-major) matching GPU `tileGridRW`. */
  readonly tileGrid: Uint32Array
  /** Per-bucket coalesced horizontal span counts `[fallback, sky, ground, wall, soft, surveyed]` matching `tileArgsBuf.instanceCount`. */
  readonly counts: readonly [number, number, number, number, number, number]
  /** Per-bucket raw 16x16 tile counts `[fallback, sky, ground, wall, soft, surveyed]`. */
  readonly tileCounts: readonly [number, number, number, number, number, number]
  /** Sum of coalesced spans across all 6 buckets (`<= totalTiles`). */
  readonly totalSpans: number
  /** Total in-bounds 16x16 tiles (`grid[0] * grid[1]`). */
  readonly totalTiles: number
  /** 24-word `DrawIndirectParameters[6]` buffer matching GPU `tileArgsBuf`. */
  readonly args: Uint32Array
  /** Flat `6 * maxTiles` scanline-ordered packed horizontal span buffer matching GPU `tileListsBuf`. */
  readonly lists: Uint32Array
}

/**
 * Pure CPU reference mirror of `cs_shade_tile_spans` (#2646, slice S7b):
 * Coalesces maximal contiguous same-bucket horizontal tile runs in strict top-to-bottom, left-to-right scanline order
 * across `cols x rows` from `tileGrid`, writing packed spans into `6 * stride` words and `DrawIndirectParameters[6]`.
 */
export function coalesceShadeTileSpans(
  tileGrid: Uint32Array,
  cols: number,
  rows: number,
  stride = cols * rows,
): ShadeTileClassification {
  if (!(cols > 0 && rows > 0) || tileGrid.length < cols * rows) {
    throw new RangeError(`tileGrid length ${tileGrid.length} is smaller than ${cols} x ${rows}`)
  }
  const maxTiles = Math.max(stride, cols * rows)
  const counts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  const tileCounts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  const args = new Uint32Array(SHADE_TILE_ARGS_RESET)
  const lists = new Uint32Array(SHADE_TILE_BUCKETS * maxTiles)

  for (let ty = 0; ty < rows; ty++) {
    const rowBase = ty * cols
    let tx = 0
    while (tx < cols) {
      const tx0 = tx
      const raw = tileGrid[rowBase + tx]!
      const bucket = raw < SHADE_TILE_BUCKETS ? raw : CLASS_ALL
      tx++
      while (tx < cols) {
        const nextRaw = tileGrid[rowBase + tx]!
        const nextBucket = nextRaw < SHADE_TILE_BUCKETS ? nextRaw : CLASS_ALL
        if (nextBucket !== bucket) break
        tx++
      }
      const spanLen = tx - tx0
      tileCounts[bucket] += spanLen
      const slot = counts[bucket]++
      args[bucket * SHADE_TILE_ARGS_STRIDE_U32 + 1] = counts[bucket]
      if (slot < maxTiles) lists[bucket * maxTiles + slot] = packShadeTileSpan(tx0, spanLen, ty)
    }
  }
  const totalSpans = counts[0] + counts[1] + counts[2] + counts[3] + counts[4] + counts[5]
  return { grid: [cols, rows], maxTiles, tileGrid, counts, tileCounts, totalSpans, totalTiles: cols * rows, args, lists }
}

/**
 * Pure CPU reference mirror of `cs_refl_classify` + `cs_shade_tile_spans` (#2646, slices S5/S7b).
 * `vis0W` holds `width * height` packed `vis0.w` surface words (row-major). When `vis1` (`4 * width * height` f32s)
 * is supplied, `hitT = vis1[4*i]` and `paneT = vis1[4*i + 1]` match `finish.ts`; when null, bit 23 and bit 24 of
 * `vis0.w` supply `hitValid` and `hasPane` directly.
 */
export function classifyShadeTiles16(
  vis0W: Uint32Array,
  vis1: Float32Array | null,
  width: number,
  height: number,
  mirrors = true,
): ShadeTileClassification {
  if (!(width > 0 && height > 0) || vis0W.length !== width * height) {
    throw new RangeError(`vis0W length ${vis0W.length} does not match ${width} x ${height}`)
  }
  if (vis1 !== null && vis1.length !== width * height * 4) {
    throw new RangeError(`vis1 length ${vis1.length} does not match 4 x ${width} x ${height}`)
  }
  const [tilesX, tilesY] = shadeTileGrid(width, height)
  const tileGrid = new Uint32Array(tilesX * tilesY)

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty * SHADE_TILE_SIZE
    const y1 = Math.min(height, y0 + SHADE_TILE_SIZE)
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * SHADE_TILE_SIZE
      const x1 = Math.min(width, x0 + SHADE_TILE_SIZE)
      let tileMask = 0
      for (let y = y0; y < y1; y++) {
        const row = y * width
        for (let x = x0; x < x1; x++) {
          const i = row + x
          const packed = vis0W[i]!
          const hitValid = ((packed >>> 23) & 1) !== 0
          const hitT = vis1 ? vis1[i * 4]! : (hitValid ? 1 : -1)
          const paneBit = ((packed >>> 24) & 1) !== 0
          const hasPane = mirrors && paneBit && (vis1 ? vis1[i * 4 + 1]! >= 0 : true)
          const cls = shadeTileClassOf(packed, hitT, hasPane)
          tileMask |= 1 << cls
        }
      }
      tileGrid[ty * tilesX + tx] = tileMask !== 0 ? shadeTileBucketOfMask(tileMask) : CLASS_ALL
    }
  }
  return coalesceShadeTileSpans(tileGrid, tilesX, tilesY)
}
