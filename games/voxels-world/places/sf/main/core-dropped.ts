// Simulation seconds the physics core dropped by capping its step (#2268), carried from the mover's step answers to the
// flight recorder's `frame_stall.dropped_seconds`. The recorder reads the perf snapshot several times per frame, so a
// read must not clear anything: the answers are kept for a second with their arrival time and the snapshot sums
// those that came within the frame it describes.
const KEEP_MS = 1000
const noted: { at: number; seconds: number }[] = []

/** One mover step answer's dropped seconds (the core's `bodies_last_dropped_dt`); anything not a positive number is ignored. */
export const noteCoreDropped = (seconds: number | undefined, at = performance.now()): void => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return
  noted.push({ at, seconds })
  while (noted.length && at - noted[0].at > KEEP_MS) noted.shift()
}

/** What the core dropped in the last `windowMs` (the frame being judged), 0 when nothing. */
export const coreDroppedWithin = (windowMs: number, now = performance.now()): number => {
  let sum = 0
  for (const n of noted) if (now - n.at <= windowMs) sum += n.seconds
  return sum
}

/** Forgets everything noted (tests). */
export const resetCoreDropped = (): void => { noted.length = 0 }
