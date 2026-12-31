// Time-of-day lighting, sun/moon/sky transitions, local-realm mood easing, and night landmarks (#264, #407, #450, #524).
import type { Heavens } from '../sky-api.ts'
import { heroes as landmarksOf, ON as BAY_ON, place as placeOf, type Landmark } from '../bay.ts'
import { LOCAL, type Local } from '../local.ts'
import { WHOLE_MOON, type Marcher, type Moon } from '../march.ts'
import { landmarkLamps } from '../landmark-lamps.ts'
import { spanOf } from '../march/span.ts'
import { spanLightsOf } from '../march/span-light.ts'
import type { Core } from './types.ts'

export interface SunState {
  sun: [number, number, number]
  rawSun: [number, number, number]
  day: number
  low: number
}

export interface ShownLight {
  sun: readonly [number, number, number]
  rawSun: readonly [number, number, number]
  day: number
  low: number
  direct: number
}

export interface OwnLook {
  hour: number | null
  rain: number
}

export interface RealmLook {
  grade: [number, number] | null
  tint: [number, number, number]
}

export interface MoodInput {
  grade?: readonly [number, number] | null
  tint?: readonly [number, number, number] | null
}

export interface LightTarget {
  light(sun: readonly number[], day: number): void
}

export interface DirectLightTarget {
  light(sun: readonly number[], day: number, direct?: number): void
}

export interface AtmosphereDeps {
  march: Pick<Marcher, 'light' | 'liveSun' | 'sunFollows' | 'moon' | 'beacons' | 'span' | 'air' | 'rain'>
  core: Pick<Core, 'hero_night' | 'hero_reach' | 'hero_line' | 'hero_mark' | 'hero_light' | 'hero_lamp' | 'whole_house'>
    & Partial<Pick<Core, 'memory' | 'whole_house_count' | 'houses_near' | 'houses_near_ptr'>>
  query: Pick<URLSearchParams, 'get' | 'has'>
  resetTaa: () => void
  stageWorkbench: boolean
  local?: Local | null
  bayOn?: boolean
  landmarks?: () => Promise<Landmark[]>
  place?: (lat: number, lon: number) => { frame: string; x: number; z: number }
  getSmoke?: () => LightTarget | null
  getDebris?: () => DirectLightTarget | null
  getWater?: () => LightTarget | null
  getCarWheels?: () => DirectLightTarget | null
  getGrass?: () => LightTarget | null
  getRubble?: () => DirectLightTarget | null
}

export interface Atmosphere {
  readonly shown: ShownLight
  readonly ownLook: OwnLook
  readonly realmLook: RealmLook
  readonly grade: readonly [number, number]
  readonly hour: number | null
  /** In a shared world, the hour the town's residents are out by; null when the world is the page's own. */
  worldHour: (() => number) | null
  sunlight(at: readonly number[]): SunState
  sunOf(h: number | null): SunState
  lightBy(
    sun: readonly [number, number, number],
    day: number,
    low: number,
    moon?: Moon,
    own?: readonly [number, number],
    rawSun?: readonly [number, number, number],
  ): void
  setHour(h: number | null): void
  /** The hour of a day that goes on by itself (shared-sky.ts), as often as it is asked: the light follows, and nothing that is kept from frame to frame is let go for it. */
  follow(h: number): void
  /** The time the clouds, the rain and the fog are drawn at (s, for a frame's `now`), where a shared world says it; else null, and they go by the page's. */
  airTime: ((now: number) => number) | null
  setSunAngles(azimuthDeg: number, elevationDeg: number): void
  setSky(h: number, sky: Heavens, ease?: number): boolean
  ownLight(): void
  easeMood(dt: number, own?: readonly [number, number]): void
  setMood(m: MoodInput | null): void
  setRealmLook(look: { grade?: readonly [number, number] | null; tint?: readonly [number, number, number] | null } | null | undefined): void
  /** Re-reads whole-house interior/exterior lights from the core after an in-place rules reload. */
  refreshLandmarkLamps(): void
}

const smoothstep = (lo: number, hi: number, v: number): number => {
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)))
  return t * t * (3 - 2 * t)
}

/**
 * By the sun wherever it is (towards it, a unit direction): how much of the day it is, how low it is, and where
 * the light comes from: by day the sun, never from under the ground; by night the moon, from a fixed place.
 */
export function sunlight(at: readonly number[]): SunState {
  const len = Math.hypot(at[0], at[1], at[2]) || 1
  const rawSun: [number, number, number] = [at[0] / len, at[1] / len, at[2] / len]
  const day = smoothstep(-0.1, 0.1, rawSun[1])
  const low = 1 - smoothstep(0.02, 0.5, rawSun[1])
  const sun: [number, number, number] = day === 0 ? [0.45, 0.7, -0.55] : [rawSun[0], Math.max(rawSun[1], 0.06), rawSun[2]]
  return { sun, rawSun, day, low }
}

/** How much of the sun's own light is left as it nears the horizon: the march holds its direction at y >= 0.06 (#407). */
export function directOf(y: number): number {
  const t = Math.max(0, Math.min(1, y / 0.06))
  return t * t * (3 - 2 * t)
}

/** Moon state for twilight and night: no disc or light while any day is left, fading in smoothly over rawSun.y -0.10..-0.18 (#407). */
export function moonFor(day: number, rawSunY: number, moon: Moon = WHOLE_MOON): Moon {
  const nightT = Math.max(0, Math.min(1, (-rawSunY - 0.1) / 0.08))
  const moonFade = day > 0 ? 0 : nightT * nightT * (3 - 2 * nightT)
  if (day > 0 || moonFade === 0) return { sun: moon.sun, disc: -1, light: 0, fade: 0 }
  return moonFade < 1 ? { sun: moon.sun, disc: moon.disc, light: moon.light * moonFade, fade: moonFade } : moon
}

/** Where the light comes from at an hour, how much of the day it is and how low the sun: null is the sun where it always stood. */
export function sunOf(h: number | null): SunState {
  if (h === null) {
    const s: [number, number, number] = [0.52, 0.62, 0.59]
    const l = Math.hypot(s[0], s[1], s[2]) || 1
    return { sun: s, rawSun: [s[0] / l, s[1] / l, s[2] / l], day: 1, low: 0 }
  }
  // From the east at six over the south to the sea in the west at eighteen.
  const a = ((((h % 24) + 24) % 24 - 6) / 12) * Math.PI
  const ca = Math.cos(a)
  const sa = Math.sin(a)
  return sunlight([ca * 0.8 + sa * -0.27, sa * 0.9, ca * 0.6 + sa * 0.36])
}

/** The hour the page opens at: the address's, else the realm's own, else none (the sun where it always stood). */
const openingHour = (query: Pick<URLSearchParams, 'get' | 'has'>, own: { hour?: number | null } | undefined): number | null => (query.has('hour') ? Number(query.get('hour')) : own?.hour ?? null)

/**
 * Lights the march for the opening before anything else is made. Which shaders the loader waits for goes by the light they are
 * asked in (`shadeCanWait`), and they are asked for before there is an atmosphere: asked by day for a night opening, the lamps
 * came half a minute after the street did (#2591).
 */
export function lightOpening(march: Pick<Marcher, 'light' | 'rain'>, query: Pick<URLSearchParams, 'get' | 'has'>, own: { hour?: number | null; rain?: number } | undefined = LOCAL?.look): void {
  const { sun, rawSun, day, low } = sunOf(openingHour(query, own))
  march.light(sun, day, low, directOf(rawSun[1]))
  march.rain = Number(query.get('rain') ?? own?.rain ?? 0)
}

/**
 * Owns time-of-day sun/moon lighting, San Francisco real-sky transitions, local-realm air/look defaults,
 * egg mood easing, and night landmark beacon loading.
 */
export function createAtmosphere(deps: AtmosphereDeps): Atmosphere {
  const { march, core, query, resetTaa, stageWorkbench } = deps
  const local = deps.local !== undefined ? deps.local : LOCAL
  const bayOn = deps.bayOn !== undefined ? deps.bayOn : BAY_ON
  const loadLandmarks = deps.landmarks ?? landmarksOf
  const placeAt = deps.place ?? placeOf

  // Unasked, the sun stands where it always has. `?hour=18.4` or the [ and ] keys set the time of day: the sun goes
  // from the east at six over the south to the sea in the west at eighteen, and the moon lights the night.
  let hour: number | null = null
  /** How much colour and how much contrast the last pass gives the picture (glow.ts): the day's, until an hour is set. */
  const grade: [number, number] = [0.9, 0.1]
  /** Lights everything from `sun` (towards it): the march, its moon, and what is drawn beside it; the grade the hour's unless told. */
  const shown: ShownLight = {
    sun: [0.52, 0.62, 0.59],
    rawSun: [0.5197, 0.6197, 0.5897],
    day: 1,
    low: 0,
    direct: 1,
  }

  const lightBy = (
    sun: readonly [number, number, number],
    day: number,
    low: number,
    moon: Moon = WHOLE_MOON,
    own?: readonly [number, number],
    rawSun?: readonly [number, number, number],
  ) => {
    const rsLen = rawSun ? (Math.hypot(rawSun[0], rawSun[1], rawSun[2]) || 1) : (Math.hypot(sun[0], sun[1], sun[2]) || 1)
    const rs: [number, number, number] = rawSun
      ? [rawSun[0] / rsLen, rawSun[1] / rsLen, rawSun[2] / rsLen]
      : [sun[0] / rsLen, sun[1] / rsLen, sun[2] / rsLen]
    // One sun (#407): the march holds the sun's direction at y >= 0.06 for its shadow maps, so the sun's own light fades
    // to nothing as the sky's sun goes from 0.06 to the horizon (`direct`), while `day` (the sky, exposure, stars, lamps)
    // keeps its own pace through twilight. The moon lights along the same one direction, so it has none while any of
    // the day is left, and comes in once the day is gone (rawSun.y -0.10 to -0.18).
    const direct = directOf(rs[1])
    const effMoon = moonFor(day, rs[1], moon)
    shown.sun = sun
    shown.rawSun = rs
    shown.day = day
    shown.low = low
    shown.direct = direct
    march.light(sun, day, low, direct)
    march.moon = effMoon
    // Plaster & Chrome (#2648): neutral saturation (1.00) and gentle contrast (0.16) so shadows stay open and materials read truthfully across all hours.
    grade[0] = own ? own[0] : 1.00
    grade[1] = own ? own[1] : 0.16
    deps.getSmoke?.()?.light(sun, day)
    deps.getDebris?.()?.light(sun, day, direct)
    deps.getWater?.()?.light(sun, day)
    deps.getCarWheels?.()?.light(sun, day, direct)
    deps.getGrass?.()?.light(sun, day)
    deps.getRubble?.()?.light(sun, day)
  }

  const setHour = (h: number | null) => {
    const next = h === null ? null : ((h % 24) + 24) % 24
    if (next !== hour) resetTaa()
    hour = next
    const { sun, rawSun, day, low } = sunOf(hour)
    march.liveSun = false
    lightBy(sun, day, low, WHOLE_MOON, undefined, rawSun)
  }

  const follow = (h: number) => {
    const next = ((h % 24) + 24) % 24
    // The hour set, or the page back from a sleep: a cut, like any other.
    const far = hour === null ? 24 : Math.abs(next - hour)
    if (Math.min(far, 24 - far) > 0.5) resetTaa()
    hour = next
    const { sun, rawSun, day, low } = sunOf(hour)
    march.liveSun = false
    march.sunFollows = true
    lightBy(sun, day, low, WHOLE_MOON, undefined, rawSun)
    march.sunFollows = false
  }

  const setSunAngles = (azimuthDeg: number, elevationDeg: number) => {
    const az = (azimuthDeg * Math.PI) / 180
    const el = (Math.max(-35, Math.min(89, elevationDeg)) * Math.PI) / 180
    const ce = Math.cos(el)
    const lit = sunlight([ce * Math.sin(az), Math.sin(el), ce * Math.cos(az)])
    hour = null
    resetTaa()
    march.liveSun = false
    lightBy(lit.sun, lit.day, lit.low, WHOLE_MOON, undefined, lit.rawSun)
  }

  /**
   * Lights the page as a real sky is (#524, sky-api.ts: San Francisco's now): the hour its clocks say, its sun where it
   * stands, and by night its moon where it stands and as much of it lit as is. A moon down leaves the night's own
   * light from its fixed place, dimmer, and no disc; a moon up but thin gives less light than a full one.
   *
   * `ease`: how far of the way from the light as it is now to that sky's (1: all of it). Called again each frame, the
   * light comes round to it instead of jumping (a mode chosen, the moon taking over from the sun at dusk). Says
   * whether it is there.
   */
  const setSky = (h: number, sky: Heavens, ease = 1): boolean => {
    hour = ((h % 24) + 24) % 24
    const lit = sunlight(sky.sun)
    const byMoon = lit.day === 0 && sky.moon[1] > 0.06
    const to = byMoon ? { sun: sky.moon, rawSun: lit.rawSun, day: 0, low: 1 } : lit
    const toLen = Math.hypot(to.sun[0], to.sun[1], to.sun[2]) || 1
    const tw0 = to.sun[0] / toLen
    const tw1 = to.sun[1] / toLen
    const tw2 = to.sun[2] / toLen
    // A short way (a minute's move) at once, a long way eased.
    const apart = Math.hypot(shown.sun[0] - tw0, shown.sun[1] - tw1, shown.sun[2] - tw2)
      + Math.abs(shown.day - to.day) + Math.abs(shown.low - to.low)
    const k = apart < 0.02 ? 1 : Math.max(0, Math.min(1, ease))
    const d0 = shown.sun[0] + (tw0 - shown.sun[0]) * k
    const d1 = shown.sun[1] + (tw1 - shown.sun[1]) * k
    const d2 = shown.sun[2] + (tw2 - shown.sun[2]) * k
    const length = Math.hypot(d0, d1, d2) || 1
    const sun: [number, number, number] = [d0 / length, d1 / length, d2 / length]
    const r0 = shown.rawSun[0] + (to.rawSun[0] - shown.rawSun[0]) * k
    const r1 = shown.rawSun[1] + (to.rawSun[1] - shown.rawSun[1]) * k
    const r2 = shown.rawSun[2] + (to.rawSun[2] - shown.rawSun[2]) * k
    const rLen = Math.hypot(r0, r1, r2) || 1
    const rawSun: [number, number, number] = [r0 / rLen, r1 / rLen, r2 / rLen]
    const day = shown.day + (to.day - shown.day) * k
    const low = shown.low + (to.low - shown.low) * k
    const off = Math.hypot(sun[0] - tw0, sun[1] - tw1, sun[2] - tw2)
    // The moon's disc is drawn where the light comes from: shown once the light is the moon's, not sliding there.
    if (k === 1 && apart > 0.05) resetTaa()
    march.liveSun = true
    lightBy(
      sun,
      day,
      low,
      byMoon && off < 0.01
        ? { sun: sky.sun, disc: 1, light: 0.55 + 0.45 * sky.lit }
        : { sun: sky.sun, disc: -1, light: byMoon ? 0.55 + 0.45 * sky.lit : 0.55 },
      undefined,
      rawSun,
    )
    return off < 0.003 && Math.abs(day - to.day) < 0.002 && Math.abs(low - to.low) < 0.002
  }

  /** The realm's own light (#450): the sun and grade of the afternoon it is seen in, the hour unset (the eggs give it back, eggs.ts). */
  const ownLight = () => {
    resetTaa()
    if (!local?.air?.sun) return setHour(null)
    hour = null
    march.liveSun = false
    lightBy(local.air.sun, 1, 0, WHOLE_MOON, local.air.grade ? [local.air.grade[0], local.air.grade[1]] : grade, local.air.sun)
  }

  // The landmarks as the night knows them (#450, heroes.rs `night`): where each stands, and its rule's numbers from the core.
  let cachedStands: { sort: number; foot: readonly [number, number, number]; turn: number }[] = []
  const refreshLandmarkLamps = () => {
    if (!bayOn) return
    const off = query.get('heroes') === '0'
    landmarkLamps.read(core, off ? [] : cachedStands)
    landmarkLamps.trackHouses(off ? null : core)
  }
  if (bayOn) {
    void loadLandmarks().then((list) => {
      march.beacons = list.flatMap((h) => {
        const night = Array.from({ length: 12 }, (_, i) => core.hero_night(h.sort, i))
        const box = Array.from({ length: 6 }, (_, i) => core.hero_reach(h.sort, i))
        const at = placeAt(h.at[0], h.at[1])
        return night.some(Number.isNaN)
          ? []
          : [{ at: [at.x, h.foot * 10, at.z] as const, night, reach: Math.hypot(Math.max(-box[0], box[3]), Math.max(-box[2], box[5])) }]
      })
      // The bridge whose roadway the core has the line of (span.ts, #2325), and its lights by night (span-light.ts). One: the city has no second.
      const stands = list.map((h) => {
        const at = placeAt(h.at[0], h.at[1]), toward = placeAt(h.toward[0], h.toward[1])
        return { sort: h.sort, foot: [at.x, h.foot * 10, at.z] as const, turn: Math.atan2(toward.z - at.z, toward.x - at.x) }
      })
      cachedStands = stands
      for (const { sort, foot, turn } of stands) march.span ??= spanOf(core, sort, foot, turn, spanLightsOf(core, sort))
      // (`?heroes=0` leaves the landmarks out of the world, prepare.ts.)
      refreshLandmarkLamps()
    }).catch((e: unknown) => {
      console.warn('night landmarks failed:', e)
    })
  }

  // A local realm's own air (#450): its haze, cloud and sky, and the sun and grade of the afternoon it is seen in, until an hour is set.
  if (local?.air) {
    march.air = {
      haze: Number(query.get('haze') ?? local.air.haze ?? 1),
      clouds: Number(query.get('clouds') ?? local.air.clouds ?? 1),
      sky: local.air.sky,
    }
    if (local.air.sun && !query.has('hour') && local.look?.hour === undefined) ownLight()
  }
  const opening = openingHour(query, local?.look)
  if (opening !== null) setHour(opening)
  else if (stageWorkbench) setHour(12.5)

  // `?rain=1` or the R key: rain.
  march.rain = Number(query.get('rain') ?? local?.look?.rain ?? 0)

  // A realm's own look (#264, realms.ts): its hour and rain are set as the keys would set them; its grade stands in
  // place of the hour's and its tint multiplies the finished picture (glow.ts), until the page is in another realm.
  const ownLook: OwnLook = { hour, rain: march.rain }
  const realmLook: RealmLook = { grade: null, tint: [1, 1, 1] }
  const moodGradeBuf: [number, number] = [0, 0]
  const realmGradeBuf: [number, number] = [0, 0]
  const moodOfBuf: { grade: [number, number] | null; tint: [number, number, number] } = { grade: null, tint: [1, 1, 1] }
  const moodOfGradeBuf: [number, number] = [0, 0]

  /**
   * An egg's mood (eggs.ts): a grade and a tint that come over the picture, not at once. The hour an egg goes to is
   * glided to in about a second, and its mood set in one frame was a night's green laid over a day's sky: a frame or
   * two washed pale green (#450). It comes over two seconds, the first half of one held back for the dark, and goes in half of one, before the day is back.
   */
  const mood: { of: { grade: [number, number] | null; tint: [number, number, number] } | null; on: boolean; t: number } = {
    of: null,
    on: false,
    t: 0,
  }

  const easeMood = (dt: number, own: readonly [number, number] = grade) => {
    if (!mood.of) return
    mood.t = mood.on ? Math.min(1, mood.t + dt / 2) : Math.max(0, mood.t - dt / 0.5)
    const k = Math.max(0, Math.min(1, (mood.t - 0.25) / 0.75))
    const mix = k * k * (3 - 2 * k)
    const of = mood.of
    realmLook.tint[0] = 1 + (of.tint[0] - 1) * mix
    realmLook.tint[1] = 1 + (of.tint[1] - 1) * mix
    realmLook.tint[2] = 1 + (of.tint[2] - 1) * mix
    if (of.grade && mix > 0) {
      moodGradeBuf[0] = own[0] + (of.grade[0] - own[0]) * mix
      moodGradeBuf[1] = own[1] + (of.grade[1] - own[1]) * mix
      realmLook.grade = moodGradeBuf
    } else {
      realmLook.grade = null
    }
    if (!mood.on && mood.t === 0) mood.of = null
  }

  const setMood = (m: MoodInput | null) => {
    if (m) {
      if (m.grade) {
        moodOfGradeBuf[0] = m.grade[0]
        moodOfGradeBuf[1] = m.grade[1]
        moodOfBuf.grade = moodOfGradeBuf
      } else {
        moodOfBuf.grade = null
      }
      moodOfBuf.tint[0] = m.tint ? m.tint[0] : 1
      moodOfBuf.tint[1] = m.tint ? m.tint[1] : 1
      moodOfBuf.tint[2] = m.tint ? m.tint[2] : 1
      mood.of = moodOfBuf
    }
    mood.on = !!m
  }

  const setRealmLook = (look: { grade?: readonly [number, number] | null; tint?: readonly [number, number, number] | null } | null | undefined) => {
    if (look?.grade) {
      realmGradeBuf[0] = look.grade[0]
      realmGradeBuf[1] = look.grade[1]
      realmLook.grade = realmGradeBuf
    } else {
      realmLook.grade = null
    }
    realmLook.tint[0] = look?.tint ? look.tint[0] : 1
    realmLook.tint[1] = look?.tint ? look.tint[1] : 1
    realmLook.tint[2] = look?.tint ? look.tint[2] : 1
  }

  return {
    shown,
    ownLook,
    realmLook,
    grade,
    get hour() { return hour },
    worldHour: null,
    sunlight,
    sunOf,
    lightBy,
    setHour,
    follow,
    airTime: null,
    setSunAngles,
    setSky,
    ownLight,
    easeMood,
    setMood,
    setRealmLook,
    refreshLandmarkLamps,
  }
}
