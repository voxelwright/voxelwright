// The wall clock, standing still while a solo player's menu holds the game (#1135, #1493).
// The page-wide `playClock` delegates directly to the active monotonic `SimClock` (`runtime/sim-clock.ts`),
// while `createPlayClock()` remains available for standalone unit tests.

import { getActiveSimClock } from '../runtime/sim-clock.ts'

export interface PlayClock {
  /** Milliseconds of play at `wall` (a `performance.now()` or frame timestamp). */
  at(wall: number): number
  /** Milliseconds of play now. */
  now(): number
  /** Stops the clock (`true`) or lets it run, from `wall` on. Saying the same again changes nothing. */
  hold(on: boolean, wall: number): void
}

export function createPlayClock(): PlayClock {
  /** How long it has stood still in all, and since when it has now (null: it runs). */
  let stood = 0, since: number | null = null
  const at = (wall: number) => (since ?? wall) - stood
  return {
    at,
    now: () => at(performance.now()),
    hold(on, wall) {
      if (on) since ??= wall
      else if (since !== null) { stood += Math.max(0, wall - since); since = null }
    },
  }
}

/** The page's own play clock: backed by the single monotonic `SimClock` (#1493). */
export const playClock: PlayClock = {
  at: (wall) => getActiveSimClock().playAtMs(wall),
  now: () => getActiveSimClock().playNowMs(),
  hold: (on, wall) => getActiveSimClock().holdPlay(on, wall),
}
