// The lamps a landmark hangs that light what is round them (`LIGHTS`, core/src/landmark_shapes.rs): along a pier, down a
// hall. Their cells only glow. Where each hangs is read from the core once, and the near ones are told to the local lights:
// by night as the city's street lamps are, and those under a roof by day too, to whoever is close enough to be in there, as
// the Broadway Tunnel's are (#2356).
//
// A building made whole from rules (#2580) has a lamp in every room. Those light a room, not a street, so they reach a few
// metres; by night a third of them are out, until somebody is in there.
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'

interface LampCore {
  hero_lamp(sort: number, i: number, which: number): number
}

interface HouseCore {
  whole_house(i: number, which: number): number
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
/** A room's lamp: how far it goes, where it is half, its strength, and how near somebody has to be for it to be lit by day
 *  or when it is one of those out by night, cells. */
const ROOM_RANGE = 62, ROOM_HALF = 21, ROOM_POWER = 1.5, ROOM_NEAR = 130, ROOM_FAR = 260, ROOM_REACH = 900
/** The colour of a shop's strip light, and what a warm one is from it. */
const COOL = [1, 0.95, 0.86] as const, COSY = [1, 0.77, 0.5] as const

/** A landmark: its foot's middle in world cells, and how its `u` is turned from east to south. */
export interface LampStand { readonly sort: number; readonly foot: readonly [number, number, number]; readonly turn: number }

export interface LandmarkLamps {
  /** Where each hangs, world cells, and whether under a roof (2 and up to 1 more: in a room, and how warm): `[x, y, z, roofed, ...]`. */
  readonly at: readonly number[]
  /** Reads those of the landmarks that stand, in place of what it had: a page that lost its GPU reads them again. */
  read(core: LampCore, stands: readonly LampStand[]): void
  lights(sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addPoint'>): void
}

/** The buildings made whole from rules, as stands: the core has them from the city's rules, no list of the page's does. */
export function houseStands(core: HouseCore): LampStand[] {
  const stands: LampStand[] = []
  for (let i = 0; !Number.isNaN(core.whole_house(i, 0)); i++) {
    const [sort, x, y, z, turn] = [0, 1, 2, 3, 4].map((k) => core.whole_house(i, k))
    stands.push({ sort, foot: [x, y, z], turn })
  }
  return stands
}

export function createLandmarkLamps(): LandmarkLamps {
  const at: number[] = []
  return {
    at,
    read(core, stands) {
      at.length = 0
      for (const { sort, foot: [x, y, z], turn } of stands) {
        const cos = Math.cos(turn) * 10, sin = Math.sin(turn) * 10
        for (let i = 0; i < MOST; i++) {
          const u = core.hero_lamp(sort, i, 0), up = core.hero_lamp(sort, i, 1), w = core.hero_lamp(sort, i, 2)
          if (Number.isNaN(u)) break
          at.push(x + u * cos - w * sin, y + up * 10, z + u * sin + w * cos, core.hero_lamp(sort, i, 3))
        }
      }
    },
    lights(sink) {
      const night = sink.dark <= 0.02 ? 0 : POWER * Math.min(1, sink.dark * 1.25)
      for (let i = 0; i < at.length; i += 4) {
        const dx = at[i] - sink.eyeX, dz = at[i + 2] - sink.eyeZ
        if (Math.abs(dx) > REACH || Math.abs(dz) > REACH) continue
        if (at[i + 3] >= 2) {
          const off = Math.hypot(dx, at[i + 1] - sink.eyeY, dz)
          if (off > ROOM_REACH) continue
          const warm = at[i + 3] - 2, near = Math.min(1, Math.max(0, (ROOM_FAR - off) / (ROOM_FAR - ROOM_NEAR)))
          const out = warm > 0.5 && (i / 4 * 7) % 3 === 0
          const power = ROOM_POWER * Math.max(near, out ? 0 : night / POWER)
          if (power <= 0) continue
          const [r, g, b] = COOL.map((c, k) => power * (c + (COSY[k] - c) * warm))
          sink.addPoint(at[i], at[i + 1], at[i + 2], r, g, b, ROOM_RANGE, ROOM_HALF, 0.5, 40, LIGHT_EXTRA)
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
