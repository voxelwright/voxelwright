// The wall clock, standing still while a solo player's menu holds the game (#1135). The simulation stops by being handed
// no time, but skeletal clips and a figure's actions are timed by when they began: they read this, so a runner stops in
// mid stride behind the menu and goes on from there. Never held (and a world a server keeps never is), it is
// `performance.now()`.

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

/** The page's own: the frame loop holds it, and what animates reads it. */
export const playClock = createPlayClock()
