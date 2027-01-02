// The sky a local realm is under (#450): its weather and its hour, changed smoothly. Asked for a weather or an hour,
// the march is moved towards it a frame at a time (`step`), never at once: rain comes over five seconds, a sky
// clouds over in six, and the sea's fog rolls in from the west over twelve, its front passing over the city.
//
// What sets the march itself at once (the R key, `engine.rain`, `engine.hour`, a realm's look) still does: what is
// asked here follows from where the march is, and a change made there is taken as the weather or hour now.
import type { Marcher } from './march.ts'
import type { SkyNow } from './world-sky.ts'

export type Weather = 'clear' | 'overcast' | 'fog' | 'rain'
export const WEATHERS: readonly Weather[] = ['clear', 'overcast', 'fog', 'rain']
/** What each weather is: how hard it rains, how overcast the sky is, how far the sea's fog is in. */
export const SKY: Record<Weather, { rain: number; cloud: number; fog: number }> = {
  clear: { rain: 0, cloud: 0, fog: 0 },
  overcast: { rain: 0, cloud: 1, fog: 0 },
  fog: { rain: 0, cloud: 0, fog: 1 },
  rain: { rain: 1, cloud: 1, fog: 0 },
}
/** Seconds each part takes to come or go, end to end. */
const TAKES = { rain: 5, cloud: 6, fog: 12 }
/** The hour nearest the light a realm with no hour of its own is lit by (main.ts `sunOf(null)`: the sun east and two fifths up). */
export const UNSET = 9
/** The hour whose sun is nearest a realm's own light (the SF landing's photograph, realm.json `air.sun`): where a glide from or home to that light goes (eggs.ts, modes.ts), and what the clock says while it is shown. */
export const OWN_HOUR = 13.45
/** The hour a clock the player reads is at: with none set, `OWN_HOUR` to the quarter hour, as the slider in Settings has it. */
export const clockHour = (hour: number | null | undefined): number => hour ?? Math.round(OWN_HOUR * 4) / 4
/** How far west of the eye the fog's front starts, and how far east of it it ends up (finest cells): 6 km each way. */
const REACH = 60_000

const held = new WeakSet<object>()
/** Keeps a march's sky from moving while something else lights it (showroom-light.ts), so what was on its way still is. */
export function holdWeather(march: object, on: boolean): void {
  if (on) held.add(march)
  else held.delete(march)
}

/** The marches that are under a shared world's sky (shared-sky.ts), and what it is now: nothing a visitor chooses moves those. */
const shared = new WeakMap<object, () => SkyNow>()
export function shareWeather(march: object, now: (() => SkyNow) | null): void {
  if (now) shared.set(march, now)
  else shared.delete(march)
}
/** The hour of the shared world this march is under the sky of, or null. */
export const sharedHour = (march: object): number | null => shared.get(march)?.().hour ?? null
/** Whether something else lights this march now (`holdWeather`). */
export const heldWeather = (march: object): boolean => held.has(march)

export interface Skies {
  /** Whether the sky is a shared world's: `set` and `glide` then do nothing. */
  readonly shared: boolean
  /** The weather asked for (or, after a change from outside, the one the march is nearest). */
  readonly weather: Weather
  /** Asks for a weather: the march goes over to it in the next seconds. */
  set(w: Weather): void
  /** The hour asked for (0 to 24), or null while the hour is the realm's unset one. */
  readonly hour: number | null
  /** Asks for an hour: the light goes round to it the short way, in a second or two. */
  glide(h: number): void
  /** Whether anything is still on its way. */
  readonly moving: boolean
  /** A frame: `dt` seconds since the last. */
  step(dt: number): void
}

/**
 * `hour` and `setHour` are the page's (main.ts): the hour the march is lit for, and what lights it for another.
 * `east` is where the eye is, east (finest cells), to start the fog's front west of it.
 */
export function skies(march: Marcher, hour: () => number | null, setHour: (h: number) => void, east: () => number): Skies {
  let weather: Weather = march.rain > 0 ? 'rain' : 'clear'
  const strengths = () => ({ rain: march.rain, cloud: march.cloud, fog: march.fog })
  // What this last saw on the march: anything else there was set from outside.
  const told = { ...strengths(), front: march.front, hour: hour() }
  // The sky it opens under stays as it was asked for: a light rain (`?rain=0.7`) is not on its way to a storm.
  let target = strengths(), wanted: number | null = null
  // How far the fog's front has come, 0 (6 km west of where the eye was) to 1 (6 km east), and where it began.
  let rolled = 1, from = 0
  const toward = (now: number, to: number, perSecond: number, dt: number) => (now < to ? Math.min(to, now + perSecond * dt) : Math.max(to, now - perSecond * dt))
  // Signed progress about the original eye. Travel at 150 m/s there, making up time farther out.
  // The cubic alone would reach 2700 m/s at the ends. The final factor keeps the peak below 1700.
  const path = (x: number) => 0.15 * x + 0.85 * x * x * x * (2 - x * x)
  const self: Skies = {
    get shared() { return shared.has(march) },
    get weather() { const s = shared.get(march)?.(); return s ? s.rain > 0.5 ? 'rain' : s.fog > 0.5 ? 'fog' : s.cloud > 0.5 ? 'overcast' : 'clear' : weather },
    set(w) {
      if (shared.has(march)) return
      weather = w
      target = { ...SKY[w] }
      // A choice follows any direct changes already made this frame.
      Object.assign(told, strengths())
      // Fog that comes in comes from the sea: its front starts west of the eye and rolls east over the city.
      if (w === 'fog' && march.fog === 0) { rolled = 0; from = east() - REACH; told.front = march.front = from }
    },
    get hour() { return shared.has(march) ? hour() : wanted ?? hour() },
    glide(h) { if (!shared.has(march)) wanted = ((h % 24) + 24) % 24 },
    get moving() { return !shared.has(march) && (wanted !== null || march.rain !== target.rain || march.cloud !== target.cloud || march.fog !== target.fog || rolled < 1) },
    step(dt) {
      if (held.has(march) || shared.has(march)) return
      dt = Math.min(dt, 0.1)
      // Set from outside (the R key, a realm's look, a check): that is the weather now, and the hour.
      if (march.rain !== told.rain || march.cloud !== told.cloud || march.fog !== told.fog) {
        target = strengths()
        weather = march.fog > 0.5 ? 'fog' : march.rain > 0.5 ? 'rain' : march.cloud > 0.5 ? 'overcast' : 'clear'
      }
      // Strengths can change under a moving bank. Only a new front takes over its path.
      if (march.front !== told.front) rolled = 1
      if (hour() !== told.hour) wanted = null
      // The weather, each part at its own pace.
      if (march.rain !== target.rain) march.rain = toward(march.rain, target.rain, 1 / TAKES.rain, dt)
      if (march.cloud !== target.cloud) march.cloud = toward(march.cloud, target.cloud, 1 / TAKES.cloud, dt)
      // Fog comes in thick behind its front (in two seconds the bank west of it is whole), and thins as it lifts.
      if (march.fog !== target.fog) march.fog = toward(march.fog, target.fog, march.fog < target.fog ? 0.5 : 2 / TAKES.fog, dt)
      if (march.fog === 0 && target.fog === 0) {
        rolled = 1
        march.front = 1e9
      } else if (rolled < 1) {
        rolled = Math.min(1, rolled + dt / TAKES.fog)
        march.front = rolled < 1 ? from + REACH * (1 + path(2 * rolled - 1)) : 1e9
      }
      // The hour, the short way round the clock: quickly at first and gently at the end, over about a second and a half.
      if (wanted !== null) {
        const now = hour() ?? UNSET
        let d = wanted - now
        if (d > 12) d -= 24
        if (d < -12) d += 24
        const next = Math.abs(d) < 0.01 ? wanted : now + d * Math.min(1, dt * 3.5) + Math.sign(d) * Math.min(Math.abs(d), dt * 0.4)
        setHour(next)
        if (next === wanted) wanted = null
      }
      Object.assign(told, { rain: march.rain, cloud: march.cloud, fog: march.fog, front: march.front, hour: hour() })
    },
  }
  return self
}

/** How much fog is in the Gate through a day whose sky is clear, by the hour: it comes in with the evening, lies there all night, and burns off to a tongue under the roadway by noon. */
const BY_HOUR: readonly (readonly [number, number])[] = [[0, 0.95], [5, 0.95], [8.5, 1], [10.5, 0.6], [12.5, 0.36], [15, 0.36], [17, 0.7], [19, 1], [24, 0.95]]

/** How much fog is in the Gate, 0 to 1 (1.5 when all the weather is fog: then the roadway is in it, and the towers stand out of it), at an hour (null: the realm's own light) and in a weather (0 to 1 each, as the march has it). */
export function gateFog(hour: number | null, weather: { readonly fog: number; readonly rain: number }): number {
  const h = (((Number.isFinite(hour) ? hour! : OWN_HOUR) % 24) + 24) % 24, i = BY_HOUR.findIndex(([at]) => at > h)
  const [h0, a] = BY_HOUR[i - 1], [h1, b] = BY_HOUR[i], t = (h - h0) / (h1 - h0), own = a + (b - a) * t * t * (3 - 2 * t)
  // (Rain washes most of it out of the air. The weather called fog is all there can be.)
  return Math.max(own * (1 - 0.8 * Math.min(1, weather.rain)), Math.min(1.5, weather.fog * 2))
}
