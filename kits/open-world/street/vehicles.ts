// Data-Oriented Vehicle SoA table (`VehicleTable`), generational entity handles,
// and explicit `VehicleLifecycle` discriminated-union state machine (#1497 Unit 2).
import type { Thing } from '../../../engine/page/living.ts'
import {
  HANDLE_MAX_GEN,
  INVALID_VEHICLE_HANDLE,
  VEHICLE_LIFECYCLE_TAG,
  makeVehicleHandle,
  vehicleHandleGen,
  vehicleHandleIndex,
  type Car,
  type DepotRouteState,
  type Model,
  type RobotaxiStuckState,
  type UTurnState,
  type VehicleCategory,
  type VehicleHandle,
  type VehicleHoldableLifecycle,
  type VehicleLifecycle,
  type VehicleLifecycleKind,
  type VehicleOccupantState,
} from './types.ts'

// ── SoA Vehicle Bitflags (replaces scattered non-lifecycle booleans) ─────────

export const VF_HAS_GROUND = 1 << 0
export const VF_PLACED = 1 << 1
export const VF_SIREN_ACTIVE = 1 << 2
export const VF_SIREN_YIELDING = 1 << 3
export const VF_PASS_HEARD = 1 << 4
export const VF_EMERGENCY = 1 << 5
export const VF_RACER = 1 << 6
export const VF_ROBOTAXI = 1 << 7
export const VF_GROUND_KNOWN = 1 << 8
export const VF_DMG_HIT = 1 << 9

export const OCCUPANT_TAG: Readonly<Record<VehicleOccupantState, number>> = {
  none: 0,
  seated: 1,
  ejected: 2,
} as const

// ── Exhaustive VehicleLifecycle Predicates & Transitions ─────────────────────

/** Unwraps `entry_hold` to inspect the underlying lifecycle variant when needed. */
export function unwrapLifecycle(lc: VehicleLifecycle): VehicleHoldableLifecycle | { readonly kind: 'evicted' } {
  return lc.kind === 'entry_hold' ? lc.prev : lc
}

export function isEvicted(lc: VehicleLifecycle): boolean {
  return lc.kind === 'evicted'
}

export function isWaking(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'waking'
}

export function isLanding(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'landing'
}

export function isDriven(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'driven' || (inner.kind === 'landing' && inner.forDrive)
}

export function isThrown(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'thrown' || (inner.kind === 'landing' && inner.thrown)
}

export function isRetiring(lc: VehicleLifecycle): boolean {
  return unwrapLifecycle(lc).kind === 'retiring'
}

export function isEntryHeld(lc: VehicleLifecycle): boolean {
  return lc.kind === 'entry_hold'
}

export function isQueued(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  switch (inner.kind) {
    case 'driving': return inner.queued
    case 'uturn':
    case 'retiring':
      return true
    case 'parked':
    case 'depot':
    case 'robotaxi_stuck':
    case 'waking':
    case 'landing':
    case 'living_idle':
    case 'thrown':
    case 'driven':
    case 'rail':
    case 'showcase':
    case 'evicted':
      return lc.kind === 'entry_hold'
    default: {
      const _exhaustive: never = inner
      return _exhaustive
    }
  }
}

export function isBlockedByObstruction(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'driving' ? inner.blockedByObstruction : false
}

export function isResolvingBlock(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'driving' ? inner.resolvingBlock : false
}

export function isFineGround(lc: VehicleLifecycle): boolean {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'parked' ? inner.fineGround : false
}

export function vehicleThingOf(lc: VehicleLifecycle): Thing | null {
  const inner = unwrapLifecycle(lc)
  switch (inner.kind) {
    case 'landing':
    case 'living_idle':
    case 'thrown':
    case 'driven':
      return inner.thing
    case 'parked':
    case 'depot':
    case 'driving':
    case 'uturn':
    case 'robotaxi_stuck':
    case 'retiring':
    case 'waking':
    case 'rail':
    case 'showcase':
    case 'evicted':
      return null
    default: {
      const _exhaustive: never = inner
      return _exhaustive
    }
  }
}

export function vehicleSlotOf(lc: VehicleLifecycle): number | undefined {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'parked' ? inner.slot : undefined
}

export function vehicleSlotKeyOf(lc: VehicleLifecycle): string | undefined {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'parked' ? inner.slotKey : undefined
}

export function vehicleCrashedAtOf(lc: VehicleLifecycle): number | undefined {
  const inner = unwrapLifecycle(lc)
  switch (inner.kind) {
    case 'waking':
    case 'landing':
    case 'thrown':
      return inner.crashedAt
    case 'parked':
    case 'depot':
    case 'driving':
    case 'uturn':
    case 'robotaxi_stuck':
    case 'retiring':
    case 'living_idle':
    case 'driven':
    case 'rail':
    case 'showcase':
    case 'evicted':
      return undefined
    default: {
      const _exhaustive: never = inner
      return _exhaustive
    }
  }
}

export function vehicleToDriveOf(lc: VehicleLifecycle): ((t: Thing | null) => void) | undefined {
  const inner = unwrapLifecycle(lc)
  if (inner.kind === 'waking' || inner.kind === 'landing') return inner.toDrive
  return undefined
}

export function vehicleThenOf(lc: VehicleLifecycle): ((t: Thing) => void) | undefined {
  const inner = unwrapLifecycle(lc)
  if (inner.kind === 'waking' || inner.kind === 'landing') return inner.then
  return undefined
}

export function vehicleUTurnOf(lc: VehicleLifecycle): UTurnState | undefined {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'uturn' ? inner.uturn : undefined
}

export function vehicleRtStuckOf(lc: VehicleLifecycle): RobotaxiStuckState | undefined {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'robotaxi_stuck' ? inner.stuck : undefined
}

export function vehicleDepotOf(lc: VehicleLifecycle): DepotRouteState | undefined {
  const inner = unwrapLifecycle(lc)
  return inner.kind === 'depot' ? inner.depot : undefined
}

/**
 * Validates whether transitioning from lifecycle kind `from` to `to` is legal.
 * - `evicted` is terminal (a freed/evicted vehicle never resurrects; a new handle is allocated instead).
 * - `rail` and `showcase` can only stay in their kind or be `evicted` (or `showcase` woken by weapon hit).
 * - `entry_hold` cannot nest inside another `entry_hold`.
 */
export function canTransitionVehicleLifecycle(from: VehicleLifecycleKind, to: VehicleLifecycleKind): boolean {
  if (from === 'evicted') return to === 'evicted'
  if (to === 'evicted') return true
  if (from === to) return from !== 'entry_hold'
  switch (from) {
    case 'parked':
      return to === 'entry_hold' || to === 'waking' || to === 'driving' || to === 'depot'
    case 'depot':
      return to === 'driving' || to === 'entry_hold' || to === 'waking' || to === 'parked'
    case 'driving':
      return (
        to === 'uturn' ||
        to === 'robotaxi_stuck' ||
        to === 'entry_hold' ||
        to === 'retiring' ||
        to === 'waking' ||
        to === 'depot' ||
        to === 'parked'
      )
    case 'uturn':
      return to === 'driving' || to === 'retiring' || to === 'entry_hold' || to === 'waking'
    case 'robotaxi_stuck':
      return to === 'driving' || to === 'entry_hold' || to === 'retiring' || to === 'waking' || to === 'parked'
    case 'entry_hold':
      return to !== 'entry_hold'
    case 'retiring':
      return to === 'driving' || to === 'uturn' || to === 'waking' || to === 'entry_hold'
    case 'waking':
      return to === 'landing' || to === 'parked' || to === 'driving' || to === 'depot' || to === 'entry_hold'
    case 'landing':
      return to === 'living_idle' || to === 'thrown' || to === 'driven' || to === 'parked' || to === 'entry_hold'
    case 'living_idle':
      return to === 'thrown' || to === 'driven' || to === 'parked' || to === 'entry_hold'
    case 'thrown':
      return to === 'parked' || to === 'living_idle' || to === 'entry_hold'
    case 'driven':
      return to === 'thrown' || to === 'living_idle' || to === 'parked' || to === 'entry_hold'
    case 'rail':
      return false
    case 'showcase':
      return to === 'waking' || to === 'parked'
    default: {
      const _exhaustive: never = from
      return _exhaustive
    }
  }
}

// ── Cache-Friendly SoA VehicleTable with Generational Handles ────────────────

function nextPow2(n: number): number {
  let p = 64
  while (p < n) p <<= 1
  return p
}

export interface VehicleSpawnInit {
  id: number
  model: Model
  paint: number
  kind: VehicleCategory
  seed: number
  lifecycle: VehicleLifecycle
  occupant?: VehicleOccupantState
  x: number
  y: number
  z: number
  heading: number
  pitch?: number
  roll?: number
  v?: number
}

/**
 * Structure-of-Arrays vehicle table with generational handles and dense active-slot iteration.
 *
 * Hot kinematic/geometric fields (`x`, `z` in `Float64Array` for city-scale precision; `y`, `heading`,
 * `cosH`, `sinH`, `v`, `halfL`, `halfW`, `height` in `Float32Array`; `flags`, `lifecycleTag`, `occupantTag`)
 * live in contiguous typed arrays so spatial-grid indexing and proximity queries stay cache-local.
 */
export class VehicleTable {
  private _capacity: number
  private _slotCount = 0
  private _activeCount = 0
  private freeList: Int32Array
  private freeTop = 0

  // Generational metadata
  generation: Uint32Array
  alive: Uint8Array
  id: Int32Array
  seed: Int32Array

  // Dense active slot index (`activeSlots[0..activeCount-1]`) for tight loops
  activeSlots: Int32Array
  private slotToActivePos: Int32Array

  // Hot SoA kinematic & bounding geometry arrays
  x: Float64Array
  z: Float64Array
  y: Float32Array
  heading: Float32Array
  pitch: Float32Array
  roll: Float32Array
  v: Float32Array
  cosH: Float32Array
  /** The heading that `faceX` and `faceZ` are the cosine and sine of (`face`). */
  turnedTo: Float64Array
  faceX: Float64Array
  faceZ: Float64Array
  sinH: Float32Array
  halfL: Float32Array
  halfW: Float32Array
  height: Float32Array
  flags: Uint32Array
  lifecycleTag: Uint8Array
  occupantTag: Uint8Array

  // Cold structured records indexed by slot
  records: (Car | null)[]
  private readonly idToSlot = new Map<number, number>()

  constructor(initialCapacity = 256) {
    const cap = nextPow2(Math.max(16, initialCapacity))
    this._capacity = cap
    this.freeList = new Int32Array(cap)
    this.generation = new Uint32Array(cap)
    this.alive = new Uint8Array(cap)
    this.id = new Int32Array(cap)
    this.seed = new Int32Array(cap)
    this.activeSlots = new Int32Array(cap)
    this.slotToActivePos = new Int32Array(cap).fill(-1)

    this.x = new Float64Array(cap)
    this.z = new Float64Array(cap)
    this.y = new Float32Array(cap)
    this.heading = new Float32Array(cap)
    this.pitch = new Float32Array(cap)
    this.roll = new Float32Array(cap)
    this.v = new Float32Array(cap)
    this.cosH = new Float32Array(cap)
    this.turnedTo = new Float64Array(cap).fill(NaN)
    this.faceX = new Float64Array(cap)
    this.faceZ = new Float64Array(cap)
    this.sinH = new Float32Array(cap)
    this.halfL = new Float32Array(cap)
    this.halfW = new Float32Array(cap)
    this.height = new Float32Array(cap)
    this.flags = new Uint32Array(cap)
    this.lifecycleTag = new Uint8Array(cap)
    this.occupantTag = new Uint8Array(cap)
    this.records = new Array<Car | null>(cap).fill(null)
  }

  get capacity(): number {
    return this._capacity
  }

  get activeCount(): number {
    return this._activeCount
  }

  /** Allocates a vehicle slot, populates SoA columns, and returns the paired `Car` record. */
  alloc(init: VehicleSpawnInit): Car {
    let slot: number
    if (this.freeTop > 0) {
      slot = this.freeList[--this.freeTop]
    } else {
      if (this._slotCount >= this._capacity) this.grow()
      slot = this._slotCount++
      if (this.generation[slot] === 0) this.generation[slot] = 1
    }

    const gen = this.generation[slot]
    const handle = makeVehicleHandle(slot, gen)
    const occupant: VehicleOccupantState = init.occupant ?? 'none'
    const pitch = init.pitch ?? 0
    const roll = init.roll ?? 0
    const v = init.v ?? 0

    this.alive[slot] = 1
    this.id[slot] = init.id
    this.seed[slot] = init.seed
    this.x[slot] = init.x
    this.y[slot] = init.y
    this.z[slot] = init.z
    this.heading[slot] = init.heading
    this.pitch[slot] = pitch
    this.roll[slot] = roll
    this.v[slot] = v
    this.cosH[slot] = Math.cos(init.heading)
    this.sinH[slot] = Math.sin(init.heading)
    this.halfL[slot] = init.model.long * 0.5
    this.halfW[slot] = init.model.wide * 0.5
    this.height[slot] = init.model.size[1]
    this.flags[slot] = init.model.kind === 'robotaxi' ? VF_ROBOTAXI : 0
    this.lifecycleTag[slot] = VEHICLE_LIFECYCLE_TAG[init.lifecycle.kind]
    this.occupantTag[slot] = OCCUPANT_TAG[occupant]

    const activePos = this._activeCount++
    this.activeSlots[activePos] = slot
    this.slotToActivePos[slot] = activePos

    const car: Car = {
      handle,
      slotIdx: slot,
      id: init.id,
      model: init.model,
      paint: init.paint,
      kind: init.kind,
      seed: init.seed,
      lifecycle: init.lifecycle,
      occupant,
      x: init.x,
      y: init.y,
      z: init.z,
      heading: init.heading,
      pitch,
      roll,
      v,
      piece: null,
      shown: '',
      rot: [0, 0, 0, 1],
      lamps: [0, 0, 0, 1],
      meshDrawn: false,
      // Every field a car may get later, so that all cars are laid out alike: each kind picks them up in an order of its own, and
      // the street's loops then read every one of them by a lookup.
      road: undefined, prev: undefined, next: undefined, lane: undefined, s: undefined, hold: undefined, stuck: undefined, holdStall: undefined, gridS: undefined, overlapTime: undefined, fromLane: undefined, passed: undefined, waitsOn: undefined, stood: undefined, standoff: undefined, parting: undefined, after: undefined, exit: undefined, plan: undefined, backing: undefined, givesWay: undefined,
      stopped: undefined, held: undefined, slot: undefined, slotKey: undefined, square: undefined, shaken: undefined, seenAt: undefined, raceRest: undefined, raceAside: undefined, hitAt: undefined, going: undefined, honked: undefined, honkedBack: undefined, wait: undefined, waitReason: undefined, sweptCar: undefined, route: undefined, dome: undefined, domeMode: undefined, lidarAngle: undefined,
      rtCool: undefined, rtNode: undefined, rtRoadKey: undefined, annoyedAt: undefined, beamFlash: undefined, profile: undefined, laneShift: undefined, laneShiftVel: undefined, overtakeShift: undefined, overtakeShiftVel: undefined, overtake: undefined, overtakeFailedAt: undefined, sirenYieldShift: undefined,
      sirenYieldVel: undefined, latVel: undefined, steerYaw: undefined, steerYawVel: undefined, bendRate: undefined, emergency: undefined, racer: undefined, racerLine: undefined, blockedAheadTime: undefined, pedBlockedTime: undefined, laneChangeCoolAt: undefined, dmgAt: undefined, dmgX: undefined, dmgZ: undefined, settledAt: undefined, settledX: undefined, settledZ: undefined, settledH: undefined,
      macro: undefined, doorFL: undefined, doorFR: undefined, doorRL: undefined, doorRR: undefined, passDistance: undefined, routeKey: undefined, track: undefined, trip: undefined, drawnAs: undefined,
    }
    this.records[slot] = car
    this.idToSlot.set(init.id, slot)
    return car
  }

  /** Returns true iff `handle` points to a currently alive slot with a matching generation. */
  isValid(handle: VehicleHandle): boolean {
    if (handle === INVALID_VEHICLE_HANDLE) return false
    const slot = vehicleHandleIndex(handle)
    if (slot >= this._slotCount || this.alive[slot] === 0) return false
    return this.generation[slot] === vehicleHandleGen(handle)
  }

  /** Resolves a generational handle to its slot index, or `-1` if stale/invalid. */
  slotOfHandle(handle: VehicleHandle): number {
    if (handle === INVALID_VEHICLE_HANDLE) return -1
    const slot = vehicleHandleIndex(handle)
    if (slot >= this._slotCount || this.alive[slot] === 0) return -1
    return this.generation[slot] === vehicleHandleGen(handle) ? slot : -1
  }

  /** Resolves a generational handle to its `Car` record, or `null` if stale/invalid. */
  get(handle: VehicleHandle): Car | null {
    const slot = this.slotOfHandle(handle)
    return slot >= 0 ? this.records[slot] : null
  }

  /** O(1) lookup by legacy numeric `carId` (`-1` if not alive). */
  slotOfId(carId: number): number {
    const slot = this.idToSlot.get(carId)
    if (slot === undefined || this.alive[slot] === 0) return -1
    return slot
  }

  /** O(1) lookup of a live `Car` by numeric `carId`. */
  getById(carId: number): Car | null {
    const slot = this.slotOfId(carId)
    return slot >= 0 ? this.records[slot] : null
  }

  /** Transitions a vehicle's lifecycle union with validation and updates the dense `lifecycleTag` column. */
  transition(car: Car, next: VehicleLifecycle): boolean {
    const slot = this.slotOfHandle(car.handle)
    if (slot < 0) return false
    const ok = car.lifecycle.kind === 'entry_hold' && next.kind === 'entry_hold'
      ? canTransitionVehicleLifecycle(car.lifecycle.prev.kind, next.prev.kind)
      : canTransitionVehicleLifecycle(car.lifecycle.kind, next.kind)
    if (!ok) {
      return false
    }
    car.lifecycle = next
    this.lifecycleTag[slot] = VEHICLE_LIFECYCLE_TAG[next.kind]
    return true
  }

  /** Sets a vehicle's occupant state (`'none' | 'seated' | 'ejected'`) and updates the SoA column. */
  setOccupant(car: Car, occupant: VehicleOccupantState): void {
    car.occupant = occupant
    const slot = this.slotOfHandle(car.handle)
    if (slot >= 0) this.occupantTag[slot] = OCCUPANT_TAG[occupant]
  }

  /** Sets or clears one or more SoA bitflags (`VF_*`) for `car`. */
  setFlag(car: Car, bit: number, on: boolean): void {
    const slot = this.slotOfHandle(car.handle)
    if (slot < 0) return
    if (on) this.flags[slot] |= bit
    else this.flags[slot] &= ~bit
  }

  /** Reads a SoA bitflag (`VF_*`) for `car`. */
  hasFlag(car: Car, bit: number): boolean {
    const slot = this.slotOfHandle(car.handle)
    return slot >= 0 && (this.flags[slot] & bit) !== 0
  }

  /**
   * Which way `car` looks (`faceX`, `faceZ` at the slot this returns): the cosine and sine of its own heading, to the last bit, worked
   * out only when that has changed. Most cars in a street stand, and each is asked several times a step.
   */
  face(car: Car): number {
    const slot = car.slotIdx
    if (this.turnedTo[slot] !== car.heading) {
      this.turnedTo[slot] = car.heading
      this.faceX[slot] = Math.cos(car.heading)
      this.faceZ[slot] = Math.sin(car.heading)
    }
    return slot
  }

  /** Syncs a `Car`'s pose, velocity, and dynamic flags into its SoA slot for spatial indexing. */
  syncPose(car: Car): void {
    const slot = this.slotOfHandle(car.handle)
    if (slot < 0) return
    this.x[slot] = car.x
    this.y[slot] = car.y
    this.z[slot] = car.z
    if (this.heading[slot] !== car.heading) {
      this.heading[slot] = car.heading
      this.cosH[slot] = Math.cos(car.heading)
      this.sinH[slot] = Math.sin(car.heading)
    }
    this.pitch[slot] = car.pitch
    this.roll[slot] = car.roll ?? 0
    this.v[slot] = car.v
    this.lifecycleTag[slot] = VEHICLE_LIFECYCLE_TAG[car.lifecycle.kind]
    this.occupantTag[slot] = OCCUPANT_TAG[car.occupant]
    let f = this.flags[slot]
    if (car.emergency) f |= VF_EMERGENCY
    else f &= ~VF_EMERGENCY
    if (car.racer !== undefined) f |= VF_RACER
    else f &= ~VF_RACER
    this.flags[slot] = f
  }

  /**
   * Frees a vehicle slot, marks its lifecycle `'evicted'`, increments the slot's generation
   * (invalidating all outstanding handles), and recycles the slot to the free list.
   */
  free(handle: VehicleHandle): boolean {
    const slot = this.slotOfHandle(handle)
    if (slot < 0) return false
    const car = this.records[slot]
    if (car) {
      car.lifecycle = { kind: 'evicted' }
      this.idToSlot.delete(car.id)
    }
    this.alive[slot] = 0
    this.lifecycleTag[slot] = VEHICLE_LIFECYCLE_TAG.evicted
    this.records[slot] = null

    // O(1) swap-remove from dense activeSlots list
    const pos = this.slotToActivePos[slot]
    const lastPos = --this._activeCount
    if (pos >= 0 && pos !== lastPos) {
      const movedSlot = this.activeSlots[lastPos]
      this.activeSlots[pos] = movedSlot
      this.slotToActivePos[movedSlot] = pos
    }
    this.slotToActivePos[slot] = -1

    // Bump generation (wrap 65535 -> 1 so generation is never 0)
    const nextGen = (this.generation[slot] + 1) & HANDLE_MAX_GEN
    this.generation[slot] = nextGen === 0 ? 1 : nextGen
    this.freeList[this.freeTop++] = slot
    return true
  }

  /** Clears all live vehicles while bumping generations so old handles remain invalidated. */
  clear(): void {
    for (let i = 0; i < this._activeCount; i++) {
      const slot = this.activeSlots[i]
      const car = this.records[slot]
      if (car) car.lifecycle = { kind: 'evicted' }
      this.alive[slot] = 0
      this.records[slot] = null
      this.slotToActivePos[slot] = -1
      const nextGen = (this.generation[slot] + 1) & HANDLE_MAX_GEN
      this.generation[slot] = nextGen === 0 ? 1 : nextGen
      this.freeList[this.freeTop++] = slot
    }
    this._activeCount = 0
    this.idToSlot.clear()
  }

  private grow(): void {
    const nextCap = this._capacity << 1
    if (nextCap > HANDLE_MAX_GEN + 1) {
      throw new Error(`VehicleTable exceeded maximum 16-bit slot capacity (${HANDLE_MAX_GEN + 1})`)
    }
    const growI32 = (a: Int32Array, fill = 0) => { const b = new Int32Array(nextCap); if (fill !== 0) b.fill(fill); b.set(a); return b }
    const growU32 = (a: Uint32Array) => { const b = new Uint32Array(nextCap); b.set(a); return b }
    const growU8 = (a: Uint8Array) => { const b = new Uint8Array(nextCap); b.set(a); return b }
    const growF64 = (a: Float64Array) => { const b = new Float64Array(nextCap); b.set(a); return b }
    const growF32 = (a: Float32Array) => { const b = new Float32Array(nextCap); b.set(a); return b }

    this.freeList = growI32(this.freeList)
    this.generation = growU32(this.generation)
    this.alive = growU8(this.alive)
    this.id = growI32(this.id)
    this.seed = growI32(this.seed)
    this.activeSlots = growI32(this.activeSlots)
    this.slotToActivePos = growI32(this.slotToActivePos, -1)

    this.x = growF64(this.x)
    this.z = growF64(this.z)
    this.y = growF32(this.y)
    this.heading = growF32(this.heading)
    this.pitch = growF32(this.pitch)
    this.roll = growF32(this.roll)
    this.v = growF32(this.v)
    this.cosH = growF32(this.cosH)
    this.turnedTo = growF64(this.turnedTo)
    this.faceX = growF64(this.faceX)
    this.faceZ = growF64(this.faceZ)
    this.sinH = growF32(this.sinH)
    this.halfL = growF32(this.halfL)
    this.halfW = growF32(this.halfW)
    this.height = growF32(this.height)
    this.flags = growU32(this.flags)
    this.lifecycleTag = growU8(this.lifecycleTag)
    this.occupantTag = growU8(this.occupantTag)

    const oldLen = this.records.length
    this.records.length = nextCap
    for (let i = oldLen; i < nextCap; i++) this.records[i] = null
    this._capacity = nextCap
  }
}
