// Living vehicle types, schemes, motor packing, controls validation, drive tuning, and constants (#1500).
import { isWornLook } from "../hero-limits.mjs"
import { damageOf, heroControlsOf, huskControlsOf, type SharedHuskRef, type VehicleDamageSnapshot } from "../vehicle-damage.ts"
import type { VehicleHero } from "../hero-vehicle.ts"
import { withCurb } from "./motor.ts"
import type { Spot } from "./parked.ts"

import type { Piece } from "../pieces.ts"
import type { Aboard, Seat } from "../link.ts"
import type { Struck, Told } from "../told.ts"
import type { LocalLightSink } from "../lights.ts"
import type { PanelCrumbHeat } from "../crumbs.ts"
import type { HuskCarPose } from "../husk-car.ts"
import type { DeformState, VehicleDeformation } from "../crash-field.ts"
import { actions, type ActionId } from "../actions.ts"
import type { Footprint } from "../hud-enter.ts"
import { exposedFaces, kitStats, lookWork, type LookKit } from "../look-kit.ts"
import { outsideAir } from "../voxel-shell.ts"
import type { Answer } from "../mover.ts"
import type { CockpitState } from "../cockpit.ts"
import type { DriveTouch } from "../drive-touch.ts"
import type { HeroPlane } from "../hero-vehicle.ts"
import type { WheelProfile } from "../wheel-carve.ts"

export const DRIVE_CAM_MODES = ['close', 'far', 'hood', 'bumper', 'seat', 'cinema'] as const
export type DriveCamMode = (typeof DRIVE_CAM_MODES)[number]

/** A foot: where its ray starts (cells from the thing's own low corner), how far down it reaches, whether it steers and drives. */
export interface Foot { at: [number, number, number]; reach: number; steers?: boolean; drives?: boolean }
/**
 * How a thing moves, as the core's motor takes it. Lengths are cells (10 to a metre), times seconds.
 * `front` is which way it faces in its own cells (0 to 3: +x, -x, +z, -z); `power` how fast it gathers speed and
 * `top` the speed it gets to; `steer` how far steering feet turn (radians); `hover` the height it hangs at; `lift`
 * how fast it climbs; `upright` how firmly it is kept upright (0: left to roll); `turns` how fast it turns when it
 * is; `jump` the speed a jump gives; `tough` the loss of speed in one step that breaks it.
 */
/** Optional physical mass / centre-of-mass / inertia ballast specification forwarded to `core.living_mass` (#1149, #1497). */
export interface MassSpec {
  /** Intact vehicle curb mass in kg (`<= 0` or omitted keeps voxel-cell mass). */
  mass?: number
  /** Intact centre of mass in the body's grid cells (omitted keeps cell COM). */
  com?: [number, number, number]
  /** What share of the weight the front axle carries, told in place of `com`; the springs are made for it. The core holds it to 0.25 to 0.75 (#2017). */
  front?: number
  /** Intact principal moments of inertia `[ix, iy, iz]` in kg·m² (`<= 0` leaves that axis cell-computed). */
  moments?: [number, number, number]
}
/** What a motor boat is made to do (#2542, core bodies/living/boat.rs). What is left out is a stock 6 m runabout's. */
export interface BoatTune {
  /** How deep its bottom lies at rest (cells). */
  draught?: number
  /** What its propeller gathers at full throttle (cells/s²). */
  thrust?: number
  /** About how fast it goes at full throttle, on the plane (cells/s). */
  top?: number
  /** How far its leg turns at full rudder (radians). */
  rudder?: number
}
export interface Motor { front: number; grip: number; power: number; top: number; steer: number; hover: number; lift: number; upright: number; turns: number; jump: number; tough: number; feet: Foot[]; /** Optional explicit handling traits (`0..1`), decoupled from `top` and wheelbase (#307). */ sport?: number; heavy?: number; /** Optional intact mass / ballast spec wired to `living_mass` (#1497). */ mass?: MassSpec; wheels?: WheelLook }
/**
 * How a thing's drawn wheels look (page/wheels.ts), where its own were carved out of its look to turn: how many spokes,
 * whether in pairs (a Y) and how far round their outer half sweeps (radians: a turbine's curved blades), how wide a spoke is at the rim (either side
 * of its middle, of the wheel's radius: a swept one is a blade, narrow at the hub), their colour and the brake caliper's (sRGB, 0 to 1), the hub cap's, and how much of the
 * wheel the rim is (0.64 a tall tyre; 0.72 a low one). Left out, the stock five silver spokes and red calipers.
 */
export interface WheelLook {
  /** Decoupled reusable WHL1 bespoke wheel asset ID (`page/wheel-pack.ts`, #1094); when present, overrides procedural spokes with the 3-LOD bespoke wheel pack. */
  wheelId?: string
  spokes?: number; paired?: boolean; swept?: number; wide?: number; rim?: [number, number, number]; caliper?: [number, number, number]; cap?: [number, number, number]; size?: number
  /** The rim's finish, `[metallic, roughness]` of its spokes and lip: left out, polished alloy (`[0.78, 0.36]`); a painted or powder-coated wheel `[0, 0.5]`. */
  rimFinish?: [number, number]
  /** One baked hero rim centre (`bakeHeroRimCenter`, VERT_FLOATS = 15 per vertex, base64 little-endian f32) drawn on all four wheels in place of the procedural spokes. */
  rimMesh?: { count: number; dataB64: string }
  /**
   * Derived from a car's wheel spec (page/wheel-spec.ts `wheelLook`, #584): the rim design's spoke shape (`mesh`: thin
   * split spokes; `dish`: spokes deep behind the lip; `steelie`: a hubcap over a steel wheel), how deep the spokes sit
   * (`dish`, 0 flat to 1 deep) and whether a full hubcap covers them; the tyre kind's tread (`rib`, `block` or a
   * `slick`'s plain crown), shoulder roundness (0 square to 1 round) and sidewall lettering.
   */
  shape?: 'straight' | 'swept' | 'split' | 'mesh' | 'dish' | 'steelie'; dish?: number; hubcap?: boolean
  tread?: 'rib' | 'block' | 'slick'; shoulder?: number; lettering?: boolean
  /** The rear axle's look when it differs from the front's (a staggered car); its rear feet (those that do not steer) draw it. */
  rear?: WheelLook }
/** The motor's numbers in the order the core reads them (with optional trailing `[sport, heavy]` traits). */
export const numbers = (m: Motor) => Float32Array.from([
  m.front, m.grip, m.power, m.top, m.steer, m.hover, m.lift, m.upright, m.turns, m.jump, m.tough,
  ...m.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
  ...(m.sport !== undefined || m.heavy !== undefined ? [m.sport ?? 0, m.heavy ?? 0] : []),
])

/** One line of a control scheme: the keys, how they are shown, what they are said to do, and what they tell the thing. */
export interface Binding { keys: string[]; shown: string; does: string; go?: number; turn?: number; rise?: number; once?: 'roll' | 'jump' | 'leave' }
/** A control scheme: data, one of a small standard set. Keys in the first place of `keys` push the thing's way one way, in the second the other. */
export interface Scheme { name: string; verb: string; lines: Binding[] }
const LEAVE: Binding = { keys: ['KeyF'], shown: 'F', does: 'get off', once: 'leave' }
const GO: Binding = { keys: ['KeyW', 'KeyS'], shown: 'W S', does: 'forward and back', go: 1 }
const TURN: Binding = { keys: ['KeyD', 'KeyA'], shown: 'A D', does: 'left and right', turn: 1 }
const DRIFT: Binding = { keys: ['Space'], shown: 'Space', does: 'drift', rise: 1 }
const RISE: Binding = { keys: ['Space', 'KeyC'], shown: 'Space C', does: 'up and down', rise: 1 }
export const SCHEMES: Record<'drive' | 'fly' | 'hover' | 'ride' | 'boat', Scheme> = {
  drive: { name: 'drive', verb: 'drive', lines: [{ ...GO, does: 'drive and reverse' }, { ...TURN, does: 'steer' }, DRIFT, LEAVE] },
  fly: { name: 'fly', verb: 'fly', lines: [GO, { ...TURN, does: 'turn' }, RISE, LEAVE] },
  hover: { name: 'hover', verb: 'ride', lines: [GO, { ...TURN, does: 'turn' }, RISE, { keys: ['KeyQ'], shown: 'Q', does: 'roll over', once: 'roll' }, LEAVE] },
  ride: { name: 'ride', verb: 'ride', lines: [GO, { ...TURN, does: 'turn' }, { keys: ['Space'], shown: 'Space', does: 'jump', once: 'jump' }, LEAVE] },
  /** A motor boat (#2542): got into directly, from a pier or from the water, as everything but `drive` is. */
  boat: { name: 'boat', verb: 'drive', lines: [{ ...GO, does: 'throttle and reverse' }, { ...TURN, does: 'rudder' }, LEAVE] },
}
const SCHEME_ACTION_MAP: Readonly<Record<string, ActionId>> = {
  KeyW: 'moveForward',
  KeyS: 'moveBack',
  KeyA: 'moveLeft',
  KeyD: 'moveRight',
  Space: 'jump',
  KeyC: 'crouch',
  KeyF: 'vehicle',
  KeyQ: 'radio',
}
export const schemeCodeOf = (key: string | undefined): string => {
  if (!key) return ''
  const id = SCHEME_ACTION_MAP[key]
  return id ? actions.codeOf(id) : key
}
export const schemeShown = (line: Binding): string => {
  if (line.turn) return `${actions.glyph('moveLeft', 'keyboard')} ${actions.glyph('moveRight', 'keyboard')}`
  return line.keys.map((k) => {
    const id = SCHEME_ACTION_MAP[k]
    return id ? actions.glyph(id, 'keyboard') : k
  }).join(' ')
}

/**
 * A thing's `controls` as a shared world keeps it in the thing's record (the living lane's field): which scheme it
 * is driven by, how it moves, and where it last slept (its middle of mass in cells, and its turn), which the world's
 * own process writes so that a world started again can stand it up there. Data from a page or a model: checked by
 * `controlsOf` before anything uses it.
 */
export interface Controls {
  scheme: keyof typeof SCHEMES; motor: Motor
  /** Where its riders sit, each where their feet are, in its own cells from its low corner; and its size in cells, to place them by. */ seats?: [number, number, number][]; size?: [number, number, number]
  /** The driver's eye, in its own cells from its low corner: where the eye is when V puts it in the seat. */ eye?: [number, number, number]
  /** Where its riders sit, and the eye, when it is drawn as its own cells, cut (#332): its look may be taller than its body. */ bare?: Bare
  /** Its look in finer cells: each part as a `Fine` is, but its cells are kept by the server, under `kept` (`GET /world/fine/<kept>`, the sha256 of the 16-bit kinds). */ fine?: FineKept[]
  /** Portable HMS1 hero mesh descriptor & appearance for shared/replayed parity without falling back to fine voxels (#1151). */ hero?: VehicleHero
  /** Portable HSK1 mesh reference for shared/replayed parity (#1151). */ husk?: SharedHuskRef
  /** Optional explicit powertrain class. */ powertrain?: Powertrain
  /** The prize wheels (rims.ts), told by name: what they look like is each page's own. */ rims?: 'bronze'
  /** Null: no license plate, only its mounts. A plate's name is not told: every player's own car of a model would claim one plate. */ plate?: null
  /** Compact durable vehicle damage snapshot written by `world.mjs` (#1151). */ damage?: VehicleDamageSnapshot
  rest?: { at: [number, number, number]; rot: [number, number, number, number] }
  /** Written by the world the first time anyone gets on it or drives it, a rider or a rule (#245): kept in its record, so a better version of it never takes its place (make.mjs `asPut`). */ driven?: true
}
/**
 * A part of a living thing's look in cells finer than its own (#245): it rides on the body, and the body's own cells
 * of 10 cm are then not drawn. `per` of its cells lie along one of the body's (4 or 8); `low` is its low corner in
 * the body's own cells from the body's low corner (it may be fractional); `cells` are kinds laid
 * `cells[(y * d + z) * w + x]`, as base64 of the 16-bit kinds when a string.
 */
export interface Fine { size: [number, number, number]; per: number; low: [number, number, number]; cells: string | Uint16Array; /** Its detail atlas (pieces.ts `Pieces.detail`'s answer), on its outside look. */ detail?: number; /** Baked true-surface corner words (`encodeSurface` base64 or flat `[corner_idx, word]` pairs, #262). */ surface?: string | Uint32Array; /** Wheel-well profile when `cells` and `surface` were already carved off-thread (`streetfaces.ts`, #731). */ wheelProfile?: WheelProfile; /** Uncarved cells token for `o.look({ fallback })` when `cells` was already carved off-thread (`streetfaces.ts`, #731). */ carvedFallback?: Uint16Array; /** What `wear` would find in `cells` (look-kit.ts), made off the page's thread with them (#958). */ kit?: LookKit }
/** A part of a look as a shared world's record says it: its cells are fetched by `kept`, so a record of a car stays small. */
export interface FineKept { size: [number, number, number]; per: number; low: [number, number, number]; kept: string }
/** Cached outside-air masks keyed by immutable original car skin `Uint16Array` so cars of the same model compute it once. */
export const exteriorAirCache = new WeakMap<Uint16Array, Uint8Array>()
export const cachedOutsideAir = (kinds: Uint16Array, size: readonly [number, number, number]): Uint8Array => {
  let mask = exteriorAirCache.get(kinds)
  if (!mask) {
    lookWork.air++
    mask = outsideAir(kinds, size)
    exteriorAirCache.set(kinds, mask)
  }
  return mask
}

/** What finding a look's windows ahead of a crash may take of a frame (#958, living's `tendPanes`). */
export const PANE_BUDGET_MS = 1.5

/** Filters a flat `[x, y, z, ...]` glass coordinate list against `kinds` (O(|glass|) instead of O(w*h*d)). */
export const filterGlassCoords = (glass: Int16Array, kinds: Uint16Array, [w, , d]: readonly [number, number, number]): Int16Array => {
  const strideY = w * d
  const tmp = new Int16Array(glass.length)
  let out = 0
  for (let g = 0; g + 2 < glass.length; g += 3) {
    const x = glass[g], y = glass[g + 1], z = glass[g + 2]
    if ((kinds[y * strideY + z * w + x] & 15) === 11) {
      tmp[out++] = x; tmp[out++] = y; tmp[out++] = z
    }
  }
  return out === tmp.length ? tmp : tmp.slice(0, out)
}

/** A look's cells as kinds, or null if they are not as many as its size says. */
export const kindsOf = (f: Fine): Uint16Array | null => {
  let kinds = f.cells
  if (typeof kinds === 'string') {
    // Text that is not base64, or not a whole number of 16-bit kinds, is no look (it used to throw, and a thing being made never answered).
    let bytes: Uint8Array
    try { bytes = Uint8Array.from(atob(kinds), (c) => c.charCodeAt(0)) } catch { return null }
    if (bytes.length % 2) return null
    kinds = new Uint16Array(bytes.buffer)
  }
  return kinds.length === f.size[0] * f.size[1] * f.size[2] ? kinds : null
}
/**
 * What a look may be, whoever's record says it: a kept car's bake, a thing made by typing (make/alive.mjs) and a
 * look from the shared world. Each limit is on what a look costs a page, counted over the parts a page wears (a
 * part of `per` 4 or more: hero-limits.mjs `isWornLook`; the coarser levels are small and drawn far), except the
 * box of a part, which holds for every part:
 *
 * - `FINE_PARTS`: at most 8 parts.
 * - `FINE_PART_CELLS`, 5 million cells in a part's box. The box, not what is filled, is what grows the page's dense
 *   copies of a part (2 bytes a cell, held twice for a worn cabin), the smoother's Wasm (22-26 bytes a cell of the box
 *   padded 7 a side, measured in Node on the Polygon's 6.74 million cell cabin: 194 MB, peaking as the car is worn)
 *   and the shared world's dense send (door.mjs and serve.mjs `FINE_MOST`, 16 MB a part). 5 million is a ratchet just
 *   above today's largest worn part (the Polygon's cabin, cropped to its cells with its floor slab cut: 4.29 million,
 *   #584), not a phone measurement: about 150 MB of smoother and 10 MB a dense copy.
 * - `FINE_CELLS`, 12 million cells in all the worn parts' boxes.
 * - `FINE_FACES`, 1 million exposed faces (a filled cell's side on an empty cell or the box's edge) across the worn
 *   parts. Faces are what a page makes, holds on the GPU and sorts, and what the record's runs and surface words
 *   follow. Measured on the bakes of 2026-12-05: Polygon 436 thousand, Steiner 290 thousand, Furia 247 thousand.
 *
 * Filled cells are not limited: most of a solid look's cells are inside it and cost no face, no run and no GPU byte
 * (87 % of the Polygon's cabin), and a limit on them rewarded hollowing, which doubles the faces (#584).
 */
export const FINE_PARTS = 8, FINE_PART_CELLS = 5_000_000, FINE_CELLS = 12_000_000, FINE_FACES = 1_000_000
const KEPT = /^[0-9a-f]{64}$/
const cellsOf = (f: { size: readonly number[] }) => f.size[0] * f.size[1] * f.size[2]
/** Which looks a page wears is hero-limits.mjs's (`wornLooks`); the bake counts those against `lookWithin`. */
export { FINE_LOOK_PER, isWornLook, wornLooks } from "../hero-limits.mjs"
/** Which of a look's limits its parts break by their sizes alone (null for none), in words for a warning or an error. */
export function fineOver(parts: readonly { size: readonly number[]; per: number }[]): string | null {
  if (parts.length > FINE_PARTS) return `${parts.length} parts (most ${FINE_PARTS})`
  let all = 0
  for (const f of parts) {
    // Every part, worn or not: a page fetches and holds each part a shared record names.
    const n = cellsOf(f)
    if (n > FINE_PART_CELLS) return `a part of ${f.size.join('x')} is ${n} cells (most ${FINE_PART_CELLS} a part)`
    if (isWornLook(f)) all += n
  }
  return all > FINE_CELLS ? `its parts are ${all} cells (most ${FINE_CELLS} in all)` : null
}
/** Whether parts are within what a look may be, by their sizes alone. */
export const fineWithin = (parts: readonly { size: readonly number[]; per: number }[]) => fineOver(parts) === null
/** Which of a look's limits parts with `faces` exposed faces across them break (null for none), in words. */
export const lookOver = (parts: readonly { size: readonly number[]; per: number }[], faces: number) =>
  fineOver(parts) ?? (faces > FINE_FACES ? `${faces} exposed faces (most ${FINE_FACES})` : null)
/** Whether parts with `faces` exposed faces across them are within what a look may be. */
export const lookWithin = (parts: readonly { size: readonly number[]; per: number }[], faces: number) => lookOver(parts, faces) === null
/** A part's exposed faces (look-kit.ts, where the street's worker counts them too). */
export { exposedFaces }
/** A part's size and grain are what the piece drawer can draw: at most 1023 cells a side. */
const fineShape = (f: Partial<Fine>) => finite(f.size, 3) && f.size.every((v) => Number.isInteger(v) && v > 0 && v <= 1023) && typeof f.per === 'number' && Number.isInteger(f.per) && f.per >= 1 && f.per <= 16 && finite(f.low, 3)
/** A number the core can read: finite as the 32-bit number it becomes there (1e300 is finite here and endless there, and the core then takes none of the motor). */
const real = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(Math.fround(x))
const finite = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(real)
/** A record's `controls`, if it is one that can be used; else null. The core clamps every number of the motor. */
export function controlsOf(value: unknown): Controls | null {
  const c = value as Partial<Controls> | null, m = c?.motor as Partial<Motor> | undefined
  if (!c || typeof c !== 'object' || typeof c.scheme !== 'string' || !Object.hasOwn(SCHEMES, c.scheme) || !m || typeof m !== 'object') return null
  const plain = ['front', 'grip', 'power', 'top', 'steer', 'hover', 'lift', 'upright', 'turns', 'jump', 'tough'] as const
  if (!plain.every((k) => real(m[k])) || !Array.isArray(m.feet) || m.feet.length > 16) return null
  const feet: Foot[] = []
  for (const f of m.feet as Partial<Foot>[]) {
    if (!f || !finite(f.at, 3) || !real(f.reach)) return null
    feet.push({ at: [f.at[0], f.at[1], f.at[2]], reach: f.reach, steers: f.steers === true, drives: f.drives === true })
  }
  const rawMass = m.mass && typeof m.mass === 'object' ? (m.mass as Partial<MassSpec>) : undefined
  const massSpec: MassSpec | undefined = rawMass
    ? (() => {
        const out: MassSpec = {}
        if (real(rawMass.mass) && rawMass.mass > 0) out.mass = rawMass.mass
        if (finite(rawMass.com, 3)) out.com = [rawMass.com[0], rawMass.com[1], rawMass.com[2]]
        if (finite(rawMass.moments, 3)) out.moments = [rawMass.moments[0], rawMass.moments[1], rawMass.moments[2]]
        if (real(rawMass.front) && rawMass.front > 0 && rawMass.front < 1) out.front = rawMass.front
        return Object.keys(out).length ? out : undefined
      })()
    : undefined
  const traits = { ...(real(m.sport) ? { sport: m.sport } : {}), ...(real(m.heavy) ? { heavy: m.heavy } : {}), ...(massSpec ? { mass: massSpec } : {}) }
  const motor = { ...Object.fromEntries(plain.map((k) => [k, m[k]])), ...traits, feet } as unknown as Motor
  const rest = c.rest && finite(c.rest.at, 3) && finite(c.rest.rot, 4) ? { at: [...c.rest.at] as [number, number, number], rot: [...c.rest.rot] as [number, number, number, number] } : undefined
  const seats = Array.isArray(c.seats) && c.seats.length <= 8 && c.seats.every((s) => finite(s, 3)) && finite(c.size, 3) ? { seats: c.seats.map((s) => [s[0], s[1], s[2]] as [number, number, number]), size: [...c.size!] as [number, number, number] } : {}
  const fine = Array.isArray(c.fine) && c.fine.length <= FINE_PARTS && c.fine.every((f) => f && fineShape(f) && typeof f.kept === 'string' && KEPT.test(f.kept)) && fineWithin(c.fine) ? { fine: c.fine.map((f) => ({ size: [...f.size] as [number, number, number], per: f.per, low: [...f.low] as [number, number, number], kept: f.kept })) } : {}
  const eye = finite(c.eye, 3) ? { eye: [...c.eye] as [number, number, number] } : {}
  const b = c.bare, bare = b && Array.isArray(b.seats) && b.seats.length <= 8 && b.seats.every((s) => finite(s, 3)) && (b.eye === undefined || finite(b.eye, 3)) ? { bare: { seats: b.seats.map((s) => [s[0], s[1], s[2]] as [number, number, number]), ...(b.eye ? { eye: [b.eye[0], b.eye[1], b.eye[2]] as [number, number, number] } : {}) } } : {}
  const hero = c.hero !== undefined ? heroControlsOf(c.hero) : null
  const husk = c.husk !== undefined ? huskControlsOf(c.husk) : null
  const powertrain = c.powertrain === 'combustion' || c.powertrain === 'electric' || c.powertrain === 'scooter' ? c.powertrain : undefined
  const damage = c.damage !== undefined ? damageOf(c.damage) : null
  // A car saved before cars were told their weight (#2017) is told it here, or it would weigh 27 of the same car made since.
  return { scheme: c.scheme, motor: withCurb(motor, husk?.id), ...seats, ...eye, ...bare, ...fine, ...(hero ? { hero } : {}), ...(husk ? { husk } : {}), ...(powertrain ? { powertrain } : {}), ...(c.rims === 'bronze' ? { rims: 'bronze' as const } : {}), ...(c.plate === null ? { plate: null } : {}), ...(damage ? { damage } : {}), ...(rest ? { rest } : {}), ...(c.driven === true ? { driven: true as const } : {}) }
}

/**
 * Whether words ask to drive a thing already made, pointed at and nothing more ("make it drivable", "let me drive
 * it", "make this driveable"). When what is aimed at is the asker's own made thing and not alive (the helper says:
 * make.mjs `aimed`), the page sends them to the helper as a thing (page/making.ts), and the helper brings it to life
 * where it stands (helper.mjs); aimed at anything else they are read as any words are. One rule for both. Words
 * that name what they mean ("make the dragon alive", "can I ride the horse") or say more ("drive it off the cliff", "let me drive it home")
 * are not this: they go where such words always went (a new thing, the realm's rules).
 */
export const asksToDrive = (text: string) => /^\s*(please\s+)?((make|turn)\s+(it|this|that)(\s+one)?\s+(into\s+something\s+)?(drivable|driveable|drive-able|rideable|ridable)|(let|can|could|may)\s+(me|i)\s+(drive|ride)\s+(it|this|that)(\s+one)?)\s*[.!?]?\s*$/i.test(text)

/** Acoustic & driving powertrain class for wheeled vehicles. */
export type Powertrain = 'combustion' | 'electric' | 'scooter'

/** Resolves a vehicle's powertrain from its explicit tag or recognizable SF vehicle name. */
export function powertrainOf(thing: { name?: string; powertrain?: Powertrain } | null | undefined): Powertrain {
  if (thing?.powertrain) return thing.powertrain
  const n = (thing?.name ?? '').toLowerCase()
  if (/\bj[äa]ger t-pose\b/.test(n.normalize('NFC'))) return 'electric'
  if (/\b(e-?scooter|scooter|voltzip|kick ?scooter)\b/.test(n)) return 'scooter'
  if (/\b(paymo|robotaxi|electric|ev|pious|hybrid|marconi)\b/.test(n)) return 'electric'
  return 'combustion'
}

/** A thing to bring to life: its cells (one kind each, laid out x, then z, then y), size and low corner in the world's cells, how it moves and how it is driven. */
/** Where a thing's riders sit and the driver's eye is, in its own cells from its low corner. */
export interface Bare { seats: [number, number, number][]; eye?: [number, number, number] }
export interface Making {
  name: string; cells: Int32Array; size: [number, number, number]; low: [number, number, number]; motor: Motor; controls?: keyof typeof SCHEMES; take?: boolean
  /** The library model, where known, independent of paint and service names. */
  modelId?: string
  hero?: VehicleHero
  /** Optional portable HSK1 pack reference preserved across shared/replayed spawns (#1151). */ husk?: SharedHuskRef
  /** Optional explicit powertrain class (defaults via `powertrainOf(thing)` from name). */ powertrain?: Powertrain
  /** Its look in finer cells, drawn riding on the body in place of the body's own cells (until it breaks). */ fine?: Fine[]
  /** Whose license plate it wears (`HuskCarPose.plate`): a name keeps one plate on a car made again; null leaves the mounts bare (#2326). */ plate?: string | null
  /** Off-thread sculpted look that swaps in over the coarse stand-in body as soon as the worker finishes (#255). */ finePending?: Promise<Fine[]>
  /** Where its riders sit, and the driver's eye, in its own cells from its low corner (as `Controls` has them). */ seats?: [number, number, number][]; eye?: [number, number, number]
  /** The same when it is drawn as its own cells, cut (#332), if not where its look has them. */ bare?: Bare
  /** True only for ambient street traffic or parked cars woken by street.ts (eligible for tier vehicle caps); kept, summoned, and owned vehicles omit this and are never auto-retired (#255). */ ambient?: boolean
  /** True when the vehicle is parked / engine off (running DRLs and tail lamps off); defaults to true for driveable vehicles until mounted unless explicitly false (workbench / AI traffic). */ parked?: boolean
  /** True when a patrol vehicle's emergency lightbar strobes are active; defaults to false until mounted or explicitly enabled. */ strobes?: boolean
  /** Where its record says its wheels are (`wheelProfile`, a body baked from a wheel manifest, #961): its arches are carved and its wheels drawn as said, not measured off its look. */ ownWheels?: WheelProfile
  /** In a shared world: a car for the valet to bring (#2447), and the places it may stand, best first. It is then a body from the start, and no cells of the world. */ spots?: readonly Spot[]
  /** Rest-space box for a coarse-only HSK1 mesh car (`husk-street.ts`), skipping 2.5 cm fine voxel skins (#1141). */
  coarseMesh?: { readonly size: [number, number, number]; readonly per: number; readonly low: [number, number, number] }
}
/**
 * Whether `living.ts` should project dynamic police emergency flasher point lights for a living vehicle:
 * only when the player is actively driving a live patrol car wearing its patrol livery (`liveryOn`)
 * with its emergency strobes enabled (`strobesOn`).
 * Civilian Caliber Interceptors (`liveryOn === false`) and parked patrol cars (`!isRiding`) stay dark;
 * AI-driven emergency vehicles emit their own flashers in `street.ts`.
 */
export function shouldEmitPatrolFlashers(isRiding: boolean, alive: boolean, liveryOn: boolean | undefined, strobesOn = true): boolean {
  return isRiding && alive && Boolean(liveryOn) && Boolean(strobesOn)
}
/** Hold duration (seconds) that distinguishes a horn hold from a quick click on a police car. */
export const POLICE_HONK_HOLD_S = 0.25
/** Per-ride state for police car honk/siren/lightbar controls. */
export interface PoliceHornSirenState {
  sirenOn: boolean
  sirenYelp: boolean
  hornOn: boolean
  honkWas: boolean
  honkHeldS: number
  holdTriggered: boolean
}
/** Initial police honk/siren state (siren, fast yelp, and horn all off). */
export const createPoliceHornSirenState = (): PoliceHornSirenState => ({
  sirenOn: false, sirenYelp: false, hornOn: false, honkWas: false, honkHeldS: 0, holdTriggered: false,
})
/**
 * Advances police car honk/siren/lightbar controls for one frame:
 * - Click honk (< 0.25 s): toggles wailing siren & flashing lights on/off.
 * - Hold honk (>= 0.25 s) with sirens on: enables fast siren (yelp) while held, returning to wail on release.
 * - Hold honk (>= 0.25 s) with sirens off: sounds the police car horn while held.
 * Non-police vehicles pass `wantHorn` straight through to `hornOn`.
 */
export function stepPoliceHornSiren(s: PoliceHornSirenState, isPolice: boolean, wantHorn: boolean, dt: number): PoliceHornSirenState {
  if (!isPolice) {
    s.sirenOn = false; s.sirenYelp = false; s.hornOn = wantHorn
    s.honkWas = wantHorn; s.honkHeldS = 0; s.holdTriggered = false
    return s
  }
  if (wantHorn) {
    if (!s.honkWas) {
      s.honkHeldS = 0
      s.holdTriggered = false
    } else {
      s.honkHeldS += Math.max(0, dt)
      if (!s.holdTriggered && s.honkHeldS >= POLICE_HONK_HOLD_S) {
        s.holdTriggered = true
        if (s.sirenOn) {
          s.sirenYelp = true
          s.hornOn = false
        } else {
          s.hornOn = true
        }
      }
    }
  } else {
    if (s.honkWas) {
      if (!s.holdTriggered) {
        s.sirenOn = !s.sirenOn
        s.sirenYelp = false
        s.hornOn = false
      } else {
        s.hornOn = false
        s.sirenYelp = false
      }
    } else {
      s.hornOn = false
      s.sirenYelp = false
    }
    s.honkHeldS = 0
    s.holdTriggered = false
  }
  s.honkWas = wantHorn
  return s
}
/** What a thing was asked to do and was measured doing (its record's `facts`, make/alive.mjs): names of numbers. */
export interface Facts { asked?: Record<string, number>; measured?: Record<string, number> }
/** A record's facts as one line for a card: its top speed and 0 to 100, as measured or else as asked ("240 km/h, 0 to 100 in 6.3 s"), or ''. */
export function factsLine(value: unknown): string {
  const f = value as Facts | null, pick = (name: string) => [f?.measured?.[name], f?.asked?.[name]].find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
  if (!f || typeof f !== 'object') return ''
  const top = pick('top_kmh'), sprint = pick('zero_to_100_s')
  return [top !== undefined ? `${Math.round(top)} km/h` : '', sprint !== undefined ? `0 to 100 in ${sprint.toFixed(1)} s` : ''].filter(Boolean).join(', ')
}
/** Measured interior cabin envelope around a driver's seat (in vehicle local 10 cm body cells) so a seated rider stays strictly inside the roof, floorpan, and doors. */
export interface CabinFit {
  /** Local seat floor anchor [x, y, z] where the seated figure's feet root sits. */
  seat: [number, number, number]
  /** True when the vehicle has a roof overhead at the driver's seat (cars, SUVs, vans, trucks); false for open vehicles (karts, scooters, mopeds, brooms, rafts). */
  enclosed: boolean
  /** Top surface of the cabin floorpan in local cells. */
  floorY: number
  /** Lowest interior roof/glass lining above the head zone in local cells. */
  ceilY: number
  /** Clear lateral half-width from the seat center to the nearest door/glass wall in local cells. */
  halfW: number
}

export interface Thing extends Making { id: number; alive: boolean; /** How much of a ghost it is, 0 to 1: somebody in passive mode drives it (ghost-look.ts). */ ghost?: number; /** In a shared world: nobody at this page can hurt it, by the server's word: whoever drives it is passive, or this page's person is and somebody drives it (rules/passive.mjs). */ spared?: boolean; /** Why a shared world's valet did not bring it, in words for the player. */ refused?: string; /** True when vanished by the ambient vehicle cap rather than broken (so unmoved parked slots are not permanently marked gone, #255). */ retired?: boolean; /** One line of what it was measured doing, for its card (`factsLine`). */ facts?: string; /** In a shared world: its look's parts as its record says them, fetched from the world. */ kept?: FineKept[]; /** In a shared world: the id of its record there. */ ref?: string; /** How it is doing, as the solver last said: its speed along its front (cells a second), feet on the ground, touches, what it is told. */ state?: Told['live'][number]; /** The count of answers that moved time when it was last told of (`Living.asleep`). */ toldAt?: number; /** Where its first rider sits, from its middle, in its own cells (its record's `seats`): for drawing whoever rides it from this page. */ seat?: [number, number, number]; /** Measured cabin interior envelope from `fitCabin`, kept once the look is worn. */ cabin?: CabinFit; /** Measured wheel-well dimensions from carving static wheels out of a fine look (wheels.ts). */ wheelProfile?: WheelProfile; /** Its look and wheels are not drawn: whoever woke it still draws it as its hero mesh (street-mesh.ts, #584) until its own hero is ready. */ lookHeld?: boolean; /** Latest durable damage snapshot received from `world.mjs` (#1151). */ durableDamage?: VehicleDamageSnapshot; /** Last durable damage revision reconciled onto this vehicle's visual state (#1151). */ appliedDamageRev?: number; /** Prefix count of `durableDamage.impacts` already reconciled (#1151). */ appliedSnapImpacts?: number; /** Live impacts applied via transient `STRUCK`/`hit` not yet matched to a durable snapshot entry (#1151). */ unmatchedLiveImpacts?: { at: [number, number, number]; speed: number }[]; /** Front-left (driver) door swing angle in radians (`0` closed, #1279). */ doorFL?: number; doorFR?: number; /** The rear ones. */ doorRL?: number; doorRR?: number; /** Optional 32-bit HERO_PART_ID visibility override for HSK1 meshes (e.g. Bay 2 frunk reveal). */ partMask?: number; /** 6-bit authoritative `vehicle.rs` detached panels bitmask persisted even when `looks: []` (#2166). */ detachedPanels?: number; /** 4-bit shattered glass zone bitmask (`0: front, 1: rear, 2: left, 3: right`) persisted even when `looks: []` (#2166). */ shatteredGlass?: number; /** Live per-wheel tire puncture/deflation/shredding state streamed from `mover.ts` / `world.mjs` (#2168). */ tireState?: { pressure: [number, number, number, number]; punctured: number; shredded: number }; /** Per-pane shattered bitmask (`1 << SCULPTED_PANE_ID`) for single-fire sculpted glass shard bursts (#2186, #2189). */ shatteredPaneMask?: number }

/**
 * The Race Tuner's handling and camera knobs (race-tuner.ts `KNOBS`) as the driven car takes them. The defaults change
 * nothing. Read live each frame; `tireGrip` reaches the core as new motor numbers when it or the car changes.
 */
export interface DriveTune {
  /** Multiplies the motor's grip. */
  tireGrip: number
  /** -1 softens the handbrake at speed (plants the rear), +1 adds a little automatic handbrake in hard turns (the rear steps out early). */
  driftBias: number
  /** 1: the driver holds, steers and catches a slide. 0: it slides as it did before, kept to compare with (#2017). */
  slideHold: number
  /** 1: a car with the speed for it goes through a fence, a pane or a thin wall. 0: it stops there as it did before, kept to compare with (#2017). */
  breakThrough: number
  /** 1: a car whose maker says where its weight is carries it there. 0: it is where its cells are, as before, kept to compare with (#2017). */
  weightBalance: number
  /** Exponent on the steering input's size. */
  steerCurve: number
  /** Multiplies how fast the chase eye follows the car's heading. */
  chaseSpring: number
  /** Degrees added to the chase eye's field of view. */
  chaseFov: number
  /** Multiplies how far behind the car the chase eye sits. */
  chaseDistance: number
  /** Metres added to the chase eye's height above the car. */
  chaseHeight: number
  /** Degrees added to the chase eye's base pitch. */
  chasePitch: number
  /** Multiplies how far a crash or a landing throws the eye outside the car, the way its own weight would take it. 0: it only shakes, as it did before, kept to compare with (#2017). */
  chaseJolt: number
  /** 1: tyre sound, smoke, marks, rumble, revs and the drawn wheels go by what each wheel does (tyres.ts). 0: by the old guess from the car's motion and the keys, kept to compare with (#2017). */
  tyreCues: number
  /** 1: a crash is answered once, by what it took of the car. 0: by how fast the two were closing, for every meeting told, kept to compare with (#2017). */
  crashFeel: number
}
export const DEFAULT_DRIVE_TUNE: Readonly<DriveTune> = {
  tireGrip: 1,
  driftBias: 0,
  slideHold: 1,
  breakThrough: 1,
  weightBalance: 1,
  steerCurve: 1,
  chaseSpring: 1,
  chaseFov: 0,
  chaseDistance: 1,
  chaseHeight: 0,
  chasePitch: 0,
  chaseJolt: 1,
  tyreCues: 1,
  crashFeel: 1,
}

/** The steering input shaped by the tuner's curve: `sign(turn) * |turn|^curve`. */
export const curveSteer = (turn: number, curve: number): number =>
  turn === 0 || curve === 1 ? turn : Math.sign(turn) * Math.abs(turn) ** curve

/**
 * The handbrake (`rise`) the tuner's drift bias leaves (the core reads `rise` 0..1 as the rear axle's handbrake, living.rs).
 * Positive: in a hard turn (|turn| past 0.35) on the throttle above 45 km/h, a light handbrake up to `0.4 * bias` unlocks
 * the rear early. Negative: above 25 km/h the player's own handbrake is softened by up to 60 %, so a slide is harder to
 * start (a standing burnout is untouched). Zero returns `rise` as it is.
 */
export function driftRise(rise: number, turn: number, go: number, kmh: number, bias: number): number {
  if (bias > 0) {
    const a = Math.abs(turn)
    if (kmh > 45 && go > 0.2 && a > 0.35) return Math.max(rise, Math.min(1, bias * 0.4 * Math.min(1, (a - 0.35) / 0.45)))
    return rise
  }
  if (bias < 0 && rise > 0 && kmh > 25) return rise * (1 + 0.6 * bias)
  return rise
}

/** Lateral slip at which a tyre lays rubber that lasts (decals.ts `tireSkid`): the slide's own slip, not burnout or lock-up. */
export const RUBBER_SLIP = 0.18

/** Zero-GC per-frame visual snapshot of the driven hero car for speed optics, aero vortices, and Mach-diamond exhausts (#1567). */
export interface DrivingVisuals {
  readonly center: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly halfExtents: readonly [number, number, number]
  readonly wheels: readonly (readonly [number, number, number, number])[]
  readonly aeroAnchors: readonly (readonly [number, number, number])[]
  readonly exhaustTips: readonly (readonly [number, number, number])[]
  readonly exhaustDir: readonly [number, number, number]
  readonly kmh: number
  readonly slip: number
  readonly drifting: boolean
  readonly boosting: boolean
  readonly boostEnergy: number
  readonly rainWet: number
}

export interface Living {
  /** Brings a thing to life. Resolves when the solver has made it; its id is 0 if it could not. */
  spawn(making: Making): Promise<Thing>
  /** What the solver said: things made, things broken, what struck what. */
  heard(answer: Answer, told: Told): void
  /** A frame: what the keys ask of the thing ridden, the cue for one near, and where the eye is if it rides. True while it rides (the eye is then not the page's to move). */
  frame(dt: number): boolean
  /** Gets on a thing, or off (null). */
  /** `byPlayer`: the player asked for this (F, Triangle or the wheel), so a seat they get is a first entry (#1277). */
  mount(thing: Thing | null, opts?: { suppressDismount?: boolean; keepEyePosition?: boolean; byPlayer?: boolean; /** Which seat (#2447): the driver's when none is said. */ seat?: Seat; /** The world has given the seat already: it is not asked again. */ granted?: boolean; /** Keys held at the wheel stay held on foot. */ keepHeld?: boolean }): void
  /** Which seat this page's person is in, or null on foot; and what they drive: `riding`, unless they are a passenger (#2447). */
  readonly seat: Seat | null
  readonly driving: Thing | null
  /** The seats a thing has, by name, and who else sits in it. */
  seats(thing: Thing): { seat: Seat; n: number; at: [number, number, number] }[]
  company(thing: Thing): Aboard[]
  /** Asks the world for a seat of a thing, and sits down in it. Someone who rides it already moves over. */
  board(thing: Thing, seat: Seat): Promise<boolean>
  /** Whether the eye of whoever rides from this page is in the seat (V): their own figure is then not drawn. */
  readonly inside: boolean
  /** Whether the behind-the-wheel driver's seat camera is enabled (`?seat=1` or Experimental Settings toggle). */
  readonly seatEnabled: boolean
  /** Enables or disables the behind-the-wheel driver's seat camera live (exiting the seat immediately when disabled). */
  setSeat(enabled: boolean): void
  /** Puts the eye of whoever rides in the seat (true) or behind (false), as V does. */
  view(inside: boolean): void
  /** A living thing's look as drawn now, for a check: how big a cell of its own body is drawn (0: not drawn; null: no body), and each part of its fine look, where its low corner is (the world's cells), its turn and how big a cell of it is drawn. */
  /** A living thing's body piece, worn pieces, and unified mesh-damage state (husk-car.ts, #961, #1141). */
  pieces(thing: Thing): {
    body: Piece | undefined
    worn: Piece[]
    partMask?: number
    shatteredGlass?: number
    planes?: readonly HeroPlane[]
    coarseLive?: { readonly kinds: ArrayLike<number>; readonly size: readonly [number, number, number]; readonly origin: readonly [number, number, number]; readonly revision: number; readonly pristine?: ArrayLike<number>; readonly pristineSize?: readonly [number, number, number] }
    carved?: boolean
    panelHealth?: readonly number[]
    detachedPanels?: number
    wheelHealth?: readonly number[]
    detachedWheels?: number
    tirePressure?: readonly number[]
    tireShredded?: number
    hullCrush?: readonly number[]
    front?: 0 | 1 | 2 | 3
    wrecked?: boolean
    speedMps?: number
    grounded?: boolean
  }
  look(thing: Thing): { body: number | null; parts: { pos: [number, number, number]; rot: [number, number, number, number]; cell: number; size: [number, number, number]; low: [number, number, number]; per: number; cracks: (readonly [number, number, number] | null)[] | null }[] }
  /** Where whoever rides from this page sits now, which way they face (world yaw & local seat yaw; 0 is north), the vehicle's full 3D orientation quaternion (`frame`), and cabin-fit metadata for enclosed vehicles so the rider stays strictly inside the roof, floorpan, and doors. Null when nobody rides. */
  readonly rider: { at: [number, number, number]; yaw: number; localYaw: number; frame: [number, number, number, number]; enclosed: boolean; cabinHeight?: number; cabinHalfW?: number; /** A passenger: no wheel in their hands. */ passenger?: boolean; steeringGrip?: { readonly left: [number, number, number]; readonly right: [number, number, number] } } | null
  /** Lets go of every living thing, as the solver does when it forgets the world (mover.ts `forget`): whoever rides is set down, looks are put away, and a spawn still waiting is answered as not made. */
  forget(): void
  /** Tells a thing what to do as its rider would, for a check or a script: held for a second unless said again. */
  drive(thing: Thing, go: number, turn: number, rise: number, once?: 'roll' | 'jump', boost?: boolean): void
  /** Sets a thing still at a place (its middle, cells) turned so (a quaternion): one brought to life where it was drawn standing (#450). On this page's own solver only. */
  place(thing: Thing, at: readonly [number, number, number], rot: readonly [number, number, number, number]): void
  /** Hinge and palm contacts in body cells, when the driver's panel has loaded. */
  driverDoor?(thing: Thing): import('../car-entry.ts').DriverDoor | undefined
  heroStatus(thing: Thing): { status: string; error?: string }
  /** The looks worn lately and what each was (#958, `wear`), and the street's kits made ahead (look-kit.ts `kitStats`): read by the play gate. */
  readonly arrivals: { worn: readonly { kit: boolean; late: boolean; ms: number; at: number; scans: number; cells: number; faces: number; glass: number; dents: number; windows: number }[]; kits: typeof kitStats; readonly occupancy: null }
  /** Takes a thing out of the world at once, leaving nothing (a parked car that is drawn again where it stood, #450). On this page's own solver only. */
  vanish(thing: Thing, opts?: { suppressDismount?: boolean }): void
  /** Whether a thing was cut and lives on (#332), as the core said on its last birth: drawn as its own cells, never its look. */
  carved(thing: Thing): boolean
  /** So much speed given to a thing at once (cells a second): thrown by a blast it was not alive for. On this page's own solver only. */
  kick(thing: Thing, speed: readonly [number, number, number]): void
  /**
   * Drives a car along a line itself (#712, core bodies/pilot.rs), stepped with the physics: `line` x, z pairs in the
   * world's cells (null keeps the line it has), held `offset` cells right of it at `speed` cells a second. What its
   * rider's keys and pad say is not heard meanwhile. `off` takes the pilot away: the car is the rider's again, as it
   * moves. On this page's own solver only (false in a shared world). `follow`: hold `gap` cells behind thing `lead`
   * along the line instead (core pilot.rs `Follow`), `speed` then a cap; null stops following.
   */
  pilot(thing: Thing, line: Float32Array | null, offset: number, speed: number, follow?: { lead: Thing; gap: number } | null): boolean
  /** Takes the pilot off a car (`pilot`): from the next step it does what its rider says. */
  unpilot(thing: Thing): void
  readonly things: Thing[]
  readonly riding: Thing | null
  /** The car they got out of last while nobody has moved it since: until it has come to rest it goes on as they left it,
   * and knocks down whoever it meets (#1405). */
  readonly left: Thing | null
  /** The thing near enough to get on. */
  readonly near: Thing | null
  /** The last impacts told, newest last (at most 64). */
  readonly struck: Struck[]
  /** Where a thing is: its middle of mass (cells), how it is turned, and which way its front points along the ground. */
  where(thing: Thing, source?: 'solver'): { at: [number, number, number]; rot: [number, number, number, number]; front: [number, number, number]; com?: readonly [number, number, number]; size?: readonly [number, number, number] } | null
  /** True once the solver has gone on without a word of this one: it tells of every thing that is awake. No answer is no sign of sleep: it stays false while the solver stands still, and from `place` until it is told of again. */
  asleep(thing: Thing): boolean
  /** Transforms a local point in a thing's own `[0..size]` cell box into world cells, or null if not yet placed. */
  placeLocal?(thing: Thing, local: readonly [number, number, number]): [number, number, number] | null
  /** The eight corners of a thing's own box where they are now (cells), or null: what the controls keep off while it is ridden (play-hud.ts). */
  corners(thing: Thing): [number, number, number][] | null
  /** The Race Tuner's handling and chase-camera knobs (race-tuner.ts), read live; the defaults change nothing. */
  readonly tune: DriveTune
  /**
   * What a race asks of the driven car (features/racing.ts): `hold` keeps it on the grid (no throttle, handbrake on)
   * through the countdown, and `boost`, when not null, is the race's say over the boost in place of Shift (its nitrous
   * and launch own it). `keep` (#704) asks the core to spare the driven car from a blow that would break it: it is
   * marked wrecked instead (`Thing.state.wrecked`) and the race puts it back on the course (`refit`), so a race never
   * leaves its driver on foot. Off a race: false, null and false, and nothing is changed.
   */
  readonly race: { hold: boolean; boost: boolean | null; keep: boolean }
  /** Live driving telemetry while driving a wheeled vehicle, or null. */
  readonly telemetry: { kmh: number; gear: number; rpm: number; slip: number; drifting: boolean; cam: DriveCamMode; fovAdd: number; boost: number; boosting: boolean; burnout: number; surface: 'paved' | 'wet' | 'offroad' } | null
  /** The camera of the driven car, or null: how far its shake can have moved the eye (metres), and how much of its way back the eye has (0..1). */
  readonly driveCam?: { readonly shakeM: number; readonly room: number } | null
  /** Live hero-vehicle chassis OBB, wheel spheres, mirror/spoiler aero anchors & exhaust tips while driving (#1567). */
  readonly drivingVisuals?: DrivingVisuals | null
  /** First-person cockpit immersion state (inertia, windshield rain/wipers, night dash glow). */
  readonly cockpit: CockpitState
  /** Projects the live 3D windshield aperture polygon & shatter state into 1st-person cockpit rain clipping (#2186, #2189). */
  syncCockpitWindshield?(view: import('../march.ts').View, aspect: number): void
  /** How a vehicle's look is dented (#37, #1147, crash-field.ts): the damage state of its first part, or null if never struck hard. */
  damage(thing: Thing): DeformState | null
  /** Applies an impact directly to a vehicle's look (#61), or queues it until its look arrives: used when crashing into street cars. `by`: what it did to the vehicle's speed (world axes, cells a second), where the caller did that and no contact of the core's will tell of it. Its driver feels that (#2017). */
  hit(thing: Thing, worldHit: readonly [number, number, number], worldNormal: readonly [number, number, number], speed: number, push?: number, by?: readonly [number, number, number]): void
  /** Resolves a firearm bullet strike on a vehicle's mounted glass panes (#2266): shatters tempered side/rear glass via #2186 or opens a growing laminated windscreen hole + crack web. Returns null if the shot hit body steel or an already-shattered pane. */
  hitGlass?(
    thing: Thing,
    worldHit: readonly [number, number, number],
    worldNormal?: readonly [number, number, number],
    rayOrigin?: readonly [number, number, number],
    rayDir?: readonly [number, number, number],
  ): {
    readonly paneId: number
    readonly glassType: 'laminated' | 'tempered'
    readonly shattered: boolean
    readonly crackWebCount: number
    readonly hitWorld: readonly [number, number, number]
    readonly normalWorld: readonly [number, number, number]
  } | null
  /** Restores the look and, on this page's solver, repairs its hull and wheels lost in crashes. */
  repair(thing: Thing): void
  /** A repair that leaves `wear` (0..1) of the chassis' crumple reserve spent (#704: a racer's car put back on the
   * course partly repaired). Its look is made whole, so a fire under the bonnet goes out. */
  refit(thing: Thing, wear: number): void
  /** Live wheel-animation inputs while driving a wheeled vehicle, or null (wheels.ts). */
  /** How a car is driven by touch (drive-touch.ts): its scheme, its settings and the Controls sheet. */
  readonly touch: DriveTouch
  readonly wheelDrive: { id: number; steer: number; throttle: number; brake: number; handbrake: boolean; fwdSpeed: number; latSpeed: number; slip: number; drifting: boolean; burnout: number; pinned: boolean; decel: number; /** Each wheel's own rim speed (cells a second), where the core has told it. */ rims?: ArrayLike<number> } | null
  /** Appends the active driven vehicle's dynamic lights (headlights, taillights, brake, reverse, boost) for unified scene lighting. */
  lights(sink: LocalLightSink): void
  /** Appends live shared/local vehicles carrying an HSK1 `husk` reference for `id` into `out` (deduplicated by body key, #1151). */
  huskCars(id: string, out: HuskCarPose[]): HuskCarPose[]
  /** Writes the nearest need (cells) of each mesh model a living car wears into `out`, for husk-residency.ts. */
  huskNeeds(eye: readonly number[], out: Map<string, number>): void
  /** Active fine-skinned vehicle debris chunks, breakaway panels, and charred wreck hulks tracked for destruction (#584). */
  chunks(): {
    id: number
    parentId: number
    cutKind: number
    charred: number
    per: number
    size: [number, number, number]
    /** Optional rest-cell box offset relative to `piece.pos` when `piece` stays anchored at the full rest origin (#1141). */
    boxOff?: [number, number, number]
    texOffset: [number, number, number]
    piece: Piece
    hulkWheels?: { size: [number, number, number]; low: [number, number, number]; bornLow: [number, number, number]; motor: Motor; wheelProfile?: WheelProfile }
  }[]
}

export const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const
/** The eye's yaw that looks along each front in a thing's own cells (the eye's own straight ahead is -z). */
export const AHEADS = [Math.PI / 2, -Math.PI / 2, Math.PI, 0]
/** How high a sitting person's eye is over where their feet are (cells): the seat is where the feet are. */
export const SITTING_EYE = 12
/** How far outside its thing's own box a driver's eye may be (cells). */
export const EYE_OUT = 6
/** How fast a vehicle must close on what it strikes to be dented (cells a second: 1.8 m/s), and to throw sparks and chips (2.8 m/s). */
export const DENTS_FROM = 18, CRASH_FROM = 28
/** How near the eye a damaged engine must be to steam or smoke (cells). */
export const ENGINE_SEEN = 900
/** How far round a driver's eye and each seat the look is kept from being bent into (cells): the head as it turns and leans. */
export const HEAD_ROOM = 2
export const turned = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}

/** How far ahead of the driver's eye nothing of its own but glass may be (cells): a head's room before the windscreen, the dash or a wheel. */
export const EYE_CLEAR = 3.5
/**
 * Where a driver's eye sees out from (#74): `eye` itself where, through its windscreen (20 degrees to either side,
 * from 12 degrees down to 8 up), nothing of its own but glass is within `EYE_CLEAR` and no cell is within a head's
 * width of it; else the nearest place that is so, forward first along its front, then back and up and down. A
 * kept car's eye may be over its own seat's back (the street's blue saloon: its seat filled the lower half of the
 * picture, 3 cm under the eye). Null where the eye is clear already, or no place near is.
 */
