// How a motor and a mass reach the core (#2017). The page's worker (mover.ts), the shared world (world.mjs) and the
// handling checks all tell the core through these two, so a check cannot drive a car the game does not.
import type { MassSpec, Motor } from './types.ts'

/** What of the core this needs. `living_mass` is missing from a core built before #1149. */
export interface MotorCore {
  readonly memory: { readonly buffer: ArrayBufferLike }
  edits_room(count: number): number
  living_motor(id: number, count: number): number
  living_mass?(id: number, mass: number, cx: number, cy: number, cz: number, ix: number, iy: number, iz: number, front: number): number
}

/** Tells a living thing its motor (`numbers`). False where the core will not take it. */
export function tellMotor(core: MotorCore, id: number, numbers: ArrayLike<number>): boolean {
  // The room first, then the memory: making room may grow it.
  const room = core.edits_room(numbers.length)
  new Float32Array(core.memory.buffer, room, numbers.length).set(numbers)
  return core.living_motor(id, numbers.length) === 1
}

/** Tells a whole vehicle what it weighs. Its motor's numbers do not carry it: a car told only those weighs its cells. */
export function tellMass(core: MotorCore, id: number, mass: MassSpec | undefined): boolean {
  if (!mass || !core.living_mass) return false
  const [cx, cy, cz] = mass.com ?? [NaN, NaN, NaN]
  const [ix, iy, iz] = mass.moments ?? [0, 0, 0]
  return core.living_mass(id, mass.mass ?? 0, cx, cy, cz, ix, iy, iz, mass.front ?? NaN) === 1
}

/**
 * What a car model weighs at the kerb (kg), and the traits its record may have been packed without. `front` is the share
 * of its weight its front axle carries. Left out, its weight is where its cells are, near half and half on every car:
 * right for one with its engine ahead of its driver, wrong for one with it behind.
 */
export interface Curb { mass: number; sport?: number; heavy?: number; front?: number }

/**
 * The cars by model id. A car is drawn as a shell of 10 cm cells and, told no mass, weighs what those cells would: 40 to
 * 70 tonnes, three times the bus it runs into. The coarse core's packer writes the traits it knows and no mass, so what a
 * record leaves out is filled from here; what it says is kept. `test/drive-lab.mjs` holds this against the handling table
 * (sf/fleet.mjs) where both name a car.
 */
export const CURB: Readonly<Record<string, Curb>> = {
  saloon: { mass: 1680, sport: 0.45, heavy: 0 },
  coupe: { mass: 1450, sport: 0.9, heavy: 0 },
  suv: { mass: 2250, sport: 0.15, heavy: 0.25 },
  patrol: { mass: 1780, sport: 0.85, heavy: 0.1 },
  caliber_hawk: { mass: 1780, sport: 0.85, heavy: 0.1 },
  caliber_hawk_patrol: { mass: 1780, sport: 0.85, heavy: 0.1 },
  steiner: { mass: 1540, sport: 0.95, heavy: 0 },
  pious: { mass: 1420, sport: 0.1, heavy: 0 },
  rove: { mass: 1730, sport: 0.05, heavy: 0.2 },
  polygon: { mass: 3050, sport: 0.3, heavy: 0.7 },
  /** Both carry their engine between the driver and the rear axle (#2017). */
  furia: { mass: 1590, sport: 1, heavy: 0.05, front: 0.46 },
  toro_furia_60: { mass: 1590, sport: 1, heavy: 0.05, front: 0.46 },
  adler: { mass: 1630, sport: 0.8, heavy: 0.15 },
  hoshi_wrt: { mass: 1490, sport: 0.7, heavy: 0.16 },
  valor_duelist: { mass: 1780, sport: 0.58, heavy: 0.76 },
  paymo: { mass: 2050, sport: 0.25, heavy: 0.1 },
  kart: { mass: 190, sport: 0, heavy: 0 },
  /** With its rider, who is about half of it. */
  scooter: { mass: 190, sport: 0, heavy: 0 },
}

/** A motor with what its record left out filled in from its model (`CURB`). The motor itself where there is nothing to add. */
export function withCurb(motor: Motor, modelId: string | undefined): Motor {
  const curb = modelId !== undefined && Object.hasOwn(CURB, modelId) ? CURB[modelId] : undefined
  if (!curb) return motor
  const sport = motor.sport ?? curb.sport, heavy = motor.heavy ?? curb.heavy, told = motor.mass
  // A record may say what it weighs and not where (a car a world saved before there was a share to say), or the other way round.
  const placed = curb.front === undefined || told?.front !== undefined || told?.com !== undefined
  const mass = told?.mass !== undefined && placed ? told : { ...told, mass: told?.mass ?? curb.mass, ...(placed ? {} : { front: curb.front }) }
  if (sport === motor.sport && heavy === motor.heavy && mass === motor.mass) return motor
  return { ...motor, ...(sport !== undefined ? { sport } : {}), ...(heavy !== undefined ? { heavy } : {}), mass }
}
