// Contract V of the voxel and mesh boundary (#2647, Slice A5). A crown's leaf cells stay in every core and in the GPU
// tree, so sun maps, GI, sky visibility, reflections and physics go on seeing them. Only a look from the eye passes
// them by (march-trace/core.ts), and only in the columns written here.
//
// A wrapping rg16uint texture follows the eye. A texel is a 1 m column of the world and holds the foot and the top of
// the leaves a mesh stands for, both inclusive, in 10 cm cells + VEIL_Y_BIAS. (0, 0) veils nothing: a top is never 0.
import { VEIL_KIND, VEIL_KIND_MASK, VEIL_TEXEL_CELLS, VEIL_Y_BIAS } from './march-trace/core.ts'
import type { Edit } from './edits.ts'
import { TREE_STRIDE, treeWire } from './street-trees.ts'

export type TreeVeilTier = 'desktop' | 'phone'
/** Texels a side: 520 x 520 x 4 bytes = 1.08 MB, 240 x 240 x 4 = 0.23 MB. */
export const VEIL_SIDE: Record<TreeVeilTier, number> = { desktop: 520, phone: 240 }
/** The window moves in steps of this many texels, so standing still or walking on the spot uploads nothing.
 * Both sides are whole multiples of it, so a newly exposed strip never lies across the ring's seam. */
const SNAP = 8

/** The columns one tile veils: a grid of `foot | top << 16` words (biased, 0 for none) from texel (x, z). */
export interface VeilColumns {
  readonly x: number
  readonly z: number
  readonly w: number
  readonly h: number
  readonly spans: Uint32Array
}

/** What `isVeiledCell` reads. */
export type VeilTexels = Pick<TreeVeil, 'spanAt'>

export interface TreeVeil {
  readonly view: GPUTextureView
  readonly side: number
  readonly bytes: number
  /** Centres the window on the eye (10 cm world cells). Newly exposed columns take what the stamped tiles say, or nothing. */
  setOrigin(eyeXCells: number, eyeZCells: number): void
  /** Veils a tile's columns in place of what it had. Call it ONLY once the tile's mesh instances are uploaded. */
  stampTile(tileKey: string, columns: VeilColumns): void
  /** Lifts a tile's veil, but for columns another tile still covers. Call it BEFORE its instances are dropped. */
  clearTile(tileKey: string): void
  /** Leaves were put in this column between the two heights (inclusive): no span that meets them is veiled there again. */
  clearColumn(worldXCells: number, worldZCells: number, lowY?: number, highY?: number): void
  /** Lifts the veil where the world's own edit log has put leaves. Costs one comparison while the log stands still. */
  followEdits(world: EditLog): void
  /** Writes the texels that changed. False when none did. */
  upload(queue: GPUQueue): boolean
  /** `TraceParams.veil`: low corner of the window in texels, its side, and how far a look may pass leaves (0 = never). */
  uniformWords(fineScale: number): Int32Array<ArrayBuffer>
  /** The packed span over a texel of the world, 0 for none or outside the window. */
  spanAt(texelX: number, texelZ: number): number
  destroy(): void
}

/** The part of `World` the veil follows. */
export interface EditLog {
  readonly editCount: number
  done(): readonly Edit[]
  editsSince(seq: number): readonly Edit[]
}

const texelOf = (cells: number) => Math.floor(cells / VEIL_TEXEL_CELLS)
const biased = (y: number) => Math.max(0, Math.min(65535, Math.floor(y) + VEIL_Y_BIAS))
const packSpan = (foot: number, top: number) => (biased(foot) | (Math.max(1, biased(top)) << 16)) >>> 0
const joinSpans = (a: number, b: number) =>
  a === 0 ? b : b === 0 ? a : (Math.min(a & 0xffff, b & 0xffff) | (Math.max(a >>> 16, b >>> 16) << 16)) >>> 0
/** One number for a texel anywhere in the world. */
const keyOf = (tx: number, tz: number) => (tx + 2 ** 25) * 2 ** 26 + tz + 2 ** 25

/**
 * The columns under the crown records of a tile that `keep` marks: its lobes and palm crowns, never its stems. A texel
 * counts when its middle lies within the crown's ellipse grown to cover texel diagonals and drooping voxel frond margins
 * (palms in `bay/detail.rs` extend radially to `1.16 * reach + 2` and drop `bud_rise * 1.13 + spine` below the bud).
 */
export function treeVeilColumns(words: Int32Array, keep: ArrayLike<number>): VeilColumns | null {
  const n = words.length / TREE_STRIDE, halfTexel = VEIL_TEXEL_CELLS / 2
  const cornerTexel = Math.ceil(VEIL_TEXEL_CELLS * Math.SQRT1_2) + 1 // 8 cells covers diagonal corners of a 1 m texel
  const crowns: { x: number; z: number; rx: number; rz: number; cos: number; sin: number; r: number; span: number }[] = []
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
  for (let i = 0; i < n; i++) {
    if (!keep[i]) continue
    const wire = treeWire(words, i)
    if (wire.part === 'stem' || wire.top < wire.foot) continue
    const turn = wire.yawTurns * 2 * Math.PI
    const isPalm = wire.part === 'palm'
    const isShrub = wire.form === 'shrub'
    const rx = isPalm ? wire.rx * 1.20 + 2 + cornerTexel : wire.rx + (isShrub ? halfTexel : cornerTexel)
    const rz = isPalm ? wire.rz * 1.20 + 2 + cornerTexel : wire.rz + (isShrub ? halfTexel : cornerTexel)
    const footPad = isPalm ? Math.max(5, Math.ceil(wire.ry * 0.28)) : isShrub ? 0 : 2
    const topPad = isPalm ? 3 : isShrub ? 0 : 2
    const r = Math.max(rx, rz)
    crowns.push({
      x: wire.x, z: wire.z, rx, rz, cos: Math.cos(turn), sin: Math.sin(turn), r,
      span: packSpan(wire.foot - footPad, wire.top + topPad),
    })
    x0 = Math.min(x0, texelOf(wire.x - r)); x1 = Math.max(x1, texelOf(wire.x + r))
    z0 = Math.min(z0, texelOf(wire.z - r)); z1 = Math.max(z1, texelOf(wire.z + r))
  }
  if (!crowns.length) return null
  const w = x1 - x0 + 1, h = z1 - z0 + 1, spans = new Uint32Array(w * h)
  for (const c of crowns) {
    for (let tz = texelOf(c.z - c.r); tz <= texelOf(c.z + c.r); tz++) {
      for (let tx = texelOf(c.x - c.r); tx <= texelOf(c.x + c.r); tx++) {
        const dx = (tx + 0.5) * VEIL_TEXEL_CELLS - c.x, dz = (tz + 0.5) * VEIL_TEXEL_CELLS - c.z
        const u = (dx * c.cos + dz * c.sin) / c.rx, v = (dz * c.cos - dx * c.sin) / c.rz
        if (u * u + v * v > 1) continue
        const at = (tz - z0) * w + tx - x0
        spans[at] = joinSpans(spans[at], c.span)
      }
    }
  }
  return { x: x0, z: z0, w, h, spans }
}

/** Every box of cells an edit fills with leaves, high sides exclusive (the core's `read_edits` layout). */
function eachLeafBox(words: Int32Array, visit: (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => void): void {
  const leaves = (kind: number) => (kind & VEIL_KIND_MASK) === VEIL_KIND
  for (let i = 0; i < words.length;) {
    const tag = words[i]
    if (tag === 0) {
      if (i + 6 > words.length) return
      const x = words[i + 1], y = words[i + 2], z = words[i + 3], r = words[i + 4]
      if (leaves(words[i + 5])) visit(x - r, x + r + 1, y - r, y + r + 1, z - r, z + r + 1)
      i += 6
      continue
    }
    const each = tag === 5 ? 7 : 5, end = i + 2 + words[i + 1] * each
    if (!(words[i + 1] >= 0) || end > words.length) return
    const grain = tag === 3 ? 4 : tag === 4 ? 8 : 1
    for (let r = i + 2; r < end; r += each) {
      if (!leaves(words[r + each - 1])) continue
      if (tag === 5) visit(words[r], words[r + 1], words[r + 2], words[r + 3], words[r + 4], words[r + 5])
      else visit(words[r] / grain, words[r + 1] / grain, words[r + 2] / grain, (words[r + 2] + 1) / grain, words[r + 3] / grain, (words[r + 3] + 1) / grain)
    }
    i = end
  }
}

/** `reach` is how far from the eye, in 10 cm cells, a look may pass leaves: no further than the meshes are drawn whole. */
export function createTreeVeil(device: GPUDevice, options: { readonly tier: TreeVeilTier; readonly reach: number }): TreeVeil {
  const side = VEIL_SIDE[options.tier]
  // The window's nearest edge is half a side off, less the half step the eye may be from its middle.
  const reach = Math.max(0, Math.min(options.reach, (side / 2 - SNAP / 2 - 1) * VEIL_TEXEL_CELLS))
  const texels = new Uint32Array(side * side)
  const bytes = texels.byteLength
  const texture = device.createTexture({
    label: 'tree-veil', size: [side, side], format: 'rg16uint',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const view = texture.createView()
  const tiles = new Map<string, VeilColumns>()
  // Columns with leaves put there by hand, and the heights those lie between. A column a square metre of edits: it is
  // kept past the window, or a tile stamped on the way back would hide what was built.
  const opened = new Map<number, { low: number; high: number }>()
  const uniform = new Int32Array(4)
  // The span of changed texels in each row of the ring; none where the low end is past the high.
  const dirtyLow = new Int16Array(side).fill(side), dirtyHigh = new Int16Array(side).fill(-1)
  let dirty = false, placed = false, destroyed = false
  let originX = 0, originZ = 0
  let log: readonly Edit[] | null = null, logSeq = 0

  const ring = (t: number) => ((t % side) + side) % side
  const inWindow = (tx: number, tz: number) => tx >= originX && tx < originX + side && tz >= originZ && tz < originZ + side
  const indexOf = (tx: number, tz: number) => ring(tz) * side + ring(tx)
  const mark = (at: number) => {
    const row = Math.floor(at / side), x = at - row * side
    if (x < dirtyLow[row]) dirtyLow[row] = x
    if (x > dirtyHigh[row]) dirtyHigh[row] = x
    dirty = true
  }

  // Joins a span into a texel of the window. One that would hide leaves put there by hand veils nothing.
  const raise = (tx: number, tz: number, span: number) => {
    const at = indexOf(tx, tz), next = joinSpans(texels[at], span)
    const open = opened.size ? opened.get(keyOf(tx, tz)) : undefined
    texels[at] = open && open.low <= next >>> 16 && open.high >= (next & 0xffff) ? 0 : next
  }

  // Makes a rectangle of the window again from the tiles over it. What its texels held before, stale columns from the
  // far side of the ring included, is gone, and only those that then differ are dirty.
  const rebuild = (fromX: number, fromZ: number, toX: number, toZ: number) => {
    const x0 = Math.max(fromX, originX), x1 = Math.min(toX, originX + side)
    const z0 = Math.max(fromZ, originZ), z1 = Math.min(toZ, originZ + side)
    if (x0 >= x1 || z0 >= z1) return
    const w = x1 - x0, before = new Uint32Array(w * (z1 - z0))
    for (let tz = z0; tz < z1; tz++) {
      for (let tx = x0; tx < x1; tx++) {
        const at = indexOf(tx, tz)
        before[(tz - z0) * w + tx - x0] = texels[at]
        texels[at] = 0
      }
    }
    for (const tile of tiles.values()) {
      const tx1 = Math.min(x1, tile.x + tile.w), tz1 = Math.min(z1, tile.z + tile.h)
      for (let tz = Math.max(z0, tile.z); tz < tz1; tz++) {
        for (let tx = Math.max(x0, tile.x); tx < tx1; tx++) {
          const span = tile.spans[(tz - tile.z) * tile.w + tx - tile.x]
          if (span) raise(tx, tz, span)
        }
      }
    }
    for (let tz = z0; tz < z1; tz++) {
      for (let tx = x0; tx < x1; tx++) {
        const at = indexOf(tx, tz)
        if (texels[at] !== before[(tz - z0) * w + tx - x0]) mark(at)
      }
    }
  }

  const replace = (key: string, next: VeilColumns | null) => {
    const old = tiles.get(key)
    if (next) tiles.set(key, next); else tiles.delete(key)
    if (!placed) return
    if (old) rebuild(old.x, old.z, old.x + old.w, old.z + old.h)
    if (next) rebuild(next.x, next.z, next.x + next.w, next.z + next.h)
  }

  const openColumn = (tx: number, tz: number, low: number, high: number) => {
    const key = keyOf(tx, tz), was = opened.get(key)
    const open = { low: Math.min(low, was?.low ?? low), high: Math.max(high, was?.high ?? high) }
    opened.set(key, open)
    if (!placed || !inWindow(tx, tz)) return
    const at = indexOf(tx, tz), span = texels[at]
    if (span && open.low <= span >>> 16 && open.high >= (span & 0xffff)) {
      texels[at] = 0
      mark(at)
    }
  }

  return {
    view, side, bytes,
    setOrigin(eyeXCells, eyeZCells) {
      const snapped = (cells: number) => Math.round(cells / VEIL_TEXEL_CELLS / SNAP) * SNAP - side / 2
      const nx = snapped(eyeXCells), nz = snapped(eyeZCells)
      if (placed && nx === originX && nz === originZ) return
      const dx = nx - originX, dz = nz - originZ
      const whole = !placed || Math.abs(dx) >= side || Math.abs(dz) >= side
      placed = true
      originX = nx; originZ = nz
      if (whole) rebuild(nx, nz, nx + side, nz + side)
      else {
        if (dx) rebuild(dx > 0 ? nx + side - dx : nx, nz, dx > 0 ? nx + side : nx - dx, nz + side)
        if (dz) rebuild(nx, dz > 0 ? nz + side - dz : nz, nx + side, dz > 0 ? nz + side : nz - dz)
      }
    },
    stampTile(tileKey, columns) { replace(tileKey, columns) },
    clearTile(tileKey) { if (tiles.has(tileKey)) replace(tileKey, null) },
    clearColumn(worldXCells, worldZCells, lowY = -Infinity, highY = Infinity) {
      openColumn(texelOf(worldXCells), texelOf(worldZCells), biased(lowY), biased(highY))
    },
    followEdits(world) {
      const seq = world.editCount, now = world.done()
      if (now === log && seq === logSeq) return
      // Another world's log, or this one begun again: what was built in the last is not here.
      if (now !== log || seq < logSeq) {
        const some = opened.size > 0
        opened.clear()
        logSeq = 0
        if (some && placed) rebuild(originX, originZ, originX + side, originZ + side)
      }
      for (const edit of world.editsSince(logSeq)) {
        eachLeafBox(edit.words, (x0, x1, y0, y1, z0, z1) => {
          if (x0 >= x1 || y0 >= y1 || z0 >= z1) return
          const low = biased(y0), high = biased(Math.ceil(y1) - 1)
          for (let tz = texelOf(z0); tz * VEIL_TEXEL_CELLS < z1; tz++) {
            for (let tx = texelOf(x0); tx * VEIL_TEXEL_CELLS < x1; tx++) openColumn(tx, tz, low, high)
          }
        })
      }
      log = now
      logSeq = seq
    },
    upload(queue) {
      if (!dirty || destroyed) return false
      for (let row = 0; row < side;) {
        if (dirtyLow[row] > dirtyHigh[row]) { row++; continue }
        // Rows next to each other go in one write while the box round them holds at most twice what changed.
        let low = dirtyLow[row], high = dirtyHigh[row], changed = high - low + 1, end = row + 1
        for (; end < side && dirtyLow[end] <= dirtyHigh[end]; end++) {
          const l = Math.min(low, dirtyLow[end]), h = Math.max(high, dirtyHigh[end]), more = changed + dirtyHigh[end] - dirtyLow[end] + 1
          if ((h - l + 1) * (end + 1 - row) > 2 * more) break
          low = l; high = h; changed = more
        }
        queue.writeTexture(
          { texture, origin: [low, row] }, texels,
          { offset: (row * side + low) * 4, bytesPerRow: side * 4, rowsPerImage: end - row },
          [high - low + 1, end - row],
        )
        row = end
      }
      dirtyLow.fill(side)
      dirtyHigh.fill(-1)
      dirty = false
      return true
    },
    uniformWords(fineScale) {
      uniform[0] = originX
      uniform[1] = originZ
      uniform[2] = side
      uniform[3] = placed && !destroyed ? Math.floor(reach * fineScale) : 0
      return uniform
    },
    spanAt(texelX, texelZ) { return placed && inWindow(texelX, texelZ) ? texels[indexOf(texelX, texelZ)] : 0 },
    destroy() {
      if (destroyed) return
      destroyed = true
      tiles.clear()
      opened.clear()
      texture.destroy()
    },
  }
}

/** The shader's `veiled` for one cell of a box whose cells are `1 << level` of the finest, on the CPU. Distance is the caller's. */
export function isVeiledCell(veil: VeilTexels, x: number, y: number, z: number, level = 0): boolean {
  const size = 2 ** level, middle = Math.floor(size / 2)
  const span = veil.spanAt(texelOf(x * size + middle), texelOf(z * size + middle))
  const low = y * size + VEIL_Y_BIAS
  return span !== 0 && low <= span >>> 16 && low + size - 1 >= (span & 0xffff)
}
