// Worker-owned reactions. Prepare the room and struck material against the
// pre-image, then sample obstacles and floors against the committed image.
import type { CoreBrowserExports } from './core-abi.d.ts'
import { canopyHits, excludeFar, lampTracker, sampleStruckKind, type FarEdit, type PlacedLamp } from './edit-reactions.ts'
import { stream, type Edit } from './edits.ts'
import { EDITS } from './march/config.ts'
import { createUpperWindowMaterializer } from './upper-window.ts'
import { wasmView } from './wasm.ts'

type Point = readonly [number, number, number]
export interface Floor {
  x: number
  z: number
  from: number
}
export interface FloorImage extends Floor { heights: Float32Array<ArrayBuffer> }
export interface SmokeRegion { origin: Point; side: number; step: number }
export interface PreparedSmoke {
  smoke?: Uint8Array<ArrayBuffer>
  region?: SmokeRegion
}
export interface PreparedImpact extends PreparedSmoke {
  kind: number
  leaves: number
  ground: number
  floor?: Float32Array<ArrayBuffer>
}
export interface ReactionRequest {
  retire?: number
  upper?: boolean
  breach?: { at: Point; radius: number }
  farSize?: number
  farSeed?: readonly (readonly number[])[]
  impact?: { at: Point; radius: number; region?: SmokeRegion; rubble: boolean }
  floors?: Floor[]
}
const touchesFloor = (b: Edit['box'], f: Floor) =>
  b[3] > f.x && b[0] < f.x + 256 && b[5] > f.z && b[2] < f.z + 256

// The grid can already be off-centre, and a re-used rubble floor can
// straddle a survey tile boundary well outside the cut itself.
export function surveyBounds(box: Edit['box'], request?: ReactionRequest): Edit['box'] {
  if (!request?.impact && !request?.floors?.length) return box
  let [x0, , z0, x1, , z1] = box
  const cover = (x: number, z: number, size: number) => {
    x0 = Math.min(x0, x); z0 = Math.min(z0, z)
    x1 = Math.max(x1, x + size); z1 = Math.max(z1, z + size)
  }
  if (request.impact) {
    const { at, radius, region, rubble } = request.impact
    if (region) cover(region.origin[0], region.origin[2], region.side * region.step)
    if (rubble && radius >= 10) cover(Math.round(at[0]) - 128, Math.round(at[2]) - 128, 256)
  }
  if (request.floors) for (const f of request.floors) if (touchesFloor(box, f)) cover(f.x, f.z, 256)
  return [x0, box[1], z0, x1, box[4], z1]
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
  floors: FloorImage[]
  impact?: PreparedImpact
  work?: { prepare: number; mutation: number; effects: number }
}

export class PagedEffects {
  private readonly lamps: PlacedLamp[] = []
  private readonly temporaryLamps = new Map<number, { added: Set<PlacedLamp>; removed: Set<PlacedLamp> }>()
  private readonly trackLamp = lampTracker(this.lamps)
  private readonly exclusions: number[][] = []
  private readonly upper
  private rooms: Room[] = []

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

  commit(intent: number, edit: Edit, prepared: ReturnType<PagedEffects['prepare']>, group: number, request?: ReactionRequest): Reaction {
    const { rooms, kind } = prepared
    const reply: Reaction = { intent, rooms, far: [], floors: [] }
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
          reply.floors.push({ ...f, heights: this.tile(f) })
        }
      }
    }
    if (request?.impact) {
      const { at, radius, region, rubble } = request.impact
      const x = Math.round(at[0]), z = Math.round(at[2])
      const impact: PreparedImpact = { kind, leaves: canopyHits(c.paged_kind, at, radius), ground: c.ground_at(x, z), region }
      if (rubble && radius >= 10) {
        impact.floor = this.tile({ x: x - 128, z: z - 128, from: Math.round(at[1]) + 8 })
      }
      if (region) impact.smoke = this.smoke(region)
      reply.impact = impact
    }
    return reply
  }
}
