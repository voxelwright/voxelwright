// Data-Oriented Pedestrian SoA table (`PedTable`) with generational entity handles
// for Ring-1 / Ring-2 crowd agents (#1497 Unit 2).
import type { CarThreatState } from '../../../engine/page/vehicle-pedestrian.ts'
import {
  HANDLE_MAX_GEN,
  INVALID_PED_HANDLE,
  makePedHandle,
  pedHandleGen,
  pedHandleIndex,
  type PanicRole,
  type PedHandle,
} from './types.ts'

export type PedMode = 'walk' | PanicRole | 'rain' | 'yield'

export const PED_MODE_TAG: Readonly<Record<PedMode, number>> = {
  walk: 0,
  flee: 1,
  shelter: 2,
  film: 3,
  glance: 4,
  rain: 5,
  yield: 6,
} as const

export const PED_TAG_TO_MODE: readonly PedMode[] = [
  'walk',
  'flee',
  'shelter',
  'film',
  'glance',
  'rain',
  'yield',
] as const

export const PF_CROUCHED = 1 << 0
export const PF_HAS_PANIC_AT = 1 << 1
export const PF_HAS_YIELD_UNTIL = 1 << 2
export const PF_HAS_AVOID = 1 << 3
export const PF_HAS_DETOUR = 1 << 4

export interface PedSpot {
  x: number
  z: number
  y: number
}

/** Cold optional per-agent state paired with a hot SoA slot in `PedTable`. */
export interface PedColdState {
  rainSpot?: PedSpot | null
  coverSpot?: PedSpot | null
  yieldCarId?: number
  yieldSide?: 1 | -1
  yieldAction?: 'step' | 'wait'
  /** The car coming at speed that this one knows of. */
  threat?: CarThreatState
  avoidSign?: 1 | -1
  /** Sim time (s) before which the cached `avoidTargetAng` is reused if still clear (#2120). */
  avoidScanAt?: number
  avoidTargetAng?: number
  detourSign?: number
  /** Up off the road, and not yet on their way: how they face, and since when they walk (seconds). */
  setsOff?: { yaw: number; since: number }
  /** They lay in the road, and have not caught up with their route yet. */
  behind?: boolean
  /** How fast they went over the ground in the last frame that took any time (cells a second). */
  went?: number
  /** The height they were last told at, and when (seconds): it moves on from there without a jump. */
  stood?: { y: number; at: number }
}

export interface PedSpawnInit {
  seed: number
  x: number
  y: number
  z: number
  vx: number
  vz: number
  seen: number
  clock: number
  r2Pass: number
  mode?: PedMode
  yaw: number
  netSpeed: number
  prefVx: number
  prefVz: number
}

function nextPow2(n: number): number {
  let p = 64
  while (p < n) p <<= 1
  return p
}

/**
 * Cache-friendly Structure-of-Arrays pedestrian table with generational handles.
 *
 * Hot kinematic/progress fields live in contiguous `Float64Array`/`Float32Array` columns
 * (`x`, `z`, `anchorX`, `anchorZ` in `Float64Array` for city-scale precision; velocities,
 * headings, timers, and mode/flag tags in `Float32Array`/`Uint8Array`).
 */
export class PedTable {
  private _capacity: number
  private _slotCount = 0
  private _activeCount = 0
  private freeList: Int32Array
  private freeTop = 0

  generation: Uint32Array
  alive: Uint8Array
  seed: Int32Array
  activeSlots: Int32Array
  private slotToActivePos: Int32Array

  // Hot SoA columns
  x: Float64Array
  z: Float64Array
  anchorX: Float64Array
  anchorZ: Float64Array
  y: Float32Array
  vx: Float32Array
  vz: Float32Array
  prefVx: Float32Array
  prefVz: Float32Array
  yaw: Float32Array
  seen: Float64Array
  clock: Float64Array
  anchorAt: Float64Array
  panicAt: Float64Array
  yieldUntil: Float64Array
  netSpeed: Float32Array
  stuckS: Float32Array
  avoidAngle: Float32Array
  avoidClearS: Float32Array
  r2Pass: Uint32Array
  modeTag: Uint8Array
  flags: Uint8Array

  cold: PedColdState[]
  private readonly seedToSlot = new Map<number, number>()

  constructor(initialCapacity = 256) {
    const cap = nextPow2(Math.max(16, initialCapacity))
    this._capacity = cap
    this.freeList = new Int32Array(cap)
    this.generation = new Uint32Array(cap)
    this.alive = new Uint8Array(cap)
    this.seed = new Int32Array(cap)
    this.activeSlots = new Int32Array(cap)
    this.slotToActivePos = new Int32Array(cap).fill(-1)

    this.x = new Float64Array(cap)
    this.z = new Float64Array(cap)
    this.anchorX = new Float64Array(cap)
    this.anchorZ = new Float64Array(cap)
    this.y = new Float32Array(cap)
    this.vx = new Float32Array(cap)
    this.vz = new Float32Array(cap)
    this.prefVx = new Float32Array(cap)
    this.prefVz = new Float32Array(cap)
    this.yaw = new Float32Array(cap)
    this.seen = new Float64Array(cap)
    this.clock = new Float64Array(cap)
    this.anchorAt = new Float64Array(cap)
    this.panicAt = new Float64Array(cap)
    this.yieldUntil = new Float64Array(cap)
    this.netSpeed = new Float32Array(cap)
    this.stuckS = new Float32Array(cap)
    this.avoidAngle = new Float32Array(cap)
    this.avoidClearS = new Float32Array(cap)
    this.r2Pass = new Uint32Array(cap)
    this.modeTag = new Uint8Array(cap)
    this.flags = new Uint8Array(cap)
    this.cold = Array.from({ length: cap }, () => ({}))
  }

  get activeCount(): number {
    return this._activeCount
  }

  get capacity(): number {
    return this._capacity
  }

  /** Allocates or resets a slot for `init.seed`, returning its generational `PedHandle`. */
  upsert(init: PedSpawnInit): { handle: PedHandle; slot: number } {
    const existing = this.seedToSlot.get(init.seed)
    let slot: number
    if (existing !== undefined && this.alive[existing] === 1) {
      slot = existing
    } else {
      if (this.freeTop > 0) {
        slot = this.freeList[--this.freeTop]
      } else {
        if (this._slotCount >= this._capacity) this.grow()
        slot = this._slotCount++
        if (this.generation[slot] === 0) this.generation[slot] = 1
      }
      this.alive[slot] = 1
      const pos = this._activeCount++
      this.activeSlots[pos] = slot
      this.slotToActivePos[slot] = pos
      this.seedToSlot.set(init.seed, slot)
    }

    const mode: PedMode = init.mode ?? 'walk'
    this.seed[slot] = init.seed
    this.x[slot] = init.x
    this.y[slot] = init.y
    this.z[slot] = init.z
    this.vx[slot] = init.vx
    this.vz[slot] = init.vz
    this.seen[slot] = init.seen
    this.clock[slot] = init.clock
    this.r2Pass[slot] = init.r2Pass
    this.modeTag[slot] = PED_MODE_TAG[mode]
    this.anchorX[slot] = init.x
    this.anchorZ[slot] = init.z
    this.anchorAt[slot] = init.seen
    this.panicAt[slot] = 0
    this.yieldUntil[slot] = 0
    this.netSpeed[slot] = init.netSpeed
    this.stuckS[slot] = 0
    this.avoidAngle[slot] = 0
    this.avoidClearS[slot] = 0
    this.yaw[slot] = init.yaw
    this.prefVx[slot] = init.prefVx
    this.prefVz[slot] = init.prefVz
    this.flags[slot] = 0

    const c = this.cold[slot]
    c.rainSpot = undefined
    c.coverSpot = undefined
    c.yieldCarId = undefined
    c.yieldSide = undefined
    c.yieldAction = undefined
    c.threat = undefined
    c.avoidSign = undefined
    c.detourSign = undefined
    c.setsOff = undefined
    c.behind = undefined
    c.went = undefined
    c.stood = undefined

    return { handle: makePedHandle(slot, this.generation[slot]), slot }
  }

  /** O(1) lookup of an active slot index by deterministic resident `seed` (`-1` if absent). */
  slotOfSeed(seed: number): number {
    const slot = this.seedToSlot.get(seed)
    if (slot === undefined || this.alive[slot] === 0) return -1
    return slot
  }

  handleOfSlot(slot: number): PedHandle {
    if (slot < 0 || slot >= this._slotCount || this.alive[slot] === 0) return INVALID_PED_HANDLE
    return makePedHandle(slot, this.generation[slot])
  }

  isValid(handle: PedHandle): boolean {
    if (handle === INVALID_PED_HANDLE) return false
    const slot = pedHandleIndex(handle)
    if (slot >= this._slotCount || this.alive[slot] === 0) return false
    return this.generation[slot] === pedHandleGen(handle)
  }

  slotOfHandle(handle: PedHandle): number {
    if (handle === INVALID_PED_HANDLE) return -1
    const slot = pedHandleIndex(handle)
    if (slot >= this._slotCount || this.alive[slot] === 0) return -1
    return this.generation[slot] === pedHandleGen(handle) ? slot : -1
  }

  getMode(slot: number): PedMode {
    return PED_TAG_TO_MODE[this.modeTag[slot]] ?? 'walk'
  }

  setMode(slot: number, mode: PedMode): void {
    this.modeTag[slot] = PED_MODE_TAG[mode]
  }

  deleteBySeed(seed: number): boolean {
    const slot = this.slotOfSeed(seed)
    if (slot < 0) return false
    return this.freeSlot(slot)
  }

  free(handle: PedHandle): boolean {
    const slot = this.slotOfHandle(handle)
    if (slot < 0) return false
    return this.freeSlot(slot)
  }

  freeSlot(slot: number): boolean {
    if (slot < 0 || slot >= this._slotCount || this.alive[slot] === 0) return false
    this.seedToSlot.delete(this.seed[slot])
    this.alive[slot] = 0
    const c = this.cold[slot]
    c.rainSpot = undefined
    c.coverSpot = undefined
    c.yieldCarId = undefined
    c.yieldSide = undefined
    c.yieldAction = undefined
    c.threat = undefined
    c.avoidSign = undefined
    c.detourSign = undefined

    const pos = this.slotToActivePos[slot]
    const lastPos = --this._activeCount
    if (pos >= 0 && pos !== lastPos) {
      const movedSlot = this.activeSlots[lastPos]
      this.activeSlots[pos] = movedSlot
      this.slotToActivePos[movedSlot] = pos
    }
    this.slotToActivePos[slot] = -1

    const nextGen = (this.generation[slot] + 1) & HANDLE_MAX_GEN
    this.generation[slot] = nextGen === 0 ? 1 : nextGen
    this.freeList[this.freeTop++] = slot
    return true
  }

  /** Evicts agents unseen for more than `maxAgeSec` seconds when over `softCap`. */
  evictStale(nowSec: number, softCap = 400, maxAgeSec = 4): number {
    if (this._activeCount <= softCap) return 0
    let removed = 0
    for (let i = this._activeCount - 1; i >= 0; i--) {
      const slot = this.activeSlots[i]
      if (nowSec - this.seen[slot] > maxAgeSec) {
        this.freeSlot(slot)
        removed++
      }
    }
    return removed
  }

  clear(): void {
    for (let i = 0; i < this._activeCount; i++) {
      const slot = this.activeSlots[i]
      this.alive[slot] = 0
      this.slotToActivePos[slot] = -1
      const c = this.cold[slot]
      c.rainSpot = undefined
      c.coverSpot = undefined
      c.yieldCarId = undefined
      c.yieldSide = undefined
      c.yieldAction = undefined
      c.threat = undefined
      c.avoidSign = undefined
      c.detourSign = undefined
      const nextGen = (this.generation[slot] + 1) & HANDLE_MAX_GEN
      this.generation[slot] = nextGen === 0 ? 1 : nextGen
      this.freeList[this.freeTop++] = slot
    }
    this._activeCount = 0
    this.seedToSlot.clear()
  }

  private grow(): void {
    const nextCap = this._capacity << 1
    if (nextCap > HANDLE_MAX_GEN + 1) {
      throw new Error(`PedTable exceeded maximum 16-bit slot capacity (${HANDLE_MAX_GEN + 1})`)
    }
    const growI32 = (a: Int32Array, fill = 0) => { const b = new Int32Array(nextCap); if (fill !== 0) b.fill(fill); b.set(a); return b }
    const growU32 = (a: Uint32Array) => { const b = new Uint32Array(nextCap); b.set(a); return b }
    const growU8 = (a: Uint8Array) => { const b = new Uint8Array(nextCap); b.set(a); return b }
    const growF64 = (a: Float64Array) => { const b = new Float64Array(nextCap); b.set(a); return b }
    const growF32 = (a: Float32Array) => { const b = new Float32Array(nextCap); b.set(a); return b }

    this.freeList = growI32(this.freeList)
    this.generation = growU32(this.generation)
    this.alive = growU8(this.alive)
    this.seed = growI32(this.seed)
    this.activeSlots = growI32(this.activeSlots)
    this.slotToActivePos = growI32(this.slotToActivePos, -1)

    this.x = growF64(this.x)
    this.z = growF64(this.z)
    this.anchorX = growF64(this.anchorX)
    this.anchorZ = growF64(this.anchorZ)
    this.y = growF32(this.y)
    this.vx = growF32(this.vx)
    this.vz = growF32(this.vz)
    this.prefVx = growF32(this.prefVx)
    this.prefVz = growF32(this.prefVz)
    this.yaw = growF32(this.yaw)
    this.seen = growF64(this.seen)
    this.clock = growF64(this.clock)
    this.anchorAt = growF64(this.anchorAt)
    this.panicAt = growF64(this.panicAt)
    this.yieldUntil = growF64(this.yieldUntil)
    this.netSpeed = growF32(this.netSpeed)
    this.stuckS = growF32(this.stuckS)
    this.avoidAngle = growF32(this.avoidAngle)
    this.avoidClearS = growF32(this.avoidClearS)
    this.r2Pass = growU32(this.r2Pass)
    this.modeTag = growU8(this.modeTag)
    this.flags = growU8(this.flags)

    const oldLen = this.cold.length
    this.cold.length = nextCap
    for (let i = oldLen; i < nextCap; i++) this.cold[i] = {}
    this._capacity = nextCap
  }
}
