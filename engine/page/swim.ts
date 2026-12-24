// What a person on foot does in the sea (#2372): whether they swim, how much breath they have, and when they drown.
//
// The swimming itself is the core's (engine/core/src/bodies/living/walker.rs `SeaState`): it holds the body up, and takes
// it where person.ts tells it to go. It does not say that it does, so this file tells by what the body does: it is under
// sea level with its feet on nothing, and does not fall. (So a jump in a road tunnel under the sea is no swim.)
//
// The states, and how each ends:
//   dry          the body floats → surface or under
//   surface      the head goes under → under; a climb begins → climbingOut; feet on the ground or out of the sea → dry
//   under        the mouth comes up → surface; the others as at the surface
//   climbingOut  the climb ends → dry, or surface or under where it let go over the sea
// `leave` ends any of them at once: a seat, death, a teleport, or something else that has the body. A pause ends none: all
// of it runs on the body's own time, and a step of no time changes nothing.
//
// Lengths are cells, times seconds.

export type SwimState = 'dry' | 'surface' | 'under' | 'climbingOut'
/** What takes a body out of the sea at once. After the first three it has all its breath again; `carried` (a jetpack, a canopy, a ragdoll) keeps what it had. */
export type SwimLeaves = 'seat' | 'death' | 'teleport' | 'carried'

/** How high the sea stands: what physics-bridge.ts tells the core. */
export const SEA = 0
/** How long a breath lasts, how long it takes to get all of it back, and how often one with none left is hurt. */
export const BREATH = { lasts: 30, back: 4, bite: 0.5 } as const
/** How high the mouth is over the feet: 1 to 1.5 cells out of the water on a body afloat, whose feet are 14 to 14.5 down. */
const MOUTH = 15.5
/** How far the mouth is under or over the sea before it counts as that: at the surface it does not flicker between them. */
const LAPS = 0.5
/** How deep the feet are where a body floats, at the least, and where one that swam no longer does (standing on a car's roof, thrown out). */
const DEEP = { from: 9, to: 7 } as const
/** For how long a body's fall must hold still for the sea to have it, and how nearly (cells a second). Falling, it changes by 29 in that time. */
const FLOATS = { after: 0.3, within: 12 } as const
/** Further than this in one step a body was put there: a fall of 40 m comes to 28 cells in the longest frame there is (0.1 s). */
const PUT_ELSEWHERE = 40

export interface SwimBody {
  /** Where its feet are. */
  readonly feet: readonly [number, number, number]
  /** Whether it has no foot on anything, and nothing else holds it up. */
  readonly off: boolean
  /** Whether a climb has it (traverse.ts). */
  readonly climbs: boolean
}
export interface Swim {
  readonly state: SwimState
  /** Whether it is in the sea in any way: its hands are not free for a weapon. */
  readonly wet: boolean
  /** How much of its breath it has left, 0 to 1. */
  readonly breath: number
}

export function createSwim(): Swim & {
  /** A step the core has answered for: how long it was, and how fast the body then went up. */
  felt(dt: number, up: number, off: boolean): void
  /** A frame of the body's own time. Returns the seconds without air it has now to be hurt for: 0, or `BREATH.bite` at a time. */
  step(dt: number, body: SwimBody): number
  leave(why: SwimLeaves): void
} {
  let state: SwimState = 'dry', breath: number = BREATH.lasts, without = 0
  let floats = 0, fell = NaN, was: readonly [number, number, number] | null = null
  const leave = (why: SwimLeaves) => {
    state = 'dry'; without = 0; floats = 0; fell = NaN; was = null
    if (why !== 'carried') breath = BREATH.lasts
  }
  const next = ({ feet, off, climbs }: SwimBody): SwimState => {
    const wet = state !== 'dry', deep = SEA - feet[1], mouth = deep - MOUTH
    if (climbs) return wet ? 'climbingOut' : 'dry'
    if (!off || deep < (wet ? DEEP.to : DEEP.from) || (!wet && floats < FLOATS.after)) return 'dry'
    return mouth > (state === 'under' ? -LAPS : LAPS) ? 'under' : 'surface'
  }
  return {
    get state() { return state },
    get wet() { return state !== 'dry' },
    get breath() { return breath / BREATH.lasts },
    felt(dt, up, off) {
      if (!(dt > 0)) return
      if (!off || !(Math.abs(up - fell) <= FLOATS.within)) { floats = 0; fell = up } else floats += dt
    },
    step(dt, body) {
      const { feet } = body
      if (was && Math.hypot(feet[0] - was[0], feet[1] - was[1], feet[2] - was[2]) > PUT_ELSEWHERE) leave('teleport')
      if (!(dt > 0)) return 0
      was = [feet[0], feet[1], feet[2]]
      state = next(body)
      // (On its way out it breathes as soon as its mouth is up.)
      const airless = state === 'under' || (state === 'climbingOut' && SEA - feet[1] - MOUTH > LAPS)
      if (!airless) { breath = Math.min(BREATH.lasts, breath + dt * BREATH.lasts / BREATH.back); without = 0; return 0 }
      without += Math.max(0, dt - breath)
      breath = Math.max(0, breath - dt)
      // (A hair over: thirty steps of a sixtieth are half a second.)
      const bites = Math.floor(without / BREATH.bite + 1e-6) * BREATH.bite
      without = Math.max(0, without - bites)
      return bites
    },
    leave,
  }
}
