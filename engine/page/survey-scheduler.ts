// Off-main-rAF time-sliced + double-buffered scheduler for roadField, wallField, and roadFinish
// survey updates (#1617). Keeps Frame-1 boot and deterministic `burst()` tests synchronous, then
// moves all live high-speed 10 m / 12 m survey recomputes out of `rAF` into post-frame macrotasks
// (at most one stage per tick) with pre-allocated double-buffered staging and at most one GPU
// upload per frame.
import type { RoadProfiles } from './marks.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { ROAD_BASE_WORDS, ROAD_STRIDE, ROAD_WORDS, roadFieldUpdater } from './road-surface.ts'
import { FAR_WALLS_ON, FAR_WALL_WORDS, WALL_WORDS, farWallFieldUpdater, wallFieldUpdater } from './wall-surface.ts'
import { BRIDGE_DECKS_ON, BRIDGE_WORDS, bridgeFieldUpdater } from './bridge-surface.ts'
import { roadFinishInstaller, wasmView } from './wasm.ts'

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
  | 'bay_far_wall_field'
  | 'bay_far_wall_begin'
  | 'bay_far_wall_step'
  | 'bay_far_wall_field_ptr'
  | 'bay_far_wall_field_words'
  | 'bay_bridge_field'
  | 'bay_bridge_field_words'
  | 'bay_marks_room'
  | 'bay_road_finish'
>

export type SurveyMarchSink = Pick<Marcher, 'roadField' | 'wallField'> & Partial<Pick<Marcher, 'farWallField' | 'bridgeField'>>

export interface SurveySchedulerStats {
  readonly syncRuns: number
  readonly asyncStages: number
  readonly roadCommits: number
  readonly wallCommits: number
  readonly farWallCommits: number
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
const FAR_WALL_STRIDE = 400
/** Houses gathered per post-frame slice when `bay_far_wall_begin`/`step` are available (~1 ms per slice, #2855). */
const FAR_WALL_SLICE_HOUSES = 250
const SIDEWALK_INITIAL_WORDS = 16_384
const ROAD = 0, WALL = 1, FAR_WALL = 2, BRIDGE = 3

export function createSurveyScheduler(
  scheduleTask: (fn: () => void) => ReturnType<typeof setTimeout> = (fn) => setTimeout(fn, 0),
  cancelTask: (handle: ReturnType<typeof setTimeout>) => void = (handle) => clearTimeout(handle),
  farWallsEnabled: boolean = FAR_WALLS_ON,
): SurveyScheduler {
  let nearbyProfiles: Uint8Array | null = null
  const installRoadFinish = roadFinishInstaller(() => nearbyProfiles)
  const updateRoadField = roadFieldUpdater()
  const updateWallField = wallFieldUpdater()
  const updateFarWallField = farWallFieldUpdater(farWallsEnabled)
  const updateBridgeField = bridgeFieldUpdater(farWallsEnabled && BRIDGE_DECKS_ON)

  // Pre-allocated double-buffered CPU staging arrays (zero per-update heap allocations).
  let roadBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(ROAD_BASE_WORDS),
    new Float32Array(ROAD_BASE_WORDS),
  ]
  let walkBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(SIDEWALK_INITIAL_WORDS),
    new Float32Array(SIDEWALK_INITIAL_WORDS),
  ]
  let wallBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [
    new Float32Array(WALL_WORDS),
    new Float32Array(WALL_WORDS),
  ]
  // Allocate far-wall & bridge staging lazily only when enabled so phone tiers pay zero RAM.
  let farWallBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] | null = null
  let bridgeBufs: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] | null = null

  let roadBack = 0
  let roadReadySlot = -1
  let roadReadyLen = 0
  let walkReadyLen = 0
  let walkHasData = false

  let wallBack = 0
  let wallReadySlot = -1
  let wallReadyLen = 0

  let farWallBack = 0
  let farWallReadySlot = -1
  let farWallReadyLen = 0
  let farWallStepping = false
  let farWallTargetX = 0
  let farWallTargetZ = 0
  let farWallTargetEpoch = -1
  let farWallTargetMemory: WebAssembly.Memory | undefined

  let bridgeBack = 0
  let bridgeReadySlot = -1
  let bridgeReadyLen = 0

  let hasPublishedOnce = false
  // The survey (and the core) each field was last made from. One for all lost a survey that came between two stages: the
  // later stage noted it, and the earlier field stayed as it was until the player had moved on (#2844).
  const madeEpoch = [-1, -1, -1, -1]
  const madeMemory: (WebAssembly.Memory | undefined)[] = [undefined, undefined, undefined, undefined]
  const made = (field: number, core: SurveyCore): void => {
    if (core.bay_road_epoch) madeEpoch[field] = core.bay_road_epoch()
    madeMemory[field] = core.memory
  }
  let lastReqRoadX = NaN
  let lastReqRoadZ = NaN
  let lastReqWallX = NaN
  let lastReqWallZ = NaN
  let lastReqFarWallX = NaN
  let lastReqFarWallZ = NaN
  let lastReqBridgeX = NaN
  let lastReqBridgeZ = NaN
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
  let wantFarWall = false
  let wantBridge = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let needKick = false
  let disposed = false

  let syncRuns = 0
  let asyncStages = 0
  let roadCommits = 0
  let wallCommits = 0
  let farWallCommits = 0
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
  const ensureFarWallBuf = (slot: 0 | 1, len: number): Float32Array<ArrayBuffer> => {
    if (!farWallBufs) {
      const cap = Math.max(FAR_WALL_WORDS, len)
      farWallBufs = [new Float32Array(cap), new Float32Array(cap)]
    } else if (farWallBufs[slot].length < len) {
      farWallBufs[slot] = new Float32Array(len)
    }
    return farWallBufs[slot]
  }
  const ensureBridgeBuf = (slot: 0 | 1, len: number): Float32Array<ArrayBuffer> => {
    if (!bridgeBufs) {
      const cap = Math.max(BRIDGE_WORDS, len)
      bridgeBufs = [new Float32Array(cap), new Float32Array(cap)]
    } else if (bridgeBufs[slot].length < len) {
      bridgeBufs[slot] = new Float32Array(len)
    }
    return bridgeBufs[slot]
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
    farWallField(planes) {
      const slot = farWallBack as 0 | 1
      const dst = ensureFarWallBuf(slot, planes.length)
      dst.set(planes, 0)
      farWallReadyLen = planes.length
      farWallReadySlot = slot
      farWallBack = 1 - slot
    },
    bridgeField(data) {
      const slot = bridgeBack as 0 | 1
      const dst = ensureBridgeBuf(slot, data.length)
      dst.set(data, 0)
      bridgeReadyLen = data.length
      bridgeReadySlot = slot
      bridgeBack = 1 - slot
    },
  }

  const runOneAsyncStage = (): void => {
    timer = null
    if (disposed || !latestCore) return
    const core = latestCore
    // Round-robin across Finish -> Road -> Wall -> FarWall -> Bridge so continuous motion never starves a stage
    // and near/far wall/bridge refreshes never run in the same frame (#1617, #2580, #2839).
    for (let tries = 0; tries < 5; tries++) {
      const stage = stageCursor
      stageCursor = (stageCursor + 1) % 5
      if (stage === 0 && wantFinish) {
        wantFinish = false
        if (latestActive && latestProfiles && core.bay_road_field && core.bay_road_epoch) {
          const prof = latestProfiles(latestEyeX, latestEyeZ)
          nearbyProfiles = prof
          lastFinishProfile = prof
          lastFinishMemory = core.memory
          lastFinishX = Math.floor(latestEyeX)
          lastFinishZ = Math.floor(latestEyeZ)
          // (A finish that was taken in moves the epoch too, and only the road is made of it.)
          const before = core.bay_road_epoch()
          installRoadFinish(core, latestNow)
          for (const field of [WALL, FAR_WALL, BRIDGE]) if (madeEpoch[field] === before) madeEpoch[field] = core.bay_road_epoch()
          asyncStages++
          wantRoad = true
        }
        break
      }
      if (stage === 1 && wantRoad) {
        wantRoad = false
        updateRoadField(core, stageSink, latestEyeX, latestEyeZ, latestNow, latestActive)
        // (Indoors, or in a core without one, the road is left as it is.)
        if (latestActive || !core.bay_road_epoch) {
          lastReqRoadX = Math.floor(latestEyeX)
          lastReqRoadZ = Math.floor(latestEyeZ)
          made(ROAD, core)
        }
        asyncStages++
        break
      }
      if (stage === 2 && wantWall) {
        wantWall = false
        updateWallField(core, stageSink, latestEyeX, latestEyeZ, latestActive)
        lastReqWallX = Math.floor(latestEyeX)
        lastReqWallZ = Math.floor(latestEyeZ)
        made(WALL, core)
        asyncStages++
        break
      }
      if (stage === 3 && wantFarWall) {
        const sliced = Boolean(
          farWallsEnabled
            && core.bay_far_wall_begin
            && core.bay_far_wall_step
            && core.bay_far_wall_field_ptr
            && core.bay_far_wall_field_words
            && core.bay_road_epoch,
        )
        if (sliced) {
          const current = core.bay_road_epoch!()
          if (!farWallStepping || farWallTargetMemory !== core.memory) {
            if (!latestActive && (madeMemory[FAR_WALL] === undefined || (madeMemory[FAR_WALL] === core.memory && madeEpoch[FAR_WALL] === current))) {
              wantFarWall = false
              farWallStepping = false
              break
            }
            farWallTargetX = Math.floor(latestEyeX)
            farWallTargetZ = Math.floor(latestEyeZ)
            farWallTargetEpoch = current
            farWallTargetMemory = core.memory
            core.bay_far_wall_begin!(farWallTargetX, farWallTargetZ)
            farWallStepping = true
          }
          const done = core.bay_far_wall_step!(FAR_WALL_SLICE_HOUSES) !== 0
          if (done) {
            const ptr = core.bay_far_wall_field_ptr!()
            const words = core.bay_far_wall_field_words!()
            stageSink.farWallField!(wasmView(Float32Array, core.memory, ptr, words))
            lastReqFarWallX = farWallTargetX
            lastReqFarWallZ = farWallTargetZ
            madeEpoch[FAR_WALL] = farWallTargetEpoch
            madeMemory[FAR_WALL] = core.memory
            farWallStepping = false
            wantFarWall = false
          }
        } else {
          farWallStepping = false
          wantFarWall = false
          updateFarWallField(core, stageSink, latestEyeX, latestEyeZ, latestActive)
          lastReqFarWallX = Math.floor(latestEyeX)
          lastReqFarWallZ = Math.floor(latestEyeZ)
          made(FAR_WALL, core)
        }
        asyncStages++
        break
      }
      if (stage === 4 && wantBridge) {
        wantBridge = false
        updateBridgeField(core, stageSink, latestEyeX, latestEyeZ, latestActive)
        lastReqBridgeX = Math.floor(latestEyeX)
        lastReqBridgeZ = Math.floor(latestEyeZ)
        made(BRIDGE, core)
        asyncStages++
        break
      }
    }
    if (!disposed && (wantFinish || wantRoad || wantWall || wantFarWall || wantBridge) && timer === null) {
      timer = scheduleTask(runOneAsyncStage)
    }
  }

  const commitOneReady = (march: SurveyMarchSink): void => {
    // Upload at most one staged survey buffer per rAF frame so road, near-wall, and far-wall
    // GPU writes never stack in a single frame (#1617, #2580).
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
      return
    }
    if (farWallReadySlot >= 0 && farWallBufs && march.farWallField) {
      const slot = farWallReadySlot
      farWallReadySlot = -1
      const planes = farWallBufs[slot].subarray(0, farWallReadyLen)
      march.farWallField(planes)
      farWallCommits++
      return
    }
    if (bridgeReadySlot >= 0 && bridgeBufs && march.bridgeField) {
      const slot = bridgeReadySlot
      bridgeReadySlot = -1
      const data = bridgeBufs[slot].subarray(0, bridgeReadyLen)
      march.bridgeField(data)
    }
  }

  return {
    get stats(): SurveySchedulerStats {
      return { syncRuns, asyncStages, roadCommits, wallCommits, farWallCommits, rafChecks }
    },

    frame(core, march, roadProfiles, eyeX, eyeZ, now, active, sync) {
      rafChecks++
      const forceSync = sync || !hasPublishedOnce
      if (forceSync) {
        // Cancel any stale async work and run synchronously for Frame-1 boot or deterministic `burst()`.
        if (timer !== null) { cancelTask(timer); timer = null }
        wantFinish = false; wantRoad = false; wantWall = false; wantFarWall = false; wantBridge = false; needKick = false
        farWallStepping = false
        roadReadySlot = -1; wallReadySlot = -1; farWallReadySlot = -1; bridgeReadySlot = -1
        if (active && roadProfiles && core.bay_road_field && core.bay_road_epoch) {
          nearbyProfiles = roadProfiles(eyeX, eyeZ)
          lastFinishProfile = nearbyProfiles
          lastFinishMemory = core.memory
          installRoadFinish(core, now)
        }
        updateRoadField(core, march, eyeX, eyeZ, now, active)
        updateWallField(core, march, eyeX, eyeZ, active)
        if (farWallsEnabled) updateFarWallField(core, march, eyeX, eyeZ, active)
        if (farWallsEnabled && BRIDGE_DECKS_ON) updateBridgeField(core, march, eyeX, eyeZ, active)
        if (active && core.bay_road_field && core.bay_road_epoch) {
          hasPublishedOnce = true
          for (const field of [ROAD, WALL, FAR_WALL, BRIDGE]) made(field, core)
          lastReqRoadX = Math.floor(eyeX)
          lastReqRoadZ = Math.floor(eyeZ)
          lastReqWallX = Math.floor(eyeX)
          lastReqWallZ = Math.floor(eyeZ)
          lastReqFarWallX = Math.floor(eyeX)
          lastReqFarWallZ = Math.floor(eyeZ)
          lastReqBridgeX = Math.floor(eyeX)
          lastReqBridgeZ = Math.floor(eyeZ)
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
      const stale = (field: number): boolean => madeMemory[field] !== core.memory || (hasCoreRoad && currentEpoch !== madeEpoch[field])

      if (!hasCoreRoad && madeMemory[ROAD] !== undefined) {
        // Core rollback without survey exports: clear via async stage.
        wantRoad = true
        wantWall = true
        if (farWallsEnabled) wantFarWall = true
        if (farWallsEnabled && BRIDGE_DECKS_ON) wantBridge = true
      } else if (active) {
        if (roadProfiles && hasCoreRoad) {
          const movedFinish = !Number.isFinite(lastFinishX) || Math.abs(eyeX - lastFinishX) > ROAD_STRIDE || Math.abs(eyeZ - lastFinishZ) > ROAD_STRIDE
          if (movedFinish || lastFinishMemory !== core.memory || lastFinishProfile === null) {
            wantFinish = true
          }
        }
        const movedRoad = !Number.isFinite(lastReqRoadX) || Math.abs(eyeX - lastReqRoadX) > ROAD_STRIDE || Math.abs(eyeZ - lastReqRoadZ) > ROAD_STRIDE
        const newRoad = stale(ROAD) || movedRoad
        if (newRoad || now >= roadRetryDue) {
          if (newRoad) roadRetryDelay = 500
          roadRetryDue = Infinity
          wantRoad = true
        }
        const movedWall = !Number.isFinite(lastReqWallX) || Math.abs(eyeX - lastReqWallX) > WALL_STRIDE || Math.abs(eyeZ - lastReqWallZ) > WALL_STRIDE
        if (stale(WALL) || movedWall) {
          wantWall = true
        }
        if (farWallsEnabled && core.bay_far_wall_field && march.farWallField) {
          const movedFarWall = !Number.isFinite(lastReqFarWallX) || Math.abs(eyeX - lastReqFarWallX) > FAR_WALL_STRIDE || Math.abs(eyeZ - lastReqFarWallZ) > FAR_WALL_STRIDE
          if (stale(FAR_WALL) || movedFarWall) {
            wantFarWall = true
          }
        }
        if (farWallsEnabled && BRIDGE_DECKS_ON && core.bay_bridge_field && march.bridgeField) {
          const movedBridge = !Number.isFinite(lastReqBridgeX) || Math.abs(eyeX - lastReqBridgeX) > FAR_WALL_STRIDE || Math.abs(eyeZ - lastReqBridgeZ) > FAR_WALL_STRIDE
          if (stale(BRIDGE) || movedBridge) {
            wantBridge = true
          }
        }
      } else {
        // Indoors: a swapped core or landed pack updates wall planes through windows.
        if (stale(WALL)) wantWall = true
        if (farWallsEnabled && core.bay_far_wall_field && march.farWallField && stale(FAR_WALL)) wantFarWall = true
        if (farWallsEnabled && BRIDGE_DECKS_ON && core.bay_bridge_field && march.bridgeField && stale(BRIDGE)) wantBridge = true
      }

      if (wantFinish || wantRoad || wantWall || wantFarWall || wantBridge) {
        needKick = true
      }
    },

    kickAfterSubmit() {
      if (disposed || !needKick || timer !== null) return
      needKick = false
      if (wantFinish || wantRoad || wantWall || wantFarWall || wantBridge) {
        timer = scheduleTask(runOneAsyncStage)
      }
    },

    dispose() {
      disposed = true
      if (timer !== null) { cancelTask(timer); timer = null }
      latestCore = null
      latestProfiles = null
      wantFinish = false; wantRoad = false; wantWall = false; wantFarWall = false; wantBridge = false; needKick = false
      farWallStepping = false
      roadReadySlot = -1; wallReadySlot = -1; farWallReadySlot = -1; bridgeReadySlot = -1
    },
  }
}
