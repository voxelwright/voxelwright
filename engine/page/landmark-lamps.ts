// The lamps a landmark hangs that light what is round them (`LIGHTS`, core/src/landmark_shapes.rs): along a pier, down a
// hall. Their cells only glow. Where each hangs is read from the core once, and the near ones are told to the local lights:
// by night as the city's street lamps are, and those under a roof by day too, to whoever is close enough to be in there, as
// the Broadway Tunnel's are (#2356).
//
// A building made whole from rules (#2580) has a lamp in every room. Those light a room, not a street, so they reach a few
// metres. Its rules say which are out of an evening; those come on for somebody who is on that floor, close by. Seen from a
// dark street a lit room is as bright and as amber as the city's other windows (style.ts WINDOW_AMBER, WINDOW_GAIN); from
// within it is a room with a lamp on.
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'

interface LampCore {
  bay_house_warm?(id: number, x: number, z: number): number
  hero_lamp(sort: number, i: number, which: number): number
}

/** The most one landmark may hang. */
const MOST = 256
/** How far its light goes and how far from it that has fallen to half, cells. */
const RANGE = 190, HALF = 66
/** By night, lamps further off than this are only seen, cells. */
const REACH = 1600
/** By day one under a roof is lit to an eye within the first of these and out past the second, cells. */
const DAY_NEAR = 260, DAY_FAR = 420
const POWER = 1.9, DAY_POWER = 2.2
const WARM = [1, 0.74, 0.44] as const
/** A room's lamp: how far it goes, where it is half, its strength, how much of that more by night, and how near somebody has
 *  to be for it to be lit by day, cells. */
const ROOM_RANGE = 62, ROOM_HALF = 21, ROOM_POWER = 1.5, ROOM_NIGHT = 1.35, ROOM_NEAR = 130, ROOM_FAR = 260, ROOM_REACH = 900
/** The same in a home by night, seen from the street, and how near one that is out has to have somebody for it to come on. */
const STREET_NIGHT = 3, STREET_HALF = 31, HERE_NEAR = 60, HERE_FAR = 85
/** By day a home's lamps are lit only to somebody nearer than a shop's window is looked into from, cells. */
const HOME_NEAR = 70, HOME_FAR = 110
/** How far over and under somebody's eyes the lamps of their own floor hang, a shop's (to somebody lower down a hill) and a
 *  home's, and over how much more they fade. The next floor's are over 12 cells off, and those of the one below too. */
const SHOP_OVER = 20, SHOP_UNDER = 14, HOME_OVER = 8, HOME_UNDER = 10, OFF = 4
/** The colour of a shop's strip light, and what a warm one is from it: within the room, and a home's from the street. */
const COOL = [1, 0.93, 0.8] as const, COSY = [1, 0.72, 0.42] as const, AMBER = [1, 0.6, 0.27] as const

/** A landmark: its foot's middle in world cells, and how its `u` is turned from east to south. */
export interface LampStand { readonly sort: number; readonly foot: readonly [number, number, number]; readonly turn: number }

type Nearby = (x: number, z: number, reach: number) => LampStand[]

export interface LandmarkLamps {
  /** Where each hangs, world cells, and whether under a roof (2 and up to 1 more: in a room, and how warm, and
   *  2 more yet: out of an evening): `[x, y, z, roofed, ...]`. */
  readonly at: readonly number[]
  readonly buildMs: number
  readonly builds: number
  /** Reads those of the landmarks that stand, in place of what it had: a page that lost its GPU reads them again. */
  read(core: LampCore, stands: readonly LampStand[], nearby?: Nearby): void
  lights(sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addPoint' | 'addSpot'>): void
}

export function createLandmarkLamps(): LandmarkLamps {
  const at: number[] = []
  let builds = 0, buildMs = 0
  let move: ((x: number, z: number) => void) | undefined
  function collect(core: LampCore, { sort, foot: [x, y, z], turn }: LampStand, into: number[]) {
    const cos = Math.cos(turn) * 10, sin = Math.sin(turn) * 10
    for (let i = 0; i < MOST; i++) {
      const u = core.hero_lamp(sort, i, 0)
      if (Number.isNaN(u)) break
      const up = core.hero_lamp(sort, i, 1), w = core.hero_lamp(sort, i, 2)
      into.push(x + u * cos - w * sin, y + up * 10, z + u * sin + w * cos, core.hero_lamp(sort, i, 3))
    }
  }
  return {
    at,
    get builds() { return builds },
    get buildMs() { return buildMs },
    read(core, stands, nearby) {
      builds = buildMs = 0
      at.length = 0
      for (const stand of stands) collect(core, stand, at)
      const fixed = at.length, margin = 60
      let cx = Infinity, cz = Infinity, cursor = 0
      const rooms = new Map<number, number[]>()
      let pending: LampStand[] = [], wanted = new Set<number>()
      function retirePrevious() {
        if (rooms.size === 0) return
        at.length = fixed
        for (const [id, lamps] of rooms) {
          if (wanted.has(id)) at.push(...lamps)
          else rooms.delete(id)
        }
      }
      move = nearby && ((x, z) => {
        if (Math.hypot(x - cx, z - cz) >= margin) {
          cx = x
          cz = z
          // A fast drive may supersede a queue before it drains. Keep at
          // most the last two neighbourhoods even in continuous motion.
          if (cursor < pending.length) retirePrevious()
          const next = nearby(x, z, ROOM_REACH + margin)
          wanted = new Set(next.map(stand => stand.sort))
          pending = next.filter(stand => !rooms.has(stand.sort))
          cursor = 0
        }
        // Share two slots between room reads and fitting prefetch. Time only
        // cache misses, before the individual lamp component reads.
        for (let slot = 0; slot < 2; slot++) {
          const stand = pending[cursor]
          const start = performance.now()
          const built = core.bay_house_warm?.(stand?.sort ?? 0, x, z)
          if (built) { builds++; buildMs += performance.now() - start }
          if (!stand) {
            if (!built) break
            continue
          }
          const lamps: number[] = []
          collect(core, stand, lamps)
          rooms.set(stand.sort, lamps)
          at.push(...lamps)
          cursor++
        }
        // Keep the previous lamps until replacements arrive. Distance culling
        // below keeps them dark outside the actual room reach.
        if (cursor === pending.length && rooms.size > wanted.size) retirePrevious()
      })
    },
    lights(sink) {
      move?.(sink.eyeX, sink.eyeZ)
      const night = sink.dark <= 0.02 ? 0 : POWER * Math.min(1, sink.dark * 1.25)
      // A surveyed sash gives way to the room at 3 * weather.z (march-shade/finish.ts).
      const windows = Math.min(1, sink.dark * 3)
      for (let i = 0; i < at.length; i += 4) {
        const dx = at[i] - sink.eyeX, dz = at[i + 2] - sink.eyeZ
        if (Math.abs(dx) > REACH || Math.abs(dz) > REACH) continue
        if (at[i + 3] >= 2) {
          const high = at[i + 1] - sink.eyeY, off = Math.hypot(dx, high, dz)
          if (off > ROOM_REACH) continue
          const out = at[i + 3] >= 4, warm = at[i + 3] - (out ? 4 : 2), dark = night / POWER
          const home = warm > 0.55, over = home ? HOME_OVER : SHOP_OVER, under = home ? HOME_UNDER : SHOP_UNDER
          const within = (near: number, far: number) => Math.min(1, Math.max(0, (far - off) / (far - near)))
          const near = within(ROOM_NEAR, ROOM_FAR), level = Math.min(1, Math.max(0, 1 - Math.max(high - over, -high - under) / OFF))
          // Keep the walk-in and shop lighting on the ordinary lamp curve. Only occupied homes
          // seen from outside follow the windows. Give their light enough throw to reach the
          // return wall through the sash, without increasing peak radiance or crossing walls.
          const outside = home && !out ? 1 - near * level : 0
          const street = windows * outside
          const evening = out ? level * within(HERE_NEAR, HERE_FAR) : ROOM_NIGHT
          const day = level * (home ? within(HOME_NEAR, HOME_FAR) : near)
          const power = ROOM_POWER * (day * (1 - dark) + evening * dark * (1 - outside) + STREET_NIGHT * street)
          const half = ROOM_HALF + (STREET_HALF - ROOM_HALF) * street
          if (power <= 0) continue
          const [r, g, b] = COOL.map((c, k) => power * (c + (COSY[k] + (AMBER[k] - COSY[k]) * street - c) * warm))
          // (A lamp all round, told as a spot because only those can say that a wall stops them: through it a room lit the
          // tops of the mouldings outside, in dashes.)
          sink.addSpot(at[i], at[i + 1], at[i + 2], 0, -1, 0, r, g, b, ROOM_RANGE, half, -2, -1, 0, 1, 0.5, 40, LIGHT_EXTRA, true)
          continue
        }
        let power = night
        if (at[i + 3]) {
          const off = Math.hypot(dx, at[i + 1] - sink.eyeY, dz)
          power = Math.max(power, DAY_POWER * Math.min(1, (DAY_FAR - off) / (DAY_FAR - DAY_NEAR)))
        }
        if (power <= 0) continue
        sink.addPoint(at[i], at[i + 1], at[i + 2], WARM[0] * power, WARM[1] * power, WARM[2] * power, RANGE, HALF, 0.8, 60, LIGHT_EXTRA)
      }
    },
  }
}

/** The page's own. */
export const landmarkLamps = createLandmarkLamps()
