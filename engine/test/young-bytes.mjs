// Counting what code allocates, for the checks that hold a frame to no allocation (#704): one owner for how Node is
// read, so a check cannot quietly read nothing.
//
// The count is the young generation's bytes in use (`v8.getHeapSpaceStatistics()`, the `new_space`), read before and
// after a window: everything V8 allocates goes there first. It is only a count while no collection empties the nursery
// inside the window, so a child that counts runs with one too big to fill (`COUNTING_FLAGS`), and a window that shrank
// is reported as NaN, never as a small number. (`v8.getHeapStatistics().total_allocated_bytes`, which junction-graph.mjs
// used to read, is gone in Node 25: it came back undefined, and its "0.0 bytes per op" was NaN printed as nothing.)
//
// Every check that uses this proves it can see an allocation, in the same process and right after its own window:
// `control` allocates a known number of small arrays, keeps them alive (so no optimiser can drop them), and must count
// at least their size.
import { getHeapSpaceStatistics } from 'node:v8'

/** Node flags for a child that counts: a 256 MB nursery that one window cannot fill, and one thread, so V8 optimises
 * the same code at the same moment in every run and an early count repeats to the byte. */
export const COUNTING_FLAGS = ['--single-threaded', '--max-semi-space-size=256', '--min-semi-space-size=256']

/** Bytes in use in the young generation now. Throws if this V8 has no `new_space` to read (the count would be 0). */
export function youngUsed() {
  for (const s of getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size
  throw new Error('young-bytes: this V8 reports no new_space; nothing here can count allocation')
}

/**
 * A counter of young-generation bytes over windows. `mark()` starts a window; `bytes()` is what was allocated since,
 * less what reading the counter costs, or NaN when a collection fell inside the window.
 */
export function youngCounter() {
  const a = youngUsed(), b = youngUsed()
  const readCost = b - a
  let at = 0
  return {
    readCost,
    mark() { at = youngUsed() },
    bytes() {
      const now = youngUsed()
      return now < at ? NaN : now - at - readCost
    },
  }
}

/**
 * The positive control: allocates `n` arrays of three numbers and keeps them. Returns the bytes counted and the least
 * they can take (16 bytes each, a header and a pointer on a 64-bit V8). In a small nursery a collection may fall in its
 * window; it is tried again (three times at most), and a NaN after that is a failure for the caller to report.
 */
export function control(n = 400) {
  const counter = youngCounter()
  let bytes = NaN
  for (let attempt = 0; attempt < 3 && !(bytes >= 0); attempt++) {
    const kept = new Array(n)
    counter.mark()
    for (let i = 0; i < n; i++) kept[i] = [i, i + 1, i + 2]
    bytes = counter.bytes()
    globalThis.__youngBytesKept = kept
  }
  return { bytes, least: n * 16 }
}
