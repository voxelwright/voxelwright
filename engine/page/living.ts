import type { PanelCrumbHeat } from './crumbs.ts'
import { actions, type ActionId } from './actions.ts'
import { getActiveSimClock } from './runtime/sim-clock.ts'
import { enterGap, enteredVehicle, offerEnter, type Footprint } from './hud-enter.ts'
import { brandForVehicle } from './brands.ts'
import { HERO_ALL_PARTS, HERO_PART_ID, isWornLook } from './hero-limits.mjs'
import { clipHeroPlane, detachedPanelsPartMask, mechanicalOwnership, panelPartMask, releaseWornHero, remapCoarseClip, updateHeroOccupancy, type CoarseOccupancyGrid, type HeroSubMeshDescriptor, type VehicleHero, type HeroOwnership, type WornHero } from './hero-vehicle.ts'
import { coarsePlaneToHeroPlane, damageOf, heroControlsOf, huskControlsOf, resolveHeroControls, type SharedHuskRef, type VehicleDamageSnapshot } from './vehicle-damage.ts'
import type { HeroPlane, HeroRenderer, HeroSkin } from './hero-mesh.ts'
import { huskStreet, type HuskCarPose } from './husk-car.ts'
// Living things on the page (#245): a thing that is a body for as long as it lives (the core's
// bodies/living.rs), that a person can get on and drive. The page decides nothing about how it
// moves: it says what the keys ask (go, turn, rise, roll, jump) again and again, and the solver's
// motor does the rest. A thing's motor and its control scheme are data, so a model can write
// them with the thing; nothing here is run.
import { AHEAD, clearWay, roomAfter, standsBy } from './eye.ts'
import { BUDGET, DEVICE } from './bay.ts'
import { cockpit, type CockpitState } from './cockpit.ts'
import { CRASH_IMPACT_FLOATS, CRASH_WHEEL_FLOATS, ENGINE_FIRE, engineLevel, pushCrashImpact, VehicleDeformation, type CrashWheel, type DeformState } from './crash-field.ts'
import { createDriveCam, DRIVE_CAM_LABELS, nextDriveCam, type DriveCamMode } from './drive-cam.ts'
import { emitEmergencyFlashers } from './traffic-ai.ts'
import { driveTouch, type DriveTouch } from './drive-touch.ts'
import { createRadioWaveMarkup } from './radio-tuner.ts'
import type { Hud } from './hud.ts'
import { HUD_PREFS_EVENT, loadShowSpeedo, loadSpeedUnit, speedInUnit, speedUnitLabel } from './hud-shell.ts'
import { atShiftPoint, n2oOffset, needleAt, needleStep, tachBoost, tachFace, tachNeedle } from './tachometer.ts'
import type { Input } from './input.ts'
import type { LocalLightSink } from './lights.ts'
import type { Answer, Ask } from './mover.ts'
import type { Piece } from './pieces.ts'
import type { Born, Placed, SkinClip, Struck, Told } from './told.ts'
import type { Link } from './link.ts'
import type { Things } from './things.ts'
import { decodeSurface } from './fine.ts'
import { clearVehicleSteer, setVehicleSteer } from './wheels.ts'
import { carveWheelWells, rollsOnCarWheels, stripTyres, type WheelProfile } from './wheel-carve.ts'
import { outsideAir, sculptCoupe } from './car-sculpt.ts'
import {
  CUT_CAPSULE,
  CUT_NONE,
  CUT_PLANE,
  CUT_SPHERE,
  panelCoarseBox,
  clipFineSkin,
  keepExteriorPanelShell,
  stripAllGlass,
  stripPanelFromSkin,
  stripPanelsFromSkin,
  clusterCentroids,
  glassPaneSteps,
  stripWindowGlass,
  takeWindowGlass,
  type GlassPanes,
  type VehicleFront,
  type WindowZone,
} from './skin-clip.ts'
import { POLISHED } from './spells.ts'
import { exposedFaces, glassCells, kitStats, lookWork, type LookKit } from './look-kit.ts'
import { filterCarvedSurface } from './wheel-carve.ts'
import { releaseBuffer } from './wasm.ts'

/** A foot: where its ray starts (cells from the thing's own low corner), how far down it reaches, whether it steers and drives. */
export interface Foot { at: [number, number, number]; reach: number; steers?: boolean; drives?: boolean }
/**
 * How a thing moves, as the core's motor takes it. Lengths are cells (10 to a metre), times seconds.
 * `front` is which way it faces in its own cells (0 to 3: +x, -x, +z, -z); `power` how fast it gathers speed and
 * `top` the speed it gets to; `steer` how far steering feet turn (radians); `hover` the height it hangs at; `lift`
 * how fast it climbs; `upright` how firmly it is kept upright (0: left to roll); `turns` how fast it turns when it
 * is; `jump` the speed a jump gives; `tough` the loss of speed in one step that breaks it.
 */
export interface Motor { front: number; grip: number; power: number; top: number; steer: number; hover: number; lift: number; upright: number; turns: number; jump: number; tough: number; feet: Foot[]; /** Optional explicit handling traits (`0..1`), decoupled from `top` and wheelbase (#307). */ sport?: number; heavy?: number; wheels?: WheelLook }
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
export const SCHEMES: Record<'drive' | 'fly' | 'hover' | 'ride', Scheme> = {
  drive: { name: 'drive', verb: 'drive', lines: [{ ...GO, does: 'drive and reverse' }, { ...TURN, does: 'steer' }, DRIFT, LEAVE] },
  fly: { name: 'fly', verb: 'fly', lines: [GO, { ...TURN, does: 'turn' }, RISE, LEAVE] },
  hover: { name: 'hover', verb: 'ride', lines: [GO, { ...TURN, does: 'turn' }, RISE, { keys: ['KeyQ'], shown: 'Q', does: 'roll over', once: 'roll' }, LEAVE] },
  ride: { name: 'ride', verb: 'ride', lines: [GO, { ...TURN, does: 'turn' }, { keys: ['Space'], shown: 'Space', does: 'jump', once: 'jump' }, LEAVE] },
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
const schemeCodeOf = (key: string | undefined): string => {
  if (!key) return ''
  const id = SCHEME_ACTION_MAP[key]
  return id ? actions.codeOf(id) : key
}
const schemeShown = (line: Binding): string => {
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
const exteriorAirCache = new WeakMap<Uint16Array, Uint8Array>()
const cachedOutsideAir = (kinds: Uint16Array, size: readonly [number, number, number]): Uint8Array => {
  let mask = exteriorAirCache.get(kinds)
  if (!mask) {
    lookWork.air++
    mask = outsideAir(kinds, size)
    exteriorAirCache.set(kinds, mask)
  }
  return mask
}

/** What finding a look's windows ahead of a crash may take of a frame (#958, living's `tendPanes`). */
const PANE_BUDGET_MS = 1.5

/** Filters a flat `[x, y, z, ...]` glass coordinate list against `kinds` (O(|glass|) instead of O(w*h*d)). */
const filterGlassCoords = (glass: Int16Array, kinds: Uint16Array, [w, , d]: readonly [number, number, number]): Int16Array => {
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
export { FINE_LOOK_PER, isWornLook, wornLooks } from './hero-limits.mjs'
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
  const traits = { ...(real(m.sport) ? { sport: m.sport } : {}), ...(real(m.heavy) ? { heavy: m.heavy } : {}) }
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
  return { scheme: c.scheme, motor, ...seats, ...eye, ...bare, ...fine, ...(hero ? { hero } : {}), ...(husk ? { husk } : {}), ...(powertrain ? { powertrain } : {}), ...(damage ? { damage } : {}), ...(rest ? { rest } : {}), ...(c.driven === true ? { driven: true as const } : {}) }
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
  if (/\b(e-?scooter|scooter|voltzip|kick ?scooter|lime|spin|bird)\b/.test(n)) return 'scooter'
  if (/\b(paymo|waymo|robotaxi|ojai|electric|ev|pious|prius|hybrid|marconi|rivian|lucid|taycan|bolt|leaf|zoox|cruise)\b/.test(n)) return 'electric'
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
  /** Off-thread sculpted look that swaps in over the coarse stand-in body as soon as the worker finishes (#255). */ finePending?: Promise<Fine[]>
  /** Where its riders sit, and the driver's eye, in its own cells from its low corner (as `Controls` has them). */ seats?: [number, number, number][]; eye?: [number, number, number]
  /** The same when it is drawn as its own cells, cut (#332), if not where its look has them. */ bare?: Bare
  /** True only for ambient street traffic or parked cars woken by street.ts (eligible for tier vehicle caps); kept, summoned, and owned vehicles omit this and are never auto-retired (#255). */ ambient?: boolean
  /** True when the vehicle is parked / engine off (running DRLs and tail lamps off); defaults to true for driveable vehicles until mounted unless explicitly false (workbench / AI traffic). */ parked?: boolean
  /** True when a patrol vehicle's emergency lightbar strobes are active; defaults to false until mounted or explicitly enabled. */ strobes?: boolean
  /** Where its record says its wheels are (`wheelProfile`, a body baked from a wheel manifest, #961): its arches are carved and its wheels drawn as said, not measured off its look. */ ownWheels?: WheelProfile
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

export interface Thing extends Making { id: number; alive: boolean; /** True when vanished by the ambient vehicle cap rather than broken (so unmoved parked slots are not permanently marked gone, #255). */ retired?: boolean; /** One line of what it was measured doing, for its card (`factsLine`). */ facts?: string; /** In a shared world: its look's parts as its record says them, fetched from the world. */ kept?: FineKept[]; /** In a shared world: the id of its record there. */ ref?: string; /** How it is doing, as the solver last said: its speed along its front (cells a second), feet on the ground, touches, what it is told. */ state?: Told['live'][number]; /** Where its first rider sits, from its middle, in its own cells (its record's `seats`): for drawing whoever rides it from this page. */ seat?: [number, number, number]; /** Measured cabin interior envelope from `fitCabin`, kept once the look is worn. */ cabin?: CabinFit; /** Measured wheel-well dimensions from carving static wheels out of a fine look (wheels.ts). */ wheelProfile?: WheelProfile; /** Its look and wheels are not drawn: whoever woke it still draws it as its hero mesh (street-mesh.ts, #584) until its own hero is ready. */ lookHeld?: boolean; /** Latest durable damage snapshot received from `world.mjs` (#1151). */ durableDamage?: VehicleDamageSnapshot; /** Last durable damage revision reconciled onto this vehicle's visual state (#1151). */ appliedDamageRev?: number; /** Prefix count of `durableDamage.impacts` already reconciled (#1151). */ appliedSnapImpacts?: number; /** Live impacts applied via transient `STRUCK`/`hit` not yet matched to a durable snapshot entry (#1151). */ unmatchedLiveImpacts?: { at: [number, number, number]; speed: number }[]; /** Front-left (driver) door swing angle in radians (`0` closed, #1279). */ doorFL?: number }

/**
 * The Race Tuner's handling and camera knobs (race-tuner.ts `KNOBS`) as the driven car takes them. The defaults change
 * nothing. Read live each frame; `tireGrip` reaches the core as new motor numbers when it or the car changes.
 */
export interface DriveTune {
  /** Multiplies the motor's grip. */
  tireGrip: number
  /** -1 softens the handbrake at speed (plants the rear), +1 adds a little automatic handbrake in hard turns (the rear steps out early). */
  driftBias: number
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
}
export const DEFAULT_DRIVE_TUNE: Readonly<DriveTune> = {
  tireGrip: 1,
  driftBias: 0,
  steerCurve: 1,
  chaseSpring: 1,
  chaseFov: 0,
  chaseDistance: 1,
  chaseHeight: 0,
  chasePitch: 0,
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

export interface Living {
  /** Brings a thing to life. Resolves when the solver has made it; its id is 0 if it could not. */
  spawn(making: Making): Promise<Thing>
  /** What the solver said: things made, things broken, what struck what. */
  heard(answer: Answer, told: Told): void
  /** A frame: what the keys ask of the thing ridden, the cue for one near, and where the eye is if it rides. True while it rides (the eye is then not the page's to move). */
  frame(dt: number): boolean
  /** Gets on a thing, or off (null). */
  /** `byPlayer`: the player asked for this (F, Triangle or the wheel), so a seat they get is a first entry (#1277). */
  mount(thing: Thing | null, opts?: { suppressDismount?: boolean; keepEyePosition?: boolean; byPlayer?: boolean }): void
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
  }
  look(thing: Thing): { body: number | null; parts: { pos: [number, number, number]; rot: [number, number, number, number]; cell: number; size: [number, number, number]; low: [number, number, number]; per: number; cracks: (readonly [number, number, number] | null)[] | null }[] }
  /** Where whoever rides from this page sits now, which way they face (world yaw & local seat yaw; 0 is north), the vehicle's full 3D orientation quaternion (`frame`), and cabin-fit metadata for enclosed vehicles so the rider stays strictly inside the roof, floorpan, and doors. Null when nobody rides. */
  readonly rider: { at: [number, number, number]; yaw: number; localYaw: number; frame: [number, number, number, number]; enclosed: boolean; cabinHeight?: number; cabinHalfW?: number } | null
  /** Lets go of every living thing, as the solver does when it forgets the world (mover.ts `forget`): whoever rides is set down, looks are put away, and a spawn still waiting is answered as not made. */
  forget(): void
  /** Tells a thing what to do as its rider would, for a check or a script: held for a second unless said again. */
  drive(thing: Thing, go: number, turn: number, rise: number, once?: 'roll' | 'jump', boost?: boolean): void
  /** Sets a thing still at a place (its middle, cells) turned so (a quaternion): one brought to life where it was drawn standing (#450). On this page's own solver only. */
  place(thing: Thing, at: readonly [number, number, number], rot: readonly [number, number, number, number]): void
  /** Hinge and palm contacts in body cells, when the driver's panel has loaded. */
  driverDoor?(thing: Thing): import('./car-entry.ts').DriverDoor | undefined
  heroStatus(thing: Thing): { status: string; error?: string }
  /** The looks worn lately and what each was (#958, `wear`), and the street's kits made ahead (look-kit.ts `kitStats`): read by the play gate. */
  readonly arrivals: { worn: readonly { kit: boolean; late: boolean; ms: number; at: number; scans: number; cells: number; faces: number; glass: number; dents: number; windows: number }[]; kits: typeof kitStats; readonly occupancy: ReturnType<HeroRenderer['occupancyWrites']> | null }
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
  /** The thing near enough to get on. */
  readonly near: Thing | null
  /** The last impacts told, newest last (at most 64). */
  readonly struck: Struck[]
  /** Where a thing is: its middle of mass (cells), how it is turned, and which way its front points along the ground. */
  where(thing: Thing): { at: [number, number, number]; rot: [number, number, number, number]; front: [number, number, number]; com?: readonly [number, number, number]; size?: readonly [number, number, number] } | null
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
  /** First-person cockpit immersion state (inertia, windshield rain/wipers, night dash glow). */
  readonly cockpit: CockpitState
  /** How a vehicle's look is dented (#37, #1147, crash-field.ts): the damage state of its first part, or null if never struck hard. */
  damage(thing: Thing): DeformState | null
  /** Applies an impact directly to a vehicle's look (#61), or queues it until its look arrives: used when crashing into street cars. */
  hit(thing: Thing, worldHit: readonly [number, number, number], worldNormal: readonly [number, number, number], speed: number, push?: number): void
  /** Restores the look and, on this page's solver, repairs its hull and wheels lost in crashes. */
  repair(thing: Thing): void
  /** A repair that leaves `wear` (0..1) of the chassis' crumple reserve spent (#704: a racer's car put back on the
   * course partly repaired). Its look is made whole, so a fire under the bonnet goes out. */
  refit(thing: Thing, wear: number): void
  /** Live wheel-animation inputs while driving a wheeled vehicle, or null (wheels.ts). */
  /** How a car is driven by touch (drive-touch.ts): its scheme, its settings and the Controls sheet. */
  readonly touch: DriveTouch
  readonly wheelDrive: { id: number; steer: number; throttle: number; brake: number; handbrake: boolean; fwdSpeed: number; latSpeed: number; slip: number; drifting: boolean; burnout: number; pinned: boolean; decel: number } | null
  /** Appends the active driven vehicle's dynamic lights (headlights, taillights, brake, reverse, boost) for unified scene lighting. */
  lights(sink: LocalLightSink): void
  /** Appends live shared/local vehicles carrying an HSK1 `husk` reference for `id` into `out` (deduplicated by body key, #1151). */
  huskCars(id: string, out: HuskCarPose[]): HuskCarPose[]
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

const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const
/** The eye's yaw that looks along each front in a thing's own cells (the eye's own straight ahead is -z). */
const AHEADS = [Math.PI / 2, -Math.PI / 2, Math.PI, 0]
/** How high a sitting person's eye is over where their feet are (cells): the seat is where the feet are. */
const SITTING_EYE = 12
/** How far outside its thing's own box a driver's eye may be (cells). */
const EYE_OUT = 6
/** How fast a vehicle must close on what it strikes to be dented (cells a second: 1.8 m/s), and to throw sparks and chips (2.8 m/s). */
const DENTS_FROM = 18, CRASH_FROM = 28
/** How near the eye a damaged engine must be to steam or smoke (cells). */
const ENGINE_SEEN = 900
/** How far round a driver's eye and each seat the look is kept from being bent into (cells): the head as it turns and leans. */
const HEAD_ROOM = 2
const turned = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}

/** How far ahead of the driver's eye nothing of its own but glass may be (cells): a head's room before the windscreen, the dash or a wheel. */
const EYE_CLEAR = 3.5
/**
 * Where a driver's eye sees out from (#74): `eye` itself where, through its windscreen (20 degrees to either side,
 * from 12 degrees down to 8 up), nothing of its own but glass is within `EYE_CLEAR` and no cell is within a head's
 * width of it; else the nearest place that is so, forward first along its front, then back and up and down. A
 * kept car's eye may be over its own seat's back (the street's blue saloon: its seat filled the lower half of the
 * picture, 3 cm under the eye). Null where the eye is clear already, or no place near is.
 */
export function clearEye(eye: readonly number[], front: number, parts: readonly { kinds: ArrayLike<number>; size: readonly number[]; per: number; low: readonly number[] }[]): [number, number, number] | null {
  const f = FRONTS[front] ?? FRONTS[0], r = [-f[2], 0, f[0]]
  /** The kind of its look at a place in its own cells: the first part with a cell there (0 for none). */
  const kindAt = (p: readonly number[]) => {
    for (const part of parts) {
      const x = Math.floor((p[0] - part.low[0]) * part.per), y = Math.floor((p[1] - part.low[1]) * part.per), z = Math.floor((p[2] - part.low[2]) * part.per)
      if (x < 0 || y < 0 || z < 0 || x >= part.size[0] || y >= part.size[1] || z >= part.size[2]) continue
      const k = part.kinds[x + part.size[0] * (z + part.size[2] * y)]
      if (k) return k
    }
    return 0
  }
  const solid = (p: readonly number[]) => { const k = kindAt(p); return k !== 0 && (k & 15) !== 11 }
  const rays: number[][] = []
  for (const side of [-20, -10, 0, 10, 20]) for (const up of [-12, -6, 0, 8]) {
    const a = (side * Math.PI) / 180, d = [f[0] * Math.cos(a) + r[0] * Math.sin(a), Math.tan((up * Math.PI) / 180), f[2] * Math.cos(a) + r[2] * Math.sin(a)], n = Math.hypot(d[0], d[1], d[2])
    rays.push(d.map((v) => v / n))
  }
  const clear = (p: readonly number[]) => {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (solid([p[0] + dx * 0.8, p[1] + dy * 0.8, p[2] + dz * 0.8])) return false
    for (const d of rays) for (let t = 0.25; t <= EYE_CLEAR; t += 1 / 8) {
      const k = kindAt([p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t])
      // (Glass met: what is past it is the street's, or the bonnet's seen through it.)
      if ((k & 15) === 11) break
      if (k) return false
    }
    return true
  }
  if (clear(eye)) return null
  for (const step of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6]) for (const [along, up] of [[step, 0], [step, 0.5], [step, -0.5], [-step, 0], [0, step / 2], [0, -step / 2]]) {
    const p: [number, number, number] = [eye[0] + f[0] * along, eye[1] + up, eye[2] + f[2] * along]
    if (clear(p)) return p.map((v) => +v.toFixed(2)) as [number, number, number]
  }
  return null
}

/**
 * Measures the interior cabin envelope around the driver's seat from the vehicle's look (or coarse body cells)
 * so a seated figure sits on the real cabin floorpan, stays strictly under the roof/glass headliner, and stays
 * inboard of the side door/glass. Open vehicles with no roof overhead return `enclosed: false`.
 */
export function fitCabin(
  size: readonly [number, number, number],
  front: number,
  seats: readonly (readonly [number, number, number])[] | undefined,
  eye: readonly [number, number, number] | undefined,
  parts: readonly { kinds: ArrayLike<number>; size: readonly number[]; per: number; low: readonly number[] }[],
): CabinFit {
  const f = FRONTS[front] ?? FRONTS[0], r = [-f[2], 0, f[0]]
  const fallbackSeat: [number, number, number] = seats?.[0]
    ? [seats[0][0], seats[0][1], seats[0][2]]
    : [size[0] / 2, 1, size[2] / 2]
  if (!parts.length) return { seat: fallbackSeat, enclosed: false, floorY: fallbackSeat[1], ceilY: size[1], halfW: 4 }

  // Prefer the exterior shell part (parts[0]) for measuring roof, floorpan and doors so interior sub-parts do not skew bounds.
  const shell = parts[0]
  const lowY = shell.low[1], maxY = shell.low[1] + shell.size[1] / shell.per
  const kindAt = (px: number, py: number, pz: number) => {
    const x = Math.floor((px - shell.low[0]) * shell.per)
    const y = Math.floor((py - shell.low[1]) * shell.per)
    const z = Math.floor((pz - shell.low[2]) * shell.per)
    if (x < 0 || y < 0 || z < 0 || x >= shell.size[0] || y >= shell.size[1] || z >= shell.size[2]) return 0
    return shell.kinds[x + shell.size[0] * (z + shell.size[2] * y)]
  }

  let headX = eye ? eye[0] : fallbackSeat[0]
  let headZ = eye ? eye[2] : fallbackSeat[2]
  const probeEyeY = eye ? Math.min(eye[1], maxY - 1) : Math.min(Math.max(fallbackSeat[1] + 7, size[1] * 0.62), maxY - 1.5)

  // 1. Check whether there is a roof/glass canopy directly over the driver's head footprint.
  const probeRoof = (hx: number, hz: number) => {
    let hits = 0, centerHit = false, minCeil = Infinity
    for (const da of [-1.0, 0, 0.8]) for (const dl of [-0.9, 0, 0.9]) {
      const px = hx + f[0] * da + r[0] * dl, pz = hz + f[2] * da + r[2] * dl
      for (let y = probeEyeY + 0.25; y <= maxY + 0.05; y += 0.25) {
        if (kindAt(px, y, pz)) {
          hits++
          if (da === 0 && dl === 0) centerHit = true
          if (y < minCeil) minCeil = y
          break
        }
      }
    }
    return { enclosed: centerHit && hits >= 5 && Number.isFinite(minCeil), ceilY: minCeil }
  }
  let roof = probeRoof(headX, headZ)
  if (!roof.enclosed) return { seat: fallbackSeat, enclosed: false, floorY: fallbackSeat[1], ceilY: maxY, halfW: 4 }

  // 2. Find the cabin floorpan top by scanning upward from the underbody in the footwell ahead of the seat cushion.
  let floorY = Infinity, botSolid = Infinity
  for (const ahead of [3.0, 4.0, 1.8]) {
    const px = headX + f[0] * ahead, pz = headZ + f[2] * ahead
    let sawSolid = false, airRun = 0, airStart = 0
    for (let y = lowY; y <= Math.min(probeEyeY - 1.5, maxY); y += 0.25) {
      const k = kindAt(px, y, pz)
      if (k) {
        if (!sawSolid && y < botSolid) botSolid = y
        sawSolid = true
        airRun = 0
      } else if (sawSolid) {
        if (airRun === 0) airStart = y
        airRun += 0.25
        if (airRun >= 2.25) {
          if (airStart < floorY) floorY = airStart
          break
        }
      }
    }
  }
  if (!Number.isFinite(botSolid)) botSolid = lowY + 1.2
  if (!Number.isFinite(floorY)) floorY = Math.max(botSolid + 0.6, fallbackSeat[1] > 1 ? fallbackSeat[1] : lowY + 2.2)
  floorY = Math.max(botSolid + 0.5, Math.min(floorY, roof.ceilY - 7.0))

  // 3. Measure lateral clearance to the nearer side door/glass at shoulder height and nudge gently inboard if tight.
  const midX = shell.low[0] + (shell.size[0] / shell.per) * 0.5
  const midZ = shell.low[2] + (shell.size[2] / shell.per) * 0.5
  const lat = (headX - midX) * r[0] + (headZ - midZ) * r[2]
  const outDir = lat < 0 ? -1 : 1
  let doorDist = 4.2
  for (const sy of [roof.ceilY - 4.2, roof.ceilY - 3.1, roof.ceilY - 2.1]) {
    if (sy <= floorY + 1) continue
    for (const da of [-0.6, 0, 0.6]) {
      for (let dist = 0.5; dist <= 6.5; dist += 0.25) {
        const px = headX + f[0] * da + r[0] * (outDir * dist)
        const pz = headZ + f[2] * da + r[2] * (outDir * dist)
        if (kindAt(px, sy, pz)) {
          if (dist < doorDist) doorDist = dist
          break
        }
      }
    }
  }
  if (doorDist < 3.1) {
    const nudge = Math.min(1.4, 3.1 - doorDist, Math.max(0, Math.abs(lat) - 2.0))
    if (nudge > 0.05) {
      headX -= r[0] * outDir * nudge
      headZ -= r[2] * outDir * nudge
      doorDist += nudge
      const nudgedRoof = probeRoof(headX, headZ)
      if (nudgedRoof.enclosed) roof = nudgedRoof
    }
  }

  // Place hip root slightly forward of headX so the reclined torso (~0.20 rad) centers the head right under the roof peak.
  const seatY = +(floorY + 0.15).toFixed(2)
  const seat: [number, number, number] = [+(headX + f[0] * 0.85).toFixed(2), seatY, +(headZ + f[2] * 0.85).toFixed(2)]
  return { seat, enclosed: true, floorY: seatY, ceilY: +roof.ceilY.toFixed(2), halfW: +Math.max(2.2, Math.min(4.2, doorDist)).toFixed(2) }
}

/** A driven car between leaving the ground and landing: in the air, and its fastest fall meanwhile (cells a second, below 0). */
export interface Air { up: boolean; fall: number }
/**
 * One frame of a landing (#333), from how many wheels touch and its speed up (cells a second). It is in the air from
 * when no wheel touches until two do, however many frames the wheels between take (a nose-first or tilted landing
 * goes 0, 1, 2, 4); the fall it lands with is its fastest downward speed meanwhile, not what is left of it by then.
 * The fall on the frame it lands, else 0.
 */
export function landed(air: Air, wheels: number, up: number): number {
  if (wheels === 0) air.up = true
  if (!air.up) return 0
  air.fall = Math.min(air.fall, up)
  if (wheels < 2) return 0
  const fall = air.fall
  air.up = false
  air.fall = 0
  return fall
}

/**
 * What a car rolls on, as the core reads it for grip (core living.rs `surface_factor`, #333): the top of the
 * column under its middle, unless its body is more than a metre over the ground (a bridge, a roof), which is
 * built; earth, grass, sand and leaves are loose, water is wet, and any rain at all wets the road.
 */
export function rollingOn(top: number, elevated: boolean, rain: number): { surface: 'paved' | 'wet' | 'offroad'; rough: number } {
  const mat = elevated ? 0 : top & 15
  if (mat === 1 || mat === 3 || mat === 4 || mat === 13) return { surface: 'offroad', rough: 0.9 }
  if (mat === 5) return { surface: 'wet', rough: 0.5 }
  return rain > 0 ? { surface: 'wet', rough: 0.32 } : { surface: 'paved', rough: 0.05 }
}

/** Radius (world cells, 25 m) within which an ambient vehicle is considered near the player and never auto-retired (#255). */
export const AMBIENT_PROTECT_CELLS = 250

/**
 * Picks the oldest ambient traffic/parked vehicle eligible for retirement when spawning a new ambient vehicle
 * would exceed `maxAmbient` (#255). Counts and retires ONLY `ambient` vehicles: never kept, summoned, or owned
 * cars (`!t.ambient`), and never one the player is riding, prompted to enter (`near`), or within `protectCells`.
 */
export function pickAmbientVictim<T extends { alive: boolean; ambient?: boolean }>(
  things: readonly T[],
  opts: {
    maxAmbient: number
    riding: T | null
    near: T | null
    playerCell?: readonly [number, number] | null
    where?: (t: T) => { at: readonly [number, number, number] } | null
    protectCells?: number
  },
): T | null {
  if (!Number.isFinite(opts.maxAmbient)) return null
  let ambientCount = 0
  for (let i = 0; i < things.length; i++) if (things[i].alive && things[i].ambient) ambientCount++
  if (ambientCount < opts.maxAmbient) return null
  const protect = opts.protectCells ?? AMBIENT_PROTECT_CELLS
  const px = opts.playerCell?.[0], pz = opts.playerCell?.[1]
  for (let i = 0; i < things.length; i++) {
    const t = things[i]
    if (!t.alive || !t.ambient || t === opts.riding || t === opts.near) continue
    if (px !== undefined && pz !== undefined && opts.where) {
      const w = opts.where(t)
      if (w && Math.hypot(w.at[0] - px, w.at[2] - pz) < protect) continue
    }
    return t
  }
  return null
}

/**
 * The drive HUD's panel, built once, and the update a driving frame calls. On a desk it is the round tachometer
 * (tachometer.ts, #1332, #1378): needle, N2O crown, gear and speed. By touch it is the compact read-out (speed, gear, RPM
 * bar, boost bar); index.html shows one set of parts or the other. The camera toast, the note and DRIFT belong to both.
 *
 * Speed and gear change most frames: each is written into its own kept text node, never `textContent`, so no child list
 * changes under the page. A child list change there made the browser restyle about sixty elements of other panels a
 * frame (#974); test/hud-mutations.mjs counts them. The needle moves by `transform`, on a spring (`needleStep`) stepped
 * by the time between frames (`now`, ms; the page's clock unless a test gives its own), still under reduced motion; the
 * crown by `stroke-dashoffset`; `.shift` marks the redline reached. Each is written only when it changes.
 *
 * The unit and whether the speedometer shows are the player's Settings (hud-shell.ts), read here and again on
 * `HUD_PREFS_EVENT`, which rewrites the panel at once: Settings is over the picture while they change. Hidden, the
 * whole tachometer goes (`.speedo-off`); by touch the speed, unit, gear and revs go and the boost bar stays.
 */
export function driveReadout(panel: HTMLElement, prefs: { storage?: Parameters<typeof loadSpeedUnit>[0]; events?: Pick<EventTarget, 'addEventListener'> | null; now?: () => number; still?: () => boolean } = {}) {
  panel.innerHTML = '<div class="dh-cam" hidden></div><div class="dh-note" hidden></div><div class="dh-dial"><i class="dh-glass"></i><i class="dh-bezel" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel" data-vx-ring></i>' + tachFace() + tachBoost() + tachNeedle() + '<i class="dh-hub"></i><div class="dh-top"><span class="dh-spd">0</span><span class="dh-unit">MPH</span><span class="dh-gear">N</span><span class="dh-drift" style="display:none">DRIFT</span></div></div><div class="dh-rpm">' + '<i></i>'.repeat(12) + '</div><div class="dh-boost"><i style="width:100%"></i></div>'
  const spdBox = panel.querySelector<HTMLElement>('.dh-spd')!, unitBox = panel.querySelector<HTMLElement>('.dh-unit')!, gearBox = panel.querySelector<HTMLElement>('.dh-gear')!
  const rpmBox = panel.querySelector<HTMLElement>('.dh-rpm')!
  const spd = spdBox.firstChild as Text
  const unitText = unitBox.firstChild as Text
  const gear = gearBox.firstChild as Text
  const drift = panel.querySelector<HTMLElement>('.dh-drift')!
  const bars = [...panel.querySelectorAll<HTMLElement>('.dh-rpm i')]
  const boost = panel.querySelector<HTMLElement>('.dh-boost i')!
  const needle = panel.querySelector<HTMLElement>('.dh-needle')!
  const n2o = panel.querySelector<HTMLElement>('.dh-n2o')!
  let lastSpd = -1, lastGear = '', lastBars = -1, lastDrift = false, lastBoost = -1, lastBoosting = false, lastBurn = false, lastDeg = -1, lastOffset = -1, lastShift = false
  let unit = loadSpeedUnit(prefs.storage), lastKmh = 0
  const now = prefs.now ?? (() => getActiveSimClock().nowMs())
  const reduceQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  const still = prefs.still ?? (() => reduceQuery?.matches === true || globalThis.document?.documentElement?.dataset?.vxMotion === 'reduce')
  let hand = needleAt(0), lastAt = Number.NaN, limiter = true
  const writeSpeed = () => {
    const s = speedInUnit(Math.max(0, lastKmh) / 3.6, unit)
    if (s !== lastSpd) { spd.data = String(s); lastSpd = s }
  }
  const turnNeedle = (r: number) => {
    const t = now(), dt = Number.isFinite(lastAt) ? (t - lastAt) / 1000 : 0
    lastAt = t
    // (After a pause of more than half a second, a new drive or a menu, the needle starts where the revs are: it does
    // not carry the last drive's swing into this one.)
    if (dt > 0.5) hand = needleAt(r)
    hand = needleStep(hand, r, dt, still(), limiter)
    const deg = Math.round(hand.deg * 2) / 2
    if (deg !== lastDeg) { needle.style.transform = `rotate(${deg}deg)`; lastDeg = deg }
  }
  const fillArc = (share: number) => {
    const offset = n2oOffset(share)
    if (offset !== lastOffset) { n2o.style.strokeDashoffset = String(offset); lastOffset = offset }
  }
  const applyPrefs = () => {
    unit = loadSpeedUnit(prefs.storage)
    unitText.data = speedUnitLabel(unit)
    // (By style, not `hidden`, as DRIFT is: #974.)
    const show = loadShowSpeedo(prefs.storage)
    for (const box of [spdBox, unitBox, gearBox, rpmBox]) box.style.display = show ? '' : 'none'
    panel.classList.toggle('speedo-off', !show)
    writeSpeed()
  }
  applyPrefs()
  needle.style.transform = `rotate(${hand.deg}deg)`
  lastDeg = hand.deg
  fillArc(1)
  const events = prefs.events === undefined ? (typeof addEventListener === 'function' ? globalThis : null) : prefs.events
  events?.addEventListener(HUD_PREFS_EVENT, applyPrefs)
  const update = (kmh: number, g: number, r: number, drifting: boolean, boostFuel = 1, boosting = false, burnoutCharge = 0, electric = false) => {
    lastKmh = kmh
    limiter = !electric
    writeSpeed()
    turnNeedle(r)
    const shift = atShiftPoint(r)
    if (shift !== lastShift) { panel.classList.toggle('shift', shift); lastShift = shift }
    const gl = g < 0 ? 'R' : g === 0 ? 'N' : String(g)
    if (gl !== lastGear) { gear.data = gl; lastGear = gl }
    const lit = Math.max(0, Math.min(12, Math.round(((r - 0.14) / 0.84) * 12)))
    if (lit !== lastBars) {
      // (Only the bars that change are written: on a desk the bars are not shown, and each write restyles.)
      for (let i = 0; i < 12; i++) {
        const want = i < lit ? (i >= 10 ? 'red' : i >= 7 ? 'hot' : 'on') : ''
        if (bars[i].className !== want) bars[i].className = want
      }
      lastBars = lit
    }
    // (DRIFT is shown and put away by its style, not `hidden`: rules on the page watch `hidden` inside html:has(), so
    // each toggle restyled other panels, #974.)
    if (drifting !== lastDrift) { drift.style.display = drifting ? '' : 'none'; lastDrift = drifting }
    const burn = burnoutCharge > 0.05
    const share = burn ? burnoutCharge : boostFuel
    fillArc(share)
    const pct = Math.max(0, Math.min(100, Math.round(share * 100)))
    if (pct !== lastBoost) { boost.style.width = `${pct}%`; lastBoost = pct }
    if (boosting !== lastBoosting) { panel.classList.toggle('boost', boosting); lastBoosting = boosting }
    if (burn !== lastBurn) { panel.classList.toggle('burn', burn); lastBurn = burn }
  }
  return { cam: panel.querySelector<HTMLElement>('.dh-cam')!, note: panel.querySelector<HTMLElement>('.dh-note')!, update }
}

export function living(o: {
  /** Optional ambient vehicle cap override (defaults to `BUDGET.maxLiving`, #255). */
  maxAmbient?: number
  heroRenderer?: () => Promise<HeroRenderer>
  send(ask: Ask): void
  /** Says that something is to move, so that the solver is asked for steps again. */
  wake(): void
  piece(id: number): Piece | undefined
  /** The page's keys and pointer (input.ts): riding is a mode of its own there. */
  input: Input
  /** What is shown over the picture (hud.ts): the cue beside a thing, the card while riding. */
  hud: Hud
  /** The eye: metres, and which way it looks; `tilt` turns its whole frame (main.ts `view`), as it does in the seat. */
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  /** Draws a block of finer cells as a piece (pieces.ts), for a thing's fine look: placed each frame where the body is. */
  look?: (kinds: Uint16Array, size: [number, number, number], opts?: { smooth?: boolean; fallback?: Uint16Array; surface?: Uint32Array; meshOnly?: boolean }) => Piece
  /** Updates an existing fine-look Piece in place after local skin destruction or repair (#584). */
  refitLook?: (piece: Piece, kinds: Uint16Array, size: [number, number, number], surface?: Uint32Array) => void
  /** How high the ground is at a place (metres). */
  ground(x: number, z: number): number
  /** Where the person's own body is when they are on foot (cells, at the height of their chest), or null: what is near is near that. */
  body?: () => [number, number, number] | null
  /** Whether a solver body id belongs to a person's figure on foot (never dents cars or throws metal crash sparks). */
  person?: (id: number) => boolean
  /** Optional physical car-entry hook (#1279): returns true when an animated entry sequence owns mounting `thing`. */
  onEnter?: (thing: Thing) => boolean
  /** A voluntary exit only. Wrecks and scripted dismounts must still release immediately. */
  onExit?: (thing: Thing) => boolean
  /** Suppresses the enter-vehicle prompt while an entry sequence is already underway (#1279). */
  suppressEnter?: () => boolean
  /** What a cell of the world is made of (0: nothing), as this page has it: for keeping the eye that rides out of what stands. */
  kind?: (x: number, y: number, z: number) => number
  /** In a shared world: the page's line to it, and the made things it knows. The world's own process moves every living thing; this page only says what a rider asks. */
  world?: Link | null
  /** The page's person gets on a thing (true) or is set down off it (false): a body on foot is taken up and put down. */
  ridden?: (on: boolean) => void
  made?: () => Things
  /** A body taken out of the solver with nothing told of it (`vanish`): whoever keeps its piece lets it go. */
  dropped?: (id: number) => void
  /**
   * Whether the eye may be put in the seat at all (Experimental Settings toggle or `?seat=1`). Off by default: from
   * the seat the car's own flat gauge hood filled the lower picture, its A-pillar drew as loose cubes (its inside
   * lies against the glass, and a face is made only onto air) and its side mirror floated; the view is kept as an
   * opt-in experimental toggle for its work to go on.
   */
  seat?: boolean
  /** Dynamic camera lens effects while driving: extra FOV (degrees), roll (radians), speed-energy (0..1), and signed lateral drift blur (-1..1). */
  lens?: (fovAdd: number, rollAdd: number, energy: number, driftBlur?: number) => void
  /** Current world time scale (default 1); tyre smoke and boost exhaust spawn on it, so slow motion and a frozen world do not emit at wall-clock speed (#414). Engine smoke is put on world time by puffs.ts. */
  rate?: () => number
  /** Driving visual FX: tire smoke, exhaust pops, persistent skidmarks, sparks, and weather/surface reads. */
  fx?: {
    smoke(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number, colour?: readonly [number, number, number]): void
    exhaust(at: readonly [number, number, number], dir: readonly [number, number, number], pop?: boolean, boost?: boolean): void
    track(wheel: number, at: readonly [number, number, number], strength: number, colour?: readonly [number, number, number]): void
    lift(wheel?: number): void
    /** Rubber that lasts lap after lap (decals.ts `tireSkid`), laid by a wheel sliding sideways past `RUBBER_SLIP` on a paved road; `slip` is its lateral slip 0..1. */
    rubber?(wheel: number, at: readonly [number, number, number], slip: number): void
    /** The wheel's rubber stops (it gripped again or left the ground): the next mark starts afresh. */
    rubberLift?(wheel: number): void
    sparks(at: readonly [number, number, number], strength: number): void
    /** A hard crash (#37): dust, chips of the paint it was struck on (`kind`), and shards of glass if a window cracked. */
    crash?(at: readonly [number, number, number], strength: number, kind: number, glass: boolean, panel?: PanelCrumbHeat): void
    /** Reflective window glass shatter shards triggered at real glass cluster centroids (#584). */
    shatterGlass?(at: readonly [number, number, number], strength: number): void
    /** A damaged engine under the bonnet (#37, #584), for one frame of `dt` seconds: steam, then dark smoke, then flames as `level` goes from 0.25 to 1. */
    engine?(at: readonly [number, number, number], level: number, dt: number, source?: Piece): void
    rain(): number
    day(): number
    surface(x: number, z: number): number
  }
  /** Driving audio hooks: continuous engine/motor/tire/road beds, powertrain-aware one-shot events, horn/bell, and car radio. */
  audio?: {
    drive(v: { rpm: number; load: number; tone: number; slip: number; roll: number; rough: number; boost?: number; kind?: Powertrain; car?: string } | null): void
    event(kind: 'door' | 'start' | 'shift' | 'pop' | 'thump' | 'exit' | 'handbrake' | 'stop' | 'window' | 'seatbelt' | 'trunk' | 'wiper', force?: number, powertrain?: Powertrain): void
    horn(on: boolean, powertrain?: Powertrain): void
    siren?(info: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null): void
    radio?(action: 'cycle' | 'next' | 'prev' | 'open' | 'enter' | 'exit', car?: { carId?: number; ambient?: boolean }): void
    radioKey?(code: string, e?: KeyboardEvent): boolean
    bindRadioButton?(el: HTMLElement): () => void
  }
}): Living {
  const M = 10
  const things: Thing[] = [], waiting: { making: Making; done: (thing: Thing) => void }[] = [], struck: Struck[] = []
  let riding: Thing | null = null, near: Thing | null = null
  // The eye that rides: how much of the way back it is (0 to 1), and what it is kept out of.
  let room = 1, was: number[] | null = null
  const stands = standsBy(o.kind)
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  // Cinematic driving camera suite (drive-cam.ts), 6-speed gearbox, drift & audio/FX telemetry state.
  let roadPulse = 0
  let seatRoll = 0, boostFovPunch = 0, boostEnergyPunch = 0
  const tune: DriveTune = { ...DEFAULT_DRIVE_TUNE }
  const race: { hold: boolean; boost: boolean | null; keep: boolean } = { hold: false, boost: null, keep: false }
  /** The car the core was last told to keep (`race.keep`), 0 for none. */
  let keptId = 0
  /** Tells the core to keep the driven car while a race asks it to, and to let go of a car that is no longer driven. */
  const syncKeep = () => {
    const id = race.keep && !o.world && riding?.alive && (riding.controls ?? 'drive') === 'drive' ? riding.id : 0
    if (id === keptId) return
    if (keptId) o.send({ keep: { id: keptId, on: false } })
    if (id) o.send({ keep: { id, on: true } })
    keptId = id
    syncRepairBtn()
  }
  /** The car whose motor was last told a tuned grip, and by how much (1: as built). */
  let gripTold: Thing | null = null, gripToldK = 1
  const tellGrip = (thing: Thing, k: number) => { if (!o.world && thing.alive) o.send({ motor: { id: thing.id, numbers: numbers({ ...thing.motor, grip: thing.motor.grip * k }) } }) }
  /** Keeps the tuned grip on the car being driven and gives a car that is left its own back. */
  const syncGrip = () => {
    const car = riding && (riding.controls ?? 'drive') === 'drive' ? riding : null
    const k = car ? tune.tireGrip : 1
    if (car === gripTold && k === gripToldK) return
    if (gripTold && gripTold !== car && gripToldK !== 1) tellGrip(gripTold, 1)
    if (car && (k !== 1 || (gripTold === car && gripToldK !== 1))) tellGrip(car, k)
    gripTold = car; gripToldK = k
  }
  const cam = createDriveCam({
    tune,
    pose: o.pose, ground: o.ground, stands,
    lens: o.lens ? (fovAdd, rollAdd, energy, driftBlur = 0) => o.lens!(fovAdd + boostFovPunch, inside ? seatRoll : rollAdd, Math.min(1, energy + boostEnergyPunch), driftBlur) : undefined,
  })
  let prevAt: [number, number, number] | null = null, velSm: [number, number, number] = [0, 0, 0], prevFwd = 0
  const prevAtScratch: [number, number, number] = [0, 0, 0]
  const AXES_3 = ['go', 'turn', 'rise'] as const
  const GEAR_RATIOS = [0, 0.21, 0.36, 0.52, 0.69, 0.85, 1.06] as const
  const brokeSetScratch = new Set<number>()
  const selfSkinClipsScratch = new Map<number, SkinClip>()
  const preTickSkinsScratch = new Map<number, { kinds: Uint16Array; surface?: Uint32Array }>()
  const air: Air = { up: false, fall: 0 }
  let gear = 1, rpm = 0.16, shiftCool = 0, shiftCut = 0, loadSmooth = 0.1, popCool = 0, handbrakeCool = 0, wasThrottle = 0, wasDrifting = false, wasHandbraking = false, hornOn = false, sirenAudioOn = false, smokeAcc = 0, wasBoosting = false, wasLaunching = false
  const policeHornSiren = createPoliceHornSirenState()
  let lightMode: 'auto' | 'off' | 'low' | 'high' = 'auto'
  const lampState: [number, number, number, number] = [0, 0, 0, 0]
  let telemetryNow: { kmh: number; gear: number; rpm: number; slip: number; drifting: boolean; cam: DriveCamMode; fovAdd: number; boost: number; boosting: boolean; burnout: number; surface: 'paved' | 'wet' | 'offroad' } | null = null
  let wheelDriveNow: Living['wheelDrive'] = null
  // What was last said to the thing ridden and when, where the thing faced, and what is asked once (a roll, a jump, getting off).
  let saidGo = NaN, saidTurn = NaN, saidRise = NaN, saidBoost = -1, since = 0, facing = 0, once: 'roll' | 'jump' | 'leave' | undefined
  let reached: Thing | null = null, leave: (() => void) | null = null
  /** A thing's outline from above, written over for each thing looked at in a frame. */
  const outline: Footprint = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 }
  // A phone has no keys: the steering-wheel key gets on (hud-enter.ts), the left thumb's stick drives, and what a scheme's other
  // keys do is a column of keys while riding (held ones for up and down, touched ones for what is done once). They
  // are the kit's keys where the kit is (play-hud.ts) and are shown only by touch (index.html). While anyone rides
  // the page says so (`html.riding`): the keys of one on foot step aside meanwhile (realm-ui.ts).
  const coarse = matchMedia('(pointer: coarse)')
  // (A car's own keys, its steering, pedals, drift and boost, are drive-touch.ts's; these are a hovering thing's and the horn.)
  const held = { rise: 0, horn: false }
  const touch = driveTouch({ input: o.input })
  const buttons = o.hud.panel('living')
  const cabin = cockpit(o.hud)
  // The tachometer (by touch the compact speed read-out), camera-mode toast and DRIFT indicator shown while driving a car.
  const drivePanel = o.hud.panel('drive-hud')
  const { cam: dhCam, note: dhNote, update: updateDriveHud } = driveReadout(drivePanel)
  let lastNote = ''
  let camToastTimer: ReturnType<typeof setTimeout> | undefined
  let clearEntryNotice: ReturnType<Hud['notice']>
  const confirmEntry = (thing: Thing, changed: boolean) => {
    enteredVehicle()
    if (changed && (thing.controls ?? 'drive') === 'drive' && thing.name) {
      clearEntryNotice = o.hud.notice(thing.name, 2000, brandForVehicle(thing)?.iconUrl)
    }
  }
  const showCamToast = () => {
    clearTimeout(camToastTimer)
    dhCam.textContent = `CAM · ${cam.label}`
    dhCam.hidden = false
    camToastTimer = setTimeout(() => { dhCam.hidden = true }, 1500)
  }
  const resetDriveState = () => {
    cam.reset()
    boostFovPunch = 0; boostEnergyPunch = 0
    clearTimeout(camToastTimer)
    dhCam.hidden = true
    prevAt = null; velSm = [0, 0, 0]; prevFwd = 0; air.up = false; air.fall = 0
    gear = 1; rpm = 0.16; shiftCool = 0; shiftCut = 0; loadSmooth = 0.1; popCool = 0; handbrakeCool = 0; wasThrottle = 0; wasDrifting = false; wasHandbraking = false; smokeAcc = 0; wasBoosting = false; wasLaunching = false
    lightMode = 'auto'; lampState[0] = lampState[1] = lampState[2] = lampState[3] = 0
    telemetryNow = null
    wheelDriveNow = null
    if (hornOn) { hornOn = false; o.audio?.horn(false) }
    if (sirenAudioOn) { sirenAudioOn = false; o.audio?.siren?.(null) }
    Object.assign(policeHornSiren, createPoliceHornSirenState())
    held.rise = 0; held.horn = false
    touch.release()
    lastNote = ''; dhNote.hidden = true
    cabin.reset()
    o.lens?.(0, 0, 0, 0)
    o.audio?.drive(null)
    o.input.rumble?.(null)
    o.fx?.lift()
    updateDriveHud(0, 0, 0.15, false, 1, false, 0)
  }
  // Tapping Exit removes the button on pointerdown before the browser's synthetic click arrives;
  // swallow that stray click so it never hits a 3D billboard or canvas behind the button on touch.
  let swallowClickUntil = 0
  addEventListener('click', (e) => {
    if (performance.now() < swallowClickUntil) {
      e.preventDefault()
      e.stopImmediatePropagation()
      swallowClickUntil = 0
    }
  }, true)
  const button = (act: string, words: string, press: () => void, release?: () => void) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button', textContent: words })
    b.dataset.act = act
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation() })
    if (release) {
      const pointers = new Set<number>()
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        try { b.setPointerCapture(e.pointerId) } catch {}
        pointers.add(e.pointerId)
        b.setAttribute('aria-pressed', 'true')
        press()
      })
      const up = (e: PointerEvent) => {
        if (!pointers.delete(e.pointerId)) return
        if (pointers.size === 0) { b.setAttribute('aria-pressed', 'false'); release() }
      }
      for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) b.addEventListener(ev, up)
    } else {
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        swallowClickUntil = performance.now() + 400
        press()
      })
    }
    return b
  }
  let seat: HTMLButtonElement | null = null
  let repairBtn: HTMLButtonElement | null = null
  let disposeRadioBtn: (() => void) | null = null
  const isDamaged = (thing: Thing | null) => {
    if (!thing) return false
    if (pendingDents.has(thing)) return true
    const worn = looks.get(thing)
    if (!o.world && thing.state?.needsRepair) return true
    for (let i = 0; i < (worn?.length ?? 1); i++) {
      const d = dents.get(dentId(thing, i))
      if (d && (d.impactCount > 0 || d.scuff > 0.05 || d.hoodDamage > 0.05 || d.glassCrack.some((c) => c > 0.05))) return true
    }
    return false
  }
  const syncRepairBtn = () => {
    if (!repairBtn) return
    repairBtn.hidden = race.keep || !isDamaged(riding)
  }
  const showButtons = (scheme: Scheme | null) => {
    held.rise = 0; held.horn = false
    document.documentElement.classList.toggle('riding', !!scheme)
    document.documentElement.classList.toggle('driving', scheme?.name === 'drive')
    if (scheme?.name !== 'drive') touch.show(false)
    if (!scheme) { buttons.replaceChildren(); seat = null; repairBtn = null; return }
    if (scheme.name === 'drive') {
      // By touch the car's own keys are the scheme's (drive-touch.ts: steering under one thumb, pedals and drift under
      // the other, boost under whichever is not holding Gas); along the top right, quiet icon-only keys (Horn, Radio, Cam, Exit, and Repair when damaged).
      seat = null
      const util = Object.assign(document.createElement('div'), { className: 'drive-util' })
      const hornBtn = button('horn', 'Horn', () => { held.horn = true }, () => { held.horn = false })
      hornBtn.setAttribute('aria-label', 'Honk horn')
      util.append(hornBtn)
      if (o.audio?.radio) {
        disposeRadioBtn?.()
        disposeRadioBtn = null
        if (o.audio.bindRadioButton) {
          const radioBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button' })
          radioBtn.dataset.act = 'radio'
          radioBtn.dataset.radioWaveform = '1'
          radioBtn.innerHTML = createRadioWaveMarkup()
          radioBtn.setAttribute('aria-haspopup', 'region')
          radioBtn.setAttribute('aria-label', 'Toggle Radio or hold for Quick Tuner')
          disposeRadioBtn = o.audio.bindRadioButton(radioBtn)
          util.append(radioBtn)
        } else {
          const radioBtn = button('radio', 'Radio', () => { o.audio?.radio?.('open') })
          radioBtn.setAttribute('aria-haspopup', 'dialog')
          radioBtn.setAttribute('aria-label', 'Open car radio and playlists')
          util.append(radioBtn)
        }
      }
      const camBtn = button('cam', 'Cam', nextView)
      camBtn.setAttribute('aria-label', offered() ? 'Next camera view, the seat among them' : 'Next camera view')
      util.append(camBtn)
      const leaveBtn = button('leave', 'Get off', () => { once = 'leave' })
      leaveBtn.setAttribute('aria-label', 'Exit vehicle')
      util.append(leaveBtn)
      repairBtn = button('repair', 'Repair', () => repairByHand())
      repairBtn.dataset.vxKind = 'danger'
      repairBtn.setAttribute('aria-label', 'Repair vehicle')
      syncRepairBtn()
      util.append(repairBtn)

      buttons.replaceChildren(util, ...touch.show(true))
      return
    }
    repairBtn = null
    // Non-driving riding schemes (hover, fly, ride): compact column at bottom-right.
    const rises = scheme.lines.some((l) => l.rise)
      ? [button('down', 'Down', () => { held.rise = -1 }, () => { held.rise = 0 }), button('up', 'Up', () => { held.rise = 1 }, () => { held.rise = 0 })]
      : []
    const onces = scheme.lines.filter((l) => l.once && l.once !== 'leave').map((l) => button(l.once!, l.does[0].toUpperCase() + l.does.slice(1), () => { once = l.once }))
    const leaves = scheme.lines.filter((l) => l.once === 'leave').map((l) => button('leave', 'Get off', () => { once = l.once }))
    seat = button('seat', 'Seat', () => view(!inside))
    seat.setAttribute('aria-label', 'Look from the seat')
    seat.setAttribute('aria-pressed', String(inside))
    seat.hidden = !offered()
    buttons.replaceChildren(...rises, ...onces, seat, ...leaves)
  }
  // Beside a thing, F gets on it: a mode that is there only while one can be got into, and takes that one key. What
  // says so on screen (the thumb key by touch, the line at a desk) is hud-enter.ts's.
  let beside: (() => void) | null = null
  const enterThing = (thing: Thing) => {
    if (riding || !thing.alive) return
    if (o.onEnter?.(thing)) { reach(null); return }
    mount(thing, { byPlayer: true })
  }
  const reach = (thing: Thing | null) => {
    if (thing && !beside) beside = o.input.push({ name: 'beside', keepHeld: true, key: (code) => { if (!actions.matches('vehicle', code) || !near || riding) return false; enterThing(near); return true } })
    else if (!thing && beside) { beside(); beside = null }
    if (thing === reached) return
    reached = thing
    offerEnter('beside', thing && { verb: SCHEMES[thing.controls ?? 'drive'].verb, name: thing.name, enter: () => enterThing(thing) })
  }
  const where: Living['where'] = (thing) => {
    const piece = o.piece(thing.id)
    if (!piece) return null
    const f = turned(piece.rot, FRONTS[thing.motor.front]), flat = Math.hypot(f[0], f[2]) || 1
    return { at: piece.pos, rot: piece.rot, front: [f[0] / flat, 0, f[2] / flat], com: piece.born?.com, size: piece.born?.size }
  }
  /** Where a place in a thing's own cells (from its low corner) is in the world now (cells), or null. */
  const placeOf = (thing: Thing, p: readonly number[]): [number, number, number] | null => {
    const body = o.piece(thing.id)
    if (!body) return null
    // The body's own cells start at its low corner when it was made, which is the thing's own low corner unless the core left out empty rows.
    const b = body.born, v = turned(body.rot, [p[0] - (b.low[0] - thing.low[0]) - b.com[0], p[1] - (b.low[1] - thing.low[1]) - b.com[1], p[2] - (b.low[2] - thing.low[2]) - b.com[2]])
    return [body.pos[0] + v[0], body.pos[1] + v[1], body.pos[2] + v[2]]
  }
  // A thing's fine look (#245): a piece for each part, kept each frame where the body is, the body's own cells not drawn.
  // Its glass is seen through (pieces.ts), from the seat as from the street.
  /** glass: where its glass cells are, three numbers a cell (#37: where a crack starts). */
  interface Worn {
    piece: Piece
    kinds: Uint16Array
    size: [number, number, number]
    low: [number, number, number]
    per: number
    glass: Int16Array
    surface?: Uint32Array
    heroPlanes?: HeroPlane[]
    heroPartMask?: number
    /** Bitmask of breakaway panels (0..5) already stripped from `kinds`. */
    strippedPanels?: number
    /** Signatures of durable geometric cuts (cutKind 1/2/3) already clipped onto `kinds`. */
    appliedCutKeys?: Set<string>
    shatteredGlass: number
    detail?: number
    /** True when this worn look is a coarse-only mesh car (zero 2.5 cm fine voxel skin, #1141). */
    coarseHero?: boolean
    /** True when this coarse-only mesh car is drawn by `husk-street.ts` (HSK1) rather than `hero-mesh.ts` (HMS1). */
    coarseHusk?: boolean
    /** Persisted carved/window-shattered coarse 10 cm grid for coarse mesh cars (survives late `loadHero` & chained carves). */
    coarseLive?: { kinds: Uint16Array; size: [number, number, number]; origin: [number, number, number] }
    /** Monotonic revision counter bumped whenever `coarseLive` changes (used by `husk-street.ts` 3D occupancy cache). */
    coarseLiveRev?: number
    /** Its kinds and glass as it was worn, which cars of one model share: what its panes are found from (#958). */
    pristine: { readonly kinds: Uint16Array; readonly size: readonly [number, number, number]; readonly glass: Int16Array }
  }
  interface OrigSkin {
    hero?: { root: HeroSkin; subs: { sub: HeroSubMeshDescriptor; root: HeroSkin }[]; lod1?: HeroSkin; original: HeroOwnership; paint: Pick<VehicleHero, 'tint' | 'paintMaterialId' | 'livery' | 'liveryOn' | 'lamps'> }
    heroGeneration?: number
    /** Renderer ids of the sub-mesh roots loading or loaded under `heroGeneration`, so a release cancels them too. */
    heroSubIds?: string[]
    /** True when this hero vehicle uses only its 10 cm coarse core (no 2.5 cm fine voxel array, #1141). */
    coarseHero?: boolean
    exteriorAir?: Uint8Array
    kinds: Uint16Array
    size: [number, number, number]
    low: [number, number, number]
    per: number
    detail?: number
    surfaceB64?: string
    surfaceRef?: Uint32Array
    carveWheels: boolean
    motor: Motor
    wheelProfile?: WheelProfile
    thingLow: [number, number, number]
    coarseSize: [number, number, number]
    front: VehicleFront
    inside?: {
      kinds: Uint16Array
      size: [number, number, number]
      low: [number, number, number]
      per: number
      surfaceB64?: string
      surfaceRef?: Uint32Array
    }
  }
  interface ChunkSkin {
    parentId: number
    cutKind: number
    coarseHero?: boolean
    coarseCarved?: boolean
    heroPlanes?: HeroPlane[]
    heroPartMask?: number
    charred: number
    piece: Piece
    cabinPiece?: Piece
    cabinPer?: number
    cabinOriginInOrig?: [number, number, number]
    kinds: Uint16Array
    size: [number, number, number]
    surface?: Uint32Array
    per: number
    off: [number, number, number]
    texOffset: [number, number, number]
    fineOriginInOrig: [number, number, number]
    seenOnce: boolean
    waitTicks: number
  }
  /** Where a look's glass cells are (kind 11), three numbers a cell. Cached per array so waking cars skip rescanning millions of cells. */
  const EMPTY_GLASS = new Int16Array(0)
  const EMPTY_FINE_CELLS = new Uint16Array(0)
  const glassCache = new WeakMap<Uint16Array, Int16Array>()
  const filledCache = new WeakMap<Uint16Array, number>()
  const facesCache = new WeakMap<Uint16Array, number>()
  /** A mesh car's look without its tyres (`stripTyres`), one per look, so `carveWheelWells`' own cache (keyed by
   * the array it is given) is hit for every car of one look. */
  const stripped = new WeakMap<Uint16Array, Uint16Array>()
  const strippedTyres = (kinds: Uint16Array, size: [number, number, number], per: number, low: [number, number, number], motor: Motor, profile: WheelProfile) => {
    let out = stripped.get(kinds)
    if (!out) stripped.set(kinds, out = stripTyres(kinds, size, per, low, motor, profile))
    return out
  }
  /**
   * A carved look's surface, by its cells and where its surface came from (the record's text or array, #704): every car
   * of a model and paint shares both, and each one's `wear` decoded the text and filtered it against the carve again
   * (42 and 237 ms of a 5-minute race on the page's thread, `mover (living)`). Null: the carve kept no surface.
   */
  const carvedSurfaces = new WeakMap<Uint16Array, Map<string | Uint32Array, Uint32Array<ArrayBuffer> | null>>()
  const filledOf = (kinds: Uint16Array) => {
    let n = filledCache.get(kinds)
    if (n !== undefined) return n
    n = 0
    for (let i = 0; i < kinds.length; i++) if (kinds[i]) n++
    filledCache.set(kinds, n)
    return n
  }
  /** A part's exposed faces, counted once per cells array (a car is worn again each time it wakes). */
  const facesOf = (kinds: Uint16Array, size: readonly number[]) => {
    let n = facesCache.get(kinds)
    if (n === undefined) { lookWork.faces++; n = exposedFaces(kinds, size); facesCache.set(kinds, n) }
    return n
  }
  const glassOf = (kinds: Uint16Array, size: readonly number[]) => {
    let cached = glassCache.get(kinds)
    if (cached) return cached
    lookWork.glass++
    cached = glassCells(kinds, size)
    glassCache.set(kinds, cached)
    return cached
  }
  // Its dents (#37): one record a part, by the thing's body and the part's place in its look.
  const dents = new VehicleDeformation()
  const dentId = (thing: Thing, part: number) => thing.id * FINE_PARTS + part
  const looks = new Map<Thing, Worn[]>()
  const origBorns = new Map<number, [number, number, number]>()
  const origSkins = new Map<number, OrigSkin>()
  let heroGeneration = 0
  let heroRenderer: HeroRenderer | undefined
  const rootId = (id: number) => `vehicle-root:${id}`
  // Sub-mesh skins get their own ids: roots per thing and sub index, forks per piece and sub index.
  const subRootId = (id: number, index: number) => `${rootId(id)}:sub:${index}`
  const subPieceId = (id: number, index: number) => `vehicle-sub:${id}:${index}`
  // The coarse far exterior (`heroLod1`) likewise: one root per thing, one fork per piece.
  const lod1RootId = (id: number) => `${rootId(id)}:lod1`
  const lod1PieceId = (id: number) => `vehicle-lod1:${id}`
  const heroStatus = new WeakMap<Thing, { status: 'loading' | 'ready' | 'failed'; error?: string }>()
  const chunkSkins = new Map<number, ChunkSkin>()
  const smolderingWrecks = new Map<number, { age: number; maxAge: number; hoodFromCom: [number, number, number] }>()
  let lampClock = 0, rimSparkAcc = 0
  /**
   * The bodies the core has said are cut and living on (#332), by id: on each birth of a body (`Born.carved`), the
   * latest of an id deciding, whether or not this page has a thing for it yet (a page that joins hears the world's
   * births before it is told which body is which thing). The one owner of "this car is carved" on a page: its look,
   * its look's parts and wheels, its dents and Repair, its lamps and seats, and the street's parked cars ask it.
   */
  const carvedBodies = new Map<number, Born['low']>()
  const isCarved = (thing: Thing) => carvedBodies.has(thing.id)
  /** The lamps each thing was last given (`setLamps`), for a piece made again under it. */
  const lampsOf = new WeakMap<Thing, [number, number, number, number] | undefined>()
  /** Self-clips (`childId === parentId`) received before `wear()` finished (e.g. late client log replay, #1151). */
  const pendingSelfClips = new Map<number, SkinClip[]>()
  /** Impacts on a drivable car before its fine look arrives (#61): replayed as soon as `wear` finishes. */
  // Blows that land before a fine look has loaded, replayed onto it (#584: the crash field keeps every one, not six).
  const PENDING_IMPACTS = 64
  const pendingDents = new Map<Thing, { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]>()
  /** A part of a look to wear: its cells and what came with them (`Fine`, its cells read). */
  type WearPart = { kinds: Uint16Array; size: [number, number, number]; per: number; low: [number, number, number]; detail?: number; surface?: string | Uint32Array; wheelProfile?: WheelProfile; carvedFallback?: Uint16Array; kit?: LookKit }
  /**
   * Each look worn (#958), the last 256: whether it was worn from its kits (`kit`), whether it came after its car woke
   * (`late`), how long `wear` held the page's thread, how many whole scans of a part's cells it made there (`scans`),
   * and what it was. Read by the play gate (`arrivals`).
   */
  const arrivalsWorn: { kit: boolean; late: boolean; ms: number; at: number; scans: number; cells: number; faces: number; glass: number; dents: number; windows: number }[] = []
  const fineShiftOf = (orig: OrigSkin, parentId: number): [number, number, number] => {
    const ob = origBorns.get(parentId) ?? orig.thingLow
    return [orig.low[0] + (orig.thingLow[0] - ob[0]), orig.low[1] + (orig.thingLow[1] - ob[1]), orig.low[2] + (orig.thingLow[2] - ob[2])]
  }
  const pruneEmptySurfaceCorners = (surface: Uint32Array, [w, h, d]: readonly number[], kinds: Uint16Array): Uint32Array<ArrayBuffer> => {
    const cw = w + 1, cd = d + 1, strideY = w * d
    const out = new Uint32Array(surface.length)
    try {
      let n = 0
      for (let i = 0; i + 1 < surface.length; i += 2) {
        const cIdx = surface[i]
        const cx = cIdx % cw, rem = (cIdx - cx) / cw, cz = rem % cd, cy = (rem - cz) / cd
        let solid = false
        for (let dy = -1; dy <= 0 && !solid; dy++) {
          const yy = cy + dy
          if (yy < 0 || yy >= h) continue
          const yOff = yy * strideY
          for (let dz = -1; dz <= 0 && !solid; dz++) {
            const zz = cz + dz
            if (zz < 0 || zz >= d) continue
            const row = yOff + zz * w
            for (let dx = -1; dx <= 0; dx++) {
              const xx = cx + dx
              if (xx >= 0 && xx < w && kinds[row + xx] !== 0) { solid = true; break }
            }
          }
        }
        if (solid) { out[n++] = cIdx; out[n++] = surface[i + 1] }
      }
      return out.slice(0, n)
    } finally {
      releaseBuffer(out.buffer)
    }
  }
  const decodeOrigSurface = (orig: { kinds: Uint16Array; size: readonly number[]; carveWheels?: boolean; surfaceB64?: string; surfaceRef?: Uint32Array }): Uint32Array<ArrayBuffer> | undefined => {
    const prune = (raw: Uint32Array) => orig.carveWheels ? pruneEmptySurfaceCorners(raw, orig.size, orig.kinds) : raw.slice()
    if (orig.surfaceRef) return prune(orig.surfaceRef)
    if (!orig.surfaceB64) return undefined
    const raw = decodeSurface(orig.surfaceB64)
    try { return prune(raw) } finally { releaseBuffer(raw.buffer) }
  }
  const ensureWornSurface = (thingId: number, w: Worn): Uint32Array | undefined => {
    if (w.surface) return w.surface
    const orig = origSkins.get(thingId)
    if (!orig) return undefined
    w.surface = decodeOrigSurface(orig)
    return w.surface
  }
  const releaseHero = (id: number, orig: OrigSkin | undefined) => {
    if (orig?.heroGeneration !== undefined) {
      heroRenderer?.releaseSkin(rootId(id), orig.heroGeneration)
      heroRenderer?.releaseSkin(lod1RootId(id), orig.heroGeneration)
      for (const subId of orig.heroSubIds ?? []) heroRenderer?.releaseSkin(subId, orig.heroGeneration)
    }
    if (orig) { orig.hero = undefined; orig.heroGeneration = undefined; orig.heroSubIds = undefined }
  }
  const attachHero = (
    piece: Piece,
    orig: OrigSkin,
    id: number,
    ejected = false,
    planes: HeroPlane[] = [],
    parent?: WornHero,
    partMask?: number,
    hulk = false,
    coarseLive?: { readonly kinds: ArrayLike<number>; readonly size: readonly [number, number, number]; readonly origin: readonly [number, number, number] },
  ) => {
    if (!orig.hero || !heroRenderer || (!orig.coarseHero && !piece.skin)) return
    releaseWornHero(piece.hero)
    piece.hero = undefined
    const renderer = heroRenderer
    const skin = renderer.forkSkin(parent?.skin ?? orig.hero.root, id, ++heroGeneration)
    // Each sub-mesh forks beside the exterior with the same generation lifecycle (#584).
    const subs = orig.hero.subs.map(({ sub, root }, i) => ({ sub,
      skin: renderer.forkSkin(parent?.subs?.find(s => s.sub.id === sub.id)?.skin ?? root, subPieceId(id, i), ++heroGeneration) }))
    const lod1Root = parent?.lod1 ?? orig.hero.lod1
    const lod1 = lod1Root ? renderer.forkSkin(lod1Root, lod1PieceId(id), ++heroGeneration) : undefined
    piece.hero = { skin, ...(subs.length ? { subs } : {}), ...(lod1 ? { lod1 } : {}), original: orig.hero.original, front: orig.front, ...orig.hero.paint, ejected, hulk, partMask, planes }
    // Burned wreck hulks and intact/ejected-panel coarse mesh cars skip occupancy cropping and stay on Early-Z solid (#1141).
    if (orig.coarseHero) {
      if (coarseLive) updateHeroOccupancy(piece, coarseLive.kinds, coarseLive.size, undefined, undefined, 1 / orig.per, coarseLive.origin)
    } else if (!hulk && piece.skin) {
      updateHeroOccupancy(piece, piece.skin, piece.born.size)
    }
    if (piece.charred) {
      skin.heat.seedBlast(orig.front)
      // Sub-mesh skins keep their own heat fields: scorch the cockpit and engine bay with the shell.
      for (const s of subs) s.skin.heat.seedBlast(orig.front)
      // The coarse far skin has its own heat field too: a burning car stays burnt at racing distance.
      lod1?.heat.seedBlast(orig.front)
    }
  }
  const loadHero = (thing: Thing, orig: OrigSkin) => {
    const config = thing.hero
    if (!config) return
    releaseHero(thing.id, orig)
    const generation = ++heroGeneration
    orig.heroGeneration = generation
    // Rims draw through the wheel mesh (`WheelLook.rimMesh`), not as HMS1 sub-skins.
    // On phones, omit sub-meshes on ambient non-ridden traffic/crash cars and omit duplicate lod1 skins so
    // awake pile-ups stay within the phone hero-vertices + hero-atlas GPU budget (#544).
    const phoneTier = DEVICE === 'phone'
    const subConfigs = phoneTier && thing.ambient && thing !== riding
      ? []
      : (config.subMeshes ?? []).filter(sub => sub.slot !== 'rim')
    orig.heroSubIds = subConfigs.map((_, i) => subRootId(thing.id, i))
    heroStatus.set(thing, { status: 'loading' })
    const current = () => origSkins.get(thing.id) === orig && orig.heroGeneration === generation
    void (async () => {
      try {
        if (!o.heroRenderer) throw new Error('Hero renderer unavailable')
        const [renderer, mechanical] = await Promise.all([
          o.heroRenderer(),
          orig.coarseHero ? Promise.resolve(() => false) : mechanicalOwnership(config.mechanical, orig.size),
        ])
        if (!current()) return
        heroRenderer = renderer
        // Coarse mesh cars pass only the ~15 KiB 10 cm body core + restBox metadata (zero 2.5 cm fine skin, #1141).
        const baseline = orig.coarseHero
          ? { kinds: orig.kinds, size: orig.coarseSize, restSize: orig.size, per: orig.per, origin: orig.low }
          : orig
        const lod1Config = phoneTier ? undefined : config.lod1
        const settled = await Promise.allSettled([
          renderer.loadSkin(rootId(thing.id), generation, { descriptor: config.descriptor, charts: config.charts, baseline,
            ...(config.surfaceMask ? { surfaceMask: config.surfaceMask } : {}) }),
          ...subConfigs.map((sub, i) => renderer.loadSkin(subRootId(thing.id, i), generation, { descriptor: sub.descriptor, baseline })),
          ...(lod1Config ? [renderer.loadSkin(lod1RootId(thing.id), generation, { descriptor: lod1Config, charts: config.lod1Charts, baseline })] : []),
        ])
        const loaded = settled.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
        const failed = settled.find(r => r.status === 'rejected')
        if (!current() || failed) {
          for (const skin of loaded) skin.release()
          if (failed) throw failed.reason
          return
        }
        const lod1 = lod1Config ? loaded.pop() : undefined
        const [root, ...subRoots] = loaded
        const cabinSill = thing.eye ? (thing.eye[1] - orig.low[1] - 2.5) * orig.per : 0
        // Compute outsideAir lazily only if a voxel fallback / carve actually inspects heroFaceCovered (#929).
        const origShift = orig.coarseHero ? fineShiftOf(orig, thing.id) : null
        orig.hero = {
          root,
          subs: subConfigs.map((sub, i) => ({ sub, root: subRoots[i] })),
          ...(lod1 ? { lod1 } : {}),
          paint: { tint: config.tint, paintMaterialId: config.paintMaterialId, livery: config.livery, liveryOn: config.liveryOn, lamps: config.lamps },
          original: {
            kinds: orig.kinds,
            size: orig.coarseHero ? orig.coarseSize : orig.size,
            ...(origShift ? { origin: [-origShift[0], -origShift[1], -origShift[2]] as const } : {}),
            mechanical,
            get exteriorAir() { return (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.coarseHero ? orig.coarseSize : orig.size)) },
            cabinSill,
          },
        }
        const worn = looks.get(thing)?.[0]
        if (config.wheels && orig.motor.feet.length === config.wheels.feet.length) {
          orig.wheelProfile = config.wheels
          thing.wheelProfile = config.wheels
        }
        if (worn) attachHero(worn.piece, orig, thing.id, false, worn.heroPlanes ??= [], undefined, worn.heroPartMask, false, worn.coarseLive)
        for (const [id, chunk] of chunkSkins) if (chunk.parentId === thing.id && !chunk.piece.hero) {
          const shift = fineShiftOf(orig, thing.id)
          const coarseLive = orig.coarseHero && (chunk.cutKind <= 3 || chunk.coarseCarved)
            ? { kinds: chunk.kinds, size: chunk.size, origin: [chunk.off[0] - shift[0], chunk.off[1] - shift[1], chunk.off[2] - shift[2]] as const }
            : undefined
          attachHero(chunk.piece, orig, id, chunk.cutKind !== 4, chunk.heroPlanes, undefined, chunk.heroPartMask, chunk.cutKind === 4, coarseLive)
        }
        heroStatus.set(thing, { status: 'ready' })
      } catch (error) {
        if (!current()) return
        releaseHero(thing.id, orig)
        const message = `${thing.name} (${config.descriptor.sha256}): ${String(error)}`
        heroStatus.set(thing, { status: 'failed', error: message })
        console.warn(message)
      }
    })()
  }
  const maybePruneOrigSkin = (parentId: number) => {
    if (things.some((t) => t.id === parentId)) return
    for (const c of chunkSkins.values()) if (c.parentId === parentId) return
    releaseHero(parentId, origSkins.get(parentId))
    origSkins.delete(parentId)
    origBorns.delete(parentId)
  }
  const remeshPiece = (
    current: Piece,
    newKinds: Uint16Array,
    newSize: [number, number, number],
    newSurface: Uint32Array | undefined,
    assign: (p: Piece) => void,
    preserveProps?: Partial<Pick<Piece, 'texOffset' | 'detailSpan' | 'croppedDetail' | 'charred' | 'lampMask'>>,
  ) => {
    let target = current
    if (o.refitLook) {
      o.refitLook(current, newKinds, newSize, newSurface)
    } else if (o.look) {
      const next = o.look(newKinds, newSize, { smooth: current.skin !== undefined, surface: newSurface })
      next.born.com = [0, 0, 0]
      next.pos = [...current.pos] as [number, number, number]
      next.rot = [...current.rot] as [number, number, number, number]
      next.cell = current.cell
      next.lamps = current.lamps
      next.parked = current.parked
      next.strobes = current.strobes
      next.detail = current.detail
      next.deform = current.deform
      next.cracks = current.cracks
      next.lampMask = current.lampMask
      next.texOffset = current.texOffset
      next.detailSpan = current.detailSpan
      next.croppedDetail = current.croppedDetail
      next.charred = current.charred
      next.hero = current.hero
      current.hero = undefined
      current.destroy()
      target = next
    }
    if (preserveProps) {
      if ('texOffset' in preserveProps) target.texOffset = preserveProps.texOffset
      if ('detailSpan' in preserveProps) target.detailSpan = preserveProps.detailSpan
      if ('croppedDetail' in preserveProps) target.croppedDetail = preserveProps.croppedDetail
      if ('charred' in preserveProps) target.charred = preserveProps.charred
      if ('lampMask' in preserveProps) target.lampMask = preserveProps.lampMask
    }
    updateHeroOccupancy(target, newKinds, newSize)
    assign(target)
  }
  const remeshWorn = (
    w: Worn,
    newKinds: Uint16Array,
    newSize: [number, number, number],
    newSurface: Uint32Array | undefined,
    preserveProps?: Partial<Pick<Piece, 'texOffset' | 'detailSpan' | 'croppedDetail' | 'charred' | 'lampMask'>>,
  ) => {
    w.kinds = newKinds
    w.size = [newSize[0], newSize[1], newSize[2]]
    w.surface = newSurface
    w.glass = glassOf(newKinds, newSize)
    remeshPiece(w.piece, newKinds, [newSize[0], newSize[1], newSize[2]], newSurface, (p) => { w.piece = p }, preserveProps)
  }
  const computeLampMask = (deform: DeformState | undefined, nowSec: number, idSeed: number): [number, number, number, number] => {
    if (!deform) return [1, 1, 1, 1]
    const out: [number, number, number, number] = [1, 1, 1, 1]
    for (let k = 0; k < 4; k++) {
      const d = deform.cornerDamage[k]
      if (d >= 0.50) out[k] = 0
      else if (d >= 0.30) out[k] = Math.sin(nowSec * (17 + k * 5) + idSeed * 3.1) * Math.sin(nowSec * (41 + k * 7) + k) > 0.25 ? 0.25 : 0.85
    }
    return out
  }
  const shiftCutParams = (cutKind: number, params: readonly number[], shift: readonly number[]): number[] => {
    if (cutKind === CUT_SPHERE || cutKind === CUT_PLANE) {
      return [params[0] - shift[0], params[1] - shift[1], params[2] - shift[2], ...params.slice(3)]
    }
    if (cutKind === CUT_CAPSULE) {
      return [
        params[0] - shift[0], params[1] - shift[1], params[2] - shift[2],
        params[3] - shift[0], params[4] - shift[1], params[5] - shift[2],
        ...params.slice(6),
      ]
    }
    return [...params]
  }
  const cloneDeform = (src: DeformState | undefined, texOffset: readonly [number, number, number]): DeformState | undefined => {
    if (!src || src.impactCount === 0) return undefined
    const [tx, ty, tz] = texOffset
    const impactCount = src.impactCount
    const impacts = src.impacts.slice(0, Math.max(CRASH_IMPACT_FLOATS * 8, impactCount * CRASH_IMPACT_FLOATS))
    if (tx !== 0 || ty !== 0 || tz !== 0) {
      for (let i = 0; i < impactCount; i++) {
        const o = i * CRASH_IMPACT_FLOATS
        impacts[o] -= tx; impacts[o + 1] -= ty; impacts[o + 2] -= tz
      }
    }
    const wheelCount = src.wheelCount ?? 0
    let wheels: Float32Array | undefined
    if (src.wheels && wheelCount > 0) {
      wheels = src.wheels.slice(0, wheelCount * CRASH_WHEEL_FLOATS)
      if (tx !== 0 || ty !== 0 || tz !== 0) {
        for (let i = 0; i < wheelCount; i++) {
          const o = i * CRASH_WHEEL_FLOATS
          wheels[o] -= tx; wheels[o + 1] -= ty; wheels[o + 2] -= tz
        }
      }
    }
    return {
      revision: src.revision,
      front: src.front,
      health: src.health,
      hoodDamage: src.hoodDamage,
      glassCrack: new Float64Array(src.glassCrack),
      cornerDamage: new Float32Array(src.cornerDamage),
      scuff: src.scuff,
      cabin: new Float64Array([
        src.cabin[0] - tx, src.cabin[1] - ty, src.cabin[2] - tz,
        src.cabin[3] - tx, src.cabin[4] - ty, src.cabin[5] - tz,
      ]),
      impacts,
      impactCount,
      ...(wheels ? { wheels, wheelCount } : {}),
      fineSize: new Float64Array(src.fineSize),
      per: src.per,
    }
  }
  const makeHulkDeform = (
    parentDef: DeformState | undefined,
    texOffset: readonly [number, number, number],
    size: readonly [number, number, number],
    per: number,
    front: 0 | 1 | 2 | 3,
  ): DeformState => {
    const [rw, rh, rd] = size
    const baseDef = cloneDeform(parentDef, texOffset)
    const out: DeformState = baseDef
      ? {
          ...baseDef,
          revision: baseDef.revision + 1,
          health: 0,
          hoodDamage: 1,
          scuff: 1,
          glassCrack: new Float64Array([1, 1, 1, 1]),
          cornerDamage: new Float32Array([1, 1, 1, 1]),
          cabin: new Float64Array([0, 0, 0, 0, 0, 0]),
          fineSize: new Float64Array([rw, rh, rd]),
          per: per > 0 ? per : (baseDef.per > 0 ? baseDef.per : 4),
        }
      : {
          revision: 1,
          front,
          health: 0,
          hoodDamage: 1,
          glassCrack: new Float64Array([1, 1, 1, 1]),
          cornerDamage: new Float32Array([1, 1, 1, 1]),
          scuff: 1,
          cabin: new Float64Array([0, 0, 0, 0, 0, 0]),
          impacts: new Float32Array(CRASH_IMPACT_FLOATS * 8),
          impactCount: 0,
          fineSize: new Float64Array([rw, rh, rd]),
          per: per > 0 ? per : 4,
        }
    // Shallow roof/pillar blast buckling impacts so the greenhouse visibly buckles via crash_field.rs
    // while keeping the wreck's own silhouette (#584, #1147).
    pushCrashImpact(out, [rw * 0.56, rh * 0.94, rd * 0.36], [0.12, -0.96, 0.24], 38, 4000)
    pushCrashImpact(out, [rw * 0.28, rh * 0.90, rd * 0.68], [-0.14, -0.92, -0.34], 38, 4000)
    return out
  }
  const repairLook = (thing: Thing) => {
    pendingDents.delete(thing)
    pendingSelfClips.delete(thing.id)
    thing.appliedSnapImpacts = 0
    thing.unmatchedLiveImpacts = undefined
    dents.repairVehicle(dentId(thing, 0))
    const worn = looks.get(thing)
    const primary = worn?.[0]
    const hadHeroState = Boolean(primary && (primary.heroPartMask !== undefined || (primary.heroPlanes?.length ?? 0) > 0))
    worn?.forEach((w, i) => {
      if (i > 0) dents.repairVehicle(dentId(thing, i))
      w.piece.cracks = undefined
      w.piece.lampMask = undefined
      w.piece.opening = undefined
      w.heroPartMask = undefined
      w.heroPlanes = undefined
      w.strippedPanels = 0
      w.appliedCutKeys?.clear()
      if (w.piece.hero) {
        w.piece.hero.partMask = undefined
        w.piece.hero.planes.length = 0
      }
    })
    const orig = origSkins.get(thing.id)
    if (orig && primary && (primary.kinds !== orig.kinds || primary.shatteredGlass !== 0 || primary.piece.texOffset || primary.piece.charred || hadHeroState)) {
      primary.low = [...orig.low]
      primary.shatteredGlass = 0
      if (orig.coarseHero) {
        primary.kinds = orig.kinds
        primary.coarseLive = undefined
        primary.glass = primary.pristine.glass
        primary.piece.texOffset = undefined
        primary.piece.detailSpan = undefined
        primary.piece.croppedDetail = false
        primary.piece.charred = 0
        primary.piece.lampMask = undefined
      } else {
        const surf = decodeOrigSurface(orig)
        try {
          remeshWorn(primary, orig.kinds, [...orig.size], surf, {
            texOffset: undefined,
            detailSpan: undefined,
            croppedDetail: false,
            charred: 0,
            lampMask: undefined,
          })
        } finally {
          if (orig.surfaceB64 && surf) releaseBuffer(surf.buffer)
        }
        primary.surface = undefined
      }
    }
    if (orig && primary && thing.hero) {
      const heroHeatDirty = Boolean(
        orig.hero && (
          orig.hero.root.heat.revision > 0
          || orig.hero.subs.some((s) => s.root.heat.revision > 0)
          || (orig.hero.lod1?.heat.revision ?? 0) > 0
        ),
      )
      if (orig.hero && !heroHeatDirty) {
        // Fast-path synchronous fork when orig.hero is already loaded and uncharred; avoids async re-fetch & GPU re-upload.
        if (!primary.piece.hero || hadHeroState || primary.piece.hero.live || primary.piece.hero.ejected || primary.piece.hero.hulk) {
          attachHero(primary.piece, orig, thing.id, false, [], undefined, undefined, false)
        }
        heroStatus.set(thing, { status: 'ready' })
      } else {
        if (primary.piece.hero) { releaseWornHero(primary.piece.hero); primary.piece.hero = undefined }
        loadHero(thing, orig)
      }
    }
    carvedBodies.delete(thing.id)
    if (thing === riding) syncRepairBtn()
  }
  /** F and the Repair button. Not in a race (#704): the race's repair is its reset (a wreck's or R's), partial. */
  const repairByHand = () => {
    if (!riding || race.keep) return
    const pt = powertrainOf(riding)
    if ((riding.controls ?? 'drive') === 'drive' && pt !== 'scooter') {
      o.audio?.event('trunk', 0.72, pt)
    }
    repairCar(riding)
  }
  /** What the core says of how near the driven car is to breaking (#704): its look's health falls to nothing over a
   * few contacts the chassis shrugs off, and the core's wear is what breaks it. A car the page struck while parked
   * has no such word, and its look's health stands in (crash-field.ts `engineLevel`). */
  const chassisOf = (thing: Thing) => (thing === riding ? thing.state : undefined)
  const repairCar = (thing: Thing, wear?: number) => {
    if (!thing.alive) return
    const { feet, steer, upright } = thing.motor
    if (!o.world && feet.length > 0 && !(steer === 0 && upright > 0)) {
      o.send(wear === undefined ? { repair: thing.id } : { repair: thing.id, wear: { id: thing.id, wear } })
      o.wake()
    } else {
      repairLook(thing)
    }
  }
  /**
   * Mounts a mesh vehicle (HMS1 `thing.hero` or HSK1 `thing.coarseMesh`) using ONLY its 10 cm coarse `Body.cells`
   * core (~26 KiB): zero 2.5 cm fine voxel decode, zero 1.25 cm cabin smoothing, zero `pieces.ts` voxel face buffers (#1141).
   */
  const wearHero = (thing: Thing) => {
    const config = thing.hero
    const coarseMesh = thing.coarseMesh
    const canClipCarved = Boolean(thing.durableDamage || pendingSelfClips.has(thing.id))
    if ((!config && !coarseMesh) || !o.look || !thing.alive || !things.includes(thing) || looks.has(thing) || (isCarved(thing) && !canClipCarved)) {
      if (!looks.has(thing)) pendingDents.delete(thing)
      return
    }
    const t0 = performance.now()
    const firstFine = thing.fine?.[0]
    const restBox = config?.restBox ?? coarseMesh ?? (firstFine
      ? { size: [...firstFine.size] as [number, number, number], per: firstFine.per, low: [...firstFine.low] as [number, number, number] }
      : { size: [thing.size[0] * 4, thing.size[1] * 4, thing.size[2] * 4] as [number, number, number], per: 4, low: [0, 0, 0] as [number, number, number] })
    const coarseKinds = Uint16Array.from(thing.cells)
    const coarseSize: [number, number, number] = [thing.size[0], thing.size[1], thing.size[2]]
    const piece = o.look(EMPTY_FINE_CELLS, restBox.size, { smooth: false, meshOnly: true })
    piece.born.com = [0, 0, 0]
    piece.cell = 0
    piece.meshDrawn = true
    if ((thing.controls ?? 'drive') === 'drive') {
      piece.lamps = [0, 0, 0, thing.motor.front + 1]
      piece.parked = thing === riding ? false : (thing.parked ?? true)
      piece.strobes = thing === riding ? (Boolean(config?.liveryOn) && policeHornSiren.sirenOn) : (thing.strobes ?? false)
    }
    const wheels = config?.wheels ?? thing.ownWheels
    if (wheels && thing.motor.feet.length === wheels.feet.length) {
      thing.wheelProfile = wheels
    }
    const primaryOrig: OrigSkin = {
      coarseHero: true,
      kinds: coarseKinds,
      size: [restBox.size[0], restBox.size[1], restBox.size[2]],
      low: [restBox.low[0], restBox.low[1], restBox.low[2]],
      per: restBox.per,
      carveWheels: false,
      motor: thing.motor,
      wheelProfile: thing.wheelProfile,
      thingLow: [thing.low[0], thing.low[1], thing.low[2]],
      coarseSize,
      front: (thing.motor.front & 3) as VehicleFront,
    }
    origSkins.set(thing.id, primaryOrig)
    // Scale coarse glass coordinates into rest units so impact cracks center accurately on windows.
    const rawGlass = glassOf(coarseKinds, coarseSize)
    const restGlass = new Int16Array(rawGlass.length)
    for (let g = 0; g < rawGlass.length; g += 3) {
      restGlass[g] = Math.round((rawGlass[g] - restBox.low[0]) * restBox.per)
      restGlass[g + 1] = Math.round((rawGlass[g + 1] - restBox.low[1]) * restBox.per)
      restGlass[g + 2] = Math.round((rawGlass[g + 2] - restBox.low[2]) * restBox.per)
    }
    looks.set(thing, [{
      piece,
      kinds: coarseKinds,
      size: [restBox.size[0], restBox.size[1], restBox.size[2]],
      low: [restBox.low[0], restBox.low[1], restBox.low[2]],
      per: restBox.per,
      glass: restGlass,
      shatteredGlass: 0,
      coarseHero: true,
      coarseHusk: !config,
      pristine: { kinds: coarseKinds, size: coarseSize, glass: restGlass },
    }])
    const worn = looks.get(thing)!
    const queuedClips = pendingSelfClips.get(thing.id)
    if (queuedClips?.length) {
      pendingSelfClips.delete(thing.id)
      if (worn[0]) for (const clip of queuedClips) applySelfSkinClip(thing, primaryOrig, worn[0], clip)
    }
    if (thing.cells.length) {
      thing.cabin = fitCabin(thing.size, thing.motor.front, thing.seats, thing.eye ?? eyeOf(thing), [{ kinds: thing.cells, size: thing.size, per: 1, low: [0, 0, 0] }])
    }
    const queued = pendingDents.get(thing)
    pendingDents.delete(thing)
    const windows = queued ? replayDents(thing, queued) : 0
    if (thing.durableDamage) reconcileDamage(thing, thing.durableDamage)
    if (config) loadHero(thing, primaryOrig)
    arrivalsWorn.push({ kit: true, late: false, ms: +(performance.now() - t0).toFixed(2), at: t0, scans: 0, cells: coarseKinds.length, faces: 0, glass: restGlass.length / 3, dents: queued?.length ?? 0, windows })
    if (arrivalsWorn.length > 256) arrivalsWorn.shift()
    thing.fine = undefined
    thing.finePending = undefined
  }
  /** Canonical signature of a durable geometric cut (cutKind 1/2/3) so wake/reconcile deduplicates by identity (#1151). */
  const cutSignature = (kind: number, params: readonly number[]) =>
    `${kind}:${params.slice(0, 8).map((v) => Math.round(v * 10)).join(',')}`
  /** Applies one `childId === parentId` `SKIN_CLIP` record onto a worn vehicle's primary fine/coarse-hero skin and hero state (#584, #1141, #1151). */
  const applySelfSkinClip = (thing: Thing, orig: OrigSkin, w: Worn, clip: SkinClip) => {
    const shift = fineShiftOf(orig, clip.parentId)
    const plane = clipHeroPlane(clip, shift, orig.per)
    if (orig.coarseHero) {
      if (clip.cutKind === 5 && clip.params[1] >= 0.5) {
        const panelIdx = Math.round(clip.params[0])
        const pMask = panelPartMask(panelIdx)
        if (pMask) {
          w.heroPartMask = ((w.heroPartMask ?? HERO_ALL_PARTS) & ~pMask) >>> 0
          if (w.piece.hero) w.piece.hero.partMask = w.heroPartMask
        }
        if (panelIdx >= 0 && panelIdx < 6) w.strippedPanels = (w.strippedPanels ?? 0) | (1 << panelIdx)
      } else if (clip.cutKind <= 3) {
        if (clip.cutKind >= 1) {
          const sig = cutSignature(clip.cutKind, clip.params)
          if (w.appliedCutKeys?.has(sig)) return
          ;(w.appliedCutKeys ??= new Set()).add(sig)
        }
        const prevGrid: CoarseOccupancyGrid = w.coarseLive ?? { kinds: w.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] }
        const remapped = remapCoarseClip(clip, shift, prevGrid)
        w.kinds = remapped.kinds
        w.coarseLive = { kinds: remapped.kinds, size: remapped.size, origin: remapped.origin }
        w.coarseLiveRev = (w.coarseLiveRev ?? 0) + 1
        if (plane) {
          w.heroPlanes ??= []
          w.heroPlanes.push(plane)
          if (w.piece.hero && w.piece.hero.planes !== w.heroPlanes) w.piece.hero.planes.push(plane)
        }
        updateHeroOccupancy(w.piece, remapped.kinds, remapped.size, undefined, undefined, 1 / orig.per, remapped.origin)
      }
      return
    }
    if (clip.cutKind === 5 && clip.params[1] >= 0.5) {
      const panelIdx = Math.round(clip.params[0])
      const pMask = panelPartMask(panelIdx)
      if (pMask) {
        w.heroPartMask = ((w.heroPartMask ?? HERO_ALL_PARTS) & ~pMask) >>> 0
        if (w.piece.hero) w.piece.hero.partMask = w.heroPartMask
      }
      if (panelIdx >= 0 && panelIdx < 6 && ((w.strippedPanels ?? 0) & (1 << panelIdx)) === 0) {
        w.strippedPanels = (w.strippedPanels ?? 0) | (1 << panelIdx)
        const rawBox = panelCoarseBox(orig.coarseSize, orig.front, panelIdx)
        const shiftedBox: [number, number, number, number, number, number] = [
          rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
          rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
        ]
        const panelOutside = w.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
        const res = stripPanelFromSkin(w.kinds, w.size, w.per, ensureWornSurface(thing.id, w), shiftedBox, 2, panelOutside)
        if (res.removedCount > 0) remeshWorn(w, res.kinds, w.size, res.surface)
      }
    } else if (clip.cutKind <= 3) {
      // Only geometric cuts (1=sphere, 2=plane, 3=capsule) are persisted in `controls.damage.cuts`;
      // mask-only bullet chips (`cutKind === 0`) clip the live fine skin without recording a durable cut signature.
      if (clip.cutKind >= 1) {
        const sig = cutSignature(clip.cutKind, clip.params)
        if (w.appliedCutKeys?.has(sig)) return
        ;(w.appliedCutKeys ??= new Set()).add(sig)
      }
      const maskOffset: [number, number, number] = [clip.off[0] - shift[0], clip.off[1] - shift[1], clip.off[2] - shift[2]]
      const res = clipFineSkin({
        kinds: w.kinds,
        size: w.size,
        per: w.per,
        surface: ensureWornSurface(thing.id, w),
        maskBits: clip.mask,
        maskOffset,
        maskSize: clip.size,
        cutKind: clip.cutKind,
        cutParams: shiftCutParams(clip.cutKind, clip.params, shift),
        crop: false,
      })
      if (res.removedCount > 0) {
        if (plane) {
          w.heroPlanes ??= []
          w.heroPlanes.push(plane)
          if (w.piece.hero && w.piece.hero.planes !== w.heroPlanes) w.piece.hero.planes.push(plane)
        }
        remeshWorn(w, res.kinds, res.size, res.surface)
      }
    }
  }

  /** Replays one impact stored in original uncropped vehicle coarse cells (`localBox`), independent of current pose (#1151). */
  const applyLocalImpact = (
    thing: Thing,
    localBox: readonly [number, number, number],
    localNormal: readonly [number, number, number] | undefined,
    speed: number,
    push: number,
    broke?: Broke[],
  ) => {
    const worn = looks.get(thing), body = o.piece(thing.id)
    if (!worn) {
      if (body) {
        const b = body.born
        const localHit: [number, number, number] = [
          localBox[0] - (b.low[0] - thing.low[0]),
          localBox[1] - (b.low[1] - thing.low[1]),
          localBox[2] - (b.low[2] - thing.low[2]),
        ]
        const out = localNormal
          ? [localNormal[0], localNormal[1], localNormal[2]] as [number, number, number]
          : localHit.map((v, a) => { const d = Math.max(-1, Math.min(1, (v - b.size[a] / 2) / Math.max(b.size[a] / 2, 1e-3))); return d * d * d * (a === 1 ? 0.5 : 1) }) as [number, number, number]
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        const state = dents.recordImpact(
          dentId(thing, 0),
          { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: b.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
          localHit,
          out,
          speed,
          push,
        )
        if (state) body.deform = state
      }
      return
    }
    const eye = eyeOf(thing), lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM], hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
    for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
      hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
    }
    const poseAt = body?.pos ?? [0, 0, 0]
    const poseRot = body?.rot ?? [0, 0, 0, 1]
    worn.forEach((w, i) => {
      if (i > 0 && w.per > 4) return
      const cell = 1 / w.per
      const local: [number, number, number] = [localBox[0] - w.low[0], localBox[1] - w.low[1], localBox[2] - w.low[2]]
      let normal: [number, number, number]
      if (localNormal && Math.hypot(localNormal[0], localNormal[1], localNormal[2]) > 1e-6) {
        normal = [localNormal[0], localNormal[1], localNormal[2]]
      } else {
        const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - w.size[a] / 2) / (w.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        normal = [out[0], out[1], out[2]]
      }
      const cabin = { min: lo.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number], max: hi.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number] }
      const prev = dents.get(dentId(thing, i))?.glassCrack
      const was0 = prev ? prev[0] : 0, was1 = prev ? prev[1] : 0, was2 = prev ? prev[2] : 0, was3 = prev ? prev[3] : 0
      const state = dents.recordImpact(
        dentId(thing, i),
        { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell, born: { com: [0, 0, 0], size: w.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
        local,
        normal,
        speed,
        push,
        cabin,
        crashWheels(thing, w.low, w.per),
      )
      if (!state) return
      w.piece.deform = state
      const prevs = [was0, was1, was2, was3]
      if (w.glass.length) {
        let nearIdx = -1
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] <= prevs[z]) continue
          if (nearIdx < 0) {
            let best = Infinity
            const x = local[0] / cell, y = local[1] / cell, zz = local[2] / cell
            for (let g = 0; g < w.glass.length; g += 3) {
              const far = (w.glass[g] - x) ** 2 + (w.glass[g + 1] - y) ** 2 + (w.glass[g + 2] - zz) ** 2
              if (far < best) { best = far; nearIdx = g }
            }
          }
          w.piece.cracks ??= [null, null, null, null]
          w.piece.cracks[z] = [w.glass[nearIdx] + 0.5, w.glass[nearIdx + 1] + 0.5, w.glass[nearIdx + 2] + 0.5]
        }
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] < 0.72 || (w.shatteredGlass & (1 << z)) !== 0 || !w.glass.length) continue
          w.shatteredGlass |= 1 << z
          const struckWin: Broke = { w, z: z as WindowZone, at: [poseAt[0], poseAt[1], poseAt[2]], rot: [poseRot[0], poseRot[1], poseRot[2], poseRot[3]], speed }
          if (broke) broke.push(struckWin)
          else breakWindow(thing, struckWin)
        }
      }
    })
  }

  /**
   * Reconciles a living vehicle's visual + hero + structural state against an authoritative durable
   * `VehicleDamageSnapshot` from `world.mjs` (#1151). Idempotent across live fast clients, slow clients that
   * dropped transient `STATE`/`STRUCK` frames, late-joining clients, sleep/wake, and full server restarts.
   */
  const reconcileDamage = (thing: Thing, snap: VehicleDamageSnapshot) => {
    thing.durableDamage = snap
    if ((thing.appliedDamageRev ?? 0) >= snap.rev) return
    const worn = looks.get(thing)
    // Wait until async look loading (`fetchKinds` / `finePending`) completes so impacts/clips land on the fine/hero skin.
    if (!worn && (thing.kept?.length || thing.hero || thing.finePending)) return

    const isClean = snap.impacts.length === 0
      && (snap.partMask >>> 0) === (HERO_ALL_PARTS >>> 0)
      && snap.planes.length === 0
      && !(snap.cuts?.length)
      && snap.charred <= 0
      && snap.glassCrack.every((g) => g <= 0)
    if (isClean) {
      if ((thing.appliedDamageRev ?? 0) > 0 || (dents.get(dentId(thing, 0))?.impactCount ?? 0) > 0) repairLook(thing)
      thing.appliedSnapImpacts = 0
      thing.unmatchedLiveImpacts = undefined
      thing.appliedDamageRev = snap.rev
      return
    }

    // 1. Reconcile `snap.impacts` by spatial/speed identity against unmatched live strikes:
    //    - Fast clients consume matching live strikes with zero duplicate application and preserve >48 live dents.
    //    - Partial-STATE-loss clients (e.g. missed strike A, received strike B) apply A and skip B.
    //    - Slow/late/restarted clients apply all missing impacts deterministically.
    const primaryWorn = worn?.[0]
    const broke: Broke[] = []
    const unmatched = thing.unmatchedLiveImpacts
    const startIdx = thing.appliedSnapImpacts ?? 0
    for (let idx = startIdx; idx < snap.impacts.length; idx++) {
      const imp = snap.impacts[idx]
      let matched = -1
      if (unmatched?.length) {
        const spdTol = Math.max(2.5, imp.speed * 0.05)
        for (let u = 0; u < unmatched.length; u++) {
          const cand = unmatched[u]
          if (Math.abs(cand.speed - imp.speed) <= spdTol
            && Math.hypot(cand.at[0] - imp.at[0], cand.at[1] - imp.at[1], cand.at[2] - imp.at[2]) <= 2.0) {
            matched = u
            break
          }
        }
      }
      if (matched >= 0) {
        unmatched!.splice(matched, 1)
      } else {
        applyLocalImpact(thing, imp.at, imp.normal, imp.speed, imp.push, broke)
      }
    }
    thing.appliedSnapImpacts = Math.max(startIdx, snap.impacts.length)
    // Enforce durable `glassCrack` floor (e.g. if impacts hit MAX_DURABLE_IMPACTS or glass was cracked directly).
    if (snap.glassCrack.some((g) => g > 0)) {
      const target = primaryWorn?.piece ?? o.piece(thing.id)
      const state = dents.get(dentId(thing, 0))
      if (state) {
        let bumped = false
        for (let z = 0; z < 4; z++) {
          if (snap.glassCrack[z] > state.glassCrack[z]) {
            state.glassCrack[z] = snap.glassCrack[z]
            bumped = true
          }
          if (primaryWorn && state.glassCrack[z] >= 0.72 && (primaryWorn.shatteredGlass & (1 << z)) === 0 && primaryWorn.glass.length) {
            primaryWorn.shatteredGlass |= 1 << z
            const p = target?.pos ?? [0, 0, 0]
            const r = target?.rot ?? [0, 0, 0, 1]
            broke.push({ w: primaryWorn, z: z as WindowZone, at: [p[0], p[1], p[2]], rot: [r[0], r[1], r[2], r[3]], speed: 60 })
          }
        }
        if (bumped) state.revision++
        if (target) target.deform = state
      }
    }
    if (broke.length) {
      const gathered = new Map<Worn, { kinds: Uint16Array; mask: Uint8Array; taken: { dirty: { low: [number, number, number]; size: [number, number, number] } }[] }>()
      for (const b of broke) {
        if (b.w.coarseHero) {
          breakWindow(thing, b)
          continue
        }
        const found = panesNow(thing, b.w)
        if (!found || found.front !== ((thing.motor.front & 3) as VehicleFront) || !found.size.every((n, a) => n === b.w.size[a])) continue
        let g = gathered.get(b.w)
        if (!g) gathered.set(b.w, (g = { kinds: b.w.kinds.slice(), mask: new Uint8Array(b.w.kinds.length), taken: [] }))
        const { dirty } = takeWindowGlass(g.kinds, b.w.size, found, b.z, g.mask, b.z + 1)
        if (!dirty) continue
        if (b.w.piece.cracks) b.w.piece.cracks[b.z] = null
        b.w.kinds = g.kinds
        b.w.glass = filterGlassCoords(b.w.glass, g.kinds, b.w.size)
        g.taken.push({ dirty })
      }
      for (const [w, g] of gathered) {
        let surface = ensureWornSurface(thing.id, w)
        if (surface) {
          const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
          for (const { dirty } of g.taken) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], dirty.low[a]); hi[a] = Math.max(hi[a], dirty.low[a] + dirty.size[a]) }
          surface = filterCarvedSurface(surface, w.size, g.mask, { low: [lo[0], lo[1], lo[2]], size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] })
        }
        glassCache.set(g.kinds, w.glass)
        remeshWorn(w, g.kinds, w.size, surface)
        releaseBuffer(g.mask.buffer)
      }
    }

    // 2. Sync `partMask` (breakaway panels), structural `cuts`, `planes`, and `charred` on the primary fine/hero skin.
    const orig = origSkins.get(thing.id)
    if (primaryWorn && orig) {
      const shift = fineShiftOf(orig, thing.id)
      const nextMask = snap.partMask >>> 0
      if (nextMask !== (HERO_ALL_PARTS >>> 0) || primaryWorn.heroPartMask !== undefined) {
        primaryWorn.heroPartMask = nextMask
        if (primaryWorn.piece.hero) primaryWorn.piece.hero.partMask = nextMask
      }
      if (!orig.coarseHero) for (let panelIdx = 0; panelIdx < 6; panelIdx++) {
        const pBit = panelPartMask(panelIdx)
        if (pBit && (nextMask & pBit) === 0 && ((primaryWorn.strippedPanels ?? 0) & (1 << panelIdx)) === 0) {
          primaryWorn.strippedPanels = (primaryWorn.strippedPanels ?? 0) | (1 << panelIdx)
          const rawBox = panelCoarseBox(orig.coarseSize, orig.front, panelIdx)
          const shiftedBox: [number, number, number, number, number, number] = [
            rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
            rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
          ]
          const panelOutside = primaryWorn.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
          const res = stripPanelFromSkin(primaryWorn.kinds, primaryWorn.size, primaryWorn.per, ensureWornSurface(thing.id, primaryWorn), shiftedBox, 2, panelOutside)
          if (res.removedCount > 0) remeshWorn(primaryWorn, res.kinds, primaryWorn.size, res.surface)
        }
      }
      // Replay any durable structural cuts not already applied via live/queued SKIN_CLIP (deduplicated by cut signature).
      const cuts = snap.cuts ?? []
      if (cuts.length) {
        const appliedKeys = (primaryWorn.appliedCutKeys ??= new Set())
        const [csx, csy, csz] = orig.coarseSize
        let fullMask: Uint32Array | null = null
        const maskOffset: [number, number, number] = [-shift[0], -shift[1], -shift[2]]
        for (const c of cuts) {
          const sig = cutSignature(c.kind, c.params)
          if (appliedKeys.has(sig)) continue
          appliedKeys.add(sig)
          let maskBits: Uint32Array
          if (c.kind === 2 && snap.planes.length) {
            // For a cleave without a live SKIN_CLIP mask, derive the surviving-island half-space mask from `snap.planes`
            // so both the kerf AND the detached side are removed instead of retaining both islands (#1151).
            const [cx, cy, cz, cnx, cny, cnz] = c.params
            const clen = Math.hypot(cnx, cny, cnz)
            const half = Math.max(0, c.params[6] ?? 0)
            const matchPlane = clen > 1e-8 ? snap.planes.find(([pnx, pny, pnz, pd]) => {
              const dot = Math.abs((pnx * cnx + pny * cny + pnz * cnz) / clen)
              if (dot < 0.98) return false
              const dist = pnx * cx + pny * cy + pnz * cz + pd
              return Math.abs(Math.abs(dist) - half) < 0.35
            }) : undefined
            if (matchPlane) {
              const [pnx, pny, pnz, pd] = matchPlane
              maskBits = new Uint32Array(Math.ceil((csx * csy * csz) / 32))
              for (let my = 0; my < csy; my++) for (let mz = 0; mz < csz; mz++) for (let mx = 0; mx < csx; mx++) {
                if ((mx + 0.5) * pnx + (my + 0.5) * pny + (mz + 0.5) * pnz + pd >= -1e-3) {
                  const bit = (my * csz + mz) * csx + mx
                  maskBits[bit >>> 5] |= 1 << (bit & 31)
                }
              }
            } else {
              fullMask ??= new Uint32Array(Math.ceil((csx * csy * csz) / 32)).fill(0xffffffff)
              maskBits = fullMask
            }
          } else {
            fullMask ??= new Uint32Array(Math.ceil((csx * csy * csz) / 32)).fill(0xffffffff)
            maskBits = fullMask
          }
          if (orig.coarseHero) {
            const curKinds = primaryWorn.coarseLive?.kinds ?? primaryWorn.kinds
            const curSize = primaryWorn.coarseLive?.size ?? orig.coarseSize
            const curOrigin: [number, number, number] = primaryWorn.coarseLive?.origin ?? [-shift[0], -shift[1], -shift[2]]
            const coarseShift: [number, number, number] = [curOrigin[0] + shift[0], curOrigin[1] + shift[1], curOrigin[2] + shift[2]]
            const res = clipFineSkin({
              kinds: curKinds,
              size: curSize,
              per: 1,
              maskBits,
              maskOffset: [-coarseShift[0], -coarseShift[1], -coarseShift[2]],
              maskSize: orig.coarseSize,
              cutKind: c.kind,
              cutParams: shiftCutParams(c.kind, c.params, coarseShift),
              crop: false,
            })
            if (res.removedCount > 0) {
              primaryWorn.kinds = res.kinds
              primaryWorn.coarseLive = { kinds: res.kinds, size: [...curSize], origin: curOrigin }
              updateHeroOccupancy(primaryWorn.piece, res.kinds, curSize, undefined, undefined, 1 / orig.per, curOrigin)
            }
          } else {
            const res = clipFineSkin({
              kinds: primaryWorn.kinds,
              size: primaryWorn.size,
              per: primaryWorn.per,
              surface: ensureWornSurface(thing.id, primaryWorn),
              maskBits,
              maskOffset,
              maskSize: orig.coarseSize,
              cutKind: c.kind,
              cutParams: shiftCutParams(c.kind, c.params, shift),
              crop: false,
            })
            if (res.removedCount > 0) remeshWorn(primaryWorn, res.kinds, res.size, res.surface)
          }
        }
      }
      // Sync HMS1 cleave planes from durable coarse planes without duplicating planes already applied by SKIN_CLIP.
      if (snap.planes.length) {
        const desired = snap.planes.map((p) => coarsePlaneToHeroPlane(p, shift, orig.per))
        const existing = (primaryWorn.heroPlanes ??= [])
        for (const dp of desired) {
          const dup = existing.some((ep) => Math.hypot(ep[0] - dp[0], ep[1] - dp[1], ep[2] - dp[2]) < 1e-2 && Math.abs(ep[3] - dp[3]) < 0.25)
          if (!dup) {
            existing.push(dp)
            if (primaryWorn.piece.hero && primaryWorn.piece.hero.planes !== existing) primaryWorn.piece.hero.planes.push(dp)
          }
        }
      }
    }

    // 3. Apply durable `charred` intensity across worn parts (or coarse body).
    if (snap.charred > 0) {
      if (worn) {
        for (const w of worn) {
          w.piece.charred = Math.max(w.piece.charred ?? 0, snap.charred)
          if (snap.charred > 0.5 && w.piece.hero && w.piece.hero.skin.heat.revision === 0) {
            w.piece.hero.skin.heat.seedBlast(thing.motor.front)
            for (const s of w.piece.hero.subs ?? []) s.skin.heat.seedBlast(thing.motor.front)
            w.piece.hero.lod1?.heat.seedBlast(thing.motor.front)
          }
        }
      } else {
        const body = o.piece(thing.id)
        if (body) body.charred = Math.max(body.charred ?? 0, snap.charred)
      }
    }

    // 4. Mirror detached wheel / wear / wrecked state when LIVE hasn't arrived yet (e.g. sleeping car on late join).
    if (!thing.state && (snap.detached_wheels || snap.wear || snap.wrecked)) {
      thing.state = {
        id: thing.id,
        speed: 0,
        feet: Math.max(0, thing.motor.feet.length - popcount8(snap.detached_wheels ?? 0)),
        touches: 0,
        go: 0,
        turn: 0,
        rise: 0,
        aloft: false,
        boosting: false,
        launching: false,
        needsRepair: Boolean(snap.detached_wheels || snap.detached_panels || snap.hull_crush?.some((v) => v > 0)),
        wrecked: Boolean(snap.wrecked),
        boost: 1,
        burnout: 0,
        detachedWheels: (snap.detached_wheels ?? 0) & 15,
        wear: snap.wear ?? 0,
        frame: [0, 0, 0, 1],
      }
    }
    thing.appliedDamageRev = snap.rev
    if (thing === riding) syncRepairBtn()
  }
  const popcount8 = (b: number) => { let n = 0; for (let i = 0; i < 8; i++) if (b & (1 << i)) n++; return n }

  const canClipCarved = (thing: Thing) => Boolean(thing.durableDamage || pendingSelfClips.has(thing.id))
  const wear = (thing: Thing, parts: WearPart[], late = false) => {
    if (thing.hero) { wearHero(thing); return }
    if (!o.look || !thing.alive || !things.includes(thing) || looks.has(thing) || (isCarved(thing) && !canClipCarved(thing)) || !parts.length) { if (!looks.has(thing)) pendingDents.delete(thing); return }
    const t0 = performance.now(), work0 = lookWork.faces + lookWork.glass + lookWork.air + lookWork.panes
    const wornParts = parts
    // Within what a look may be, counted before any of it is made into faces: its parts' boxes, and their exposed faces
    // (counted with its kit, off the page's thread, where it came with one: look-kit.ts, #958).
    let faces = 0
    for (const f of wornParts) if (f.kit) facesCache.set(f.kinds, f.kit.faces)
    for (const f of wornParts) if (isWornLook(f)) faces += facesOf(f.kinds, f.size)
    const over = lookOver(wornParts, faces)
    if (over) { console.warn(`a look of ${wornParts.length} parts is more than a look may be (${over}): the thing is drawn as its own cells`); return }
    const carveWheels = rollsOnCarWheels(thing.motor, thing.controls)
    let primaryOrig: OrigSkin | undefined
    let insideOrig: OrigSkin['inside'] | undefined
    let fromKit = 0
    looks.set(thing, wornParts.map((f, i) => {
      // High-resolution interior cabin parts (i > 0 && per > 4, the kept cars' 1.25 cm seats and dash) need no wheel-well
      // carving; they are drawn smooth as the outside is (sf/cabin.mjs makes them solids for it, #257), but not pictured.
      const interior = i > 0 && f.per > 4
      const carving = carveWheels && !interior
      const preCarved = carving && f.wheelProfile !== undefined
      const decodedRawSurface = !preCarved && typeof f.surface === 'string'
      // A car of a model and paint already worn: its carve is kept (wheel-carve.ts) and so is its carved surface.
      const kept = carving && !preCarved && f.surface ? carvedSurfaces.get(f.kinds)?.get(f.surface) : undefined
      const rawSurface = preCarved
        ? (typeof f.surface === 'string' ? undefined : f.surface as Uint32Array | undefined)
        : kept !== undefined ? (decodedRawSurface ? undefined : f.surface as Uint32Array)
        : f.surface ? (decodedRawSurface ? decodeSurface(f.surface as string) : f.surface as Uint32Array) : undefined
      // A mesh car's looks carry tyres for the street and the garage (sf/bake-mesh.mjs `fillTyres`, #584); awake, its
      // wheels are drawn by the wheel pass in the same cylinders, so its look is carved from a copy without them.
      const heroFeet = thing.hero?.wheels
      const uncarved = carving && !preCarved && heroFeet && heroFeet.feet.length === thing.motor.feet.length
        ? strippedTyres(f.kinds, f.size, f.per, f.low, thing.motor, heroFeet) : f.kinds
      let carved = carving && !preCarved ? carveWheelWells(uncarved, f.size, f.per, f.low, thing.motor, thing.size, kept !== undefined ? null : rawSurface, thing.ownWheels ? { own: thing.ownWheels } : undefined) : null
      if (preCarved && !thing.wheelProfile) thing.wheelProfile = f.wheelProfile
      else if (carved && !thing.wheelProfile) thing.wheelProfile = carved.profile
      if (carved && f.surface && kept === undefined) {
        let bySource = carvedSurfaces.get(f.kinds)
        if (!bySource) carvedSurfaces.set(f.kinds, (bySource = new Map()))
        bySource.set(f.surface, carved.surface ?? null)
      }
      const kinds = carved ? carved.kinds : f.kinds
      const surface = carved ? (kept !== undefined ? kept ?? undefined : carved.surface) : rawSurface
      let piece: Piece
      try {
        piece = o.look!(kinds, f.size, { smooth: true, fallback: f.carvedFallback ?? (carved ? f.kinds : undefined), surface })
      } finally {
        if (decodedRawSurface && rawSurface) releaseBuffer(rawSurface.buffer)
        // (A carved surface is kept for the next car of this model and paint: never let go here.)
        if (carved?.surface && !f.surface) releaseBuffer(carved.surface.buffer)
      }
      // Placed by its low corner, so that a part is where `low` says however it is turned.
      piece.born.com = [0, 0, 0]
      piece.cell = 0
      // Keep unmounted/woken parked vehicle lamps explicitly off (lampAxis = front + 1) so pieces.ts never lights them as generic lamps.
      if ((thing.controls ?? 'drive') === 'drive') {
        piece.lamps = [0, 0, 0, thing.motor.front + 1]
        piece.parked = thing === riding ? false : (thing.parked ?? true)
        piece.strobes = thing === riding ? (Boolean(piece.hero?.liveryOn) && policeHornSiren.sirenOn) : (thing.strobes ?? false)
      }
      // Its detail atlas: four of its texels to a cell of 2.5 cm, so sixteen over this look's cells to the 10 cm.
      if (f.detail && !interior) piece.detail = f.detail + Math.round(16 / f.per)
      if (i === 0 && !interior) {
        primaryOrig = {
          kinds,
          size: [f.size[0], f.size[1], f.size[2]],
          low: [f.low[0], f.low[1], f.low[2]],
          per: f.per,
          ...(piece.detail !== undefined ? { detail: piece.detail } : {}),
          ...(decodedRawSurface ? { surfaceB64: f.surface as string } : rawSurface ? { surfaceRef: rawSurface } : {}),
          carveWheels,
          motor: thing.motor,
          wheelProfile: f.wheelProfile ?? carved?.profile ?? thing.wheelProfile,
          thingLow: [thing.low[0], thing.low[1], thing.low[2]],
          coarseSize: [thing.size[0], thing.size[1], thing.size[2]],
          front: (thing.motor.front & 3) as VehicleFront,
        }
        origSkins.set(thing.id, primaryOrig)
      } else if (interior && !insideOrig) {
        insideOrig = {
          kinds: kinds.slice(),
          size: [f.size[0], f.size[1], f.size[2]],
          low: [f.low[0], f.low[1], f.low[2]],
          per: f.per,
          ...(decodedRawSurface ? { surfaceB64: f.surface as string } : rawSurface ? { surfaceRef: rawSurface.slice() } : {}),
        }
      }
      // Its glass, outside air and windows from its kit when it is worn as its kit was made (not carved again here).
      const kit = f.kit && kinds === f.kinds && !interior ? f.kit : undefined
      if (kit) {
        glassCache.set(kinds, kit.glass)
        if (kit.air) exteriorAirCache.set(kinds, kit.air)
        if (kit.panes !== undefined) panes.set(kit.glass, { steps: null, found: kit.panes })
        if (kit.air && i === 0) primaryOrig!.exteriorAir = kit.air
        fromKit++
      }
      const glass = interior ? EMPTY_GLASS : glassOf(kinds, f.size)
      return { piece, kinds, size: f.size, low: f.low, per: f.per, glass, shatteredGlass: 0, pristine: { kinds, size: f.size, glass }, ...(piece.detail !== undefined ? { detail: piece.detail } : {}) }
    }))
    if (primaryOrig && insideOrig) primaryOrig.inside = insideOrig
    // Drain any self-clips (`SKIN_CLIP`) buffered before `wear()` finished (e.g. late client log replay, #1151).
    const worn = looks.get(thing)!
    const queuedClips = pendingSelfClips.get(thing.id)
    if (queuedClips?.length) {
      pendingSelfClips.delete(thing.id)
      if (primaryOrig && worn[0]) for (const clip of queuedClips) applySelfSkinClip(thing, primaryOrig, worn[0], clip)
    }
    // The eye where it sees out (#74) and the cabin envelope where the rider sits: measured once as its look is worn.
    const eye = clearEye(eyeOf(thing), thing.motor.front, wornParts)
    if (eye) thing.eye = eye
    thing.cabin = fitCabin(thing.size, thing.motor.front, thing.seats, thing.eye ?? eyeOf(thing), wornParts)
    // Replay buffered live strikes FIRST so `unmatchedLiveImpacts` tracks them; `reconcileDamage` then consumes
    // snapshot-covered hits without duplication while preserving newer/post-cap buffered strikes (#1151).
    const queued = pendingDents.get(thing)
    pendingDents.delete(thing)
    const windows = queued ? replayDents(thing, queued) : 0
    // Reconcile durable damage snapshot (`controls.damage`) BEFORE `loadHero` so HMS1 mounts with exact `partMask`/`planes`/`charred`/`deform`.
    if (thing.durableDamage) reconcileDamage(thing, thing.durableDamage)
    if (primaryOrig && thing.hero) loadHero(thing, primaryOrig)
    arrivalsWorn.push({ kit: fromKit > 0 && fromKit === worn.filter((w, i) => !(i > 0 && w.per > 4)).length, late, ms: +(performance.now() - t0).toFixed(2), at: t0, scans: lookWork.faces + lookWork.glass + lookWork.air + lookWork.panes - work0, cells: worn.reduce((n, w) => n + w.kinds.length, 0), faces, glass: worn.reduce((n, w) => n + w.glass.length / 3, 0), dents: queued?.length ?? 0, windows })
    if (arrivalsWorn.length > 256) arrivalsWorn.shift()
    // On phones, solo cars (ambient and summoned/kept) keep carved skins on `looks`/`piece.skin`/`origSkins` and only
    // need box metadata on `thing.fine`, so drop the duplicate uncarved `Uint16Array` reference right after `wear()` (#544, #929).
    if (!o.world && DEVICE === 'phone' && thing.fine?.length) {
      thing.fine = thing.fine.map((f) => ({
        size: f.size,
        per: f.per,
        low: f.low,
        cells: EMPTY_FINE_CELLS,
        ...(f.detail !== undefined ? { detail: f.detail } : {}),
      }))
    }
  }
  const unwear = (thing: Thing, keepPrimaryDent = false) => {
    pendingDents.delete(thing)
    clearVehicleSteer(thing.id)
    // Its dents go with its look: a body's id may be given to another thing later.
    looks.get(thing)?.forEach((w, i) => {
      w.piece.destroy()
      if (i > 0) dents.clearVehicle(dentId(thing, i))
    })
    if (!keepPrimaryDent) dents.clearVehicle(dentId(thing, 0))
    looks.delete(thing)
    thing.fine = undefined
    thing.finePending = undefined
  }
  /**
   * A thing cut, living on (#332): its fine look is of the whole of it and nothing here can cut it as the core cut
   * the cells (the page is told faces, not cells), so it is let go for good and its own cells, as cut, are drawn. Its
   * wheels are drawn on its feet as on any coarse body, and its riders sit where its own cells have room for them
   * (`bare`). Dents from the main fine part carry over to the coarse grid's corner.
   */
  const cut = (thing: Thing) => {
    unwear(thing, true)
    thing.kept = undefined
    thing.cabin = undefined
    thing.wheelProfile = undefined
    if (thing.bare) {
      thing.seats = thing.bare.seats
      thing.eye = thing.bare.eye
      thing.seat = thing.seats[0] ? [thing.seats[0][0] - thing.size[0] / 2, thing.seats[0][1] - thing.size[1] / 2, thing.seats[0][2] - thing.size[2] / 2] : undefined
    }
    if (thing === riding) syncRepairBtn()
  }
  /** Where a part of a thing's look is when its body is at `pos` turned `rot` (as `follow` places it). */
  const partAt = (thing: Thing, body: Piece, w: Worn, pos: readonly number[], rot: readonly number[]): [number, number, number] => {
    const b = body.born, v = turned(rot, [w.low[0] - (b.low[0] - thing.low[0]) - b.com[0], w.low[1] - (b.low[1] - thing.low[1]) - b.com[1], w.low[2] - (b.low[2] - thing.low[2]) - b.com[2]])
    return [pos[0] + v[0], pos[1] + v[1], pos[2] + v[2]]
  }
  /**
   * A vehicle struck hard (#37): each part of its look is dented where it was struck, pushed in from where it was
   * struck. The core says where and how fast, not which way: the way out of the look's own box at that place, so
   * a corner is struck from both its sides. The driver's eye and every seat are kept clear, with room for the head.
   */
  /** The tyres a worn part's crash field keeps its skin clear of (#584), in that part's fine cells: each foot's
   * carved hub with its tyre's radius and width and 3 cm of clearance. None without a carved wheel profile; every page
   * carves the same profile from the same look, so every page builds the same field. */
  const crashWheels = (thing: Thing, low: readonly number[], per: number): CrashWheel[] => {
    const feet = thing.motor.feet, profile = thing.wheelProfile?.feet
    if (!profile || profile.length !== feet.length) return []
    const alongX = thing.motor.front < 2, out: CrashWheel[] = []
    for (let i = 0; i < feet.length; i++) {
      const at = feet[i].at, p = profile[i]
      const hub = [alongX ? at[0] : p.centerLat, p.restHubY, alongX ? p.centerLat : at[2]]
      out.push({ center: [(hub[0] - low[0]) * per, (hub[1] - low[1]) * per, (hub[2] - low[2]) * per],
        radius: (p.radius + 0.3) * per, halfWidth: (0.5 * p.width + 0.3) * per, axis: alongX ? 2 : 0 })
    }
    return out
  }
  /**
   * Each look's windows (#958): which window each glass cell is, found once per look before a crash rather than in the
   * blow's frame, where it held the page's thread 10 to 12 ms a window. Keyed by the look's glass as worn, which the
   * cars of one model share; `tendPanes` finds them a slice at a time, under `PANE_BUDGET_MS` a frame.
   */
  const panes = new WeakMap<Int16Array, { steps: Generator<void, GlassPanes | null, void> | null; found: GlassPanes | null }>()
  function* paneSteps(thing: Thing, w: Worn): Generator<void, GlassPanes | null, void> {
    if (w.coarseHero) return null
    const { kinds, size, glass } = w.pristine, orig = origSkins.get(thing.id)
    lookWork.panes++
    let outside: Uint8Array | undefined
    if (orig && kinds.length === orig.kinds.length) {
      if (!orig.exteriorAir) { orig.exteriorAir = cachedOutsideAir(orig.kinds, orig.size); yield }
      outside = orig.exteriorAir
    }
    return yield* glassPaneSteps(kinds, size, w.per, (thing.motor.front & 3) as VehicleFront, { outside, glass })
  }
  const paneJob = (thing: Thing, w: Worn) => {
    let job = panes.get(w.pristine.glass)
    if (!job) { job = { steps: paneSteps(thing, w), found: null }; panes.set(w.pristine.glass, job) }
    return job
  }
  /** A look's panes now: those found ahead, else the rest found here (the blow came first). */
  const panesNow = (thing: Thing, w: Worn): GlassPanes | null => {
    const job = paneJob(thing, w)
    while (job.steps) { const step = job.steps.next(); if (step.done) { job.found = step.value; job.steps = null } }
    return job.found
  }
  /** Finds the panes of the looks worn near the eye, the ridden thing's first, under a budget a frame. */
  const tendPanes = () => {
    const until = performance.now() + PANE_BUDGET_MS
    const tend = (thing: Thing, worn: readonly Worn[]) => {
      for (const w of worn) {
        if (w.coarseHero || !w.pristine.glass.length) continue
        const job = paneJob(thing, w)
        while (job.steps) {
          if (performance.now() >= until) return false
          const step = job.steps.next()
          if (step.done) { job.found = step.value; job.steps = null }
        }
      }
      return true
    }
    const mine = riding ? looks.get(riding) : undefined
    if (riding && mine && !tend(riding, mine)) return
    for (const [thing, worn] of looks) if (thing !== riding && !tend(thing, worn)) return
  }
  /** A window a blow broke on a look being worn with the blows that waited for it, taken with the rest (`replayDents`). */
  type Broke = { w: Worn; z: WindowZone; at: [number, number, number]; rot: [number, number, number, number]; speed: number }
  /**
   * The blows that waited for a look, replayed onto it as it is worn (#958), in the order they came: each dents and
   * cracks it as it would a look worn first, and each window they broke is taken from one copy of its part's cells, its
   * surface filtered once for all of them and its look made again once, not once a window. Every later blow finds its
   * cracks on the glass the earlier left. Returns how many windows were taken.
   */
  const replayDents = (thing: Thing, queued: readonly { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]): number => {
    const gathered = new Map<Worn, { kinds: Uint16Array; mask: Uint8Array; taken: (Broke & { removed: number[]; dirty: { low: [number, number, number]; size: [number, number, number] } })[] }>()
    const broke: Broke[] = []
    let windows = 0
    for (const q of queued) {
      broke.length = 0
      applyDent(thing, q.at, q.normal, q.speed, q.push, q.pose, broke)
      for (const b of broke) {
        if (b.w.coarseHero) {
          breakWindow(thing, b)
          windows++
          continue
        }
        const found = panesNow(thing, b.w)
        if (!found || found.front !== ((thing.motor.front & 3) as VehicleFront) || !found.size.every((n, a) => n === b.w.size[a])) continue
        let g = gathered.get(b.w)
        if (!g) gathered.set(b.w, (g = { kinds: b.w.kinds.slice(), mask: new Uint8Array(b.w.kinds.length), taken: [] }))
        const { removed, dirty } = takeWindowGlass(g.kinds, b.w.size, found, b.z, g.mask, b.z + 1)
        if (!dirty) continue
        if (b.w.piece.cracks) b.w.piece.cracks[b.z] = null
        b.w.kinds = g.kinds
        b.w.glass = filterGlassCoords(b.w.glass, g.kinds, b.w.size)
        g.taken.push({ ...b, removed, dirty })
        windows++
      }
    }
    for (const [w, g] of gathered) {
      let surface = ensureWornSurface(thing.id, w)
      if (surface) {
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
        for (const { dirty } of g.taken) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], dirty.low[a]); hi[a] = Math.max(hi[a], dirty.low[a] + dirty.size[a]) }
        surface = filterCarvedSurface(surface, w.size, g.mask, { low: [lo[0], lo[1], lo[2]], size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] })
      }
      // Its glass is what it was less what was taken, in the same order: what `glassOf` would find, without looking.
      glassCache.set(g.kinds, w.glass)
      remeshWorn(w, g.kinds, w.size, surface)
      for (const t of g.taken) for (const [fx, fy, fz] of clusterCentroids(t.removed, g.mask, w.size, t.z + 1)) {
        const offset = turned(t.rot, [fx / w.per, fy / w.per, fz / w.per])
        o.fx?.shatterGlass?.([t.at[0] + offset[0], t.at[1] + offset[1], t.at[2] + offset[2]], Math.min(1, t.speed / 95))
      }
      releaseBuffer(g.mask.buffer)
    }
    return windows
  }
  /**
   * Blows a struck window out into shards: its cells still glass taken (`stripWindowGlass`), the look made again or the
   * hero's occupancy cut (#584). Each took 1.7 to 5.5 ms on a ROG Ally, and a blow can break all four (#958).
   */
  const breakWindow = (thing: Thing, { w, z, at, rot, speed }: Broke) => {
    const orig = origSkins.get(thing.id)
    if (w.coarseHero && orig) {
      const shift = fineShiftOf(orig, thing.id)
      const curKinds = w.coarseLive?.kinds ?? w.kinds
      const curSize = w.coarseLive?.size ?? orig.coarseSize
      const curOrigin: [number, number, number] = w.coarseLive?.origin ?? [-shift[0], -shift[1], -shift[2]]
      const res = stripWindowGlass(curKinds, curSize, 1, (thing.motor.front & 3) as VehicleFront, z, undefined)
      if (res.removedCount <= 0) return
      if (w.piece.cracks) w.piece.cracks[z] = null
      const before = curKinds
      w.kinds = res.kinds
      w.coarseLive = { kinds: res.kinds, size: [...curSize], origin: [...curOrigin] }
      w.coarseLiveRev = (w.coarseLiveRev ?? 0) + 1
      const rawGlass = glassOf(res.kinds, curSize)
      const restGlass = new Int16Array(rawGlass.length)
      for (let g = 0; g < rawGlass.length; g += 3) {
        restGlass[g] = Math.round((rawGlass[g] + curOrigin[0] + 0.5) * w.per)
        restGlass[g + 1] = Math.round((rawGlass[g + 1] + curOrigin[1] + 0.5) * w.per)
        restGlass[g + 2] = Math.round((rawGlass[g + 2] + curOrigin[2] + 0.5) * w.per)
      }
      w.glass = restGlass
      const dirty = !w.piece.hero?.live || w.piece.hero.live.kinds === before ? res.dirty : undefined
      updateHeroOccupancy(w.piece, res.kinds, curSize, dirty, before, 1 / w.per, curOrigin)
      for (const [fx, fy, fz] of res.centroids) {
        const offset = turned(rot, [fx + curOrigin[0], fy + curOrigin[1], fz + curOrigin[2]])
        o.fx?.shatterGlass?.([at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]], Math.min(1, speed / 95))
      }
      return
    }
    const heroActive = Boolean(w.piece.hero)
    const surf = heroActive ? w.surface : ensureWornSurface(thing.id, w)
    // Its panes, found ahead (`tendPanes`): the outside air is only needed to find them here, for a look cut since.
    const found = panesNow(thing, w)
    const fits = found && found.size.every((n, a) => n === w.size[a])
    const outside = !fits && orig && w.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
    const res = stripWindowGlass(w.kinds, w.size, w.per, (thing.motor.front & 3) as VehicleFront, z, surf, { outside, glass: w.glass, panes: found })
    if (res.removedCount <= 0) return
    if (w.piece.cracks) w.piece.cracks[z] = null
    if (heroActive) {
      // Hero mesh owns the glass surface via occupancy clipping (`heroFaceCovered` already hides MAT_GLASS
      // and glass-adjacent voxel faces on `w.piece`), so update occupancy + glass list without remeshing voxels.
      const before = w.kinds
      w.kinds = res.kinds
      w.surface = res.surface
      w.glass = filterGlassCoords(w.glass, res.kinds, w.size)
      updateHeroOccupancy(w.piece, res.kinds, w.size, res.dirty, before)
    } else {
      // Its glass is what it was less the window taken, in the same order: no need to look again (#958).
      glassCache.set(res.kinds, filterGlassCoords(w.glass, res.kinds, w.size))
      remeshWorn(w, res.kinds, w.size, res.surface)
    }
    for (const [fx, fy, fz] of res.centroids) {
      const offset = turned(rot, [fx / w.per, fy / w.per, fz / w.per])
      o.fx?.shatterGlass?.([at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]], Math.min(1, speed / 95))
    }
  }
  /** Windows live blows broke beyond the first of a frame, oldest first (`breakOwedWindow`), and the frame one last broke. */
  const windowsOwed: (Broke & { thing: Thing })[] = []
  let frameCount = 0, windowBrokeAt = -1
  /** The oldest window owed whose look is still worn, once a frame: a window of a look worn since (repaired, cut) is dropped. */
  const breakOwedWindow = () => {
    frameCount++
    while (windowsOwed.length) {
      const owed = windowsOwed.shift()!
      if (!looks.get(owed.thing)?.includes(owed.w)) continue
      windowBrokeAt = frameCount
      breakWindow(owed.thing, owed)
      if (owed.thing === riding) syncRepairBtn()
      return
    }
  }
  const applyDent = (thing: Thing, hitAt: readonly [number, number, number], worldNormal: readonly [number, number, number] | undefined, speed: number, push: number, pose: Placed | undefined, broke?: Broke[]) => {
    const worn = looks.get(thing), body = o.piece(thing.id)
    if (!worn || !body) {
      if (!worn && (thing.fine?.length || thing.kept?.length || thing.finePending || thing.hero)) {
        const list = pendingDents.get(thing) ?? []
        const snap: Placed | undefined = pose ? { id: pose.id, pos: [pose.pos[0], pose.pos[1], pose.pos[2]], rot: [pose.rot[0], pose.rot[1], pose.rot[2], pose.rot[3]] } : (body ? { id: thing.id, pos: [...body.pos] as [number, number, number], rot: [...body.rot] as [number, number, number, number] } : undefined)
        if (list.length < PENDING_IMPACTS) { list.push({ at: [hitAt[0], hitAt[1], hitAt[2]], normal: worldNormal ? [worldNormal[0], worldNormal[1], worldNormal[2]] : undefined, speed, push, pose: snap }); pendingDents.set(thing, list) }
        if (thing === riding) syncRepairBtn()
      }
      return
    }
    const pos = pose?.pos ?? body.pos, rot = pose?.rot ?? body.rot
    const eye = eyeOf(thing), lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM], hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
    for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
      hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
    }
    worn.forEach((w, i) => {
      // Do not deform high-resolution interior cabin meshes (350k–422k unit faces): cabin seats/dash sit inside the survival box anyway.
      if (i > 0 && w.per > 4) return
      const at = partAt(thing, body, w, pos, rot), cell = 1 / w.per
      // Where it was struck in the part's own cells, and from there the way out of its box.
      const local = turned([-rot[0], -rot[1], -rot[2], rot[3]], [hitAt[0] - at[0], hitAt[1] - at[1], hitAt[2] - at[2]])
      let normal: [number, number, number]
      if (worldNormal && Math.hypot(worldNormal[0], worldNormal[1], worldNormal[2]) > 1e-6) {
        normal = [worldNormal[0], worldNormal[1], worldNormal[2]]
      } else {
        const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - w.size[a] / 2) / (w.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        normal = turned(rot, out)
      }
      const cabin = { min: lo.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number], max: hi.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number] }
      const prev = dents.get(dentId(thing, i))?.glassCrack
      const was0 = prev ? prev[0] : 0, was1 = prev ? prev[1] : 0, was2 = prev ? prev[2] : 0, was3 = prev ? prev[3] : 0
      const state = dents.recordImpact(dentId(thing, i), { pos: at, rot: [rot[0], rot[1], rot[2], rot[3]], cell, born: { com: [0, 0, 0], size: w.size }, front: thing.motor.front as 0 | 1 | 2 | 3 }, hitAt, normal, speed, push, cabin, crashWheels(thing, w.low, w.per))
      if (!state) return
      w.piece.deform = state
      if (i === 0) {
        const live = (thing.unmatchedLiveImpacts ??= [])
        if (live.length >= 96) live.shift()
        live.push({ at: [local[0] + w.low[0], local[1] + w.low[1], local[2] + w.low[2]], speed })
      }
      // A blow chars paint only on a car already burning (#584, #704): a cold crash bends and scrapes, it leaves no soot.
      if (w.piece.hero && speed > 50 && engineLevel(state.hoodDamage, chassisOf(thing), state.health) >= ENGINE_FIRE) {
        const at = [local[0] / cell, local[1] / cell, local[2] / cell] as const, heat = Math.min(0.4, speed / 200)
        // Laid over the next three drawn frames (`HeroHeat.owe`, #958): whole on every field, it held the blow 11 ms on an Ally.
        w.piece.hero.skin.heat.owe(at, 3 / cell, 0.06, heat)
        // Sub-meshes share the parent's rest grid, so the same deposit lands on the cockpit and bay beneath.
        for (const s of w.piece.hero.subs ?? []) s.skin.heat.owe(at, 3 / cell, 0.06, heat)
        w.piece.hero.lod1?.heat.owe(at, 3 / cell, 0.06, heat)
      }
      // Each struck window keeps its own crack origin (#61): a blow on one window does not move another's cracks.
      const prevs = [was0, was1, was2, was3]
      if (w.glass.length) {
        let near = -1
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] <= prevs[z]) continue
          if (near < 0) {
            let best = Infinity
            const x = local[0] / cell, y = local[1] / cell, zz = local[2] / cell
            for (let g = 0; g < w.glass.length; g += 3) { const far = (w.glass[g] - x) ** 2 + (w.glass[g + 1] - y) ** 2 + (w.glass[g + 2] - zz) ** 2; if (far < best) { best = far; near = g } }
          }
          w.piece.cracks ??= [null, null, null, null]
          w.piece.cracks[z] = [w.glass[near] + 0.5, w.glass[near + 1] + 0.5, w.glass[near + 2] + 0.5]
        }
        // Heavy glass crack (>= 0.72): cleanly blow that window out into reflective shards (#584).
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] < 0.72 || (w.shatteredGlass & (1 << z)) !== 0 || !w.glass.length) continue
          w.shatteredGlass |= 1 << z
          const struck: Broke = { w, z: z as WindowZone, at: [at[0], at[1], at[2]], rot: [rot[0], rot[1], rot[2], rot[3]], speed }
          // (A look being worn with its waiting blows takes its windows together: `replayDents`.)
          if (broke) { broke.push(struck); continue }
          // One window a frame (#958): the first on the blow, any others it broke on the frames after (`breakOwedWindow`).
          if (windowBrokeAt === frameCount) windowsOwed.push({ thing, ...struck })
          else { windowBrokeAt = frameCount; breakWindow(thing, struck) }
        }
      }
    })
    if (thing === riding) syncRepairBtn()
  }
  const dent = (thing: Thing, s: Struck, pose: Placed | undefined) => applyDent(thing, s.at, undefined, s.speed, s.push, pose)
  const panelHeatAt = (thing: Thing, at: readonly [number, number, number]): PanelCrumbHeat | undefined => {
    const piece = looks.get(thing)?.[0]?.piece
    if (!piece?.hero || !piece.cell) return undefined
    const [x, y, z, w] = piece.rot
    const local = turned([-x, -y, -z, w], at.map((n, i) => n - piece.pos[i]))
    const crop = piece.texOffset ?? [0, 0, 0]
    return { field: piece.hero.skin.heat, rest: [
      local[0] / piece.cell + piece.born.com[0] + crop[0],
      local[1] / piece.cell + piece.born.com[1] + crop[1],
      local[2] / piece.cell + piece.born.com[2] + crop[2],
    ] }
  }
  const setLamps = (thing: Thing | null, lamps?: [number, number, number, number]) => {
    if (!thing) return
    lampsOf.set(thing, lamps)
    const body = o.piece(thing.id)
    if (body) body.lamps = lamps
    for (const w of looks.get(thing) ?? []) w.piece.lamps = lamps
  }
  const headlightLevel = (dark: number) => lightMode === 'high' ? 1.8 : lightMode === 'low' ? 1 : lightMode === 'off' ? 0 : dark > 0.12 ? 1 : 0
  const cycleLights = () => {
    const dark = o.fx ? Math.max(0, Math.min(1, 1 - o.fx.day() * 1.15)) : 0
    if (lightMode === 'auto') lightMode = dark > 0.12 ? 'high' : 'low'
    else if (lightMode === 'low') lightMode = 'high'
    else if (lightMode === 'high') lightMode = 'off'
    else lightMode = 'low'
  }
  const follow = () => {
    // A cut thing is drawn as its own piece, made again on each of its births (main.ts, after `heard`; for a page that
    // joins, before the thing is): it is given the lamps the thing has, or theirs off, never left to be lit as any
    // lamp is (#332).
    for (const thing of things) {
      if (!isCarved(thing) || looks.has(thing)) continue
      const body = o.piece(thing.id)
      const want = lampsOf.has(thing) ? lampsOf.get(thing) : (thing.controls ?? 'drive') === 'drive' ? [0, 0, 0, thing.motor.front + 1] as [number, number, number, number] : undefined
      if (body) {
        if (body.lamps !== want) body.lamps = want
        body.deform = dents.get(dentId(thing, 0))
      }
    }
    const ex = o.pose.x * M, ey = o.pose.y * M, ez = o.pose.z * M
    const LIVING_FINE_OUT_SQ = 620 * 620
    const LIVING_FINE_IN_SQ = 580 * 580
    for (const [thing, worn] of looks) {
      const body = o.piece(thing.id)
      const distSq = body ? (body.pos[0] - ex) ** 2 + (body.pos[1] - ey) ** 2 + (body.pos[2] - ez) ** 2 : 0
      const hasHeroOrHusk = Boolean(worn[0]?.piece.hero || worn[0]?.coarseHero || worn[0]?.coarseHusk || thing.husk)
      // Non-hero living vehicles (e.g. sculpted 2.5 cm coupes or legacy voxel sedans) fall back to their lightweight
      // 10 cm coarse body beyond 60 m (58 m / 62 m hysteresis) so distant cars never submit 40k–290k fine faces (#957).
      const wasFineHidden = Boolean(worn[0] && worn[0].piece.cell === 0)
      const farFine = Boolean(body && body.born.faces.length > 0 && thing !== riding && !hasHeroOrHusk && !thing.lookHeld && distSq > (wasFineHidden ? LIVING_FINE_IN_SQ : LIVING_FINE_OUT_SQ))
      // Coarse-only hero cars keep their 10 cm body visible while the HMS1 mesh loads or if loading fails,
      // except while the street is still holding and drawing the parked mesh (`thing.lookHeld`) or while an
      // HSK1 street mesh is actively hiding it (`coarseHusk`, #1141).
      const coarseWaiting = Boolean(worn[0]?.coarseHero && !worn[0].coarseHusk && !worn[0].piece.hero && !thing.lookHeld)
      if (body) body.cell = coarseWaiting || farFine ? 1 : (worn[0]?.coarseHusk ? 1 : 0)
      const farInterior = body && thing !== riding && distSq > 120 * 120
      const driveable = (thing.controls ?? 'drive') === 'drive'
      const isParked = driveable ? (thing === riding ? false : (thing.parked ?? true)) : undefined
      const strobesOn = driveable ? (thing === riding ? (Boolean(worn[0]?.piece.hero?.liveryOn) && policeHornSiren.sirenOn) : (thing.strobes ?? false)) : undefined
      for (let i = 0; i < worn.length; i++) {
        const w = worn[i]
        if (driveable) { w.piece.parked = isParked; w.piece.strobes = strobesOn; w.piece.doorFL = thing.doorFL }
        if (thing.lookHeld || farFine || (i > 0 && w.per > 4 && farInterior)) { w.piece.cell = 0; continue }
        const at = body && placeOf(thing, w.low)
        if (at && body) { w.piece.pos = at; w.piece.rot = body.rot; w.piece.cell = 1 / w.per } else w.piece.cell = 0
      }
    }
    for (const [id, chunk] of chunkSkins) {
      const body = o.piece(id)
      if (!body) {
        if (chunk.seenOnce || ++chunk.waitTicks > 4) {
          chunk.piece.destroy()
          chunk.cabinPiece?.destroy()
          chunkSkins.delete(id)
          smolderingWrecks.delete(id)
          maybePruneOrigSkin(chunk.parentId)
        }
        continue
      }
      chunk.seenOnce = true
      body.cell = chunk.coarseHero && !chunk.piece.hero ? 1 : 0
      const v = turned(body.rot, [
        chunk.fineOriginInOrig[0] - chunk.off[0] - body.born.com[0],
        chunk.fineOriginInOrig[1] - chunk.off[1] - body.born.com[1],
        chunk.fineOriginInOrig[2] - chunk.off[2] - body.born.com[2],
      ])
      chunk.piece.pos = [body.pos[0] + v[0], body.pos[1] + v[1], body.pos[2] + v[2]]
      chunk.piece.rot = body.rot
      chunk.piece.cell = 1 / chunk.per
      if (chunk.cabinPiece && chunk.cabinPer && chunk.cabinOriginInOrig) {
        const farCab = ((body.pos[0] - ex) ** 2 + (body.pos[1] - ey) ** 2 + (body.pos[2] - ez) ** 2) > 120 * 120
        if (farCab) {
          chunk.cabinPiece.cell = 0
        } else {
          const vc = turned(body.rot, [
            chunk.cabinOriginInOrig[0] - chunk.off[0] - body.born.com[0],
            chunk.cabinOriginInOrig[1] - chunk.off[1] - body.born.com[1],
            chunk.cabinOriginInOrig[2] - chunk.off[2] - body.born.com[2],
          ])
          chunk.cabinPiece.pos = [body.pos[0] + vc[0], body.pos[1] + vc[1], body.pos[2] + vc[2]]
          chunk.cabinPiece.rot = body.rot
          chunk.cabinPiece.cell = 1 / chunk.cabinPer
        }
      }
    }
  }
  // In a shared world the cells of a look are the world's to keep and every page's to fetch, once each.
  const fetched = new Map<string, Promise<Uint16Array | null>>()
  const fetchKinds = (f: FineKept) => {
    // One that could not be had (the network, a busy server) is not kept as none: the next thing that wears it asks again.
    if (!fetched.has(f.kept)) fetched.set(f.kept, o.world!.fetch(`${o.world!.base}/fine/${f.kept}`).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => (b && b.byteLength === f.size[0] * f.size[1] * f.size[2] * 2 ? new Uint16Array(b) : null), () => null).then((kinds) => { if (!kinds) fetched.delete(f.kept); return kinds }))
    return fetched.get(f.kept)!
  }
  /** Sends a part's cells to the world to keep; what its record then says of it, or null. */
  const keep = async (f: Fine): Promise<FineKept | null> => {
    const kinds = kindsOf(f)
    if (!kinds || !o.world) return null
    const r = await o.world.fetch(`${o.world.base}/fine`, { method: 'POST', body: kinds.slice() }).catch(() => null)
    const kept = r?.ok ? ((await r.json()) as { kept?: string }).kept : undefined
    if (!kept) return null
    fetched.set(kept, Promise.resolve(kinds))
    return { size: f.size, per: f.per, low: f.low, kept }
  }
  // The eye in the seat (V while riding): at the driver's eye, turning and leaning with the thing; the head still turns.
  // Offered only when `seatEnabled` is true (Experimental Settings toggle or `?seat=1`), and never on an upright
  // screen, whose tall lens put the dashboard over 60% of the picture. Where it is not offered there is no Seat key,
  // Cam goes round the other views, V does nothing, and an eye in the seat when disabled or turned upright goes back behind.
  let seatEnabled = Boolean(o.seat)
  let inside = false
  const upright = matchMedia('(orientation: portrait)')
  const offered = () => seatEnabled && !upright.matches
  upright.addEventListener('change', () => {
    if (seat) seat.hidden = !offered()
    if (!offered() && inside) { view(false, undefined, true); refreshCard?.() }
  })
  const head = [0, 0]
  /** Where the driver's eye is in a thing's own cells: its `eye`, else its first seat with a sitting person's eye over it, else over its middle. */
  const eyeOf = (thing: Thing): [number, number, number] => {
    const e = thing.eye ?? (thing.seats?.[0] ? [thing.seats[0][0], thing.seats[0][1] + SITTING_EYE, thing.seats[0][2]] : [thing.size[0] / 2, thing.size[1] + SITTING_EYE / 2, thing.size[2] / 2])
    // Held to the thing's own box and a little over it (a rider on a roof rack, not a kilometre off): a record's `eye` is anyone's to write.
    const held = (v: number, most: number) => Math.max(-EYE_OUT, Math.min(most + EYE_OUT, v))
    return [held(e[0], thing.size[0]), held(e[1], thing.size[1] + SITTING_EYE), held(e[2], thing.size[2])]
  }
  // A car's seat is one of the driving camera's views (#74): in it the camera says 'seat', and out of it the view
  // it was in before (`outside`), unless C says which view comes next.
  let outside: DriveCamMode = 'close'
  /** Says the ridden thing's keys on its card again (set as it is mounted). */
  let refreshCard: (() => void) | null = null
  actions.onChange(() => refreshCard?.())
  let lastWindowAt = -Infinity
  const view = (on: boolean, next?: DriveCamMode, silent = false) => {
    if (on && !offered()) return
    if (on === inside) return
    inside = on && !!riding
    seat?.setAttribute('aria-pressed', String(inside))
    const isDrive = !!riding && (riding.controls ?? 'drive') === 'drive'
    if (!silent && isDrive && riding) {
      const now = getActiveSimClock().nowMs()
      const pt = powertrainOf(riding)
      if (pt !== 'scooter' && now - lastWindowAt >= 800) {
        lastWindowAt = now
        o.audio?.event('window', 0.62, pt)
      }
    }
    if (inside && riding) {
      if (isDrive && cam.mode !== 'seat') { outside = cam.mode; cam.setMode('seat') }
      cabin.reset(); head[0] = 0; head[1] = -0.08; o.lens?.(0, 0, 0)
    } else {
      // Behind again: looking the way the head was turned.
      cabin.reset()
      o.pose.tilt = undefined
      if (isDrive) cam.sync(facing, head[0], true)
      o.pose.yaw = facing + head[0]
      o.pose.pitch = isDrive ? -0.072 : -0.22
      room = 0
      // (After the pose is set: cinema blends in from where the eye was, the seat.)
      if (cam.mode === 'seat') cam.setMode(next ?? outside)
    }
  }
  /** C, the touch kit's Cam and a pad's next camera while driving: the next view of the driving camera, in or out of the seat. */
  const nextView = () => {
    let next = nextDriveCam(cam.mode)
    if (next === 'seat' && !offered()) next = nextDriveCam(next)
    if (next === 'seat') view(true)
    else if (inside) view(false, next)
    else cam.setMode(next)
    showCamToast()
    refreshCard?.()
  }
  const tell = (thing: Thing, go: number, turn: number, rise: number, once?: 'roll' | 'jump', boost?: boolean, wetness?: number) => {
    if (o.world) { if (thing.ref) o.world.drive(thing.ref, go, turn, rise, once, boost, wetness); return }
    o.send({ drive: { id: thing.id, go, turn, rise, roll: once === 'roll', jump: once === 'jump', ...(boost !== undefined ? { boost } : {}), ...(wetness !== undefined ? { wetness } : {}) } })
    o.wake()
  }
  // In a shared world a thing lives when the world says which body it is: what it is comes from its record.
  const hoped = new Map<string, (thing: Thing) => void>()
  const tellWrecked = (thing: Thing) => {
    o.hud.notice(thing.name ? `Your ${thing.name} is wrecked` : 'Vehicle wrecked', 4000)
  }
  if (o.world) {
    /** Rebuilds the 10 cm coarse `Int32Array` cell grid from a shared record's rows for coarse-only `wearHero` (#1141, #1151). */
    const coarseGrid = (rec: { cells: Int32Array; box: readonly number[] }, size: readonly [number, number, number]): Int32Array => {
      const [w, h, d] = size
      const out = new Int32Array(w * h * d)
      const [x0, y0, z0] = rec.box
      for (let i = 0; i + 4 < rec.cells.length; i += 5) {
        const cy = rec.cells[i + 2] - y0, cz = rec.cells[i + 3] - z0, k = rec.cells[i + 4] & 0xffff
        if (cy < 0 || cy >= h || cz < 0 || cz >= d || !k) continue
        const a = Math.max(0, rec.cells[i] - x0), b = Math.min(w, rec.cells[i + 1] - x0)
        if (a < b) out.fill(k, (cy * d + cz) * w + a, (cy * d + cz) * w + b)
      }
      return out
    }
    o.made?.().on((what, rec) => {
      if (what !== 'changed') return
      const thing = things.find((t) => t.ref === rec.id)
      if (!thing) return
      const ctrl = controlsOf(rec.controls)
      if (ctrl?.damage) reconcileDamage(thing, ctrl.damage)
    })
    o.world.onliving = ({ thing: ref, body }) => {
      const was = things.findIndex((t) => t.ref === ref)
      if (was >= 0) {
        const old = things[was]
        old.alive = false
        things.splice(was, 1)
        unwear(old)
        if (riding === old) {
          mount(null)
          if (!body) tellWrecked(old)
        }
      }
      const record = o.made?.().all.get(ref), controls = controlsOf(record?.controls)
      if (!body || !record || !controls) return
      const b = record.box, size: [number, number, number] = [b[3] - b[0], b[4] - b[1], b[5] - b[2]]
      const hero = controls.hero ? resolveHeroControls(controls.hero) : undefined
      const thing: Thing = {
        id: body, ref, alive: true, name: record.name, cells: new Int32Array(0), size, low: [b[0], b[1], b[2]],
        motor: controls.motor, controls: controls.scheme, seats: controls.seats, eye: controls.eye, bare: controls.bare,
        kept: controls.fine,
        ...(hero ? { hero, ...(hero.wheels ? { ownWheels: hero.wheels } : {}) } : {}),
        ...(controls.husk ? { husk: controls.husk } : {}),
        ...(controls.powertrain ? { powertrain: controls.powertrain } : {}),
        ...(controls.damage ? { durableDamage: controls.damage } : {}),
        facts: factsLine(record.facts) || undefined,
        seat: controls.seats?.[0] && controls.size ? [controls.seats[0][0] - controls.size[0] / 2, controls.seats[0][1] - controls.size[1] / 2, controls.seats[0][2] - controls.size[2] / 2] : undefined,
      }
      things.push(thing)
      const hasSkin = Boolean(o.look && (thing.hero || (thing.kept?.length && canClipCarved(thing))))
      if (isCarved(thing) && !hasSkin) cut(thing)
      const kept = thing.kept
      if (thing.hero && o.look) {
        // Hero mesh vehicles mount directly via coarse-only `wearHero` (zero 2.5 cm dense voxel allocation or fetch, #1141, #1151).
        const f0 = kept?.[0]
        const per = thing.hero.restBox?.per ?? f0?.per ?? thing.hero.finePer ?? 4
        const low: [number, number, number] = thing.hero.restBox
          ? [...thing.hero.restBox.low]
          : f0 ? [...f0.low]
          : thing.hero.fineLow ? [thing.hero.fineLow[0], thing.hero.fineLow[1], thing.hero.fineLow[2]]
          : [0, 0, 0]
        const fineSize: [number, number, number] = thing.hero.restBox
          ? [...thing.hero.restBox.size]
          : f0 ? [...f0.size]
          : [size[0] * per, size[1] * per, size[2] * per]
        if (fineSize[0] * fineSize[1] * fineSize[2] <= FINE_PART_CELLS) {
          thing.cells = coarseGrid(record, size)
          thing.hero = { ...thing.hero, restBox: { size: fineSize, per, low } }
          wearHero(thing)
        } else {
          thing.kept = undefined
          if (thing.durableDamage) reconcileDamage(thing, thing.durableDamage)
        }
      } else if (kept?.length && o.look) {
        void Promise.all(kept.map(fetchKinds)).then((all) => {
          // Keep slot 0 strictly as the exterior part: if the exterior fetch fails, never promote a secondary part to index 0 (#1151).
          if (!all[0]) {
            thing.kept = undefined
            if (thing.durableDamage) reconcileDamage(thing, thing.durableDamage)
            return
          }
          const parts = kept.flatMap((f, i) => { const kinds = all[i]; return kinds ? [{ kinds, size: f.size, per: f.per, low: f.low }] : [] })
          wear(thing, parts)
        })
      } else if (thing.durableDamage) {
        reconcileDamage(thing, thing.durableDamage)
      }
      hoped.get(ref)?.(thing)
      hoped.delete(ref)
    }
  }
  /** A thing's cells as rows of the world (x0, x1, y, z, kind), for an ask. */
  const rows = (m: Making) => {
    const out: number[] = []
    for (let y = 0; y < m.size[1]; y++) for (let z = 0; z < m.size[2]; z++) for (let x = 0; x < m.size[0]; x++) {
      const kind = m.cells[x + m.size[0] * (z + m.size[2] * y)]
      if (!kind) continue
      let x1 = x + 1
      while (x1 < m.size[0] && m.cells[x1 + m.size[0] * (z + m.size[2] * y)] === kind) x1++
      out.push(m.low[0] + x, m.low[0] + x1, m.low[1] + y, m.low[2] + z, kind)
      x = x1 - 1
    }
    return out
  }
  /**
   * Where whoever gets off a thing stands, as the eye (metres): beside its right side and then its left, past half its
   * width across its front (#333), at their own height over the road it stands on, whatever the driving camera was
   * doing; on top of it if both sides are walled.
   */
  const offAt = (thing: Thing, at: { at: readonly number[]; front: readonly number[] }): [number, number, number] => {
    const across = ((thing.motor.front & 3) < 2 ? thing.size[2] : thing.size[0]) / M / 2 + 1.2
    const standing = (x: number, z: number) => {
      const g = o.ground(x, z)
      return g > at.at[1] / M + 3.0 ? at.at[1] / M + 1.0 : Math.max(g + 1.7, at.at[1] / M + 1.0)
    }
    for (const side of [1, -1]) {
      const x = at.at[0] / M - at.front[2] * across * side, z = at.at[2] / M + at.front[0] * across * side, y = standing(x, z)
      // Clear from the eye down to the knees (a body is 1.4 m tall, its eye 1.65 m over its feet).
      let clear = true
      for (let dy = 0; dy <= 1.2 && clear; dy += 0.3) clear = !stands(x * M, (y - dy) * M, z * M)
      if (clear) return [x, y, z]
    }
    return [at.at[0] / M, (at.at[1] + thing.size[1]) / M + 1.7, at.at[2] / M]
  }
  let dismountSuppressed = false
  const mount: Living['mount'] = (thing, opts) => {
    const suppress = Boolean(opts?.suppressDismount && !thing)
    if (!suppress && riding && riding !== thing) {
      // Set down beside it, a little above the ground.
      tell(riding, 0, 0, 0)
      const at = where(riding)
      if (at && !opts?.keepEyePosition) { const off = offAt(riding, at); o.pose.x = off[0]; o.pose.y = off[1]; o.pose.z = off[2] }
    }
    const was = riding
    if (was && was !== thing) {
      if ((was.controls ?? 'drive') === 'drive') { was.parked = true; was.strobes = false }
      setLamps(was, (was.controls ?? 'drive') === 'drive' ? [0, 0, 0, was.motor.front + 1] : undefined)
    }
    view(false, undefined, true)
    riding = thing?.alive ? thing : null
    if (was !== riding) {
      roadPulse = 0
      o.input.rumble?.(null)
      clearEntryNotice?.(); clearEntryNotice = undefined
    }
    if (riding && (riding.controls ?? 'drive') === 'drive') {
      riding.parked = false
      riding.strobes = false
    }
    saidGo = NaN; saidTurn = NaN; saidRise = NaN; saidBoost = -1
    resetDriveState()
    // The world is told who rides what, and a body on foot is taken up or set down.
    if (was !== riding || (dismountSuppressed && !suppress)) {
      if (was?.ref) o.world?.ride(was.ref, false)
      // In a shared world the world says whether there is a seat (#410: two pages rode one kart). Got on at once as ever, and
      // set down again, told why, if the world says no: someone else has it, or it is gone, or the world has stopped.
      // (Alone, with no world to ask, nothing is asked and nothing is undone.)
      if (riding?.ref && o.world) {
        const asked = riding
        void Promise.resolve(o.world.ride(riding.ref, true)).then((said) => {
          const refused = said === 'full' || said === 'gone' || said === 'down'
          // Counted only on the world's yes: an answer never heard leaves the ride standing, and the line to be shown again.
          if (said === 'ok' && opts?.byPlayer) confirmEntry(asked, riding === asked && was !== asked)
          if (!refused || riding !== asked) return
          mount(null)
          const name = asked.name || 'that'
          o.hud.notice(said === 'full' ? `Someone else is driving the ${name}. Find another, or wait for them to get out.` : said === 'gone' ? `The ${name} is not there any more.` : 'The world has stopped for a moment. Try again soon.', 5000)
        })
      } else if (riding && opts?.byPlayer) confirmEntry(riding, was !== riding)
      // Off: the seat's keys go first, and then the person is on their feet again (#367).
      if (!riding) {
        leave?.(); leave = null
        if (!suppress && was && (was.controls ?? 'drive') === 'drive') {
          const pt = powertrainOf(was)
          o.audio?.radio?.('exit')
          if (pt === 'combustion') o.audio?.event('stop', 0.78, pt)
          o.audio?.event('exit', 0.65, pt)
        }
      } else if (was && (was.controls ?? 'drive') === 'drive' && (riding.controls ?? 'drive') !== 'drive') {
        o.audio?.radio?.('exit')
      }
      if (suppress) {
        dismountSuppressed = true
      } else if (dismountSuppressed) {
        dismountSuppressed = false
        if (!riding) o.ridden?.(false)
      } else if (!was !== !riding) {
        o.ridden?.(!!riding)
      }
    }
    const at = riding && where(riding)
    const scheme = riding && SCHEMES[riding.controls ?? 'drive']
    const isDrive = scheme?.name === 'drive'
    if (riding && at) {
      // The eye goes behind it, looking the way it faces and a little down (low & heroic for cars).
      facing = Math.atan2(at.front[0], -at.front[2])
      if (isDrive) cam.sync(facing, 0, true)
      o.pose.yaw = facing
      o.pose.pitch = isDrive ? -0.072 : -0.22
      if (isDrive && was !== riding) {
        const mounted = riding
        const pt = powertrainOf(mounted)
        if (pt !== 'scooter') o.audio?.radio?.('enter', { carId: mounted.id, ambient: !!mounted.ambient })
        o.audio?.event('door', 0.72, pt)
        setTimeout(() => { if (riding === mounted) o.audio?.event('start', 0.85, pt) }, pt === 'scooter' ? 40 : 140)
        if (pt !== 'scooter') setTimeout(() => { if (riding === mounted) o.audio?.event('seatbelt', 0.68, pt) }, 340)
      }
    }
    // The card says the keys: by touch the keys are there to be touched instead (on a phone it lay under Credits and Back).
    refreshCard = () => {
      const g = (id: ActionId) => actions.glyph(id, 'keyboard')
      const seatRow: readonly (readonly [string, string])[] = offered() ? [[g('cameraView'), inside ? `back to ${DRIVE_CAM_LABELS[outside]}` : 'look from the seat']] : []
      const extraRows: readonly (readonly [string, string])[] = isDrive ? [[g('sprint'), 'boost'], [g('cameraDrive'), `camera · ${cam.label}`], ...seatRow, [g('lookBack'), 'look back'], [g('headlights'), 'lights'], [g('horn'), 'horn'], [g('radio'), 'radio'], [g('vehicleAction'), 'repair']] : seatRow
      o.hud.card(riding && scheme && !coarse.matches ? { title: riding.name, note: riding.facts, rows: [...scheme.lines.filter((l) => l.once !== 'leave').map((line) => [schemeShown(line), line.does] as const), ...extraRows, ...scheme.lines.filter((l) => l.once === 'leave').map((line) => [schemeShown(line), line.does] as const)] } : null)
    }
    refreshCard()
    // Riding is a mode of its own: the keys and the look are the thing's, and the keys that are pressed once are taken here.
    leave?.()
    reach(null)
    leave = scheme ? o.input.push({ name: 'mounted', solid: true, key: (code, e) => { if (actions.matches('cameraView', code)) { if (!offered()) return true; view(!inside); if (isDrive) { showCamToast(); refreshCard?.() } return true } if (isDrive && actions.matches('cameraDrive', code)) { nextView(); return true } if (isDrive && actions.matches('headlights', code)) { if (!e?.repeat) cycleLights(); return true } if (isDrive && (actions.matches('radio', code) || actions.matches('radioNextTrack', code) || actions.matches('radioPrevTrack', code))) { if (o.audio?.radioKey?.(code, e)) return true; if (!e?.repeat) { if (actions.matches('radio', code)) o.audio?.radio?.('open'); else if (actions.matches('radioNextTrack', code)) o.audio?.radio?.('next'); else o.audio?.radio?.('prev') } return true } if (isDrive && actions.matches('vehicleAction', code)) { if (!e?.repeat) repairByHand(); return true } if (isDrive && (actions.matches('lookBack', code) || actions.matches('horn', code))) return true; const line = scheme.lines.find((l) => l.once && (l.once === 'leave' ? actions.matches('vehicle', code) : l.once === 'roll' ? actions.matches('radio', code) : l.once === 'jump' ? actions.matches('jump', code) : schemeCodeOf(l.keys[0]) === code)); if (line) once = line.once; return !!line } }) : null
    once = undefined
    showButtons(scheme || null)
  }

  const setSeat = (enabled: boolean) => {
    const next = Boolean(enabled)
    if (next === seatEnabled) return
    seatEnabled = next
    if (seat) seat.hidden = !offered()
    const camBtn = buttons.querySelector<HTMLButtonElement>('.drive-util [data-act="cam"]')
    camBtn?.setAttribute('aria-label', offered() ? 'Next camera view, the seat among them' : 'Next camera view')
    if (!offered() && inside) view(false, undefined, true)
    else if (!offered() && cam.mode === 'seat') cam.setMode(outside)
    refreshCard?.()
  }

  return {
    things, struck, where, placeLocal: placeOf, mount, view, setSeat,
    get seatEnabled() { return seatEnabled },
    carved: isCarved,
    corners: (thing) => {
      const all: [number, number, number][] = []
      for (let i = 0; i < 8; i++) { const p = placeOf(thing, [i & 1 ? thing.size[0] : 0, i & 2 ? thing.size[1] : 0, i & 4 ? thing.size[2] : 0]); if (!p) return null; all.push(p) }
      return all
    },
    get riding() { return riding },
    get inside() { return inside && !!riding },
    tune,
    race,
    get telemetry() { return telemetryNow },
    get cockpit() { return cabin.state },
    get wheelDrive() { return wheelDriveNow },
    touch,
    pieces: (thing) => {
      const list = looks.get(thing) ?? []
      const w0 = list[0]
      const isStructCarved = carvedBodies.has(thing.id)
      const orig = isStructCarved ? origSkins.get(thing.id) : undefined
      return {
        body: o.piece(thing.id),
        worn: list.map((w) => w.piece),
        ...(w0?.heroPartMask !== undefined ? { partMask: w0.heroPartMask } : {}),
        ...(w0?.shatteredGlass ? { shatteredGlass: w0.shatteredGlass } : {}),
        ...(w0?.heroPlanes?.length ? { planes: w0.heroPlanes } : {}),
        // Export coarseLive only for structural carves (not window-only shatters, which hide panes via v3 ranges on Early-Z solid).
        ...(isStructCarved && w0?.coarseLive ? {
          coarseLive: {
            ...w0.coarseLive,
            revision: w0.coarseLiveRev ?? (w0.piece.hero?.live?.revision ?? 1),
            ...(orig ? { pristine: orig.kinds, pristineSize: orig.coarseSize } : {}),
          },
        } : {}),
        ...(isStructCarved ? { carved: true } : {}),
      }
    },
    look: (thing) => ({ body: o.piece(thing.id)?.cell ?? null, parts: (looks.get(thing) ?? []).map((w) => { const p = w.piece; return { pos: [...p.pos] as [number, number, number], rot: [...p.rot] as [number, number, number, number], cell: p.cell, size: w.size, low: w.low, per: w.per, cracks: p.cracks ? p.cracks.map((c) => (c ? ([...c] as [number, number, number]) : null)) : null } }) }),
    get rider() {
      const at = riding && where(riding)
      if (!riding || !at) return null
      // On the seat where the body is now (its middle of mass is where the core found it, not the box's middle, #333).
      const cabin = riding.cabin
      const localSeat: readonly [number, number, number] = cabin
        ? cabin.seat
        : riding.seats?.[0] ?? [riding.size[0] / 2, Math.max(0, riding.size[1] / 2 - 3), riding.size[2] / 2]
      const placed = placeOf(riding, localSeat)
      const fallbackOff = placed ? null : turned(at.rot, riding.seat ?? [0, -3, 0])
      const worldAt: [number, number, number] = placed ?? [at.at[0] + fallbackOff![0], at.at[1] + fallbackOff![1], at.at[2] + fallbackOff![2]]
      const lf = FRONTS[riding.motor.front] ?? FRONTS[0]
      return {
        at: worldAt,
        yaw: Math.atan2(at.front[0], -at.front[2]),
        localYaw: Math.atan2(lf[0], -lf[2]),
        frame: [...at.rot] as [number, number, number, number],
        enclosed: cabin?.enclosed ?? false,
        ...(cabin?.enclosed ? { cabinHeight: +(cabin.ceilY - cabin.floorY).toFixed(2), cabinHalfW: cabin.halfW } : {}),
      }
    },
    get near() { return near },
    spawn: (making) => new Promise((done) => {
      if (o.world) {
        // In a shared world it is made as any thing is, its record and its cells together, and its controls with them: the world brings it to life.
        const ref = `${making.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'thing'}-${Math.random().toString(36).slice(2, 8)}`, r = rows(making)
        hoped.set(ref, done)
        const timeout = setTimeout(() => { none() }, 10_000)
        const none = () => { if (!hoped.delete(ref)) return; clearTimeout(timeout); done({ ...making, id: 0, alive: false }) }
        // Its look's cells are kept by the world first, and its record says where they are: a car's are megabytes, its record a few hundred bytes.
        const world = o.world
        const fineReady: Promise<readonly Fine[]> = making.fine
          ? Promise.resolve(making.fine)
          : making.finePending
            ? Promise.race([
              making.finePending.catch(() => []),
              new Promise<Fine[]>((r) => setTimeout(() => r([]), 8_000)),
            ])
            : Promise.resolve([])
        let firstFine: Fine | undefined
        void fineReady.then((fineList) => {
          firstFine = fineList[0]
          // Skip uploading the interior voxel skin when the hero car carries a modular `cockpit` sub-mesh (#929, #1151).
          const hasCockpitSub = Boolean(making.hero?.subMeshes?.some((sub) => sub.slot === 'cockpit'))
          const uploadList = hasCockpitSub ? fineList.filter((f, i) => !(i > 0 && f.per > 4)) : fineList
          return Promise.all(uploadList.map((f) => keep(f).catch(() => null)))
        }).then((kept) => {
          if (!hoped.has(ref)) return
          const fine = kept.filter((f): f is FineKept => f !== null)
          const heroInput = making.hero
            ? {
              ...making.hero,
              ...(!making.hero.restBox && firstFine ? { restBox: { size: [...firstFine.size] as [number, number, number], per: firstFine.per, low: [...firstFine.low] as [number, number, number] } } : {}),
              ...(making.hero.finePer === undefined && firstFine ? { finePer: firstFine.per } : {}),
              ...(making.hero.fineLow === undefined && firstFine ? { fineLow: firstFine.low } : {}),
            }
            : undefined
          const hero = heroInput ? heroControlsOf(heroInput) ?? undefined : undefined
          const husk = making.husk ? huskControlsOf(making.husk) ?? undefined : undefined
          const controls: Controls = {
            scheme: making.controls ?? 'drive',
            motor: making.motor,
            ...(making.seats ? { seats: making.seats, size: making.size } : {}),
            ...(making.eye ? { eye: making.eye } : {}),
            ...(making.bare ? { bare: making.bare } : {}),
            ...(fine.length ? { fine } : {}),
            ...(hero ? { hero } : {}),
            ...(husk ? { husk } : {}),
            ...(making.powertrain ? { powertrain: making.powertrain } : {}),
          }
          void world.ask({ edit: [1, r.length / 5, ...r], release: [making.low[0] - 2, making.low[1] + 1, making.low[2]], thing: { id: ref, name: making.name, wish: '', at: [making.low[0] + (making.size[0] >> 1), making.low[1], making.low[2] + (making.size[2] >> 1)], size: making.size, facing: 'east', controls } }).then((taken) => { if (!taken) none() }, () => none())
        }, () => none())
        return
      }
      waiting.push({ making, done })
      o.send({ spawn: { cells: making.cells, size: making.size, low: making.low, take: making.take, motor: numbers(making.motor) } })
    }),
    drive: tell,
    kick(thing, speed) { if (o.world) return; o.send({ kick: { id: thing.id, speed: [speed[0], speed[1], speed[2]] } }); o.wake() },
    pilot(thing, line, offset, speed, follow) {
      if (o.world || !thing.alive) return false
      o.send({ pilot: { id: thing.id, ...(line ? { line } : {}), offset, speed: Math.max(0, speed), ...(follow !== undefined ? { follow: follow ? { lead: follow.lead.id, gap: follow.gap } : null } : {}) } })
      o.wake()
      return true
    },
    unpilot(thing) { if (o.world) return; o.send({ pilot: { id: thing.id, offset: 0, speed: -1 } }); o.wake() },
    driverDoor: (thing) => {
      if (thing.husk) return huskStreet()?.driverDoorFor?.(thing.husk.id, thing.size)
      const orig = origSkins.get(thing.id)
      return orig?.hero?.root.driverDoor?.(thing.motor.front, orig.low, orig.per)
    },
    heroStatus: (thing) => heroStatus.get(thing) ?? { status: thing.hero ? 'waiting for fine skin' : 'legacy' },
    arrivals: { worn: arrivalsWorn, kits: kitStats, get occupancy() { return heroRenderer?.occupancyWrites() ?? null } },
    vanish(thing, opts) {
      if (o.world || !things.includes(thing)) return
      if (riding === thing) mount(null, opts)
      o.send({ vanish: thing.id })
      thing.alive = false
      things.splice(things.indexOf(thing), 1)
      unwear(thing)
      thing.fine = undefined
      thing.finePending = undefined
      if (near === thing) { near = null; reach(null) }
      o.piece(thing.id)?.destroy()
      o.dropped?.(thing.id)
      smolderingWrecks.delete(thing.id)
      maybePruneOrigSkin(thing.id)
    },
    place(thing, at, rot) {
      if (o.world) return
      const piece = o.piece(thing.id)
      if (piece) {
        piece.pos = [at[0], at[1], at[2]]
        piece.rot = [rot[0], rot[1], rot[2], rot[3]]
      }
      o.send({ place: { id: thing.id, at: [at[0], at[1], at[2]], rot: [rot[0], rot[1], rot[2], rot[3]] } })
      o.wake()
    },
    huskCars(id, out) {
      for (const t of things) {
        if (!t.alive || t.husk?.id !== id) continue
        if (out.some((e) => e.key === t.id)) continue
        // Keep structurally damaged/cut vehicles out of the intact HSK1 pass so the intact mesh never hides a cut body (#1151).
        const dmg = t.durableDamage
        if (isCarved(t) || (dmg && (
          (dmg.cuts?.length ?? 0) > 0
          || dmg.planes.length > 0
          || (dmg.partMask >>> 0) !== (HERO_ALL_PARTS >>> 0)
          || (dmg.detached_panels ?? 0) !== 0
          || (dmg.detached_wheels ?? 0) !== 0
          || dmg.wrecked
        ))) continue
        const body = o.piece(t.id)
        if (!body) continue
        const worn = looks.get(t)?.map((w) => w.piece) ?? []
        const b = body.born
        out.push({
          key: t.id,
          pos: body.pos,
          rot: body.rot,
          size: t.size,
          hide: worn.length ? worn : [body],
          lamps: body.lamps,
          ...(t.husk.paint !== undefined ? { paint: t.husk.paint } : {}),
          ...(t.doorFL && t.doorFL > 0 ? { doorFL: t.doorFL } : {}),
          off: [b.low[0] - t.low[0] + b.com[0], b.low[1] - t.low[1] + b.com[1], b.low[2] - t.low[2] + b.com[2]],
        })
      }
      return out
    },
    chunks: () => [...chunkSkins.entries()].map(([id, c]) => {
      const orig = c.cutKind === 4 ? origSkins.get(c.parentId) : undefined
      const ob = orig ? (origBorns.get(c.parentId) ?? orig.thingLow) : undefined
      return {
        id,
        parentId: c.parentId,
        cutKind: c.cutKind,
        charred: c.charred,
        per: c.per,
        size: (c.coarseHero ? [c.size[0] * c.per, c.size[1] * c.per, c.size[2] * c.per] : [...c.size]) as [number, number, number],
        ...(c.coarseHero ? {
          boxOff: [
            (c.off[0] - c.fineOriginInOrig[0]) * c.per,
            (c.off[1] - c.fineOriginInOrig[1]) * c.per,
            (c.off[2] - c.fineOriginInOrig[2]) * c.per,
          ] as [number, number, number],
        } : {}),
        texOffset: [...c.texOffset] as [number, number, number],
        piece: c.piece,
        ...(orig && ob ? {
          hulkWheels: {
            size: orig.coarseSize,
            low: orig.thingLow,
            bornLow: [ob[0] + c.off[0], ob[1] + c.off[1], ob[2] + c.off[2]] as [number, number, number],
            motor: orig.motor,
            wheelProfile: orig.wheelProfile,
          },
        } : {}),
      }
    }),
    forget() {
      carvedBodies.clear()
      pendingSelfClips.clear()
      for (const c of chunkSkins.values()) { c.piece.destroy(); c.cabinPiece?.destroy() }
      chunkSkins.clear()
      for (const [id, orig] of origSkins) releaseHero(id, orig)
      origSkins.clear()
      origBorns.clear()
      smolderingWrecks.clear()
      lampClock = 0
      rimSparkAcc = 0
      if (riding) mount(null)
      dismountSuppressed = false
      for (const thing of things) { thing.alive = false; unwear(thing) }
      things.length = 0; struck.length = 0; near = null; reach(null)
      for (const w of waiting.splice(0)) w.done({ ...w.making, id: 0, alive: false })
    },
    heard(answer, told) {
      const brokeSet = brokeSetScratch
      brokeSet.clear()
      for (let i = 0; i < told.broke.length; i++) brokeSet.add(told.broke[i])
      const clips = told.skinClips
      const hasClips = Boolean(clips && clips.length > 0)
      const selfSkinClips = selfSkinClipsScratch
      if (selfSkinClips.size) selfSkinClips.clear()
      if (hasClips && clips) {
        for (let i = 0; i < clips.length; i++) {
          const clip = clips[i]
          if (clip.childId === clip.parentId && origSkins.has(clip.parentId)) selfSkinClips.set(clip.childId, clip)
        }
      }
      // A thing cut and living on is born again under its own id, told as carved (#332): drawn on, its fine look
      // stays mounted and is clipped locally via SKIN_CLIP (#584) when origSkins has the parent's skin, falling back
      // to `cut()` for legacy coarse-only vehicles (`riding.mjs`). Notice `carvedBodies` is ALWAYS updated so
      // `alive.carved(t)` accurately triggers street.ts parked-slot release on cleave.
      for (const born of told.born) {
        if (!born.carved) {
          if (!origBorns.has(born.id)) origBorns.set(born.id, [born.low[0], born.low[1], born.low[2]])
          carvedBodies.delete(born.id)
          continue
        }
        const thing = things.find((t) => t.id === born.id), previous = carvedBodies.get(born.id)
        carvedBodies.set(born.id, born.low)
        if (!thing) continue
        if (looks.has(thing) && selfSkinClips.has(born.id)) continue
        const part = looks.get(thing)?.[0]
        if (previous || part) {
          const offset: [number, number, number] = [0, 0, 0]
          for (let a = 0; a < 3; a++) offset[a] = (previous?.[a] ?? (thing.low[a] + (part?.low[a] ?? 0))) - born.low[a]
          dents.reframeVehicle(dentId(thing, 0), part ? 1 / part.per : 1, offset)
        }
        if (!previous) cut(thing)
      }
      if (answer.spawned !== undefined && !told.figures.length) {
        const next = waiting.shift()
        if (next) {
          const m = next.making, thing: Thing = { ...m, id: answer.spawned, alive: answer.spawned > 0, seat: m.seats?.[0] ? [m.seats[0][0] - m.size[0] / 2, m.seats[0][1] - m.size[1] / 2, m.seats[0][2] - m.size[2] / 2] : undefined }
          if (thing.alive) {
            // Hard tier cap on ambient street vehicles (#255): counts and retires ONLY ambient traffic/parked
            // cars (never kept, summoned, or owned vehicles, and never one the player is in or near).
            const maxAmbient = o.maxAmbient ?? BUDGET.maxLiving
            while (!o.world && thing.ambient) {
              const riderAt = riding ? where(riding) : null
              const bodyAt = !riderAt ? o.body?.() : null
              const playerCell: [number, number] = riderAt ? [riderAt.at[0], riderAt.at[2]] : bodyAt ? [bodyAt[0], bodyAt[2]] : [o.pose.x * M, o.pose.z * M]
              const victim = pickAmbientVictim(things, { maxAmbient, riding, near, playerCell, where })
              if (!victim) break
              o.send({ vanish: victim.id })
              victim.alive = false
              victim.retired = true
              things.splice(things.indexOf(victim), 1)
              unwear(victim)
              victim.fine = undefined
              victim.finePending = undefined
              if (near === victim) { near = null; reach(null) }
              o.piece(victim.id)?.destroy()
              o.dropped?.(victim.id)
              smolderingWrecks.delete(victim.id)
              maybePruneOrigSkin(victim.id)
            }
            things.push(thing)
            const toWearParts = (fine: readonly Fine[]) => fine.flatMap((f) => {
              const kinds = kindsOf(f)
              return kinds ? [{ kinds, size: f.size, per: f.per, low: f.low, detail: f.detail, surface: f.surface, ...(f.wheelProfile ? { wheelProfile: f.wheelProfile } : {}), ...(f.carvedFallback ? { carvedFallback: f.carvedFallback } : {}), ...(f.kit ? { kit: f.kit } : {}) }] : []
            })
            const parts = toWearParts(m.fine ?? [])
            if ((thing.hero || thing.coarseMesh) && o.look) wearHero(thing)
            else if (parts.length) wear(thing, parts)
            else if (m.finePending) {
              void m.finePending.then((fine) => {
                if (!thing.alive || !things.includes(thing)) return
                thing.finePending = undefined
                if (!fine?.length || isCarved(thing)) { pendingDents.delete(thing); return }
                thing.fine = fine
                wear(thing, toWearParts(fine), true)
              }, () => {
                thing.finePending = undefined
                pendingDents.delete(thing)
              })
            } else if (m.cells.length) {
              thing.cabin = fitCabin(m.size, m.motor.front, m.seats, m.eye, [{ kinds: m.cells, size: m.size, per: 1, low: [0, 0, 0] }])
            }
          }
          next.done(thing)
        }
      }
      // Process fine-skin clips / breakaway panels / charred wreck hulks BEFORE `told.broke` clears parent `looks`/`dents` (#584).
      // Capture pre-tick parent skin references before `childId === parentId` clips mutate `w.kinds` so split islands
      // (cutKind <= 3) in the same batch still extract their voxels while preserving earlier ticks' panel/glass loss.
      const preTickSkins = preTickSkinsScratch
      if (preTickSkins.size) preTickSkins.clear()
      const preTickCoarse = new Map<number, { readonly grid: CoarseOccupancyGrid; readonly heroPlanes: readonly HeroPlane[]; readonly deform?: DeformState }>()
      const activeCoarseSource = new Map<number, { readonly grid: CoarseOccupancyGrid; readonly heroPlanes: readonly HeroPlane[]; readonly deform?: DeformState }>()
      if (hasClips && clips) for (const clip of clips) {
        if (clip.childId !== clip.parentId && clip.cutKind <= 3) {
          const orig = origSkins.get(clip.parentId)
          if (orig?.coarseHero) {
            if (!preTickCoarse.has(clip.parentId)) {
              const shift = fineShiftOf(orig, clip.parentId)
              const pt = things.find((t) => t.id === clip.parentId)
              const pw = pt && looks.get(pt)?.[0]
              const srcLive = pw?.coarseLive
              preTickCoarse.set(clip.parentId, {
                grid: srcLive ?? { kinds: pw?.kinds ?? orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: pw?.heroPlanes ? [...pw.heroPlanes] : [],
                deform: pt ? dents.get(dentId(pt, 0)) : undefined,
              })
            }
            continue
          }
          if (!preTickSkins.has(clip.parentId)) {
            const pt = things.find((t) => t.id === clip.parentId)
            const pw = pt && looks.get(pt)?.[0]
            if (pw) preTickSkins.set(clip.parentId, { kinds: pw.kinds, surface: ensureWornSurface(clip.parentId, pw) })
          }
        }
      }
      if (hasClips && clips) for (const clip of clips) {
        const bufferSelfClip = () => {
          if (!pendingSelfClips.has(clip.parentId) && pendingSelfClips.size >= 64) {
            const oldest = pendingSelfClips.keys().next().value
            if (oldest !== undefined) pendingSelfClips.delete(oldest)
          }
          const list = pendingSelfClips.get(clip.parentId) ?? []
          if (list.length < 32) { list.push(clip); pendingSelfClips.set(clip.parentId, list) }
        }
        const orig = origSkins.get(clip.parentId)
        if (!orig || !o.look) {
          if (clip.childId === clip.parentId && o.look) bufferSelfClip()
          continue
        }
        const shift = fineShiftOf(orig, clip.parentId)
        const plane = clipHeroPlane(clip, shift, orig.per)
        if (orig.coarseHero) {
          // Coarse 10 cm hero destruction path (#1141): zero 2.5 cm `clipFineSkin` scans and zero voxel remeshing.
          if (clip.childId === clip.parentId) {
            const thing = things.find((t) => t.id === clip.childId)
            const w = thing && looks.get(thing)?.[0]
            if (!thing || !w) { bufferSelfClip(); continue }
            if (clip.cutKind <= 3) {
              activeCoarseSource.set(clip.parentId, {
                grid: w.coarseLive ?? { kinds: w.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: w.heroPlanes ? [...w.heroPlanes] : [],
                deform: dents.get(dentId(thing, 0)),
              })
            }
            applySelfSkinClip(thing, orig, w, clip)
            continue
          }
          const existing = chunkSkins.get(clip.childId)
          if (existing) {
            const hasPrevGrid = existing.kinds.length === existing.size[0] * existing.size[1] * existing.size[2]
            const prevGrid: CoarseOccupancyGrid | undefined = hasPrevGrid
              ? { kinds: existing.kinds, size: existing.size, origin: [existing.off[0] - shift[0], existing.off[1] - shift[1], existing.off[2] - shift[2]] }
              : undefined
            if (clip.cutKind <= 3) {
              activeCoarseSource.set(clip.parentId, {
                grid: prevGrid ?? { kinds: orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: [...(existing.heroPlanes ?? [])],
                deform: existing.piece.deform,
              })
            }
            const remapped = remapCoarseClip(clip, shift, prevGrid)
            if (!remapped.anySolid) {
              existing.piece.destroy()
              existing.cabinPiece?.destroy()
              chunkSkins.delete(clip.childId)
              smolderingWrecks.delete(clip.childId)
              maybePruneOrigSkin(existing.parentId)
              continue
            }
            existing.off = [clip.off[0], clip.off[1], clip.off[2]]
            existing.size = remapped.size
            existing.kinds = remapped.kinds
            existing.coarseCarved = true
            if (plane) {
              (existing.heroPlanes ??= []).push(plane)
              if (existing.piece.hero && !existing.piece.hero.planes.includes(plane)) existing.piece.hero.planes.push(plane)
            }
            updateHeroOccupancy(existing.piece, remapped.kinds, remapped.size, undefined, undefined, 1 / orig.per, remapped.origin)
            continue
          }
          if (clip.cutKind === 5 && clip.params[1] >= 0.5) continue
          const parentThing = things.find((t) => t.id === clip.parentId)
          const parentWorn = parentThing && looks.get(parentThing)?.[0]
          let heroPartMask: number | undefined
          if (clip.cutKind === 4) {
            const detachedBits = Math.round(clip.params[0])
            heroPartMask = (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.GLASS_FIXED) & ~detachedPanelsPartMask(detachedBits)) >>> 0
          } else if (clip.cutKind === 5) {
            const pMask = panelPartMask(Math.round(clip.params[0]))
            if (pMask !== 0) heroPartMask = pMask
          }
          const splitSrc = activeCoarseSource.get(clip.parentId) ?? preTickCoarse.get(clip.parentId)
          let coarseKinds: Uint16Array | undefined
          let coarseOrigin: [number, number, number] | undefined
          if (clip.cutKind <= 3) {
            const srcLive = parentWorn?.coarseLive
            const fallbackGrid: CoarseOccupancyGrid = srcLive
              ?? { kinds: parentWorn?.kinds ?? orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] }
            const remapped = remapCoarseClip(clip, shift, splitSrc?.grid ?? fallbackGrid)
            if (!remapped.anySolid) {
              o.send({ vanish: clip.childId })
              const rawBody = o.piece(clip.childId)
              if (rawBody) rawBody.cell = 0
              continue
            }
            coarseKinds = remapped.kinds
            coarseOrigin = remapped.origin
          }
          const piece = o.look(EMPTY_FINE_CELLS, orig.size, { smooth: false, meshOnly: true })
          piece.born.com = [0, 0, 0]
          piece.cell = 0
          piece.meshDrawn = true
          piece.lamps = [0, 0, 0, orig.front + 1]
          const isHulk = clip.cutKind === 4
          const isExplodedPanel = clip.cutKind === 5 && (brokeSet.has(clip.parentId) || clip.params[2] >= 0.5 || !things.some((t) => t.id === clip.parentId && t.alive))
          const charred = isHulk ? 0.94 : isExplodedPanel ? 0.90 : 0
          piece.charred = charred
          piece.lampMask = [0, 0, 0, 0]
          if (isHulk) {
            piece.deform = makeHulkDeform(parentThing ? dents.get(dentId(parentThing, 0)) : undefined, [0, 0, 0], orig.size, orig.per, orig.front)
          } else if (clip.cutKind <= 3) {
            const baseDef = splitSrc ? splitSrc.deform : (parentThing ? dents.get(dentId(parentThing, 0)) : undefined)
            piece.deform = cloneDeform(baseDef, [0, 0, 0])
          }
          const inheritedPlanes = clip.cutKind <= 3 ? (splitSrc?.heroPlanes ?? []) : []
          const heroPlanes = plane ? [...inheritedPlanes, plane] : [...inheritedPlanes]
          const coarseLive = coarseKinds && coarseOrigin
            ? { kinds: coarseKinds, size: [clip.size[0], clip.size[1], clip.size[2]] as const, origin: coarseOrigin }
            : undefined
          attachHero(piece, orig, clip.childId, clip.cutKind !== 4, heroPlanes, parentWorn?.piece.hero ?? chunkSkins.get(clip.parentId)?.piece.hero, heroPartMask, isHulk, coarseLive)
          chunkSkins.set(clip.childId, {
            coarseHero: true,
            heroPlanes,
            heroPartMask,
            parentId: clip.parentId,
            cutKind: clip.cutKind,
            charred,
            piece,
            kinds: coarseKinds ?? EMPTY_FINE_CELLS,
            size: coarseKinds || clip.cutKind === 5 ? [clip.size[0], clip.size[1], clip.size[2]] : [...orig.coarseSize],
            per: orig.per,
            off: [clip.off[0], clip.off[1], clip.off[2]],
            texOffset: [0, 0, 0],
            fineOriginInOrig: [shift[0], shift[1], shift[2]],
            seenOnce: false,
            waitTicks: 0,
          })
          if (isHulk) {
            const f = FRONTS[orig.front], half = (orig.front < 2 ? orig.coarseSize[0] : orig.coarseSize[2]) * 0.5
            smolderingWrecks.set(clip.childId, {
              age: 0,
              maxAge: 28,
              hoodFromCom: [f[0] * half * 0.68, orig.coarseSize[1] * 0.06, f[2] * half * 0.68],
            })
          }
          continue
        }
        if (clip.childId === clip.parentId) {
          const thing = things.find((t) => t.id === clip.childId)
          const w = thing && looks.get(thing)?.[0]
          if (!thing || !w) { bufferSelfClip(); continue }
          applySelfSkinClip(thing, orig, w, clip)
          continue
        }
        const existing = chunkSkins.get(clip.childId)
        if (existing) {
          const chunkShift: [number, number, number] = [
            shift[0] + existing.texOffset[0] / existing.per,
            shift[1] + existing.texOffset[1] / existing.per,
            shift[2] + existing.texOffset[2] / existing.per,
          ]
          const maskOffset: [number, number, number] = [clip.off[0] - chunkShift[0], clip.off[1] - chunkShift[1], clip.off[2] - chunkShift[2]]
          const ck = clip.cutKind <= 3 ? clip.cutKind : CUT_NONE
          const cp = clip.cutKind <= 3 ? shiftCutParams(clip.cutKind, clip.params, chunkShift) : []
          const res = clipFineSkin({
            kinds: existing.kinds,
            size: existing.size,
            per: existing.per,
            surface: existing.surface,
            maskBits: clip.mask,
            maskOffset,
            maskSize: clip.size,
            cutKind: ck,
            cutParams: cp,
            crop: true,
          })
          if (res.kinds.length === 0 || filledOf(res.kinds) === 0) {
            existing.piece.destroy()
            existing.cabinPiece?.destroy()
            chunkSkins.delete(clip.childId)
            smolderingWrecks.delete(clip.childId)
            maybePruneOrigSkin(existing.parentId)
            continue
          }
          existing.off = [clip.off[0], clip.off[1], clip.off[2]]
          existing.texOffset = [existing.texOffset[0] + res.texOffset[0], existing.texOffset[1] + res.texOffset[1], existing.texOffset[2] + res.texOffset[2]]
          existing.fineOriginInOrig = [shift[0] + existing.texOffset[0] / existing.per, shift[1] + existing.texOffset[1] / existing.per, shift[2] + existing.texOffset[2] / existing.per]
          existing.kinds = res.kinds
          existing.size = res.size
          existing.surface = res.surface
          if (plane) (existing.heroPlanes ??= []).push(plane)
          remeshPiece(existing.piece, res.kinds, res.size, res.surface, (p) => { existing.piece = p }, {
            texOffset: [...existing.texOffset] as [number, number, number],
            detailSpan: [...orig.size] as [number, number, number],
            croppedDetail: false,
            charred: existing.charred,
            lampMask: existing.piece.lampMask,
          })
          continue
        }
        if (clip.cutKind === 5 && clip.params[1] >= 0.5) continue
        const parentThing = things.find((t) => t.id === clip.parentId)
        const parentWorn = parentThing && looks.get(parentThing)?.[0]
        const snap = clip.cutKind <= 3 ? preTickSkins.get(clip.parentId) : undefined
        let curKinds: Uint16Array = clip.cutKind === 5 ? orig.kinds : (snap ? snap.kinds : parentWorn ? parentWorn.kinds : orig.kinds)
        let curSurface: Uint32Array | undefined = clip.cutKind === 5 ? decodeOrigSurface(orig) : (snap ? snap.surface : parentWorn ? ensureWornSurface(clip.parentId, parentWorn) : decodeOrigSurface(orig))
        let heroPartMask: number | undefined
        if (clip.cutKind === 4) {
          const detachedBits = Math.round(clip.params[0])
          const detachedPartsMask = detachedPanelsPartMask(detachedBits)
          heroPartMask = (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.GLASS_FIXED) & ~detachedPartsMask) >>> 0
          if (!orig.hero) {
            const boxes: [number, number, number, number, number, number][] = []
            for (let p = 0; p < 6; p++) {
              if ((detachedBits & (1 << p)) === 0) continue
              const rawBox = panelCoarseBox(orig.coarseSize, orig.front, p)
              boxes.push([
                rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
                rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
              ])
            }
            if (boxes.length > 0) {
              // One outside-air flood for every panel, none when this is the car's own skin (#958).
              const air = curKinds === orig.kinds ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
              const stripped = stripPanelsFromSkin(curKinds, orig.size, orig.per, curSurface, boxes, 0, air)
              curKinds = stripped.kinds
              curSurface = stripped.surface
            }
          }
          const noGlass = stripAllGlass(curKinds, orig.size, curSurface)
          if (orig.hero) {
            curKinds = noGlass.kinds
            curSurface = noGlass.surface
          } else {
            // Shear off fragile plastic exterior wing mirrors & roof shark-fin antenna on legacy voxel burned hulks (#584).
            const hulkKinds = Uint16Array.from(noGlass.kinds)
            const [hw, hh, hd] = orig.size
            const isFrontX = orig.front < 2
            const spanW = isFrontX ? hd : hw
            for (let y = Math.floor(hh * 0.44); y < hh; y++) {
              const isFinY = y >= Math.floor(hh * 0.90)
              const isMirrorY = y >= Math.floor(hh * 0.48) && y <= Math.ceil(hh * 0.72)
              if (!isFinY && !isMirrorY) continue
              for (let z = 0; z < hd; z++) {
                for (let x = 0; x < hw; x++) {
                  const across = isFrontX ? z : x
                  const distMid = Math.abs(across - spanW * 0.5)
                  if ((isFinY && distMid <= spanW * 0.08) || (isMirrorY && distMid >= spanW * 0.405)) {
                    hulkKinds[(y * hd + z) * hw + x] = 0
                  }
                }
              }
            }
            curKinds = hulkKinds
            curSurface = noGlass.surface
          }
        } else if (clip.cutKind === 5) {
          const panelIdx = Math.round(clip.params[0])
          const pMask = panelPartMask(panelIdx)
          if (pMask !== 0) heroPartMask = pMask
        }
        const maskOffset: [number, number, number] = [clip.off[0] - shift[0], clip.off[1] - shift[1], clip.off[2] - shift[2]]
        const ck = clip.cutKind <= 3 ? clip.cutKind : CUT_NONE
        const cp = clip.cutKind <= 3 ? shiftCutParams(clip.cutKind, clip.params, shift) : []
        let res = clipFineSkin({
          kinds: curKinds,
          size: orig.size,
          per: orig.per,
          surface: curSurface,
          maskBits: clip.mask,
          maskOffset,
          maskSize: clip.size,
          cutKind: ck,
          cutParams: cp,
          crop: true,
        })
        if (clip.cutKind === 5 && res.kinds.length > 0) {
          const noGlass = stripAllGlass(res.kinds, res.size, res.surface)
          const shell = keepExteriorPanelShell(noGlass.kinds, res.size, noGlass.surface, {
            origKinds: orig.kinds,
            origSize: orig.size,
            texOffset: res.texOffset,
            maxDepth: 2,
            backingKind: 12 | (13 << 8),
            // The car's outside air as its look keeps it (its kit's, or found ahead by `tendPanes`), not flooded again (#958).
            origOutside: (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)),
          })
          res = { ...res, kinds: shell.kinds, surface: shell.surface }
        }
        if (res.kinds.length === 0 || filledOf(res.kinds) === 0) {
          // A severed coarse-only nub (e.g. coarse tyre-pad footprint where fine wheel wells are carved out) has no
          // fine skin to display; vanish the orphan coarse body so raw charcoal blocks never drop beside smooth tires!
          o.send({ vanish: clip.childId })
          const rawBody = o.piece(clip.childId)
          if (rawBody) rawBody.cell = 0
          continue
        }
        const piece = o.look(res.kinds, res.size, { smooth: true, surface: res.surface })
        piece.born.com = [0, 0, 0]
        piece.cell = 0
        if (orig.detail) piece.detail = orig.detail
        piece.texOffset = [...res.texOffset]
        piece.detailSpan = [...orig.size]
        piece.croppedDetail = false
        piece.lamps = [0, 0, 0, orig.front + 1]
        const isHulk = clip.cutKind === 4
        const isExplodedPanel = clip.cutKind === 5 && (brokeSet.has(clip.parentId) || clip.params[2] >= 0.5 || !things.some((t) => t.id === clip.parentId && t.alive))
        const charred = isHulk ? 0.94 : isExplodedPanel ? 0.90 : 0
        piece.charred = charred
        // Detached chunks (`cutKind !== 0`, including severed front nose cones, breakaway panels, and burned hulks)
        // lose electrical power immediately (`lampMask = [0,0,0,0]`) so severed headlights never stay lit!
        piece.lampMask = [0, 0, 0, 0]
        if (isHulk) {
          // Clone any prior crash impacts AND add shallow blast roof/pillar buckling impacts via crash_field.rs (#584, #1147).
          piece.deform = makeHulkDeform(parentThing ? dents.get(dentId(parentThing, 0)) : undefined, res.texOffset, res.size, orig.per, orig.front)
        }
        let cabinPiece: Piece | undefined
        let cabinPer: number | undefined
        let cabinOriginInOrig: [number, number, number] | undefined
        if (isHulk && orig.inside && !orig.hero) {
          const cabSurf = decodeOrigSurface({ ...orig.inside, carveWheels: false })
          try {
            cabinPiece = o.look(orig.inside.kinds, orig.inside.size, { smooth: true, surface: cabSurf })
          } finally {
            if (cabSurf) releaseBuffer(cabSurf.buffer)
          }
          cabinPiece.born.com = [0, 0, 0]
          cabinPiece.cell = 0
          cabinPiece.lamps = [0, 0, 0, orig.front + 1]
          cabinPiece.charred = 0.98
          cabinPiece.lampMask = [0, 0, 0, 0]
          if (parentThing) cabinPiece.deform = cloneDeform(dents.get(dentId(parentThing, 1)), [0, 0, 0])
          cabinPer = orig.inside.per
          cabinOriginInOrig = [
            shift[0] + (orig.inside.low[0] - orig.low[0]),
            shift[1] + (orig.inside.low[1] - orig.low[1]),
            shift[2] + (orig.inside.low[2] - orig.low[2]),
          ]
        }
        const heroPlanes = plane ? [plane] : []
        // look() creates the stock mesh. The renderer sorts hero-filtered
        // faces lazily on first draw, after the rest offset and planes are set.
        attachHero(piece, orig, clip.childId, clip.cutKind !== 4, heroPlanes, parentWorn?.piece.hero ?? chunkSkins.get(clip.parentId)?.piece.hero, heroPartMask, isHulk)
        chunkSkins.set(clip.childId, {
          heroPlanes,
          heroPartMask,
          parentId: clip.parentId,
          cutKind: clip.cutKind,
          charred,
          piece,
          ...(cabinPiece ? { cabinPiece, cabinPer, cabinOriginInOrig } : {}),
          kinds: res.kinds,
          size: res.size,
          surface: res.surface,
          per: orig.per,
          off: [clip.off[0], clip.off[1], clip.off[2]],
          texOffset: [...res.texOffset],
          fineOriginInOrig: [shift[0] + res.lowDelta[0], shift[1] + res.lowDelta[1], shift[2] + res.lowDelta[2]],
          seenOnce: false,
          waitTicks: 0,
        })
        if (isHulk) {
          const f = FRONTS[orig.front], half = (orig.front < 2 ? orig.coarseSize[0] : orig.coarseSize[2]) * 0.5
          smolderingWrecks.set(clip.childId, {
            age: 0,
            maxAge: 28,
            hoodFromCom: [f[0] * half * 0.68, orig.coarseSize[1] * 0.06, f[2] * half * 0.68],
          })
        }
      }
      for (const g of told.gone) pendingSelfClips.delete(g.id)
      for (const id of told.broke) {
        carvedBodies.delete(id)
        pendingSelfClips.delete(id)
        smolderingWrecks.delete(id)
        const brokenChunk = chunkSkins.get(id)
        if (brokenChunk) {
          brokenChunk.piece.destroy()
          brokenChunk.cabinPiece?.destroy()
          chunkSkins.delete(id)
          maybePruneOrigSkin(brokenChunk.parentId)
        }
        const thing = things.find((t) => t.id === id)
        if (!thing) {
          maybePruneOrigSkin(id)
          continue
        }
        // Broken: it lives no more, and whoever rode it is on their own feet where it broke — tell them why (#364).
        thing.alive = false
        things.splice(things.indexOf(thing), 1)
        unwear(thing)
        maybePruneOrigSkin(id)
        if (riding === thing) {
          mount(null)
          tellWrecked(thing)
        }
      }
      for (const state of told.live) {
        const thing = things.find((t) => t.id === state.id)
        if (thing) {
          const repairChanged = thing.state?.needsRepair !== state.needsRepair
          thing.state = state
          if (thing === riding) roadPulse = Math.max(roadPulse, state.roadPulse ?? 0)
          if (thing === riding && repairChanged) syncRepairBtn()
          // A rolling vehicle's LIVE frame is [steer_rad, 0, 0, 1] (#333); anything else is a real turn (a body
          // given its own down), whose x is not a steering angle.
          const f = state.frame
          if (thing.motor.feet.length > 0 && !(thing.motor.steer === 0 && thing.motor.upright > 0) && f[1] === 0 && f[2] === 0 && f[3] === 1) {
            setVehicleSteer(state.id, f[0])
          }
        }
      }
      // The hardest blow each vehicle wearing a look took in this answer (#37): the core tells a pair's meeting each
      // step, and one crash is several of them.
      let hardest: Map<Thing, Struck> | null = null
      for (const s of told.struck) {
        struck.push(s)
        if (struck.length > 64) struck.shift()
        // A person on foot (local figure or remote multiplayer ghost) bumping into a car must never dent bodywork or throw metallic sparks/crash debris.
        const involvesPerson = (s.flags & 24) !== 0 || !!o.person?.(s.a) || (s.b !== 0 && !!o.person?.(s.b))
        if (riding && (s.a === riding.id || s.b === riding.id) && (s.flags & 3) !== 0 && s.speed > 18 && !involvesPerson) {
          const hit = Math.min(1, s.speed / 120)
          cam.shake(hit * 0.032)
          if (inside) cabin.jolt('hit', hit)
          o.fx?.sparks(s.at, hit)
          o.input.pulse?.('crash', hit)
        }
        if (involvesPerson || s.speed < DENTS_FROM) continue
        for (const id of [s.a, s.b]) {
          const thing = id ? things.find((t) => t.id === id) : undefined
          if (!thing || (thing.controls ?? 'drive') !== 'drive' || (!looks.has(thing) && !thing.fine?.length && !thing.kept?.length && !thing.finePending)) continue
          hardest ??= new Map()
          if ((hardest.get(thing)?.speed ?? 0) < s.speed) hardest.set(thing, s)
        }
      }
      if (hardest) for (const [thing, s] of hardest) {
        const cracked = Math.max(...(dents.get(dentId(thing, 0))?.glassCrack ?? [0]))
        dent(thing, s, told.moves.find((m) => m.id === thing.id))
        if (s.speed >= CRASH_FROM && !reducedMotion.matches) {
          const hit = Math.min(1, s.speed / 120)
          // The ridden one already threw its sparks above.
          if (thing !== riding) o.fx?.sparks(s.at, hit)
          o.fx?.crash?.(s.at, hit, s.a === thing.id ? s.kindA : s.kindB, Math.max(...(dents.get(dentId(thing, 0))?.glassCrack ?? [0])) > cracked + 0.05, panelHeatAt(thing, s.at))
        }
      }
      if (answer.repaired !== undefined) {
        const thing = things.find((t) => t.id === answer.repaired)
        if (thing) repairLook(thing)
      }
    },
    damage: (thing) => dents.get(dentId(thing, 0)) ?? null,
    hit(thing, worldHit, worldNormal, speed, push = 4000) {
      if (!thing.alive || speed < DENTS_FROM || (thing.controls ?? 'drive') !== 'drive') return
      const cracked = Math.max(...(dents.get(dentId(thing, 0))?.glassCrack ?? [0]))
      applyDent(thing, worldHit, worldNormal, speed, push, undefined)
      if (speed >= CRASH_FROM && !reducedMotion.matches) {
        const strength = Math.min(1, speed / 120)
        o.fx?.sparks(worldHit, strength)
        o.fx?.crash?.(worldHit, strength, 12, Math.max(...(dents.get(dentId(thing, 0))?.glassCrack ?? [0])) > cracked + 0.05, panelHeatAt(thing, worldHit))
      }
    },
    repair: (thing) => repairCar(thing),
    refit: (thing, wear) => repairCar(thing, wear),
    lights(sink) {
      const emitFor = (car: Thing, head: number, brake: number, rev: number, boost: number, isPlayer: boolean) => {
        if (head <= 0.01 && brake <= 0.04 && rev <= 0.05 && boost <= 0.05) return
        const at = where(car)
        if (!at) return
        const deform = dents.get(dentId(car, 0))
        const dmg = deform?.hoodDamage ?? 0
        const mask = computeLampMask(deform, lampClock, car.id)
        const headMul = Math.max(0.45, 1 - dmg * 0.45)
        const effHead = head * headMul
        if (effHead <= 0.01 && brake <= 0.04 && rev <= 0.05 && boost <= 0.05) return
        const fwd = turned(at.rot, FRONTS[car.motor.front])
        const up = turned(at.rot, [0, 1, 0])
        const rx = fwd[1] * up[2] - fwd[2] * up[1]
        const ry = fwd[2] * up[0] - fwd[0] * up[2]
        const rz = fwd[0] * up[1] - fwd[1] * up[0]
        const rl = Math.hypot(rx, ry, rz) || 1
        const halfLen = (car.motor.front < 2 ? car.size[0] : car.size[2]) * 0.5
        const halfWide = (car.motor.front < 2 ? car.size[2] : car.size[0]) * 0.5
        const halfH = car.size[1] * 0.5
        const boxFloor = placeOf(car, [car.size[0] * 0.5, 0, car.size[2] * 0.5])
        const bx = boxFloor ? boxFloor[0] : at.at[0] - up[0] * halfH
        const by = boxFloor ? boxFloor[1] : at.at[1] - up[1] * halfH
        const bz = boxFloor ? boxFloor[2] : at.at[2] - up[2] * halfH
        sink.addVehicle(
          bx, by, bz,
          fwd[0], fwd[1], fwd[2],
          rx / rl, ry / rl, rz / rl,
          up[0], up[1], up[2],
          halfLen, halfWide, car.size[1],
          effHead, brake, rev, 0, boost, isPlayer,
          mask,
        )
      }
      if (riding && riding.alive && (riding.controls ?? 'drive') === 'drive') {
        emitFor(riding, lampState[2], lampState[0], lampState[1], telemetryNow?.boosting ? 1 : 0, true)
      }
      // Also project real headlight cones, brake-light road glow, and police emergency strobes for all living vehicles.
      for (const car of things) {
        if (!car.alive || (car.controls ?? 'drive') !== 'drive') continue
        const p = looks.get(car)?.[0]?.piece ?? o.piece(car.id)
        if (car !== riding) {
          const lamps = p?.lamps
          if (lamps && (lamps[2] > 0.05 || lamps[0] > 0.05 || lamps[1] > 0.05)) {
            emitFor(car, lamps[2], lamps[0], lamps[1], 0, true)
          }
        }
        // Only an active patrol car (wearing its patrol livery, driven by the player) emits roof/body strobes here;
        // civilian Caliber Interceptors and parked patrol cars stay dark, and AI emergency vehicles emit in street.ts.
        if (shouldEmitPatrolFlashers(car === riding, car.alive, p?.hero?.liveryOn, car.strobes)) {
          const at = where(car)
          if (at) {
            const fwd = turned(at.rot, FRONTS[car.motor.front])
            const hdg = Math.atan2(fwd[2], fwd[0])
            const up = turned(at.rot, [0, 1, 0])
            const by = at.at[1] - up[1] * car.size[1] * 0.5
            emitEmergencyFlashers(sink, {
              x: at.at[0], y: by, z: at.at[2], heading: hdg, height: car.size[1],
              emergency: 'police', sirenActive: true, seed: car.id,
            }, lampClock)
          }
        }
      }
    },
    frame(dt) {
      follow()
      breakOwedWindow()
      tendPanes()
      syncGrip()
      syncKeep()
      const rawRate = o.rate ? o.rate() : 1
      const worldRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0
      const worldDt = dt * worldRate
      lampClock += worldDt
      // Sync per-corner lamp masks (knockout + damaged electrical flicker) on vehicles wearing looks and legacy carved hulls.
      for (const [thing, worn] of looks) {
        const deform = dents.get(dentId(thing, 0))
        const mask = deform ? computeLampMask(deform, lampClock, thing.id) : undefined
        for (const w of worn) w.piece.lampMask = mask
      }
      for (const thing of things) {
        if (!isCarved(thing) || looks.has(thing)) continue
        const body = o.piece(thing.id)
        if (!body) continue
        const deform = dents.get(dentId(thing, 0))
        body.lampMask = deform ? computeLampMask(deform, lampClock, thing.id) : undefined
      }
      // A struck engine steams (0.25), then smokes (0.52), then burns (0.78, #37, #584), under the bonnet at its front:
      // how far it goes is crash-field.ts `engineLevel`'s, by how near the car is to breaking (#704).
      if (o.fx?.engine) {
        for (const [thing, worn] of looks) {
          let level = 0, source: Piece | undefined
          for (const { piece } of worn) {
            const heat = piece.deform ? engineLevel(piece.deform.hoodDamage, chassisOf(thing), piece.deform.health) : 0
            if (heat > level) { level = heat; source = piece }
          }
          if (level < 0.25 || !source) continue
          const f = FRONTS[thing.motor.front], half = (thing.motor.front < 2 ? thing.size[0] : thing.size[2]) * 0.5
          const lat = [-f[2], 0, f[0]]
          const halfW = (thing.motor.front < 2 ? thing.size[2] : thing.size[0]) * 0.5
          const cd = source.deform?.cornerDamage
          const sideBias = cd && (cd[0] > 0.1 || cd[1] > 0.1) ? (cd[1] - cd[0]) / Math.max(cd[0] + cd[1], 0.1) : 0
          // Emit radiator steam right from the crushed front corner / popped hood-fender lip (not through intact center hood!).
          const ventFrac = level < 0.52 ? 0.88 : 0.82
          const ventY = level < 0.52 ? 0.40 : 0.52
          const latOff = level < 0.52 ? sideBias * halfW * 0.46 : 0
          const at = placeOf(thing, [
            thing.size[0] / 2 + f[0] * half * ventFrac + lat[0] * latOff,
            thing.size[1] * ventY,
            thing.size[2] / 2 + f[2] * half * ventFrac + lat[2] * latOff,
          ])
          if (at && Math.hypot(at[0] - o.pose.x * M, at[1] - o.pose.y * M, at[2] - o.pose.z * M) < ENGINE_SEEN) o.fx.engine(at, level, reducedMotion.matches ? dt * 0.4 : dt, source)
        }
        // Stationary / tumbling charred wreck hulks emit Stage-3 fire & thick soot that gradually settle to dark smoke.
        for (const [id, wreck] of smolderingWrecks) {
          const body = o.piece(id)
          if (!body) { smolderingWrecks.delete(id); continue }
          wreck.age += worldDt
          if (wreck.age >= wreck.maxAge) { smolderingWrecks.delete(id); continue }
          const off = turned(body.rot, wreck.hoodFromCom)
          const at: [number, number, number] = [body.pos[0] + off[0], body.pos[1] + off[1], body.pos[2] + off[2]]
          const level = wreck.age < 15 ? 1.0 : Math.max(0.42, 1.0 - ((wreck.age - 15) / (wreck.maxAge - 15)) * 0.58)
          if (Math.hypot(at[0] - o.pose.x * M, at[1] - o.pose.y * M, at[2] - o.pose.z * M) < ENGINE_SEEN) {
            const wreckPiece = chunkSkins.get(id)?.piece
            o.fx.engine(at, level, reducedMotion.matches ? dt * 0.4 : dt, wreckPiece?.hero ? wreckPiece : undefined)
          }
        }
      }
      if (!riding) {
        if (o.suppressEnter?.()) {
          near = null
          reach(null)
          return false
        }
        // The nearest thing to get into. On foot that is one within two metres of the body and looked at (#1277); with
        // the free camera, which has no body to stand beside a thing, one within a few steps of the eye.
        const body = o.body?.() ?? null
        const lookX = Math.sin(o.pose.yaw), lookZ = -Math.cos(o.pose.yaw)
        near = null
        let best = Infinity
        for (const thing of things) {
          const at = where(thing)
          if (!at) continue
          let far: number | null
          if (body) {
            const alongX = thing.motor.front < 2
            // About the box's middle, not `at.at`: that is the middle of mass, which can sit well off it. The height
            // stays the mass's, which is what ENTER_DROP is measured from.
            const middle = placeOf(thing, [thing.size[0] / 2, thing.size[1] / 2, thing.size[2] / 2]) ?? at.at
            outline.x = middle[0]; outline.y = at.at[1]; outline.z = middle[2]; outline.fx = at.front[0]; outline.fz = at.front[2]
            outline.halfLong = thing.size[alongX ? 0 : 2] / 2; outline.halfWide = thing.size[alongX ? 2 : 0] / 2
            far = enterGap(body, lookX, lookZ, outline)
          } else {
            far = Math.hypot(at.at[0] - o.pose.x * M, at.at[1] - o.pose.y * M, at.at[2] - o.pose.z * M) - Math.max(...thing.size) / 2
            if (far >= 45) far = null
          }
          if (far !== null && far < best) { best = far; near = thing }
        }
        reach(near)
        return false
      }
      reach(null)
      const scheme = SCHEMES[riding.controls ?? 'drive'], axes = { go: 0, turn: 0, rise: 0 }
      const isDrive = scheme.name === 'drive'
      for (const line of scheme.lines) {
        if (line.once) continue
        const k0 = schemeCodeOf(line.keys[0]), k1 = schemeCodeOf(line.keys[1])
        const way = (k0 && o.input.held(k0) ? 1 : 0) - (k1 && o.input.held(k1) ? 1 : 0)
        for (const axis of AXES_3) if (line[axis]) axes[axis] += way * line[axis]
      }
      // A pad's analog axes (triggers and a curved left stick), and by touch the scheme's keys (drive-touch.ts), added to
      // what the keys say. A car by touch never reads the move stick but through its scheme (slide steers by it, across only).
      const gp = o.input.driveAxes ?? null
      const blocked = o.input.movementBlocked
      const t = isDrive && !blocked ? touch.read() : null
      if (isDrive) { const n = touch.note(); if (n !== lastNote) { lastNote = n; dhNote.textContent = n; dhNote.hidden = !n } }
      if (isDrive && t) {
        axes.go = Math.max(-1, Math.min(1, axes.go + t.go + (gp?.go ?? 0)))
        axes.turn = Math.max(-1, Math.min(1, axes.turn + t.turn + (gp?.turn ?? 0)))
        axes.rise = Math.max(-1, Math.min(1, axes.rise + t.rise + (gp?.handbrake ?? 0)))
      } else {
        const stick = o.input.stick
        axes.go = Math.max(-1, Math.min(1, axes.go - stick[1]))
        axes.turn = Math.max(-1, Math.min(1, axes.turn + stick[0]))
        axes.rise = Math.max(-1, Math.min(1, axes.rise + held.rise))
      }
      if (isDrive) {
        axes.turn = curveSteer(axes.turn, tune.steerCurve)
        axes.rise = driftRise(axes.rise, axes.turn, axes.go, telemetryNow?.kmh ?? 0, tune.driftBias)
        if (race.hold) { axes.go = 0; axes.rise = 1 }
      }
      if (blocked) axes.go = axes.turn = axes.rise = 0
      const asked = blocked ? undefined : once
      once = undefined
      if (asked === 'leave') {
        if (!isDrive || !o.onExit?.(riding)) mount(null)
        return false
      }
      const boostAsk = isDrive && !blocked && !race.hold && (race.boost ?? (actions.held(o.input, 'sprint') || o.input.held('ShiftRight') || !!t?.boost || (gp?.boost ?? 0) > 0.5))
      const rainWet = isDrive && o.fx ? Math.max(0, Math.min(1, o.fx.rain())) : 0
      // Said when it changes, and again four times a second: what a thing is told holds for a second only.
      // Rain wetness is owned by the core's `bodies_set_env` (`rain_intensity`) for every vehicle (#307), so
      // `tell` no longer duplicates wetness per rider.
      const qGo = Math.round(axes.go * 1000)
      const qTurn = Math.round(axes.turn * 1000)
      const qRise = Math.round(axes.rise * 1000)
      const qBoost = boostAsk ? 1 : 0
      since += dt
      if (qGo !== saidGo || qTurn !== saidTurn || qRise !== saidRise || qBoost !== saidBoost || asked || (since > 0.25 && (axes.go !== 0 || axes.turn !== 0 || axes.rise !== 0 || boostAsk))) {
        tell(riding, axes.go, axes.turn, axes.rise, asked, isDrive ? boostAsk : undefined)
        saidGo = qGo; saidTurn = qTurn; saidRise = qRise; saidBoost = qBoost
        since = 0
      }
      // The head still turns, round the thing.
      const [right, up] = o.input.turn()
      const at = where(riding)
      // Driving telemetry, 6-speed gearbox, procedural engine/tire/road audio, and tire smoke / skidmarks.
      let longAcc = 0, latSpeed = 0, fwdSpeed = 0, horizSpeed = 0, slipAmt = 0, drifting = false, onWheels = riding.motor.feet.length, rough = 0, tyreSmoke = 0
      let boostFuel = 1, boosting = false, launching = false, burnoutCharge = 0
      if (isDrive && at && dt > 0) {
        const pt = powertrainOf(riding)
        const isCombustion = pt === 'combustion'
        const isPolice = Boolean(looks.get(riding)?.[0]?.piece.hero?.liveryOn)
        const wantHorn = actions.held(o.input, 'horn') || held.horn
        stepPoliceHornSiren(policeHornSiren, isPolice, wantHorn, dt)
        if (policeHornSiren.hornOn !== hornOn) { hornOn = policeHornSiren.hornOn; o.audio?.horn(hornOn, pt) }
        riding.strobes = isPolice && policeHornSiren.sirenOn
        if (isPolice && policeHornSiren.sirenOn) {
          sirenAudioOn = true
          o.audio?.siren?.({ at: at.at, intensity: 1, yelp: policeHornSiren.sirenYelp })
        } else if (sirenAudioOn) {
          sirenAudioOn = false
          o.audio?.siren?.(null)
        }
        if (prevAt) {
          const ivx = (at.at[0] - prevAt[0]) / dt, ivy = (at.at[1] - prevAt[1]) / dt, ivz = (at.at[2] - prevAt[2]) / dt
          if (Math.hypot(ivx, ivy, ivz) < 2500) {
            const k = Math.min(1, dt * 16)
            velSm[0] += (ivx - velSm[0]) * k; velSm[1] += (ivy - velSm[1]) * k; velSm[2] += (ivz - velSm[2]) * k
          }
        }
        prevAtScratch[0] = at.at[0]; prevAtScratch[1] = at.at[1]; prevAtScratch[2] = at.at[2]
        prevAt = prevAtScratch
        const rightX = -at.front[2], rightZ = at.front[0]
        const rawFwd = velSm[0] * at.front[0] + velSm[2] * at.front[2]
        fwdSpeed = riding.state ? riding.state.speed * 0.65 + rawFwd * 0.35 : rawFwd
        latSpeed = velSm[0] * rightX + velSm[2] * rightZ
        horizSpeed = Math.hypot(velSm[0], velSm[2])
        longAcc = Math.max(-220, Math.min(220, (fwdSpeed - prevFwd) / Math.max(dt, 0.008)))
        prevFwd = fwdSpeed
        onWheels = riding.state ? riding.state.feet : riding.motor.feet.length
        const grounded = onWheels >= 2
        boostFuel = riding.state ? riding.state.boost : 1
        boosting = riding.state ? riding.state.boosting : false
        launching = riding.state ? riding.state.launching : false
        burnoutCharge = riding.state ? riding.state.burnout : 0
        // Suspension landing thump, camera punch & bottom-out scrape sparks after cresting an SF hill.
        const fall = landed(air, onWheels, velSm[1])
        if (fall < -20) {
          const drop = Math.min(1, (-fall - 18) / 70)
          o.audio?.event('thump', 0.4 + drop * 0.6, pt)
          o.input.pulse?.('land', 0.4 + drop * 0.6)
          cam.shake(0.01 + drop * 0.024)
          if (inside) cabin.jolt('land', 0.35 + drop * 0.65)
          if (drop > 0.5 && !reducedMotion.matches) {
            o.fx?.sparks([at.at[0], at.at[1] - riding.size[1] * 0.45, at.at[2]], 0.35 + drop * 0.55)
          }
        }
        const handbraking = axes.rise > 0.1
        handbrakeCool = Math.max(0, handbrakeCool - dt)
        if (handbraking && !wasHandbraking && handbrakeCool <= 0 && !race.hold && pt !== 'scooter') {
          handbrakeCool = 0.35
          o.audio?.event('handbrake', 0.68 + Math.min(0.28, horizSpeed / 120), pt)
        }
        wasHandbraking = handbraking
        const braking = (axes.go < -0.1 && fwdSpeed > 8) || (axes.go > 0.1 && fwdSpeed < -8)
        const slipAngle = horizSpeed > 18 ? Math.abs(Math.atan2(latSpeed, Math.abs(fwdSpeed) + 8)) : 0
        drifting = grounded && horizSpeed > 26 && (slipAngle > 0.17 || (handbraking && Math.abs(axes.turn) > 0.15 && horizSpeed > 28))
        const burnout = grounded && ((handbraking && axes.go > 0.5 && horizSpeed < 38) || burnoutCharge > 0.05) ? Math.min(1, 0.75 + burnoutCharge * 0.25) : 0
        // The core pins the steering wheels only while it is in a burnout itself (living.rs `in_burnout`): slow, throttle
        // and handbrake both past half. The page's `burnout` look lasts longer (charge decay, up to 38 cells/s), so the
        // front-wheel lock follows the core's own test, not the look (#349 review).
        const pinned = grounded && axes.rise > 0.5 && axes.go > 0.5 && Math.abs(fwdSpeed) < 18
        const launchSlip = grounded && launching ? 0.58 : 0
        const lockup = grounded && braking && Math.abs(fwdSpeed) > 35 && Math.abs(axes.go) > 0.6 ? 0.45 : 0
        const slideSlip = (slipAngle - 0.12) * 1.9
        const slipRolling = Math.max(launchSlip, lockup, slideSlip + (handbraking && horizSpeed > 24 ? 0.42 : 0))
        slipAmt = grounded ? Math.max(0, Math.min(1, Math.max(burnout, slipRolling))) : 0
        // The burnout look belongs to the driven rear wheels; front (steering) wheels show only their own slip.
        // The handbrake acts on the rear axle only, so its slip is not the front wheels' either.
        const slipFront = grounded ? Math.max(0, Math.min(1, Math.max(launchSlip, lockup, slideSlip))) : 0
        // 6-speed gearbox + rev limiter for combustion vehicles; smooth single-speed direct-drive curve for EVs & e-scooters.
        const top = Math.max(120, riding.motor.top)
        const RATIOS = GEAR_RATIOS
        shiftCool = Math.max(0, shiftCool - dt)
        shiftCut = Math.max(0, shiftCut - dt)
        popCool = Math.max(0, popCool - dt)
        const exhaustDir = [-at.front[0], 0.05, -at.front[2]] as const
        // Place exhaust tips cleanly at the rear bumper diffuser (combustion vehicles only — EVs & e-scooters have zero tailpipes).
        const fAxis = riding.motor.front
        const lf = FRONTS[fAxis] ?? FRONTS[0], lr = [-lf[2], 0, lf[0]] as const
        const fineParts = riding.fine ?? riding.kept
        let ex0 = 0, ey0 = 0, ez0 = 0, ex1 = riding.size[0], ez1 = riding.size[2]
        if (fineParts?.length) {
          for (const p of fineParts) {
            ex0 = Math.min(ex0, p.low[0]); ey0 = Math.min(ey0, p.low[1]); ez0 = Math.min(ez0, p.low[2])
            ex1 = Math.max(ex1, p.low[0] + p.size[0] / p.per)
            ez1 = Math.max(ez1, p.low[2] + p.size[2] / p.per)
          }
        }
        const cx = (ex0 + ex1) * 0.5, cz = (ez0 + ez1) * 0.5
        const halfL = (fAxis < 2 ? ex1 - ex0 : ez1 - ez0) * 0.5
        const halfW = (fAxis < 2 ? ez1 - ez0 : ex1 - ex0) * 0.5
        const dualPipes = top >= 460 || /coupe|^car$/i.test(riding.name)
        // The Toro has four adjacent centre pipes under its number plate.
        // Draw one jet for each pair. Other cars keep their outboard tips.
        const centrePipes = riding.modelId === 'furia'
        const pipeY = ey0 + (centrePipes ? 1.9 : 2.35)
        const pipeOffsets = centrePipes ? [-1.35, 1.35] : dualPipes ? [halfW * 0.58, -halfW * 0.58] : [halfW * 0.62]
        const rearTips: [number, number, number][] = []
        if (isCombustion) {
          for (const sideOff of pipeOffsets) {
            const tip = placeOf(riding, [cx - lf[0] * (halfL + 0.15) + lr[0] * sideOff, pipeY, cz - lf[2] * (halfL + 0.15) + lr[2] * sideOff])
            if (tip) rearTips.push(tip)
          }
        }
        const fireExhaust = (pop: boolean, boost: boolean) => {
          if (!isCombustion || worldRate <= 0) return
          for (const tip of rearTips) o.fx?.exhaust(tip, exhaustDir, pop, boost)
        }
        if (boosting && !wasBoosting) o.audio?.event('pop', 0.85, pt)
        if (launching && !wasLaunching) {
          o.audio?.event('pop', 0.72, pt)
          fireExhaust(true, false)
        }
        if (boosting && worldDt > 0) fireExhaust(false, true)
        wasBoosting = boosting
        wasLaunching = launching
        if (!isCombustion) {
          // Single-speed electric car or e-scooter: smooth continuous motor RPM proportional to wheel speed + throttle/regen load.
          if (fwdSpeed < -6 && axes.go < -0.1) {
            gear = -1
            const want = 0.14 + Math.min(0.62, Math.abs(fwdSpeed) / (top * 0.45))
            rpm += (want - rpm) * Math.min(1, dt * 10)
          } else if (Math.abs(fwdSpeed) < 2 && Math.abs(axes.go) < 0.05) {
            gear = 0
            // Subtle idle AVAS readiness on EVs; completely silent standstill on e-scooters.
            const idleTarget = pt === 'electric' ? 0.055 : 0
            rpm += (idleTarget - rpm) * Math.min(1, dt * 7)
          } else {
            gear = 1
            const speedNorm = Math.min(1, Math.abs(fwdSpeed) / Math.max(80, top * 0.92))
            let want = (pt === 'electric' ? 0.08 : 0.04) + 0.88 * speedNorm + Math.max(0, axes.go) * 0.12
            if (boosting) want = Math.max(want, 0.72 + speedNorm * 0.25)
            rpm += (Math.min(1, want) - rpm) * Math.min(1, dt * 10)
          }
        } else if (fwdSpeed < -6 && axes.go < -0.1) {
          gear = -1
          const want = 0.22 + Math.min(0.68, Math.abs(fwdSpeed) / (top * 0.35))
          rpm += (want - rpm) * Math.min(1, dt * 10)
        } else if (Math.abs(fwdSpeed) < 5 && Math.abs(axes.go) < 0.05) {
          gear = 0
          rpm += (0.15 - rpm) * Math.min(1, dt * 6)
        } else {
          if (gear <= 0 || (burnout > 0 && fwdSpeed < 22)) gear = 1
          const hi = top * RATIOS[gear], lo = gear === 1 ? 0 : top * RATIOS[gear - 1] * 0.62
          let want = 0.2 + 0.78 * Math.max(0, Math.min(1.05, (Math.max(0, fwdSpeed) - lo) / Math.max(18, hi - lo)))
          if (burnout > 0 || !grounded) want = Math.max(want, 0.22 + Math.max(0, axes.go) * 0.74)
          if (boosting) want = Math.max(want, 0.78 + Math.min(0.2, fwdSpeed / top * 0.2))
          if (drifting && axes.go > 0.2) want = Math.max(want, 0.68 + slipAmt * 0.24)
          // Up on the throttle near the top of the gear, or past its top whatever the keys say: a car driven by the core
          // (pilot.rs, #712) or rolling downhill gets there with no throttle of the rider's, and held 1 at 150 km/h.
          if (gear < 6 && shiftCool <= 0 && grounded && burnout === 0 && ((want > 0.91 && axes.go > 0.2) || fwdSpeed > hi)) {
            gear++
            shiftCool = 0.32
            shiftCut = 0.14
            o.audio?.event('shift', 0.68 + Math.min(0.3, Math.abs(axes.go) * 0.25), pt)
            o.input.pulse?.('shift', 0.5 + Math.min(0.4, Math.abs(axes.go) * 0.4))
            if (inside) cabin.jolt('shift', 0.45 + Math.min(0.45, Math.abs(axes.go) * 0.45))
            if (gear >= 2 && top >= 180 && popCool <= 0) {
              popCool = 0.45
              o.audio?.event('pop', 0.68, pt)
              fireExhaust(true, false)
            }
          } else if (gear > 1 && want < 0.32 && shiftCool <= 0) {
            gear--
            shiftCool = 0.24
          }
          // Recompute target RPM for the active gear so shifts ramp smoothly over ~140 ms instead of teleporting in one frame.
          const curHi = top * RATIOS[gear], curLo = gear === 1 ? 0 : top * RATIOS[gear - 1] * 0.62
          let curWant = 0.2 + 0.78 * Math.max(0, Math.min(1.05, (Math.max(0, fwdSpeed) - curLo) / Math.max(18, curHi - curLo)))
          if (burnout > 0 || !grounded) curWant = Math.max(curWant, 0.22 + Math.max(0, axes.go) * 0.74)
          if (boosting) curWant = Math.max(curWant, 0.78 + Math.min(0.2, fwdSpeed / top * 0.2))
          if (drifting && axes.go > 0.2) curWant = Math.max(curWant, 0.68 + slipAmt * 0.24)
          const rpmRate = shiftCut > 0 ? 15 : (curWant > rpm ? 11 : 7)
          rpm += (Math.min(0.99, curWant) - rpm) * Math.min(1, dt * rpmRate)
          // High-RPM throttle lift-off overrun backfire pop, or aggressive drift entry pop!
          if (((wasThrottle > 0.65 && axes.go <= 0.05 && rpm > 0.54) || (drifting && !wasDrifting && rpm > 0.55)) && popCool <= 0 && horizSpeed > 32) {
            popCool = 0.72
            o.audio?.event('pop', 0.78, pt)
            fireExhaust(true, false)
          }
        }
        wasThrottle = axes.go
        wasDrifting = drifting
        const kmh = Math.abs(fwdSpeed) * 0.36
        // The column under its middle and how high its body is over the ground there, as the core reads them.
        const sx = Math.floor(at.at[0]), sz = Math.floor(at.at[2]), body = o.piece(riding.id)
        const elevated = !!body && at.at[1] - body.born.com[1] > o.ground(sx / M, sz / M) * M + 10
        const on = rollingOn(o.fx ? o.fx.surface(sx, sz) : 6, elevated, rainWet)
        const offroad = on.surface === 'offroad'
        const paved = !offroad
        const wet = on.surface === 'wet'
        // A short peak survives a 120 Hz crossing between two pad refreshes.
        if (!grounded || horizSpeed < 8 || worldRate <= 0) roadPulse = 0
        rough = grounded ? Math.max(on.rough, roadPulse * 0.46) : 0
        const tone = Math.max(0, Math.min(1, (top - 180) / 360))
        const regenLoad = !isCombustion && braking ? 0.42 : 0
        const loadRaw = Math.max(0, Math.min(1, (axes.go > 0.05 ? 0.45 + 0.55 * axes.go : 0.1 + regenLoad) + (drifting || boosting ? 0.25 : 0)))
        const loadTarget = isCombustion && shiftCut > 0 ? 0.08 : loadRaw
        loadSmooth += (loadTarget - loadSmooth) * Math.min(1, dt * (loadTarget > loadSmooth ? 16 : 12))
        const load = loadSmooth
        const turbo = boosting ? 1 : Math.min(0.65, burnoutCharge * 0.5 + (launching ? 0.55 : 0))
        const rollNorm = pt === 'scooter' ? Math.min(1, horizSpeed / 135) : Math.min(1, horizSpeed / 260)
        o.audio?.drive({ rpm, load, tone, slip: slipAmt, roll: grounded ? rollNorm : 0, rough, boost: turbo, kind: pt, car: riding.name })
        o.input.rumble?.(worldRate <= 0 ? null : { rpm, slip: slipAmt, rough, roadPulse, speed: horizSpeed, grounded, drifting, boost: boosting ? 1 : (gp?.boost ?? 0) })
        roadPulse = Math.max(0, roadPulse - dt * 10)
        const motion = reducedMotion.matches ? 0 : 1
        boostFovPunch += (motion * (boosting ? 5.5 : launching ? 2.2 : 0) - boostFovPunch) * Math.min(1, dt * 6.5)
        boostEnergyPunch += (motion * (boosting ? 0.35 : 0) - boostEnergyPunch) * Math.min(1, dt * 5.5)
        updateDriveHud(kmh, gear, rpm, drifting, boostFuel, boosting, burnoutCharge, pt === 'electric')
        telemetryNow = { kmh, gear, rpm, slip: slipAmt, drifting, cam: cam.mode, fovAdd: cam.fovAdd + boostFovPunch, boost: boostFuel, boosting, burnout: burnoutCharge, surface: offroad ? 'offroad' : wet ? 'wet' : 'paved' }
        wheelDriveNow = { id: riding.id, steer: axes.turn, throttle: axes.go, brake: braking ? Math.min(1, Math.abs(axes.go)) : 0, handbrake: handbraking, fwdSpeed, latSpeed, slip: slipAmt, drifting, burnout, pinned, decel: Math.max(0, -longAcc) }
        // Sync dynamic vehicle lamp emissives (brake, reverse, headlights) on the vehicle body & fine look pieces.
        const dark = o.fx ? Math.max(0, Math.min(1, 1 - o.fx.day() * 1.15)) : 0
        const headLevel = headlightLevel(dark)
        const baseBrake = braking || handbraking || (axes.go < -0.1 && fwdSpeed >= -2 && gear !== -1) ? (handbraking ? 1.35 : 1.05) : 0
        const lampBrake = Math.max(baseBrake, drifting && dark > 0.15 ? 0.62 : 0)
        const lampRev = gear === -1 ? 1 : 0
        lampState[0] = lampBrake; lampState[1] = lampRev; lampState[2] = headLevel; lampState[3] = riding.motor.front + 1
        setLamps(riding, lampState)
        // Tire smoke, skidmarks, and missing-wheel hubcap/chassis rim scrape sparks (#414, #584).
        if (o.fx) {
          const detached = riding.state?.detachedWheels ?? 0
          const rearFeet = riding.motor.feet.filter((f) => f.drives || !f.steers)
          const wheels = rearFeet.length ? rearFeet : riding.motor.feet
          smokeAcc += worldDt * (18 + slipAmt * 38)
          const emitSmoke = worldRate > 0 && smokeAcc >= 1
          if (emitSmoke) smokeAcc -= Math.floor(smokeAcc)
          const smokeCol: readonly [number, number, number] = wet ? [0.76, 0.83, 0.90] : paved ? [0.86, 0.87, 0.90] : [0.64, 0.52, 0.36]
          const trackCol: readonly [number, number, number] = paved ? (wet ? [0.025, 0.035, 0.05] : [0.03, 0.03, 0.035]) : [0.16, 0.11, 0.07]
          for (let i = 0; i < wheels.length; i++) {
            const f = wheels[i], footIdx = riding.motor.feet.indexOf(f)
            const p = placeOf(riding, [f.at[0], f.at[1] - f.reach * 0.72, f.at[2]])
            if ((footIdx >= 0 && (detached & (1 << footIdx)) !== 0) || !p || !grounded) { o.fx.lift(i); o.fx.rubberLift?.(i); continue }
            // While the core holds a burnout it locks the steering (front) wheels and spins only the rear ones (#333);
            // as the burnout look fades (charge decay, partial handbrake) the fronts keep only their own slip.
            const wheelSlip = !f.steers ? slipAmt : pinned ? 0 : slipFront
            const markStrength = wheelSlip > 0.14 ? Math.min(1, wheelSlip * 1.12) : 0
            if (markStrength > 0) o.fx.track(i, p, markStrength, trackCol)
            else o.fx.lift(i)
            // Rubber that outlasts the lap: only a sideways slide on a paved road lays it, not a burnout on the spot.
            const lateral = Math.max(0, Math.min(1, slideSlip))
            if (paved && lateral >= RUBBER_SLIP && horizSpeed > 20) o.fx.rubber?.(i, p, lateral)
            else o.fx.rubberLift?.(i)
            const puffLevel = Math.max(wheelSlip, wet && horizSpeed > 55 ? Math.min(0.55, (horizSpeed - 50) / 140) : 0, !paved && horizSpeed > 30 ? Math.min(0.65, horizSpeed / 120) : 0)
            // The chase eye rises over the cloud a slide lays (#333): the slip that smokes, not spray or dust at speed.
            if (!f.steers && wheelSlip > 0.13 && worldRate > 0) tyreSmoke = Math.max(tyreSmoke, wheelSlip)
            if (emitSmoke && puffLevel > 0.13) o.fx.smoke(p, [-velSm[0] * 0.16, 4.2 + puffLevel * 9, -velSm[2] * 0.16], puffLevel, smokeCol)
          }
          if (detached !== 0 && grounded && horizSpeed > 8 && worldRate > 0 && !reducedMotion.matches) {
            rimSparkAcc += worldDt * (10 + Math.min(28, horizSpeed * 0.22))
            if (rimSparkAcc >= 1) {
              rimSparkAcc -= Math.floor(rimSparkAcc)
              const sparkStrength = Math.min(1, 0.25 + horizSpeed / 140)
              for (let fi = 0; fi < riding.motor.feet.length; fi++) {
                if ((detached & (1 << fi)) === 0) continue
                const f = riding.motor.feet[fi]
                const p = placeOf(riding, [f.at[0], f.at[1] - f.reach * 0.78, f.at[2]])
                if (p) o.fx.sparks(p, sparkStrength)
              }
            }
          } else {
            rimSparkAcc = 0
          }
        }
      } else if (telemetryNow || wheelDriveNow) {
        telemetryNow = null
        wheelDriveNow = null
        o.audio?.drive(null)
        o.input.rumble?.(null)
      }

      if (inside && at) {
        // In the seat: spring-damped head G-force inertia, windshield rain/wipers, and interior night dash glow (cockpit.ts).
        const g = cabin.frame({
          dt, longAcc, latSpeed, fwdSpeed, vertVel: velSm[1], steer: axes.turn, rough,
          rain: o.fx ? o.fx.rain() : 0, day: o.fx ? o.fx.day() : 1, rpm, drifting,
          reducedMotion: reducedMotion.matches, isDrive, topSpeed: Math.max(120, riding.motor.top),
        })
        if (g.wiperStarted && isDrive && powertrainOf(riding) !== 'scooter') {
          o.audio?.event('wiper', 0.45 + 0.35 * Math.min(1, o.fx ? o.fx.rain() : 0.5), powertrainOf(riding))
        }
        const baseEye = eyeOf(riding), f = FRONTS[riding.motor.front], r = [-f[2], 0, f[0]]
        const sitting = placeOf(riding, [baseEye[0] + f[0] * g.fwd + r[0] * g.lat, baseEye[1] + g.up, baseEye[2] + f[2] * g.fwd + r[2] * g.lat])
        if (sitting) {
          head[0] += right
          head[1] = Math.max(-1.4, Math.min(1.2, head[1] + up))
          o.pose.x = sitting[0] / M; o.pose.y = sitting[1] / M; o.pose.z = sitting[2] / M
          o.pose.tilt = [...at.rot]
          o.pose.yaw = AHEADS[riding.motor.front] + head[0] + g.yaw + (gp?.lookBack || actions.held(o.input, 'lookBack') ? Math.PI : 0)
          o.pose.pitch = Math.max(-1.45, Math.min(1.25, head[1] + g.pitch))
          facing = Math.atan2(at.front[0], -at.front[2])
          was = null
          seatRoll = g.roll
          if (isDrive) {
            cam.frameSeat(dt, fwdSpeed, Math.max(120, riding.motor.top), reducedMotion.matches)
            if (telemetryNow) telemetryNow.fovAdd = cam.fovAdd + boostFovPunch
          } else {
            o.lens?.(0, g.roll, 0)
          }
          return true
        }
      }
      if (at && isDrive) {
        facing = Math.atan2(at.front[0], -at.front[2])
        const parts = riding.fine ?? riding.kept
        let x0 = 0, y0 = 0, z0 = 0, x1 = riding.size[0], y1 = riding.size[1], z1 = riding.size[2]
        if (parts?.length) {
          for (const p of parts) {
            x0 = Math.min(x0, p.low[0]); y0 = Math.min(y0, p.low[1]); z0 = Math.min(z0, p.low[2])
            x1 = Math.max(x1, p.low[0] + p.size[0] / p.per)
            y1 = Math.max(y1, p.low[1] + p.size[1] / p.per)
            z1 = Math.max(z1, p.low[2] + p.size[2] / p.per)
          }
        }
        cam.frame({
          dt, at: at.at, rot: at.rot, front: at.front,
          size: riding.size, visualBox: [x0, y0, z0, x1, y1, z1],
          frontAxis: riding.motor.front, topSpeed: Math.max(120, riding.motor.top),
          place: (local) => placeOf(riding!, local),
          vel: velSm, fwdSpeed, latSpeed, horizSpeed, longAcc: longAcc + (boosting ? 75 : launching ? 45 : 0), steer: axes.turn, drifting,
          feet: onWheels, touches: riding.state ? riding.state.touches : 0, turn: [right, up], lookBack: actions.held(o.input, 'lookBack') || !!gp?.lookBack, reducedMotion: reducedMotion.matches,
          smoke: tyreSmoke,
        })
        if (telemetryNow) telemetryNow.fovAdd = cam.fovAdd + boostFovPunch
        return true
      }
      o.pose.yaw += right
      o.pose.pitch = Math.max(-1.4, Math.min(1.2, o.pose.pitch + up))
      if (at) {
        // The eye turns with the thing, and stays behind and above it wherever the head is turned.
        const yaw = Math.atan2(at.front[0], -at.front[2])
        let by = yaw - facing
        if (by > Math.PI) by -= 2 * Math.PI
        if (by < -Math.PI) by += 2 * Math.PI
        o.pose.yaw += by
        facing = yaw
        const cp = Math.cos(o.pose.pitch), look = [Math.sin(o.pose.yaw) * cp, Math.sin(o.pose.pitch), -Math.cos(o.pose.yaw) * cp]
        const back = (Math.max(...riding.size) * 1.5 + 25) / M, high = (riding.size[1] * 0.6 + 6) / M
        // Not through a wall (#367), as the eye on foot (person.ts `clearWay`): from over the thing's middle out to where
        // the eye would ride, as far as the way is clear; in at once, out again slowly. Driven beside house fronts the
        // eye was inside them for 70 frames of 166, and a frame drawn from inside a wall took 50 ms.
        const head = [at.at[0], at.at[1] + riding.size[1] / 2 + 6, at.at[2]]
        const surfG = o.ground(at.at[0] / M - look[0] * back, at.at[2] / M - look[2] * back) * M
        const wantY = Math.max(at.at[1] + (high - look[1] * back) * M, surfG > at.at[1] + 25 ? -1e9 : surfG + 4)
        const off = [-look[0] * back * M, wantY - head[1], -look[2] * back * M], free = clearWay(stands, head, off)
        // Where the thing will be in a third of a second, by how it moved since the last frame.
        const going = was && dt > 0 ? [(head[0] - was[0]) / dt * AHEAD, (head[2] - was[2]) / dt * AHEAD] : [0, 0], far = Math.hypot(going[0], going[1])
        was = [head[0], head[1], head[2]]
        room = roomAfter(room, free, far > 0.5 && far < 60 ? clearWay(stands, [head[0] + going[0], head[1], head[2] + going[1]], off) : 1, dt)
        o.pose.x = (head[0] + off[0] * room) / M
        o.pose.y = (head[1] + off[1] * room) / M
        o.pose.z = (head[2] + off[2] * room) / M
      }
      return true
    },
  }
}

/** A kind of cell: a material and a colour of the palette (the core's kinds.rs). */
const kind = (material: number, colour = 0) => material | (colour << 8)
const STEEL = 12, GLASS = 11, LAMP = 15, hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)

/** The hand-written car's coarse physics body (10 cm cells). */
function carBody(low: [number, number, number]): Making {
  const size: [number, number, number] = [42, 10, 18], cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x: number, y: number, z: number, k: number) => { cells[x + size[0] * (z + size[2] * y)] = k }
  const paint = kind(STEEL, hue(0, 4)), dark = kind(STEEL, 13), glass = kind(GLASS)
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6, inX = cabin ? x >= 10 && x < 31 : true
    if (!inX) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    const shell = x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1
    if (!shell) continue
    // A cabin's walls are glass under a steel roof; the floor of the cabin is the body's top.
    set(x, y, z, cabin && y < 9 && y > 6 ? glass : paint)
  }
  // Lamps in front, and four wheels that stand a cell proud of the body.
  for (const z of [3, 4, 13, 14]) for (const y of [3, 4]) set(41, y, z, kind(LAMP))
  for (const x0 of [4, 32]) for (const z of [0, 17]) for (let x = x0; x < x0 + 6; x++) for (let y = 0; y < 6; y++) {
    const round = (x === x0 || x === x0 + 5) && (y === 0 || y === 5)
    if (!round) set(x, y, z, dark)
  }
  const foot = (x: number, z: number, front: boolean): Foot => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
  return {
    name: 'car', cells, size, low, controls: 'drive',
    motor: { front: 0, grip: 1.3, power: 60, top: 200, steer: 0.55, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 120, feet: [foot(7, 1, false), foot(7, 17, false), foot(35, 1, true), foot(35, 17, true)] },
  }
}

/** Default 2.5 cm coupe spec worn by `car()` / `fineCar()` (#39, #61, #255). */
export const FINE_CAR_SPEC = { L: 4.2, H: 1.3, W: 1.8, per: 4, wheels: [0.7, 3.5] as [number, number], wheelY: 0.3, wheelR: 0.3, tyreW: 0.22, eye: [1.9, 1.0, 0.55] as [number, number, number], paint: kind(STEEL, hue(0, 4)) | POLISHED }
const FINE_CAR_TIMEOUT_MS = 10_000
let cachedFineCar: { cells: Uint16Array; size: [number, number, number] } | null = null
let fineCarLoader: (() => Promise<{ cells: Uint16Array; size: [number, number, number] }>) | null = null
let fineCarPending: Promise<Fine[]> | null = null
let fineCarTimeoutMs = FINE_CAR_TIMEOUT_MS

/** Caches a pre-sculpted `fineCar` look built off the main thread (#255). */
export function adoptFineCarLook(cells: Uint16Array, size: [number, number, number]): void {
  cachedFineCar = { cells, size }
  fineCarPending = null
}

/** Registers the browser's off-thread worker sculptor for `car()` / `fineCar()` (#255). */
export function setFineCarLoader(
  loader: (() => Promise<{ cells: Uint16Array; size: [number, number, number] }>) | null,
  opts?: { timeoutMs?: number; clearCache?: boolean },
): void {
  fineCarLoader = loader
  if (opts?.timeoutMs !== undefined) fineCarTimeoutMs = Math.max(1, opts.timeoutMs)
  else if (!loader) fineCarTimeoutMs = FINE_CAR_TIMEOUT_MS
  if (!loader || opts?.clearCache) {
    fineCarPending = null
    if (opts?.clearCache) cachedFineCar = null
  }
}

function sculptFineCarSync(): Fine[] {
  const { cells, size } = cachedFineCar ?? sculptCoupe(FINE_CAR_SPEC)
  cachedFineCar = { cells, size }
  return [{ size, per: 4, low: [0, 0, 0], cells }]
}

/**
 * The hand-written car (#245, #61): every car wears a 2.5 cm sculpted coupe look (car-sculpt.ts, #39) at 4.2 m by
 * 1.3 m by 1.8 m, its wheels on `carBody`'s feet, polished paint (spells.ts `POLISHED`), seats, dash and steering
 * wheel inside (V from the seat), so every car dents. About 150,000 filled cells of 630,000.
 *
 * When a browser worker loader is registered (`setFineCarLoader`), `car()` never blocks the main thread with a
 * synchronous WASM sculpt: it reuses the cached off-thread coupe if ready, or spawns the coarse stand-in body at once
 * and swaps in the sculpted look as soon as the worker finishes (falling back to synchronous sculpt on worker error or
 * timeout, #255).
 */
export function car(low: [number, number, number]): Making {
  const body = carBody(low)
  // The driver's eye over the left front seat, in the body's cells: 1 m over the ground, a little behind the wheel. A seat is where a
  // sitting rider's feet are drawn: low, 22 cm under the tyres' line (the feet are in the footwell, under the floor's paint), so that
  // with the driver leant back (moves.ts `drive`) the tallest head is under the roof's liner (test/driver-headroom.mjs).
  const seats: [number, number, number][] = [[19.5, -2.2, 5.5], [19.5, -2.2, 12.5]]
  const eye: [number, number, number] = [19, 10, 5.5]
  // Cut, it is drawn as `carBody`'s own cells, 3 cells lower than its look (1.0 m to 1.3 m): its riders and the eye
  // go down with it, the eye under its roof, looking out through its glass (#332).
  const bare: Bare = { seats: seats.map(([x, y, z]) => [x, y - 3, z]), eye: [eye[0], eye[1] - 3, eye[2]] }
  if (cachedFineCar) {
    return { ...body, name: 'car', fine: [{ size: cachedFineCar.size, per: 4, low: [0, 0, 0], cells: cachedFineCar.cells }], seats, eye, bare }
  }
  if (fineCarLoader) {
    if (!fineCarPending) {
      const loader = fineCarLoader
      const timeoutMs = fineCarTimeoutMs
      fineCarPending = new Promise<{ cells: Uint16Array; size: [number, number, number] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fineCar loader timed out after ${timeoutMs} ms`)), timeoutMs)
        let run: Promise<{ cells: Uint16Array; size: [number, number, number] }>
        try { run = Promise.resolve(loader()) } catch (err) { clearTimeout(timer); reject(err); return }
        run.then(
          (res) => { clearTimeout(timer); if (res?.cells?.length && res?.size?.length === 3) resolve(res); else reject(new Error('invalid fineCar sculpt result')) },
          (err) => { clearTimeout(timer); reject(err) },
        )
      }).then(({ cells, size }) => {
        cachedFineCar = { cells, size }
        fineCarPending = null
        return [{ size, per: 4, low: [0, 0, 0] as [number, number, number], cells }]
      }).catch(() => {
        fineCarPending = null
        return sculptFineCarSync()
      })
    }
    return { ...body, name: 'car', finePending: fineCarPending, seats, eye, bare }
  }
  return { ...body, name: 'car', fine: sculptFineCarSync(), seats, eye, bare }
}

/** Alias kept for callers and `?living=finecar` (#61: every car wears a fine look). */
export const fineCar = car
