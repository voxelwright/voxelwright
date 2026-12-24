// Single-owner durable vehicle damage snapshot & shared HMS1/HSK1 controls codec (#1151).
// Zero DOM/WebGPU dependencies so Node (`world.mjs`, `serve.mjs`, tests) and browser (`living.ts`, `hero-vehicle.ts`)
// share the exact same wire layout, validation rules, and coordinate transforms.
import { SCULPTED_PANE_ID } from './sculpted-car-decode.ts'
import { HERO_ALL_PARTS, HERO_PART_ID, MAX_HERO_PART_ID, MAX_HMS_BYTES } from './hero-limits.mjs'

/** Map breakaway `panelIdx` (0..5 in `skin-clip.ts`) to `HERO_PART_ID` bitmasks. */
export const PANEL_PART_MASKS = [
  1 << HERO_PART_ID.FRONT_BUMPER,                                // 0: frontBumper
  1 << HERO_PART_ID.REAR_BUMPER,                                 // 1: rearBumper
  1 << HERO_PART_ID.HOOD,                                        // 2: hood
  1 << HERO_PART_ID.TAILGATE,                                    // 3: trunk / tailgate
  (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_RL),     // 4: doorL
  (1 << HERO_PART_ID.DOOR_FR) | (1 << HERO_PART_ID.DOOR_RR),     // 5: doorR
] as const

export function panelPartMask(panelIdx: number): number {
  return PANEL_PART_MASKS[panelIdx] ?? 0
}

export function detachedPanelsPartMask(detachedBits: number): number {
  let mask = 0
  for (let p = 0; p < PANEL_PART_MASKS.length; p++) {
    if ((detachedBits & (1 << p)) !== 0) mask |= PANEL_PART_MASKS[p]
  }
  return mask >>> 0
}
import { impactSeverity } from './crash-field.ts'
import { LAMP_HEAD, LAMP_TAIL, LIVERY_GRILLE, type HeroLamps, type HeroLivery } from './hero-livery.ts'
import type { HeroChart, HeroDescriptor, HeroPlane, HeroSurfaceMaskDescriptor } from './hero-vehicle.ts'
import type { CockpitQuadAnchor, HeroCockpitAnchors, HeroSubMeshDescriptor, HeroSubMeshSlot, HeroSubMeshVisibility, VehicleHero } from './hero-vehicle.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import type { SkinClip } from './told.ts'
import type { FootProfile, WheelProfile } from './wheel-carve.ts'

/** Words in the Rust core `living_damage_get` / `living_damage_set` ABI (`abi_check.rs` + `test/ffi-abi.mjs`). */
export const LIVING_DAMAGE_WORDS = 27
/** Word offsets for `living_damage_get` / `living_damage_set` (locked by `test/ffi-abi.mjs`). */
export const LIVING_DAMAGE_LANES = {
  wear: 0,
  flags: 1,
  detachedWheels: 2,
  carvedWheels: 3,
  detachedPanels: 4,
  wheelHealth: 5,
  panelHealth: 9,
  hullCrush: 15,
  tirePressure: 21,
  tirePunctured: 25,
  tireShredded: 26,
} as const

export const MAX_DURABLE_IMPACTS = 48
export const MAX_DURABLE_PLANES = 8
export const MAX_DURABLE_CUTS = 16
/** Adds a blow to those a car's record keeps for who comes later. Once there are `MAX_DURABLE_IMPACTS`, it takes the place of
 *  the mildest if it is harder: the first 48 scrapes were kept, and a car wrecked after them stood there as good as whole (#2590). */
export function keepImpact<T extends { readonly speed: number; readonly push: number }>(impacts: T[], hit: T): boolean {
  if (impacts.length < MAX_DURABLE_IMPACTS) { impacts.push(hit); return true }
  let least = impactSeverity(hit.speed, hit.push), at = -1
  for (let i = 0; i < impacts.length; i++) {
    const hard = impactSeverity(impacts[i].speed, impacts[i].push)
    if (hard < least) { least = hard; at = i }
  }
  if (at >= 0) impacts[at] = hit
  return at >= 0
}
/** Impacts below this closing speed (cells/s) never dent a vehicle (matches `living.ts` `DENTS_FROM`). */
export const VEHICLE_DENT_SPEED = 18

export interface DurableVehicleImpact {
  /** Hit point in original uncropped vehicle coarse cells `[x, y, z]` from `origLow`. */
  readonly at: readonly [number, number, number]
  /** Closing speed in cells/s (`>= 18`). */
  readonly speed: number
  /** Collision impulse (`>= 0`). */
  readonly push: number
  /** Optional outward local unit normal `[nx, ny, nz]`; omitted for solver STRUCK so `living.ts` derives identical box-outward normal. */
  readonly normal?: readonly [number, number, number]
}

export interface DurableVehicleCut {
  /** `1` = sphere, `2` = plane, `3` = capsule (params in original uncropped coarse vehicle grid). */
  readonly kind: 1 | 2 | 3
  readonly params: readonly [number, number, number, number, number, number, number, number]
}

/** Authoritative physical damage fields read from / restored into `engine/core` (`living_damage_get` / `living_damage_set`). */
export interface PhysicalVehicleDamage {
  readonly wear: number
  readonly wrecked: boolean
  readonly carved: boolean
  readonly hurt: boolean
  readonly detached_wheels: number
  readonly carved_wheels: number
  readonly detached_panels: number
  readonly wheel_health: readonly [number, number, number, number]
  readonly panel_health: readonly [number, number, number, number, number, number]
  readonly hull_crush: readonly [number, number, number, number, number, number]
  /** Per-wheel tire air pressure (`1` inflated -> `0` flat), indexed by foot index `0..3` (#2168). */
  readonly tire_pressure: readonly [number, number, number, number]
  /** 4-bit mask of punctured tires (`1 << footIdx`, #2168). */
  readonly tire_punctured: number
  /** 4-bit mask of shredded tires riding on bare forged rims (`1 << footIdx`, #2168). */
  readonly tire_shredded: number
}

/** What the core alone knows of a struck car in a world of one's own: how whole each panel and wheel is, and how far each side
 *  of the hull is pushed in. (A shared world's server tells it in the car's damage record.) */
export type CoreHurt = Pick<PhysicalVehicleDamage, 'wheel_health' | 'panel_health' | 'hull_crush'>

/** A shot names one tempered pane or gives the windscreen hit in pane-local fine cells. */
export type BulletGlassEvent = number | readonly [u: number, v: number] | 'repair'
export type BulletGlassSnapshot = readonly [mask: number] | readonly [mask: number, count: number, u: number, v: number]
export const MAX_BULLET_GLASS_HITS = 16
const TEMPERED_PANES = Object.values(SCULPTED_PANE_ID).reduce<number>((bits, id) =>
  id === SCULPTED_PANE_ID.NONE || id === SCULPTED_PANE_ID.WINDSHIELD ? bits : bits | (1 << id), 0)
const paneCoord = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 4096

export function isBulletGlassEvent(v: unknown): v is BulletGlassEvent {
  if (v === 'repair') return true
  if (Array.isArray(v)) return v.length === 2 && paneCoord(v[0]) && paneCoord(v[1])
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 32 && (TEMPERED_PANES & (1 << v)) !== 0
}

/** Only the host merges shots. A late or concurrent shooter cannot replace an existing hub or mask. */
export function nextBulletGlass(prev: BulletGlassSnapshot | undefined, hit: BulletGlassEvent): BulletGlassSnapshot | undefined {
  if (hit === 'repair') return undefined
  const mask = prev?.[0] ?? 0
  if (typeof hit === 'number') {
    const bits = mask | (1 << hit)
    return prev?.length === 4 ? [bits, prev[1], prev[2], prev[3]] : [bits]
  }
  return prev?.length === 4
    ? [mask, Math.min(MAX_BULLET_GLASS_HITS, prev[1] + 1), prev[2], prev[3]]
    : [mask, 1, hit[0], hit[1]]
}

/** Compact durable vehicle damage revision stored in `Controls.damage` and replicated via durable `ECHO`. */
export interface VehicleDamageSnapshot {
  readonly rev: number
  readonly impacts: readonly DurableVehicleImpact[]
  readonly partMask: number
  readonly wheel_health: readonly [number, number, number, number]
  readonly charred: number
  readonly glassCrack: readonly [number, number, number, number]
  /** Independent of crash cracks so replacing shot glass leaves collision damage intact. */
  readonly bulletGlass?: BulletGlassSnapshot
  /** Inward cleave planes `[nx, ny, nz, dCoarse]` in original coarse box coordinates. */
  readonly planes: readonly (readonly [number, number, number, number])[]
  readonly wear?: number
  readonly wrecked?: boolean
  readonly carved?: boolean
  readonly hurt?: boolean
  readonly detached_wheels?: number
  readonly carved_wheels?: number
  readonly detached_panels?: number
  readonly panel_health?: readonly [number, number, number, number, number, number]
  readonly hull_crush?: readonly [number, number, number, number, number, number]
  readonly tire_pressure?: readonly [number, number, number, number]
  readonly tire_punctured?: number
  readonly tire_shredded?: number
  readonly cuts?: readonly DurableVehicleCut[]
}

/** Portable HSK1 mesh reference carried in `Controls.husk` for shared/restored HSK1 mesh parity. */
export interface SharedHuskRef {
  readonly id: string
  readonly pack?: string
  readonly url?: string
  readonly sha256?: string
  readonly paint?: HuskPaintOverride | null
}

const f32View = new Float32Array(1)
const u32View = new Uint32Array(f32View.buffer)
const f32ToBits = (v: number): number => { f32View[0] = v; return u32View[0] }
const bitsToF32 = (w: number): number => { u32View[0] = w >>> 0; return f32View[0] }

const clamp = (v: number, lo = 0, hi = 1): number => Math.max(lo, Math.min(hi, v))
export const round3 = (v: number): number => Math.round(v * 1000) / 1000
export const round4 = (v: number): number => Math.round(v * 10000) / 10000
const real = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(Math.fround(v))
const finiteTuple = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(real)

/** Packs a damage snapshot's physical fields into the 27-word `living_damage_set` buffer. */
export function packPhysicalDamage(d: Partial<PhysicalVehicleDamage> & Pick<VehicleDamageSnapshot, 'wheel_health'>): Uint32Array {
  const out = new Uint32Array(LIVING_DAMAGE_WORDS)
  const L = LIVING_DAMAGE_LANES
  out[L.wear] = f32ToBits(clamp(d.wear ?? 0))
  out[L.flags] = (d.wrecked ? 1 : 0) | (d.carved ? 2 : 0) | (d.hurt ? 4 : 0)
  out[L.detachedWheels] = (d.detached_wheels ?? 0) & 0xff
  out[L.carvedWheels] = (d.carved_wheels ?? 0) & 0xff
  out[L.detachedPanels] = (d.detached_panels ?? 0) & 0x3f
  for (let i = 0; i < 4; i++) out[L.wheelHealth + i] = f32ToBits(clamp(d.wheel_health[i] ?? 1))
  const ph = d.panel_health
  for (let i = 0; i < 6; i++) out[L.panelHealth + i] = f32ToBits(clamp(ph ? (ph[i] ?? 1) : 1))
  const hc = d.hull_crush
  for (let i = 0; i < 6; i++) out[L.hullCrush + i] = f32ToBits(Math.max(0, hc ? (hc[i] ?? 0) : 0))
  const tp = d.tire_pressure
  let punctured = (d.tire_punctured ?? 0) & 0x0f
  const shredded = (d.tire_shredded ?? 0) & 0x0f
  for (let i = 0; i < 4; i++) {
    if ((shredded & (1 << i)) !== 0) {
      out[L.tirePressure + i] = f32ToBits(0)
      punctured |= 1 << i
    } else {
      out[L.tirePressure + i] = f32ToBits(clamp(tp ? (tp[i] ?? 1) : 1))
    }
  }
  out[L.tirePunctured] = punctured & 0x0f
  out[L.tireShredded] = shredded
  return out
}

/** Unpacks the 27-word `living_damage_get` buffer from `engine/core`. */
export function unpackPhysicalDamage(words: ArrayLike<number>): PhysicalVehicleDamage | null {
  if (words.length < LIVING_DAMAGE_WORDS) return null
  const L = LIVING_DAMAGE_LANES
  const wear = bitsToF32(words[L.wear])
  const flags = words[L.flags] >>> 0
  const wh: [number, number, number, number] = [
    round4(clamp(bitsToF32(words[L.wheelHealth]))),
    round4(clamp(bitsToF32(words[L.wheelHealth + 1]))),
    round4(clamp(bitsToF32(words[L.wheelHealth + 2]))),
    round4(clamp(bitsToF32(words[L.wheelHealth + 3]))),
  ]
  const ph: [number, number, number, number, number, number] = [
    round4(clamp(bitsToF32(words[L.panelHealth]))),
    round4(clamp(bitsToF32(words[L.panelHealth + 1]))),
    round4(clamp(bitsToF32(words[L.panelHealth + 2]))),
    round4(clamp(bitsToF32(words[L.panelHealth + 3]))),
    round4(clamp(bitsToF32(words[L.panelHealth + 4]))),
    round4(clamp(bitsToF32(words[L.panelHealth + 5]))),
  ]
  const hc: [number, number, number, number, number, number] = [
    round3(Math.max(0, bitsToF32(words[L.hullCrush]))),
    round3(Math.max(0, bitsToF32(words[L.hullCrush + 1]))),
    round3(Math.max(0, bitsToF32(words[L.hullCrush + 2]))),
    round3(Math.max(0, bitsToF32(words[L.hullCrush + 3]))),
    round3(Math.max(0, bitsToF32(words[L.hullCrush + 4]))),
    round3(Math.max(0, bitsToF32(words[L.hullCrush + 5]))),
  ]
  const rawTp = [
    bitsToF32(words[L.tirePressure]),
    bitsToF32(words[L.tirePressure + 1]),
    bitsToF32(words[L.tirePressure + 2]),
    bitsToF32(words[L.tirePressure + 3]),
  ]
  if (
    !Number.isFinite(wear)
    || wh.some((v) => !Number.isFinite(v))
    || ph.some((v) => !Number.isFinite(v))
    || hc.some((v) => !Number.isFinite(v))
    || rawTp.some((v) => !Number.isFinite(v))
  ) {
    return null
  }
  const tireShredded = (words[L.tireShredded] >>> 0) & 0x0f
  const tirePunctured = ((words[L.tirePunctured] >>> 0) | tireShredded) & 0x0f
  const tp: [number, number, number, number] = [
    (tireShredded & 1) !== 0 ? 0 : round4(clamp(rawTp[0])),
    (tireShredded & 2) !== 0 ? 0 : round4(clamp(rawTp[1])),
    (tireShredded & 4) !== 0 ? 0 : round4(clamp(rawTp[2])),
    (tireShredded & 8) !== 0 ? 0 : round4(clamp(rawTp[3])),
  ]
  return {
    wear: round4(clamp(wear)),
    wrecked: (flags & 1) !== 0,
    carved: (flags & 2) !== 0,
    hurt: (flags & 4) !== 0,
    detached_wheels: (words[L.detachedWheels] >>> 0) & 0xff,
    carved_wheels: (words[L.carvedWheels] >>> 0) & 0xff,
    detached_panels: (words[L.detachedPanels] >>> 0) & 0x3f,
    wheel_health: wh,
    panel_health: ph,
    hull_crush: hc,
    tire_pressure: tp,
    tire_punctured: tirePunctured,
    tire_shredded: tireShredded,
  }
}

export function freshDamageSnapshot(rev = 0): VehicleDamageSnapshot {
  return {
    rev,
    impacts: [],
    partMask: HERO_ALL_PARTS >>> 0,
    wheel_health: [1, 1, 1, 1],
    charred: 0,
    glassCrack: [0, 0, 0, 0],
    planes: [],
  }
}

/** Validates and normalizes an untrusted/persisted `VehicleDamageSnapshot`; returns null if malformed. */
export function damageOf(raw: unknown): VehicleDamageSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.rev !== 'number' || !Number.isInteger(r.rev) || r.rev < 0 || r.rev > 1e9) return null
  if (!Array.isArray(r.impacts) || r.impacts.length > MAX_DURABLE_IMPACTS) return null
  const impacts: DurableVehicleImpact[] = []
  for (const item of r.impacts) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const m = item as Record<string, unknown>
    if (!finiteTuple(m.at, 3) || !real(m.speed) || m.speed < VEHICLE_DENT_SPEED || !real(m.push) || m.push < 0) return null
    let normal: [number, number, number] | undefined
    if (m.normal !== undefined) {
      if (!finiteTuple(m.normal, 3)) return null
      const len = Math.hypot(m.normal[0], m.normal[1], m.normal[2])
      if (!(len > 1e-6)) return null
      normal = [m.normal[0] / len, m.normal[1] / len, m.normal[2] / len]
    }
    impacts.push({
      at: [m.at[0], m.at[1], m.at[2]],
      speed: m.speed,
      push: m.push,
      ...(normal ? { normal } : {}),
    })
  }
  if (typeof r.partMask !== 'number' || !Number.isInteger(r.partMask) || r.partMask < 0 || r.partMask > 0xffffffff) return null
  if (!finiteTuple(r.wheel_health, 4)) return null
  if (!real(r.charred)) return null
  if (!finiteTuple(r.glassCrack, 4)) return null
  let bulletGlass: BulletGlassSnapshot | undefined
  if (r.bulletGlass !== undefined) {
    const b = r.bulletGlass
    if (!Array.isArray(b) || (b.length !== 1 && b.length !== 4)) return null
    const [bits, count, u, v] = b
    if (!Number.isInteger(bits) || (bits & TEMPERED_PANES) !== bits) return null
    if (b.length === 1 && bits !== 0) bulletGlass = [bits]
    else if (b.length === 4 && Number.isInteger(count) && count >= 1 && count <= MAX_BULLET_GLASS_HITS && paneCoord(u) && paneCoord(v)) {
      bulletGlass = [bits, count, u, v]
    } else return null
  }
  if (!Array.isArray(r.planes) || r.planes.length > MAX_DURABLE_PLANES) return null
  const planes: [number, number, number, number][] = []
  for (const p of r.planes) {
    if (!finiteTuple(p, 4) || !(Math.hypot(p[0], p[1], p[2]) > 1e-6)) return null
    planes.push([p[0], p[1], p[2], p[3]])
  }
  let cuts: DurableVehicleCut[] | undefined
  if (r.cuts !== undefined) {
    if (!Array.isArray(r.cuts) || r.cuts.length > MAX_DURABLE_CUTS) return null
    cuts = []
    for (const c of r.cuts) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) return null
      const obj = c as Record<string, unknown>
      if ((obj.kind !== 1 && obj.kind !== 2 && obj.kind !== 3) || !finiteTuple(obj.params, 8)) return null
      cuts.push({
        kind: obj.kind,
        params: [obj.params[0], obj.params[1], obj.params[2], obj.params[3], obj.params[4], obj.params[5], obj.params[6], obj.params[7]],
      })
    }
  }
  const wear = r.wear !== undefined ? (real(r.wear) ? clamp(r.wear) : null) : undefined
  if (wear === null) return null
  const panel_health = r.panel_health !== undefined
    ? (finiteTuple(r.panel_health, 6) ? [clamp(r.panel_health[0]), clamp(r.panel_health[1]), clamp(r.panel_health[2]), clamp(r.panel_health[3]), clamp(r.panel_health[4]), clamp(r.panel_health[5])] as [number, number, number, number, number, number] : null)
    : undefined
  if (panel_health === null) return null
  const hull_crush = r.hull_crush !== undefined
    ? (finiteTuple(r.hull_crush, 6) ? [Math.max(0, r.hull_crush[0]), Math.max(0, r.hull_crush[1]), Math.max(0, r.hull_crush[2]), Math.max(0, r.hull_crush[3]), Math.max(0, r.hull_crush[4]), Math.max(0, r.hull_crush[5])] as [number, number, number, number, number, number] : null)
    : undefined
  if (hull_crush === null) return null
  const optU8 = (v: unknown, mask: number): number | undefined | null =>
    v === undefined ? undefined : (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xff ? (v & mask) : null)
  const detached_wheels = optU8(r.detached_wheels, 0xff)
  const carved_wheels = optU8(r.carved_wheels, 0xff)
  const detached_panels = optU8(r.detached_panels, 0x3f)
  const rawTirePunctured = optU8(r.tire_punctured, 0x0f)
  const tire_shredded = optU8(r.tire_shredded, 0x0f)
  if (detached_wheels === null || carved_wheels === null || detached_panels === null || rawTirePunctured === null || tire_shredded === null) return null
  let tire_pressure: [number, number, number, number] | undefined
  if (r.tire_pressure !== undefined) {
    if (!finiteTuple(r.tire_pressure, 4)) return null
    tire_pressure = [
      clamp(r.tire_pressure[0]),
      clamp(r.tire_pressure[1]),
      clamp(r.tire_pressure[2]),
      clamp(r.tire_pressure[3]),
    ]
  }
  let tire_punctured = rawTirePunctured
  if (tire_shredded !== undefined && tire_shredded !== 0) {
    tire_punctured = ((tire_punctured ?? 0) | tire_shredded) & 0x0f
    if (!tire_pressure) tire_pressure = [1, 1, 1, 1]
    for (let i = 0; i < 4; i++) {
      if ((tire_shredded & (1 << i)) !== 0) tire_pressure[i] = 0
    }
  }
  if (r.wrecked !== undefined && typeof r.wrecked !== 'boolean') return null
  if (r.carved !== undefined && typeof r.carved !== 'boolean') return null
  if (r.hurt !== undefined && typeof r.hurt !== 'boolean') return null
  return {
    rev: r.rev,
    impacts,
    partMask: r.partMask >>> 0,
    wheel_health: [clamp(r.wheel_health[0]), clamp(r.wheel_health[1]), clamp(r.wheel_health[2]), clamp(r.wheel_health[3])],
    charred: clamp(r.charred),
    glassCrack: [clamp(r.glassCrack[0]), clamp(r.glassCrack[1]), clamp(r.glassCrack[2]), clamp(r.glassCrack[3])],
    ...(bulletGlass ? { bulletGlass } : {}),
    planes,
    ...(wear !== undefined ? { wear } : {}),
    ...(r.wrecked === true ? { wrecked: true } : {}),
    ...(r.carved === true ? { carved: true } : {}),
    ...(r.hurt === true ? { hurt: true } : {}),
    ...(detached_wheels !== undefined && detached_wheels !== 0 ? { detached_wheels } : {}),
    ...(carved_wheels !== undefined && carved_wheels !== 0 ? { carved_wheels } : {}),
    ...(detached_panels !== undefined && detached_panels !== 0 ? { detached_panels } : {}),
    ...(panel_health !== undefined ? { panel_health } : {}),
    ...(hull_crush !== undefined ? { hull_crush } : {}),
    ...(tire_pressure !== undefined ? { tire_pressure } : {}),
    ...(tire_punctured !== undefined && tire_punctured !== 0 ? { tire_punctured } : {}),
    ...(tire_shredded !== undefined && tire_shredded !== 0 ? { tire_shredded } : {}),
    ...(cuts?.length ? { cuts } : {}),
  }
}

/**
 * Converts a world-space hit point (10 cm cells) into the vehicle's original uncropped box-local coarse frame.
 * Matches `living.ts` `partAt` / `placeOf` algebra so replaying on any client or after any pose/carve change
 * produces identical `crash-field.ts` local coordinates.
 */
export function worldHitToVehicleLocal(
  worldHit: readonly [number, number, number],
  pose: { readonly at: readonly [number, number, number]; readonly rot: readonly [number, number, number, number] },
  bornLow: readonly [number, number, number],
  origLow: readonly [number, number, number],
  bornCom: readonly [number, number, number],
): [number, number, number] {
  const [qx, qy, qz, qw] = pose.rot
  const qlen = Math.hypot(qx, qy, qz, qw) || 1
  const x = -qx / qlen, y = -qy / qlen, z = -qz / qlen, w = qw / qlen
  const hx = worldHit[0] - pose.at[0], hy = worldHit[1] - pose.at[1], hz = worldHit[2] - pose.at[2]
  const tx = 2 * (y * hz - z * hy), ty = 2 * (z * hx - x * hz), tz = 2 * (x * hy - y * hx)
  const lx = hx + w * tx + y * tz - z * ty
  const ly = hy + w * ty + z * tx - x * tz
  const lz = hz + w * tz + x * ty - y * tx
  return [
    round3(lx + (bornLow[0] - origLow[0]) + bornCom[0]),
    round3(ly + (bornLow[1] - origLow[1]) + bornCom[1]),
    round3(lz + (bornLow[2] - origLow[2]) + bornCom[2]),
  ]
}

/** Accumulates glass crack `[front, rear, left, right]` using the exact curve in `crash-field.ts`. */
export function accumulateGlassCrack(
  glassCrack: [number, number, number, number],
  localBox: readonly [number, number, number],
  size: readonly [number, number, number],
  front: number,
  closingSpeed: number,
  push: number,
): void {
  if (closingSpeed < VEHICLE_DENT_SPEED || size[0] <= 0 || size[1] <= 0 || size[2] <= 0) return
  const severity = impactSeverity(closingSpeed, push)
  const f = front & 3, axis = f < 2 ? 0 : 2, sign = f % 2 === 0 ? 1 : -1
  const along = ((axis === 0 ? localBox[0] : localBox[2]) / size[axis] - 0.5) * 2 * sign
  const across = ((axis === 0 ? localBox[2] / size[2] : -localBox[0] / size[0]) - (axis === 0 ? 0.5 : -0.5)) * 2 * sign
  const glass = clamp((severity - 0.2) / 0.8) * clamp((localBox[1] / size[1]) * 2) * 0.55
  const zone = Math.abs(along) >= Math.abs(across) ? (along >= 0 ? 0 : 1) : (across >= 0 ? 3 : 2)
  glassCrack[zone] = round4(clamp(glassCrack[zone] + glass))
}

/** Extracts an inward cleave plane `[nx, ny, nz, dCoarse]` in original coarse coordinates from a `SKIN_CLIP` cutKind=2 record. */
export function coarsePlaneFromSkinClip(clip: Pick<SkinClip, 'cutKind' | 'params' | 'off' | 'size' | 'mask'>): [number, number, number, number] | null {
  if (clip.cutKind !== 2) return null
  const [x, y, z, nx, ny, nz] = clip.params
  const length = Math.hypot(nx, ny, nz)
  if (!Number.isFinite(x + y + z + length) || length <= 1e-8) return null
  const ux = nx / length, uy = ny / length, uz = nz / length
  const half = Math.max(0, clip.params[6] ?? 0)
  let side = 1
  if (half > 0) {
    const [w, , d] = clip.size
    const [ox, oy, oz] = clip.off
    const offset = (ox + 0.5 - x) * ux + (oy + 0.5 - y) * uy + (oz + 0.5 - z) * uz
    let signedSum = 0
    for (let word = 0; word < clip.mask.length; word++) {
      let bits = clip.mask[word]
      while (bits !== 0) {
        const i = word * 32 + 31 - Math.clz32(bits & -bits)
        signedSum += offset + (i % w) * ux + Math.floor(i / (w * d)) * uy + (Math.floor(i / w) % d) * uz
        bits &= bits - 1
      }
    }
    if (signedSum < 0) side = -1
  }
  return [
    round4(side * ux),
    round4(side * uy),
    round4(side * uz),
    round4(-(side * (x * ux + y * uy + z * uz) + half)),
  ]
}

/** Converts a coarse-frame inward plane `[nx, ny, nz, dCoarse]` to an HMS1 fine-rest `HeroPlane` (exact match to `clipHeroPlane`). */
export function coarsePlaneToHeroPlane(
  plane: readonly [number, number, number, number],
  shift: readonly [number, number, number],
  per: number,
): HeroPlane {
  const [nx, ny, nz, dCoarse] = plane
  return [nx, ny, nz, per * (dCoarse + nx * shift[0] + ny * shift[1] + nz * shift[2])]
}

// ── Shared HMS1 / HSK1 Controls Codec (#1151) ─────────────────────────────

const SHA256 = /^[a-f0-9]{64}$/
const SLUG = /^[a-z0-9_-]{1,40}$/i
const SUB_ID = /^[a-z0-9_-]{1,64}$/i
const SUB_SLOTS: readonly string[] = ['cockpit', 'engineBay', 'rim', 'boltOn'] satisfies readonly HeroSubMeshSlot[]
const SUB_VISIBILITY: readonly string[] = ['always', 'cabin', 'engineBay', 'wheel'] satisfies readonly HeroSubMeshVisibility[]

/** Normalizes a same-origin URL or root-relative path into a portable path string, or null if unsafe/cross-origin. */
export function portableAssetPath(url: string, requiredSuffix: string): string | null {
  if (typeof url !== 'string' || !url || url.length > 512) return null
  let path = url
  if (/^https?:\/\//i.test(url)) {
    const origin = typeof globalThis.location === 'object' ? globalThis.location?.origin : undefined
    if (!origin) return null
    let parsed: URL
    try { parsed = new URL(url) } catch { return null }
    if (parsed.origin !== origin) return null
    path = parsed.pathname + parsed.search
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || /%2e/i.test(path) || path.includes('\\') || path.includes('#') || /[\x00-\x1f\x7f]/.test(path)) {
    return null
  }
  const q = path.indexOf('?')
  const pathname = q >= 0 ? path.slice(0, q) : path
  if (!pathname.endsWith(requiredSuffix)) return null
  return path
}

const resolveAssetUrl = (path: string): string => {
  if (typeof globalThis.location === 'object' && globalThis.location?.href) {
    try { return new URL(path, globalThis.location.href).href } catch { return path }
  }
  return path
}

function validHeroDesc(raw: unknown): HeroDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { version, url, sha256, byteLength } = raw as Record<string, unknown>
  if (version !== 1 || typeof sha256 !== 'string' || !SHA256.test(sha256)) return null
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > MAX_HMS_BYTES) return null
  if (typeof url !== 'string') return null
  const path = portableAssetPath(url, `/${sha256}.hms`)
  if (!path) return null
  return { version: 1, url: path, sha256, byteLength }
}

function validCharts(raw: unknown): HeroChart[] | null {
  if (!Array.isArray(raw) || raw.length > 256) return null
  const out: HeroChart[] = []
  for (const c of raw) {
    if (!finiteTuple(c, 6)) return null
    out.push([c[0], c[1], c[2], c[3], c[4], c[5]])
  }
  return out
}

function validSurfaceMask(raw: unknown): HeroSurfaceMaskDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { url, sha256, byteLength, side } = raw as Record<string, unknown>
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > (16 << 20)) return null
  if (typeof side !== 'number' || !Number.isSafeInteger(side) || side < 1 || side > 4096) return null
  if (typeof url !== 'string') return null
  const path = portableAssetPath(url, `/${sha256}.png`)
  if (!path) return null
  return { url: path, sha256, byteLength, side }
}

function validWheels(raw: unknown): WheelProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const feet = (raw as { feet?: unknown }).feet
  if (!Array.isArray(feet) || feet.length !== 4) return null
  const out: FootProfile[] = []
  for (const f of feet) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null
    const o = f as Record<string, unknown>
    if (!real(o.centerLat) || !real(o.restHubY) || !real(o.minY) || !real(o.radius) || !real(o.width) || !real(o.maxBump)) return null
    if (o.radius <= 0 || o.width <= 0 || o.maxBump < 0) return null
    out.push({ centerLat: o.centerLat, restHubY: o.restHubY, minY: o.minY, radius: o.radius, width: o.width, maxBump: o.maxBump })
  }
  return { feet: out }
}

function validAnchor(raw: unknown): CockpitQuadAnchor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!finiteTuple(o.center, 3) || !real(o.halfW) || o.halfW <= 0 || !real(o.halfH) || o.halfH <= 0 || !real(o.leanDeg)) return null
  return { center: [o.center[0], o.center[1], o.center[2]], halfW: o.halfW, halfH: o.halfH, leanDeg: o.leanDeg }
}

function validCockpit(raw: unknown): HeroCockpitAnchors | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const screen = o.screen !== undefined ? validAnchor(o.screen) : undefined
  const cluster = o.cluster !== undefined ? validAnchor(o.cluster) : undefined
  const hub = o.hub === null ? null : o.hub !== undefined ? validAnchor(o.hub) : undefined
  if (screen === null || cluster === null || (o.hub !== null && o.hub !== undefined && hub === null)) return null
  return { ...(screen ? { screen } : {}), ...(cluster ? { cluster } : {}), ...(hub !== undefined ? { hub } : {}) }
}

function validLivery(raw: unknown): HeroLivery | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.variant !== 'string' || !SLUG.test(o.variant)) return null
  if (!finiteTuple(o.primary, 3) || o.primary.some((v) => v < 0 || v > 1)) return null
  if (typeof o.secondaryParts !== 'number' || !Number.isInteger(o.secondaryParts) || o.secondaryParts < 0 || o.secondaryParts > 0xffff) return null
  const maxEquipmentMask = MAX_HERO_PART_ID >= 31 ? 0xffffffff : (((1 << (MAX_HERO_PART_ID + 1)) - 1) >>> 0)
  if (typeof o.equipmentParts !== 'number' || !Number.isInteger(o.equipmentParts) || o.equipmentParts < 0 || o.equipmentParts > maxEquipmentMask) return null
  if (typeof o.grille !== 'string' || !Object.hasOwn(LIVERY_GRILLE, o.grille)) return null
  if (typeof o.blankPlates !== 'boolean') return null
  const box = (b: unknown): readonly [number, number, number, number] | undefined | null => {
    if (b === undefined) return undefined
    if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255) || b[1] <= b[0] || b[3] <= b[2]) return null
    return [b[0], b[1], b[2], b[3]] as const
  }
  const roof = box(o.roof), doors = box(o.doors)
  if (roof === null || doors === null) return null
  return {
    variant: o.variant,
    primary: [o.primary[0], o.primary[1], o.primary[2]],
    secondaryParts: o.secondaryParts >>> 0,
    ...(roof ? { roof } : {}),
    ...(doors ? { doors } : {}),
    grille: o.grille as HeroLivery['grille'],
    blankPlates: o.blankPlates,
    equipmentParts: o.equipmentParts >>> 0,
  }
}

function validLamps(raw: unknown): HeroLamps | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.head !== 'string' || !Object.hasOwn(LAMP_HEAD, o.head)) return null
  if (typeof o.brow !== 'boolean') return null
  if (o.aux !== 'white' && o.aux !== 'amber') return null
  if (typeof o.tail !== 'string' || !Object.hasOwn(LAMP_TAIL, o.tail)) return null
  return { head: o.head as HeroLamps['head'], brow: o.brow, aux: o.aux, tail: o.tail as HeroLamps['tail'] }
}

function validMechanical(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.encoding !== 'deflate-z-bitset' || typeof o.bits !== 'string' || o.bits.length > 12288) return null
  if (!Array.isArray(o.low) || o.low.length !== 3 || !o.low.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1024)) return null
  if (!Array.isArray(o.size) || o.size.length !== 3 || !o.size.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= 1024)) return null
  return { encoding: 'deflate-z-bitset', low: [...o.low], size: [...o.size], bits: o.bits }
}

/** Validates and normalizes `Controls.hero` (same-origin portable HMS1 descriptor + metadata), or returns null. */
export function heroControlsOf(raw: unknown): VehicleHero | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const descriptor = validHeroDesc(o.descriptor)
  if (!descriptor) return null
  const charts = o.charts !== undefined ? validCharts(o.charts) : undefined
  if (charts === null) return null
  const lod1 = o.lod1 !== undefined ? validHeroDesc(o.lod1) : undefined
  if (lod1 === null) return null
  const lod1Charts = o.lod1Charts !== undefined ? validCharts(o.lod1Charts) : undefined
  if (lod1Charts === null) return null
  if ((lod1 && !lod1Charts) || (!lod1 && lod1Charts)) return null
  const surfaceMask = o.surfaceMask !== undefined ? validSurfaceMask(o.surfaceMask) : undefined
  if (surfaceMask === null) return null
  const wheels = o.wheels !== undefined ? validWheels(o.wheels) : undefined
  if (wheels === null) return null
  const cockpit = o.cockpit !== undefined ? validCockpit(o.cockpit) : undefined
  if (cockpit === null) return null
  const livery = o.livery !== undefined ? validLivery(o.livery) : undefined
  if (livery === null) return null
  const lamps = o.lamps !== undefined ? validLamps(o.lamps) : undefined
  if (lamps === null) return null
  const mechanical = o.mechanical !== undefined ? validMechanical(o.mechanical) : undefined
  if (mechanical === null) return null
  let tint: readonly [number, number, number, number] | undefined
  if (o.tint !== undefined) {
    if (!finiteTuple(o.tint, 4)) return null
    tint = [o.tint[0], o.tint[1], o.tint[2], o.tint[3]]
  }
  let paintMaterialId: number | undefined
  if (o.paintMaterialId !== undefined) {
    if (typeof o.paintMaterialId !== 'number' || !Number.isInteger(o.paintMaterialId) || o.paintMaterialId < 0 || o.paintMaterialId > 15) return null
    paintMaterialId = o.paintMaterialId
  }
  if (o.liveryOn !== undefined && typeof o.liveryOn !== 'boolean') return null
  let subMeshes: HeroSubMeshDescriptor[] | undefined
  if (o.subMeshes !== undefined) {
    if (!Array.isArray(o.subMeshes) || o.subMeshes.length > 8) return null
    const ids = new Set<string>()
    subMeshes = []
    for (const entry of o.subMeshes) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
      const s = entry as Record<string, unknown>
      if (typeof s.slot !== 'string' || !SUB_SLOTS.includes(s.slot)) return null
      if (typeof s.id !== 'string' || !SUB_ID.test(s.id) || ids.has(s.id)) return null
      ids.add(s.id)
      const sd = validHeroDesc(s.descriptor)
      if (!sd) return null
      if (s.transform !== undefined && !finiteTuple(s.transform, 16)) return null
      if (s.maxDistCells !== undefined && (!real(s.maxDistCells) || s.maxDistCells <= 0)) return null
      if (s.visibility !== undefined && (typeof s.visibility !== 'string' || !SUB_VISIBILITY.includes(s.visibility))) return null
      subMeshes.push({
        slot: s.slot as HeroSubMeshSlot,
        id: s.id,
        descriptor: sd,
        ...(s.transform ? { transform: [...(s.transform as number[])] } : {}),
        ...(s.maxDistCells !== undefined ? { maxDistCells: s.maxDistCells as number } : {}),
        ...(s.visibility !== undefined ? { visibility: s.visibility as HeroSubMeshVisibility } : {}),
      })
    }
  }
  let restBox: { readonly size: [number, number, number]; readonly per: number; readonly low: [number, number, number] } | undefined
  if (o.restBox !== undefined) {
    if (!o.restBox || typeof o.restBox !== 'object' || Array.isArray(o.restBox)) return null
    const rb = o.restBox as Record<string, unknown>
    if (!Array.isArray(rb.size) || rb.size.length !== 3 || !rb.size.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 512)) return null
    if (rb.size[0] * rb.size[1] * rb.size[2] > 5_000_000) return null
    if (typeof rb.per !== 'number' || !Number.isInteger(rb.per) || rb.per < 1 || rb.per > 8) return null
    if (!finiteTuple(rb.low, 3) || rb.low.some((v) => Math.abs(v) > 64)) return null
    restBox = { size: [rb.size[0], rb.size[1], rb.size[2]], per: rb.per, low: [rb.low[0], rb.low[1], rb.low[2]] }
  }
  let finePer: number | undefined
  if (o.finePer !== undefined) {
    if (typeof o.finePer !== 'number' || !Number.isInteger(o.finePer) || o.finePer < 1 || o.finePer > 8) return null
    finePer = o.finePer
  }
  let fineLow: readonly [number, number, number] | undefined
  if (o.fineLow !== undefined) {
    if (!finiteTuple(o.fineLow, 3) || o.fineLow.some((v) => Math.abs(v) > 64)) return null
    fineLow = [o.fineLow[0], o.fineLow[1], o.fineLow[2]]
  }
  return {
    descriptor,
    mechanical,
    ...(charts ? { charts } : {}),
    ...(wheels ? { wheels } : {}),
    ...(tint ? { tint } : {}),
    ...(paintMaterialId !== undefined ? { paintMaterialId } : {}),
    ...(livery ? { livery } : {}),
    ...(o.liveryOn !== undefined ? { liveryOn: o.liveryOn } : {}),
    ...(lamps ? { lamps } : {}),
    ...(subMeshes?.length ? { subMeshes } : {}),
    ...(cockpit ? { cockpit } : {}),
    ...(lod1 && lod1Charts ? { lod1, lod1Charts } : {}),
    ...(surfaceMask ? { surfaceMask } : {}),
    ...(restBox ? { restBox } : {}),
    ...(finePer !== undefined ? { finePer } : {}),
    ...(fineLow ? { fineLow } : {}),
  }
}

/** Resolves portable paths in a validated `Controls.hero` against `location.href` for browser `HeroRenderer.loadSkin`. */
export function resolveHeroControls(hero: VehicleHero): VehicleHero {
  return {
    ...hero,
    descriptor: { ...hero.descriptor, url: resolveAssetUrl(hero.descriptor.url) },
    ...(hero.surfaceMask ? { surfaceMask: { ...hero.surfaceMask, url: resolveAssetUrl(hero.surfaceMask.url) } } : {}),
    ...(hero.lod1 ? { lod1: { ...hero.lod1, url: resolveAssetUrl(hero.lod1.url) } } : {}),
    ...(hero.subMeshes?.length
      ? { subMeshes: hero.subMeshes.map((s) => ({ ...s, descriptor: { ...s.descriptor, url: resolveAssetUrl(s.descriptor.url) } })) }
      : {}),
  }
}

/** Validates and normalizes `Controls.husk` (HSK1 pack identity & optional paint override), or returns null. */
export function huskControlsOf(raw: unknown): SharedHuskRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !SLUG.test(o.id)) return null
  if (o.pack !== undefined && (typeof o.pack !== 'string' || !SLUG.test(o.pack))) return null
  let url: string | undefined
  if (o.url !== undefined) {
    if (typeof o.url !== 'string') return null
    const path = portableAssetPath(o.url, '.bin')
    if (!path) return null
    url = path
  }
  if (o.sha256 !== undefined && (typeof o.sha256 !== 'string' || !SHA256.test(o.sha256))) return null
  let paint: HuskPaintOverride | null | undefined
  if (o.paint === null) {
    paint = null
  } else if (o.paint !== undefined) {
    if (typeof o.paint !== 'object' || Array.isArray(o.paint)) return null
    const p = o.paint as Record<string, unknown>
    if (!finiteTuple(p.color, 3) || p.color.some((v) => v < 0 || v > 1)) return null
    if (p.weight !== undefined && (!real(p.weight) || p.weight < 0 || p.weight > 1)) return null
    if (p.refLuminance !== undefined && (!real(p.refLuminance) || p.refLuminance < 0 || p.refLuminance > 1)) return null
    let finish: HuskPaintOverride['finish']
    if (p.finish !== undefined) {
      if (!p.finish || typeof p.finish !== 'object' || Array.isArray(p.finish)) return null
      const f = p.finish as Record<string, unknown>
      if (!real(f.roughness) || f.roughness < 0 || f.roughness > 1) return null
      if (!real(f.metallic) || f.metallic < 0 || f.metallic > 1) return null
      if (!real(f.clearcoat) || f.clearcoat < 0 || f.clearcoat > 1) return null
      if (f.flake !== undefined && (!real(f.flake) || f.flake < 0 || f.flake > 1)) return null
      finish = {
        roughness: f.roughness,
        metallic: f.metallic,
        clearcoat: f.clearcoat,
        ...(f.flake !== undefined ? { flake: f.flake } : {}),
      }
    }
    paint = {
      color: [p.color[0], p.color[1], p.color[2]],
      ...(p.weight !== undefined ? { weight: p.weight } : {}),
      ...(p.refLuminance !== undefined ? { refLuminance: p.refLuminance } : {}),
      ...(finish ? { finish } : {}),
    }
  }
  return {
    id: o.id,
    ...(o.pack !== undefined ? { pack: o.pack } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(o.sha256 !== undefined ? { sha256: o.sha256 } : {}),
    ...(paint !== undefined ? { paint } : {}),
  }
}
