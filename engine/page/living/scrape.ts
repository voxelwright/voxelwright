// The body of the driven car rubbing along something, as the core tells it for as long as it goes on (`SCRAPE`, #2017,
// vehicle.rs `Rub`). It is a state and no blow: it buzzes, sparks and grinds, and never jolts the view.
import type { Told } from '../told.ts'

export interface Scrape {
  /** What the last answer said of it, 0 to 1: 0 once it is over. */
  now: number
  /** What is felt and seen of it, 0 to 1: up within three frames, gone in a fifth of a second. */
  level: number
  readonly at: [number, number, number]
  /** Sparks owed. */
  sparks: number
}
export const createScrape = (): Scrape => ({ now: 0, level: 0, at: [0, 0, 0], sparks: 0 })
export function resetScrape(s: Scrape): void { s.now = s.level = s.sparks = 0 }

/** How strong a scrape is, 0 to 1, by how fast it slides (cells/s) and how much speed it takes (cells/s²). A car leant on a wall at 60 km/h is about 0.4, at 100 km/h 0.6. */
export const scrapeForce = (slid: number, drag: number): number => Math.min(1, (slid / 260) ** 0.7) * (0.45 + 0.55 * Math.min(1, drag / 90))

/** One answer's word of the car `id`: what it rubs on, or that it does not. */
export function hearScrape(s: Scrape, told: Told['scrapes'] | undefined, id: number): void {
  const rub = told?.find((r) => r.id === id)
  s.now = rub ? scrapeForce(rub.slid, rub.drag) : 0
  if (rub) [s.at[0], s.at[1], s.at[2]] = rub.at
}

/** One frame of it. Returns how many sparks to throw now. */
export function feelScrape(s: Scrape, dt: number): number {
  s.level += (s.now - s.level) * (1 - Math.exp(-dt * (s.now > s.level ? 40 : 16)))
  if (s.level < 0.02 && s.now === 0) s.level = 0
  s.sparks = s.now > 0 ? s.sparks + dt * (10 + 35 * s.level) : 0
  const thrown = Math.floor(s.sparks)
  s.sparks -= thrown
  return thrown
}
