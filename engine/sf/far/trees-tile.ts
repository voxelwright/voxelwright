// Per-tile far-face baking for surveyed SF street & park trees (#2836).
// Queries `core.bay_trees(x, z, size)` over each 500 m tile's level-0 `BAY1` packs,
// voxelizes stems, broadleaf lobe unions, and arched palm crowns into greedy-merged FAR1 faces
// in `layer: 'tree-crown'` (`farWhole() === 2`), emits an inscribed Band-0 proxy box for large
// trees, and builds a 16 m per-square mask to drop replaced old lidar canopy faces while keeping
// trunkless canopy (hills across the water, coastal scrub, squares without trunks).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import type { CoreExports } from '../../page/core-abi.d.ts'
import { give } from '../houses.ts'
import type { TileList } from '../place-rules.ts'
import { BANDS, SIZE, extent, sizeOf, wayOf, type FarFrame } from './codec.ts'
import type { LoadedPack, PlaceTest, TileRing } from './ground-tile.ts'
import { kindRgb, mergeHouseFaces2D, type BakedSection, type MergedFace, type RankedFace } from './houses-tile.ts'

/** A stem, a lobe of leaves or a palm's crown as the core tells of it, in cells: its middle, how far it reaches, its low and its top. */
export interface TreePart {
  part: number
  form: number
  x: number
  y: number
  z: number
  rx: number
  ry: number
  rz: number
  yaw: number
  foot: number
  top: number
}
/** A surveyed tree. A palm has a crown, any other its lobes. */
export interface SurveyedTree { id: number; form: number; leafKind: number; barkKind: number; stem: TreePart | null; lobes: TreePart[]; palm: TreePart | null }
/** The squares of a tile where the core's own trees take the place of the old faces. */
export interface TreeReplaceMask { wide: number; mask: Uint8Array; marked: number; replaces: PlaceTest }
/** A tile's trees as far sections. */
interface TreeSections { sectionsByBand: BakedSection[][]; facesByBand: number[]; treeCount: number; stemCount: number }
export interface TreeBake extends TreeSections { trees: SurveyedTree[]; replaceMask: TreeReplaceMask; loadedL0: number }

/** Wire stride (`i32` words) of `bay_trees` records (`core/src/bay/trees.rs` `TREE_STRIDE`). */
export const TREE_STRIDE = 12
/** Maximum wire records returned by one `bay_trees` call (`core/src/bay/trees.rs` `MAX_QUERY_RECORDS`). */
const MAX_QUERY_RECORDS = 32_768
/** Fixed-point scale (`1/32` of a 10 cm cell) of `bay_trees` wire positions and radii. */
const POS_SCALE = 32
const PART_STEM = 1
const PART_LOBE = 2
const PART_PALM = 3
const FORM_SHRUB = 7

/** Detailed crown grid step in 10 cm cells (1.0 m). */
export const TREE_CELL = 10
/** Stem and Band-0 inscribed proxy grid step in 10 cm cells (0.5 m; 500 m + margin fits in 11 bits). */
export const STEM_CELL = 5
/** FAR1 layer name containing `crown` so `farWhole()` assigns `b.whole = 2`. */
export const TREE_LAYER = 'tree-crown'
/** Square size (10 cm cells = 16 m) used to decide where core trees replace old lidar canopy. */
export const TREE_REPLACE_SQUARE = 160
/** Halo (10 cm cells = 4 m) around core tree parts when marking replaced 16 m canopy squares. */
export const TREE_REPLACE_PAD = 40
/**
 * Broadleaf lobe horizontal scale restoring the near voxel crown width: `bay::trees::emit_trunk`
 * inflates `lobe.rx` by `sqrt(1 + (rough_pad + shift*0.5)/pad.ry)` (~1.18–1.35x) to bound the
 * instanced leaf-card mesh (`~0.88` mean shell radius).
 */
const LOBE_HORIZ_SCALE = 0.78
const LOBE_VERT_SCALE = 0.94
const PALM_HORIZ_SCALE = 0.90
/** Horizontal margin (10 cm cells = 20 m) around `[tileX0, tileX1)` for the tile's shared FAR1 frame. */
const FRAME_PAD = 200
/** Minimum column leaf thickness (10 cm cells = 30 cm), matching `vegetation::crown`. */
const MIN_LEAF_SPAN = 3

/** How far a crown's surface stands in and out of its lobes (a share of their radius) and how wide its clumps are (cells). */
const CLUMP_LOW = 0.76, CLUMP_HIGH = 1.24, CLUMP = 27

const clumpHash = (x: number, y: number, z: number) => {
  let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0
  return ((h ^ (h >>> 15)) >>> 8) / 16777216
}
/** 0 to 1 by the place in the world (cells): the clumps leaves lie in, the same whichever tile asks. */
const clumps = (x: number, y: number, z: number) => {
  const px = x / CLUMP, py = y / CLUMP, pz = z / CLUMP
  const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz)
  const ease = (f: number) => f * f * (3 - 2 * f)
  const u = ease(px - cx), v = ease(py - cy), w = ease(pz - cz)
  let sum = 0
  for (let i = 0; i < 8; i++) {
    const a = i & 1, b = (i >> 1) & 1, c = i >> 2
    sum += clumpHash(cx + a, cy + b, cz + c) * (a ? u : 1 - u) * (b ? v : 1 - v) * (c ? w : 1 - w)
  }
  return sum
}

const packRgb = (r: number, g: number, b: number) => ((r << 16) | (g << 8) | b) >>> 0

/** Loads the up to 4 level-0 `BAY1` packs covering 500 m far tile `(tx, tz)`. Returns drop descriptors `[gx0, gz0, gstep]`. */
export function loadTileL0Packs(core: Pick<CoreExports, 'memory' | 'bay_room' | 'bay_load'>, releaseDir: string, tiles0: TileList | null | undefined, tx: number, tz: number): LoadedPack[] {
  const loaded: LoadedPack[] = []
  if (!tiles0 || !releaseDir) return loaded
  for (let dx = 0; dx < 2; dx++) {
    for (let dz = 0; dz < 2; dz++) {
      const lk = `${tx * 2 + dx}_${tz * 2 + dz}`
      const rec = tiles0[lk]
      if (!rec?.path) continue
      const p = join(releaseDir, rec.path)
      if (!existsSync(p)) continue
      let raw = readFileSync(p)
      if (raw.byteLength >= 4 && raw.subarray(0, 4).toString('latin1') !== 'BAY1') {
        try { raw = brotliDecompressSync(raw) } catch { continue }
      }
      if (raw.byteLength < 64) continue
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      if (dv.getInt32(0, true) !== 0x31594142) continue
      const gstep = dv.getInt32(16, true)
      const gx0 = dv.getInt32(24, true)
      const gz0 = dv.getInt32(28, true)
      give(core, raw, core.bay_load, lk)
      loaded.push([gx0, gz0, gstep])
    }
  }
  return loaded
}

/** Drops level-0 packs previously loaded by `loadTileL0Packs`. */
export function dropTileL0Packs(core: Pick<CoreExports, 'bay_drop'>, loaded: LoadedPack[]) {
  for (let i = 0; i < loaded.length; i++) {
    const [gx0, gz0, gstep] = loaded[i]
    core.bay_drop(gx0, gz0, gstep)
  }
}

/**
 * Queries all non-shrub trees whose trunk base lies strictly inside `[x0, x0 + size) × [z0, z0 + size)`
 * using 2×2 quadrant queries (recursively subdividing if a query ever saturates `MAX_QUERY_RECORDS`),
 * returning deterministic tree objects sorted by `(id)`.
 */
export function queryTileTrees(core: Pick<CoreExports, 'memory' | 'bay_trees' | 'bay_trees_told'>, x0: number, z0: number, size = SIZE): SurveyedTree[] {
  const byId = new Map<number, SurveyedTree>()
  const seenParts = new Set<string>()

  const collectRect = (rx: number, rz: number, rSize: number) => {
    if (rSize <= 0) return
    const n = core.bay_trees(rx, rz, rSize)
    if (n >= MAX_QUERY_RECORDS && rSize > 64) {
      const lo = Math.floor(rSize / 2)
      const hi = rSize - lo
      collectRect(rx, rz, lo)
      collectRect(rx + lo, rz, hi)
      collectRect(rx, rz + lo, lo)
      collectRect(rx + lo, rz + lo, hi)
      return
    }
    if (!n) return
    const words = new Int32Array(core.memory.buffer, core.bay_trees_told(), n * TREE_STRIDE)
    for (let i = 0; i < n; i++) {
      const o = i * TREE_STRIDE
      const meta = words[o + 1]
      const form = (meta >>> 8) & 255
      if (form === FORM_SHRUB) continue
      const part = meta & 255
      if (part !== PART_STEM && part !== PART_LOBE && part !== PART_PALM) continue
      const treeId = words[o] >>> 0
      const partIndex = (meta >>> 16) & 255
      const pk = `${treeId}:${part}:${partIndex}`
      if (seenParts.has(pk)) continue
      seenParts.add(pk)

      let t = byId.get(treeId)
      if (!t) {
        const kinds = words[o + 10] >>> 0
        t = {
          id: treeId,
          form,
          leafKind: kinds & 0xffff,
          barkKind: (kinds >>> 16) & 0xffff,
          stem: null,
          lobes: [],
          palm: null,
        }
        byId.set(treeId, t)
      }
      const veil = words[o + 11]
      const rec: TreePart = {
        part,
        form,
        x: words[o + 2] / POS_SCALE,
        y: words[o + 3] / POS_SCALE,
        z: words[o + 4] / POS_SCALE,
        rx: words[o + 5] / POS_SCALE,
        ry: words[o + 6] / POS_SCALE,
        rz: words[o + 7] / POS_SCALE,
        yaw: ((words[o + 8] & 0xffff) * (2 * Math.PI)) / 65536,
        foot: (veil << 16) >> 16,
        top: veil >> 16,
      }
      if (part === PART_STEM) t.stem = rec
      else if (part === PART_LOBE) t.lobes.push(rec)
      else if (part === PART_PALM) t.palm = rec
    }
  }

  // Partition into 4 quadrants matching the 250 m L0 tiles so queries stay well below MAX_QUERY_RECORDS.
  const half = Math.floor(size / 2)
  const rest = size - half
  collectRect(x0, z0, half)
  collectRect(x0 + half, z0, rest)
  collectRect(x0, z0 + half, half)
  collectRect(x0 + half, z0 + half, rest)

  return [...byId.values()].sort((a, b) => a.id - b.id)
}

/**
 * Builds a `32 × 32` (16 m square) replacement mask for `[tileX0, tileX0 + SIZE) × [tileZ0, tileZ0 + SIZE)`.
 * A square is marked `1` when any core tree part (expanded by `TREE_REPLACE_PAD = 4 m`) touches it,
 * meaning old lidar canopy faces in that square are dropped and replaced by the core's own trees.
 */
export function buildTreeReplaceMask(trees: SurveyedTree[], tileX0: number, tileZ0: number): TreeReplaceMask {
  const wide = Math.ceil(SIZE / TREE_REPLACE_SQUARE)
  const mask = new Uint8Array(wide * wide)
  let marked = 0
  const mark = (px: number, pz: number, r: number) => {
    const reach = r + TREE_REPLACE_PAD
    const i0 = Math.max(0, Math.floor((px - reach - tileX0) / TREE_REPLACE_SQUARE))
    const i1 = Math.min(wide - 1, Math.floor((px + reach - tileX0) / TREE_REPLACE_SQUARE))
    const j0 = Math.max(0, Math.floor((pz - reach - tileZ0) / TREE_REPLACE_SQUARE))
    const j1 = Math.min(wide - 1, Math.floor((pz + reach - tileZ0) / TREE_REPLACE_SQUARE))
    for (let j = j0; j <= j1; j++) {
      const row = j * wide
      for (let i = i0; i <= i1; i++) {
        if (!mask[row + i]) { mask[row + i] = 1; marked++ }
      }
    }
  }
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]
    if (t.stem) mark(t.stem.x, t.stem.z, Math.max(t.stem.rx, t.stem.rz))
    if (t.palm) mark(t.palm.x, t.palm.z, Math.max(t.palm.rx, t.palm.rz))
    for (let k = 0; k < t.lobes.length; k++) {
      const l = t.lobes[k]
      mark(l.x, l.z, Math.max(l.rx, l.rz))
    }
  }
  return {
    wide,
    mask,
    marked,
    replaces(mx: number, mz: number) {
      if (!marked) return false
      const si = Math.floor((mx - tileX0) / TREE_REPLACE_SQUARE)
      const sj = Math.floor((mz - tileZ0) / TREE_REPLACE_SQUARE)
      if (si < 0 || si >= wide || sj < 0 || sj >= wide) return false
      return mask[sj * wide + si] !== 0
    },
  }
}

/** Packs one axis-aligned FAR1 face word tuple into `out` if coordinates fit 11/10/16-bit fields. */
function pushFarFace(out: number[], x: number, z: number, lu: number, lw: number, y0: number, y1: number, axis: number, side: number, rgbWord: number) {
  if (x < 0 || x > 2047 || z < 0 || z > 2047) return
  if (lu <= 0 || lu > 1023 || lw <= 0 || lw > 1023) return
  if (y0 < 0 || y1 < 0 || y0 > 65535 || y1 > 65535) return
  if (axis !== 0 && y1 <= y0) return
  out.push(
    (x | (z << 11) | (lu << 22)) >>> 0,
    (y0 | (y1 << 16)) >>> 0,
    (lw | (axis << 10) | (side << 12)) >>> 0,
    rgbWord >>> 0,
    0,
  )
}

/**
 * Emits a merged detailed face into `out`, splitting any face with `sizeOf >= BANDS[0]` (4.0 m)
 * so detailed `TREE_CELL` faces stay strictly in Band 1 / Band 2 while Band 0 holds only cheap proxies.
 */
function emitDetailedTreeFace(out: number[], f: MergedFace, baseGx: number, baseGz: number, baseGy: number, posY: number, rgbWord: number) {
  const s = TREE_CELL / 10
  const maxBand1Area = (BANDS[0] - 0.05) * (BANDS[0] - 0.05)
  const { axis, side, slice, c, r, w, h } = f
  const areaM2 = w * h * s * s
  const emitRect = (rc: number, rr: number, rw: number, rh: number) => {
    if (axis === 1) {
      const yTop = (baseGy + slice + 1) * TREE_CELL - posY
      pushFarFace(out, baseGx + rc, baseGz + rr, rw, rh, yTop, yTop, 0, 1, rgbWord)
    } else if (axis === 2) {
      const y0 = (baseGy + rr) * TREE_CELL - posY
      const y1 = (baseGy + rr + rh) * TREE_CELL - posY
      pushFarFace(out, baseGx + rc, baseGz + slice, rw, 1, y0, y1, 2, side, rgbWord)
    } else {
      const y0 = (baseGy + rr) * TREE_CELL - posY
      const y1 = (baseGy + rr + rh) * TREE_CELL - posY
      pushFarFace(out, baseGx + slice, baseGz + rc, 1, rw, y0, y1, 1, side, rgbWord)
    }
  }
  if (areaM2 < maxBand1Area || (w <= 1 && h <= 1)) {
    emitRect(c, r, w, h)
    return
  }
  let nx = 1, ny = 1
  while (Math.ceil(w / nx) * Math.ceil(h / ny) * s * s >= maxBand1Area) {
    if (Math.ceil(w / nx) >= Math.ceil(h / ny) && nx < w) nx++
    else if (ny < h) ny++
    else if (nx < w) nx++
    else break
  }
  for (let iy = 0; iy < ny; iy++) {
    const r0 = r + Math.floor((iy * h) / ny)
    const r1 = r + Math.floor(((iy + 1) * h) / ny)
    if (r1 <= r0) continue
    for (let ix = 0; ix < nx; ix++) {
      const c0 = c + Math.floor((ix * w) / nx)
      const c1 = c + Math.floor(((ix + 1) * w) / nx)
      if (c1 <= c0) continue
      emitRect(c0, r0, c1 - c0, r1 - r0)
    }
  }
}

/**
 * Turns all core trees belonging to tile `tk` into FAR1 sections per band (`[band0, band1, band2]`).
 * Returns `{ sectionsByBand, facesByBand, treeCount, stemCount }`.
 */
export function bakeTileTrees(tk: string, trees: SurveyedTree[], tileX0: number, tileZ0: number): TreeSections {
  const sectionsByBand: BakedSection[][] = [[], [], []]
  const facesByBand = [0, 0, 0]
  if (!trees.length) return { sectionsByBand, facesByBand, treeCount: 0, stemCount: 0 }

  // Find lowest elevation so y - posY is always >= 0 even near coastal/sunken terrain.
  let minY = 0
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]
    if (t.stem && t.stem.y < minY) minY = t.stem.y
    if (t.palm && t.palm.foot < minY) minY = t.palm.foot
    for (let k = 0; k < t.lobes.length; k++) {
      if (t.lobes[k].foot < minY) minY = t.lobes[k].foot
    }
  }
  const posY = minY < 0 ? Math.floor(minY / TREE_CELL) * TREE_CELL : 0
  const originX = tileX0 - FRAME_PAD
  const originZ = tileZ0 - FRAME_PAD
  const originGx = Math.round(originX / TREE_CELL)
  const originGz = Math.round(originZ / TREE_CELL)

  const crownRaw: number[] = [] // cell = TREE_CELL (1.0 m), detailed Band 1/2
  const stemProxyRaw: number[] = [] // cell = STEM_CELL (0.5 m), stems + Band 0 inscribed crown proxies
  let stemCount = 0

  for (let ti = 0; ti < trees.length; ti++) {
    const t = trees[ti]
    const [lr, lg, lb] = kindRgb(t.leafKind)
    const leafWord = packRgb(lr, lg, lb)
    const [br, bg, bb] = kindRgb(t.barkKind)
    const barkWord = packRgb(br, bg, bb)

    // 1. Crown (broadleaf lobes union or arched palm rosette)
    const parts = t.palm ? [t.palm] : t.lobes
    if (parts.length) {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
      for (let k = 0; k < parts.length; k++) {
        const p = parts[k]
        const sc = t.palm ? PALM_HORIZ_SCALE : LOBE_HORIZ_SCALE * CLUMP_HIGH
        const rx = Math.max(4, p.rx * sc), rz = Math.max(4, p.rz * sc)
        if (p.x - rx < x0) x0 = p.x - rx
        if (p.x + rx > x1) x1 = p.x + rx
        if (p.z - rz < z0) z0 = p.z - rz
        if (p.z + rz > z1) z1 = p.z + rz
      }
      const gx0 = Math.floor(x0 / TREE_CELL)
      const gx1 = Math.ceil(x1 / TREE_CELL)
      const gz0 = Math.floor(z0 / TREE_CELL)
      const gz1 = Math.ceil(z1 / TREE_CELL)
      const nx = Math.max(1, gx1 - gx0)
      const nz = Math.max(1, gz1 - gz0)
      const colLo = new Int16Array(nx * nz).fill(32767)
      const colHi = new Int16Array(nx * nz).fill(-32768)
      let minIy = 32767, maxIy = -32768, filledCols = 0
      const held = new Set<number>()
      let lowest = Infinity, highest = -Infinity
      for (const p of parts) { lowest = Math.min(lowest, p.foot); highest = Math.max(highest, p.top) }

      for (let iz = 0; iz < nz; iz++) {
        const wz = (gz0 + iz + 0.5) * TREE_CELL
        for (let ix = 0; ix < nx; ix++) {
          const wx = (gx0 + ix + 0.5) * TREE_CELL
          let lo = Infinity, hi = -Infinity
          if (t.palm) {
            const p = t.palm
            const rx = Math.max(5, p.rx * PALM_HORIZ_SCALE)
            const rz = Math.max(5, p.rz * PALM_HORIZ_SCALE)
            const ry = Math.max(5, p.ry)
            const dx = (wx - p.x) / rx, dz = (wz - p.z) / rz
            const q = dx * dx + dz * dz
            if (q < 1.0) {
              const arch = Math.sqrt(1.0 - q)
              const topY = Math.min(p.top, p.y + ry * (1.05 * arch - 0.12 * q))
              const botY = Math.max(p.foot, topY - ry * (0.55 + 0.55 * arch))
              if (topY - botY >= MIN_LEAF_SPAN) { lo = botY; hi = topY }
            }
          } else {
            // Cell by cell: a lobe's surface goes in and out with the clumps its leaves lie in, and the gaps between
            // lobes are left open. (One span a column, from the lowest lobe to the highest, made slabs of a crown.)
            const from = Math.floor(lowest / TREE_CELL), to = Math.ceil(highest / TREE_CELL)
            for (let iy = from; iy < to; iy++) {
              const wy = (iy + 0.5) * TREE_CELL
              let near = Infinity
              for (let k = 0; k < parts.length; k++) {
                const p = parts[k]
                if (wy + TREE_CELL / 2 <= p.foot || wy - TREE_CELL / 2 >= p.top) continue
                const dx = (wx - p.x) / Math.max(4, p.rx * LOBE_HORIZ_SCALE)
                const dy = (wy - p.y) / Math.max(4, p.ry * LOBE_VERT_SCALE)
                const dz = (wz - p.z) / Math.max(4, p.rz * LOBE_HORIZ_SCALE)
                near = Math.min(near, dx * dx + dy * dy + dz * dz)
              }
              if (near >= CLUMP_HIGH * CLUMP_HIGH) continue
              if (near >= CLUMP_LOW * CLUMP_LOW) {
                const reach = CLUMP_LOW + (CLUMP_HIGH - CLUMP_LOW) * clumps(wx, wy, wz)
                if (near >= reach * reach) continue
              }
              held.add(ix | ((iy - from) << 10) | (iz << 20))
              if (iy * TREE_CELL < lo) lo = iy * TREE_CELL
              if ((iy + 1) * TREE_CELL > hi) hi = (iy + 1) * TREE_CELL
            }
          }

          if (hi >= lo + MIN_LEAF_SPAN) {
            const iy0 = Math.floor(lo / TREE_CELL)
            const iy1 = Math.max(iy0 + 1, Math.ceil(hi / TREE_CELL))
            const pIdx = iz * nx + ix
            colLo[pIdx] = iy0
            colHi[pIdx] = iy1
            if (iy0 < minIy) minIy = iy0
            if (iy1 > maxIy) maxIy = iy1
            filledCols++
          }
        }
      }

      // Guarantee every tree with crown parts emits at least one crown voxel centered on its primary part.
      if (!filledCols) {
        const p = parts[0]
        const ix = Math.max(0, Math.min(nx - 1, Math.floor(p.x / TREE_CELL) - gx0))
        const iz = Math.max(0, Math.min(nz - 1, Math.floor(p.z / TREE_CELL) - gz0))
        const iy0 = Math.floor(p.foot / TREE_CELL)
        const iy1 = Math.max(iy0 + 1, Math.ceil(p.top / TREE_CELL))
        colLo[iz * nx + ix] = iy0
        colHi[iz * nx + ix] = iy1
        minIy = iy0
        maxIy = iy1
        filledCols = 1
        for (let iy = iy0; iy < iy1; iy++) held.add(ix | ((iy - Math.floor(lowest / TREE_CELL)) << 10) | (iz << 20))
      }

      const ny = Math.max(1, maxIy - minIy), base = Math.floor(lowest / TREE_CELL)
      const two: number[] = []
      const hasAt = (x: number, y: number, z: number) => {
        if (x < 0 || x >= nx || z < 0 || z >= nz) return false
        const pIdx = z * nx + x
        const lo = colLo[pIdx]
        if (lo === 32767) return false
        const wy = minIy + y
        return wy >= lo && wy < colHi[pIdx] && (Boolean(t.palm) || held.has(x | ((wy - base) << 10) | (z << 20)))
      }
      for (let iz = 0; iz < nz; iz++) {
        for (let ix = 0; ix < nx; ix++) {
          const pIdx = iz * nx + ix
          const lo = colLo[pIdx]
          if (lo === 32767) continue
          const hi = colHi[pIdx]
          const yStart = lo - minIy
          const yEnd = hi - minIy
          for (let iy = yStart; iy < yEnd; iy++) {
            if (!hasAt(ix, iy, iz)) continue
            const a = ix | (iy << 10) | (iz << 20)
            // +Y (axis 1, side 1)
            if (!hasAt(ix, iy + 1, iz)) two.push(a, 1 | (1 << 8) | (1 << 10) | (1 << 16))
            if (!hasAt(ix - 1, iy, iz)) two.push(a, 1 | (0 << 8) | (0 << 10) | (1 << 16))
            if (!hasAt(ix + 1, iy, iz)) two.push(a, 1 | (0 << 8) | (1 << 10) | (1 << 16))
            if (!hasAt(ix, iy, iz - 1)) two.push(a, 1 | (2 << 8) | (0 << 10) | (1 << 16))
            if (!hasAt(ix, iy, iz + 1)) two.push(a, 1 | (2 << 8) | (1 << 10) | (1 << 16))
          }
        }
      }

      const merged = mergeHouseFaces2D(two, nx, ny, nz)
      const baseGx = gx0 - originGx
      const baseGz = gz0 - originGz
      for (let m = 0; m < merged.length; m++) {
        emitDetailedTreeFace(crownRaw, merged[m], baseGx, baseGz, minIy, posY, leafWord)
      }

      // Inscribed Band-0 proxy box (on STEM_CELL = 0.5 m grid) strictly inside the rounded crown so large
      // park & street trees read cleanly from 1.5–16 km without corner poke-out or z-fighting at 500 m.
      let fx0 = nx, fx1 = 0, fz0 = nz, fz1 = 0
      for (let iz = 0; iz < nz; iz++) {
        for (let ix = 0; ix < nx; ix++) {
          if (colLo[iz * nx + ix] === 32767) continue
          if (ix < fx0) fx0 = ix
          if (ix + 1 > fx1) fx1 = ix + 1
          if (iz < fz0) fz0 = iz
          if (iz + 1 > fz1) fz1 = iz + 1
        }
      }
      const spanX = (fx1 - fx0) * TREE_CELL
      const spanZ = (fz1 - fz0) * TREE_CELL
      const spanY = (maxIy - minIy) * TREE_CELL
      // Inscribed square (~0.72 of diameter) stays strictly inside the rounded crown's filled columns.
      const insetX = Math.max(STEM_CELL, Math.round(spanX * 0.14 / STEM_CELL) * STEM_CELL)
      const insetZ = Math.max(STEM_CELL, Math.round(spanZ * 0.14 / STEM_CELL) * STEM_CELL)
      const px0 = (gx0 + fx0) * TREE_CELL + insetX
      const px1 = (gx0 + fx1) * TREE_CELL - insetX
      const pz0 = (gz0 + fz0) * TREE_CELL + insetZ
      const pz1 = (gz0 + fz1) * TREE_CELL - insetZ
      if (px1 > px0 && pz1 > pz0) {
        const pu = Math.round((px1 - px0) / STEM_CELL)
        const pw = Math.round((pz1 - pz0) / STEM_CELL)
        const sx = Math.round((px0 - originX) / STEM_CELL)
        const sz = Math.round((pz0 - originZ) / STEM_CELL)
        // Core vertical span: average occupied [lo, hi] inside the inscribed box, inset 20 cm from top.
        let sumLo = 0, sumHi = 0, cntCore = 0
        const ci0 = Math.max(0, Math.floor((px0 - gx0 * TREE_CELL) / TREE_CELL))
        const ci1 = Math.min(nx - 1, Math.floor((px1 - 1 - gx0 * TREE_CELL) / TREE_CELL))
        const cj0 = Math.max(0, Math.floor((pz0 - gz0 * TREE_CELL) / TREE_CELL))
        const cj1 = Math.min(nz - 1, Math.floor((pz1 - 1 - gz0 * TREE_CELL) / TREE_CELL))
        for (let j = cj0; j <= cj1; j++) {
          for (let i = ci0; i <= ci1; i++) {
            const lo = colLo[j * nx + i]
            if (lo === 32767) continue
            sumLo += lo * TREE_CELL
            sumHi += colHi[j * nx + i] * TREE_CELL
            cntCore++
          }
        }
        if (cntCore > 0) {
          const py0 = Math.max(0, Math.round(sumLo / cntCore) - posY)
          const py1 = Math.max(py0 + STEM_CELL, Math.round(sumHi / cntCore) - 2 - posY)
          const topSz = Math.sqrt(pu * pw) * STEM_CELL / 10
          const sideXSz = Math.sqrt((pw * STEM_CELL / 10) * ((py1 - py0) / 10))
          const sideZSz = Math.sqrt((pu * STEM_CELL / 10) * ((py1 - py0) / 10))
          if (topSz >= BANDS[0]) {
            pushFarFace(stemProxyRaw, sx, sz, pu, pw, py1, py1, 0, 1, leafWord)
          }
          if (sideZSz >= BANDS[0]) {
            pushFarFace(stemProxyRaw, sx, sz, pu, 1, py0, py1, 2, 0, leafWord)
            pushFarFace(stemProxyRaw, sx, sz + pw - 1, pu, 1, py0, py1, 2, 1, leafWord)
          }
          if (sideXSz >= BANDS[0]) {
            pushFarFace(stemProxyRaw, sx, sz, 1, pw, py0, py1, 1, 0, leafWord)
            pushFarFace(stemProxyRaw, sx + pu - 1, sz, 1, pw, py0, py1, 1, 1, leafWord)
          }
        }
      }
    }

    // 2. Stem (straight trunk for broadleaf, segmented leaning stem for palms, on STEM_CELL = 0.5 m grid)
    if (t.stem && t.stem.ry >= 4) {
      stemCount++
      const s = t.stem
      const sy0 = Math.max(0, Math.floor(s.y) - posY)
      const sy1 = Math.max(sy0 + 2, Math.ceil(s.y + s.ry) - posY)
      const sw = s.rx >= 4.2 ? 2 : 1
      const tipX = t.palm ? t.palm.x : s.x
      const tipZ = t.palm ? t.palm.z : s.z
      const lean = Math.hypot(tipX - s.x, tipZ - s.z)
      const segs = t.palm && lean >= STEM_CELL ? Math.min(4, Math.max(2, Math.ceil(lean / STEM_CELL))) : 1
      for (let g = 0; g < segs; g++) {
        const f0 = g / segs, f1 = (g + 1) / segs
        const fMid = (f0 + f1) * 0.5
        const mx = s.x + (tipX - s.x) * fMid
        const mz = s.z + (tipZ - s.z) * fMid
        const gx = Math.round((mx - originX) / STEM_CELL - sw * 0.5)
        const gz = Math.round((mz - originZ) / STEM_CELL - sw * 0.5)
        const a0 = Math.round(sy0 + (sy1 - sy0) * f0)
        const a1 = Math.round(sy0 + (sy1 - sy0) * f1)
        if (a1 <= a0) continue
        pushFarFace(stemProxyRaw, gx, gz, sw, 1, a0, a1, 2, 0, barkWord)
        pushFarFace(stemProxyRaw, gx, gz + sw - 1, sw, 1, a0, a1, 2, 1, barkWord)
        pushFarFace(stemProxyRaw, gx, gz, 1, sw, a0, a1, 1, 0, barkWord)
        pushFarFace(stemProxyRaw, gx + sw - 1, gz, 1, sw, a0, a1, 1, 1, barkWord)
      }
    }
  }

  const emitGrouped = (rawList: number[], cell: number) => {
    const count = rawList.length / 5
    if (!count) return
    const perBand: RankedFace[][] = [[], [], []]
    for (let f = 0; f < count; f++) {
      const o = f * 5
      const sz = sizeOf(extent(rawList[o], rawList[o + 1], rawList[o + 2]), cell)
      const band = BANDS.findIndex((least) => sz >= least)
      perBand[band].push([f, sz, wayOf(rawList[o + 2])])
    }
    const frame: FarFrame = {
      layer: TREE_LAYER,
      pos: [originX, posY, originZ],
      cell,
      c0: [1, 0, 0],
      c2: [0, 0, 1],
      uw: [0, 0],
    }
    for (let band = 0; band < 3; band++) {
      const list = perBand[band]
      if (!list.length) continue
      list.sort((p, q) => p[2] - q[2] || q[1] - p[1] || p[0] - q[0])
      const sorted = new Uint32Array(list.length * 5)
      for (let k = 0; k < list.length; k++) {
        const o = list[k][0] * 5
        sorted[k * 5] = rawList[o]
        sorted[k * 5 + 1] = rawList[o + 1]
        sorted[k * 5 + 2] = rawList[o + 2]
        sorted[k * 5 + 3] = rawList[o + 3]
        sorted[k * 5 + 4] = rawList[o + 4]
      }
      facesByBand[band] += list.length
      sectionsByBand[band].push({ tileKey: tk, band, frame, words: sorted, count: list.length })
    }
  }

  emitGrouped(crownRaw, TREE_CELL)
  emitGrouped(stemProxyRaw, STEM_CELL)

  return { sectionsByBand, facesByBand, treeCount: trees.length, stemCount }
}

/**
 * Loads tile `tk`'s L0 `BAY1` packs into `core` (unless an already-loaded `ring` is supplied), queries its trees,
 * builds its replacement mask and FAR1 sections, and drops any L0 packs it loaded so worker memory stays bounded.
 */
export function bakeTreesForTile({ core, releaseDir, tiles0, tk, tileX0, tileZ0, ring = null }: {
  core: Pick<CoreExports, 'memory' | 'bay_room' | 'bay_load' | 'bay_drop' | 'bay_trees' | 'bay_trees_told'>
  releaseDir: string
  tiles0: TileList | null | undefined
  tk: string
  tileX0: number
  tileZ0: number
  ring?: TileRing | null
}): TreeBake {
  const [tx, tz] = tk.split('_').map(Number)
  const loaded = ring ? null : loadTileL0Packs(core, releaseDir, tiles0, tx, tz)
  const loadedCount = ring ? ring.coveredQuads : loaded!.length
  if (!loadedCount) {
    return {
      trees: [],
      replaceMask: buildTreeReplaceMask([], tileX0, tileZ0),
      sectionsByBand: [[], [], []],
      facesByBand: [0, 0, 0],
      treeCount: 0,
      stemCount: 0,
      loadedL0: 0,
    }
  }
  try {
    const trees = queryTileTrees(core, tileX0, tileZ0, SIZE)
    const replaceMask = buildTreeReplaceMask(trees, tileX0, tileZ0)
    const baked = bakeTileTrees(tk, trees, tileX0, tileZ0)
    return { trees, replaceMask, ...baked, loadedL0: loadedCount }
  } finally {
    if (loaded) dropTileL0Packs(core, loaded)
  }
}
