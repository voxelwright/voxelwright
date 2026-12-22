// The lamps a landmark hangs that light what is round them (`LIGHTS`, core/src/landmark_shapes.rs): along a pier, down a
// hall. Their cells only glow. Where each hangs is read from the core once, and the near ones are told to the local lights:
// by night as the city's street lamps are, and those under a roof by day too, to whoever is close enough to be in there, as
// the Broadway Tunnel's are (#2356).
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'

interface LampCore {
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

/** A landmark: its foot's middle in world cells, and how its `u` is turned from east to south. */
export interface LampStand { readonly sort: number; readonly foot: readonly [number, number, number]; readonly turn: number }

export interface LandmarkLamps {
  /** Where each hangs, world cells, and whether under a roof: `[x, y, z, roofed, ...]`. */
  readonly at: readonly number[]
  /** Reads those of the landmarks that stand, in place of what it had: a page that lost its GPU reads them again. */
  read(core: LampCore, stands: readonly LampStand[]): void
  lights(sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addPoint'>): void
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
