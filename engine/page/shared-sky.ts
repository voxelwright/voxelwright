// The page's side of a shared world's sky (#2447): the hour, the light and the weather everyone in it stands under, put on
// the page a frame at a time from the world's clock and the record it keeps (world-sky.ts). While the world has a sky,
// nothing a visitor sets moves theirs: what else writes the hour or the weather here (a race's look, an egg, a check) is
// put right on the next frame. Alone, or in a world that keeps no sky, none of this does anything.
import type { Link } from './link.ts'
import type { Atmosphere } from './main/atmosphere.ts'
import type { Marcher } from './march.ts'
import { heldWeather, shareWeather } from './weather.ts'
import { readSky, skyAt, type SkyNow, type SkyRecord } from './world-sky.ts'

/** The hour goes by in steps of this many to an hour: four a second at a day in 48 minutes, each a fortieth of a degree of sun. */
const STEPS = 600
/** The fog's bank comes in from this far west of the middle of the world and is whole this far east of it (finest cells), as weather.ts has it. */
const REACH = 60_000
/** The clouds' own drift comes round to where it began after this long, s: what the shader is told stays small enough to be exact. */
const ROUND = 20_000

/** What a fog of `fog` (0 to 1) looks like: how thick it is behind its front, and where the front is. It comes from the sea and goes back to it. */
export function bank(fog: number, middle: number): { fog: number; front: number } {
  if (fog <= 0 || fog >= 1) return { fog: Math.max(0, Math.min(1, fog)), front: 1e9 }
  return { fog: Math.min(1, fog * 5), front: middle - REACH + 2 * REACH * fog }
}

/**
 * The time the clouds, the rain and the fog are drawn at, s: the world's, going round every ROUND, told on the page's own
 * clock so that it goes evenly. The two may come apart by a hair as the world's is learned better: brought in, never jumped.
 */
export function airClock(clock: () => number, mono: () => number = () => performance.now()) {
  let ahead: number | null = null, at = 0
  return (now: number): number => {
    const t = mono(), off = clock() - t / 1000, dt = Math.max(0, (t - at) / 1000)
    at = t
    if (ahead === null || Math.abs(off - ahead) > 1) ahead = off
    else ahead += (off - ahead) * Math.min(1, dt * 0.5)
    const s = (now / 1000 + ahead) % ROUND
    return s < 0 ? s + ROUND : s
  }
}

export interface SharedSkyPage {
  far: Pick<Link, 'realm' | 'clock'>
  march: Pick<Marcher, 'rain' | 'cloud' | 'fog' | 'front'>
  atmos: Pick<Atmosphere, 'hour' | 'follow' | 'airTime'>
  /** The middle of the world, east (finest cells). */
  middle: number
}

/** Answers the frame's step, to be called before anything is drawn. */
export function sharedSky({ far, march, atmos, middle }: SharedSkyPage): () => void {
  let told: unknown, record: SkyRecord | null = null, now: SkyNow = { hour: 0, rain: 0, cloud: 0, fog: 0 }
  const air = airClock(far.clock)
  return () => {
    const said = far.realm.look?.sky
    if (said !== told) {
      told = said
      record = said === undefined ? null : readSky(said)
      shareWeather(march, record ? () => now : null)
      atmos.airTime = record ? air : null
    }
    if (!record) return
    now = skyAt(record, far.clock() * 1000)
    // (A showroom has its own light, and gives this back when it is left.)
    if (heldWeather(march)) return
    const hour = (Math.round(now.hour * STEPS) / STEPS) % 24
    if (atmos.hour !== hour) atmos.follow(hour)
    const { fog, front } = bank(now.fog, middle)
    march.rain = now.rain; march.cloud = now.cloud; march.fog = fog; march.front = front
  }
}
