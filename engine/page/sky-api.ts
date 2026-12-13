import type { Weather } from './weather.ts'
import type { MetarObservation } from '../runtime/place-loader.ts'

export type Vec3 = readonly [number, number, number]
export interface Heavens {
  /** Towards the sun. */
  sun: Vec3
  /** Towards the moon. */
  moon: Vec3
  /** How much of the moon's face is lit, 0 (new) to 1 (full). */
  lit: number
  /** Whether the moon is waxing (growing towards full). */
  waxing: boolean
}

export interface Almanac {
  readonly SF: { lat: number; lon: number; zone: string }
  heavens(ms: number, at: { lat: number; lon: number }): Heavens
  localHour(ms: number, timeZone: string): number
  fresh(observation: MetarObservation, ms: number): boolean
  weatherOf(observation: MetarObservation): Weather
}
