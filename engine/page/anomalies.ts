/**
 * The core's opt-in ring of causes (#2883, bodies/anomalies.rs): which blast, crush, fire or tree opened the support
 * and wide queues again, where `StepStats` only counts that they did. Off until `bodies_anomalies_enable(1)`.
 * The names and numbers are the core's, held to it by test/ffi-abi.mjs. Imports nothing, so any worker can.
 */

/** `EVENT_*`. */
export const ANOMALY_EVENTS = {
  SUPPORT_REOPENED: 1,
  SOLVE_CELLS_LARGE: 2,
  FORCED_FLUSH: 3,
  ASLEEP_UNSUPPORTED: 4,
  FAR_ENQUEUED: 5,
} as const

/** `CAUSE_*`: the innermost in scope when it was told. */
export const ANOMALY_CAUSES = {
  UNKNOWN: 0,
  BLAST: 1,
  BLAST_CHIP: 2,
  POST_SOLVE_CRUSH: 3,
  FIRE_BURN: 4,
  RELEASE_TREE: 5,
  FAR_RELEASE: 6,
  TALL_FAR: 7,
  SLEEP_CHECK: 8,
  EXPLICIT_ENQUEUE: 9,
} as const

/** The `u32`s of one record, in the order of `AnomalyRecord`. `bodyId` and `materialKind` are 0 for none. */
export const ANOMALY_RECORD_FIELDS = ['eventKind', 'causeTag', 'bodyId', 'materialKind', 'boxCells', 'tick'] as const
export const ANOMALY_RECORD_WORDS = 6

export type AnomalyRecord = Record<(typeof ANOMALY_RECORD_FIELDS)[number], number>

/** Copies out the `count` records at `ptr` (`bodies_anomalies_count`, `bodies_anomalies_ptr`), the oldest first. */
export function readAnomalies(memory: WebAssembly.Memory, ptr: number, count: number): AnomalyRecord[] {
  if (!ptr || !count) return []
  const words = new Uint32Array(memory.buffer, ptr, count * ANOMALY_RECORD_WORDS)
  return Array.from({ length: count }, (_, i) => {
    const at = i * ANOMALY_RECORD_WORDS
    return {
      eventKind: words[at], causeTag: words[at + 1], bodyId: words[at + 2],
      materialKind: words[at + 3], boxCells: words[at + 4], tick: words[at + 5],
    }
  })
}
