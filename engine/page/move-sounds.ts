import type { FootSound } from './sound/environment.ts'
import type { Hold, Posed, TakeName, Takes } from './traverse.ts'

/** Moves that take some strength: they are heard in the breath, not oftener than `BREATH`. */
const HARD: ReadonlySet<TakeName> = new Set(['mantleHigh', 'wallClimb', 'ledgeHop', 'ledgeClimb', 'leap'])
/** Seconds from one effort to the next, and from one scrape of a slide to the next. */
const BREATH = 2.2, SCRAPE = 0.21
/** A hand is not heard again sooner than this, and on a wall the shoe follows the palm by so much (seconds). */
const PALMS = 0.24, FOLLOWS = 0.13
/** Shoes on a wall, seconds after the hands are on its edge. */
const TREADS: Partial<Record<TakeName, readonly number[]>> = { wallClimb: [-0.18, 0.05, 0.5, 0.95], mantleHigh: [0.05, 0.45], ledgeClimb: [0.25, 0.6], mantleRun: [0.12] }

/**
 * What is heard of a body going over, up and across things (#2498), from what is drawn of it: a palm as it comes down on its
 * edge, a shoe as it pushes, cloth along the road. `step` is told where the move has got to each frame, or null for none.
 */
export function createMoveSounds(say: (event: FootSound) => void, takes: () => Takes) {
  let was: Posed | null = null, breath = 0, palm = 0, scrape = 0, rolled = false
  const on = (hold: Hold | null | undefined) => !!hold && hold.weight >= 0.5
  return (posed: Posed | null, dt: number) => {
    breath = Math.max(0, breath - dt); palm = Math.max(0, palm - dt)
    const before = was
    was = posed
    if (!posed) return
    const { take, t, feet } = posed, speed = Math.hypot(...posed.speed), starts = before?.take !== take, mine = takes()[take]
    const tell = (kind: 'grab' | 'scuff' | 'slide' | 'cloth' | 'effort', at: readonly [number, number, number] = feet) => {
      if (kind === 'grab') { if (palm > 0) return; palm = PALMS }
      say({ kind, at, speed })
    }
    if (starts) {
      rolled = false; scrape = 0
      if (HARD.has(take) && breath === 0) { breath = BREATH; tell('effort') }
      if (take === 'leap' || take.startsWith('vault')) tell('scuff')
      // Its back against what it takes cover behind.
      if (before?.take === 'coverOut' && (take === 'coverStand' || take === 'coverLow')) tell('cloth')
    }
    const caught = ([['left', posed.left], ['right', posed.right]] as const).filter(([hand, hold]) => on(hold) && (!on(before?.[hand]) || Math.hypot(...hold!.at.map((v, a) => v - before![hand]!.at[a])) > 2))
    if (caught.length) tell('grab', caught[0][1]!.at)
    const since = starts || !before ? -Infinity : before.t
    if (mine) {
      // Hand over hand, each half of the round has a shoe push and a palm come down.
      if (take === 'wallUp' && !starts) {
        const half = mine.seconds / 2, passes = (by: number) => Math.floor((t - by) / half) !== Math.floor((since - by) / half)
        if (passes(0)) tell('grab', [feet[0], feet[1] + 20, feet[2]])
        if (passes(FOLLOWS)) tell('scuff')
      }
      for (const after of TREADS[take] ?? []) if (since < mine.plant + after && t >= mine.plant + after && Number.isFinite(since)) tell('scuff')
    }
    const low = mine?.low
    if (take === 'dropRoll' && !rolled && t >= (low?.[0] ?? 0.5)) { rolled = true; tell('cloth') }
    if ((take === 'slide' && low && t >= low[0] - 0.1 && t <= low[1]) || (take === 'hoodSlide' && mine && t >= mine.plant && t <= mine.land - 0.15)) {
      if (!rolled) { rolled = true; tell('cloth') }
      scrape -= dt
      if (scrape <= 0 && speed > 8) { scrape = SCRAPE; tell('slide') }
    }
  }
}
