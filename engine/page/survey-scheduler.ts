// Off-main-rAF time-sliced + double-buffered scheduler for roadField, wallField, and roadFinish
// survey updates (#1617). Keeps Frame-1 boot and deterministic `burst()` tests synchronous, then
// moves all live high-speed 10 m / 12 m survey recomputes out of `rAF` into post-frame macrotasks
// (at most one stage per tick) with pre-allocated double-buffered staging and at most one GPU
// upload per frame.
import type { RoadProfiles } from './marks.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { ROAD_BUFFER_WORDS, ROAD_STRIDE, ROAD_WORDS, roadFieldUpdater } from './road-surface.ts'
import { WALL_WORDS, wallFieldUpdater } from './wall-surface.ts'
import { roadFinishInstaller } from './wasm.ts'

export type SurveyCore = Pick<
  Core,
  | 'memory'
  | 'bay_road_epoch'
  | 'bay_road_field'
  | 'bay_road_field_words'
  | 'bay_sidewalks'
  | 'bay_sidewalk_words'
  | 'bay_wall_field'
  | 'bay_wall_field_words'
  | 'bay_marks_room'
  | 'bay_road_finish'
>

export type SurveyMarchSink = Pick<Marcher, 'roadField' | 'wallField'>

export interface SurveySchedulerStats {
  readonly syncRuns: number
  readonly asyncStages: number
  readonly roadCommits: number
  readonly wallCommits: number
  readonly rafChecks: number
}

export interface SurveyScheduler {
  /**
   * Called each frame from `rAF`.
   * - When `sync` is true (initial boot cover, `inBurst`, or first publish), runs synchronously.
   * - Otherwise runs zero Wasm survey work inside `rAF`: commits at most one ready staged buffer
   *   and queues a post-frame time-sliced stage if the eye crossed a stride or epoch changed.
   */
  frame(
    core: SurveyCore,
    march: SurveyMarchSink,
    roadProfiles: RoadProfiles | null,
    eyeX: number,
    eyeZ: number,
    now: number,
    active: boolean,
    sync: boolean,
  ): void
  /** Schedules the next pending post-frame stage immediately after `queue.submit()`. */
  kickAfterSubmit(): void
  /** Diagnostic counters for tests & telemetry. */
  readonly stats: SurveySchedulerStats
  /** Cancels any pending post-frame timer on teardown. */
  dispose(): void
}

const WALL_STRIDE = 120
const SIDEWALK_INITIAL_WORDS = 16_384

export function createSurveyScheduler(
  scheduleTask: (fn: () => void) => ReturnType<typeof setTimeout> = (fn) => setTimeout(fn, 0),
  cancelTask: (handle: ReturnType<typeof setTimeout>) => void = (handle) => clearTimeout(handle),
): SurveyScheduler {
  let nearbyProfiles: Uint8Array | null = null
  const installRoadFinish = roadFinishInstaller(() => nearbyProfiles)
  const updateRoadField = roadFieldUpdater()
  const updateWallField = wallFieldUpdater()

  // Pre-allocated double-buffered CPU staging arrays (zero per-update heap allocations).
  let roadBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(ROAD_BUFFER_WORDS),
    new Float32Array(ROAD_BUFFER_WORDS),
  ]
  let walkBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(SIDEWALK_INITIAL_WORDS),
    new Float32Array(SIDEWALK_INITIAL_WORDS),
  ]
  let wallBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(WALL_WORDS),
    new Float32Array(WALL_WORDS),
  ]

  let roadBack = 0
  let roadReadySlot = -1
  let roadReadyLen = 0
  let walkReadyLen = 0
  let walkHasData = false

  let wallBack = 0
  let wallReadySlot = -1
  let wallReadyLen = 0

  let hasPublishedOnce = false
  let lastReqEpoch = -1
  let lastReqMemory: WebAssembly.Memory | undefined
  let lastReqRoadX = NaN
  let lastReqRoadZ = NaN
  let lastReqWallX = NaN
  let lastReqWallZ = NaN
  let lastFinishX = NaN
  let lastFinishZ = NaN
  let lastFinishProfile: Uint8Array | null = null
  let lastFinishMemory: WebAssembly.Memory | undefined
  let stageCursor = 0
  let roadRetryDue = Infinity
  let roadRetryDelay = 500

  // Pending post-frame work state (single-owner, zero allocations per frame).
  let latestCore: SurveyCore | null = null
  let latestProfiles: RoadProfiles | null = null
  let latestEyeX = 0
  let latestEyeZ = 0
  let latestNow = 0
  let latestActive = false
  let wantFinish = false
  let wantRoad = false
  let wantWall = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let needKick = false
  let disposed = false

  let syncRuns = 0
  let asyncStages = 0
  let roadCommits = 0
  let wallCommits = 0
  let rafChecks = 0

  const ensureRoadBuf = (slot: 0 | 1, len: number): Float32Array<ArrayBuffer> => {
    if (roadBufs[slot].length < len) roadBufs[slot] = new Float32Array(len)
    return roadBufs[slot]
  }
  const ensureWalkBuf = (slot: 0 | 1, len: number): Float32Array<ArrayBuffer> => {
    if (walkBufs[slot].length < len) walkBufs[slot] = new Float32Array(len)
    return walkBufs[slot]
  }
  const ensureWallBuf = (slot: 0 | 1, len: number): Float32Array<ArrayBuffer> => {
    if (wallBufs[slot].length < len) wallBufs[slot] = new Float32Array(len)
    return wallBufs[slot]
  }

  const stageSink: SurveyMarchSink = {
    roadField(knots, walk) {
      const slot = roadBack as 0 | 1
      const dst = ensureRoadBuf(slot, knots.length)
      dst.set(knots, 0)
      roadReadyLen = knots.length
      if (walk && walk.length > 0) {
        const wDst = ensureWalkBuf(slot, walk.length)
        wDst.set(walk, 0)
        walkReadyLen = walk.length
        walkHasData = true
      } else {
        walkReadyLen = 0
        walkHasData = false
      }
      roadReadySlot = slot
      roadBack = 1 - slot
      if (knots.length > ROAD_WORDS && knots[ROAD_WORDS] < 0) {
        roadRetryDue = latestNow + roadRetryDelay
        roadRetryDelay = Math.min(15_000, roadRetryDelay * 2)
      } else {
        roadRetryDue = Infinity
        roadRetryDelay = 500
      }
    },
    wallField(planes) {
      const slot = wallBack as 0 | 1
      const dst = ensureWallBuf(slot, planes.length)
      dst.set(planes, 0)
      wallReadyLen = planes.length
      wallReadySlot = slot
      wallBack = 1 - slot
    },
  }

  const runOneAsyncStage = (): void => {
    timer = null
    if (disposed || !latestCore) return
    const core = latestCore
    // Round-robin across Finish -> Road -> Wall so continuous 150 mph motion can never starve a stage (#1617).
    for (let tries = 0; tries < 3; tries++) {
      const stage = stageCursor
      stageCursor = (stageCursor + 1) % 3
      if (stage === 0 && wantFinish) {
        wantFinish = false
        if (latestActive && latestProfiles && core.bay_road_field && core.bay_road_epoch) {
          const prof = latestProfiles(latestEyeX, latestEyeZ)
          nearbyProfiles = prof
          lastFinishProfile = prof
          lastFinishMemory = core.memory
          lastFinishX = Math.floor(latestEyeX)
          lastFinishZ = Math.floor(latestEyeZ)
          installRoadFinish(core, latestNow)
          asyncStages++
          wantRoad = true
        }
        break
      }
      if (stage === 1 && wantRoad) {
        wantRoad = false
        updateRoadField(core, stageSink, latestEyeX, latestEyeZ, latestNow, latestActive)
        lastReqRoadX = Math.floor(latestEyeX)
        lastReqRoadZ = Math.floor(latestEyeZ)
        if (core.bay_road_epoch) lastReqEpoch = core.bay_road_epoch()
        lastReqMemory = core.memory
        asyncStages++
        break
      }
      if (stage === 2 && wantWall) {
        wantWall = false
        updateWallField(core, stageSink, latestEyeX, latestEyeZ, latestActive)
        lastReqWallX = Math.floor(latestEyeX)
        lastReqWallZ = Math.floor(latestEyeZ)
        if (core.bay_road_epoch) lastReqEpoch = core.bay_road_epoch()
        lastReqMemory = core.memory
        asyncStages++
        break
      }
    }
    if (!disposed && (wantFinish || wantRoad || wantWall) && timer === null) {
      timer = scheduleTask(runOneAsyncStage)
    }
  }

  const commitOneReady = (march: SurveyMarchSink): void => {
    // Upload at most one staged survey buffer per rAF frame so road (540 KB) and wall (328 KB)
    // GPU writes never stack in a single frame (#1617).
    if (roadReadySlot >= 0) {
      const slot = roadReadySlot
      roadReadySlot = -1
      const knots = roadBufs[slot].subarray(0, roadReadyLen)
      const walk = walkHasData ? walkBufs[slot].subarray(0, walkReadyLen) : undefined
      march.roadField(knots, walk)
      roadCommits++
      return
    }
    if (wallReadySlot >= 0) {
      const slot = wallReadySlot
      wallReadySlot = -1
      const planes = wallBufs[slot].subarray(0, wallReadyLen)
      march.wallField(planes)
      wallCommits++
    }
  }

  return {
    get stats(): SurveySchedulerStats {
      return { syncRuns, asyncStages, roadCommits, wallCommits, rafChecks }
    },

    frame(core, march, roadProfiles, eyeX, eyeZ, now, active, sync) {
      rafChecks++
      const forceSync = sync || !hasPublishedOnce
      if (forceSync) {
        // Cancel any stale async work and run synchronously for Frame-1 boot or deterministic `burst()`.
        if (timer !== null) { cancelTask(timer); timer = null }
        wantFinish = false; wantRoad = false; wantWall = false; needKick = false
        roadReadySlot = -1; wallReadySlot = -1
        if (active && roadProfiles && core.bay_road_field && core.bay_road_epoch) {
          nearbyProfiles = roadProfiles(eyeX, eyeZ)
          lastFinishProfile = nearbyProfiles
          lastFinishMemory = core.memory
          installRoadFinish(core, now)
        }
        updateRoadField(core, march, eyeX, eyeZ, now, active)
        updateWallField(core, march, eyeX, eyeZ, active)
        if (active && core.bay_road_field && core.bay_road_epoch) {
          hasPublishedOnce = true
          lastReqEpoch = core.bay_road_epoch()
          lastReqMemory = core.memory
          lastReqRoadX = Math.floor(eyeX)
          lastReqRoadZ = Math.floor(eyeZ)
          lastReqWallX = Math.floor(eyeX)
          lastReqWallZ = Math.floor(eyeZ)
          lastFinishX = Math.floor(eyeX)
          lastFinishZ = Math.floor(eyeZ)
        }
        syncRuns++
        return
      }

      // Live play rAF path: zero Wasm survey computation inside rAF.
      commitOneReady(march)

      latestCore = core
      latestProfiles = roadProfiles
      latestEyeX = eyeX
      latestEyeZ = eyeZ
      latestNow = now
      latestActive = active

      const hasCoreRoad = Boolean(core.bay_road_field && core.bay_road_epoch)
      const currentEpoch = hasCoreRoad ? core.bay_road_epoch!() : -1
      const memChanged = lastReqMemory !== core.memory
      const epochChanged = hasCoreRoad && currentEpoch !== lastReqEpoch

      if (!hasCoreRoad && lastReqMemory !== undefined) {
        // Core rollback without survey exports: clear via async stage.
        wantRoad = true
        wantWall = true
      } else if (active) {
        if (roadProfiles && hasCoreRoad) {
          const movedFinish = !Number.isFinite(lastFinishX) || Math.abs(eyeX - lastFinishX) > ROAD_STRIDE || Math.abs(eyeZ - lastFinishZ) > ROAD_STRIDE
          if (movedFinish || memChanged || lastFinishMemory !== core.memory || lastFinishProfile === null) {
            wantFinish = true
          }
        }
        const movedRoad = !Number.isFinite(lastReqRoadX) || Math.abs(eyeX - lastReqRoadX) > ROAD_STRIDE || Math.abs(eyeZ - lastReqRoadZ) > ROAD_STRIDE
        if (epochChanged || memChanged || movedRoad || now >= roadRetryDue) {
          if (epochChanged || memChanged || movedRoad) roadRetryDelay = 500
          roadRetryDue = Infinity
          wantRoad = true
        }
        const movedWall = !Number.isFinite(lastReqWallX) || Math.abs(eyeX - lastReqWallX) > WALL_STRIDE || Math.abs(eyeZ - lastReqWallZ) > WALL_STRIDE
        if (epochChanged || memChanged || movedWall) {
          wantWall = true
        }
      } else if (epochChanged || memChanged) {
        // Indoors: a swapped core or landed pack updates wall planes through windows.
        wantWall = true
      }

      if (wantFinish || wantRoad || wantWall) {
        needKick = true
      }
    },

    kickAfterSubmit() {
      if (disposed || !needKick || timer !== null) return
      needKick = false
      if (wantFinish || wantRoad || wantWall) {
        timer = scheduleTask(runOneAsyncStage)
      }
    },

    dispose() {
      disposed = true
      if (timer !== null) { cancelTask(timer); timer = null }
      latestCore = null
      latestProfiles = null
      wantFinish = false; wantRoad = false; wantWall = false; needKick = false
      roadReadySlot = -1; wallReadySlot = -1
    },
  }
}
