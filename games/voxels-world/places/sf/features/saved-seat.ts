// The Saved Seat (#2378): who stops at the free side of the bench on Tank Hill sits down there, and gets up by walking on.
// The bench itself is a landmark (engine/sf/landmark-baker/src/seat.rs), and this has its place from `heroes.json`.
import { heroes, place } from '../../../../../engine/page/bay.ts'
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import type { Me } from '../../../../../engine/page/person.ts'

/**
 * From the bench's middle, cells: north and east to the root of who sits in the free place, and how high the ground there is
 * over the foot. The seated clip fits a seat 45 cm high, its root 10 cm before the face of the back (neighborhood-props.ts).
 */
export const FREE = { north: -1.75, east: 6, floor: 4 }
/** One stops within `NEAR` of a place `FRONT` before the seat, cells, for `STILL` seconds. Once up, one is asked again only after having been `AWAY` from it. */
const FRONT = 8, NEAR = 8, STILL = 0.7, AWAY = 16
/** Nothing is asked of anyone further off than this, cells. */
const ABOUT = 300

/** Which landmark it is (`sort` in heroes.json). */
const SORT = 24
/** Where this world has the bench, or null for one without. */
export async function savedSeatAt(): Promise<SavedSeatInit['at'] | null> {
  const seat = (await heroes()).find(h => h.sort === SORT)
  if (!seat) return null
  const { x, z } = place(seat.at[0], seat.at[1])
  return [Math.round(x), Math.round(seat.foot * 10), Math.round(z)]
}

export interface SavedSeatInit {
  /** The bench's middle and its ground, world cells. North is the way it looks. */
  readonly at: readonly [number, number, number]
  readonly me: Pick<Me, 'on' | 'feet' | 'moveSpeed' | 'emoting' | 'sit'>
  /** Whether something else has the player: a car, an open phone, a scene. */
  busy(): boolean
  /** Puts away the tool in hand: nobody sits with one. */
  holster(): void
}

export interface SavedSeatFeature extends Feature<'savedSeat', SavedSeatInit> {
  /** Whether the player sits there now. */
  readonly taken: boolean
}

let init: SavedSeatInit | null = null
let still = 0
/** Set once they have got up from it, until they have been away. */
let been = false
let taken = false

export const savedSeatFeature: SavedSeatFeature = {
  id: 'savedSeat',
  get taken() { return taken },
  init(o) { init = o; still = 0; been = taken = false },
  onTick(dt: number, frame: EngineFrame) {
    if (!init) return
    const { at, me } = init, [x, y, z] = [at[0] + FREE.east, at[1] + FREE.floor, at[2] - FREE.north]
    if (Math.abs(frame.eye[0] - x) > ABOUT || Math.abs(frame.eye[2] - z) > ABOUT) { still = 0; been = taken = false; return }
    if (taken) { if (me.emoting?.name !== 'sit') { taken = false; been = true }; return }
    const feet = me.on ? me.feet : null
    if (!feet || init.busy()) { still = 0; return }
    const off = Math.hypot(feet.at[0] - x, feet.at[2] - (z - FRONT))
    if (off > AWAY) been = false
    still = off < NEAR && Math.abs(feet.at[1] - y) < 5 && me.moveSpeed < 1 && !been && !me.emoting ? still + dt : 0
    if (still < STILL) return
    still = 0
    taken = me.sit([x, y, z], 0)
    if (taken) init.holster()
  },
  destroy() { init = null; taken = been = false },
}
