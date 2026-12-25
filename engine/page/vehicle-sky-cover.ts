// Per-car local sky & horizon cover estimator + deterministic street grime baseline (Step 3).
// Measures whether exact upper-hemisphere voxel rays reach open sky via `core.world_los` (exact 3D voxel
// DDA, independent of sun shadow `seen < 1`, never skipping thin walls or thin overhead decks) while
// spreading zenith weight across 4 footprint-offset vertical rays so thin overhead wires or lamp arms
// never spoof a tunnel. Worst-case CPU cost is strictly bounded by a fixed global per-frame ray budget
// (`SKY_COVER_MAX_RAYS_PER_FRAME`) with starvation-free fair scheduling (never-scanned first, then
// longest-waiting round-robin, plus reserved car-queue rays when the envProbe is moving).
// Strictly erasable TypeScript with zero browser/DOM/WebGPU dependencies.

export type SkyCoverLosFn = (
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
) => number | boolean

export interface SkyCoverRay {
  /** Horizontal footprint origin offset in 10 cm world cells (non-zero for spread zenith rays). */
  readonly ox: number
  readonly oz: number
  readonly dx: number
  readonly dy: number
  readonly dz: number
  readonly weight: number
}

/** Hemisphere ray reach in 10 cm world cells (75 m detects 100-200 m downtown towers across 25-30 m streets). */
export const SKY_COVER_REACH_CELLS = 750

/** Exponential smoothing time constant (seconds) so driving past openings, world edits, or probe switches never flicker. */
export const SKY_COVER_SMOOTH_TAU_SEC = 0.35

/** Movement threshold (10 cm cells = 0.8 m) before a cached car requests a fresh 14-ray sky-cover scan. */
export const SKY_COVER_MOVE_EPS_CELLS = 8.0

/** Teleport threshold (10 cm cells = 15 m) that restarts a scan and snaps once complete. */
export const SKY_COVER_SNAP_DIST_CELLS = 150

/**
 * Hard global cap on exact `world_los` rays cast per frame across ALL vehicles + envProbe combined
 * (including first-sight bursts and world edits), keeping per-frame CPU cost bounded in SF with traffic
 * (~0.5 ms median, ~1.5-1.7 ms worst single frame).
 */
export const SKY_COVER_MAX_RAYS_PER_FRAME = 5

/**
 * Maximum rays the envProbe may take in one frame while non-probe cars are waiting, guaranteeing at least
 * `SKY_COVER_MAX_RAYS_PER_FRAME - SKY_COVER_MAX_PROBE_RAYS_WHEN_CARS_WAIT` (3) rays/frame for the car queue
 * even when the player drives at 80+ km/h.
 */
export const SKY_COVER_MAX_PROBE_RAYS_WHEN_CARS_WAIT = 2

/** Open-street linear deadzone bounds: raw sky-reach >= 0.72 maps to 0.0 cover (clears 12 m houses); <= 0.02 maps to 0.99. */
export const SKY_COVER_OPEN_LO = 0.02
export const SKY_COVER_OPEN_HI = 0.72
export const SKY_COVER_MAX = 0.99

/** Reserved tracker key for the active envProbe origin (disjoint from living/parked car keys). */
export const SKY_COVER_PROBE_KEY = -2147483648

const DEFAULT_PROBE_SIZE_CELLS: readonly [number, number, number] = [44, 15, 20]
const DEFAULT_PROBE_OFF_CELLS: readonly [number, number, number] = [0, 7, 0]

function makeRingRays(elevDeg: number, count: number, phaseDeg: number, totalWeight: number): SkyCoverRay[] {
  const elev = (elevDeg * Math.PI) / 180
  const ce = Math.cos(elev)
  const se = Math.sin(elev)
  const w = totalWeight / count
  const out: SkyCoverRay[] = []
  for (let i = 0; i < count; i++) {
    const az = ((phaseDeg + (360 * i) / count) * Math.PI) / 180
    out.push({ ox: 0, oz: 0, dx: ce * Math.cos(az), dy: se, dz: ce * Math.sin(az), weight: w })
  }
  return out
}

/**
 * 14-ray spread-zenith pentagonal upper-hemisphere sky-reach kernel (weights sum to 1.0):
 * - 4 strictly vertical zenith rays (0.09 each = 0.36) at rotated car-footprint offsets (+7,+2), (-2,+7),
 *   (-7,-2), (+2,-7) cells (minimum X and Z separation >= 4 cells > 30 cm lamp arm, so no axis-aligned wire
 *   or lamp arm can block more than 1 zenith ray while real overhead decks/garages block all 4 -> 0.990).
 * - 5 upper rays at 56 deg elevation, phase 17 deg (0.08 each = 0.40): clears 12 m residential houses while
 *   hitting 100-200 m downtown towers across 25-30 m streets and narrow alley walls.
 * - 5 mid-horizon rays at 28 deg elevation, phase 53 deg (0.048 each = 0.24): non-axis-aligned staggered
 *   10-azimuth coverage so parallel walls stay rotation-stable and wires rarely align with side rays.
 */
export const VEHICLE_SKY_COVER_RAYS: readonly SkyCoverRay[] = Object.freeze([
  { ox: 7, oz: 2, dx: 0, dy: 1, dz: 0, weight: 0.09 },
  { ox: -2, oz: 7, dx: 0, dy: 1, dz: 0, weight: 0.09 },
  { ox: -7, oz: -2, dx: 0, dy: 1, dz: 0, weight: 0.09 },
  { ox: 2, oz: -7, dx: 0, dy: 1, dz: 0, weight: 0.09 },
  ...makeRingRays(56, 5, 17, 0.40),
  ...makeRingRays(28, 5, 53, 0.24),
])

function skyCoverOriginY(posY: number, sizeY: number, offY: number): number {
  const baseY = posY - offY
  // Sample near roof height (~1.5 m above road on a sedan) so the car's own curb/wheel space never self-occludes.
  return baseY + Math.max(8, sizeY * 0.85) + 3
}

function rawOpenToSkyCover(rawOpen: number): number {
  const t = Math.max(0, Math.min(1, (SKY_COVER_OPEN_HI - rawOpen) / (SKY_COVER_OPEN_HI - SKY_COVER_OPEN_LO)))
  return Math.max(0, Math.min(SKY_COVER_MAX, t * SKY_COVER_MAX))
}

function castSkyRay(ox: number, oy: number, oz: number, ray: SkyCoverRay, skyLos: SkyCoverLosFn): number {
  const sx = ox + ray.ox
  const sz = oz + ray.oz
  const hit = skyLos(
    sx,
    oy,
    sz,
    sx + ray.dx * SKY_COVER_REACH_CELLS,
    oy + ray.dy * SKY_COVER_REACH_CELLS,
    sz + ray.dz * SKY_COVER_REACH_CELLS,
  )
  return typeof hit === 'boolean' ? (hit ? 1 : 0) : (Number.isFinite(hit) && hit > 0.5 ? 1 : 0)
}

/**
 * Synchronously samples local sky/horizon enclosure `[0, 0.99]` around a vehicle from the voxel world.
 * Returns `0` on open streets with 12 m houses (whether sunlit or in a building's sun shadow),
 * `~0.33..0.52` on 25-30 m downtown tower canyons and narrow alleys, resists single thin overhead wires
 * and lamp arms, and returns `0.99` under real overhead ceilings/bridges/garage slabs.
 */
export function sampleVehicleSkyCover(
  pos: readonly [number, number, number],
  size: readonly [number, number, number],
  off: readonly [number, number, number] | undefined,
  skyLos: SkyCoverLosFn,
): number {
  const ox = pos[0]
  const oy = skyCoverOriginY(pos[1], size[1], off?.[1] ?? 0)
  const oz = pos[2]
  let rawOpen = 0
  for (let i = 0; i < VEHICLE_SKY_COVER_RAYS.length; i++) {
    const ray = VEHICLE_SKY_COVER_RAYS[i]
    rawOpen += ray.weight * castSkyRay(ox, oy, oz, ray, skyLos)
  }
  return rawOpenToSkyCover(rawOpen)
}

/**
 * Pure CPU mirror of WGSL `vehiclePbrSkyCoverReflVis(skyCover, ry)` for unit tests.
 * Attenuates blocked horizon reflections in alleys/canyons while preserving overhead sky strips until enclosed.
 */
export function skyCoverReflVisCpu(skyCover: number, ry: number): number {
  const c = Math.max(0, Math.min(SKY_COVER_MAX, skyCover))
  const clampRy = Math.max(ry, 0)
  const ht = Math.max(0, Math.min(1, (clampRy - 0.18) / (0.72 - 0.18)))
  const horizBand = 1 - ht * ht * (3 - 2 * ht)
  const zt = Math.max(0, Math.min(1, (c - 0.55) / (0.95 - 0.55)))
  const zenithClose = zt * zt * (3 - 2 * zt)
  const dirCover = Math.max(0, Math.min(SKY_COVER_MAX, c * (zenithClose + (1 - zenithClose) * horizBand)))
  return 1 + (0.22 - 1) * dirCover
}

/**
 * Pure CPU mirror of WGSL `vehiclePbrRelativeSkyCoverVis(carCover, probeCover, probeWeight, ry)`.
 * Removes only the sky cover not already captured in the voxel-traced envProbe, capped at 1.0.
 */
export function skyCoverRelativeVisCpu(
  carCover: number,
  probeCover: number,
  probeWeight: number,
  ry: number,
): number {
  const visCar = skyCoverReflVisCpu(carCover, ry)
  const effProbeCover = Math.max(0, Math.min(SKY_COVER_MAX, probeCover)) * Math.max(0, Math.min(1, probeWeight))
  const visProbe = skyCoverReflVisCpu(effProbeCover, ry)
  return Math.max(0.22, Math.min(1.0, visCar / Math.max(visProbe, 0.15)))
}

/**
 * Subtle, deterministic per-car baseline street road grime `[0.12, 0.30]` keyed on a street car's
 * `cabinSeed` (present on parked, traffic, and commandeered street cars across LOD & sleep↔wake transitions).
 * Player-owned cars and showroom/podium vehicles omit `cabinSeed` so they start at 0 and dirty only from driving.
 */
export function vehicleBaselineGrime(seed: number): number {
  const s = (seed | 0) ^ 0x5bf03635
  let h = Math.imul(s ^ (s >>> 16), 0x45d9f3b)
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b)
  const u = ((h ^ (h >>> 16)) >>> 0) / 0xffffffff
  return 0.12 + u * 0.18
}

interface SkyCoverEntry {
  // Last published coherent scan pose & world generation
  x: number
  y: number
  z: number
  rayOx: number
  rayOy: number
  rayOz: number
  editSeq: number
  roadEpoch: number
  // Most recent frame pose & world generation (for fair queue scheduling & car-at-probe matching)
  curX: number
  curY: number
  curZ: number
  curOx: number
  curOy: number
  curOz: number
  curEditSeq: number
  curRoadEpoch: number
  // Published smoothed value & fair scheduling metadata
  target: number
  smooth: number
  lastFrame: number
  firstSeenFrame: number
  lastScanEndFrame: number
  initialized: boolean
  needsScan: boolean
  snapOnReady: boolean
  // Multi-frame coherent 14-ray scan state (atomically published to `target` once `scanIdx === 14`)
  scanIdx: number
  scanOpen: number
  scanOx: number
  scanOy: number
  scanOz: number
  scanPosX: number
  scanPosY: number
  scanPosZ: number
  scanEditSeq: number
  scanRoadEpoch: number
}

export interface SkyCoverStats {
  readonly queries: number
  readonly cacheHits: number
  readonly cacheMisses: number
  readonly tracked: number
}

/**
 * Per-car & envProbe sky/horizon cover cache and temporal smoother keyed by stable `car.key` (LOD-independent).
 * Enforces a strict global per-frame ray budget (`maxRaysPerFrame`, default 5) across ALL cars + probe
 * with starvation-free fair scheduling:
 *   1. Never-scanned cars (`!initialized`) always schedule ahead of already-scanned moving cars.
 *   2. Already-scanned stale cars schedule in strict longest-waiting round-robin (`min lastScanEndFrame`).
 *   3. When cars are waiting, the envProbe is capped at `maxProbeRaysWhenCarsWait` (2), reserving at least
 *      3 rays/frame for cars even when the player drives at highway speed.
 *   4. Each car publishes `target` atomically only once all 14 rays of its coherent scan finish.
 */
export class VehicleSkyCoverTracker {
  private readonly entries = new Map<number, SkyCoverEntry>()
  private frameQueries = 0
  private frameHits = 0
  private frameMisses = 0
  private lastFrameSeen = -1
  private prevFrameSeen = -1
  private activeScanKey: number | null = null
  private readonly maxRaysPerFrame: number
  private readonly maxProbeRaysWhenCarsWait: number

  constructor(
    maxRaysPerFrame = SKY_COVER_MAX_RAYS_PER_FRAME,
    maxProbeRaysWhenCarsWait = SKY_COVER_MAX_PROBE_RAYS_WHEN_CARS_WAIT,
  ) {
    this.maxRaysPerFrame = Math.max(1, Math.floor(maxRaysPerFrame))
    this.maxProbeRaysWhenCarsWait = Math.max(1, Math.min(this.maxRaysPerFrame, Math.floor(maxProbeRaysWhenCarsWait)))
  }

  private hasWaitingCars(frameNumber: number): boolean {
    const minLiveFrame = this.prevFrameSeen >= 0 ? this.prevFrameSeen : frameNumber
    for (const [k, v] of this.entries) {
      if (k === SKY_COVER_PROBE_KEY) continue
      if (v.lastFrame >= minLiveFrame && (v.needsScan || v.scanIdx > 0)) return true
    }
    return false
  }

  /** Picks the highest-priority waiting non-probe car (Tier 0: never-scanned; Tier 1: oldest `lastScanEndFrame`). */
  private pickNextActiveScan(frameNumber: number): number | null {
    const minLiveFrame = this.prevFrameSeen >= 0 ? this.prevFrameSeen : frameNumber
    let bestKey: number | null = null
    let bestInit = true
    let bestStamp = Infinity
    for (const [k, v] of this.entries) {
      if (k === SKY_COVER_PROBE_KEY) continue
      if (v.lastFrame < minLiveFrame) continue
      if (!v.needsScan && v.scanIdx === 0) continue
      const stamp = v.initialized ? v.lastScanEndFrame : v.firstSeenFrame
      if (
        bestKey === null
        || (!v.initialized && bestInit)
        || (v.initialized === bestInit && stamp < bestStamp)
      ) {
        bestKey = k
        bestInit = v.initialized
        bestStamp = stamp
      }
    }
    return bestKey
  }

  private advanceEntryScan(
    carKey: number,
    entry: SkyCoverEntry,
    skyLos: SkyCoverLosFn,
    frameNumber: number,
    rayLimit: number,
  ): boolean {
    if (this.frameQueries >= rayLimit) return false
    const totalRays = VEHICLE_SKY_COVER_RAYS.length
    if (entry.scanIdx === 0) {
      entry.scanOpen = 0
      entry.scanOx = entry.curOx; entry.scanOy = entry.curOy; entry.scanOz = entry.curOz
      entry.scanPosX = entry.curX; entry.scanPosY = entry.curY; entry.scanPosZ = entry.curZ
      entry.scanEditSeq = entry.curEditSeq; entry.scanRoadEpoch = entry.curRoadEpoch
    }
    while (entry.scanIdx < totalRays && this.frameQueries < rayLimit) {
      const ray = VEHICLE_SKY_COVER_RAYS[entry.scanIdx]
      entry.scanOpen += ray.weight * castSkyRay(entry.scanOx, entry.scanOy, entry.scanOz, ray, skyLos)
      entry.scanIdx++
      this.frameQueries++
    }
    if (entry.scanIdx >= totalRays) {
      const nextTarget = rawOpenToSkyCover(entry.scanOpen)
      entry.target = nextTarget
      entry.x = entry.scanPosX; entry.y = entry.scanPosY; entry.z = entry.scanPosZ
      entry.rayOx = entry.scanOx; entry.rayOy = entry.scanOy; entry.rayOz = entry.scanOz
      entry.editSeq = entry.scanEditSeq; entry.roadEpoch = entry.scanRoadEpoch
      entry.initialized = true
      entry.lastScanEndFrame = frameNumber
      entry.scanIdx = 0
      const movedSinceStart = Math.hypot(entry.curX - entry.x, entry.curY - entry.y, entry.curZ - entry.z) >= SKY_COVER_MOVE_EPS_CELLS
      const worldChangedSinceStart = entry.curEditSeq !== entry.editSeq || entry.curRoadEpoch !== entry.roadEpoch
      entry.needsScan = movedSinceStart || worldChangedSinceStart
      if (this.activeScanKey === carKey) this.activeScanKey = null
      this.frameMisses++
      if (entry.snapOnReady) {
        entry.smooth = nextTarget
        entry.snapOnReady = false
      }
      return true
    }
    return false
  }

  private pumpCarQueue(skyLos: SkyCoverLosFn, frameNumber: number): void {
    while (this.frameQueries < this.maxRaysPerFrame) {
      if (this.activeScanKey === null) {
        this.activeScanKey = this.pickNextActiveScan(frameNumber)
        if (this.activeScanKey === null) break
      }
      const act = this.entries.get(this.activeScanKey)
      if (!act || (!act.needsScan && act.scanIdx === 0)) {
        this.activeScanKey = null
        continue
      }
      const finished = this.advanceEntryScan(this.activeScanKey, act, skyLos, frameNumber, this.maxRaysPerFrame)
      if (!finished) break
    }
  }

  beginFrame(frameNumber: number): void {
    if (frameNumber === this.lastFrameSeen) return
    this.prevFrameSeen = this.lastFrameSeen
    this.lastFrameSeen = frameNumber
    this.frameQueries = 0
    this.frameHits = 0
    this.frameMisses = 0
    // Release active scan slot if that car left the frustum / despawned.
    if (this.activeScanKey !== null) {
      const act = this.entries.get(this.activeScanKey)
      if (!act || act.scanIdx === 0 || (this.prevFrameSeen >= 0 && act.lastFrame < this.prevFrameSeen)) {
        if (act) act.scanIdx = 0
        this.activeScanKey = null
      }
    }
    if (this.entries.size > 192) {
      const expireBefore = frameNumber - 120
      for (const [k, v] of this.entries) {
        if (k !== SKY_COVER_PROBE_KEY && k !== this.activeScanKey && v.lastFrame < expireBefore) {
          this.entries.delete(k)
        }
      }
    }
    // Pre-select the highest-priority waiting car from the previous frame so draw order never causes starvation.
    if (this.activeScanKey === null) {
      this.activeScanKey = this.pickNextActiveScan(frameNumber)
    }
  }

  evaluate(
    carKey: number,
    pos: readonly [number, number, number],
    size: readonly [number, number, number],
    off: readonly [number, number, number] | undefined,
    skyLos: SkyCoverLosFn | undefined,
    dtSec: number,
    frameNumber: number,
    cameraCut: boolean,
    editSeq = 0,
    roadEpoch = 0,
    snapOnTeleport = true,
    priority = false,
  ): number {
    if (!skyLos) return 0
    this.beginFrame(frameNumber)
    const x = pos[0], y = pos[1], z = pos[2]
    const ox = x
    const oy = skyCoverOriginY(y, size[1], off?.[1] ?? 0)
    const oz = z

    let entry = this.entries.get(carKey)
    if (!entry) {
      entry = {
        x, y, z,
        rayOx: ox, rayOy: oy, rayOz: oz,
        editSeq, roadEpoch,
        curX: x, curY: y, curZ: z,
        curOx: ox, curOy: oy, curOz: oz,
        curEditSeq: editSeq, curRoadEpoch: roadEpoch,
        target: 0, smooth: 0,
        lastFrame: -1,
        firstSeenFrame: frameNumber,
        lastScanEndFrame: -1,
        initialized: false,
        needsScan: true,
        snapOnReady: cameraCut,
        scanIdx: 0, scanOpen: 0,
        scanOx: ox, scanOy: oy, scanOz: oz,
        scanPosX: x, scanPosY: y, scanPosZ: z,
        scanEditSeq: editSeq, scanRoadEpoch: roadEpoch,
      }
      this.entries.set(carKey, entry)
    }

    // Two-tier LOD cross-fade evaluates both halves on the same frame: return exact same cached value with 0 rays.
    if (entry.lastFrame === frameNumber) {
      this.frameHits++
      return Math.max(0, Math.min(SKY_COVER_MAX, entry.smooth))
    }

    const prevCurX = entry.curX
    const prevCurY = entry.curY
    const prevCurZ = entry.curZ
    const hadPrevEval = entry.lastFrame >= 0
    entry.curX = x; entry.curY = y; entry.curZ = z
    entry.curOx = ox; entry.curOy = oy; entry.curOz = oz
    entry.curEditSeq = editSeq; entry.curRoadEpoch = roadEpoch
    entry.lastFrame = frameNumber

    // Exact car-at-probe sharing: when a car shares the active envProbe's current ray origin (within 15 cm)
    // and world generation, adopt the probe's smoothed cover directly with 0 duplicate rays so
    // `carCover === probeCover` (relative visibility = 1.000000) even while driving at speed.
    if (!priority && carKey !== SKY_COVER_PROBE_KEY) {
      const probe = this.entries.get(SKY_COVER_PROBE_KEY)
      if (
        probe
        && (probe.initialized || probe.scanIdx > 0)
        && probe.curEditSeq === editSeq
        && probe.curRoadEpoch === roadEpoch
        && Math.hypot(ox - probe.curOx, oy - probe.curOy, oz - probe.curOz) <= 1.5
      ) {
        entry.x = probe.x; entry.y = probe.y; entry.z = probe.z
        entry.rayOx = probe.rayOx; entry.rayOy = probe.rayOy; entry.rayOz = probe.rayOz
        entry.editSeq = probe.editSeq; entry.roadEpoch = probe.roadEpoch
        entry.target = probe.target
        entry.smooth = probe.smooth
        entry.initialized = probe.initialized
        if (probe.initialized) entry.lastScanEndFrame = frameNumber
        entry.needsScan = false
        entry.snapOnReady = false
        if (entry.scanIdx > 0) {
          entry.scanIdx = 0
          if (this.activeScanKey === carKey) this.activeScanKey = null
        }
        this.frameHits++
        return Math.max(0, Math.min(SKY_COVER_MAX, entry.smooth))
      }
    }

    const dist = Math.hypot(x - entry.x, y - entry.y, z - entry.z)
    const stepDist = hadPrevEval ? Math.hypot(x - prevCurX, y - prevCurY, z - prevCurZ) : 0
    const worldChanged = entry.editSeq !== editSeq || entry.roadEpoch !== roadEpoch
    const moved = dist >= SKY_COVER_MOVE_EPS_CELLS
    // Detect teleports from single-step displacement since last evaluation (previous `curX/Y/Z`), never
    // since the last finished scan (`entry.x/y/z`), so a car that drifts >15 m while queued or out of
    // view never resets `scanIdx` every frame and never deadlocks the scheduler.
    const teleported = entry.initialized && snapOnTeleport && stepDist >= SKY_COVER_SNAP_DIST_CELLS

    const needsFreshScan = !entry.initialized || worldChanged || moved || entry.scanIdx > 0
    // Camera cuts & single-frame teleports snap once a coherent 14-ray scan completes.
    // Restart an in-flight scan ONLY when the car actually teleported or drifted >= SKY_COVER_SNAP_DIST_CELLS
    // from `scanPos`, so a `cameraCut` held across multiple frames never resets `scanIdx` and starves completion.
    // If the car already holds an up-to-date scan at this pose & world generation, snap `smooth` immediately
    // (never leave `snapOnReady = true` without a pending scan, which would freeze EMA convergence).
    // Global editSeq / roadEpoch changes NEVER snap — they refresh target through the EMA.
    if (cameraCut || teleported) {
      if (needsFreshScan) {
        entry.snapOnReady = true
        if (entry.scanIdx > 0) {
          const scanDrift = Math.hypot(x - entry.scanPosX, y - entry.scanPosY, z - entry.scanPosZ)
          if (teleported || scanDrift >= SKY_COVER_SNAP_DIST_CELLS) {
            entry.scanIdx = 0
            if (this.activeScanKey === carKey) this.activeScanKey = null
          }
        }
      } else {
        entry.smooth = entry.target
        entry.snapOnReady = false
      }
    }

    entry.needsScan = needsFreshScan

    if (priority) {
      if (entry.needsScan) {
        const probeLimit = this.hasWaitingCars(frameNumber)
          ? Math.min(this.maxRaysPerFrame, this.maxProbeRaysWhenCarsWait)
          : this.maxRaysPerFrame
        if (this.frameQueries < probeLimit) {
          this.advanceEntryScan(carKey, entry, skyLos, frameNumber, probeLimit)
        } else {
          this.frameHits++
        }
      } else {
        this.frameHits++
      }
    } else if (this.frameQueries < this.maxRaysPerFrame) {
      // Advance the fairly-selected active car (and spill any leftover rays to the next highest-priority waiting car).
      this.pumpCarQueue(skyLos, frameNumber)
      if (!entry.needsScan) this.frameHits++
    } else {
      this.frameHits++
    }

    if (entry.initialized && !entry.snapOnReady) {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.25, dtSec)) : 1 / 60
      const alpha = 1 - Math.exp(-dt / SKY_COVER_SMOOTH_TAU_SEC)
      entry.smooth += (entry.target - entry.smooth) * alpha
    }
    return Math.max(0, Math.min(SKY_COVER_MAX, entry.smooth))
  }

  /**
   * Evaluates and temporally smooths sky cover at the active envProbe origin using the anchored car's
   * exact size & offset (when available) so the car at the probe matches 1:1. Never snaps on nearby
   * probe switches (only on `cameraCut` / `probeJumped` when the cubemap itself snaps all 6 faces).
   */
  evaluateProbe(
    probePos: readonly [number, number, number] | null | undefined,
    skyLos: SkyCoverLosFn | undefined,
    dtSec: number,
    frameNumber: number,
    cameraCut: boolean,
    editSeq = 0,
    roadEpoch = 0,
    probeSize?: readonly [number, number, number] | null,
    probeOff?: readonly [number, number, number] | null,
  ): number {
    if (!probePos || !skyLos) return 0
    return this.evaluate(
      SKY_COVER_PROBE_KEY,
      probePos,
      probeSize ?? DEFAULT_PROBE_SIZE_CELLS,
      probeOff ?? DEFAULT_PROBE_OFF_CELLS,
      skyLos,
      dtSec,
      frameNumber,
      cameraCut,
      editSeq,
      roadEpoch,
      false,
      true,
    )
  }

  get stats(): SkyCoverStats {
    return {
      queries: this.frameQueries,
      cacheHits: this.frameHits,
      cacheMisses: this.frameMisses,
      tracked: this.entries.size,
    }
  }

  clear(): void {
    this.entries.clear()
    this.frameQueries = 0
    this.frameHits = 0
    this.frameMisses = 0
    this.activeScanKey = null
    this.lastFrameSeen = -1
    this.prevFrameSeen = -1
  }
}
