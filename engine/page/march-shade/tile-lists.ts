// Disjoint 16x16 shade-class tile lists and DrawIndirectParameters layout (WS1 slice S5, #2646).
// Five disjoint buckets (0..4): pure sky (1), pure ground (2), pure wall (3), pure soft (4), and fallback monolith (0)
// for any tile holding a clear pixel (glass/water/pane) or two or more classes. Every in-bounds 16x16 tile lands in
// exactly one bucket, so tiled class shading (S7a/S7b) never double-shades a tile and never needs a separate clear pipeline.
import {
  CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, shadeClassOf,
} from './shade-class.ts'

/** Full-resolution pixel width and height of one shading tile (matches cs_refl_classify's 8x8 half-res workgroup). */
export const SHADE_TILE_SIZE = 16

/** Five disjoint buckets: 0 = fallback (CLASS_ALL: mixed or clear), 1 = sky, 2 = ground, 3 = wall, 4 = soft. */
export const SHADE_TILE_BUCKETS = 5
export const SHADE_TILE_BUCKET_NAMES = ['fallback', 'sky', 'ground', 'wall', 'soft'] as const

/** Two triangles (6 vertices) per instanced 16x16 tile quad in `drawIndirect`. */
export const SHADE_TILE_DRAW_VERTICES = 6

/** Four u32 words per WebGPU `DrawIndirectParameters` record: { vertexCount, instanceCount, firstVertex, firstInstance }. */
export const SHADE_TILE_ARGS_STRIDE_U32 = 4

/** Byte size of the 5-bucket `drawIndirect` argument buffer (5 x 16 = 80 bytes). */
export const SHADE_TILE_ARGS_BYTES = SHADE_TILE_BUCKETS * SHADE_TILE_ARGS_STRIDE_U32 * 4

/** Initial words copied into `tileArgsBuf` before `cs_refl_classify` each frame: vertexCount = 6, instanceCount = 0. */
export const SHADE_TILE_ARGS_RESET = new Uint32Array([
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
  SHADE_TILE_DRAW_VERTICES, 0, 0, 0,
])

/** The `engine.off` name (`march.ablate`) that turns 16x16 tile-list emission off in `cs_surface` for a paired A/B. */
export const SHADE_TILE_LISTS_OFF = 'tileListsOff'

/** Diagnostic override: `?tile_lists=0` disables 16x16 shade-class tile-list emission in `cs_surface`. */
export const tileListsAsked = (search: string): boolean => new URLSearchParams(search).get('tile_lists') !== '0'

/** Tile grid `[tilesX, tilesY]` covering a full-resolution `width x height` viewport in 16x16 tiles. */
export function shadeTileGrid(width: number, height: number): [number, number] {
  return [
    Math.ceil(Math.max(1, width) / SHADE_TILE_SIZE),
    Math.ceil(Math.max(1, height) / SHADE_TILE_SIZE),
  ]
}

/** Packs tile coordinates `(tileX, tileY)` into one u32 word: `tileX | (tileY << 16)`. */
export function packShadeTileCoord(tileX: number, tileY: number): number {
  return ((tileX & 0xffff) | ((tileY & 0xffff) << 16)) >>> 0
}

/** Unpacks one packed tile word back into `[tileX, tileY]`. */
export function unpackShadeTileCoord(packed: number): [number, number] {
  return [packed & 0xffff, (packed >>> 16) & 0xffff]
}

/**
 * Maps a 5-bit tile class mask (`1 << c` for each class `c` in `1..5` seen in the 16x16 tile) to its unique disjoint
 * bucket `0..4`. Pure sky/ground/wall/soft land in `1..4`; pure clear or any multi-class tile lands in `0` (monolith).
 */
export function shadeTileBucketOfMask(tileMask: number): number {
  if (tileMask === (1 << CLASS_SKY)) return CLASS_SKY
  if (tileMask === (1 << CLASS_GROUND)) return CLASS_GROUND
  if (tileMask === (1 << CLASS_WALL)) return CLASS_WALL
  if (tileMask === (1 << CLASS_SOFT)) return CLASS_SOFT
  return CLASS_ALL
}

/** Needs `SHADE_CLASS_WGSL` ahead of it. Single-exit helpers matching the TypeScript functions above. */
export const SHADE_TILE_BUCKET_WGSL = /* wgsl */ `
const SHADE_TILE_BUCKETS = ${SHADE_TILE_BUCKETS}u;
const SHADE_TILE_DRAW_VERTICES = ${SHADE_TILE_DRAW_VERTICES}u;
fn shadeTileBucketOfMask(tileMask: u32) -> u32 {
  var bucket = CLASS_ALL;
  if (tileMask == (1u << CLASS_SKY)) { bucket = CLASS_SKY; }
  else if (tileMask == (1u << CLASS_GROUND)) { bucket = CLASS_GROUND; }
  else if (tileMask == (1u << CLASS_WALL)) { bucket = CLASS_WALL; }
  else if (tileMask == (1u << CLASS_SOFT)) { bucket = CLASS_SOFT; }
  return bucket;
}
fn packShadeTileCoord(tile: vec2u) -> u32 {
  return (tile.x & 0xffffu) | ((tile.y & 0xffffu) << 16u);
}
`

export interface ShadeTileClassification {
  readonly grid: readonly [number, number]
  readonly maxTiles: number
  /** Per-bucket tile counts `[fallback, sky, ground, wall, soft]`. */
  readonly counts: readonly [number, number, number, number, number]
  /** 20-word `DrawIndirectParameters[5]` buffer matching GPU `tileArgsBuf`. */
  readonly args: Uint32Array
  /** Flat `5 * maxTiles` packed tile-coordinate buffer matching GPU `tileListsBuf`. */
  readonly lists: Uint32Array
}

/**
 * Pure CPU reference mirror of `cs_refl_classify`'s 16x16 disjoint tile-list emission.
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
  const maxTiles = tilesX * tilesY
  const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  const args = new Uint32Array(SHADE_TILE_ARGS_RESET)
  const lists = new Uint32Array(SHADE_TILE_BUCKETS * maxTiles)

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
          const packed = vis0W[i]
          const hitValid = ((packed >>> 23) & 1) !== 0
          const hitT = vis1 ? vis1[i * 4] : (hitValid ? 1 : -1)
          const paneBit = ((packed >>> 24) & 1) !== 0
          const hasPane = mirrors && paneBit && (vis1 ? vis1[i * 4 + 1] >= 0 : true)
          const cls = shadeClassOf(packed, hitT, hasPane)
          tileMask |= 1 << cls
        }
      }
      if (tileMask !== 0) {
        const bucket = shadeTileBucketOfMask(tileMask)
        const slot = counts[bucket]++
        args[bucket * SHADE_TILE_ARGS_STRIDE_U32 + 1] = counts[bucket]
        lists[bucket * maxTiles + slot] = packShadeTileCoord(tx, ty)
      }
    }
  }
  return { grid: [tilesX, tilesY], maxTiles, counts, args, lists }
}
