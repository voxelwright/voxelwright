// The loader's postcards (page/loading.html): the game at its best, each a moment staged and taken in the engine itself,
// for the loader to pan slowly across and dissolve boldly one into the next. A card is a low camera on a real street, a
// car (or four) from the showroom, a landmark where the street ends, and one thing the engine does well: tyre smoke, wet
// roads at night, a wall coming apart, the city going about its evening.
//
//   npm --prefix engine run postcards [-- --only <id,id>] [--peek DIR] [--keep DIR] [--no-build] [--dist DIR] [--quality 80]
//
// Run it when a car, the sky, the light or a street has changed: it takes the same shots again. The cars, their marks,
// the cars at the kerb, the weather, the clouds, the passers-by and the instant are all written down or counted, so
// that what differs between two takes is what changed in the game. `dist-sf-postcards/sheet.png` shows each card
// before, after, and the difference between them five times over, a row a card: look at it before committing.
//
// Nothing is painted in afterwards. A sliding car is driven: it is set down, pushed off and steered by the player's own
// keys, and the world is stopped (`engine.tempo.rate = 0`) at the instant it is where the card wants it, its smoke, the
// skid under it, its flames and what it broke all the simulation's own. Where it ends is found by driving it: a slide
// is measured and begun again as far back as it went, in a city nothing has been knocked over in yet, until it lands on
// its mark. Where it was begun is kept (sf/loaders/marks.json), so the next take lands at the first go; a car that
// handles differently by then still ends up where the card has it, a few goes later.
//
// Each card has a page of its own, so that nothing an earlier one broke or left loaded tells in it, and the page runs on
// a clock of its own while it is taken (takeClock): a sixtieth of a second a frame, however long the frame and its
// physics took, set to the card's own minute before it is staged and again before each picture. Its dice are thrown
// from the card's own seed.
//
// The street is staged and driven in a small window, and the window is made the card's size once the world has stopped.
//
// The stopped world is taken twice, wide and upright, each with a camera of its own (a phone would see a thin slice of a
// wide card, and half a car), a quarter larger than it is kept, with every pixel marched (`?scale=1`) on the ultra
// preset once the picture has gathered, and scaled down with Lanczos to WebP.
//
// Writes sf/loaders/card-<id>-<wide|upright>.webp; sf/loaders/postcards.json, for each framing the cards' files, size and
// pans, and the release they were taken from; and sf/loaders/marks.json, where each drive began. sf/build.ts writes the
// pictures beside the page, each under a name of its bytes. `--peek` takes small PNGs into DIR and writes no card, to
// look at while staging one. Needs ffmpeg with libwebp, and a real GPU.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, has, here, launchChrome, realmShot, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.ts'
import { plain } from '../player/serve.mjs'
import type { Page } from 'playwright'
import type { Thing } from '../page/living/types.ts'
import type { LookThemeId } from '../page/looks.ts'
import type { SimClock } from '../runtime/sim-clock.ts'
import type { Remade } from '../page/summon.ts'
import type { PageEngine } from '../../scripts/typescript/page-globals.ts'

/** [x, z], metres, z south. */
type Place = [x: number, z: number]
type Size = [width: number, height: number]
type Quat = [x: number, y: number, z: number, w: number]
/** Brake, reverse, head: 0 to 1. */
type Lamps = [brake: number, reverse: number, head: number]
type Framing = 'wide' | 'upright'
/** Where a slow pan starts and ends: the point held at the window's middle as shares of the card, and the zoom. */
type Pan = [from: [x: number, y: number, zoom: number], to: [x: number, y: number, zoom: number]]
interface Shot { eye: [yaw: number, pitch: number, fov: number]; pan: Pan }
/** Where a car stands and the way it faces (degrees). */
interface Stand { at: Place; yaw: number }
interface CardCar extends Stand { model: string; hex?: string; finish?: number; lamps?: Lamps }
/** One postcard, as CARDS says it. */
interface Card extends Record<Framing, Shot> {
  id: string; minute: number; title: string
  at: Place; up: number; deck?: number
  hour: number; sky: 'clear' | 'rain'; rain?: number; fog?: number; look?: LookThemeId
  people?: boolean; kerb?: string[]
  /** Why it is out of the loader. */
  rests?: string
  cars: CardCar[]
  drive?: { v: [ahead: number, right: number]; T: number; keys: [from: number, to: number, key: string][] }
  boom?: { at: Place; y: number; r: number; lead: number }
}
/** A card being taken: its kerb is always said. */
type Taken = Card & { kerb: string[] }
/** One drive of a card's car: where it was begun and where it ended. */
interface Go { from: Stand; end: Stand }
/** A card's picture in sf/loaders/postcards.json. */
interface Postcard { id: string; title: string; file: string; size: Size; pan: Pan }

/** The take's clock and dice, as takeClock puts them on the page. */
interface Take { at(ms: number): void; seed(n: number): void; frames(n: number): Promise<void> }
/** The stage hands, as stageHands puts them on the page. */
interface Stage {
  /** The camera a card put up: x, y, z (metres), yaw, pitch, fov (degrees). */
  eye: [x: number, y: number, z: number, yaw: number, pitch: number, fov: number] | null
  cars: Thing[]
  hold(): void
  road(x: number, z: number, deck?: number): number
  dress(card: Taken): Promise<void>
  look(card: Card, framing: Framing): void
  cast(card: Card): Promise<void>
  begin(card: Card): Promise<void>
  passed(card: Card): Promise<void>
  light(car: Thing, lamps: Lamps): void
  ready(): boolean
  drive(card: Card, from: Stand): Promise<Stand>
}
declare global {
  var take: Take
  var stage: Stage
}
/** The page's clocks, as `clocks` in the game's main/tools-api.ts has them (the engine may not import from a game, and page-globals.ts does not name it). */
interface PageClocks { readonly started: number; readonly sim: SimClock; readonly solving: boolean }
/** The page's engine once the city is open (`open` waits for it): its street and its marcher are there. */
type CityEngine = PageEngine & { readonly clocks: PageClocks; readonly street: NonNullable<PageEngine['street']>; readonly march: NonNullable<PageEngine['march']> }
/** What the street takes for a race. The cards give no `line`, which it takes as none. */
type RaceTraffic = NonNullable<Parameters<CityEngine['street']['raceTraffic']>[0]>

const OWN_DIST = 'dist-sf-postcards'
const dist = resolve(here, arg('dist', OWN_DIST)), peek: string | null = arg('peek', null), keep: string | null = arg('keep', null), only: string[] | undefined = arg('only', null)?.split(',')
if (!has('no-build')) {
  // (The quick build, in a folder of its own: dist-sf is the one that ships.)
  console.log('  building the city from this checkout')
  const built = spawnSync(process.execPath, [join(here, 'heavy.mjs'), 'cpu', '--label', 'postcards build', '--', process.execPath, join(here, 'sf/build.ts'), '--fast', '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const ffmpeg = (args: string[]) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`) }
const out = join(here, 'sf/loaders')
mkdirSync(out, { recursive: true })
if (peek) mkdirSync(peek, { recursive: true })
if (keep) mkdirSync(keep, { recursive: true })

/** How much of `now` is not as it was in `was`: the share of its dots, at a quarter of the size, a tenth or more brighter or darker. */
const changed = (was: string, now: string, [w, h]: Size) => {
  const grey = (f: string) => spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', f, '-vf', `scale=${w / 4}:${h / 4}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 }).stdout
  const a = grey(was), b = grey(now)
  return a.length === b.length ? b.reduce((n, v, i) => n + (Math.abs(v - a[i]) > 25 ? 1 : 0), 0) / b.length : 1
}
/** A card before, after, and the difference five times over, side by side. */
const strip = (was: string, now: string, to: string, [w, h]: Size) => {
  const small = `scale=${Math.round((480 * w) / h)}:480:flags=area,format=gbrp`
  ffmpeg(['-i', was, '-i', now, '-filter_complex', `[0]${small},split[a][a2];[1]${small},split[b][b2];[a2][b2]blend=all_mode=difference,lutrgb=r=val*5:g=val*5:b=val*5[d];[a][b][d]hstack=3`, to])
  return to
}

/** Each framing's size, and how much larger it is taken. */
const SIZES: Record<Framing, Size> = { wide: [2400, 1200], upright: [1080, 2160] }, OVER = 1.25
/** The window a card is staged in: of the wide card's shape, since the street brings its traffic on where the camera does not see it. */
const STAGE = { width: 320, height: 160 }

/** Places by a street: `f` metres ahead of [x, z] along `yaw` (degrees clockwise from north), `r` to the right of it. */
const along = ([x, z]: Place, yaw: number) => {
  const a = (yaw * Math.PI) / 180
  return (f: number, r = 0): Place => [x + Math.sin(a) * f + Math.cos(a) * r, z - Math.cos(a) * f + Math.sin(a) * r]
}
const HILL = along([49165.4, 66919.8], -9), DECK = along([45990.4, 64995.6], -5.6), COLUMBUS = along([52190, 66399], 139)
const HAIGHT = along([48685.7, 69559.6], -99), STEINER = along([49920, 68874], 70), POWELL = along([52108.6, 67652], -9), BUSH = along([52340, 67262], -9)

/** The models at the kerbs, whatever has joined the fleet since: the street's own cast turns with the hour. */
const KERB = ['rove', 'suv', 'pious', 'polygon', 'hoshi_wrt']

/**
 * The cards, in the order they are shown: the first is what a short load sees.
 *
 * `minute` is when the card is taken on the take's own clock, which sets the clouds, the lights and who is passing: try
 * another for another sky (from 20, so that the city has loaded by ten before it). `rests` says why a card is out of the loader: it is not taken
 * unless `--only` names it, with `--peek`, and it comes back when the line is taken out.
 * `at` is where the camera stands [x, z] (metres, z south) and `up` how high over the road; `wide` and `upright` are
 * its [yaw, pitch, fov] for each framing (degrees; the fov top to bottom), with `pan` where the slow pan starts and
 * ends: [x, y, zoom], the point held at the window's middle as shares of the card, zoom over what just covers it.
 * On a phone the progress card lies over the bottom quarter of an upright one: what matters stands above it. A window
 * wider than 2:1 trims a wide one top and bottom.
 * `hour`, `sky`, `rain` are the weather; `people: false` clears the pavements where someone would be hurt. `deck` is the height to look down for the road from, on a bridge.
 *
 * `kerb` names the models parked along the street, where not the usual ones (KERB).
 *
 * `cars`: a model of the fleet in a paint (`hex`, `finish` as the garage's: 4 gloss), `at` a place, facing `yaw`, its
 * `lamps` [brake, reverse, head] 0 to 1. `drive` drives the first of them for `T` seconds up to its place, by a way that keeps to the road: pushed off
 * at `v` [ahead, right] metres a second with `keys` held [from, to, key]. `boom` is a charge set off `lead` seconds
 * before the world stops.
 */
const CARDS: Card[] = [
  {
    id: 'hill', minute: 20, title: 'Sideways over Divisadero, the Bay at the bottom of the hill',
    at: HILL(0), up: 0.95, hour: 13, sky: 'clear',
    wide: { eye: [-9, 0, 42], pan: [[0.56, 0.63, 1.02], [0.5, 0.63, 1.1]] }, upright: { eye: [-7, -2.5, 66], pan: [[0.5, 0.5, 1.02], [0.5, 0.52, 1.08]] },
    cars: [{ model: 'caliber_hawk', hex: '#ffc400', finish: 4, at: HILL(8.6, 0.2), yaw: 18 }],
    drive: { v: [9, -5], T: 1.1, keys: [[0, 9, 'KeyW'], [0, 0.7, 'Space'], [0, 9, 'KeyA']] },
  },
  {
    id: 'columbus', minute: 40, title: 'Columbus Avenue in the rain, nitro lit, the Pyramid ahead',
    at: COLUMBUS(0), up: 1.2, hour: 19.5, sky: 'rain', rain: 0.6,
    wide: { eye: [139, 6, 42], pan: [[0.5, 0.55, 1.1], [0.5, 0.51, 1.02]] }, upright: { eye: [136, 6, 62], pan: [[0.5, 0.52, 1.08], [0.5, 0.48, 1.02]] },
    cars: [
      { model: 'steiner', hex: '#1646c8', finish: 4, at: COLUMBUS(8.2, 0.6), yaw: 136, lamps: [1, 0, 1] },
      { model: 'valor_duelist', hex: '#ffc400', finish: 4, at: COLUMBUS(17, -2.6), yaw: 139, lamps: [1, 0, 1] },
      { model: 'caliber_hawk', hex: '#e01b1b', finish: 4, at: COLUMBUS(15.5, 4.2), yaw: 137, lamps: [1, 0, 1] },
      { model: 'hoshi_wrt', hex: '#f2f2f2', finish: 4, at: COLUMBUS(27, 0.6), yaw: 139, lamps: [1, 0, 1] },
    ],
    drive: { v: [7, 0], T: 1, keys: [[0, 9, 'KeyW'], [0, 9, 'ShiftLeft']] },
  },
  {
    id: 'boom', minute: 60, title: 'A shopfront on Haight Street goes up behind a Valor Duelist',
    at: HAIGHT(0), up: 1.1, hour: 17.4, sky: 'clear', people: false,
    wide: { eye: [-99, 5, 42], pan: [[0.44, 0.5, 1.02], [0.54, 0.5, 1.1]] }, upright: { eye: [-101, 9, 74], pan: [[0.46, 0.5, 1.02], [0.54, 0.52, 1.08]] },
    cars: [{ model: 'valor_duelist', hex: '#e8480c', finish: 4, at: HAIGHT(8, 0.5), yaw: 60 }],
    drive: { v: [9, 3], T: 1.2, keys: [[0, 9, 'KeyW'], [0, 9, 'KeyD']] }, boom: { at: HAIGHT(26, -9), y: 84, r: 30, lead: 0.5 },
  },
  {
    id: 'bridge', minute: 80, title: 'Northbound over the Golden Gate at golden hour',
    at: DECK(15.5, -0.4), up: 1, deck: 78, hour: 16.9, sky: 'clear',
    wide: { eye: [-4, 7, 48], pan: [[0.5, 0.56, 1.1], [0.5, 0.48, 1.02]] }, upright: { eye: [-5, 7.5, 62], pan: [[0.5, 0.52, 1.08], [0.5, 0.48, 1.02]] },
    cars: [
      { model: 'steiner', hex: '#22b8dc', finish: 4, at: DECK(23.4, 0.4), yaw: -5.6, lamps: [0.4, 0, 1] },
      { model: 'polygon', hex: '#c8ccd0', finish: 3, at: DECK(37, -3), yaw: -5.6, lamps: [0.4, 0, 1] },
    ],
  },
  {
    id: 'pursuit', minute: 100, title: 'The Bay Highway Patrol closes on a Marconi 3, Bush Street in the rain',
    at: BUSH(0), up: 1, hour: 19.2, sky: 'rain', rain: 0.5,
    wide: { eye: [-9, 5, 44], pan: [[0.46, 0.5, 1.02], [0.54, 0.5, 1.1]] }, upright: { eye: [9, 9, 72], pan: [[0.54, 0.5, 1.02], [0.46, 0.52, 1.08]] },
    cars: [
      { model: 'caliber_hawk_patrol', at: BUSH(7.4, 3.3), yaw: -112 },
      { model: 'saloon', hex: '#c81420', finish: 4, at: BUSH(10, -3.6), yaw: -112, lamps: [0, 0, 0.35] },
      { model: 'caliber_hawk_patrol', at: BUSH(17, 0.4), yaw: 166, lamps: [0, 0, 0.6] },
    ],
    drive: { v: [6, 0], T: 0.6, keys: [[0, 9, 'KeyW']] },
  },
  {
    id: 'ladies', minute: 120, title: 'The Painted Ladies at sunset, a Hoshi WRT sideways down Steiner Street',
    at: STEINER(3), up: 1.2, hour: 17.1, people: false, sky: 'clear',
    wide: { eye: [70, 7, 50], pan: [[0.44, 0.56, 1.02], [0.54, 0.56, 1.1]] }, upright: { eye: [68, 4.5, 66], pan: [[0.46, 0.5, 1.02], [0.54, 0.52, 1.08]] },
    cars: [{ model: 'hoshi_wrt', hex: '#0f9d4a', finish: 4, at: STEINER(15.5, 1), yaw: 25 }],
    drive: { v: [5, -6], T: 1, keys: [[0, 9, 'KeyW'], [0, 0.5, 'Space'], [0, 9, 'KeyA']] },
  },
  {
    id: 'powell', minute: 140, title: 'A cable car climbs Powell Street as the shops light up',
    at: POWELL(0), up: 1.3, hour: 17.6, sky: 'clear',
    wide: { eye: [-9, 6, 42], pan: [[0.46, 0.5, 1.02], [0.54, 0.5, 1.1]] }, upright: { eye: [-6, 10, 62], pan: [[0.46, 0.5, 1.02], [0.54, 0.52, 1.08]] },
    cars: [{ model: 'cable-car', at: POWELL(12.5, 0.9), yaw: -9, lamps: [0.15, 0, 1] }, { model: 'paymo', hex: '#f7f7f7', at: POWELL(9.8, 3.9), yaw: -9, lamps: [0.15, 0, 1] }],
  },
]

/**
 * The take's clock and dice, in the page before anything else: `globalThis.take`. A frame is a sixtieth of a second and
 * waits for the solver to have answered the last one. Until `at` is first called the page keeps real time, so that it
 * loads as it always does.
 */
const takeClock = () => {
  const FRAME = 1000 / 60, real = performance.now.bind(performance), dice = Math.random
  const ask = requestAnimationFrame.bind(globalThis), drop = cancelAnimationFrame.bind(globalThis), asked = new Map<number, number>()
  let base: number | null = null, shown = 0, began = 0, seed: number | null = null, held = false, ids = 0
  /** Whether this frame waits: the solver works beside the page, and what it broke would come a frame sooner or later each time. */
  const waits = () => !!(globalThis.engine as CityEngine | undefined)?.clocks?.solving && real() - began < 5000
  performance.now = () => base === null ? real() : base + Math.min(real() - began, FRAME * 0.98)
  globalThis.requestAnimationFrame = (each) => {
    const id = ++ids
    const wait = () => asked.set(id, ask((ts) => {
      if (base !== null && ts !== shown) { shown = ts; held = waits(); if (!held) { began = real(); base += FRAME } }
      if (base !== null && held) return wait()
      asked.delete(id)
      each(base ?? ts)
    }))
    wait()
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { drop(asked.get(id) ?? 0); asked.delete(id) }
  Math.random = () => {
    if (seed === null) return dice()
    seed = (seed + 0x6d2b79f5) | 0
    let h = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    h = (h + Math.imul(h ^ (h >>> 7), 61 | h)) ^ h
    return ((h ^ (h >>> 14)) >>> 0) / 4294967296
  }
  globalThis.take = {
    /** Sets the clock on to `ms`, page time; it only goes forwards. */
    at(ms: number) {
      if (ms < performance.now()) throw new Error(`the take's clock is past ${Math.round(ms / 1000)} s already: give the card a later minute`)
      base = ms; began = real()
    },
    seed(n: number) { seed = n | 0 },
    frames: (n: number) => new Promise<void>((done) => { const step = () => { if (n-- <= 0) done(); else globalThis.requestAnimationFrame(step) }; step() }),
  }
}

/** The stage hands, in the page: `globalThis.stage`. */
const stageHands = () => {
  const e = globalThis.engine as CityEngine, rad = Math.PI / 180
  // (The hands themselves are put on it below, before anything asks for one.)
  const st = globalThis.stage = { eye: null, cars: [] } as Partial<Stage> as Stage
  /** What a car of the fleet calls its front, as a turn about y (motor.front: +x, -x, +z, -z). */
  const OWN = [0, Math.PI, -Math.PI / 2, Math.PI / 2], AHEAD = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const mul = (a: number[], b: number[]): Quat => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
  /** Yaw (degrees) a car faces now. */
  const facing = (car: Thing) => {
    const [x, y, z, w] = e.alive.where(car)!.rot, [a, b, c] = AHEAD[car.motor.front], t = [y * c - z * b, z * a - x * c, x * b - y * a]
    return Math.atan2(a + 2 * (w * t[0] + y * t[2] - z * t[1]), -(c + 2 * (w * t[2] + x * t[1] - y * t[0]))) / rad
  }
  /** Does `each(t)` a frame for `seconds`, or until it says it is done. */
  const during = (seconds: number, each?: (t: number) => boolean) => new Promise<void>((done) => { let t0: number | null = null; const step = (now: number) => { t0 ??= now; const t = (now - t0) / 1000; if (each?.(t) || t >= seconds - 1e-6) done(); else requestAnimationFrame(step) }; requestAnimationFrame(step) })

  /** The camera stays where the card put it, also while a car is ridden (the chase camera would have it): set again behind each of the cars' frames. */
  st.hold = () => {
    if (!st.eye) return
    const [x, y, z, yaw, pitch, fov] = st.eye
    Object.assign(e.pose, { x, y, z, yaw: yaw * rad, pitch: pitch * rad, tilt: undefined })
    if (e.fov !== fov) e.fov = fov
  }
  const frame = e.alive.frame
  e.alive.frame = function (...given) { const said = frame.apply(e.alive, given); st.hold(); return said }

  /** The road's top at [x, z] (metres), in cells: the ground's, or on a bridge the first thing met looking down from `deck` metres. */
  st.road = (x, z, deck) => {
    const cx = Math.round(x * 10), cz = Math.round(z * 10)
    if (!deck) return e.feet(cx, cz)
    let y = Math.round(deck * 10)
    while (y > 0 && !e.kind(cx, y, cz)) y--
    return y + 1
  }
  /** Sets a car down on the slope of the road under it, facing `yaw`. */
  const lay = (car: Thing, [x, z]: Place, yaw: number, deck?: number) => {
    const f = [Math.sin(yaw * rad), -Math.cos(yaw * rad)], q = [-f[1], f[0]], reach = 1.4
    const rise = (d: number[]) => (st.road(x + d[0] * reach, z + d[1] * reach, deck) - st.road(x - d[0] * reach, z - d[1] * reach, deck)) / (20 * reach)
    const a = rise(f), b = rise(q), up = [-(f[0] * a + q[0] * b), 1, -(f[1] * a + q[1] * b)], long = Math.hypot(...up), n = up.map((v) => v / long)
    const lean = [n[2], 0, -n[0], 1 + n[1]], whole = Math.hypot(...lean), turn = OWN[car.motor.front] - (yaw * rad - Math.PI / 2), over = car.size[1] / 2 + 0.5
    e.alive.place(car, [x * 10 + n[0] * over, st.road(x, z, deck) + n[1] * over, z * 10 + n[2] * over], mul(lean.map((v) => v / whole), [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)]))
  }

  /** Dresses the city for the card, on the take's clock from here on: the patrol's strobes keep time from the first of its frames. */
  st.dress = async (card) => {
    globalThis.take.at(e.clocks.started + (card.minute - 10) * 60_000)
    await globalThis.take.frames(2)
    e.alive.forget()
    // (The settings lie open over a realm nobody has clicked into, and hold its world still.)
    if (e.menuPaused) document.querySelector<HTMLElement>('#realm .esc-resume')?.click()
    if (e.me?.on) e.me.walk(false)
    if (card.people === false) e.off.add('people')
    e.street.pinCast(card.kerb)
    e.street.raceTraffic({ density: 0 } as RaceTraffic) // (No through traffic, as in a race, to drive into the shot: the parked cars stay.)
    e.realmControls?.sky?.set?.(card.sky)
    e.hour = card.hour; e.fog = card.fog ?? 0; e.rain = card.rain ?? 0
    e.pillars?.setLookTheme?.(card.look ?? 'natural')
  }
  st.look = (card, framing) => { st.eye = [card.at[0], st.road(...card.at, card.deck) / 10 + card.up, card.at[1], ...card[framing].eye]; st.hold() }
  /** Brings a card's cars out of the showroom, each to its place. */
  st.cast = async (card) => {
    for (const c of card.cars) {
      const paint = c.hex ? { respray: { colour: null, matte: false, hex: c.hex, finish: c.finish ?? 4 } } : {}
      // (The cards' models are names of the fleet, and the marked patrol car's, which `open` has the page serve.)
      const car = await e.carSummon.remake({ model: c.model, color: 'Red', ...paint } as Remade, { x: c.at[0] * 10, y: st.road(...c.at, card.deck), z: c.at[1] * 10, yaw: c.yaw * rad }, null, undefined, true)
      if (!car) throw new Error(`the showroom has no ${c.model}`)
      st.cars.push(car)
      lay(car, c.at, c.yaw, card.deck)
      if (c.lamps) st.light(car, c.lamps)
    }
  }
  const patrol = (card: Card) => card.cars[0].model === 'caliber_hawk_patrol'
  /** How bright the first car's strobes are now, red and blue: one flashes at a time. */
  const strobe = () => e.alive.huskCars('caliber_hawk_patrol', []).find((c) => c.key === st.cars[0].id)?.strobe ?? [0, 0]
  /** Waits for the patrol's strobes to turn from blue to red, the start of their round. */
  const round = async (card: Card) => {
    let was = true
    if (patrol(card)) await during(2, () => { const dark = strobe()[1] < 0.1, now = dark && !was; was = dark; return now })
  }
  /** Begins the take: the clocks at the card's minute, the dice at its seed, the air clear, the street laid out afresh and the cast on its marks. */
  st.begin = async (card) => {
    const { started, sim } = e.clocks
    globalThis.take.at(started + card.minute * 60_000)
    if (patrol(card)) st.cars[0].strobes = true
    await round(card) // (The strobes have run for as long as the city took to settle.)
    globalThis.take.seed(card.minute)
    sim.setEpoch(1_800_000_000 + card.minute * 60 - sim.worldCursor)
    e.street.reset()
    e.street.raceTraffic({ density: 0 } as RaceTraffic)
    e.smoke.clear()
    e.debris.clear?.()
    for (const [i, c] of card.cars.entries()) lay(st.cars[i], c.at, c.yaw, card.deck)
  }
  /** Waits for the street's own cable cars and trams, which run on whatever is dressed, to pass the camera and the cast. */
  st.passed = async (card) => {
    const spots = [card.at, ...card.cars.map((c) => c.at)]
    const near = () => spots.some(([x, z]) => e.street?.cars(x * 10, z * 10, 250).some((c) => c.kind === 'cable' || c.kind === 'tram'))
    for (let s = 0; s < 60 && near(); s++) await during(1)
  }
  /** Lights a car nobody drives: it would sit dark, its lamps written over each frame. */
  st.light = (car, lamps) => {
    const all = [...lamps, car.motor.front + 1], pieces = e.alive.pieces(car)
    for (const p of [pieces.body, ...(pieces.worn ?? [])]) if (p) { Object.defineProperty(p, 'lamps', { configurable: true, get: () => all, set() {} }); p.strobes = true }
  }
  st.ready = () => st.cars.every((car) => e.alive.heroStatus(car).status === 'ready')

  /** Drives the first car once, begun at `from`, and stops the world at the end of it. Says where it ended. */
  st.drive = async (card, from) => {
    const car = st.cars[0], { v, T, keys } = card.drive!, held = new Set<string>()
    e.alive.mount(car)
    await during(0.4)
    // (A patrol car goes with its siren on, a tap of the horn, and the world is stopped on the blue of its strobes.)
    if (patrol(card)) { e.input.hold('KeyH', true); await during(0.12); e.input.hold('KeyH', false); await round(card); await during(0.22) }
    lay(car, from.at, from.yaw, card.deck)
    await during(0.15)
    const f = [Math.sin(from.yaw * rad), -Math.cos(from.yaw * rad)]
    globalThis.take.seed(card.minute)
    e.alive.kick(car, [(f[0] * v[0] - f[1] * v[1]) * 10, 0, (f[1] * v[0] + f[0] * v[1]) * 10])
    let lit = !card.boom, stopped = false
    await during(T + 1, (t: number) => {
      if (stopped) return true
      for (const [a, b, key] of keys) { const on = t >= a && t < b; if (on !== held.has(key)) { if (on) held.add(key); else held.delete(key); e.input.hold(key, on) } }
      if (!lit && t >= T - card.boom!.lead) { lit = true; e.strike([card.boom!.at[0] * 10, card.boom!.y * 10, card.boom!.at[1] * 10], card.boom!.r) }
      if (t < T || (t < T + 0.5 && patrol(card) && strobe()[1] < 1)) return false
      e.tempo.rate = 0
      return (stopped = true)
    })
    for (const key of held) e.input.hold(key, false)
    const [x, , z] = e.alive.where(car)!.at
    return { at: [x / 10, z / 10], yaw: facing(car) }
  }
}

/** How many times a card's car is driven before it is taken where it stands. */
const GOES = 12
/**
 * Where to begin the next go: as far back from the mark as the car went, turned as much less. A slide can go another way
 * altogether from a start a hand's breadth off, so one that missed by more than the best so far is tried again half as
 * far from the best one's start. `goes` are the ones so far, `{ from, end }` each; the answer to a landed one is null.
 */
const again = (goes: Go[], { at, yaw }: Stand): Stand | null => {
  let best: { miss: number; from: Stand; to: Place; turned: number } | null = null, share = 1
  for (const { from, end } of goes) {
    const turned = ((yaw - end.yaw + 540) % 360) - 180, off = Math.hypot(end.at[0] - at[0], end.at[1] - at[1]), miss = off + Math.abs(turned) / 10
    if (off < 0.3 && Math.abs(turned) < 3) return null
    if (best && miss >= best.miss) { share /= 2; continue }
    const a = (turned * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), dx = end.at[0] - from.at[0], dz = end.at[1] - from.at[1]
    best = { miss, from, to: [at[0] - (dx * c - dz * s), at[1] - (dx * s + dz * c)], turned }
    share = 1
  }
  if (goes.length >= GOES - 1) share = 0 // (The last is the best one over again.)
  // (There is a best one: the first go either landed or was it.)
  return { at: best!.from.at.map((v, k) => v + (best!.to[k] - v) * share) as Place, yaw: best!.from.yaw + best!.turned * share }
}

const site = await plain(dist, '127.0.0.1', 0, {}), back = await turn(), browser = await launchChrome()
const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'postcards-')), strips: string[] = []
const cards = CARDS.filter((c) => only ? only.includes(c.id) : !c.rests).map((c) => ({ kerb: KERB, ...c }))
for (const c of cards) if (c.rests && !peek) { console.error(`${c.id} is out of the loader (${c.rests}): take it with --peek DIR, or take its \`rests\` line out`); process.exit(1) }
// (Both files are read as this script wrote them.)
const file = join(out, 'postcards.json'), before = ((): Partial<Record<Framing, Postcard[]>> => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } })()
/** Where each card's drive last began to land on its mark: the next take begins there. */
const marksFile = join(out, 'marks.json'), marks = ((): Record<string, Stand> => { try { return JSON.parse(readFileSync(marksFile, 'utf8')) } catch { return {} } })()
const made: Record<Framing, Map<string, Postcard>> = { wide: new Map((before.wide ?? []).map((c) => [c.id, c] as const)), upright: new Map((before.upright ?? []).map((c) => [c.id, c] as const)) }
try {
  const view = (framing: Framing) => { const [width, height] = SIZES[framing].map((n) => Math.round(n * (peek ? 0.5 : OVER))); return { width, height } }
  /** The city, opened for one card. */
  const open = async () => {
    const page: Page = await browser.newPage({ viewport: STAGE })
    // (Headless Chrome on an NVIDIA card sees nothing of a WebGPU canvas: its frames are copied out.)
    await page.addInitScript(takeClock)
    await mirrorPage(page)
    page.on('pageerror', (e) => console.error(`  page: ${e.message}`))
    // The marked patrol car is the street's, not the showroom's: it is brought out as the Caliber Hawk under its own mesh.
    await page.route('**/caliber_hawk_patrol.json', async (route) => {
      const answer = await route.fetch({ url: route.request().url().replace('_patrol', '') })
      await route.fulfill({ response: answer, body: (await answer.text()).replaceAll('caliber_hawk', 'caliber_hawk_patrol') })
    })
    // (Straight into the realm, without the first view, and without the boards: a logo or the PLAY sign over a
    // postcard is the game's furniture, not the city.)
    await page.goto(`${site.url}/sf/index.html?scale=1&sound=0&first=0&boards=0&quality=ultra`)
    await page.waitForFunction(() => {
      const cover = document.querySelector('#loading.failed')
      if (cover) throw new Error(`the city did not open: ${cover.textContent.replace(/\s+/g, ' ').trim().slice(0, 200)}`)
      return globalThis.engine?.seen?.whole > 0 && globalThis.engine.carSummon
    }, null, { timeout: 300_000 })
    await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
    // (Nothing over the picture, and nothing done to it for speed: a boost's blur and fringes smear a card.)
    await page.evaluate(() => { const e = globalThis.engine; e.graphics.preset = 'ultra'; for (const pass of ['hwui', 'drivingOptics', 'mirage']) e.off.add(pass) })
    await page.evaluate(stageHands)
    return page
  }
  /** Waits for the city around the camera, and for the shading the card asks for: while a variant compiles another stands in for it, without the street lamps' light. */
  const settled = async (page: Page, id: string) => {
    const there = () => {
      const e = globalThis.engine as CityEngine, s = e.world?.stats, m = e.march
      // (The page takes a new window's shape some frames after the window has it: a card taken before that is the last one's picture, squashed.)
      const seen = document.querySelector('canvas')!, fits = Math.abs(seen.width - innerWidth) < 3 && Math.abs(seen.height - innerHeight) < 3
      return fits && !e.settling && s?.wanted === 0 && s?.stale === 0 && s?.ready > 0 && e.far?.whole && m.shadeDrawn.wanted && m.glassReady
    }
    await page.waitForFunction(there, null, { timeout: 180_000 }).catch(() => console.log(`  ${id}: not settled in 180 s, taken as it is`))
    await page.evaluate(() => (globalThis.engine as CityEngine).march.whenWarm())
  }
  /** The city opened and dressed for the card, its cars on their marks. */
  const staged = async (card: Taken) => {
    const page = await open()
    await page.evaluate(async (card) => { await globalThis.stage.dress(card); globalThis.stage.look(card, 'wide') }, card)
    await page.waitForTimeout(500)
    await settled(page, card.id)
    await page.evaluate((card) => globalThis.stage.cast(card), card)
    await page.waitForFunction(() => globalThis.stage.ready(), null, { timeout: 60_000 })
    await page.evaluate(async (card) => {
      await globalThis.stage.begin(card)
      await globalThis.take.frames(180) // (They sink onto their springs, and the street fills.)
      await globalThis.stage.passed(card)
    }, card)
    return page
  }
  for (const card of cards) {
    const began = Date.now(), goes: Go[] = []
    let page = await staged(card)
    // (A go that strayed has felled a tree or shoved a parked car, and the next would find the street without it: each has a city of its own.)
    for (let from: Stand = marks[card.id] ?? card.cars[0]; card.drive;) {
      const end = await page.evaluate(({ card, from }) => globalThis.stage.drive(card, from), { card, from: { at: from.at, yaw: from.yaw } })
      goes.push({ from: { at: from.at, yaw: from.yaw }, end })
      const off = Math.hypot(end.at[0] - card.cars[0].at[0], end.at[1] - card.cars[0].at[1]), next = again(goes, card.cars[0])
      console.log(`  ${card.id}, go ${goes.length}: ${off.toFixed(2)} m off its mark, ${Math.round(((card.cars[0].yaw - end.yaw + 540) % 360) - 180)} degrees${next ? '' : ', landed'}`)
      if (!next) marks[card.id] = goes.at(-1)!.from
      else if (goes.length >= GOES) console.log(`  ${card.id}: it did not land, look at the card`)
      if (!next || goes.length >= GOES) break
      from = next
      await page.close()
      page = await staged(card)
    }
    await page.evaluate(() => { globalThis.engine.tempo.rate = 0 })
    const there = Date.now()
    for (const [i, framing] of (['wide', 'upright'] as const).entries()) {
      await page.setViewportSize(view(framing))
      await page.evaluate(({ card, framing }) => globalThis.stage.look(card, framing), { card, framing })
      await page.waitForTimeout(500)
      await settled(page, card.id)
      // (The picture gathers over its frames at rest, the temporal passes, the far city, the lights: as many each time, from the same instant.)
      await page.evaluate(async ({ at, frames }) => { globalThis.take.at((globalThis.engine as CityEngine).clocks.started + at); await globalThis.take.frames(frames) }, { at: (card.minute + 6 + i * 5) * 60_000, frames: peek ? 90 : 240 })
      const png = join(peek ?? work, `${card.id}-${framing}.png`)
      await realmShot(page, png)
      if (peek) continue
      if (keep) copyFileSync(png, join(keep, `${card.id}-${framing}.png`))
      const name = `card-${card.id}-${framing}.webp`, size = SIZES[framing]
      const last = join(work, `last-${name}`), kept = join(out, name)
      if (existsSync(kept)) copyFileSync(kept, last)
      ffmpeg(['-i', png, '-vf', `scale=${size[0]}:${size[1]}:flags=lanczos`, '-c:v', 'libwebp', '-quality', arg('quality', '80'), '-compression_level', '6', kept])
      made[framing].set(card.id, { id: card.id, title: card.title, file: name, size, pan: card[framing].pan })
      console.log(`  ${card.id}, ${framing}: ${Math.round(statSync(kept).size / 1024)} KB${existsSync(last) ? `, ${(changed(last, kept, size) * 100).toFixed(1)}% of it changed` : ', new'}`)
      strips.push(strip(existsSync(last) ? last : kept, kept, join(work, `strip-${card.id}-${framing}.png`), size))
    }
    await page.close()
    const s = (ms: number) => `${Math.round(ms / 1000)} s`
    console.log(`  ${card.id}: staged in ${s(there - began)}, taken in ${s(Date.now() - there)}`)
  }
  if (!peek) {
    const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
    // (In the order above, whatever was taken this time. The pans are the ones written above, retaken or not.)
    const list = (framing: Framing) => CARDS.filter((c) => !c.rests).map((c) => made[framing].get(c.id) && { ...made[framing].get(c.id), title: c.title, pan: c[framing].pan }).filter(Boolean) as Postcard[]
    const roster = { wide: list('wide'), upright: list('upright') }
    writeFileSync(marksFile, `${JSON.stringify(marks, null, 2)}\n`)
    writeFileSync(file, `${JSON.stringify({ release: pointer.release, ...roster }, null, 2)}\n`)
    const listed = new Set([...roster.wide, ...roster.upright].map((c) => c.file))
    for (const f of readdirSync(out)) if (/^card-.*\.webp$/.test(f) && !listed.has(f) && existsSync(join(out, f))) rmSync(join(out, f))
    const sheet = join(here, OWN_DIST, 'sheet.png')
    mkdirSync(join(here, OWN_DIST), { recursive: true })
    ffmpeg([...strips.flatMap((f) => ['-i', f]), '-filter_complex', `${cards.map((_, i) => `[${i * 2}][${i * 2 + 1}]hstack[r${i}]`).join(';')};${cards.map((_, i) => `[r${i}]`).join('')}${cards.length > 1 ? `vstack=${cards.length}` : 'copy'}`, sheet])
    console.log(`  before, after and what changed (five times over): ${sheet}`)
  }
} finally {
  await browser.close()
  back()
  site.stop()
  rmSync(work, { recursive: true, force: true })
}
