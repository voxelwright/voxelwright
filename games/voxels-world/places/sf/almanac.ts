// San Francisco's own sky (#524): where the sun and the moon stand over the city at an instant, how much of the moon
// is lit, what the clock on its walls says, and its weather as the weather service tells it. Pure: no page, no GPU.
//
// The sun and the moon by the low-precision formulas of Astronomical Algorithms (Meeus) as suncalc has them
// (github.com/mourner/suncalc, BSD-2-Clause): the sun to about a hundredth of a degree, the moon to about a degree,
// which is a third of the disc the sky draws. Directions are the world's: x east, y up, z south (bay.ts `utm`, whose
// grid at San Francisco is a third of a degree off true north: not corrected).
import type { Weather } from '../../../../engine/page/weather.ts'
import { classifyMetarWeather, isFreshMetarObservation, type MetarObservation } from '../../../../engine/runtime/place-loader.ts'

import type { Heavens, Vec3 } from '../../../../engine/page/sky-api.ts'
export type { Heavens, Vec3 }

/** The city's middle (Market and Van Ness): where its sky is reckoned from. */
export const SF = { lat: 37.7749, lon: -122.4194, zone: 'America/Los_Angeles' } as const

import { heavens as skyAt, localHour } from '../../../../kits/open-world/astronomy.ts'
export { localHour }

export function heavens(ms: number, at: { lat: number; lon: number } = SF): Heavens {
  return skyAt(ms, at)
}

/** What the clocks in San Francisco say at an instant, as an hour of the day (0 to 24, minutes as its fraction). */
export function sfHour(ms: number): number {
  return localHour(ms, SF.zone)
}

/** What the weather station saw (the Worker's /weather, from the National Weather Service's latest observation). */
export type Observed = MetarObservation

/**
 * The weather the city's sky can show, from what the station saw. Rain is any drizzle, rain, shower or storm; fog is
 * fog itself, less than a mile seen, or a sky covered lower than the towers' tops and the hills (300 m): the marine
 * layer, which the airport sees as a low ceiling over a clear runway and the city lives inside; overcast is a sky more
 * than half covered (broken, overcast or hidden). Snow the city has not had in fifty years, and is shown as the cloud
 * it comes from.
 */
export function weatherOf(seen: Observed): Weather {
  return classifyMetarWeather(seen)
}

/** Whether an observation is recent enough to stand for now: an hourly report, or one a little late. */
export const fresh = (seen: Observed, ms: number) => isFreshMetarObservation(seen, ms)
