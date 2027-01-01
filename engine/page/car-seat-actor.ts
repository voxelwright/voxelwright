// Somebody else getting into a car or out of one (#2447): the player's own way in and out (`car-entry.ts`), run on this
// screen for a person another screen told of. Told are the car, the seat, the side and when they began; every step of
// it, the door and the hand on it, is worked out here against the car as it stands here.
import {
  behindDoors,
  createCarEntryController,
  type CarEntryController,
  type CarEntryPose,
  type CarEntryStepInput,
  type CarEntryTarget,
  type CarSeat,
  type CarSide,
} from './car-entry.ts'
import type { Person } from './people.ts'

export interface SeatMoveOptions {
  readonly seat: CarSeat
  /** The driver's seat is reached from both sides; the others have their own. */
  readonly side?: CarSide
  readonly groundAt: NonNullable<CarEntryStepInput['groundAt']>
  /** Seconds since it began, for one told of late. */
  readonly since?: number
}

export interface SeatMove {
  /** Seconds on. The pose to draw them in, or null once they sit with the door shut (or stand outside), or it was broken off. */
  step(dt: number): CarEntryPose | null
  /** Breaks it off where it is. The door shuts by itself, if `step` is still called. */
  cancel(): void
  readonly phase: CarEntryController['phase']
  /** A door they let go of is still swinging shut: `step` goes on being called, or it stands open for good. */
  readonly closing: boolean
  /** The same way in or out as it is told: `Person.carEntry` carries it too. */
  readonly seat: CarSeat
  readonly side: CarSide
}

const LONGEST_STEP = 0.05
/** Told of late they are put this far on at the most, the longest way there is, in steps of so much: 90 of them, all in the frame it is heard (seconds). */
const LATEST = 9, LATE_STEP = 0.1

/** The car as somebody else's: their screen takes the wheel, wakes the car and turns its driver out. This one only draws. */
const onlyDrawn = (car: CarEntryTarget): CarEntryTarget => ({
  id: car.id, get owner() { return car.owner }, spec: car.spec, powertrain: car.powertrain,
  sample: () => car.sample(), hasOccupant: () => false, setDoorAngle: (rad, door) => car.setDoorAngle?.(rad, door),
  completeMount: () => 'mounted',
})

function moving(ctrl: CarEntryController, options: SeatMoveOptions, done: () => void): SeatMove {
  const { seat, side } = ctrl.way
  const run = (dt: number, longest: number): CarEntryPose | null => {
    let was = ctrl.active
    for (let left = Math.max(0, dt); ; left -= longest) {
      const told = ctrl.step({ dt: Math.min(left, longest), groundAt: options.groundAt })
      if (told.completed && was) done()
      was = ctrl.active
      if (left <= longest) return ctrl.pose ?? ctrl.settling
    }
  }
  if (options.since) run(Math.min(LATEST, options.since), LATE_STEP)
  return {
    seat, side,
    get phase() { return ctrl.phase },
    get closing() { return ctrl.closing },
    step: (dt) => run(dt, LONGEST_STEP),
    cancel() { ctrl.cancel() },
  }
}

/** Gets them from where they stand into a seat of `car`. `seated` is called once, when they sit. Null: there is no such way in. */
export function enterCar(car: CarEntryTarget, feet: readonly [number, number, number], yaw: number, options: SeatMoveOptions, seated: () => void): SeatMove | null {
  const ctrl = createCarEntryController()
  return ctrl.start(onlyDrawn(car), feet, yaw, { seat: options.seat, side: options.side, seated: () => 'mounted' }) ? moving(ctrl, options, seated) : null
}

/** Gets them out of a seat of `car`. `out` is called once, when the door is shut behind them. Null: there is no such way out. */
export function leaveCar(car: CarEntryTarget, options: SeatMoveOptions, out: () => void): SeatMove | null {
  const ctrl = createCarEntryController()
  return ctrl.startExit(onlyDrawn(car), options.groundAt, { seat: options.seat, side: options.side }) ? moving(ctrl, options, out) : null
}

/** What a step says about the person who is drawn. */
export const drawnEntering = (p: CarEntryPose): Pick<Person, 'at' | 'yaw' | 'frame' | 'stride' | 'walking' | 'running' | 'pace' | 'move' | 'moveName' | 'carEntry' | 'inCar' | 'inCabin' | 'cabinHeight' | 'cabinHalfW' | 'cabinFloorOffset'> => ({
  at: p.at, yaw: p.yaw, frame: p.frame, stride: p.stride, walking: p.walking, running: p.running, pace: p.pace, move: p.move, moveName: p.moveName,
  carEntry: p.carEntry, inCar: false, inCabin: behindDoors(p.enclosed, p.seatBlend), cabinHeight: p.cabinHeight, cabinHalfW: p.cabinHalfW, cabinFloorOffset: p.cabinFloorOffset,
})
