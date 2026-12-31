// Worker-owned reactions. Prepare the room and struck material against the
// pre-image, then sample obstacles and floors against the committed image.
import type { CoreBrowserExports } from './core-abi.d.ts'
import { canopyHits, excludeFar, lampTracker, sampleStruckKind, type FarEdit, type PlacedLamp } from './edit-reactions.ts'
import { stream, type Edit } from './edits.ts'
import { EDITS } from './march/config.ts'
import { touchesFloor } from './paged-schedule.ts'
import { createUpperWindowMaterializer } from './upper-window.ts'
import { wasmView } from './wasm.ts'

type Point = readonly [number, number, number]
export interface Floor {
  x: number
  z: number
  from: number
}
export interface FloorImage extends Floor { heights: Float32Array<ArrayBuffer> }
/** 256×256 rubble floor tile around an impact (`at` in cells). When `snap` is true (deferred
 *  SF floors), snaps `(x, z)` to 64 cells and `from` to 32 cells — preserving >= 9.6 m horizontal
 *  and [-8.8 m, +5.6 m] vertical coverage while giving `rubble_floor_cached` high hit rates
 *  across consecutive blasts along a street (#2855). */
export function rubbleFloorOf(at: Point, snap = false): Floor {
  if (!snap) return { x: Math.round(at[0]) - 128, z: Math.round(at[2]) - 128, from: Math.round(at[1]) + 8 }
  return {
    x: Math.round(at[0] / 64) * 64 - 128,
    z: Math.round(at[2] / 64) * 64 - 128,
    from: Math.round((at[1] + 8) / 32) * 32,
  }
}
export interface SmokeRegion { origin: Point; side: number; step: number }
export interface PreparedSmoke {
  smoke?: Uint8Array<ArrayBuffer>
  region?: SmokeRegion
  /** True when the worker deferred the 32³ obstacle mask to a follow-up `smoke` op (#2855). */
  deferSmoke?: boolean
}
export interface PreparedImpact extends PreparedSmoke {
  kind: number
  leaves: number
  ground: number
  floor?: Float32Array<ArrayBuffer>
  /** True when the worker deferred the 64×64 rubble floor tile to `staleFloors` / `onFloor` (#2855). */
  deferFloor?: boolean
}
export interface ReactionRequest {
  retire?: number
  upper?: boolean
  breach?: { at: Point; radius: number }
  farSize?: number
  farSeed?: readonly (readonly number[])[]
  impact?: { at: Point; radius: number; region?: SmokeRegion; rubble: boolean; deferFloor?: boolean; deferSmoke?: boolean }
  floors?: Floor[]
}
interface Room { key: string; edit: Edit }
export interface Reaction {
  intent: number
  patch?: Uint32Array<ArrayBuffer>
  damage?: Uint32Array<ArrayBuffer>
  refused?: boolean
  rooms: Room[]
  lamps?: PlacedLamp[]
  far: FarEdit[]
  impact?: PreparedImpact
  /** Milliseconds. priorTurns ends at the turn that prepared the impact.
   * retry covers any failed attempts and page waits after preparation. */
  work?: { priorTurns: number; beforeImpact: number; survey: number; prepare: number; retry: number; mutation: number; effects: number; pack: number }
}

export class PagedEffects {
  private readonly lamps: PlacedLamp[] = []
  private readonly temporaryLamps = new Map<number, { added: Set<PlacedLamp>; removed: Set<PlacedLamp> }>()
  private readonly trackLamp = lampTracker(this.lamps)
  private readonly exclusions: number[][] = []
  private readonly upper
  private rooms: Room[] = []
  // Rubble floors a write reached, the longest waiting first. Many writes
  // reach the same floor, so it is sampled once for all of them (#2443).
  private readonly staleFloors = new Map<string, Floor>()

  private readonly core: CoreBrowserExports

  constructor(core: CoreBrowserExports) {
    this.core = core
    const query = { memory: core.memory, world_kind: core.paged_kind,
      bay_upper_window_at: core.bay_upper_window_at, bay_upper_window_ptr: core.bay_upper_window_ptr }
    this.upper = createUpperWindowMaterializer({
      getCore: () => query,
      commitRoom: ({ key, edit }) => this.rooms.push({ key, edit }),
    })
  }

  resetRooms() { this.upper.reset() }

  discard() {
    for (const { key } of this.rooms) this.upper.discard(key)
    this.rooms = []
  }

  prepare(edit: Edit, request?: ReactionRequest) {
    // Inherited state outlives the first intent even when FINE is refused.
    if (request?.farSeed) {
      this.exclusions.length = 0
      for (const box of request.farSeed) this.exclusions.push([...box])
    }
    this.rooms = []
    if (request?.breach) {
      this.upper.onBreachAt(...request.breach.at, request.breach.radius)
    } else if (request?.upper) {
      if (request.impact) this.upper.onBeforeBlast(request.impact.at, request.impact.radius)
      else this.upper.onBeforeEdit(edit)
    }
    const impact = request?.impact
    const kind = impact ? sampleStruckKind(this.core.paged_kind, impact.at, impact.radius) : 0
    const words = this.rooms.length ? stream([...this.rooms.map(r => r.edit), edit]) : edit.words
    return { rooms: this.rooms, kind, words }
  }

  smoke({ origin: [ox, oy, oz], step, side }: SmokeRegion) {
    const c = this.core, h = step / 2
    const ptr = c.paged_solid_box(ox + h, oy + h, oz + h, step, side)
    if (!ptr) throw new Error('Invalid smoke region')
    return wasmView(Uint8Array, c.memory, ptr, side ** 3).slice()
  }

  private tile({ x, z, from }: Floor) {
    const c = this.core, ptr = c.paged_rubble_tile(x, z, from)
    if (!ptr) throw new Error('Invalid rubble tile')
    return wasmView(Float32Array, c.memory, ptr, 64 * 64).slice()
  }

  private queueFloorFront(floor: Floor) {
    const key = `${floor.x}/${floor.z}/${floor.from}`
    if (!this.staleFloors.size) {
      this.staleFloors.set(key, floor)
      return
    }
    const existing = [...this.staleFloors.entries()]
    this.staleFloors.clear()
    this.staleFloors.set(key, floor)
    for (const [k, v] of existing) if (k !== key) this.staleFloors.set(k, v)
  }

  get floorsDue() { return this.staleFloors.size > 0 }

  /** Samples the stale floors for about `ms`, at least one. The rest wait for the next turn. */
  takeFloors(ms: number): FloorImage[] {
    const out: FloorImage[] = [], started = performance.now()
    for (const [key, floor] of this.staleFloors) {
      if (out.length && performance.now() - started >= ms) break
      this.staleFloors.delete(key)
      out.push({ ...floor, heights: this.tile(floor) })
    }
    return out
  }

  commit(intent: number, edit: Edit, prepared: ReturnType<PagedEffects['prepare']>, group: number, request?: ReactionRequest): Reaction {
    const { rooms, kind } = prepared
    const reply: Reaction = { intent, rooms, far: [] }
    const c = this.core
    const changes = request?.breach ? rooms.map(r => r.edit) : [...rooms.map(r => r.edit), edit]
    const hadLights = this.lamps.length
    if (request?.retire) {
      const gone = this.temporaryLamps.get(request.retire)
      if (gone) {
        for (let i = this.lamps.length - 1; i >= 0; i--) if (gone.added.has(this.lamps[i])) this.lamps.splice(i, 1)
        for (const l of gone.removed) {
          if (this.lamps.length < 64 && (c.paged_kind(Math.floor(l.x), Math.floor(l.y), Math.floor(l.z)) & 15) === 15) this.lamps.push(l)
        }
        this.temporaryLamps.delete(request.retire)
      }
    }
    for (const e of changes) {
      const previous = group ? this.lamps.slice() : undefined
      if (!request?.retire) this.trackLamp(e)
      // Removing the last lamp also changes the tail. Track membership
      // so a temporary group can never claim the preceding lamp.
      if (previous && (previous.length !== this.lamps.length || previous.at(-1) !== this.lamps.at(-1))) {
        let owned = this.temporaryLamps.get(group)
        if (!owned) this.temporaryLamps.set(group, owned = { added: new Set(), removed: new Set() })
        for (const l of this.lamps) if (!previous.includes(l)) owned.added.add(l)
        for (const l of previous) if (!this.lamps.includes(l) && !owned.added.delete(l)) owned.removed.add(l)
      }
      if (request?.farSize) reply.far.push(excludeFar(this.exclusions, EDITS, request.farSize, e.box))
    }
    if (hadLights || this.lamps.length) reply.lamps = this.lamps.map(l => ({ ...l }))
    if (request?.floors) {
      for (const f of request.floors) {
        if (changes.some(e => touchesFloor(e.box, f))) {
          this.staleFloors.set(`${f.x}/${f.z}/${f.from}`, f)
        }
      }
    }
    if (request?.impact) {
      const { at, radius, region, rubble, deferFloor, deferSmoke } = request.impact
      const x = Math.round(at[0]), z = Math.round(at[2])
      const impact: PreparedImpact = { kind, leaves: canopyHits(c.paged_kind, at, radius), ground: c.ground_at(x, z), region }
      if (rubble && radius >= 10) {
        const floor = rubbleFloorOf(at, Boolean(deferFloor))
        if (deferFloor) {
          this.queueFloorFront(floor)
          impact.deferFloor = true
        } else {
          impact.floor = this.tile(floor)
        }
      }
      if (region) {
        if (deferSmoke) impact.deferSmoke = true
        else impact.smoke = this.smoke(region)
      }
      reply.impact = impact
    }
    return reply
  }
}
