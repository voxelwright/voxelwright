// Edit-log pruning, compaction, walk-in recovery/retirement, and column protection for `World` (#544, #1883).
import { ownershipMasks, rowMask, rows, type DisplayHits, type Edit, type TransientEditGroup } from './edits.ts'
import type { Level } from './world-slots.ts'
import {
  PRUNED_WORDS,
  RETIRED_EDIT,
  WORLD_SIDE,
  column,
  needsSupportCheck,
  releaseOwnedEditWords,
  type WorldOptions,
} from './world-types.ts'

export interface WorldEditHost {
  readonly levels: readonly Level[]
  readonly options: WorldOptions
  readonly fineScale: number
  readonly maxEditsBytes: number
  readonly submittedEditCount: number
  edits: Edit[]
  editSeqs: number[]
  editSeq: number
  retiredEdits: number
  editsBytes: number
  transientEdits: Map<TransientEditGroup, number[]>
  transientBytes: number
  editFocus: [number, number] | null
  lastEye: [number, number, number] | null
  reach: Set<number>[]
  plan: boolean
  pendingDisplayHits: DisplayHits | null
  onRetireWalkIns: ((groups: number[], edits: readonly Edit[]) => void) | null
  onRetireTransient: ((groups: readonly TransientEditGroup[], edits: readonly Edit[]) => void) | null
  inBoxXZ(level: Level, sx: number, sz: number, margin?: number): boolean
  retirePageGroup(id: number, box: Edit['box'], transient?: TransientEditGroup): void
}

function editIsFar(b: Edit['box'], [x, z]: readonly [number, number]): boolean {
  const dx = Math.max(b[0] - x, x - b[3], 0)
  const dz = Math.max(b[2] - z, z - b[5], 0)
  return dx * dx + dz * dz > 1600 ** 2
}

/** A changed column must not be skipped by the far mesh or evicted as pristine. */
export function protectColumnsOp(host: WorldEditHost, box: Edit['box']): void {
  for (const l of host.levels) {
    const size = WORLD_SIDE << l.index
    const columns = host.reach[l.index] ??= new Set()
    for (let z = Math.floor(box[2] / size); z <= Math.floor((box[5] - 1) / size); z++) {
      for (let x = Math.floor(box[0] / size); x <= Math.floor((box[3] - 1) / size); x++) {
        const key = column(x, z)
        if (columns.has(key)) continue
        columns.add(key)
        if (!host.inBoxXZ(l, x, z, 0)) continue
        for (let y = l.origin[1]; y < l.origin[1] + l.grid[1]; y++) {
          const slot = l.slot(x, y, z)
          if (l.provisional[slot] === 1 && l.invalidate(slot)) l.statsDirty = host.plan = true
        }
      }
    }
  }
}

/** Compacts `RETIRED_EDIT` tombstones out of `host.edits` and remaps `transientEdits` indices (#544). */
export function compactRetiredEditsOp(host: WorldEditHost): void {
  if (host.retiredEdits < 64 && (host.retiredEdits < 16 || host.retiredEdits * 2 < host.edits.length)) return
  const n = host.edits.length
  const remap = new Int32Array(n).fill(-1)
  let keep = 0
  for (let i = 0; i < n; i++) {
    if (host.edits[i] === RETIRED_EDIT) continue
    remap[i] = keep
    if (keep !== i) {
      host.edits[keep] = host.edits[i]
      host.editSeqs[keep] = host.editSeqs[i]
    }
    keep++
  }
  host.edits.length = keep
  host.editSeqs.length = keep
  host.retiredEdits = 0
  for (const members of host.transientEdits.values()) {
    let w = 0
    for (let i = 0; i < members.length; i++) {
      const next = remap[members[i]]
      if (next >= 0) members[w++] = next
    }
    members.length = w
  }
}

/** Called after a whole solver group is applied, or when focus moves. */
export function pruneTransientEditsOp(host: WorldEditHost): void {
  const groups: TransientEditGroup[] = []
  const retired: Edit[] = []
  const trimBytes = host.transientBytes > (1536 << 10)
  for (const [group, members] of host.transientEdits) {
    const far = host.editFocus && editIsFar(group.box, host.editFocus)
    if (!far && host.transientEdits.size <= 512 && !(trimBytes && host.transientBytes > (1 << 20))) continue
    host.transientEdits.delete(group)
    host.transientBytes -= group.bytes
    groups.push(group)
    host.retirePageGroup(group.id, group.box, group)
    for (const at of members) {
      const edit = host.edits[at]
      host.editsBytes -= edit.words.byteLength
      host.edits[at] = RETIRED_EDIT
      host.retiredEdits++
      releaseOwnedEditWords(edit)
      retired.push(edit)
    }
  }
  if (groups.length) {
    host.onRetireTransient?.(groups, retired)
    compactRetiredEditsOp(host)
  }
}

function* supportHitsOp(host: WorldEditHost, pending: DisplayHits): Generator<Edit> {
  yield* pending.keys()
  const window = pending.liveWindow
  if (!window) return
  for (let i = host.edits.length - 1; i >= 0 && host.editSeqs[i] >= window.from; i--) {
    if (host.editSeqs[i] <= window.through && host.edits[i].displayLive === window) yield host.edits[i]
  }
}

/**
 * Enforces `maxEditsBytes` on phone tier by retiring oldest distant `Runs`/`Rows` edits (> 160 m from the eye),
 * while preserving all `Ball` craters, `Boxes` clearings, `Fine` edits, nearby rubble, and exact tombstone boxes (#544).
 */
export function pruneEditsOp(host: WorldEditHost, newest?: Edit): void {
  if (host.editsBytes <= host.maxEditsBytes || !host.edits.length) return
  const f = host.fineScale
  const fx = host.lastEye ? host.lastEye[0] / f : newest ? (newest.box[0] + newest.box[3]) * 0.5 : 0
  const fz = host.lastEye ? host.lastEye[2] / f : newest ? (newest.box[2] + newest.box[5]) * 0.5 : 0
  const protectR2 = 1600 * 1600
  const target = Math.floor(host.maxEditsBytes * 0.65)
  const pruned: Edit[] = []
  const prunedIndices: number[] = []
  // Both retirement passes share one reservation per shell. A burst
  // cannot pin more shell rows than the entire phone edit budget.
  const reserved = new Set<Edit>()
  let remaining = host.maxEditsBytes
  const isPrunable = (e: Edit) => {
    if ((e === newest && e.walkInGroup) || e.transient || e.words === PRUNED_WORDS || e.box[0] >= e.box[3]) return false
    const tag = e.words[0]
    if (tag !== 1 && tag !== 2) return false
    if (e.walkInShell && host.pendingDisplayHits) {
      if (reserved.has(e)) return false
      for (const hit of supportHitsOp(host, host.pendingDisplayHits)) {
        if (!needsSupportCheck(e.box, hit)) continue
        if (e.words.byteLength <= remaining) {
          reserved.add(e)
          remaining -= e.words.byteLength
          return false
        }
        host.pendingDisplayHits.abandon(hit)
      }
    }
    const n = e.words[1]
    return n > 0 && e.words.length === 2 + n * 5
  }
  const isFar = (e: Edit) => {
    const b = e.box
    const dx = fx < b[0] ? b[0] - fx : fx > b[3] ? fx - b[3] : 0
    const dz = fz < b[2] ? b[2] - fz : fz > b[5] ? fz - b[5] : 0
    return dx * dx + dz * dz > protectR2
  }
  // Pass 1: retire oldest distant `Runs`/`Rows` edits (> 160 m away).
  for (let i = 0; i < host.edits.length && host.editsBytes > target; i++) {
    const e = host.edits[i]
    if (!isFar(e) || !isPrunable(e)) continue
    pruned.push(e)
    prunedIndices.push(i)
    host.editsBytes -= e.words.byteLength
  }
  // Pass 2: hard-cap safety valve (1.5x) when repeated destruction piles up in one block; preserve newest 16 + all Ball/Boxes/Fine.
  const hardCap = Math.floor(host.maxEditsBytes * 1.5)
  if (host.editsBytes > hardCap) {
    const prunedIdxSet = new Set(prunedIndices)
    const stop = Math.max(0, host.edits.length - 16)
    for (let i = 0; i < stop && host.editsBytes > host.maxEditsBytes; i++) {
      if (prunedIdxSet.has(i)) continue
      const e = host.edits[i]
      if (!isPrunable(e)) continue
      pruned.push(e)
      prunedIndices.push(i)
      host.editsBytes -= e.words.byteLength
    }
  }
  if (!pruned.length) return
  // Replace pruned entries in place with `{ words: PRUNED_WORDS, box: e.box }` so `edits.length` stays
  // monotonic (`boards.ts`) and `world.swap([])` / `sun.spoil()` still invalidate every affected GPU sector (#544).
  for (let i = 0; i < prunedIndices.length; i++) {
    const idx = prunedIndices[i]
    const prev = host.edits[idx]
    host.edits[idx] = { words: PRUNED_WORDS, box: prev.box }
    if (prev.walkInGroup) host.retirePageGroup(prev.walkInGroup, prev.box)
    if (prev !== newest) releaseOwnedEditWords(prev)
  }
  if (host.onRetireWalkIns) {
    const groups = pruned.flatMap(edit => edit.walkInGroup ? [edit.walkInGroup] : [])
    if (groups.length) host.onRetireWalkIns(groups, pruned.filter(e => e.walkInGroup))
  }
}

/** Live edits overlapping column `(sx, sz)` of the finest box, in log order (kept for tools-api.ts / tests). */
export function reachingOp(host: WorldEditHost, sx: number, sz: number): readonly Edit[] {
  const f = host.fineScale
  const list: Edit[] = []
  for (let i = 0; i < host.edits.length; i++) {
    const e = host.edits[i]
    if (e.words === PRUNED_WORDS || e.box[0] >= e.box[3]) continue
    if (
      Math.floor((e.box[0] * f) / WORLD_SIDE) <= sx &&
      Math.floor((e.box[3] * f - 1) / WORLD_SIDE) >= sx &&
      Math.floor((e.box[2] * f) / WORLD_SIDE) <= sz &&
      Math.floor((e.box[5] * f - 1) / WORLD_SIDE) >= sz
    ) {
      list.push(e)
    }
  }
  return list
}

/** Live edits added strictly after `seq` (for incremental listeners like `boards.ts` across compaction). */
export function editsSinceOp(host: WorldEditHost, seq: number): readonly Edit[] {
  if (seq >= host.editSeq || !host.edits.length) return []
  if (seq <= 0) return host.edits
  let lo = 0, hi = host.editSeqs.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (host.editSeqs[mid] <= seq) lo = mid + 1
    else hi = mid
  }
  return lo < host.edits.length ? host.edits.slice(lo) : []
}

export function editIndexOp(host: WorldEditHost, seq: number): number {
  if (seq <= 0 || seq > host.editSeq) return -1
  let lo = 0, hi = host.editSeqs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const v = host.editSeqs[mid]
    if (v <= seq) lo = mid + 1
    else hi = mid - 1
  }
  return host.editSeqs[hi] === seq ? hi : -1
}

/** Rebuild a shell around surviving edits. Exclude later construction and apply permanent damage by material without repeating a blast. */
export function recoverWalkInOp(
  host: WorldEditHost,
  shell: Edit,
  firstSequence: number,
  covers?: number[],
  keepLiveCuts = false,
): Edit | null {
  const [x0, y0, z0, x1, y1, z1] = shell.box
  const later: Edit[] = []
  const since = editsSinceOp(host, firstSequence)
  for (let i = 0; i < since.length; i++) {
    const e = since[i]
    if (e.transient && !keepLiveCuts) continue
    const b = e.box
    if (b[0] < x1 && b[3] > x0 && b[1] < y1 && b[4] > y0 && b[2] < z1 && b[5] > z0) {
      const before = later.length
      for (const mask of ownershipMasks(e, !!e.transient)) later.push(mask)
      if (covers && later.length > before && (e.transient || e.words[0] === 1 || e.words[0] === 2)) {
        covers.push(host.editSeqs[host.edits.length - since.length + i])
      }
    }
  }
  if (!later.length) return shell
  const recovered = host.options.merge([shell, ...later], 0, x0, x1, z0, z1)
  return recovered.words[1] === 0 ? null : recovered
}

/** Work backwards, subtracting each newer ownership mask just once. */
export function walkInCutSurvivesOp(
  host: WorldEditHost,
  bay: Edit,
  edits: readonly Edit[],
  isCut: (edit: Edit) => boolean,
): boolean {
  const [x0, y0, z0, x1, y1, z1] = bay.box
  const solidCells = ({ words: w }: Edit) => {
    let count = 0
    for (let i = 2; i < w.length; i += 5) if (w[i + 4]) count += w[i + 1] - w[i]
    return count
  }
  let remaining = bay
  let lastCut: Int32Array | undefined
  const newer: Edit[] = []
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i], b = e.box
    if (e.walkInShell || b[0] >= x1 || b[3] <= x0 || b[1] >= y1 || b[4] <= y0 || b[2] >= z1 || b[5] <= z0) continue
    if (isCut(e)) {
      const previous = lastCut
      if (!previous || previous.length !== e.words.length || e.words.some((word, j) => word !== previous[j])) {
        if (newer.length) {
          remaining = host.options.merge([remaining, ...newer], 0, x0, x1, z0, z1)
          newer.length = 0
        }
        const damaged = host.options.merge([remaining, ...ownershipMasks(e, true)], 0, x0, x1, z0, z1)
        if (solidCells(damaged) < solidCells(remaining)) return true
        lastCut = e.words
      }
    }
    for (const mask of ownershipMasks(e, !!e.transient)) newer.push(mask)
  }
  return false
}

/** Only protect repairs newer than the edit position that produced this answer. */
export function uncoveredDisplayCutOp(
  host: WorldEditHost,
  cut: Edit,
  through: number | undefined,
): Edit | null {
  if (through === undefined || through >= host.editSeq) return cut
  const spans: number[] = [], w = cut.words
  for (let i = 2; i < w.length; i += 7) spans.push(w[i], w[i + 1], w[i + 2], w[i + 4], 0)
  const source = rows(spans, cut.box)
  const kept = recoverWalkInOp(host, source, through)
  if (!kept) return null
  if (kept === source) return cut
  return rowMask(kept)
}

/** Release both parts together, after the mover has committed any outstanding support checks. */
export function retireWalkInsOp(host: WorldEditHost, seqs: readonly number[]): boolean {
  if (!host.onRetireWalkIns || seqs.some(seq => seq > host.editSeq && seq <= host.submittedEditCount)) return false
  const groups: number[] = [], edits: Edit[] = []
  const indices = seqs.map(seq => editIndexOp(host, seq))
  if (host.pendingDisplayHits) for (const at of indices) {
    const edit = host.edits[at]
    if (!edit?.walkInShell) continue
    for (const hit of supportHitsOp(host, host.pendingDisplayHits)) if (needsSupportCheck(edit.box, hit)) return false
  }
  for (const at of indices) {
    const edit = host.edits[at]
    if (!edit?.walkInShell || !edit.walkInGroup) continue
    groups.push(edit.walkInGroup)
    host.retirePageGroup(edit.walkInGroup, edit.box)
    edits.push(edit)
    host.editsBytes -= edit.words.byteLength
    host.edits[at] = RETIRED_EDIT
    host.retiredEdits++
  }
  if (edits.length) {
    host.onRetireWalkIns(groups, edits)
    compactRetiredEditsOp(host)
  }
  return true
}
