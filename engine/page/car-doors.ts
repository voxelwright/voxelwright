// Where a car's doors, seats and wheel are, for whoever gets in (#2447): asked of its loaded model once, for a parked car,
// one in traffic and one that is awake alike.
import type { CarDoorName, CarEntryVehicleSpec } from './car-entry.ts'
import { DOOR_FIELDS } from './car-entry.ts'
import { huskStreet } from './husk-car.ts'
import { getSculptedCarManifest } from './sculpted-car-manifest.ts'

type Size = readonly [number, number, number]

type Cabin = NonNullable<CarEntryVehicleSpec['cabin']>
/** For a car whose cabin nobody has measured: only its model's own is used. */
const ENCLOSED: Cabin = { seat: [0, 0, 0], enclosed: true, floorY: 0, ceilY: 0, halfW: 0 }

/**
 * What `CarEntryVehicleSpec` says besides the driver's own door. Empty until the car's model has loaded, or for one without
 * doors that swing. The cabin is the one a driver is drawn in (`Living.rider`): with the rougher one a car has in
 * traffic (`cabin`), they would sit down a hand's breadth beside the seat they drive from.
 */
export function waysIn(model: string | undefined, size: Size, cabin?: Cabin): Pick<CarEntryVehicleSpec, 'doors' | 'places' | 'wheel' | 'cabin'> {
  const street = huskStreet()
  if (!street || !model) return cabin ? { cabin } : {}
  const at: [number, number, number] = [size[0], size[1], size[2]]
  const frontRight = street.driverDoorFor?.(model, at, 'fr'), rearLeft = street.driverDoorFor?.(model, at, 'rl'), rearRight = street.driverDoorFor?.(model, at, 'rr')
  const places = street.seatPlacesFor?.(model, at), wheel = street.steeringGripLocalFor?.(model, at, 0)
  const drawn = street.driverCabinFor?.(model, at, { ...(cabin ?? ENCLOSED), seat: [0, 0, 0] as [number, number, number] }) ?? cabin
  return {
    ...(drawn ? { cabin: drawn } : {}),
    doors: { ...(frontRight ? { frontRight } : {}), ...(rearLeft ? { rearLeft } : {}), ...(rearRight ? { rearRight } : {}) },
    ...(places ? { places } : {}),
    ...(wheel ? { wheel } : {}),
  }
}

/** How roomy a car is. A shared world's record says which mesh a car is by its look alone: with no cabin of its own, it is as roomy as that mesh. */
export const cabinOf = (car: { readonly cabin?: Cabin; readonly husk?: { readonly id: string }; readonly seats?: readonly (readonly number[])[]; readonly size: Size }): Cabin | undefined => {
  const seat = car.seats?.[0]
  return car.cabin ?? (car.husk && seat && getSculptedCarManifest(car.husk.id)
    ? { seat: [seat[0], seat[1], seat[2]], enclosed: true, floorY: seat[1], ceilY: car.size[1] - 1, halfW: 3.4 } : undefined)
}

/** Something with a door angle a side, as a car in the street and an awake one both have. */
export type SwingsDoors = { [K in typeof DOOR_FIELDS[CarDoorName]]?: number }

export function swingDoor(car: SwingsDoors, door: CarDoorName, rad: number): void {
  car[DOOR_FIELDS[door]] = rad > 0.001 ? rad : 0
}
