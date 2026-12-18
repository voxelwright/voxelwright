/**
 * Where a slow step of the mover went, stage by stage (#1924). `MoverTiming` says which ask was slow and how long it
 * took. This says what that time was spent on: the handler's own laps, timed here round each call, and the core's
 * counts of the work its `advance` did (bodies/stats.rs), which the core cannot time (it has no clock).
 */

/** The `u32`s at `bodies_step_stats`, in the order of `StepStats` (bodies/stats.rs, held to it by test/ffi-abi.mjs). */
export const STEP_STATS_FIELDS = [
  'substeps', 'slices', 'bodies', 'awake', 'ragdolls', 'projectiles', 'shockWaves', 'shrapnel', 'detonations',
  'ballisticEvents', 'born', 'rested', 'fractures', 'contacts', 'voxelQueries', 'pairPoints', 'sectorBuilds', 'edits',
  'supportJobs', 'supportLeft', 'supportDone', 'gatherSlices', 'solveSlices', 'coldSectors', 'solveCells',
  'syncReleases', 'syncCells', 'forcedJobs', 'forcedCells', 'farSectors', 'farSolves', 'farGathered', 'farReleases',
  'farCells', 'tallColumns', 'tallSolves', 'fusesFired', 'farLeft', 'rubbleCells', 'rubbleLeft', 'fireCells',
  'bodyFlames', 'waterCells', 'bayColumns', 'contactBuilds', 'supportBuilds', 'farBuilds', 'tallBuilds', 'breakBuilds',
  'restBuilds', 'tallCells',
] as const

export type StepWork = Record<(typeof STEP_STATS_FIELDS)[number], number>

/** The handler's laps of one step, in the order it takes them (ms). They lie within `MoverTiming.ms`, along with
 *  `readyMs` and `waitHereMs`; `supportMs` (the structural brick check) is counted apart from the lap it fell in. */
export interface StepLaps {
  /** Everything told ahead of the step: drives, motors, edits, detaches. */
  ordersMs: number
  /** The core's `bodies_advance` (or flush, blast, release, combat). */
  stepWasmMs: number
  /** Copying its words out. */
  wordsMs: number
  /** Display cuts and their receipt. */
  displayMs: number
  /** Copying the draw poses out. */
  poseCopyMs: number
  /** `bodies_count` and the like: asking what is busy wakes what was moved onto. */
  countMs: number
  /** The look for what sleeps unsupported. */
  lookMs: number
  /** The dynamic brick volumes and rubble stamps (`collectPagedSbv`). */
  sbvMs: number
}

export interface StepStages extends StepLaps {
  /** The core's counts for the call of `stepWasmMs`: an `advance` that moved time on, or a blast, release, cut, shot
   *  or throw (`Bodies::counted`). Missing for a flush (orders, repair), which counts nothing. */
  work?: StepWork
  /** Sectors the mover's core built over the whole ask, in the step or round it (edits, the look for sleepers). */
  sectorBuilds: number
  /** How much the core's memory grew over the ask (bytes). */
  grownBytes: number
  /** A fixed piece of arithmetic run just after the step, and the fastest this worker has run it (ms). Far over the
   *  fastest, the thread was being run slowly just after the step. It cannot say how it was run during the step, and a
   *  worker's first is its own fastest: compare it across the answers of one dump. */
  spinMs: number
  spinBestMs: number
}

export const readStepWork = (memory: WebAssembly.Memory, at: number): StepWork | undefined => {
  if (!at) return
  const words = new Uint32Array(memory.buffer, at, STEP_STATS_FIELDS.length)
  return Object.fromEntries(STEP_STATS_FIELDS.map((name, i) => [name, words[i]])) as StepWork
}

const SPIN_TURNS = 1_000_000
let spinBest = Infinity
/** Read by nothing: it is here so that the loop's work cannot be thrown away. */
export let spun = 0

/** Run only after a step that was already slow: it costs about a millisecond. */
export function spin(): { spinMs: number; spinBestMs: number } {
  const from = performance.now()
  let x = 1
  for (let i = 0; i < SPIN_TURNS; i++) x = (Math.imul(x, 48271) + i) | 0
  spun = x
  const spinMs = performance.now() - from
  spinBest = Math.min(spinBest, spinMs)
  return { spinMs, spinBestMs: spinBest }
}
