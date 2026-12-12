// A column's edits made fewer (#544, #704): the plan of which runs of row edits are merged into one, and the merge
// itself as the core's `merge_rows` does it. One copy for both threads that run it: the page's (world.ts `tidy`, in
// tests and with `tidyOnMakers` off) and a maker's (worker.ts, a `TidyAsk`), so a column's edits are merged off the
// page's thread (#704: up to 60 ms a column when merged in `World.update`).

import type { Edit } from './edits.ts'
import { holdsFiner, stream } from './edits.ts'
import { releaseBuffer, wasmView } from './wasm.ts'

/** The core's exports a merge needs (lib.rs `merge_rows`, `merged_words`; `edits_room` holds the edits it reads). */
export interface MergeCore {
  memory: WebAssembly.Memory
  edits_room(words: number): number
  merge_rows(lod: number, x0: number, x1: number, z0: number, z1: number): number
  merged_words(): number
}

/** Edits, one after another, as one edit of rows a column of sectors reads the same after their balls and blasts (the core's `merge_rows`). */
export function mergeRows(core: MergeCore, edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number): Edit {
  const words = stream(edits)
  try {
    const room = core.edits_room(words.length)
    wasmView(Int32Array, core.memory, room, words.length).set(words)
  } finally {
    releaseBuffer(words.buffer)
  }
  const n = core.merge_rows(lod, x0, x1, z0, z1), merged = wasmView(Int32Array, core.memory, core.merged_words(), n).slice()
  let y0 = 0, y1 = 0
  for (let i = 2; i < n; i += 5) { y0 = i === 2 ? merged[4] : Math.min(y0, merged[i + 2]); y1 = i === 2 ? merged[4] + 1 : Math.max(y1, merged[i + 2] + 1) }
  return { words: merged, box: [x0, y0, z0, x1, y1, z1] }
}

/** The most row words one merge takes (#544): a phone's core holds half a desk's. */
export const maxMergeWordsOf = (tier: string): number => (tier === 'phone' ? 80_000 : 160_000)

/**
 * A column's edits made fewer: compacts row edits using size-tiered (LSM-style) merging so arriving small rubble edits
 * never force re-merging a large head every few edits, while large coarse columns (> 160,000 row words) compact bounded
 * tail chunks and LSM tiers instead of aborting permanently (#544). Balls/boxes stay before merged rows (the core applies
 * later compact edits to earlier rows, preserving exact order). With an edit of finer cells among them the order is kept:
 * each contiguous run of edits of rows becomes one.
 *
 * `mergeEdits` merges a slice of them (`mergeRows` for the column). Returns the column's new list, whose entries are
 * either `reach`'s own or among `created` (every edit `mergeEdits` made, kept or not), or null where nothing was merged.
 */
export function planTidy(reach: readonly Edit[], mergeEdits: (edits: readonly Edit[]) => Edit, maxMergeWords: number): { out: Edit[]; created: Edit[] } | null {
  const out: Edit[] = []
  // A mixed record must remain intact even if the first tag is a row.
  const fine = (e: Edit) => holdsFiner(e.words)
  const rows = (e: Edit) => (e.words[0] === 1 || e.words[0] === 2) && !fine(e)
  const nonEmpty = (e: Edit) => e.words.length > 0 && !(e.words[0] === 2 && (e.words.length < 2 || e.words[1] <= 0))
  const created: Edit[] = []
  const merge = (edits: readonly Edit[]) => { const m = mergeEdits(edits); created.push(m); return m }
  if (!reach.some(fine)) {
    // Pass 1: Size-tiered compaction of contiguous `rows` runs between compact edits (`Ball` tag 0 / `Boxes` tag 5).
    let changed = false
    for (let i = 0; i < reach.length;) {
      if (!rows(reach[i])) { out.push(reach[i++]); continue }
      let j = i
      while (j < reach.length && rows(reach[j])) j++
      if (j - i < 2) {
        out.push(reach[i])
      } else {
        // Within a contiguous rows run, keep a large already-merged head untouched until tail reaches 25% of it
        // and keep each merge call within `maxMergeWords`.
        let cut = i, tailWords = 0
        for (let k = j - 1; k >= i; k--) {
          const w = reach[k].words.length
          if (k < j - 1 && ((w >= 20_000 && w >= tailWords * 4) || tailWords + w > maxMergeWords)) { cut = k + 1; break }
          tailWords += w
        }
        if (j - cut >= 4 || (j - cut >= 2 && tailWords >= 32_000)) {
          for (let k = i; k < cut; k++) out.push(reach[k])
          const m = merge(reach.slice(cut, j))
          if (nonEmpty(m)) out.push(m)
          changed = true
        } else {
          for (let k = i; k < j; k++) out.push(reach[k])
        }
      }
      i = j
    }
    if (!changed) {
      // Pass 2: Collapse `rows` scattered across interleaved compact edits. Never permanently abort above 160k words
      // and never bypass the 160k budget / 4x LSM head guard (strictly O(N) linear bounded chunks, #544).
      let rowCount = 0, rowWords = 0
      for (let i = 0; i < reach.length; i++) if (rows(reach[i])) { rowCount++; rowWords += reach[i].words.length }
      if (rowCount < 2) return null
      if (rowWords <= maxMergeWords) {
        if (rowCount < 8) return null
        out.length = 0
        for (let i = 0; i < reach.length; i++) if (!rows(reach[i])) out.push(reach[i])
        const m = merge(reach)
        if (nonEmpty(m)) out.push(m)
      } else {
        const compactSlice = (slice: readonly Edit[], dst: Edit[]) => {
          for (let k = 0; k < slice.length; k++) if (!rows(slice[k])) dst.push(slice[k])
          const m = merge(slice)
          if (nonEmpty(m)) dst.push(m)
        }
        // Step A: LSM tail compaction respecting both the 160k cap and the 4x head guard from the first row edit.
        let cur: readonly Edit[] = reach
        let anyMerged = false
        {
          let cut = cur.length, tailRows = 0, tailWords = 0
          for (let k = cur.length - 1; k >= 0; k--) {
            if (!rows(cur[k])) continue
            const w = cur[k].words.length
            if (tailRows >= 1 && (tailWords + w > maxMergeWords || (w >= 20_000 && w >= tailWords * 4))) break
            tailRows++
            tailWords += w
            cut = k
          }
          if (tailRows >= 4 || (tailRows >= 2 && tailWords >= 32_000)) {
            const next: Edit[] = cur.slice(0, cut)
            compactSlice(cur.slice(cut), next)
            cur = next
            anyMerged = true
          }
        }
        // Step B: If a backlog still has >= 8 row edits, do one linear disjoint pass packing adjacent spans <= 160k words
        // (never re-merging an already-large tier into a tiny tail or snowballing > 160k in O(N^2)).
        let curRows = 0, curWords = 0
        for (let i = 0; i < cur.length; i++) if (rows(cur[i])) { curRows++; curWords += cur[i].words.length }
        if (curRows >= 8 && curWords > maxMergeWords) {
          const next: Edit[] = []
          let gStart = -1, gLastRow = -1, gRows = 0, gWords = 0
          const flushGroup = (end: number) => {
            if (gStart < 0) return
            const split = gLastRow + 1
            if (gRows >= 2) { compactSlice(cur.slice(gStart, split), next); anyMerged = true }
            else for (let k = gStart; k < split; k++) next.push(cur[k])
            // Preserve any non-row edits between this group's last row edit and the next group in their exact place.
            for (let k = split; k < end; k++) next.push(cur[k])
            gStart = -1; gLastRow = -1; gRows = 0; gWords = 0
          }
          for (let i = 0; i < cur.length; i++) {
            const e = cur[i]
            if (!rows(e)) {
              if (gStart < 0) next.push(e)
              continue
            }
            const w = e.words.length
            if (gStart < 0) {
              gStart = i; gLastRow = i; gRows = 1; gWords = w
            } else if (gWords + w <= maxMergeWords && !(gWords >= 20_000 && gWords >= w * 4 && gRows === 1) && !(w >= 20_000 && w >= gWords * 4)) {
              gLastRow = i; gRows++; gWords += w
            } else {
              flushGroup(i)
              gStart = i; gLastRow = i; gRows = 1; gWords = w
            }
          }
          flushGroup(cur.length)
          cur = next
          curRows = 0; curWords = 0
          for (let i = 0; i < cur.length; i++) if (rows(cur[i])) { curRows++; curWords += cur[i].words.length }
        }
        // If overlapping runs collapsed total rowWords under the 160k ceiling, finish with one clean merge
        // unless a large head still exceeds 4x the remaining tail (respecting the LSM head guard near 160k).
        let maxW = 0
        for (let i = 0; i < cur.length; i++) if (rows(cur[i]) && cur[i].words.length > maxW) maxW = cur[i].words.length
        const headGuarded = maxW >= 20_000 && maxW >= (curWords - maxW) * 4
        if (curRows >= 2 && curWords <= maxMergeWords && !headGuarded) {
          const next: Edit[] = []
          compactSlice(cur, next)
          cur = next
          anyMerged = true
        }
        if (!anyMerged) return null
        out.length = 0
        out.push(...cur)
      }
    }
  } else for (let i = 0; i < reach.length;) {
    let j = i
    while (j < reach.length && rows(reach[j])) j++
    if (j - i >= 2) {
      const m = merge(reach.slice(i, j))
      if (nonEmpty(m)) out.push(m)
    } else if (j > i) out.push(reach[i])
    if (j < reach.length) out.push(reach[j])
    i = j + 1
  }
  return { out, created }
}
