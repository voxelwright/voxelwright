// Friends getting in and out of cars, as the other pages see it (#2447). While somebody is on their way through a car
// door their page adds one small part to what it tells of them ten times a second (`act.c`, act.ts): the car, the seat,
// the side, in or out, and how long ago it began. The rest is worked out on each page against the car as it stands
// there (`car-seat-actor.ts`): the walk to the door, the hand on it, the door itself and the climb over.
//
// The world gives a passenger the seat before they have opened the door, and frees it as they begin to get out, so
// somebody whose seat has just changed is held where they were for a moment, until the page has said which way they go.
//
// Pure: no page, no clock of its own.
import { type Act, DOWN, OUT } from './act.ts'
import type { CarEntryStepInput, CarEntryTarget, CarSeat, CarSide } from './car-entry.ts'
import { drawnEntering, enterCar, leaveCar, type SeatMove } from './car-seat-actor.ts'
import type { Person } from './people.ts'

const SEATS: readonly CarSeat[] = ['driver', 'front', 'rearLeft', 'rearRight'], SIDES: readonly CarSide[] = ['left', 'right']

/** What a page says of its own player at a car's door; `began` in seconds ago. */
export const carWayTold = (thing: string, seat: CarSeat, side: CarSide, out: boolean, began: number): NonNullable<Act['c']> =>
  [thing, SEATS.indexOf(seat), SIDES.indexOf(side), out ? 1 : 0, Math.min(200, Math.max(0, Math.round(began * 10)))]

/** How long somebody whose seat has changed is held for their page to say how, and somebody who has sat down for the world to say they sit (seconds). */
const HELD = 0.35, SETTLED = 1
/** Told of this long after it began or less, they are not put part of the way: they go this much faster until they are there (seconds, and by how much). */
const LATE = 0.8, CATCHES_UP = 0.6
/** Told no more while they were at it: their player pushed on, and so do they. */
const BEHIND = 2.5
/** A car's door that was let go of shuts within this (seconds). */
const SHUTS = 1.2
/** Further than this from where they are drawn, they are not held there, and nobody this far from a car gets out of it: cells. */
const NEAR = 60
/** A page says they are getting out of a car: they sat in it no longer ago than this (seconds). */
const SAT = 2

interface Way { key: string; age: number; /** How far behind their own page they still are (seconds). */ late: number; move: SeatMove | null; out: boolean; left: number; done: boolean; foot: [number, number, number]; yaw: number; riding: string | undefined; /** The car the world had them in last, and how long ago (seconds). */ sat: string | undefined; ago: number; held: number; dressed: boolean; last: Partial<Person> | null; /** How they stood or sat before their seat changed. */ seen: Partial<Person> }

export interface CarDoorsTold {
  /**
   * Each frame, once the person is set as the world tells of them: draws them at a car's door instead where they are at one.
   * True while it does. `at` is where the world has them, `riding` what they sit in there.
   */
  wear(by: string, person: Person, told: Act | undefined, at: [number, number, number], riding: string | undefined, dt: number): boolean
  /** They left the city: a door they had open shuts. */
  gone(by: string): void
  /** Each frame, before anybody is drawn: doors that were let go of go on shutting. */
  step(dt: number): void
}

export function carDoorsTold(targetOf: (thing: string) => CarEntryTarget | null, groundAt: NonNullable<CarEntryStepInput['groundAt']>): CarDoorsTold {
  const ways = new Map<string, Way>()
  /** Ways in and out that are over, whose door is not shut yet: whoever opened it may be at another door by now, or gone. */
  const shutting: SeatMove[] = []
  const drop = (move: SeatMove | null | undefined) => { if (!move) return; move.cancel(); if (move.closing) shutting.push(move) }
  /** Whether they can be getting out of that car: the world had them in it a moment ago, and they are beside it. */
  const leaves = (w: Way, thing: string, target: CarEntryTarget, at: readonly number[]) => {
    const car = target.sample()
    return w.sat === thing && w.ago <= SAT && !!car && Math.hypot(at[0] - car.center[0], at[2] - car.center[2]) < NEAR
  }
  return {
    gone(by) { drop(ways.get(by)?.move); ways.delete(by) },
    step(dt) {
      for (let i = shutting.length - 1; i >= 0; i--) { shutting[i].step(dt); if (!shutting[i].closing) shutting.splice(i, 1) }
    },
    wear(by, person, told, at, riding, dt) {
      // (Shot down on the way, at whatever they were about there: they lie where the world has them, and the door is let go of.)
      const fell = ((told?.f ?? 0) & (DOWN | OUT)) !== 0, c = fell ? undefined : told?.c
      let w = ways.get(by)
      if (!w) ways.set(by, w = { key: '', age: 0, late: 0, move: null, out: false, left: 0, done: false, foot: [at[0], at[1], at[2]], yaw: person.yaw, riding, sat: riding, ago: 0, held: 0, dressed: false, last: null, seen: {} })
      if (riding !== undefined) { w.sat = riding; w.ago = 0 } else w.ago += dt
      const key = c ? c.slice(0, 4).join('/') : ''
      if (c && (key !== w.key || c[4] < w.age)) {
        const target = targetOf(c[0]), seat = SEATS[c[1]], side = SIDES[c[2]], ago = c[4] / 10, since = ago > LATE ? ago : 0
        w.late = since ? 0 : ago
        drop(w.move)
        w.move = target && (c[3] ? leaves(w, c[0], target, at) ? leaveCar(target, { seat, side, groundAt, since }, () => {}) : null : enterCar(target, w.foot, w.yaw, { seat, side, groundAt, since }, () => {}))
        w.out = c[3] === 1; w.done = false; w.left = SETTLED; w.held = 0
      }
      w.key = key; w.age = c ? c[4] : 0
      if (fell) { drop(w.move); w.move = null; w.last = null; w.held = HELD }
      let show: Partial<Person> | null = null
      if (w.move) {
        if (!w.done) {
          // (Turned back at the door, or in a hurry: told no more either way, and which it is shows by whether they have sat down.)
          if (!c && !w.out && riding === undefined && (w.move.phase === 'approach' || w.move.phase === 'open')) { w.move.cancel(); w.done = true; w.last = null; w.left = SHUTS }
          const more = c ? Math.min(w.late, dt * CATCHES_UP) : dt * (w.done ? 0 : BEHIND - 1)
          w.late -= Math.min(w.late, more)
          const pose = w.move.step(dt + more)
          if (pose) show = w.last = { ...drawnEntering(pose), weaponMesh: undefined, weaponAnim: undefined, handR: undefined, carry: undefined, was: undefined, inCar: false, passenger: false }
          else { w.done = true; if (!w.out && riding === undefined) show = w.last }
        } else {
          // In the seat, and the world has not said so yet; or outside, and the door is shutting behind them.
          w.move.step(dt); w.left -= dt
          if (!w.out && riding === undefined) show = w.last
          if (w.left <= 0) { drop(w.move); w.move = null; w.last = null }
        }
      } else if (w.riding !== riding && !c && Math.hypot(at[0] - w.foot[0], at[2] - w.foot[2]) < NEAR) {
        w.held += dt
        // (Somebody who jumps out of a car on the move is out of it at once.)
        if (w.held < HELD && (w.riding === undefined || (targetOf(w.riding)?.sample()?.speed ?? 0) < 3)) show = { at: w.foot, yaw: w.yaw, walking: 0, inCabin: undefined, ...w.seen }
      }
      if (show) {
        Object.assign(person, show); w.dressed = true
        return true
      }
      if (w.dressed) { w.dressed = false; person.at = at; person.carEntry = undefined; person.inCabin = undefined; person.cabinHeight = undefined; person.cabinHalfW = undefined; person.cabinFloorOffset = undefined }
      if (!w.held || w.held >= HELD) {
        w.riding = riding; w.held = 0
        w.foot[0] = at[0]; w.foot[1] = at[1]; w.foot[2] = at[2]; w.yaw = person.yaw
        w.seen = { frame: person.frame, inCar: person.inCar, passenger: person.passenger, move: person.move && { ...person.move }, moveName: person.moveName }
      }
      return false
    },
  }
}
