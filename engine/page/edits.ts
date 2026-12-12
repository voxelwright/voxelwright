// What has been done to the world (#140), as the page, its workers and the core all read it:
// whole numbers, in order. A ball filled with a kind; a blast (a ball of kind 0), which empties
// each material as far as that material gives; rows of cells set or emptied, which is how a
// piece that fell is taken from where it was and put where it landed (the core's `read_edits`).

/** One thing done: the numbers that tell it, and the box of the finest cells it can change (high corner exclusive). */
export interface Edit {
  words: Int32Array
  /** Settled rubble or cuts produced by the local solver. */
  transient?: TransientEditGroup
  /** Fitted architecture keeps its overhead fascia on the page. */
  walkInShell?: boolean
  /** Page-owned shell lifetime shared by both phone cores. */
  walkInGroup?: number
  /** The crater is committed, but overload ended its display recovery guarantee. */
  displayIncomplete?: true
  /** Out of the replay FIFO, but the current mover still owns the support check. */
  displayLive?: DisplayWindow
  /** Opaque solver position while the crater awaits a support decision. */
  displayCursor?: number
  box: readonly [number, number, number, number, number, number]
}

export interface DisplayOutcome {
  /** All hits through this sequence finished. */
  displayDone?: number
  /** Changed replay positions by crater sequence. -1 means finished. */
  displayProgress?: [number, number][]
  /** Recovery ran out of capacity. The craters still stand. */
  displayIncomplete?: number
}

interface DisplayWindow { from: number; through: number }

/** Keep a bounded FIFO of replayable hits. Expiring a hit never
 * deletes its crater or prevents a live cut from landing. */
export class DisplayHits extends Map<Edit, number> {
  readonly limit: number
  // Balls already live in the permanent edit log. Mark overflow there
  // instead of growing another replay queue during a burst.
  private readonly editAt?: (sequence: number) => Edit | undefined
  liveWindow?: DisplayWindow

  constructor(limit: number, editAt?: (sequence: number) => Edit | undefined) {
    super()
    this.limit = limit
    this.editAt = editAt
  }

  override set(hit: Edit, sequence: number): this {
    if (!this.has(hit) && this.size >= this.limit) {
      const oldest = this.keys().next().value
      if (oldest) this.abandon(oldest)
    }
    return super.set(hit, sequence)
  }

  abandon(hit: Edit) {
    const id = this.get(hit)
    if (id === undefined) return
    const window = this.liveWindow ??= { from: id, through: id }
    window.from = Math.min(window.from, id)
    window.through = Math.max(window.through, id)
    hit.displayLive = window
    hit.displayIncomplete = true
    this.delete(hit)
  }

  /** A replacement can only resume entries that still have replay slots. */
  clearLiveChecks() {
    this.liveWindow = undefined
  }

  override clear() {
    super.clear()
    this.clearLiveChecks()
  }

  private finishLive(window: DisplayWindow, id: number) {
    if (id < window.from || id > window.through) return
    const hit = this.editAt?.(id)
    if (hit) delete hit.displayLive
    if (id === window.from) window.from++
    if (id === window.through) window.through--
  }

  accept({ displayDone, displayProgress, displayIncomplete }: DisplayOutcome) {
    if (!displayProgress && displayIncomplete === undefined && displayDone === undefined) return
    const window = this.liveWindow
    if (window) {
      if (displayDone !== undefined) window.from = Math.max(window.from, displayDone + 1)
      if (displayIncomplete !== undefined) this.finishLive(window, displayIncomplete)
      if (displayProgress) for (const [id, position] of displayProgress) if (position === -1) this.finishLive(window, id)
      if (window.from > window.through) this.clearLiveChecks()
    }
    for (const [hit, id] of this) {
      if (id === displayIncomplete) { hit.displayIncomplete = true; this.delete(hit); continue }
      const position = displayProgress?.find(([seq]) => seq === id)?.[1]
      if (position === -1 || (displayDone !== undefined && id <= displayDone)) this.delete(hit)
      else if (position !== undefined) hit.displayCursor = position
    }
  }
}

/** New construction and imported snapshots must give the live solver the same role as replay. */
export function moverEdit(edit: Edit, after: number) {
  return { edit: edit.words, after, walkInShell: edit.walkInShell, editGroup: edit.walkInGroup }
}

/** A batch of page edits and the original solver edits that produced it. */
export interface TransientEditGroup {
  readonly id: number
  readonly age: number
  readonly serials: readonly number[]
  readonly bytes: number
  readonly box: Edit['box']
}

function recordEnd(words: Int32Array, i: number): number {
  if (words[i] === 0) return i + 6
  if (i + 1 >= words.length || words[i + 1] < 0) return Infinity
  return i + 2 + words[i + 1] * (words[i] === 5 ? 7 : 5)
}

/** A single edit may contain mixed records. Stop at the same incomplete
 * record as the core. With a visitor, report every complete fine stroke. */
export function holdsFiner(words: Int32Array, visit?: (begin: number, end: number, shift: number) => void): boolean {
  let found = false
  for (let i = 0; i < words.length;) {
    const tag = words[i]
    const end = recordEnd(words, i)
    if (end > words.length) break
    if (tag === 3 || tag === 4) {
      if (!visit) return true
      found = true
      visit(i + 2, end, tag - 1)
    }
    i = end
  }
  return found
}

/** The row merger subtracts boxes but would append replacement rows.
 * Mask each stroke by the world cells it owns, including partial fine
 * cells. A late coarse cut would otherwise erase the fine work. */
export function rowMask({ words, box }: Edit, cutsOnly = false): Edit {
  const grain = words[0] === 3 ? 4 : words[0] === 4 ? 8 : 1
  const mask = new Int32Array(2 + words[1] * 7)
  mask[0] = 5
  let j = 2
  for (let r = 2; r < words.length; r += 5) {
    if (words[r] >= words[r + 1] || (cutsOnly && words[r + 4] !== 0)) continue
    mask[j] = Math.floor(words[r] / grain)
    mask[j + 1] = Math.ceil(words[r + 1] / grain)
    mask[j + 2] = Math.floor(words[r + 2] / grain)
    mask[j + 3] = mask[j + 2] + 1
    mask[j + 4] = Math.floor(words[r + 3] / grain)
    mask[j + 5] = mask[j + 4] + 1
    j += 7
  }
  mask[1] = (j - 2) / 7
  return { words: mask.subarray(0, j), box }
}

/** Preserve balls and boxes in mixed edits so blasts still use material resistance. */
export function* ownershipMasks({ words, box }: Edit, cutsOnly = false): Generator<Edit> {
  for (let i = 0; i < words.length;) {
    const tag = words[i], end = recordEnd(words, i)
    if (end > words.length) return
    const record = { words: words.subarray(i, end), box }
    if (tag === 0) {
      if (!cutsOnly || words[i + 5] === 0) yield record
    } else if (tag === 5) {
      if (!cutsOnly) yield record
      else {
        const cuts = new Int32Array(end - i)
        cuts[0] = 5
        let j = 2
        for (let b = i + 2; b < end; b += 7) {
          if (words[b + 6] !== 0) continue
          cuts.set(words.subarray(b, b + 7), j)
          j += 7
        }
        cuts[1] = (j - 2) / 7
        if (cuts[1]) yield { words: cuts.subarray(0, j), box }
      }
    } else if (words[i + 1] > 0) {
      const mask = rowMask(record, cutsOnly)
      if (mask.words[1]) yield mask
    }
    i = end
  }
}

/** How far from its centre a ball can change a cell. A blast reaches glass 44 sixteenths of its radius away (kinds.rs). */
export const reachOf = (radius: number, kind: number) => (kind === 0 ? Math.ceil((radius * 44) / 16) + 1 : radius)

export function ball(x: number, y: number, z: number, radius: number, kind: number): Edit {
  const r = reachOf(radius, kind)
  return { words: Int32Array.of(0, x, y, z, radius, kind), box: [x - r, y - r, z - r, x + r + 1, y + r + 1, z + r + 1] }
}

/** Rows of cells (x0, x1, y, z, kind each, sorted by y, then z, then x), moved `down` cells and all set to `kind` when one is given. */
export function rows(runs: ArrayLike<number>, box: readonly [number, number, number, number, number, number], down = 0, kind?: number): Edit {
  const words = new Int32Array(2 + runs.length)
  words[0] = 1
  words[1] = runs.length / 5
  words.set(runs, 2)
  if (down !== 0 || kind !== undefined) {
    for (let i = 2; i < words.length; i += 5) {
      words[i + 2] -= down
      if (kind !== undefined) words[i + 4] = kind
    }
  }
  return { words, box: [box[0], box[1] - down, box[2], box[3], box[4] - down, box[5]] }
}

/** Edits one after another, as the core reads them. */
export function stream(edits: readonly Edit[]): Int32Array {
  const out = new Int32Array(edits.reduce((n, e) => n + e.words.length, 0))
  let at = 0
  for (const e of edits) { out.set(e.words, at); at += e.words.length }
  return out
}

/** An unfinished blast ends its batch. The replacement mover applies the
 * crater and its local check together. Deferred wide checks run on steps
 * after the edit log, including repairs and committed cuts, is restored. */
export function* replayEdits(edits: readonly Edit[], pending?: ReadonlyMap<Edit, number> | null) {
  let start = 0
  while (start < edits.length) {
    const editGroup = edits[start].walkInGroup ?? edits[start].transient?.id, walkInShell = edits[start].walkInShell
    let end = start + 1
    while (end < edits.length && !pending?.has(edits[end - 1]) &&
      (edits[end].walkInGroup ?? edits[end].transient?.id) === editGroup && edits[end].walkInShell === walkInShell) end++
    const batch = edits.slice(start, end).filter((e) => !(e.words.length === 2 && e.words[0] === 2 && e.words[1] === 0))
    if (batch.length) {
      const last = edits[end - 1], displayHit = pending?.get(last)
      // Replay the pending crater exactly once in the support call. Its
      // material test needs the cells immediately before the hit.
      if (displayHit !== undefined) batch.pop()
      const ask = { edit: stream(batch), editGroup, walkInShell, after: -1 }
      if (displayHit === undefined) yield ask
      else {
        const [, x, y, z, radius] = last.words
        yield { ...ask, displayHit, displayCursor: last.displayCursor, radius, release: [x, y, z] as [number, number, number] }
      }
    }
    start = end
  }
}

/**
 * Streams only the edits (and only the individual runs/boxes within wide-AABB edits) that actually intersect the
 * requested column box `[x0..x1, y0..y1, z0..z1]` at `lod`, matching `engine/core/src/lib.rs` `make_sector` bit-for-bit
 * (#544). Eliminates multi-GB worker transfer churn when wide rubble/burn/billboard edits span many untouched columns.
 */
let sModes = new Uint8Array(0)
let sCounts = new Int32Array(0)
let sMinYs = new Int32Array(0)
let sMaxYs = new Int32Array(0)

export function streamForColumn(
  edits: readonly Edit[],
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  lod: number,
): { words: Int32Array<ArrayBuffer>; heights: Int32Array<ArrayBuffer> } {
  if (!edits.length) return { words: new Int32Array(0), heights: new Int32Array(0) }
  // Pass 1: classify each edit as skip (0), verbatim (1), filtered runs (2), or filtered boxes (3) and sum output words.
  // Reuse module scratch arrays across column sends to avoid per-column ArrayBuffer churn (#544).
  const nEdits = edits.length
  let modes: Uint8Array
  let counts: Int32Array
  let minYs: Int32Array
  let maxYs: Int32Array
  if (nEdits <= 16_384) {
    if (sModes.length < nEdits) {
      let cap = Math.max(64, sModes.length)
      while (cap < nEdits) cap *= 2
      cap = Math.min(cap, 16_384)
      sModes = new Uint8Array(cap)
      sCounts = new Int32Array(cap)
      sMinYs = new Int32Array(cap)
      sMaxYs = new Int32Array(cap)
    }
    sModes.fill(0, 0, nEdits)
    modes = sModes; counts = sCounts; minYs = sMinYs; maxYs = sMaxYs
  } else {
    modes = new Uint8Array(nEdits)
    counts = new Int32Array(nEdits)
    minYs = new Int32Array(nEdits)
    maxYs = new Int32Array(nEdits)
  }
  let totalWords = 0
  let keptEdits = 0
  for (let ei = 0; ei < nEdits; ei++) {
    const e = edits[ei]
    const w = e.words
    const len = w.length
    const b = e.box
    if (len === 0 || b[0] >= b[3] || b[4] <= y0 || b[1] >= y1) continue
    const tag = w[0]
    if ((tag === 1 || tag === 2) && len >= 2) {
      const n = w[1]
      if (n >= 0 && len === 2 + n * 5) {
        if (n === 0) continue
        const whole = lod >= 2 && tag !== 2
        if (b[1] >= y0 && b[4] <= y1 && b[2] >= z0 && b[5] <= z1 && (whole || (b[0] >= x0 && b[3] <= x1))) {
          modes[ei] = 1
          minYs[ei] = b[1]
          maxYs[ei] = b[4]
          totalWords += len
          keptEdits++
          continue
        }
        let match = 0
        let loY = 0x7fffffff
        let hiY = -0x80000000
        let unsortedWhole = false
        let prevY = -0x80000000
        let prevZ = -0x80000000
        for (let k = 2; k < len; k += 5) {
          const ry = w[k + 2]
          const rz = w[k + 3]
          // Under `whole = true` (`lod >= 2`, `tag !== 2`), `fill_encoded` flushes `run_buf` on skipped out-of-sector runs
          // so unsorted wire inputs never merge split `(y, z)` lines (`lib.rs:360`). Keep monotonic `(y, z)` runs filtered
          // (where no out-of-bounds run can sit between two runs on the same `(y, z)`), and pass unsorted inputs verbatim.
          if (whole) {
            if (ry < prevY || (ry === prevY && rz < prevZ)) { unsortedWhole = true; break }
            prevY = ry
            prevZ = rz
          }
          if (ry < y0 || ry >= y1) continue
          if (rz < z0 || rz >= z1) continue
          if (!whole && (w[k + 1] <= x0 || w[k] >= x1)) continue
          match++
          if (ry < loY) loY = ry
          if (ry + 1 > hiY) hiY = ry + 1
        }
        if (unsortedWhole) {
          modes[ei] = 1
          minYs[ei] = b[1]
          maxYs[ei] = b[4]
          totalWords += len
          keptEdits++
          continue
        }
        if (match === 0) continue
        if (match === n) {
          modes[ei] = 1
          minYs[ei] = loY
          maxYs[ei] = hiY
          totalWords += len
        } else {
          modes[ei] = 2
          counts[ei] = match
          minYs[ei] = loY
          maxYs[ei] = hiY
          totalWords += 2 + match * 5
        }
        keptEdits++
        continue
      }
    } else if (tag === 5 && len >= 2) {
      const n = w[1]
      if (n >= 0 && len === 2 + n * 7) {
        if (n === 0) continue
        if (b[0] >= x0 && b[3] <= x1 && b[1] >= y0 && b[4] <= y1 && b[2] >= z0 && b[5] <= z1) {
          modes[ei] = 1
          minYs[ei] = b[1]
          maxYs[ei] = b[4]
          totalWords += len
          keptEdits++
          continue
        }
        let match = 0
        let loY = 0x7fffffff
        let hiY = -0x80000000
        for (let k = 2; k < len; k += 7) {
          if (w[k + 1] <= x0 || w[k] >= x1 || w[k + 3] <= y0 || w[k + 2] >= y1 || w[k + 5] <= z0 || w[k + 4] >= z1) continue
          match++
          if (w[k + 2] < loY) loY = w[k + 2]
          if (w[k + 3] > hiY) hiY = w[k + 3]
        }
        if (match === 0) continue
        if (match === n) {
          modes[ei] = 1
          minYs[ei] = loY
          maxYs[ei] = hiY
          totalWords += len
        } else {
          modes[ei] = 3
          counts[ei] = match
          minYs[ei] = loY
          maxYs[ei] = hiY
          totalWords += 2 + match * 7
        }
        keptEdits++
        continue
      }
    }
    // Tag 0 (Ball/Blast), Tag 3/4 (Fine), or multi-tag buffer: pass through verbatim.
    modes[ei] = 1
    minYs[ei] = b[1]
    maxYs[ei] = b[4]
    totalWords += len
    keptEdits++
  }
  if (keptEdits === 0) return { words: new Int32Array(0), heights: new Int32Array(0) }
  // Pass 2: pack directly into one exact-sized Int32Array and one heights Int32Array.
  const out = new Int32Array(totalWords)
  const heights = new Int32Array(keptEdits * 2)
  let at = 0
  let hi = 0
  for (let ei = 0; ei < nEdits; ei++) {
    const mode = modes[ei]
    if (mode === 0) continue
    heights[hi++] = minYs[ei]
    heights[hi++] = maxYs[ei]
    const w = edits[ei].words
    if (mode === 1) {
      out.set(w, at)
      at += w.length
    } else if (mode === 2) {
      const tag = w[0]
      const whole = lod >= 2 && tag !== 2
      out[at++] = tag
      out[at++] = counts[ei]
      for (let k = 2; k < w.length; k += 5) {
        const ry = w[k + 2]
        if (ry < y0 || ry >= y1) continue
        const rz = w[k + 3]
        if (rz < z0 || rz >= z1) continue
        if (!whole && (w[k + 1] <= x0 || w[k] >= x1)) continue
        out[at++] = w[k]
        out[at++] = w[k + 1]
        out[at++] = ry
        out[at++] = rz
        out[at++] = w[k + 4]
      }
    } else {
      out[at++] = 5
      out[at++] = counts[ei]
      for (let k = 2; k < w.length; k += 7) {
        if (w[k + 1] <= x0 || w[k] >= x1 || w[k + 3] <= y0 || w[k + 2] >= y1 || w[k + 5] <= z0 || w[k + 4] >= z1) continue
        out[at++] = w[k]
        out[at++] = w[k + 1]
        out[at++] = w[k + 2]
        out[at++] = w[k + 3]
        out[at++] = w[k + 4]
        out[at++] = w[k + 5]
        out[at++] = w[k + 6]
      }
    }
  }
  return { words: out, heights }
}

/**
 * Splits a wide-AABB pure-removal (`kind === 0`) `runs` edit (e.g. distant active fires burning in the same tick)
 * into spatially tight tile-bucketed `Edit`s so untouched intervening columns, sun tiles, and far-model tiles are
 * never dirtied (#544). Each `(y, z)` line stays atomic in a single bucket (and unsorted `(y, z)` inputs pass through
 * unsplit), so `Laid::take`'s `whole = true` gap-filling at `lod >= 2` (hollow-building clearing across opposite walls
 * on the same `(y, z)` line) stays 100% bit-exact at every LOD.
 */
export function splitWideRemovals(
  runs: Int32Array,
  box: readonly [number, number, number, number, number, number],
  cellSize = 128,
  maxSpan = 256,
): Edit[] {
  if ((box[3] - box[0] <= maxSpan && box[5] - box[2] <= maxSpan) || runs.length < 10) {
    return [rows(runs, box)]
  }
  let prevY = -0x80000000
  let prevZ = -0x80000000
  for (let i = 0; i < runs.length; i += 5) {
    if (runs[i + 4] !== 0) return [rows(runs, box)]
    const y = runs[i + 2], z = runs[i + 3]
    if (y < prevY || (y === prevY && z < prevZ)) return [rows(runs, box)]
    prevY = y
    prevZ = z
  }
  const buckets = new Map<string, { runs: number[]; box: [number, number, number, number, number, number] }>()
  for (let i = 0; i < runs.length; ) {
    const y = runs[i + 2], z = runs[i + 3]
    let lineX0 = runs[i], lineX1 = runs[i + 1]
    let j = i + 5
    while (j < runs.length && runs[j + 2] === y && runs[j + 3] === z) {
      if (runs[j] < lineX0) lineX0 = runs[j]
      if (runs[j + 1] > lineX1) lineX1 = runs[j + 1]
      j += 5
    }
    const key = `${Math.floor(lineX0 / cellSize)}_${Math.floor(z / cellSize)}`
    let b = buckets.get(key)
    if (!b) {
      b = { runs: [], box: [lineX0, y, z, lineX1, y + 1, z + 1] }
      buckets.set(key, b)
    } else {
      const bb = b.box
      if (lineX0 < bb[0]) bb[0] = lineX0
      if (y < bb[1]) bb[1] = y
      if (z < bb[2]) bb[2] = z
      if (lineX1 > bb[3]) bb[3] = lineX1
      if (y + 1 > bb[4]) bb[4] = y + 1
      if (z + 1 > bb[5]) bb[5] = z + 1
    }
    for (let k = i; k < j; k += 5) {
      b.runs.push(runs[k], runs[k + 1], y, z, 0)
    }
    i = j
  }
  if (buckets.size <= 1) return [rows(runs, box)]
  const out: Edit[] = []
  for (const b of buckets.values()) {
    out.push(rows(b.runs, b.box))
  }
  return out
}

/** Axis-aligned 3D boxes of cells set or emptied (`x0, x1, y0, y1, z0, z1, kind` each; wire tag `5`). */
export function boxes(data: Int32Array, box: readonly [number, number, number, number, number, number]): Edit {
  const words = new Int32Array(2 + data.length)
  words[0] = 5
  words[1] = data.length / 7
  words.set(data, 2)
  return { words, box }
}

/** Rows of cells finer than the world's (#259, an experiment; the core's `Edit::Fine`): x0, x1, y, z count cells of which `grain` (4 or 8) lie along one of the world's, the box is in the world's cells. */
export function fineRows(runs: Int32Array, box: readonly [number, number, number, number, number, number], grain = 4): Edit {
  const words = new Int32Array(2 + runs.length)
  words[0] = grain === 8 ? 4 : 3
  words[1] = runs.length / 5
  words.set(runs, 2)
  return { words, box }
}

/**
 * Spatially clusters settling rubble edits so distant debris does not merge into one huge union AABB
 * that dirties untouched intervening columns, sun tiles, and far-model tiles (#330).
 */
export function clusterBoxes<T extends { box: readonly [number, number, number, number, number, number] }>(
  items: readonly T[],
  maxGap = 64,
  maxSpan = 256,
): { items: T[]; box: [number, number, number, number, number, number] }[] {
  const clusters: { items: T[]; box: [number, number, number, number, number, number] }[] = []
  for (const item of items) {
    const b = item.box
    // Clusters are applied in order, so an item joins none before the last one it overlaps (#330): there it would be
    // applied before an earlier edit to the same cells, and the page's world would differ from the mover's.
    let first = 0
    for (let i = clusters.length - 1; i >= 0; i--) {
      const cb = clusters[i].box
      if (b[0] < cb[3] && cb[0] < b[3] && b[1] < cb[4] && cb[1] < b[4] && b[2] < cb[5] && cb[2] < b[5]) { first = i; break }
    }
    let best: (typeof clusters)[number] | null = null
    for (let i = first; i < clusters.length; i++) {
      const c = clusters[i], cb = c.box
      const gx = Math.max(0, b[0] - cb[3], cb[0] - b[3])
      const gz = Math.max(0, b[2] - cb[5], cb[2] - b[5])
      if (gx > maxGap || gz > maxGap) continue
      const ux0 = Math.min(cb[0], b[0]), ux1 = Math.max(cb[3], b[3])
      const uz0 = Math.min(cb[2], b[2]), uz1 = Math.max(cb[5], b[5])
      if (ux1 - ux0 > maxSpan || uz1 - uz0 > maxSpan) continue
      best = c
      break
    }
    if (best) {
      best.items.push(item)
      const cb = best.box
      cb[0] = Math.min(cb[0], b[0]); cb[1] = Math.min(cb[1], b[1]); cb[2] = Math.min(cb[2], b[2])
      cb[3] = Math.max(cb[3], b[3]); cb[4] = Math.max(cb[4], b[4]); cb[5] = Math.max(cb[5], b[5])
    } else {
      clusters.push({ items: [item], box: [b[0], b[1], b[2], b[3], b[4], b[5]] })
    }
  }
  return clusters
}

// A snapshot comes from a link anyone can make. The page walks every sector column an edit's box reaches (World.touch),
// and the solver indexes every sector its numbers reach, whatever box came with them, so both are bounded before either
// is believed (#81). A blast reaches 243 cells and a built or fallen thing a few hundred.
const SNAPSHOT_FAR = 1 << 24, SNAPSHOT_SPAN = 4096
/** The most blocks of 16 cells a side (the smallest sector, #397) all of a snapshot's boxes may reach between them. */
const SNAPSHOT_BLOCKS = 1 << 25
/** The most rows a snapshot may hold: each is applied, indexed and on a phone scanned on its own, however little it reaches. */
const SNAPSHOT_ROWS = 20_000
const blocks = (lo: number, hi: number) => Math.ceil((hi - lo) / 16) + 1

/** The box that holds both what a row declares and what the core works out from its numbers (bodies/mod.rs `reach`). */
function reachedBy(row: readonly number[]): number[] {
  const box = row.slice(0, 6), tag = row[6]
  const take = (x: number, y: number, z: number) => {
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.min(box[2], z)
    box[3] = Math.max(box[3], x); box[4] = Math.max(box[4], y); box[5] = Math.max(box[5], z)
  }
  if (tag === 0) {
    const r = row[10] * 3 + 2
    take(row[7] - r, row[8] - r, row[9] - r); take(row[7] + r + 1, row[8] + r + 1, row[9] + r + 1)
  } else if (tag === 5) {
    for (let i = 8; i < row.length; i += 7) { take(row[i], row[i + 2], row[i + 4]); take(row[i + 1], row[i + 3], row[i + 5]) }
  } else {
    // Tags 3 and 4 count cells 4 or 8 to one of the world's.
    const per = tag === 3 ? 4 : tag === 4 ? 8 : 1
    for (let i = 8; i < row.length; i += 5) {
      const y = Math.floor(row[i + 2] / per), z = Math.floor(row[i + 3] / per)
      take(Math.floor(row[i] / per), y, z); take(Math.ceil(row[i + 1] / per), y + 1, z + 1)
    }
  }
  return box
}

/** All of a snapshot's rows, refused as a whole when between them they reach more of the world than a page can walk at once. */
export function readSnapshotEdits(list: readonly unknown[]): Edit[] {
  if (list.length > SNAPSHOT_ROWS) throw new Error('Snapshot has too many edits')
  let reached = 0
  return list.map((row) => {
    const edit = readSnapshotEdit(row), b = reachedBy(row as number[])
    reached += blocks(b[0], b[3]) * blocks(b[1], b[4]) * blocks(b[2], b[5])
    if (reached > SNAPSHOT_BLOCKS) throw new Error('Snapshot edits reach too far')
    return edit
  })
}

/** Snapshot rows keep the original edit boundaries, including the bounds used for sector invalidation. */
export function readSnapshotEdit(row: unknown): Edit {
  if (!Array.isArray(row) || row.length < 8 || !row.every(n => typeof n === 'number' && (n | 0) === n))
    throw new Error('Invalid snapshot edit words')
  const [x, y, z, x1, y1, z1, tag, count] = row
  const length = row.length - 6
  if (x > x1 || y > y1 || z > z1 || tag < 0 || tag > 5 ||
      (tag === 0 ? length !== 6 || row[10] < 0 : count < 0 || length !== 2 + count * (tag === 5 ? 7 : 5)))
    throw new Error('Invalid snapshot edit bounds or length')
  const b = reachedBy(row)
  if (b.some(n => Math.abs(n) > SNAPSHOT_FAR) || [0, 1, 2].some(a => b[a + 3] - b[a] > SNAPSHOT_SPAN))
    throw new Error('Snapshot edit too large')
  return { box: [x, y, z, x1, y1, z1], words: Int32Array.from(row.slice(6)) }
}
