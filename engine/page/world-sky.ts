// The sky everyone in a shared world stands under (#2447): its hour and its weather, worked out by each page and by the
// world itself from the world's own clock and one small record, so nothing of it is streamed and nobody can see another
// one. The record is said once to whoever joins, and again when whoever keeps the server changes it.
//
//   day       a whole day takes `day` minutes (0: the hour stands still), and the night a third of them (`hourOf`)
//   weather   'auto' goes by a plan: SPELL minutes of one weather after another, each picked by the seed and its own
//             number, mostly clear; or one weather that stays
//   was       what was shown when the record was last changed: the sky comes round from there, for everyone alike
//
// Everything here is a function of (record, time) alone. A record comes from a server, which may be anybody's: `readSky`
// takes nothing that would put the sun, or a loop, somewhere it cannot be.
import { SKY, WEATHERS, type Weather } from './weather.ts'

export interface SkyWas { at: number; hour: number; rain: number; cloud: number; fog: number }
export interface SkyRecord {
  /** The world's time, ms, at which the hour was `hour`. */
  at: number
  hour: number
  /** Minutes a whole day takes; 0: the hour stands still. */
  day: number
  /** The world's time, ms, the weather's plan is counted from, and what it is picked by. */
  since: number
  seed: number
  weather: 'auto' | Weather
  was?: SkyWas
}
export interface SkyNow { hour: number; rain: number; cloud: number; fog: number }

/** A new world's: morning, a day in 48 minutes. */
export const DAY_MINUTES = 48, MORNING = 8
/** The fewest and the most minutes a day may take: the shadows cannot keep up with a quicker one, and a month. */
export const DAY_LEAST = 5, DAY_MOST = 43_200
/** The hours the light is between: the sun is up, or near enough that the sky is not dark (main/atmosphere.ts `sunlight`). Two thirds of a day's minutes go by between them. */
const DAWN = 5.6, DUSK = 18.4, LIGHT = 2 / 3
/** A spell of weather lasts this long, and the next comes over this long at its start, ms. */
export const SPELL = 6 * 60_000, COMES = 100_000
/** How long the sky takes to come round to a changed record, ms. */
export const TURNS = 10_000
const TEN_YEARS = 10 * 365.25 * 86_400_000

const wrap = (h: number) => ((h % 24) + 24) % 24
const smooth = (t: number) => { const k = Math.max(0, Math.min(1, t)); return k * k * (3 - 2 * k) }
const mix = (a: number, b: number, k: number) => a + (b - a) * k

/** How much of a day has gone by at an hour, 0 to 1 from dawn. */
export function shareOf(hour: number): number {
  const h = wrap(hour - DAWN), light = DUSK - DAWN
  return h < light ? (h / light) * LIGHT : LIGHT + ((h - light) / (24 - light)) * (1 - LIGHT)
}
/** The hour at a share of the day: goes on through the night half as long again as fast. */
export function hourOf(share: number): number {
  const s = ((share % 1) + 1) % 1, light = DUSK - DAWN
  return wrap(DAWN + (s < LIGHT ? (s / LIGHT) * light : light + ((s - LIGHT) / (1 - LIGHT)) * (24 - light)))
}
const hourAt = (r: SkyRecord, now: number) => (r.day > 0 ? hourOf(shareOf(r.hour) + (now - r.at) / (r.day * 60_000)) : r.hour)

/** A number from 0 to 1 out of a seed and a spell's number. */
function chance(seed: number, n: number): number {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(n | 0, 0xc2b2ae35)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 13), 0x297a2d39)
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32
}
const picked = (seed: number, n: number): Weather => { const c = chance(seed, n); return c < 0.64 ? 'clear' : c < 0.76 ? 'overcast' : c < 0.89 ? 'fog' : 'rain' }
/** The weather of a plan's `n`th spell: a new world's first is clear, and it never rains two in a row. */
export function spell(seed: number, n: number): Weather {
  if (n <= 0) return 'clear'
  const w = picked(seed, n)
  return w === 'rain' && picked(seed, n - 1) === 'rain' ? 'overcast' : w
}
function weatherAt(r: SkyRecord, now: number): Omit<SkyNow, 'hour'> {
  if (r.weather !== 'auto') return SKY[r.weather]
  const n = Math.floor((now - r.since) / SPELL), k = smooth((now - r.since - n * SPELL) / COMES)
  const a = SKY[spell(r.seed, n - 1)], b = SKY[spell(r.seed, n)]
  return { rain: mix(a.rain, b.rain, k), cloud: mix(a.cloud, b.cloud, k), fog: mix(a.fog, b.fog, k) }
}

/** The sky at a time of the world's clock, ms. */
export function skyAt(r: SkyRecord, now: number): SkyNow {
  const hour = hourAt(r, now), w = weatherAt(r, now), was = r.was, k = was ? smooth((now - was.at) / TURNS) : 1
  if (!was || k >= 1) return { hour, rain: w.rain, cloud: w.cloud, fog: w.fog }
  // How far the hour had to go when it was changed, the short way round, is taken off as it comes round: the day goes on meanwhile.
  let apart = hourAt(r, was.at) - was.hour
  if (apart > 12) apart -= 24
  if (apart < -12) apart += 24
  return { hour: wrap(hour - apart * (1 - k)), rain: mix(was.rain, w.rain, k), cloud: mix(was.cloud, w.cloud, k), fog: mix(was.fog, w.fog, k) }
}

const within = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && v >= lo && v <= hi
/** What a server says its sky is, if it is one a page may go by; else null, and the world has no sky of its own. Only what is known is kept. */
export function readSky(v: unknown, now = Date.now()): SkyRecord | null {
  if (!v || typeof v !== 'object') return null
  const r = v as Record<string, unknown>, lo = now - TEN_YEARS, hi = now + TEN_YEARS
  if (!within(r.at, lo, hi) || !within(r.hour, 0, 24) || !within(r.day, 0, DAY_MOST) || (r.day > 0 && r.day < DAY_LEAST) || !within(r.since, lo, hi) || !Number.isInteger(r.seed) || !within(r.seed, 0, 2 ** 32 - 1)) return null
  if (r.weather !== 'auto' && !WEATHERS.includes(r.weather as Weather)) return null
  const out: SkyRecord = { at: r.at, hour: r.hour, day: r.day, since: r.since, seed: r.seed, weather: r.weather as SkyRecord['weather'] }
  const w = r.was as Record<string, unknown> | undefined
  if (w && typeof w === 'object' && within(w.at, lo, hi) && within(w.hour, 0, 24) && within(w.rain, 0, 1) && within(w.cloud, 0, 1) && within(w.fog, 0, 1)) out.was = { at: w.at, hour: w.hour, rain: w.rain, cloud: w.cloud, fog: w.fog }
  return out
}

/** What may be asked of a server's sky: the hour, how many minutes its day takes, its weather. */
export interface SkyAsk { hour?: number; day?: number; weather?: SkyRecord['weather'] }
/** An ask, read: what of it there is, or what is wrong with it. */
export function readSkyAsk(v: unknown): SkyAsk | string {
  if (!v || typeof v !== 'object') return 'a sky is any of hour, day and weather'
  const { hour, day, weather } = v as Record<string, unknown>, out: SkyAsk = {}
  if (hour !== undefined) { if (!within(hour, 0, 24)) return 'an hour is 0 to 24'; out.hour = hour }
  if (day !== undefined) { if (day !== 0 && !within(day, DAY_LEAST, DAY_MOST)) return `a day takes ${DAY_LEAST} to ${DAY_MOST} minutes, or 0 for an hour that stands still`; out.day = day as number }
  if (weather !== undefined) { if (weather !== 'auto' && !WEATHERS.includes(weather as Weather)) return `the weather is auto, ${WEATHERS.join(', ')}`; out.weather = weather as SkyRecord['weather'] }
  return Object.keys(out).length ? out : 'a sky is any of hour, day and weather'
}
export const newSky = (now: number, seed: number): SkyRecord => ({ at: now, hour: MORNING, day: DAY_MINUTES, since: now, seed: seed >>> 0, weather: 'auto' })
/** A record after an ask. What was shown is where the sky comes round from; `at` once, nobody having seen it yet. */
export function askedSky(r: SkyRecord, ask: SkyAsk, now: number, at = false): SkyRecord {
  const was = skyAt(r, now)
  return { at: now, hour: ask.hour ?? hourAt(r, now), day: ask.day ?? r.day, since: r.since, seed: r.seed, weather: ask.weather ?? r.weather, ...(at ? {} : { was: { at: now, ...was } }) }
}
/** A record a server last looked at at `seen`, taken up again: the time it was away is no time in the world. */
export function resumedSky(r: SkyRecord, seen: number, now: number): SkyRecord {
  const { was: _, ...rest } = r, gone = now - seen
  return { ...rest, at: r.at + gone, since: r.since + gone }
}
