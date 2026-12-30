// Shared per-tile baking, HSE1/HSX2/HSV1 indexing, and protected-landmark filtering for `sf/far/houses.ts` (#2580).
// Used identically by single-worker in-process runs and multi-worker child processes so 1-worker and 2-worker runs
// produce bit-for-bit identical `.far` files and `far.json`.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { place } from '../../page/bay.ts'
import type { Houses } from '../../page/building-inputs.ts'
import type { Landmark } from '../../page/bay/context.ts'
import { FAR_HALL, FAR_LAMP, FAR_SPANDREL } from '../../page/far.ts'
import { materials, palette } from '../../page/march.ts'
import { HOUSE_BYTES, HOUSE_EXTRAS_BYTES, HSX1_BYTES, give, openCore, type OfflineCore } from '../houses.ts'
import { landmarkPaint, loadLandmarksInto } from '../landmarks.mjs'
import type { Box, Point, ReleaseFile, TileList } from '../place-rules.ts'
import type { Vec3 } from '../shapes.ts'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf, type BandFiles, type FaceExtent, type FarFaces, type FarFrame, type FarHead, type FarListing, type FarSection, type FarStyle } from './codec.ts'
import { NUMBER, boxOf, tilesOf } from './codec.ts'
import { bakeGroundForTile, dropTileL0Ring, loadTileL0Ring, type GroundBake, type GroundSurveys } from './ground-tile.ts'
import { bakeTreesForTile, type TreeBake } from './trees-tile.ts'

/** One generated building as a core has it loaded: `sort` is what the core calls it, `origIndex` its place in the whole pack. */
export interface LoadedHouse {
  origIndex: number
  sort: number
  x: number
  y: number
  z: number
  cos: number
  sin: number
  /** Its box along its own front, up and back, metres from its corner: the three low sides, then the three high ones. */
  reach: number[]
  /** Its style's number (record byte 28). */
  styleByte?: number
}
/** The same with where it is on the map, cells: `box` the outline it replaces, `wx0` to `wz1` the box round its own reach. */
export interface PlacedHouse extends LoadedHouse { box: Box; wx0: number; wz0: number; wx1: number; wz1: number }

/** A pack of generated buildings (`HSE1` and what follows it), indexed without loading it into a core (`parseHousePack`). */
export interface HousePack {
  buf: Buffer
  count: number
  hsxMagic: 'HSX1' | 'HSX2' | null
  hsxRowBytes: number
  hsxStart: number
  /** Where in `buf` the form of each house that has one starts and ends. */
  formSlice: Map<number, Slice> | null
  hsuSlice: Slice | null
  /** Four numbers a house, low x and z and high x and z: its outline's box, and that box with its own ground. */
  boxes: Int32Array<ArrayBuffer>
  spans: Int32Array<ArrayBuffer>
  styles: Uint8Array<ArrayBuffer>
  /** 1 for a house a core will take. */
  valid: Uint8Array<ArrayBuffer>
  clampedSliverForms: number
  skippedInvalid: number
  badFormIndices: number[]
}
type Slice = [start: number, end: number]

/** What `bay/bake_city.py` wrote beside a pack (`packNote`). */
export interface PackNote { sha256: string; whole?: boolean; survey?: string; houses?: number; buildings?: number }

/** One face merged on a slice of cells: its corner on the slice (`c` across, `r` up or back), its size there and its paint. */
export interface MergedFace { axis: number; side: number; slice: number; c: number; r: number; w: number; h: number; kind: number }
/** Faces of one layer for one band of one tile, sorted as a header needs them. */
export interface BakedSection { tileKey: string; band: number; frame: FarFrame; words: Uint32Array<ArrayBuffer>; count: number; houseIndex?: number }
/** A face to be sorted into a run: its number, its size and which way it looks. */
export type RankedFace = [face: number, size: number, way: number]
/** Where a tile's sampling starts, metres along a house's own axes, and how many cells it has on each. */
export interface HouseGrid { low: Vec3; cells: Vec3 }

/** A building the survey draws by a rule of its own (Coit Tower, a church), by the box of its outline. */
export interface SpecialOutline { special: number; box: Box; tile: string }
export interface ProtectedSpecial extends SpecialOutline { name: string }
/** Where a landmark of heroes.json stands, cells, and how far it reaches along its own axes, metres. */
export interface AuthoredLandmark { name: string; sort: number; at: Point; cos: number; sin: number; reach: number[]; box: Box }

/** How much of each kind there is, by any measure that is the same for all. */
type KindAreas = Map<number, number>

/** Base landmark sort id for generated houses (`core/src/landmarks.rs` `HOUSES`). */
export const HOUSES_SORT = 0x4853_0000
/** First face building ID reserved for baked generated houses (past surveyed IDs < 0x7ffff and landmarks 900100+). */
export const HOUSE_FACE_ID = 950_000
/** Height threshold (metres) at and above which buildings keep full `step=8` 3D detail in whole-city bakes. */
export const TALL_DETAIL_M = 24
/** Maximum distance (10 cm cells) past a house's `boxOf(key)` that a replaced surveyed building's perimeter faces reach. */
export const BESIDE = 40
/** Seam margin (10 cm cells) around a tile so neighbouring houses cancel party walls and overhangs seamlessly. */
export const TILE_MARGIN = 250
/** Low-house 2.5D heightfield cell size (10 cm cells = 2.0 m) and vertical quantization (2.0 m). */
export const LOW_CELL = 20
const LOW_YQ = 20
/** Low-house sampling step passed to `core.hero_faces` (1.6 m). */
const LOW_SAMPLE_STEP = 16
/** Global angle bucket size (degrees) dividing 90 degrees into 16 exact bins (0, 45, and 84.375 deg match SF street grids). */
const ANGLE_STEP = 5.625
const ANGLE_BINS = 16

const GLASS = 11
const ROOFING = 14
const LAMP = 15
const GLASS_DEFAULT_CI = 16 + 14 * 10 + 7 // colour(14, 7)
const STYLE_WORKS = 11
const CHARGED = 32
const POLISHED = 128

/** Standard procedural window styles (matching `landing/ina/looks.py` `STYLES`) used as fallback when a tile has none. */
export const DEFAULT_STYLES: FarStyle[] = [
  { name: 'none', storey: 0, bay: 0, wide: 0, tall: 0, glass: [0, 0, 0] },
  { name: 'house', storey: 3.0, bay: 1.4, wide: 0.42, tall: 0.5, glass: [58, 66, 78] },
  { name: 'flats', storey: 3.1, bay: 1.6, wide: 0.5, tall: 0.52, glass: [54, 62, 74] },
  { name: 'offices', storey: 3.9, bay: 1.7, wide: 0.62, tall: 0.5, glass: [46, 56, 70] },
  { name: 'tower', storey: 4.0, bay: 1.5, wide: 0.7, tall: 0.55, glass: [44, 54, 68] },
  { name: 'glass', storey: 4.0, bay: 1.5, wide: 0.9, tall: 0.82, glass: [52, 70, 92] },
  { name: 'bands', storey: 3.9, bay: 1.5, wide: 1.0, tall: 0.5, glass: [40, 48, 60] },
  { name: 'grid', storey: 3.8, bay: 1.9, wide: 0.6, tall: 0.6, glass: [36, 42, 52] },
]

const colours = palette()
const stuff = materials()
const byte = (linear: number) => Math.max(0, Math.min(255, Math.round(255 * Math.max(0, linear) ** (1 / 2.2))))
export const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * What `bay/bake_city.py` wrote beside a house pack (`city.json` beside `city.hse`): `whole` where the pack holds every
 * building of the `survey` release, and its digest. Null where nothing of the kind is there.
 */
export function packNote(file: string | null, bytes: Uint8Array): PackNote | null {
  const at = file?.replace(/\.[^./]+$/, '.json')
  if (!at || at === file || !existsSync(at)) return null
  // (Another program's file may lie there. One with a digest of this pack is the baker's.)
  const note: PackNote | null = JSON.parse(readFileSync(at, 'utf8'))
  if (typeof note?.sha256 !== 'string') return null
  if (note.sha256 !== sha(bytes)) throw new Error(`${at} tells of another pack than ${file}: bake the city again`)
  return note
}

/**
 * Whether a bake is of the whole city, as asked or as the pack's note says (#2844). The old faces and tiles come from
 * the survey, so a release or a far listing (`far`) that has generated buildings already is no base for one, nor is
 * another survey than the pack was made from.
 */
export function isCity({ asked, note, count, manifestPath, far }: {
  asked: boolean | null
  note: PackNote | null
  count: number
  manifestPath: string | null
  far?: Pick<FarListing, 'houses'> | null
}): boolean {
  const body = manifestPath ? readFileSync(manifestPath) : null
  const has = body && (JSON.parse(body as unknown as string /* parse makes text of a Buffer itself */) as { houses?: Houses }).houses
  if (has) throw new Error(`${manifestPath} has generated buildings already: bake from the survey it was made of, release ${has.survey}`)
  if (far?.houses) throw new Error('that far.json is of generated buildings already: bake from the survey release they were made of')
  if (asked === null && !note && count >= 50_000) throw new Error(`${count} houses, and nothing says whether they are the whole city: pass --whole-city or --partial`)
  const whole = asked ?? note?.whole ?? false
  if (whole && note && !note.whole) throw new Error('the pack holds a part of the city: --whole-city would clear the rest')
  if (whole && note && body && sha(body) !== note.survey) throw new Error(`the pack was made from survey ${note.survey}, not from ${manifestPath}`)
  return whole
}

/** The colour of a cell's kind as a far face has it, 0 to 255. */
export function kindRgb(kind: number): Vec3 {
  const mat = kind & 15
  const c: number = landmarkPaint(kind)
  if (mat === GLASS && c === 0) return [0, 0, 0]
  const from = c ? colours.subarray(c * 4, c * 4 + 3) : stuff.subarray(mat * 8, mat * 8 + 3)
  return [byte(from[0]), byte(from[1]), byte(from[2])]
}

/** What a far face of that kind is drawn as: a lamp, a kind of glass, or nothing in particular (0). */
export function kindStyle(kind: number) {
  const mat = kind & 15
  if (mat === LAMP) return FAR_LAMP
  if (mat !== GLASS) return 0
  if (kind & CHARGED) return FAR_HALL
  if (kind & POLISHED) return FAR_SPANDREL
  return 15
}

const packRgb = (r: number, g: number, b: number) => ((r << 16) | (g << 8) | b) >>> 0
const round2 = (v: number) => Math.round(v * 100) / 100
const round6 = (v: number) => Math.round(v * 1e6) / 1e6

/** Returns true for surveyed tree bark (`0x544230`) or green foliage (`leafy`) faces with `bid === 0`. */
export function isSurveyedTreeFace(rgb: number, style: number) {
  if (rgb === 0x544230) return true
  if (style !== 0) return false
  if (rgb === 0x2e4a24 || rgb === 0x3e622e) return true
  const r = (rgb >>> 16) & 255, g = (rgb >>> 8) & 255, b = rgb & 255
  return g > r + 8 && g > b + 8
}

/** No tree outside a wood stands higher than this, in decimetres (`LONE_MOST` in core/src/bay/trees.rs: keep them alike). */
export const LONE_TREE_MOST = 320
/** Squares of the wood survey in cells, and the share of tall crowns within two of them that makes a wood. */
const WOOD_SQUARE = 160, WOOD_SHARE = 0.15, GROUND_SQUARE = 20

/**
 * What of a tile's trees is none. The survey's leaves are also a crane's returns and a tower's wall beside a street tree,
 * and they stood as dark spikes of 100 m and more among the towers (#2580). The near city measures such a tree again;
 * from afar the part no tree reaches is left out. Returns (x, z, top) => whether a leaf there is too high to be one.
 * `bands` are the tile's decoded far files, coarsest first.
 */
export function treesTooHigh(bands: (FarFaces | null | undefined)[], tileX0: number, tileZ0: number) {
  const wide = SIZE / GROUND_SQUARE, woods = Math.ceil(SIZE / WOOD_SQUARE)
  const ground = new Int16Array(wide * wide).fill(-32768), tall = new Float64Array(woods * woods)
  const eachTop = (layer: (l: string) => boolean, see: (s: FarSection, w: Uint32Array, e: FaceExtent) => boolean) => {
    for (const d of bands) {
      let any = false
      for (const s of d?.head.sections ?? []) {
        if (!layer(s.layer)) continue
        for (let f = s.start; f < s.start + s.count; f++) {
          const w = d!.words.subarray(f * 5, f * 5 + 5), e = extent(w[0], w[1], w[2])
          if (e.axis !== 0 || !see(s, w, e)) continue
          any = true
        }
      }
      if (any) return
    }
  }
  const box = (s: FarSection, e: FaceExtent) => {
    const at = (x: number, z: number) => [s.pos[0] + (s.c0[0] * x + s.c2[0] * z) * s.cell - tileX0, s.pos[2] + (s.c0[2] * x + s.c2[2] * z) * s.cell - tileZ0]
    const a = at(e.x0, e.z0), b = at(e.x1, e.z1)
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]
  }
  const over = (v: number, size: number, n: number) => Math.max(0, Math.min(n - 1, Math.floor(v / size)))
  eachTop((l) => l.startsWith('ground') || l === 'land', (s, w, e) => {
    const [x0, z0, x1, z1] = box(s, e), y = s.pos[1] + e.y1
    for (let j = over(z0, GROUND_SQUARE, wide); j <= over(z1 - 1, GROUND_SQUARE, wide); j++) {
      for (let i = over(x0, GROUND_SQUARE, wide); i <= over(x1 - 1, GROUND_SQUARE, wide); i++) ground[j * wide + i] = Math.max(ground[j * wide + i], y)
    }
    return true
  })
  const under = (x: number, z: number) => ground[over(z, GROUND_SQUARE, wide) * wide + over(x, GROUND_SQUARE, wide)]
  // (Finest first here: only the finer files have every crown.)
  bands = [...bands].reverse()
  eachTop((l) => l === 'far' || l === 'near' || l.includes('crown'), (s, w, e) => {
    if (w[4] & NUMBER || !s.layer.includes('crown') && !isSurveyedTreeFace(w[3] & 0xffffff, w[3] >>> 24)) return false
    const [x0, z0, x1, z1] = box(s, e), x = (x0 + x1) / 2, z = (z0 + z1) / 2, g = under(x, z)
    if (g > -32768 && s.pos[1] + e.y1 - g > 200) tall[over(z, WOOD_SQUARE, woods) * woods + over(x, WOOD_SQUARE, woods)] += (x1 - x0) * (z1 - z0)
    return true
  })
  const wood = tall.map((_, b) => {
    let held = 0, all = 0
    for (let j = Math.max(0, Math.floor(b / woods) - 2); j <= Math.min(woods - 1, Math.floor(b / woods) + 2); j++) {
      for (let i = Math.max(0, b % woods - 2); i <= Math.min(woods - 1, b % woods + 2); i++) { held += tall[j * woods + i]; all += WOOD_SQUARE * WOOD_SQUARE }
    }
    return held > all * WOOD_SHARE ? 1 : 0
  })
  return (x: number, z: number, top: number) => {
    const g = under(x - tileX0, z - tileZ0)
    return g > -32768 && top - g > LONE_TREE_MOST && !wood[over(z - tileZ0, WOOD_SQUARE, woods) * woods + over(x - tileX0, WOOD_SQUARE, woods)]
  }
}

/**
 * 2D maximal-rectangle greedy merge over `hero_faces` 1D run-length output (omitting downward `axis === 1 && side === 0`
 * faces, since the far model draws level faces from above). When `uniform` is true, all occupied faces on each slice
 * plane are merged regardless of `kind`, producing a minimal watertight backing shell.
 */
export function mergeHouseFaces2D(two: ArrayLike<number>, nu: number, ny: number, nw: number, { uniform = false } = {}): MergedFace[] {
  const planes = new Map<number, Pick<MergedFace, 'axis' | 'side' | 'slice'> & { W: number; H: number; cells: Uint16Array }>()
  for (let i = 0; i < two.length; i += 2) {
    const a = two[i], b = two[i + 1]
    const x = a & 1023, y = (a >>> 10) & 1023, z = (a >>> 20) & 1023
    const long = b & 255, axis = (b >>> 8) & 3, side = (b >>> 10) & 1, kind = uniform ? 1 : (b >>> 16)
    if (axis === 1 && side === 0) continue
    const slice = axis === 1 ? y : axis === 2 ? z : x
    const pkey = (axis << 12) | (side << 11) | slice
    let grid = planes.get(pkey)
    const W = axis === 0 ? nw : nu
    const H = axis === 1 ? nw : ny
    if (!grid) {
      grid = { axis, side, slice, W, H, cells: new Uint16Array(W * H) }
      planes.set(pkey, grid)
    }
    const c0 = axis === 0 ? z : x
    const r0 = axis === 1 ? z : y
    const rowOff = r0 * W
    for (let k = 0; k < long; k++) grid.cells[rowOff + c0 + k] = kind
  }
  const out: MergedFace[] = []
  for (const { axis, side, slice, W, H, cells } of planes.values()) {
    for (let r = 0; r < H; r++) {
      let c = 0
      const rowOff = r * W
      while (c < W) {
        const kind = cells[rowOff + c]
        if (!kind) { c++; continue }
        let w = 1
        while (c + w < W && w < 1023 && cells[rowOff + c + w] === kind) w++
        let h = 1
        outer: while (r + h < H && h < 1023) {
          const ro = (r + h) * W
          for (let k = 0; k < w; k++) if (cells[ro + c + k] !== kind) break outer
          h++
        }
        for (let dr = 0; dr < h; dr++) {
          const ro = (r + dr) * W
          for (let dc = 0; dc < w; dc++) cells[ro + c + dc] = 0
        }
        out.push({ axis, side, slice, c, r, w, h, kind })
        c += w
      }
    }
  }
  return out
}

/** Packs one merged face from `mergeHouseFaces2D` into 5 FAR1 u32 words. */
function packMergedFace(out: number[], offset: number, f: MergedFace, step: number, id: number, rgbStyle: number) {
  const { axis, side, slice, c, r, w, h } = f
  let x: number, z: number, lu: number, lw: number, y0: number, y1: number, farAxis: number
  if (axis === 1) {
    x = c; z = r; lu = w; lw = h; y0 = y1 = (slice + 1) * step; farAxis = 0
  } else if (axis === 2) {
    x = c; z = slice; lu = w; lw = 1; y0 = r * step; y1 = (r + h) * step; farAxis = 2
  } else {
    x = slice; z = c; lu = 1; lw = w; y0 = r * step; y1 = (r + h) * step; farAxis = 1
  }
  out[offset] = (x | (z << 11) | (lu << 22)) >>> 0
  out[offset + 1] = (y0 | (y1 << 16)) >>> 0
  out[offset + 2] = (lw | (farAxis << 10) | (side << 12)) >>> 0
  out[offset + 3] = rgbStyle >>> 0
  out[offset + 4] = id >>> 0
}

/**
 * Packs a Band 0 solid backing shell inset inward by 20 cm (`backCell = 2`, falling back to 4/step on >200 m blocks)
 * so it sits strictly behind detailed `step` faces (zero z-fighting, Early-Z skips shading it) while keeping tall
 * towers 100% watertight, stepped, and night-lit with procedural windows (`layer: 'house-far'`) past 1.5 km.
 */
function buildBackingFaces(two: Uint32Array, nu: number, ny: number, nw: number, step: number, id: number, wallRgb: Vec3, roofRgb: Vec3, wallStyle: number) {
  let backCell = 2
  if (step % backCell !== 0 || nu * (step / backCell) > 1020 || nw * (step / backCell) > 1020) {
    backCell = 4
    if (step % backCell !== 0 || nu * (step / backCell) > 1020 || nw * (step / backCell) > 1020) backCell = step
  }
  const mul = step / backCell
  const inset = mul >= 2 ? 1 : 0
  const shell = mergeHouseFaces2D(two, nu, ny, nw, { uniform: true })
  const wallWord = ((wallRgb[0] << 16) | (wallRgb[1] << 8) | wallRgb[2] | (wallStyle << 24)) >>> 0
  const roofWord = ((roofRgb[0] << 16) | (roofRgb[1] << 8) | roofRgb[2]) >>> 0
  const kept: number[] = []
  for (const f of shell) {
    const { axis, side, slice, c, r, w, h } = f
    let x: number, z: number, lu: number, lw: number, y0: number, y1: number, farAxis: number, rgbStyle: number
    if (axis === 1) {
      lu = w * mul - inset * 2; lw = h * mul - inset * 2
      if (lu <= 0 || lw <= 0) continue
      x = c * mul + inset; z = r * mul + inset
      y0 = y1 = Math.max(0, (slice + 1) * step - backCell * inset)
      farAxis = 0; rgbStyle = roofWord
    } else if (axis === 2) {
      lu = w * mul - inset * 2
      if (lu <= 0) continue
      x = c * mul + inset
      z = side ? slice * mul + (mul - 1 - inset) : slice * mul + inset
      if (z < 0 || z > 2047) continue
      lw = 1; y0 = r * step; y1 = (r + h) * step
      if (inset && y1 - y0 > backCell * 2) { y0 += backCell; y1 -= backCell }
      farAxis = 2; rgbStyle = wallWord
    } else {
      lw = w * mul - inset * 2
      if (lw <= 0) continue
      x = side ? slice * mul + (mul - 1 - inset) : slice * mul + inset
      if (x < 0 || x > 2047) continue
      z = c * mul + inset; lu = 1; y0 = r * step; y1 = (r + h) * step
      if (inset && y1 - y0 > backCell * 2) { y0 += backCell; y1 -= backCell }
      farAxis = 1; rgbStyle = wallWord
    }
    const w0 = (x | (z << 11) | (lu << 22)) >>> 0
    const w1 = (y0 | (y1 << 16)) >>> 0
    const w2 = (lw | (farAxis << 10) | (side << 12)) >>> 0
    const sz = sizeOf(extent(w0, w1, w2), backCell)
    if (sz < BANDS[0]) continue
    kept.push(w0, w1, w2, rgbStyle, id >>> 0)
  }
  return kept.length ? { cell: backCell, words: new Uint32Array(kept), count: kept.length / 5 } : null
}

/** Nearest palette index `1..255` in linear RGB for an sRGB `[r, g, b]` triple (when a non-ROOFING roof has `ci=0`). */
function nearestPaletteCi(rgb: Vec3) {
  const lr = (rgb[0] / 255) ** 2.2, lg = (rgb[1] / 255) ** 2.2, lb = (rgb[2] / 255) ** 2.2
  let best = 1, bestD = Infinity
  for (let i = 1; i < 256; i++) {
    const dr = colours[i * 4] - lr, dg = colours[i * 4 + 1] - lg, db = colours[i * 4 + 2] - lb
    const d = dr * dr + dg * dg + db * db
    if (d < bestD) { bestD = d; best = i }
  }
  return best
}

/**
 * Shared dominant wall & roof finish resolver over face area histograms (used by both FAR1 far faces and BAY1 coarse
 * tiles). `coarseWallKind` chooses coated glass (`GLASS | (ci << 8)`) when glass dominates the facade, and otherwise
 * the dominant opaque wall kind (stripped of fine/charged/polished/rubble flags). `roofTint` is the palette byte of
 * the dominant non-glass roof kind (or nearest palette byte if a non-ROOFING roof uses `OWN`).
 */
export function resolveDominantKinds(wallArea: KindAreas, glassAreaMap: KindAreas, roofArea: KindAreas, roofAllArea: KindAreas, glassTotal: number, totalWallArea: number) {
  const bestOf = (map: KindAreas, fallback: number) => {
    let best = fallback, bestA = -1
    for (const [k, a] of map) if (a > bestA) { best = k; bestA = a }
    return { kind: best, area: bestA }
  }
  const bestWall = bestOf(wallArea, 7)
  const bestGlass = bestOf(glassAreaMap, 0)
  const bestRoof = roofArea.size ? bestOf(roofArea, ROOFING) : bestOf(roofAllArea, ROOFING)
  const bestRoofFar = bestOf(roofAllArea, ROOFING)
  const glassShare = totalWallArea > 0 ? glassTotal / totalWallArea : 0
  let coarseWallKind = bestWall.kind & 0xff0f
  if (bestGlass.area > 0 && (bestGlass.area > bestWall.area || glassShare >= 0.5)) {
    const gci = (bestGlass.kind >>> 8) & 255
    coarseWallKind = GLASS | ((gci || GLASS_DEFAULT_CI) << 8)
  }
  const rMat = bestRoof.kind & 15
  const rCi = (bestRoof.kind >>> 8) & 255
  const roofTint = rCi !== 0 ? rCi : (rMat === ROOFING ? 0 : nearestPaletteCi(kindRgb(bestRoof.kind)))
  return {
    wallKind: bestWall.kind,
    glassKind: bestGlass.kind,
    roofKind: bestRoof.kind,
    coarseWallKind,
    roofTint,
    wallRgb: kindRgb(bestWall.kind),
    roofRgb: kindRgb(bestRoofFar.kind),
    glassShare,
  }
}

/** Picks dominant non-glass wall colour, roof colour, and procedural Band-0 window style from merged faces. */
function dominantFinish(merged: MergedFace[], step: number, heightM: number, styleByte = 0) {
  const s = step / 10
  const wallArea: KindAreas = new Map(), glassAreaMap: KindAreas = new Map(), roofArea: KindAreas = new Map(), roofAllArea: KindAreas = new Map()
  let glassArea = 0, totalWallArea = 0
  for (const f of merged) {
    const area = f.w * f.h * s * s
    const mat = f.kind & 15
    if (f.axis === 1) {
      roofAllArea.set(f.kind, (roofAllArea.get(f.kind) ?? 0) + area)
      if (mat !== GLASS && mat !== LAMP) roofArea.set(f.kind, (roofArea.get(f.kind) ?? 0) + area)
    } else if (mat === GLASS) {
      glassArea += area
      totalWallArea += area
      if ((f.kind & CHARGED) === 0 && (f.kind >>> 8) !== 0) {
        const clean = f.kind & 0xff0f
        glassAreaMap.set(clean, (glassAreaMap.get(clean) ?? 0) + area)
      }
    } else if (mat !== LAMP) {
      wallArea.set(f.kind, (wallArea.get(f.kind) ?? 0) + area)
      totalWallArea += area
    }
  }
  const { wallRgb, roofRgb, glassShare } = resolveDominantKinds(wallArea, glassAreaMap, roofArea, roofAllArea, glassArea, totalWallArea)
  let wallStyle = 0
  if (styleByte !== STYLE_WORKS || glassShare >= 0.02) {
    if (glassShare > 0.55) wallStyle = 5
    else if (heightM >= 35) wallStyle = 4
    else if (heightM >= 18) wallStyle = 3
    else if (heightM >= 10) wallStyle = 2
    else if (glassShare > 0.02) wallStyle = 1
  }
  return { wallRgb, roofRgb, wallStyle }
}

/** The bounds of the ground a house stands on, cells: of its form's outline, or of its lot (core/src/houses/record.rs `lot_lines`). */
function footprint(buf: Buffer, at: number, form: Slice | null | undefined): Box {
  const x = buf.readInt32LE(at + 8) / 10, z = buf.readInt32LE(at + 12) / 10, turn = buf.readInt32LE(at + 16) * 1e-6
  const wide = buf.readUInt16LE(at + 24) / 10, deep = buf.readUInt16LE(at + 26) / 10, cos = Math.cos(turn), sin = Math.sin(turn)
  let corners = [[0, 0], [wide, 0], [wide, deep], [0, deep]]
  if (form) {
    // (Past the form's head and the count of the first ring's loops: its outline.)
    let off = form[0] + 19
    corners = Array.from({ length: buf[off++] }, () => { const c = [buf.readInt16LE(off) / 4, buf.readInt16LE(off + 2) / 4]; off += 8; return c })
  }
  const xs = corners.map(([a, o]) => x + cos * a - sin * o), zs = corners.map(([a, o]) => z + sin * a + cos * o)
  return [Math.floor(Math.min(...xs)), Math.floor(Math.min(...zs)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...zs))]
}

/** What a survey box's key tells of a side this long or longer (record.rs `key`). */
const KEY_MOST = 2047

/**
 * Parses an `HSE1` (+ optional `HSX1`/`HSX2` + optional `HSV1` + optional `HSU1`) buffer in JS without loading all
 * houses into Wasm at once. Validates `HSV1` rings/volumes so per-tile slices never fail `world_rules_load`.
 */
export function parseHousePack(rawBytes: Uint8Array): HousePack {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  if (buf.length < 8 || buf.subarray(0, 4).toString('latin1') !== 'HSE1') {
    throw new Error('parseHousePack: invalid HSE1 magic')
  }
  const count = buf.readUInt32LE(4)
  const hseEnd = 8 + count * HOUSE_BYTES
  if (buf.length < hseEnd) throw new Error(`parseHousePack: truncated HSE1 (${buf.length} < ${hseEnd})`)

  let off = hseEnd
  let hsxMagic: HousePack['hsxMagic'] = null, hsxRowBytes = 0, hsxStart = -1
  let formSlice: HousePack['formSlice'] = null // Map<houseIndex, [start, end]>
  const badFormIndices = new Set<number>()
  let hsuSlice: Slice | null = null

  while (off < buf.length) {
    if (off + 8 > buf.length) throw new Error(`parseHousePack: truncated trailing header at ${off}`)
    const magic = buf.subarray(off, off + 4).toString('latin1')
    if (magic === 'HSX1' || magic === 'HSX2') {
      const n = buf.readUInt32LE(off + 4)
      if (n !== count) throw new Error(`parseHousePack: ${magic} count ${n} !== ${count}`)
      hsxMagic = magic
      hsxRowBytes = magic === 'HSX2' ? HOUSE_EXTRAS_BYTES : HSX1_BYTES
      hsxStart = off + 8
      off = hsxStart + count * hsxRowBytes
    } else if (magic === 'HSV1') {
      const nf = buf.readUInt32LE(off + 4)
      off += 8
      formSlice = new Map()
      let lastHouse = -1
      for (let fi = 0; fi < nf; fi++) {
        const start = off
        const house = buf.readUInt32LE(off); off += 4
        off += 8 // storeys, storey, street, bay
        const glass = buf[off], frame = buf[off + 1], accent = buf[off + 2]
        const rings = buf[off + 4], vols = buf[off + 5]
        off += 6
        let ok = house > lastHouse && house < count
          && glass <= 247 && frame <= 247 && accent <= 247
          && rings > 0 && vols > 0 && vols <= 24
        lastHouse = house
        for (let r = 0; r < rings; r++) {
          const loops = buf[off++]
          if (!loops) ok = false
          let tc = 0
          for (let l = 0; l < loops; l++) {
            const corners = buf[off++]
            tc += corners
            if (corners < 3) ok = false
            const pts = new Int16Array(corners * 2)
            for (let c = 0; c < corners; c++) {
              pts[c * 2] = buf.readInt16LE(off)
              pts[c * 2 + 1] = buf.readInt16LE(off + 2)
              off += 8
            }
            let area = 0n
            for (let c = 0; c < corners; c++) {
              const ni = (c + 1) % corners
              const ax = pts[c * 2], ay = pts[c * 2 + 1], bx = pts[ni * 2], by = pts[ni * 2 + 1]
              area += BigInt(ax) * BigInt(by) - BigInt(bx) * BigInt(ay)
              if (ax === bx && ay === by) ok = false
            }
            if (area === 0n || (area > 0n) !== (l === 0)) ok = false
          }
          if (tc > 160) ok = false
        }
        let hasRooms = false
        for (let v = 0; v < vols; v++) {
          const ring = buf[off], usage = buf[off + 1], top = buf.readInt16LE(off + 2)
          off += 4
          if (ring >= rings || usage > 2 || top < 10 || top > 8000) ok = false
          if (usage === 0) hasRooms = true
        }
        if (!hasRooms) ok = false
        if (ok) formSlice.set(house, [start, off])
        else badFormIndices.add(house)
      }
    } else if (magic === 'HSU1') {
      const len = 8 + HOUSE_BYTES + HOUSE_EXTRAS_BYTES
      hsuSlice = [off, off + len]
      off += len
    } else {
      throw new Error(`parseHousePack: unknown trailing section ${JSON.stringify(magic)} at ${off}`)
    }
  }
  if (off !== buf.length) throw new Error(`parseHousePack: trailing length mismatch (${off} !== ${buf.length})`)

  // For every house, in 10 cm cells: the box of the outline it replaces, by its key, which has no side over 204.7 m (so a
  // longer one is taken from the house's own ground), and the span of that box and its ground, a lot's turned corners too.
  const boxes = new Int32Array(count * 4), spans = new Int32Array(count * 4)
  const styles = new Uint8Array(count)
  const valid = new Uint8Array(count)
  let clampedSliverForms = 0
  let skippedInvalid = 0
  for (let i = 0; i < count; i++) {
    const at = 8 + i * HOUSE_BYTES
    const key = buf.readBigUInt64LE(at).toString(16).padStart(16, '0')
    const b = boxOf(key), f = footprint(buf, at, badFormIndices.has(i) ? null : formSlice?.get(i))
    for (const a of [0, 1]) if (b[a + 2] - b[a] >= KEY_MOST) b[a + 2] = Math.max(b[a + 2], f[a + 2])
    boxes.set(b, i * 4)
    spans.set([Math.min(b[0], f[0]), Math.min(b[1], f[1]), Math.max(b[2], f[2]), Math.max(b[3], f[3])], i * 4)
    styles[i] = buf[at + 28]
    if (badFormIndices.has(i)) { skippedInvalid++; continue }
    const wcm = buf.readUInt16LE(at + 24), dcm = buf.readUInt16LE(at + 26)
    const hasForm = Boolean(formSlice?.has(i))
    if (wcm < 49 || dcm < 49) {
      if (hasForm) clampedSliverForms++
      else { skippedInvalid++; continue }
    }
    valid[i] = 1
  }
  return {
    buf, count, hsxMagic, hsxRowBytes, hsxStart, formSlice, hsuSlice,
    boxes, spans, styles, valid, clampedSliverForms, skippedInvalid, badFormIndices: [...badFormIndices],
  }
}

/** Builds a valid `HSE1` (+ optional `HSX1/2` + `HSV1`) buffer containing only `indices` (sorted ascending). */
export function buildSubsetHse(pack: HousePack, indices: ArrayLike<number>) {
  const n = indices.length
  const hseOut = Buffer.alloc(8 + n * HOUSE_BYTES)
  hseOut.write('HSE1', 0, 'latin1')
  hseOut.writeUInt32LE(n, 4)
  const hsxOut = pack.hsxMagic ? Buffer.alloc(8 + n * pack.hsxRowBytes) : null
  if (hsxOut) {
    hsxOut.write(pack.hsxMagic!, 0, 'latin1')
    hsxOut.writeUInt32LE(n, 4)
  }
  const forms: Buffer[] = []
  for (let k = 0; k < n; k++) {
    const i = indices[k]
    const dst = 8 + k * HOUSE_BYTES
    pack.buf.copy(hseOut, dst, 8 + i * HOUSE_BYTES, 8 + (i + 1) * HOUSE_BYTES)
    if (pack.formSlice?.has(i)) {
      // `Site::read` enforces width/depth >= 20 quarter cells (50 cm) even when an HSV1 form supplies the polygon.
      if (hseOut.readUInt16LE(dst + 24) < 50) hseOut.writeUInt16LE(50, dst + 24)
      if (hseOut.readUInt16LE(dst + 26) < 50) hseOut.writeUInt16LE(50, dst + 26)
      const [s, e] = pack.formSlice.get(i)!
      const chunk = Buffer.from(pack.buf.subarray(s, e))
      chunk.writeUInt32LE(k, 0)
      forms.push(chunk)
    }
    if (hsxOut) {
      pack.buf.copy(hsxOut, 8 + k * pack.hsxRowBytes, pack.hsxStart + i * pack.hsxRowBytes, pack.hsxStart + (i + 1) * pack.hsxRowBytes)
    }
  }
  const parts: Buffer[] = [hseOut]
  if (hsxOut) parts.push(hsxOut)
  if (forms.length) {
    const hdr = Buffer.alloc(8)
    hdr.write('HSV1', 0, 'latin1')
    hdr.writeUInt32LE(forms.length, 4)
    parts.push(hdr, ...forms)
  }
  return Buffer.concat(parts)
}

/** Reads `special != 0` building boxes from L0 `BAY1` tiles of a release. */
export function scanSpecialOutlines(releaseDir: string, tiles0: TileList | null | undefined): SpecialOutline[] {
  if (!tiles0) return []
  const seen = new Map<string, SpecialOutline>()
  for (const [tk, rec] of Object.entries(tiles0)) {
    const p = join(releaseDir, rec.path)
    if (!existsSync(p)) continue
    let raw = readFileSync(p)
    if (raw.byteLength >= 4 && raw.subarray(0, 4).toString('latin1') !== 'BAY1') {
      try { raw = brotliDecompressSync(raw) } catch { continue }
    }
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    if (raw.byteLength < 64 || dv.getInt32(0, true) !== 0x31594142) continue
    const gw = dv.getInt32(20, true), tw = dv.getInt32(36, true)
    const nb = dv.getInt32(48, true), nv = dv.getInt32(52, true), flags = dv.getInt32(60, true)
    let off = 64 + gw * gw * 2 + tw * tw * 2 + tw * tw * 2 + (flags & 1 ? tw * tw * 2 : 0)
    const rowOff = off
    const vertOff = rowOff + nb * 24
    for (let i = 0; i < nb; i++) {
      const style = dv.getInt32(rowOff + i * 24 + 16, true) >>> 0
      const sp = (style >>> 17) & 7
      if (!sp) continue
      const first = dv.getInt32(rowOff + i * 24, true)
      const count = dv.getInt32(rowOff + i * 24 + 4, true)
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
      for (let k = 0; k < count; k++) {
        const vo = vertOff + (first + k) * 12
        const vx = dv.getInt32(vo, true), vz = dv.getInt32(vo + 4, true), vf = dv.getInt32(vo + 8, true)
        if (vx < x0) x0 = vx; if (vx > x1) x1 = vx
        if (vz < z0) z0 = vz; if (vz > z1) z1 = vz
        if (vf & 4) break
      }
      const key = `${sp}_${x0}_${z0}_${x1}_${z1}`
      if (!seen.has(key)) seen.set(key, { special: sp, box: [x0, z0, x1, z1], tile: tk })
    }
  }
  return [...seen.values()].sort((a, b) => a.special - b.special || a.box[0] - b.box[0] || a.box[1] - b.box[1])
}

/** Computes world bounding boxes for authored landmarks from `sf/heroes.json` (plus `core` landmark reach). */
export function loadAuthoredLandmarkBoxes(wasmPath: string, heroesJsonPath: string | null | undefined): AuthoredLandmark[] {
  if (!heroesJsonPath || !existsSync(heroesJsonPath)) return []
  const core = openCore(wasmPath)
  loadLandmarksInto(core)
  const heroes: Landmark[] = JSON.parse(readFileSync(heroesJsonPath, 'utf8')) // (this folder's own heroes.json, or the build's copy)
  const out: AuthoredLandmark[] = []
  for (const h of heroes) {
    if (h.only === 'night') continue
    const at = place(...h.at), to = place(...h.toward)
    const turn = Math.atan2(to.z - at.z, to.x - at.x)
    const cos = Math.cos(turn), sin = Math.sin(turn)
    const reach = [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(h.sort, i))
    if (reach.some(Number.isNaN)) continue
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const u of [reach[0], reach[3]]) for (const w of [reach[2], reach[5]]) {
      const wx = at.x + (u * cos - w * sin) * 10
      const wz = at.z + (u * sin + w * cos) * 10
      if (wx < x0) x0 = wx; if (wx > x1) x1 = wx
      if (wz < z0) z0 = wz; if (wz > z1) z1 = wz
    }
    out.push({
      name: h.name,
      sort: h.sort,
      at: [at.x, at.z],
      cos,
      sin,
      reach,
      box: [Math.floor(x0), Math.floor(z0), Math.ceil(x1), Math.ceil(z1)],
    })
  }
  return out
}

/**
 * Selects which `special` outlines need to keep their surveyed faces in a whole-city bake:
 * `special === 1` (Coit Tower) and `special === 2` (Transamerica Pyramid) are always tile-drawn landmarks;
 * higher `special` codes (e.g. `3` tall office lobby, `4` church) are kept only if no generated house replaces them.
 */
export function selectProtectedSpecials(specials: SpecialOutline[], pack: Pick<HousePack, 'count' | 'valid' | 'boxes'>): ProtectedSpecial[] {
  const out: ProtectedSpecial[] = []
  for (const s of specials) {
    if (s.special === 1 || s.special === 2) {
      out.push({ ...s, name: s.special === 1 ? 'Coit Tower' : 'Transamerica Pyramid' })
      continue
    }
    // Check whether an exact or matching house box exists in `pack`
    const [sx0, sz0, sx1, sz1] = s.box
    let replaced = false
    for (let i = 0; i < pack.count; i++) {
      if (!pack.valid[i]) continue
      const b0 = pack.boxes[i * 4], b1 = pack.boxes[i * 4 + 1], b2 = pack.boxes[i * 4 + 2], b3 = pack.boxes[i * 4 + 3]
      if (Math.abs(b0 - sx0) < 25 && Math.abs(b2 - sx1) < 25 && Math.abs(b1 - sz0) < 25 && Math.abs(b3 - sz1) < 25) {
        replaced = true
        break
      }
    }
    if (!replaced) out.push({ ...s, name: `special-${s.special}` })
  }
  return out
}

/** Spatial hash over a tile's loaded houses (`cell = 500` = 50 m buckets) for O(1) lot and overhang lookups. */
function makeHouseSpatialGrid(list: PlacedHouse[]) {
  const BUCKET = 500
  const map = new Map<string, number[]>()
  for (let i = 0; i < list.length; i++) {
    const h = list[i]
    const bx0 = Math.floor((Math.min(h.box[0], h.wx0) - 100) / BUCKET)
    const bx1 = Math.floor((Math.max(h.box[2], h.wx1) + 100) / BUCKET)
    const bz0 = Math.floor((Math.min(h.box[1], h.wz0) - 100) / BUCKET)
    const bz1 = Math.floor((Math.max(h.box[3], h.wz1) + 100) / BUCKET)
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let bz = bz0; bz <= bz1; bz++) {
        const k = `${bx}_${bz}`
        let arr = map.get(k)
        if (!arr) map.set(k, (arr = []))
        arr.push(i)
      }
    }
  }
  return {
    candidates(mx: number, mz: number) {
      return map.get(`${Math.floor(mx / BUCKET)}_${Math.floor(mz / BUCKET)}`) ?? null
    },
  }
}

function inHouseLot(core: Pick<OfflineCore, 'hero_owns_tree'>, h: PlacedHouse, wx: number, wz: number) {
  if (wx < h.wx0 - 15 || wx > h.wx1 + 15 || wz < h.wz0 - 15 || wz > h.wz1 + 15) return false
  const dx = wx - h.x, dz = wz - h.z
  const u = (dx * h.cos + dz * h.sin) * 0.1
  const w = (dz * h.cos - dx * h.sin) * 0.1
  if (u < h.reach[0] - 1 || u > h.reach[3] + 1 || w < h.reach[2] - 1 || w > h.reach[5] + 1) return false
  return core.hero_owns_tree(h.sort, u, w) !== 0
}

/** Bakes one building at full 3D `step` detail + Band 0 backing shell, emitting sections belonging to `onlyTileKey` (or all tiles when null). */
export function bakeTallHouse(
  core: Pick<OfflineCore, 'memory' | 'hero_faces' | 'hero_faces_at'>,
  house: LoadedHouse,
  step: number,
  onlyTileKey: string | null = null,
  precomputedTwo: Uint32Array | null = null,
  precomputedGrid: HouseGrid | null = null,
): { sections: BakedSection[]; facesByBand: number[]; heightM: number } {
  const s = step / 10
  const box = house.reach
  const low = precomputedGrid ? precomputedGrid.low : [0, 1, 2].map((a) => Math.floor(box[a] / s) * s) as Vec3
  const cells = precomputedGrid ? precomputedGrid.cells : [0, 1, 2].map((a) => Math.min(1023, Math.ceil((box[a + 3] - low[a]) / s - 1e-6))) as Vec3
  let two = precomputedTwo
  if (!two) {
    const from = low.map((v) => Math.round(v / s)) as Vec3
    const wordsCount = core.hero_faces(house.sort, step, ...from, ...cells)
    if (!wordsCount) return { sections: [], facesByBand: [0, 0, 0], heightM: Math.max(0, box[4] - Math.max(0, box[1])) }
    two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), wordsCount).slice()
  }
  const merged = mergeHouseFaces2D(two, ...cells)
  const pos: Vec3 = [
    round2(house.x + (low[0] * house.cos - low[2] * house.sin) * 10),
    round2(house.y + low[1] * 10),
    round2(house.z + (low[0] * house.sin + low[2] * house.cos) * 10),
  ]
  const c0 = [round6(house.cos), 0, round6(house.sin)]
  const c2 = [round6(-house.sin), 0, round6(house.cos)]
  const faceId = HOUSE_FACE_ID + house.origIndex
  const rawList: number[] = []
  const maxBand1Area = (BANDS[0] - 0.05) * (BANDS[0] - 0.05) // keep detailed faces strictly < 4.0 m (Band 1/2)
  const emitDetailedFace = (f: MergedFace, rgbStyle: number) => {
    const areaM2 = f.w * f.h * s * s
    const style = rgbStyle >>> 24
    if (style === FAR_LAMP || areaM2 < maxBand1Area || (f.w <= 1 && f.h <= 1)) {
      const idx = rawList.length
      rawList.length += 5
      packMergedFace(rawList, idx, f, step, faceId, rgbStyle)
      return
    }
    // Split large detailed faces along their longer dimension so Band 1 carries full `step` detail without
    // polluting Band 0 (where the watertight `house-far` backing shell draws unoccluded procedural windows).
    let nx = 1, ny = 1
    while (Math.ceil(f.w / nx) * Math.ceil(f.h / ny) * s * s >= maxBand1Area) {
      if (Math.ceil(f.w / nx) >= Math.ceil(f.h / ny) && nx < f.w) nx++
      else if (ny < f.h) ny++
      else if (nx < f.w) nx++
      else break
    }
    for (let iy = 0; iy < ny; iy++) {
      const r0 = f.r + Math.floor((iy * f.h) / ny)
      const r1 = f.r + Math.floor(((iy + 1) * f.h) / ny)
      if (r1 <= r0) continue
      for (let ix = 0; ix < nx; ix++) {
        const c0i = f.c + Math.floor((ix * f.w) / nx)
        const c1i = f.c + Math.floor(((ix + 1) * f.w) / nx)
        if (c1i <= c0i) continue
        const idx = rawList.length
        rawList.length += 5
        packMergedFace(rawList, idx, { ...f, c: c0i, r: r0, w: c1i - c0i, h: r1 - r0 }, step, faceId, rgbStyle)
      }
    }
  }
  for (let i = 0; i < merged.length; i++) {
    const f = merged[i]
    const [r, g, b] = kindRgb(f.kind)
    const style = kindStyle(f.kind)
    const rgbStyle = ((r << 16) | (g << 8) | b | (style << 24)) >>> 0
    emitDetailedFace(f, rgbStyle)
  }
  const raw = new Uint32Array(rawList)

  const outSections: BakedSection[] = []
  const facesByBand = [0, 0, 0]
  const addSectionWords = (words: Uint32Array<ArrayBuffer>, count: number, cell: number, layer: string) => {
    const byTileBand = new Map<string, RankedFace[]>()
    for (let f = 0; f < count; f++) {
      const o = f * 5
      const e = extent(words[o], words[o + 1], words[o + 2])
      const wx = pos[0] + (c0[0] * e.x0 + c2[0] * e.z0) * cell
      const wz = pos[2] + (c0[2] * e.x0 + c2[2] * e.z0) * cell
      const tileKey = `${Math.floor(wx / SIZE)}_${Math.floor(wz / SIZE)}`
      if (onlyTileKey && tileKey !== onlyTileKey) continue
      const sz = sizeOf(e, cell)
      const band = BANDS.findIndex((least) => sz >= least)
      const bk = `${tileKey}|${band}`
      let list = byTileBand.get(bk)
      if (!list) byTileBand.set(bk, (list = []))
      list.push([f, sz, wayOf(words[o + 2])])
    }
    for (const [bk, list] of byTileBand) {
      const [tileKey, bandStr] = bk.split('|')
      const band = Number(bandStr)
      list.sort((p, q) => p[2] - q[2] || q[1] - p[1] || p[0] - q[0])
      const sorted = new Uint32Array(list.length * 5)
      for (let k = 0; k < list.length; k++) {
        const f = list[k][0]
        sorted.set(words.subarray(f * 5, f * 5 + 5), k * 5)
      }
      facesByBand[band] += list.length
      outSections.push({
        tileKey,
        band,
        houseIndex: house.origIndex,
        frame: { layer, pos, cell, c0, c2, uw: [0, 0] },
        words: sorted,
        count: list.length,
      })
    }
  }

  let minIy = 1024, maxIy = -1
  for (let i = 0; i < two.length; i += 2) {
    const iy = (two[i] >>> 10) & 1023
    if (iy < minIy) minIy = iy
    if (iy > maxIy) maxIy = iy
  }
  const heightM = maxIy >= minIy ? (maxIy - minIy + 1) * s : Math.max(0, box[4] - Math.max(0, box[1]))
  const { wallRgb, roofRgb, wallStyle } = dominantFinish(merged, step, heightM, house.styleByte ?? 0)
  const backing = buildBackingFaces(two, ...cells, step, faceId, wallRgb, roofRgb, wallStyle)
  if (backing) addSectionWords(backing.words, backing.count, backing.cell, 'house-far')
  addSectionWords(raw, raw.length / 5, step, 'house')

  return { sections: outSections, facesByBand, heightM }
}

/** Greedy 2D maximal-rectangle merge over a flat cell grid with integer/string key callback (`null` = empty). */
function mergeGrid2D(W: number, H: number, keyAt: (c: number, r: number) => string | null) {
  const used = new Uint8Array(W * H)
  const out: { c: number; r: number; w: number; h: number }[] = []
  for (let r = 0; r < H; r++) {
    let c = 0
    while (c < W) {
      const idx = r * W + c
      if (used[idx]) { c++; continue }
      const k = keyAt(c, r)
      if (k === null) { c++; continue }
      let w = 1
      while (c + w < W && w < 1023 && !used[r * W + c + w] && keyAt(c + w, r) === k) w++
      let h = 1
      outer: while (r + h < H && h < 1023) {
        const ro = (r + h) * W
        for (let dx = 0; dx < w; dx++) {
          if (used[ro + c + dx] || keyAt(c + dx, r + h) !== k) break outer
        }
        h++
      }
      for (let dy = 0; dy < h; dy++) {
        const ro = (r + dy) * W
        for (let dx = 0; dx < w; dx++) used[ro + c + dx] = 1
      }
      out.push({ c, r, w, h })
      c += w
    }
  }
  return out
}

/**
 * Scans `core.hero_faces` output `two` into a local 2.5D top-elevation grid and dominant wall/roof kinds (shared by
 * `extractLowHouseColumnMap` for FAR1 low houses and `extractHouseCoarse` for BAY1 coarse tiles).
 */
export function scanHouseSurface(house: Pick<LoadedHouse, 'y'>, two: ArrayLike<number>, low: Vec3, s: number, nu: number, nw: number, { quantizeY = 0 }: { quantizeY?: number } = {}) {
  const topArr = new Int16Array(nu * nw).fill(-32768)
  let minBot = 32767
  const wallArea: KindAreas = new Map(), glassAreaMap: KindAreas = new Map(), anyGlassMap: KindAreas = new Map()
  const roofArea: KindAreas = new Map(), roofAllArea: KindAreas = new Map()
  let glassA = 0, wallA = 0
  for (let i = 0; i < two.length; i += 2) {
    const a = two[i], b = two[i + 1]
    const ix = a & 1023, iy = (a >>> 10) & 1023, iz = (a >>> 20) & 1023
    const len = b & 255, axis = (b >>> 8) & 3, side = (b >>> 10) & 1, kind = b >>> 16
    const mat = kind & 15
    if (axis === 1) {
      if (side === 1) {
        roofAllArea.set(kind, (roofAllArea.get(kind) ?? 0) + len)
        if (mat !== GLASS && mat !== LAMP) roofArea.set(kind, (roofArea.get(kind) ?? 0) + len)
        const rawTop = house.y + (low[1] + (iy + 1) * s) * 10
        const top10 = quantizeY ? Math.round(rawTop / quantizeY) * quantizeY : Math.round(rawTop)
        const rowOff = iz * nu
        for (let d = 0; d < len; d++) {
          const p = rowOff + ix + d
          if (top10 > topArr[p]) topArr[p] = top10
        }
      } else {
        const rawBot = house.y + (low[1] + iy * s) * 10
        const bot10 = quantizeY ? Math.floor(rawBot / quantizeY) * quantizeY : Math.floor(rawBot)
        if (bot10 < minBot) minBot = bot10
      }
    } else {
      if (mat === GLASS) {
        glassA += len
        wallA += len
        const clean = kind & 0xff0f
        anyGlassMap.set(clean, (anyGlassMap.get(clean) ?? 0) + len)
        if ((kind & CHARGED) === 0 && (kind >>> 8) !== 0) {
          glassAreaMap.set(clean, (glassAreaMap.get(clean) ?? 0) + len)
        }
      } else if (mat !== LAMP) {
        wallArea.set(kind, (wallArea.get(kind) ?? 0) + len)
        wallA += len
      }
      const rawBot = house.y + (low[1] + iy * s) * 10
      const rawTop = house.y + (low[1] + (iy + 1) * s) * 10
      const bot10 = quantizeY ? Math.floor(rawBot / quantizeY) * quantizeY : Math.floor(rawBot)
      const top10 = quantizeY ? Math.round(rawTop / quantizeY) * quantizeY : Math.round(rawTop)
      if (bot10 < minBot) minBot = bot10
      if (axis === 2) {
        const rowOff = iz * nu
        for (let d = 0; d < len; d++) {
          const p = rowOff + ix + d
          if (top10 > topArr[p]) topArr[p] = top10
        }
      } else {
        for (let d = 0; d < len; d++) {
          const p = (iz + d) * nu + ix
          if (top10 > topArr[p]) topArr[p] = top10
        }
      }
    }
  }
  const finish = resolveDominantKinds(
    wallArea,
    glassAreaMap.size ? glassAreaMap : anyGlassMap,
    roofArea,
    roofAllArea,
    glassA,
    wallA,
  )
  return { topArr, minBot, glassA, wallA, finish }
}

/** A house's tops from above, metres apart by `s` along its own axes from `low`: `topArr` in cells over the sea, -32768 where it has nothing. */
export interface HouseTops extends Pick<LoadedHouse, 'origIndex' | 'x' | 'y' | 'z' | 'cos' | 'sin'> {
  low: Vec3
  s: number
  nu: number
  nw: number
  topArr: Int16Array<ArrayBuffer>
}
/** What a coarse tile takes of a house. `roofTint` is a palette index, 0 for plain roofing. */
export interface HouseCoarse extends HouseTops { wallKind: number; roofTint: number; roofKind: number; glassShare: number; heightM: number }
/** What a low house brings to its tile's shared heightfield. The colours are 0xrrggbb. */
interface LowHouse extends HouseTops { minBot: number; wallRgb: number; roofRgb: number; wallStyle: number }

/**
 * Extracts a single loaded house's exact 2.5D top heightmap and dominant coarse wall kind / roof tint using the same
 * `core.hero_faces` sampling and dominant-finish logic as `processWholeCityTile`.
 */
export function extractHouseCoarse(core: Pick<OfflineCore, 'memory' | 'hero_faces' | 'hero_faces_at'>, house: LoadedHouse, tallStep = 8): HouseCoarse | null {
  const reachH = Math.max(0, house.reach[4] - Math.max(0, house.reach[1]))
  const sampleStep = reachH >= TALL_DETAIL_M ? tallStep : LOW_SAMPLE_STEP
  const s = sampleStep / 10
  const low = [0, 1, 2].map((a) => Math.floor(house.reach[a] / s) * s) as Vec3
  const from = low.map((v) => Math.round(v / s)) as Vec3
  const cells = [0, 1, 2].map((a) => Math.min(1023, Math.ceil((house.reach[a + 3] - low[a]) / s - 1e-6))) as Vec3
  const wc = core.hero_faces(house.sort, sampleStep, ...from, ...cells)
  if (!wc) return null
  const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), wc)
  const { topArr, finish } = scanHouseSurface(house, two, low, s, cells[0], cells[2], { quantizeY: 0 })
  return {
    origIndex: house.origIndex,
    x: house.x,
    y: house.y,
    z: house.z,
    cos: house.cos,
    sin: house.sin,
    low,
    s,
    nu: cells[0],
    nw: cells[2],
    topArr,
    wallKind: finish.coarseWallKind,
    roofTint: finish.roofTint,
    roofKind: finish.roofKind,
    glassShare: finish.glassShare,
    heightM: reachH,
  }
}

/** Extracts a low house's local 2.5D heightmap and dominant wall/roof finish from `core.hero_faces` output `two`. */
function extractLowHouseColumnMap(house: LoadedHouse, two: Uint32Array, low: Vec3, s: number, nu: number, nw: number, actualH: number): LowHouse {
  const { topArr, minBot: rawMinBot, glassA, wallA, finish } = scanHouseSurface(house, two, low, s, nu, nw, { quantizeY: LOW_YQ })
  let minBot = rawMinBot
  const [wr, wg, wb] = finish.wallRgb
  const [rr, rg, rb] = finish.roofRgb
  const wallRgb = packRgb(wr, wg, wb)
  const roofRgb = packRgb(rr, rg, rb)
  // Procedural window style for low houses (<24m): readable anti-aliased window rows at 500-1000m by day & warm lit at night.
  // Blank industrial (`Works` style with <4% glass) stays windowless (`style = 0`).
  const wallStyle = (house.styleByte === STYLE_WORKS && glassA / Math.max(1, wallA) < 0.04)
    ? 0
    : actualH >= 18 ? 3 : actualH >= 11 ? 2 : 1
  if (minBot === 32767) minBot = Math.max(0, Math.floor(house.y / 40) * 40)
  else minBot = Math.max(0, Math.floor(minBot / 40) * 40)
  // Snap minor <= 2.0 m parapet/stair-bulkhead/dormer roof variations to the house's dominant roof height while keeping
  // multi-storey setbacks (>= 3 m) intact. Cuts low-house Band-0 fragmentation sharply.
  const hist = new Map<number, number>()
  let modeTop = -32768, modeCnt = 0
  for (let p = 0; p < topArr.length; p++) {
    const t = topArr[p]
    if (t === -32768) continue
    const c = (hist.get(t) ?? 0) + 1
    hist.set(t, c)
    if (c > modeCnt || (c === modeCnt && t > modeTop)) { modeCnt = c; modeTop = t }
  }
  if (modeTop !== -32768) {
    for (let p = 0; p < topArr.length; p++) {
      const t = topArr[p]
      if (t !== -32768 && Math.abs(t - modeTop) <= 20) topArr[p] = modeTop
    }
  }
  return {
    origIndex: house.origIndex,
    x: house.x, y: house.y, z: house.z,
    cos: house.cos, sin: house.sin,
    low, s, nu, nw, topArr, minBot, wallRgb, roofRgb, wallStyle,
  }
}

/**
 * Bakes all low houses (`< 24 m`) touching `tk` into shared angle-bucket 2.5D heightfield `layer: 'house'` sections.
 * Uses global 4.5-degree buckets (`0` and `45` exact; `85.5` aligned to SF's street grid) snapped to a global 1.0 m
 * lattice so rowhouse party walls cancel out, tile seams are seamless, roofs/walls carry their own colours + procedural
 * window rows, and zero sub-1m Band-2 flicker faces are emitted.
 */
function bakeLowBucketsForTile(tk: string, lowHouses: LowHouse[]): BakedSection[][] {
  if (!lowHouses.length) return [[], [], []]
  const [tx, tz] = tk.split('_').map(Number)
  const tileX0 = tx * SIZE, tileZ0 = tz * SIZE, tileX1 = tileX0 + SIZE, tileZ1 = tileZ0 + SIZE

  const buckets = new Map<number, LowHouse[]>()
  for (const h of lowHouses) {
    const turn = Math.atan2(h.sin, h.cos)
    const deg90 = (((turn * 180) / Math.PI) % 90 + 90) % 90
    const bin = Math.round(deg90 / ANGLE_STEP) % ANGLE_BINS
    let list = buckets.get(bin)
    if (!list) buckets.set(bin, (list = []))
    list.push(h)
  }

  const outByBand: BakedSection[][] = [[], [], []]
  for (const bin of [...buckets.keys()].sort((a, b) => a - b)) {
    const list = buckets.get(bin)!
    const deg = bin * ANGLE_STEP
    const rad = (deg * Math.PI) / 180
    const c0x = Math.cos(rad), c0z = Math.sin(rad)
    const c2x = -c0z, c2z = c0x

    let uMin = Infinity, uMax = -Infinity, wMin = Infinity, wMax = -Infinity
    for (const wx of [tileX0 - 30, tileX1 + 30]) {
      for (const wz of [tileZ0 - 30, tileZ1 + 30]) {
        const u = wx * c0x + wz * c0z
        const w = wx * c2x + wz * c2z
        if (u < uMin) uMin = u; if (u > uMax) uMax = u
        if (w < wMin) wMin = w; if (w > wMax) wMax = w
      }
    }
    // Snap origin to global LOW_CELL lattice so adjacent tiles agree bit-for-bit at the seam.
    const u0 = Math.floor(uMin / LOW_CELL) * LOW_CELL
    const w0 = Math.floor(wMin / LOW_CELL) * LOW_CELL
    const U = Math.ceil((uMax - u0) / LOW_CELL) + 1
    const W = Math.ceil((wMax - w0) / LOW_CELL) + 1
    const posX = u0 * c0x + w0 * c2x
    const posZ = u0 * c0z + w0 * c2z

    const topG = new Int16Array(U * W).fill(-32768)
    const botG = new Int16Array(U * W).fill(32767)
    const wallG = new Uint32Array(U * W)
    const roofG = new Uint32Array(U * W)
    const idG = new Uint32Array(U * W)
    let any = false

    for (const h of list) {
      let hu0 = Infinity, hu1 = -Infinity, hw0 = Infinity, hw1 = -Infinity
      for (const lu of [h.low[0], h.low[0] + h.nu * h.s]) {
        for (const lw of [h.low[2], h.low[2] + h.nw * h.s]) {
          const wx = h.x + (lu * h.cos - lw * h.sin) * 10
          const wz = h.z + (lu * h.sin + lw * h.cos) * 10
          const gu = ((wx - posX) * c0x + (wz - posZ) * c0z) / LOW_CELL
          const gw = ((wx - posX) * c2x + (wz - posZ) * c2z) / LOW_CELL
          if (gu < hu0) hu0 = gu; if (gu > hu1) hu1 = gu
          if (gw < hw0) hw0 = gw; if (gw > hw1) hw1 = gw
        }
      }
      const iu0 = Math.max(0, Math.floor(hu0)), iu1 = Math.min(U - 1, Math.ceil(hu1))
      const iw0 = Math.max(0, Math.floor(hw0)), iw1 = Math.min(W - 1, Math.ceil(hw1))
      const wallWord = (h.wallRgb | (h.wallStyle << 24)) >>> 0
      const roofWord = h.roofRgb >>> 0
      // Compact 4-bit per-house night-window seed (16 patterns x 4 orientations = 64 facade seeds); compresses cleanly in Brotli.
      const fid = (HOUSE_FACE_ID + (h.origIndex & 15)) >>> 0
      for (let gw = iw0; gw <= iw1; gw++) {
        for (let gu = iu0; gu <= iu1; gu++) {
          const wx = posX + (c0x * (gu + 0.5) + c2x * (gw + 0.5)) * LOW_CELL
          const wz = posZ + (c0z * (gu + 0.5) + c2z * (gw + 0.5)) * LOW_CELL
          const dx = wx - h.x, dz = wz - h.z
          const lu = (dx * h.cos + dz * h.sin) * 0.1
          const lw = (dz * h.cos - dx * h.sin) * 0.1
          const hi = Math.floor((lu - h.low[0]) / h.s)
          const hj = Math.floor((lw - h.low[2]) / h.s)
          if (hi < 0 || hi >= h.nu || hj < 0 || hj >= h.nw) continue
          const t = h.topArr[hj * h.nu + hi]
          if (t === -32768) continue
          const gp = gw * U + gu
          if (t > topG[gp]) {
            topG[gp] = t
            botG[gp] = Math.min(botG[gp], h.minBot)
            wallG[gp] = wallWord
            roofG[gp] = roofWord
            idG[gp] = fid
            any = true
          }
        }
      }
    }
    if (!any) continue

    const owned = new Uint8Array(U * W)
    let ownedCount = 0
    for (let gw = 0; gw < W; gw++) {
      for (let gu = 0; gu < U; gu++) {
        const gp = gw * U + gu
        if (topG[gp] === -32768) continue
        const wx = posX + (c0x * (gu + 0.5) + c2x * (gw + 0.5)) * LOW_CELL
        const wz = posZ + (c0z * (gu + 0.5) + c2z * (gw + 0.5)) * LOW_CELL
        if (wx >= tileX0 && wx < tileX1 && wz >= tileZ0 && wz < tileZ1) {
          owned[gp] = 1
          ownedCount++
        }
      }
    }
    if (!ownedCount) continue

    const rawFaces: number[] = []
    // 1. Merged roofs (axis = 0, side = 1)
    const roofRects = mergeGrid2D(U, W, (c, r) => {
      const p = r * U + c
      if (!owned[p]) return null
      return `${topG[p]}|${roofG[p]}`
    })
    for (const rc of roofRects) {
      const p = rc.r * U + rc.c
      const yTop = Math.max(0, topG[p])
      rawFaces.push(
        (rc.c | (rc.r << 11) | (rc.w << 22)) >>> 0,
        (yTop | (yTop << 16)) >>> 0,
        (rc.h | (0 << 10) | (1 << 12)) >>> 0,
        roofG[p],
        0, // Roofs have style=0 and never read `in.id` in `far.ts`; zero IDs compress cleanly.
      )
    }

    // 2. Merged walls on all 4 cardinal directions of the bucket grid
    const wallSides = [
      [1, 0, 1, 1],
      [-1, 0, 1, 0],
      [0, 1, 2, 1],
      [0, -1, 2, 0],
    ]
    for (const [du, dw, axis, side] of wallSides) {
      if (axis === 2) {
        for (let r = 0; r < W; r++) {
          let c = 0
          while (c < U) {
            const p = r * U + c
            if (!owned[p]) { c++; continue }
            const nr = r + dw
            const nTop = (nr >= 0 && nr < W) ? topG[nr * U + c] : -32768
            const yTop = Math.max(0, topG[p])
            const yBot = nTop === -32768 ? Math.max(0, Math.min(botG[p], yTop)) : Math.max(0, nTop)
            if (yTop - yBot < LOW_YQ) { c++; continue }
            // A 1.0 m height step within the same building is a sloped/gabled roof step, not a windowed wall.
            const isSlope = nTop !== -32768 && idG[nr * U + c] === idG[p] && (yTop - yBot) <= LOW_YQ
            const col = isSlope ? roofG[p] : wallG[p]
            const fid = idG[p]
            let len = 1
            while (c + len < U && len < 1023) {
              const p2 = r * U + c + len
              if (!owned[p2]) break
              const nTop2 = (nr >= 0 && nr < W) ? topG[nr * U + c + len] : -32768
              const yTop2 = Math.max(0, topG[p2])
              const yBot2 = nTop2 === -32768 ? Math.max(0, Math.min(botG[p2], yTop2)) : Math.max(0, nTop2)
              if (yTop2 !== yTop || yBot2 !== yBot) break
              const isSlope2 = nTop2 !== -32768 && idG[nr * U + c + len] === idG[p2] && (yTop2 - yBot2) <= LOW_YQ
              const col2 = isSlope2 ? roofG[p2] : wallG[p2]
              if (col2 !== col) break
              len++
            }
            rawFaces.push(
              (c | (r << 11) | (len << 22)) >>> 0,
              (yBot | (yTop << 16)) >>> 0,
              (1 | (2 << 10) | (side << 12)) >>> 0,
              col,
              fid,
            )
            c += len
          }
        }
      } else {
        for (let c = 0; c < U; c++) {
          let r = 0
          while (r < W) {
            const p = r * U + c
            if (!owned[p]) { r++; continue }
            const nc = c + du
            const nTop = (nc >= 0 && nc < U) ? topG[r * U + nc] : -32768
            const yTop = Math.max(0, topG[p])
            const yBot = nTop === -32768 ? Math.max(0, Math.min(botG[p], yTop)) : Math.max(0, nTop)
            if (yTop - yBot < LOW_YQ) { r++; continue }
            const isSlope = nTop !== -32768 && idG[r * U + nc] === idG[p] && (yTop - yBot) <= LOW_YQ
            const col = isSlope ? roofG[p] : wallG[p]
            const fid = idG[p]
            let len = 1
            while (r + len < W && len < 1023) {
              const p2 = (r + len) * U + c
              if (!owned[p2]) break
              const nTop2 = (nc >= 0 && nc < U) ? topG[(r + len) * U + nc] : -32768
              const yTop2 = Math.max(0, topG[p2])
              const yBot2 = nTop2 === -32768 ? Math.max(0, Math.min(botG[p2], yTop2)) : Math.max(0, nTop2)
              if (yTop2 !== yTop || yBot2 !== yBot) break
              const isSlope2 = nTop2 !== -32768 && idG[(r + len) * U + nc] === idG[p2] && (yTop2 - yBot2) <= LOW_YQ
              const col2 = isSlope2 ? roofG[p2] : wallG[p2]
              if (col2 !== col) break
              len++
            }
            rawFaces.push(
              (c | (r << 11) | (1 << 22)) >>> 0,
              (yBot | (yTop << 16)) >>> 0,
              (len | (1 << 10) | (side << 12)) >>> 0,
              col,
              fid,
            )
            r += len
          }
        }
      }
    }

    const fCount = rawFaces.length / 5
    if (!fCount) continue
    const perBand: RankedFace[][] = [[], [], []]
    for (let f = 0; f < fCount; f++) {
      const o = f * 5
      const sz = sizeOf(extent(rawFaces[o], rawFaces[o + 1], rawFaces[o + 2]), LOW_CELL)
      const band = BANDS.findIndex((least) => sz >= least)
      perBand[band].push([f, sz, wayOf(rawFaces[o + 2])])
    }
    // Use `layer: 'house-far'` so `far.ts` assigns `b.whole = 4` (its cells' own paint by day, `farPane`/`farSliver`, and the
    // release's procedural-window night gain 2.4 -> 1.5) while keeping generated low-house sections distinct from surveyed `layer: 'far'`.
    const frame: FarFrame = {
      layer: 'house-far',
      pos: [round2(posX), 0, round2(posZ)],
      cell: LOW_CELL,
      c0: [round6(c0x), 0, round6(c0z)],
      c2: [round6(c2x), 0, round6(c2z)],
      uw: [0, 0],
    }
    for (let band = 0; band < 3; band++) {
      const list = perBand[band]
      if (!list.length) continue
      list.sort((p, q) => p[2] - q[2] || q[1] - p[1] || p[0] - q[0])
      const sorted = new Uint32Array(list.length * 5)
      for (let k = 0; k < list.length; k++) {
        const o = list[k][0] * 5
        sorted[k * 5] = rawFaces[o]
        sorted[k * 5 + 1] = rawFaces[o + 1]
        sorted[k * 5 + 2] = rawFaces[o + 2]
        sorted[k * 5 + 3] = rawFaces[o + 3]
        sorted[k * 5 + 4] = rawFaces[o + 4]
      }
      outByBand[band].push({ tileKey: tk, band, frame, words: sorted, count: list.length })
    }
  }
  return outByBand
}

/** What every tile of a whole-city bake shares: a worker keeps it between tiles. */
export interface CityBake {
  core: OfflineCore
  /** The place's rules, which go before the houses of a tile. */
  wrl: Uint8Array
  pack: HousePack
  releaseDir: string
  /** Where changed files are written, or null to have them back. */
  outDir: string | null
  /** The cells a tall building is sampled at. */
  step?: number
  protectedSpecials?: ProtectedSpecial[]
  authoredLandmarks?: AuthoredLandmark[]
  /** To say how large the new files are compressed, too. */
  brotliQuality?: number | null
  tiles0?: TileList | null
  surveys?: GroundSurveys | null
}
/** One tile of it. */
export interface CityTileJob extends CityBake { tk: string; houseIndices: number[]; oldRecs: BandFiles }

/** An old face of no building that nothing explains, kept, and where it is. */
export interface AmbiguousFace { tile: string; band: number; layer: string; xM: number; zM: number; topM: number; rgb: string }
/** What became of one tile. Each list of numbers has one for each band. */
export interface CityTileResult {
  tk: string
  tileChanged: boolean
  nextRecs: BandFiles
  outFiles: Map<string, Buffer<ArrayBuffer>> | null
  ms: number
  tallCount: number
  lowCount: number
  tallFaces: number[]
  lowFaces: number[]
  treeCount: number
  treeFaces: number[]
  replacedOldTreeFaces: number[]
  groundFaces: number[]
  bridgeFaces: number[]
  replacedOldGroundFaces: number[]
  oldBandFaces: number[]
  newBandFaces: number[]
  oldBandRawBytes: number[]
  newBandRawBytes: number[]
  oldBandBrBytes: number[]
  newBandBrBytes: number[]
  removedOldFaces: number[]
  /** How many of the survey's faces stayed, by why. */
  keptReasons: Record<string, number>
  ambiguousExample: AmbiguousFace | null
}

/**
 * Processes a single tile in whole-city mode: loads ONLY the houses touching `tk` (+ margin) into `core`,
 * bakes tall (`>= 24 m`) buildings at full `step` detail and low (`< 24 m`) houses into shared angle-bucket 2.5D
 * heightfields, removes all non-landmark surveyed building faces while preserving ground/heroes/trees/piers/landmarks,
 * writes changed `.far` files directly to `outDir` (or returns buffers if `outDir` is null), and returns compact stats.
 */
export function processWholeCityTile({
  core, wrl, pack, tk, houseIndices, releaseDir, oldRecs, outDir,
  step = 8, protectedSpecials = [], authoredLandmarks = [], brotliQuality = null, tiles0 = null, surveys = null,
}: CityTileJob): CityTileResult {
  const t0 = performance.now()
  const [tx, tz] = tk.split('_').map(Number)
  const tileX0 = tx * SIZE, tileZ0 = tz * SIZE, tileX1 = tileX0 + SIZE, tileZ1 = tileZ0 + SIZE

  // 1. Load only the houses touching this tile (+ margin) into core.wasm.
  // Always reload `wrl` even when `houseIndices` is empty so `bay_trees` never sees houses left over from another tile.
  const list: PlacedHouse[] = []
  if (houseIndices.length) {
    const sub = buildSubsetHse(pack, houseIndices)
    give(core, Buffer.concat([wrl, sub]), core.world_rules_load, `tile ${tk}`)
    for (let k = 0; k < houseIndices.length; k++) {
      const origIndex = houseIndices[k]
      const sort = core.whole_house(k, 0)
      const x = core.whole_house(k, 1), y = core.whole_house(k, 2), z = core.whole_house(k, 3), turn = core.whole_house(k, 4)
      if (!Number.isFinite(sort)) throw new Error(`core did not register house ${origIndex} in tile ${tk}`)
      const reach = [0, 1, 2, 3, 4, 5].map((w) => core.hero_reach(sort, w))
      const cos = Math.cos(turn), sin = Math.sin(turn)
      let wx0 = Infinity, wx1 = -Infinity, wz0 = Infinity, wz1 = -Infinity
      for (const u of [reach[0], reach[3]]) for (const w of [reach[2], reach[5]]) {
        const wx = x + (u * cos - w * sin) * 10
        const wz = z + (u * sin + w * cos) * 10
        if (wx < wx0) wx0 = wx; if (wx > wx1) wx1 = wx
        if (wz < wz0) wz0 = wz; if (wz > wz1) wz1 = wz
      }
      const bOff = origIndex * 4
      const box: Box = [pack.boxes[bOff], pack.boxes[bOff + 1], pack.boxes[bOff + 2], pack.boxes[bOff + 3]]
      list.push({ origIndex, sort, x, y, z, cos, sin, reach, wx0, wz0, wx1, wz1, box, styleByte: pack.styles[origIndex] })
    }
  } else if (tiles0) {
    give(core, wrl, core.world_rules_load, `tile ${tk} (no houses)`)
  }
  const spatial = makeHouseSpatialGrid(list)

  // 2. Bake tall (>= 24 m actual height) and low (< 24 m) houses, plus core surveyed trees & ground for this tile
  const addedByBand: BakedSection[][] = [[], [], []]
  const lowMaps: LowHouse[] = []
  let tallCount = 0, lowCount = 0
  const tallFaces = [0, 0, 0], lowFaces = [0, 0, 0]

  const ring = loadTileL0Ring(core, releaseDir, tiles0, tx, tz)
  let treeBake: TreeBake, groundBake: GroundBake
  try {
    treeBake = bakeTreesForTile({ core, releaseDir, tiles0, tk, tileX0, tileZ0, ring })
    groundBake = bakeGroundForTile({
      core,
      surveys,
      ring,
      tk,
      tileX0,
      tileZ0,
      houseBoxes: list.map((h) => h.box),
    })
  } finally {
    dropTileL0Ring(core, ring)
  }
  const treeCount = treeBake.treeCount
  const treeFaces = treeBake.facesByBand
  const groundFaces = groundBake.groundFaces
  const bridgeFaces = groundBake.bridgeFaces
  for (let b = 0; b < 3; b++) {
    for (const sec of treeBake.sectionsByBand[b]) addedByBand[b].push(sec)
    for (const sec of groundBake.sectionsByBand[b]) addedByBand[b].push(sec)
  }

  for (const h of list) {
    const reachH = Math.max(0, h.reach[4] - Math.max(0, h.reach[1]))
    const isTallCand = reachH >= TALL_DETAIL_M
    const sampleStep = isTallCand ? step : LOW_SAMPLE_STEP
    const s = sampleStep / 10
    const low = [0, 1, 2].map((a) => Math.floor(h.reach[a] / s) * s) as Vec3
    const from = low.map((v) => Math.round(v / s)) as Vec3
    const cells = [0, 1, 2].map((a) => Math.min(1023, Math.ceil((h.reach[a + 3] - low[a]) / s - 1e-6))) as Vec3
    const wc = core.hero_faces(h.sort, sampleStep, ...from, ...cells)
    if (!wc) continue
    const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), wc).slice()
    let minIy = 1024, maxIy = -1
    for (let i = 0; i < two.length; i += 2) {
      const iy = (two[i] >>> 10) & 1023
      if (iy < minIy) minIy = iy
      if (iy > maxIy) maxIy = iy
    }
    const actualH = maxIy >= minIy ? (maxIy - minIy + 1) * s : 0
    if (isTallCand && actualH >= TALL_DETAIL_M) {
      const baked = bakeTallHouse(core, h, step, tk, two, { low, cells })
      const inThisTile = h.x >= tileX0 && h.x < tileX1 && h.z >= tileZ0 && h.z < tileZ1
      if (inThisTile) tallCount++
      for (const sec of baked.sections) {
        addedByBand[sec.band].push(sec)
        tallFaces[sec.band] += sec.count
      }
    } else {
      const inThisTile = h.x >= tileX0 && h.x < tileX1 && h.z >= tileZ0 && h.z < tileZ1
      if (inThisTile) lowCount++
      lowMaps.push(extractLowHouseColumnMap(h, two, low, s, cells[0], cells[2], actualH))
    }
  }
  const lowBucketSections = bakeLowBucketsForTile(tk, lowMaps)
  for (let b = 0; b < 3; b++) {
    for (const sec of lowBucketSections[b]) {
      addedByBand[b].push(sec)
      lowFaces[b] += sec.count
    }
  }

  // 3. Filter old release bands for this tile
  const tileSpecials = protectedSpecials.filter((s) =>
    !(s.box[2] < tileX0 - 60 || s.box[0] > tileX1 + 60 || s.box[3] < tileZ0 - 60 || s.box[1] > tileZ1 + 60))
  const tileHeroes = authoredLandmarks.filter((h) =>
    !(h.box[2] < tileX0 - 150 || h.box[0] > tileX1 + 150 || h.box[3] < tileZ0 - 150 || h.box[1] > tileZ1 + 150))

  const inAnySpecial = (mx: number, mz: number) => {
    for (const s of tileSpecials) {
      if (mx >= s.box[0] - 40 && mx <= s.box[2] + 40 && mz >= s.box[1] - 40 && mz <= s.box[3] + 40) return s.name
    }
    return null
  }
  const nearAnyHero = (mx: number, mz: number) => {
    for (const h of tileHeroes) {
      if (mx >= h.box[0] - 150 && mx <= h.box[2] + 150 && mz >= h.box[1] - 150 && mz <= h.box[3] + 150) return h.name
    }
    return null
  }
  const inAnyTightHouseBox = (mx: number, mz: number, pad = 0) => {
    const cands = spatial.candidates(mx, mz)
    if (!cands) return false
    for (let k = 0; k < cands.length; k++) {
      const b = list[cands[k]].box
      if (mx >= b[0] - pad && mx <= b[2] + pad && mz >= b[1] - pad && mz <= b[3] + pad) return true
    }
    return false
  }
  const inAnyLotOrOverhang = (mx: number, mz: number, topY: number, layer: string) => {
    const cands = spatial.candidates(mx, mz)
    if (!cands) return false
    for (let k = 0; k < cands.length; k++) {
      const h = list[cands[k]]
      // Inside house lot polygon or within 2.0 m of replaced building box
      if (mx >= h.box[0] - 20 && mx <= h.box[2] + 20 && mz >= h.box[1] - 20 && mz <= h.box[3] + 20) return true
      if (inHouseLot(core, h, mx, mz)) return true
      // Overhang columns and perimeter strips of replaced masses in both `far` and `near` layers
      if (layer === 'far' || layer === 'near') {
        const dy = (topY - h.y) * 0.1
        const isTall = h.reach[4] >= TALL_DETAIL_M
        const maxDy = isTall ? Math.max(h.reach[4] + 45, h.reach[4] * 2.5) : h.reach[4] + 45
        if (dy > 3 && dy <= maxDy) {
          const dx = mx - h.x, dz = mz - h.z
          const u = (dx * h.cos + dz * h.sin) * 0.1
          const v = (dz * h.cos - dx * h.sin) * 0.1
          const pad = dy > 6 ? (isTall ? 8.5 : 5.5) : 3.0
          if (u >= h.reach[0] - pad && u <= h.reach[3] + pad && v >= h.reach[2] - pad && v <= h.reach[5] + pad) return true
        }
      }
    }
    return false
  }

  // Decode all 3 bands of this tile (only ~1-5 MB total in RAM for one tile!)
  const decodedBands = oldRecs.map((rec) => {
    if (!rec) return null
    const p = join(releaseDir, rec.path)
    const raw = readFileSync(p)
    const brPath = `${p}.br`
    const oldBrBytes = existsSync(brPath) ? statSync(brPath).size : null
    return { rec, raw, oldBrBytes, decoded: readFaces(raw) }
  })

  // Pass A: classify every positive `bid` present in this tile to see which belong to protected landmarks
  const bidInfo = new Map<number, { total: number; skin: number; inBox: number; special: string | null; hero: string | null }>()
  for (const entry of decodedBands) {
    if (!entry) continue
    for (const s of entry.decoded.head.sections) {
      if (s.layer !== 'far' && s.layer !== 'near') continue
      const w = entry.decoded.words.subarray(s.start * 5, (s.start + s.count) * 5)
      for (let f = 0; f < s.count; f++) {
        const o = f * 5
        const bid = w[o + 4] & NUMBER
        if (!bid) continue
        let st = bidInfo.get(bid)
        if (!st) bidInfo.set(bid, (st = { total: 0, skin: 0, inBox: 0, special: null, hero: null }))
        st.total++
        if ((w[o + 2] >>> 29) & 1) st.skin++
        const e = extent(w[o], w[o + 1], w[o + 2])
        const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
        const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
        if (inAnyTightHouseBox(mx, mz, 0)) st.inBox++
        if (!st.special) st.special = inAnySpecial(mx, mz)
        if (!st.hero) st.hero = nearAnyHero(mx, mz)
      }
    }
  }
  const keepBidReason = new Map<number, string>()
  for (const [bid, st] of bidInfo) {
    if (st.skin > 0) keepBidReason.set(bid, 'surveySkin:Transamerica Pyramid')
    else if (st.special) keepBidReason.set(bid, `special:${st.special}`)
    else if (st.inBox / st.total < 0.05 && st.hero) keepBidReason.set(bid, `hero:${st.hero}`)
  }

  const tooHigh = treesTooHigh(decodedBands.map((e) => e?.decoded), tileX0, tileZ0)

  // Pass B: filter old faces, splice in new `layer: 'house'` sections, repack, write to disk
  const nextRecs = [...oldRecs]
  const outFiles: CityTileResult['outFiles'] = outDir ? null : new Map()
  let tileChanged = false
  const oldBandFaces = [0, 0, 0], newBandFaces = [0, 0, 0]
  const oldBandRawBytes = [0, 0, 0], newBandRawBytes = [0, 0, 0]
  const oldBandBrBytes = [0, 0, 0], newBandBrBytes = [0, 0, 0]
  const removedOldFaces = [0, 0, 0]
  const replacedOldTreeFaces = [0, 0, 0]
  const replacedOldGroundFaces = [0, 0, 0]
  const keptReasons: Record<string, number> = {} // reason -> count
  let ambiguousExample: AmbiguousFace | null = null
  const addKept = (reason: string, n = 1) => { keptReasons[reason] = (keptReasons[reason] ?? 0) + n }

  for (let band = 0; band < BANDS.length; band++) {
    const entry = decodedBands[band]
    const added = addedByBand[band]
    if (entry) {
      oldBandFaces[band] += entry.decoded.n
      oldBandRawBytes[band] += entry.raw.length
      if (entry.oldBrBytes !== null) oldBandBrBytes[band] += entry.oldBrBytes
    }
    if (!entry && !added.length) continue
    const oldHead = entry?.decoded.head
    const oldWords = entry?.decoded.words
    const sections: FarSection[] = []
    const chunks: Uint32Array[] = []
    let start = 0
    let removedHere = 0

    for (const s of oldHead?.sections ?? []) {
      const w = oldWords!.subarray(s.start * 5, (s.start + s.count) * 5)
      if (s.layer === 'hero' || s.layer === 'hero-coated') {
        const kept = w.slice()
        const at = start
        sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
        chunks.push(kept)
        start += s.count
        addKept(`layer:${s.layer}`, s.count)
        continue
      }
      if (s.layer.startsWith('ground') || s.layer === 'land') {
        if (groundBake.allQuadsCovered) {
          removedHere += s.count
          removedOldFaces[band] += s.count
          replacedOldGroundFaces[band] += s.count
          continue
        }
        if (!groundBake.coveredQuads) {
          const kept = w.slice()
          const at = start
          sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
          chunks.push(kept)
          start += s.count
          addKept(`layer:${s.layer}`, s.count)
          continue
        }
        // Partial L0 coverage tile: drop old lidar ground only in covered quadrants, preserve uncovered quadrants.
        const keepIndices: number[] = []
        for (let f = 0; f < s.count; f++) {
          const o = f * 5
          const e = extent(w[o], w[o + 1], w[o + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          if (groundBake.inCoveredQuad(mx, mz)) {
            removedHere++
            removedOldFaces[band]++
            replacedOldGroundFaces[band]++
          } else {
            keepIndices.push(f)
            addKept(`layer:${s.layer}`, 1)
          }
        }
        if (keepIndices.length === s.count) {
          const kept = w.slice()
          const at = start
          sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
          chunks.push(kept)
          start += s.count
        } else if (keepIndices.length > 0) {
          const kept = new Uint32Array(keepIndices.length * 5)
          for (let k = 0; k < keepIndices.length; k++) {
            const f = keepIndices[k]
            kept.set(w.subarray(f * 5, f * 5 + 5), k * 5)
          }
          const measured = measure(kept, s, start)
          if (!measured) throw new Error(`re-measuring filtered section ${s.layer} in ${tk}/${band} failed`)
          sections.push({
            layer: s.layer, pos: s.pos, cell: s.cell, c0: s.c0, c2: s.c2, uw: s.uw ?? [0, 0],
            start, count: keepIndices.length, runs: measured.runs, lo: measured.lo, hi: measured.hi,
          })
          chunks.push(kept)
          start += keepIndices.length
        }
        continue
      }
      if (s.layer === 'solid') {
        // Ina wedge church solid faces are surveyed building geometry replaced by generated buildings.
        removedHere += s.count
        removedOldFaces[band] += s.count
        continue
      }
      const keepIndices: number[] = []
      const crowns = s.layer.includes('crown')
      for (let f = 0; f < s.count; f++) {
        const o = f * 5
        const bid = w[o + 4] & NUMBER
        if (bid > 0 && !crowns) {
          const reason = keepBidReason.get(bid)
          if (reason) {
            keepIndices.push(f)
            addKept(reason, 1)
          } else {
            removedHere++
            removedOldFaces[band]++
          }
          continue
        }
        // bid === 0 in `far`, `near`, or `far-crown*`
        const rgb = w[o + 3] & 0xffffff
        const style = w[o + 3] >>> 24
        const e = extent(w[o], w[o + 1], w[o + 2])
        const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
        const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
        const topY = s.pos[1] + e.y1
        const coveredHere = groundBake.inCoveredQuad(mx, mz)
        if (crowns || isSurveyedTreeFace(rgb, style)) {
          const replacedByTree = treeBake.replaceMask.replaces(mx, mz)
          const ghostCanopy = coveredHere && (!groundBake.hasL0Canopy(mx, mz) || groundBake.onBridge(mx, mz))
          if (tooHigh(mx, mz, topY) || replacedByTree || ghostCanopy) {
            removedHere++
            removedOldFaces[band]++
            if (replacedByTree || ghostCanopy) replacedOldTreeFaces[band]++
            continue
          }
          keepIndices.push(f)
          addKept(crowns ? `layer:${s.layer}` : rgb === 0x544230 ? 'tree:bark' : 'tree:leafy', 1)
          continue
        }
        if (coveredHere || inAnyLotOrOverhang(mx, mz, topY, s.layer)) {
          removedHere++
          removedOldFaces[band]++
          if (coveredHere) replacedOldGroundFaces[band]++
        } else {
          keepIndices.push(f)
          addKept('bid0:non_tree_unclassified', 1)
          if (!ambiguousExample) {
            ambiguousExample = {
              tile: tk, band, layer: s.layer,
              xM: Math.round(mx * 0.1), zM: Math.round(mz * 0.1),
              topM: Number((topY * 0.1).toFixed(1)), rgb: rgb.toString(16).padStart(6, '0'),
            }
          }
        }
      }
      if (keepIndices.length === s.count) {
        const kept = w.slice()
        const at = start
        sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
        chunks.push(kept)
        start += s.count
      } else if (keepIndices.length > 0) {
        const kept = new Uint32Array(keepIndices.length * 5)
        for (let k = 0; k < keepIndices.length; k++) {
          const f = keepIndices[k]
          kept.set(w.subarray(f * 5, f * 5 + 5), k * 5)
        }
        const measured = measure(kept, s, start)
        if (!measured) throw new Error(`re-measuring filtered section ${s.layer} in ${tk}/${band} failed`)
        sections.push({
          layer: s.layer, pos: s.pos, cell: s.cell, c0: s.c0, c2: s.c2, uw: s.uw ?? [0, 0],
          start, count: keepIndices.length, runs: measured.runs, lo: measured.lo, hi: measured.hi,
        })
        chunks.push(kept)
        start += keepIndices.length
      }
    }

    for (const sec of added) {
      const measured = measure(sec.words, sec.frame, start)
      if (!measured) throw new Error(`measuring baked house section in ${tk}/${band} failed`)
      sections.push({
        ...sec.frame, start, count: sec.count, runs: measured.runs, lo: measured.lo, hi: measured.hi,
      })
      chunks.push(sec.words)
      start += sec.count
    }

    if (!removedHere && !added.length) {
      if (entry) {
        newBandFaces[band] += entry.decoded.n
        newBandRawBytes[band] += entry.raw.length
        if (entry.oldBrBytes !== null) newBandBrBytes[band] += entry.oldBrBytes
      }
      continue
    }

    tileChanged = true
    const relPath = entry?.rec.path ?? `far/${band}/${tk}.far`
    if (!start) {
      nextRecs[band] = null
      continue
    }
    const flat = new Uint32Array(start * 5)
    let at = 0
    for (const c of chunks) { flat.set(c, at); at += c.length }
    const styles = oldHead?.styles?.length ? oldHead.styles : DEFAULT_STYLES
    const baseHead: FarHead = oldHead
      ? { version: oldHead.version ?? 1, sections, styles, sun: oldHead.sun, grouped: true }
      : { version: 1, sections, styles, sun: null, grouped: true }
    // Preserve the input release's delta layout (`false` on today's SF release) so tiles decode cleanly without
    // requiring `page/brotli.wasm` (which `sf-overlay.mjs` does not serve).
    const delta = Boolean(oldHead?.delta)
    const body = packFaces(baseHead, new Uint8Array(flat.buffer), delta)
    newBandFaces[band] += start
    newBandRawBytes[band] += body.length
    if (brotliQuality !== null) {
      const br = brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length },
      })
      newBandBrBytes[band] += br.length
    }
    if (outDir) {
      const dest = join(outDir, relPath)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, body)
    } else {
      outFiles!.set(relPath, body)
    }
    nextRecs[band] = { path: relPath, bytes: body.length, sha256: sha(body) }
  }

  return {
    tk,
    tileChanged,
    nextRecs,
    outFiles,
    ms: Number((performance.now() - t0).toFixed(1)),
    tallCount,
    lowCount,
    tallFaces,
    lowFaces,
    treeCount,
    treeFaces,
    replacedOldTreeFaces,
    groundFaces,
    bridgeFaces,
    replacedOldGroundFaces,
    oldBandFaces,
    newBandFaces,
    oldBandRawBytes,
    newBandRawBytes,
    oldBandBrBytes,
    newBandBrBytes,
    removedOldFaces,
    keptReasons,
    ambiguousExample,
  }
}

/** A length of a bridge or, with both ends in one place, a pier: everything within the square root of `r2` cells of the line. */
interface BridgeStrip { ax: number; az: number; bx: number; bz: number; r2: number }

/** Parses `bay/bridges.bin` (`BRDG`) into a 50 m spatial grid of buffered span segments and piers for fast point queries. */
function loadBridgeIndex(bridgesPath: string | undefined, margin = 100) {
  if (!bridgesPath || !existsSync(bridgesPath)) return null
  const buf = readFileSync(bridgesPath)
  if (buf.length < 20 || buf.subarray(0, 4).toString('latin1') !== 'BRDG') return null
  const nSpans = buf.readInt32LE(8)
  const nPiers = buf.readInt32LE(16)
  let off = 20
  const BUCKET = 500
  const grid = new Map<string, BridgeStrip[]>()
  const addItem = (x0: number, z0: number, x1: number, z1: number, item: BridgeStrip) => {
    const bx0 = Math.floor(x0 / BUCKET), bx1 = Math.floor(x1 / BUCKET)
    const bz0 = Math.floor(z0 / BUCKET), bz1 = Math.floor(z1 / BUCKET)
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let bz = bz0; bz <= bz1; bz++) {
        const k = `${bx}_${bz}`
        let arr = grid.get(k)
        if (!arr) grid.set(k, (arr = []))
        arr.push(item)
      }
    }
  }
  for (let s = 0; s < nSpans; s++) {
    const m = buf.readUInt16LE(off + 4)
    off += 8
    let cx = buf.readInt32LE(off), cz = buf.readInt32LE(off + 4)
    let prevR = Math.max(buf[off + 12], buf[off + 13]) + margin
    off += 16
    for (let v = 1; v < m; v++) {
      const nx = cx + buf.readInt16LE(off), nz = cz + buf.readInt16LE(off + 2)
      const r = Math.max(prevR, Math.max(buf[off + 6], buf[off + 7]) + margin)
      off += 10
      const seg = { ax: cx, az: cz, bx: nx, bz: nz, r2: r * r }
      addItem(Math.min(cx, nx) - r, Math.min(cz, nz) - r, Math.max(cx, nx) + r, Math.max(cz, nz) + r, seg)
      cx = nx; cz = nz; prevR = Math.max(buf[off - 4], buf[off - 3]) + margin
    }
  }
  for (let p = 0; p < nPiers; p++) {
    const px = buf.readInt32LE(off), pz = buf.readInt32LE(off + 4), r = buf[off + 12] + margin
    off += 20
    addItem(px - r, pz - r, px + r, pz + r, { ax: px, az: pz, bx: px, bz: pz, r2: r * r })
  }
  return (x: number, z: number) => {
    const arr = grid.get(`${Math.floor(x / BUCKET)}_${Math.floor(z / BUCKET)}`)
    if (!arr) return false
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i]
      const dx = s.bx - s.ax, dz = s.bz - s.az
      const len2 = dx * dx + dz * dz
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2)) : 0
      const ex = x - (s.ax + dx * t), ez = z - (s.az + dz * t)
      if (ex * ex + ez * ez <= s.r2) return true
    }
    return false
  }
}

/** What the survey has on the ground at a place (cells). */
interface Surface { groundY: number; water: boolean; canopy: boolean }
/** The survey's surface at a place, or null where no tile has one. */
export type SurfaceAt = (x: number, z: number) => Surface | null
/** A level 0 tile's grids: the bare ground `g`, and the class of what is there, `cl`, each with its step, width and corner. */
interface TileSurface { gstep: number; gw: number; gx0: number; gz0: number; tstep: number; tw: number; tx0: number; tz0: number; g: Int16Array; cl: Uint8Array }

/** Lazily samples bare ground (`g`) and surface class (`cl`) from L0 `BAY1` tiles. */
function makeBaySurfaceSampler(releaseDir: string, tiles0: TileList | null | undefined): SurfaceAt | null {
  if (!tiles0) return null
  const cache = new Map<string, TileSurface | null>()
  const load = (tx: number, tz: number) => {
    const k = `${tx}_${tz}`
    if (cache.has(k)) return cache.get(k)
    const rec = tiles0[k]
    if (!rec) { cache.set(k, null); return null }
    const p = join(releaseDir, rec.path)
    if (!existsSync(p)) { cache.set(k, null); return null }
    let raw = readFileSync(p)
    if (raw.byteLength >= 4 && raw.subarray(0, 4).toString('latin1') !== 'BAY1') {
      try { raw = brotliDecompressSync(raw) } catch { cache.set(k, null); return null }
    }
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    if (raw.byteLength < 64 || dv.getInt32(0, true) !== 0x31594142) { cache.set(k, null); return null }
    const gstep = dv.getInt32(16, true), gw = dv.getInt32(20, true), gx0 = dv.getInt32(24, true), gz0 = dv.getInt32(28, true)
    const tstep = dv.getInt32(32, true), tw = dv.getInt32(36, true), tx0 = dv.getInt32(40, true), tz0 = dv.getInt32(44, true)
    const g = new Int16Array(raw.buffer, raw.byteOffset + 64, gw * gw)
    const cl = new Uint8Array(raw.buffer, raw.byteOffset + 64 + gw * gw * 2 + tw * tw * 2, tw * tw)
    const entry = { gstep, gw, gx0, gz0, tstep, tw, tx0, tz0, g, cl }
    cache.set(k, entry)
    return entry
  }
  return (x: number, z: number) => {
    const t = load(Math.floor(x / 2500), Math.floor(z / 2500))
    if (!t) return null
    const gi = Math.max(0, Math.min(t.gw - 1, Math.floor((x - t.gx0) / t.gstep)))
    const gj = Math.max(0, Math.min(t.gw - 1, Math.floor((z - t.gz0) / t.gstep)))
    const ti = Math.max(0, Math.min(t.tw - 1, Math.floor((x - t.tx0) / t.tstep)))
    const tj = Math.max(0, Math.min(t.tw - 1, Math.floor((z - t.tz0) / t.tstep)))
    const c = t.cl[tj * t.tw + ti]
    return { groundY: t.g[gj * t.gw + gi], water: (c & 7) === 5, canopy: (c & 8) !== 0 }
  }
}

/** What `auditWholeCityBid0` looks at: a listing's files, from `files`, `outDir` or the release itself, whichever has them first. */
export interface LeftoverAudit {
  releaseDir: string
  listing: Pick<FarListing, 'tiles'>
  outDir?: string | null
  files?: Map<string, Uint8Array> | null
  tiles0?: TileList | null
  bridgesPath?: string | null
  authoredLandmarks?: AuthoredLandmark[]
  protectedSpecials?: ProtectedSpecial[]
  surfaceAt?: SurfaceAt | null
  minHeightDm?: number
}

/**
 * Whole-city leftover guard (#2580): scans baked tiles for any `bid === 0` non-tree face in `far` or `near`
 * standing > `minHeightDm` (12 m) over bare ground, off water, canopy, bridges, and authored/protected landmarks.
 */
export function auditWholeCityBid0({
  releaseDir,
  listing,
  outDir = null,
  files = null,
  tiles0 = null,
  bridgesPath = null,
  authoredLandmarks = [],
  protectedSpecials = [],
  surfaceAt = null,
  minHeightDm = 120,
}: LeftoverAudit) {
  const sampleSurface = surfaceAt ?? makeBaySurfaceSampler(releaseDir, tiles0)
  const resolvedBridges = bridgesPath
    ?? [
      join(releaseDir, '../../../bay/bridges.bin'),
      join(releaseDir, '../../bay/bridges.bin'),
      join(releaseDir, '../bay/bridges.bin'),
      join(releaseDir, 'bay/bridges.bin'),
    ].find((p) => existsSync(p))
  const onBridge = loadBridgeIndex(resolvedBridges)

  const nearLandmark = (mx: number, mz: number) => {
    for (let i = 0; i < authoredLandmarks.length; i++) {
      const b = authoredLandmarks[i].box
      if (mx >= b[0] - 150 && mx <= b[2] + 150 && mz >= b[1] - 150 && mz <= b[3] + 150) return true
    }
    for (let i = 0; i < protectedSpecials.length; i++) {
      const b = protectedSpecials[i].box
      if (mx >= b[0] - 60 && mx <= b[2] + 60 && mz >= b[1] - 60 && mz <= b[3] + 60) return true
    }
    return false
  }

  let count = 0
  const spots = new Map<string, { count: number; sumX: number; sumZ: number; maxOverDm: number; tile: string }>() // 50 m cell key -> aggregate
  for (const tk of Object.keys(listing.tiles).sort()) {
    const recs = listing.tiles[tk]
    if (!recs) continue
    for (let band = 0; band < recs.length; band++) {
      const rec = recs[band]
      if (!rec) continue
      let bytes = files?.get(rec.path) ?? null
      if (!bytes) {
        const pOut = outDir ? join(outDir, rec.path) : null
        const p = pOut && existsSync(pOut) ? pOut : join(releaseDir, rec.path)
        if (!existsSync(p)) continue
        bytes = readFileSync(p)
      }
      const dec = readFaces(bytes)
      let tileGroundY = 0
      if (!sampleSurface) {
        for (const s of dec.head.sections) {
          if (s.layer === 'ground' && s.count > 0) {
            const w = dec.words.subarray(s.start * 5, (s.start + 1) * 5)
            tileGroundY = s.pos[1] + (w[1] >>> 16)
            break
          }
        }
      }
      for (const s of dec.head.sections) {
        if (s.layer !== 'far' && s.layer !== 'near') continue
        const w = dec.words.subarray(s.start * 5, (s.start + s.count) * 5)
        for (let f = 0; f < s.count; f++) {
          const o = f * 5
          if ((w[o + 4] & NUMBER) !== 0) continue
          const rgb = w[o + 3] & 0xffffff
          const style = w[o + 3] >>> 24
          if (rgb === 0x544230 || isSurveyedTreeFace(rgb, style)) continue
          const e = extent(w[o], w[o + 1], w[o + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          const topY = s.pos[1] + e.y1
          let groundY = tileGroundY
          if (sampleSurface) {
            const surf = sampleSurface(mx, mz)
            if (!surf || surf.water || surf.canopy) continue
            groundY = surf.groundY
          }
          const overDm = topY - groundY
          if (overDm < minHeightDm) continue
          if (onBridge?.(mx, mz) || nearLandmark(mx, mz)) continue
          count++
          const sk = `${Math.floor(mx / 500)}_${Math.floor(mz / 500)}`
          let st = spots.get(sk)
          if (!st) spots.set(sk, (st = { count: 0, sumX: 0, sumZ: 0, maxOverDm: 0, tile: tk }))
          st.count++
          st.sumX += mx
          st.sumZ += mz
          if (overDm > st.maxOverDm) st.maxOverDm = overDm
        }
      }
    }
  }
  const clusters = [...spots.values()]
    .sort((a, b) => b.count - a.count || a.sumX - b.sumX)
    .slice(0, 25)
    .map((st) => ({
      xM: Math.round((st.sumX / st.count) * 0.1),
      zM: Math.round((st.sumZ / st.count) * 0.1),
      count: st.count,
      maxOverM: Number((st.maxOverDm * 0.1).toFixed(1)),
      tile: st.tile,
    }))
  return { count, spotCount: spots.size, clusters }
}
