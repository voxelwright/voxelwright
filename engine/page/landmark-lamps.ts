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
import { houseIdsNear, houseStandAt, type HouseCore } from './whole-houses.ts'

interface LampCore {
  hero_lamp(sort: number, i: number, which: number): number
}

export type HouseLampCore = LampCore & HouseCore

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
const STREET_NIGHT = 3, HERE_NEAR = 60, HERE_FAR = 85
/** By day a home's lamps are lit only to somebody nearer than a shop's window is looked into from, cells. */
const HOME_NEAR = 70, HOME_FAR = 110
/** How far over and under somebody's eyes the lamps of their own floor hang, a shop's (to somebody lower down a hill) and a
 *  home's, and over how much more they fade. The next floor's are over 12 cells off, and those of the one below too. */
const SHOP_OVER = 20, SHOP_UNDER = 14, HOME_OVER = 8, HOME_UNDER = 10, OFF = 4
/** A hall's behind a tower's shop fronts: high up, seen through from pavement to pavement, and on from dusk. By day it is lit
 *  to somebody near enough to look in. */
const HALL_RANGE = 140, HALL_HALF = 50, HALL_NIGHT = 2.6, HALL_DAY = 1.1, HALL_REACH = 1200
/** The colour of a shop's strip light, and what a warm one is from it: within the room, and a home's from the street. */
const COOL = [1, 0.93, 0.8] as const, COSY = [1, 0.72, 0.42] as const, AMBER = [1, 0.6, 0.27] as const

/** Radius (world cells) for on-demand whole-house lamp streaming around the eye, and refresh move hysteresis. */
const HOUSE_LAMP_RADIUS = HALL_REACH + 250
const HOUSE_LAMP_MOVE = 200

/** A landmark: its foot's middle in world cells, and how its `u` is turned from east to south. */
export interface LampStand { readonly sort: number; readonly foot: readonly [number, number, number]; readonly turn: number }

export interface LandmarkLamps {
  /** Where each hangs, world cells, and whether under a roof (2 and up to 1 more: in a room, and how warm, and
   *  2 more yet: out of an evening; from 6: of a hall behind shop fronts): `[x, y, z, roofed, ...]`. */
  readonly at: readonly number[]
  /** Reads those of the landmarks that stand, in place of what it had: a page that lost its GPU reads them again. */
  read(core: LampCore, stands: readonly LampStand[]): void
  /** Enables eye-centered streaming of whole-house lamps from `core` (or clears when `null`) without building distant houses. */
  trackHouses(core: HouseLampCore | null): void
  lights(sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addPoint' | 'addSpot'>): void
}

function appendStandLamps(out: number[], core: LampCore, sort: number, x: number, y: number, z: number, turn: number): void {
  const cos = Math.cos(turn) * 10, sin = Math.sin(turn) * 10
  for (let i = 0; i < MOST; i++) {
    const u = core.hero_lamp(sort, i, 0), up = core.hero_lamp(sort, i, 1), w = core.hero_lamp(sort, i, 2)
    if (Number.isNaN(u)) break
    out.push(x + u * cos - w * sin, y + up * 10, z + u * sin + w * cos, core.hero_lamp(sort, i, 3))
  }
}

function emitLamps(
  buf: readonly number[],
  sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addPoint' | 'addSpot'>,
  night: number,
): void {
  const eyeX = sink.eyeX, eyeY = sink.eyeY, eyeZ = sink.eyeZ
  const isDay = night <= 0
  const boxReach = isDay ? DAY_FAR : REACH
  const roomReach = isDay ? ROOM_FAR : ROOM_REACH
  const roomReachSq = roomReach * roomReach
  const hallReach = isDay ? ROOM_FAR : HALL_REACH
  const hallReachSq = hallReach * hallReach
  const dayFarSq = DAY_FAR * DAY_FAR
  for (let i = 0; i < buf.length; i += 4) {
    const dx = buf[i] - eyeX
    if (dx > boxReach || dx < -boxReach) continue
    const dz = buf[i + 2] - eyeZ
    if (dz > boxReach || dz < -boxReach) continue
    const tag = buf[i + 3]
    if (tag >= 6) {
      const high = buf[i + 1] - eyeY
      const d2 = dx * dx + high * high + dz * dz
      if (d2 >= hallReachSq) continue
      const off = Math.sqrt(d2), warm = tag - 6, dark = night / POWER
      const fade = Math.min(1, Math.max(0, (HALL_REACH - off) / (HALL_REACH * 0.25)))
      const power = HALL_NIGHT * dark * fade + HALL_DAY * (1 - dark) * Math.min(1, Math.max(0, (ROOM_FAR - off) / (ROOM_FAR - ROOM_NEAR)))
      if (power <= 0) continue
      const r = power * (COOL[0] + (COSY[0] - COOL[0]) * warm)
      const g = power * (COOL[1] + (COSY[1] - COOL[1]) * warm)
      const b = power * (COOL[2] + (COSY[2] - COOL[2]) * warm)
      // Hall lamps sit between storefront glass (18) and neon signs (42), strictly below street lamps (65) (#3272).
      sink.addSpot(buf[i], buf[i + 1], buf[i + 2], 0, -1, 0, r, g, b, HALL_RANGE, HALL_HALF, -2, -1, 0, 1, 0.5, 24, LIGHT_EXTRA, true)
      continue
    }
    if (tag >= 2) {
      const high = buf[i + 1] - eyeY
      if (isDay && (high > SHOP_OVER + OFF || high < -(SHOP_UNDER + OFF))) continue
      const d2 = dx * dx + high * high + dz * dz
      if (d2 >= roomReachSq) continue
      const off = Math.sqrt(d2)
      const out = tag >= 4, warm = tag - (out ? 4 : 2), dark = night / POWER
      const home = warm > 0.55, over = home ? HOME_OVER : SHOP_OVER, under = home ? HOME_UNDER : SHOP_UNDER
      const within = (near: number, far: number) => Math.min(1, Math.max(0, (far - off) / (far - near)))
      const near = within(ROOM_NEAR, ROOM_FAR), level = Math.min(1, Math.max(0, 1 - Math.max(high - over, -high - under) / OFF))
      // How much a home's window is one of the street's: not to somebody on that floor.
      const street = home ? dark * (1 - near * level) : 0
      const evening = out ? level * within(HERE_NEAR, HERE_FAR) : ROOM_NIGHT + (STREET_NIGHT - ROOM_NIGHT) * street
      // (By day the rooms over the street are lit by it: only those on somebody's own floor need theirs.)
      const day = level * (home ? within(HOME_NEAR, HOME_FAR) : near)
      const power = ROOM_POWER * (day * (1 - dark) + evening * dark)
      if (power <= 0) continue
      const r = power * (COOL[0] + (COSY[0] + (AMBER[0] - COSY[0]) * street - COOL[0]) * warm)
      const g = power * (COOL[1] + (COSY[1] + (AMBER[1] - COSY[1]) * street - COOL[1]) * warm)
      const b = power * (COOL[2] + (COSY[2] + (AMBER[2] - COSY[2]) * street - COOL[2]) * warm)
      // (A lamp all round, told as a spot because only those can say that a wall stops them: through it a room lit the
      // tops of the mouldings outside, in dashes. Keep upstairs/off-floor rooms at low priority (6) so dense residential
      // blocks never starve street lamps (65) under tight lightsBudget caps, while rooms on the eye's own floor hold 28, #3272.)
      const priority = 6 + 22 * level * near
      sink.addSpot(buf[i], buf[i + 1], buf[i + 2], 0, -1, 0, r, g, b, ROOM_RANGE, ROOM_HALF, -2, -1, 0, 1, 0.5, priority, LIGHT_EXTRA, true)
      continue
    }
    let power = night
    if (tag) {
      const high = buf[i + 1] - eyeY
      const d2 = dx * dx + high * high + dz * dz
      if (d2 < dayFarSq) power = Math.max(power, DAY_POWER * Math.min(1, (DAY_FAR - Math.sqrt(d2)) / (DAY_FAR - DAY_NEAR)))
    }
    if (power <= 0) continue
    sink.addPoint(buf[i], buf[i + 1], buf[i + 2], WARM[0] * power, WARM[1] * power, WARM[2] * power, RANGE, HALF, 0.8, 60, LIGHT_EXTRA)
  }
}

export function createLandmarkLamps(): LandmarkLamps {
  const at: number[] = []
  const houseAt: number[] = []
  const nearIdsScratch: number[] = []
  let houseCore: HouseLampCore | null = null
  let lastEyeX = Number.NaN
  let lastEyeZ = Number.NaN
  return {
    at,
    read(core, stands) {
      at.length = 0
      for (const { sort, foot: [x, y, z], turn } of stands) {
        appendStandLamps(at, core, sort, x, y, z, turn)
      }
    },
    trackHouses(core) {
      houseCore = core
      houseAt.length = 0
      lastEyeX = Number.NaN
      lastEyeZ = Number.NaN
    },
    lights(sink) {
      if (houseCore) {
        if (Number.isNaN(lastEyeX) || Math.hypot(sink.eyeX - lastEyeX, sink.eyeZ - lastEyeZ) >= HOUSE_LAMP_MOVE) {
          lastEyeX = sink.eyeX
          lastEyeZ = sink.eyeZ
          houseAt.length = 0
          const ids = houseIdsNear(houseCore, sink.eyeX, sink.eyeZ, HOUSE_LAMP_RADIUS, nearIdsScratch)
          for (let k = 0; k < ids.length; k++) {
            const stand = houseStandAt(houseCore, ids[k])
            if (stand) appendStandLamps(houseAt, houseCore, stand.sort, stand.foot[0], stand.foot[1], stand.foot[2], stand.turn)
          }
        }
      }
      const night = sink.dark <= 0.02 ? 0 : POWER * Math.min(1, sink.dark * 1.25)
      if (at.length > 0) emitLamps(at, sink, night)
      if (houseAt.length > 0) emitLamps(houseAt, sink, night)
    },
  }
}

/** The page's own. */
export const landmarkLamps = createLandmarkLamps()
