// The crash displacement field (#584, #1147): one vehicle's crushed shape as a 10 cm grid built by Rust/Wasm
// (`engine/core/src/crash_field.rs`) from its impact list (`DeformState.impacts`) and wheel envelopes
// (`DeformState.wheels`). Pages share only the impacts, never the grid.
//
// Single owner of vehicle impact tracking (`VehicleDeformation`), engine fire/smoke thresholds (`engineLevel`),
// `core.wasm` crash-field builds (`buildCrashField`), the CPU grid mirror (`showCrashGrid`, `crashGridShown`,
// `sampleCrashGrid`, `crashPointCpu`), and the shared WGSL damage-shading helpers (`CRASH_SHADING_WGSL`).
// The legacy 6-analytic-sphere evaluator (`deform.ts`) is retired (#1147).

import { getFineCore } from './fine-core.ts'
import { wasmPtr, wasmView } from './wasm.ts'

/** 0..1 for how hard a hit was, from closing speed (cells/s) and impulse. Matches `bodies/living.rs` `impact_severity`. */
export const impactSeverity = (closingSpeed: number, push: number): number =>
  Math.min(1, Math.max(0, (closingSpeed - 18) / 110)) * (0.85 + 0.15 * push / (push + 8000))

export type DeformVec3 = readonly [number, number, number]
export interface BodyState {
  pos: DeformVec3
  rot: readonly [number, number, number, number]
  cell: number
  born: { com: DeformVec3; size: DeformVec3 }
  /** motor.front: +x, -x, +z, -z; defaults to +x, NOT the lamp's one-based axis. */
  front?: 0 | 1 | 2 | 3
  maxCrushCells?: number
}
export interface CabinBox { min: DeformVec3; max: DeformVec3 }

/** `hoodDamage` at which a struck engine burns (#37, #584): below it the bonnet steams or smokes and nothing chars. */
export const ENGINE_FIRE = 0.78
/** Chassis wear (the core's crumple reserve spent, LIVE's top bits) from which a struck engine may burn (#704): a
 * substantial blow or two from breaking. Below it a struck engine steams or smokes, however often its front was hit. */
export const NEAR_WRECK_WEAR = 0.75
/** The heaviest a struck engine steams with its chassis whole: the front's damage alone never brings smoke (#704). */
const STEAM_MOST = 0.5

/**
 * How a struck engine shows (#37, #584, #704), as the level `puffs.ts` `engine` reads: steam from 0.25, smoke from
 * 0.52, fire from ENGINE_FIRE. `hoodDamage` (the look's) says how hard the front was struck; how near the car is to
 * breaking decides how far it may go: `chassis` is what the core says (`told.ts` LIVE `wear`, and `wrecked` for a
 * raced car kept whole); without a word from the core (a parked car the page struck), the look's own `health` stands
 * in for the wear. Fire is a near-wreck state only; below it the steam turns to smoke as the wear grows.
 */
export function engineLevel(hoodDamage: number, chassis: { readonly wear?: number; readonly wrecked?: boolean } | undefined, health: number): number {
  if (!(hoodDamage > 0)) return 0
  const told = chassis && Number.isFinite(chassis.wear)
  const wear = Math.max(0, Math.min(1, told ? chassis.wear! : 1 - (Number.isFinite(health) ? health : 1)))
  if (chassis?.wrecked || wear >= NEAR_WRECK_WEAR) return Math.min(1, hoodDamage)
  const most = STEAM_MOST + (ENGINE_FIRE - 0.001 - STEAM_MOST) * (wear / NEAR_WRECK_WEAR)
  return Math.min(hoodDamage, most)
}

/** Floats in one impact record: core `crash_field.rs` `IMPACT_FLOATS`. */
export const CRASH_IMPACT_FLOATS = 8
/** Where each field of an impact record starts, in floats (`test/ffi-abi.mjs` holds these against the core's reader). */
export const CRASH_IMPACT_LANES = { point: 0, inward: 3, closingSpeed: 6, impulse: 7 } as const
/** Floats in one wheel envelope record: core `crash_field.rs` `WHEEL_FLOATS`. */
export const CRASH_WHEEL_FLOATS = 6
/** Where each field of a wheel record starts, in floats (`test/ffi-abi.mjs` holds these against `Wheel::read`). */
export const CRASH_WHEEL_LANES = { center: 0, radius: 3, halfWidth: 4, axis: 5 } as const
/** Most wheel envelopes the core reads (`MAX_WHEELS`). */
export const CRASH_MAX_WHEELS = 16
/** Maximum impact history length accepted by `crash_field.rs` (`MAX_IMPACTS = 1024`). */
export const CRASH_MAX_IMPACTS = 1024

/** One tyre's envelope in the struck mesh's fine cells: a cylinder round its axle (`axis` 0, 1 or 2), clearance included. */
export interface CrashWheel { readonly center: DeformVec3; readonly radius: number; readonly halfWidth: number; readonly axis: 0 | 1 | 2 }

/** One localized bullet impact recorded on a laminated vehicle glass pane (#2266). */
export interface BulletGlassHitRecord {
  /** Semantic sculpted pane ID (`SCULPTED_PANE_ID.WINDSHIELD`, etc.). */
  readonly paneId: number
  /** Durable glass zone (`0: front, 1: rear, 2: left, 3: right`). */
  readonly zone: 0 | 1 | 2 | 3
  /** Pane-aligned 2D crack-web coordinate `(u, v)` in fine cells (matches `vehicleDamageGlassCrack` `p2`). */
  readonly paneUv: readonly [number, number]
  /** Authored GLB position for a live hit. Restored webs retain only the pane-local hub. */
  readonly localMeters?: readonly [number, number, number]
}

export interface DeformState {
  /** Changes on impact, reframe, or repair so attached effects and GPU grids know when to rebuild. */
  revision: number
  /** Incremented by `repairVehicle` and `reframeVehicle`, after which an earlier grid no longer fits: renderers rebuild
   * on the next draw instead of waiting 4 frames, and drop the earlier grid if the core refuses the rebuild. */
  repairEpoch?: number
  front: 0 | 1 | 2 | 3
  health: number
  hoodDamage: number
  /** Visible cracks (front, rear, left, right). The front includes the laminated bullet web. */
  readonly glassCrack: Float64Array
  /** Only collision cracks accumulate toward breaking the windscreen. */
  frontCollisionCrack: number
  /** Localized bullet hits on laminated vehicle glass panes (crack-web hubs; cleared on repair, #2266). */
  bulletGlassHits?: BulletGlassHitRecord[]
  /** Panes a bullet shattered, bit `SCULPTED_PANE_ID` (one pane, not its whole zone; cleared on repair, #2266). */
  shatteredPanes?: number
  /** Per-corner damage intensity [FL, FR, RL, RR] in 0..1 (relative to motor.front). */
  readonly cornerDamage: Float32Array
  /** How far each body panel has come off its mounts, 0..1, in the core's panel order (front bumper, rear bumper, hood,
   * tailgate, left door, right door). Made from the recorded blows alone (`loosenPanels`), so every page agrees on it;
   * whether a panel has come right off is the core's to say (`detachedPanels`). Absent until a blow loosens one. */
  panelLoose?: Float32Array
  /** What `panelLoose` is made from: the wear of the blows that struck each panel (0..5) and of those at the far end of the
   * car (6..11), uncapped sums, so the order of the blows does not matter. */
  panelWear?: Float64Array
  scuff: number
  /** How burnt out it is, 0 to 1: a wreck is sooted all over, glass, rubber and trim too (#2590). Absent on a car that lives. */
  burnt?: number
  /** Persistent union of supplied survival boxes; do not modify externally. */
  readonly cabin: Float64Array
  /** Every accepted blow in order (#584 crash field), CRASH_IMPACT_FLOATS each: local fine point, inward direction,
   * closing speed, impulse. Never merges or drops one; `buildCrashField` feeds this to `crash_field.rs`. */
  impacts: Float32Array
  impactCount: number
  /** The tyres the crash field keeps the skin clear of (#584), CRASH_WHEEL_FLOATS each in the struck mesh's fine
   * cells, as the last impact gave them. Derived from the look every page has, never shared. */
  wheels?: Float32Array
  wheelCount?: number
  /** The struck mesh's fine extent and fine cells per 10 cm body cell, as the last impact gave them. */
  readonly fineSize: Float64Array
  per: number
}

const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v))
const finite3 = (v: ArrayLike<number>) => Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])

function fresh(): DeformState {
  return {
    revision: 0,
    repairEpoch: 0,
    front: 0,
    health: 1,
    hoodDamage: 0,
    glassCrack: new Float64Array(4),
    frontCollisionCrack: 0,
    cornerDamage: new Float32Array(4),
    scuff: 0,
    cabin: new Float64Array(6),
    impacts: new Float32Array(CRASH_IMPACT_FLOATS * 8),
    impactCount: 0,
    fineSize: new Float64Array(3),
    per: 0,
  }
}

/** Appends one local-space crash impact record to `s.impacts`, growing the backing buffer up to `CRASH_MAX_IMPACTS`.
 * Once full (1,024 blows, matching `crash_field.rs` `MAX_IMPACTS`), replaces the lowest-severity existing blow so the
 * core never refuses the history and accumulated damage never disappears (#1147). */
export function pushCrashImpact(s: DeformState, point: DeformVec3, inward: DeformVec3, closingSpeed: number, impulse: number): void {
  const count = s.impactCount, L = CRASH_IMPACT_LANES
  let list = s.impacts
  let slot = count
  if (count >= CRASH_MAX_IMPACTS) {
    let minSlot = 0, minSev = Infinity
    for (let i = 0; i < count; i++) {
      const o = i * CRASH_IMPACT_FLOATS
      const sev = impactSeverity(list[o + L.closingSpeed], list[o + L.impulse])
      if (sev < minSev) { minSev = sev; minSlot = i }
    }
    slot = minSlot
  } else if ((count + 1) * CRASH_IMPACT_FLOATS > list.length) {
    const cap = Math.min(CRASH_MAX_IMPACTS * CRASH_IMPACT_FLOATS, Math.max(CRASH_IMPACT_FLOATS * 8, list.length * 2))
    const grown = new Float32Array(cap)
    grown.set(list)
    list = grown
  }
  const r = slot * CRASH_IMPACT_FLOATS
  list.set(point, r + L.point)
  list.set(inward, r + L.inward)
  list[r + L.closingSpeed] = closingSpeed
  list[r + L.impulse] = impulse
  s.impacts = list
  if (count < CRASH_MAX_IMPACTS) s.impactCount = count + 1
}

/** Keeps the latest wheel envelopes; a malformed one is left out (the core would refuse the whole build). */
function setWheels(s: DeformState, wheels: readonly CrashWheel[]) {
  const list = s.wheels ?? new Float32Array(CRASH_WHEEL_FLOATS * 4)
  let count = 0, out = list
  for (const w of wheels) {
    if (count >= CRASH_MAX_WHEELS) break
    if (!finite3(w.center) || !(w.radius > 0) || !(w.halfWidth > 0) || !Number.isFinite(w.radius + w.halfWidth) || (w.axis !== 0 && w.axis !== 1 && w.axis !== 2)) continue
    if ((count + 1) * CRASH_WHEEL_FLOATS > out.length) { const grown = new Float32Array(out.length * 2); grown.set(out); out = grown }
    const r = count * CRASH_WHEEL_FLOATS, L = CRASH_WHEEL_LANES
    out.set(w.center, r + L.center)
    out[r + L.radius] = w.radius
    out[r + L.halfWidth] = w.halfWidth
    out[r + L.axis] = w.axis
    count++
  }
  s.wheels = out
  s.wheelCount = count
}

/** The most recorded blows loosen a panel they struck: it hangs, and only the core takes it off. */
const LOOSE_MOST = 0.9
/** The most they loosen one at the far end of the car: its latch springs, and no more. */
const SHOCK_MOST = 0.75

/**
 * Loosens the panels one blow reaches (#2590). The core starts to wear a panel only near the speed that tears it off
 * (`impact.rs`: 66 km/h for a sports car), so a car driven into a wall at 40-60 km/h kept every panel in line.
 * `front`, `rear` and `side` say where on the car it struck (0..1), `lengthwise` how much of the push ran along the car.
 * A push along the car also reaches the far end: its lid jumps the latch, which is all the chase camera sees of a
 * frontal crash. Struck and shaken wear are summed apart and capped only when read, so the same blows in any order leave
 * the same car on every page.
 */
function loosenPanels(s: DeformState, severity: number, front: number, rear: number, side: number, right: boolean, lengthwise: number): void {
  const blow = clamp((severity - 0.15) / 0.85)
  if (!(blow > 0) || !(front + rear + side > 0)) return
  const loose = (s.panelLoose ??= new Float32Array(6)), wear = (s.panelWear ??= new Float64Array(12))
  const near = (0.3 + 0.7 * lengthwise) * blow, far = lengthwise * blow
  wear[0] += 0.72 * front * near
  wear[1] += 0.72 * rear * near
  wear[2] += 0.66 * front * near
  wear[3] += 0.7 * rear * near
  wear[right ? 5 : 4] += 0.7 * side * blow
  wear[6] += 0.22 * rear * far
  wear[7] += 0.22 * front * far
  wear[8] += 0.3 * rear * far
  wear[9] += 0.6 * front * far
  for (let p = 0; p < 6; p++) loose[p] = Math.min(LOOSE_MOST, wear[p] + Math.min(SHOCK_MOST, wear[6 + p]))
}

export class VehicleDeformation {
  private readonly vehicles = new Map<number, DeformState>()
  get(id: number): DeformState | undefined { return this.vehicles.get(id) }
  clearVehicle(id: number): void {
    const s = this.vehicles.get(id)
    if (s) shown.delete(s)
    this.vehicles.delete(id)
  }
  /** Ensures a vehicle has a `DeformState` allocated (e.g. for bullet glass hits that do not dent steel body panels, #2266). */
  ensureVehicle(id: number, front: 0 | 1 | 2 | 3 = 0): DeformState {
    let s = this.vehicles.get(id)
    if (!s) {
      s = fresh()
      s.front = front
      this.vehicles.set(id, s)
    }
    return s
  }
  repairVehicle(id: number): void {
    const s = this.vehicles.get(id)
    if (!s) return
    s.revision++
    s.repairEpoch = (s.repairEpoch ?? 0) + 1
    s.impactCount = 0
    s.wheelCount = 0
    s.health = 1
    s.hoodDamage = 0
    s.scuff = 0
    s.glassCrack.fill(0)
    s.frontCollisionCrack = 0
    if (s.bulletGlassHits) s.bulletGlassHits.length = 0
    s.shatteredPanes = 0
    s.cornerDamage.fill(0)
    s.panelLoose?.fill(0)
    s.panelWear?.fill(0)
    s.cabin.fill(0)
    shown.delete(s)
  }
  /** Moves impacts, wheel envelopes and cabin bounds from an earlier grid into the surviving grid's coordinates. */
  reframeVehicle(id: number, scale: number, offset: DeformVec3): void {
    const s = this.vehicles.get(id)
    if (!s || !s.impactCount || (scale === 1 && offset.every(v => v === 0))) return
    for (let a = 0; a < s.cabin.length; a++) s.cabin[a] = s.cabin[a] * scale + offset[a % 3]
    const list = s.impacts
    for (let i = 0; i < s.impactCount; i++) {
      const r = i * CRASH_IMPACT_FLOATS
      for (let a = 0; a < 3; a++) list[r + a] = list[r + a] * scale + offset[a]
    }
    const wheels = s.wheels
    if (wheels) for (let i = 0; i < (s.wheelCount ?? 0); i++) {
      const r = i * CRASH_WHEEL_FLOATS, L = CRASH_WHEEL_LANES
      for (let a = 0; a < 3; a++) wheels[r + L.center + a] = wheels[r + L.center + a] * scale + offset[a]
      wheels[r + L.radius] *= scale
      wheels[r + L.halfWidth] *= scale
    }
    for (let a = 0; a < 3; a++) s.fineSize[a] *= scale
    if (s.per) s.per *= scale
    shown.delete(s)
    s.revision++
    s.repairEpoch = (s.repairEpoch ?? 0) + 1
  }
  /** Allocates on the first accepted impact for an ID, and doubles the impact list past each 8, 16, 32 ... blows.
   * Invalid input is rejected without changing damage; gentle rubs (< 18 cells/s) create no state.
   * Call reframeVehicle when the grid corner or cell size changes (pose alone needs no update).
   */
  recordImpact(id: number, body: BodyState, worldHit: DeformVec3, worldNormal: DeformVec3, closingSpeed: number, push: number, cabinBox?: CabinBox, wheels?: readonly CrashWheel[]): DeformState | undefined {
    const old = this.vehicles.get(id), size = body.born.size, q = body.rot
    if (!Number.isFinite(closingSpeed) || closingSpeed < 18 || !Number.isFinite(push) || push < 0 ||
        !Number.isSafeInteger(id) || id < 0 || !finite3(body.pos) || !finite3(body.born.com) || !finite3(size) ||
        Math.min(size[0], size[1], size[2]) <= 0 || !finite3(worldHit) || !finite3(worldNormal) ||
        !finite3(q) || !Number.isFinite(q[3]) || !Number.isFinite(body.cell) || body.cell <= 0 ||
        (body.maxCrushCells !== undefined && (!Number.isFinite(body.maxCrushCells) || body.maxCrushCells < 0)) ||
        (body.front !== undefined && (!Number.isInteger(body.front) || body.front < 0 || body.front > 3))) return old
    if (cabinBox && (!finite3(cabinBox.min) || !finite3(cabinBox.max) || cabinBox.min[0] > cabinBox.max[0] || cabinBox.min[1] > cabinBox.max[1] || cabinBox.min[2] > cabinBox.max[2])) return old
    const qlen = Math.hypot(q[0], q[1], q[2], q[3]), nlen = Math.hypot(worldNormal[0], worldNormal[1], worldNormal[2])
    if (qlen < 1e-8 || nlen < 1e-8) return old
    const x = -q[0] / qlen, y = -q[1] / qlen, z = -q[2] / qlen, w = q[3] / qlen
    const hx = worldHit[0] - body.pos[0], hy = worldHit[1] - body.pos[1], hz = worldHit[2] - body.pos[2]
    const tx = 2 * (y * hz - z * hy), ty = 2 * (z * hx - x * hz), tz = 2 * (x * hy - y * hx)
    const px = (hx + w * tx + y * tz - z * ty) / body.cell + body.born.com[0]
    const py = (hy + w * ty + z * tx - x * tz) / body.cell + body.born.com[1]
    const pz = (hz + w * tz + x * ty - y * tx) / body.cell + body.born.com[2]
    const nx = -worldNormal[0] / nlen, ny = -worldNormal[1] / nlen, nz = -worldNormal[2] / nlen
    const ux = 2 * (y * nz - z * ny), uy = 2 * (z * nx - x * nz), uz = 2 * (x * ny - y * nx)
    const dx = nx + w * ux + y * uz - z * uy, dy = ny + w * uy + z * ux - x * uz, dz = nz + w * uz + x * uy - y * ux
    if (!Number.isFinite(px + py + pz + dx + dy + dz)) return old
    const s = old ?? fresh(), initial = s.impactCount === 0
    // Keep any previous protection if a caller enlarges/moves the camera envelope.
    for (let a = 0; a < 3; a++) {
      const lo = cabinBox ? cabinBox.min[a] : size[a] * (a === 1 ? 0.35 : 0.15)
      const hi = cabinBox ? cabinBox.max[a] : size[a] * (a === 1 ? 1.5 : 0.85)
      s.cabin[a] = initial ? lo : Math.min(s.cabin[a], lo)
      s.cabin[a + 3] = initial ? hi : Math.max(s.cabin[a + 3], hi)
    }
    const severity = impactSeverity(closingSpeed, push)
    pushCrashImpact(s, [px, py, pz], [dx, dy, dz], closingSpeed, push)
    if (wheels) setWheels(s, wheels)
    for (let a = 0; a < 3; a++) s.fineSize[a] = size[a]
    s.per = 1 / body.cell
    s.health = Math.max(0, s.health - (0.002 + severity * severity * 0.3))
    s.scuff = clamp(s.scuff + 0.04 + severity * 0.5)
    const front = body.front ?? 0, axis = front < 2 ? 0 : 2, sign = front % 2 === 0 ? 1 : -1
    s.front = front
    const along = ((axis === 0 ? px : pz) / size[axis] - 0.5) * 2 * sign
    const across = ((axis === 0 ? pz / size[2] : -px / size[0]) - (axis === 0 ? 0.5 : -0.5)) * 2 * sign
    s.hoodDamage = clamp(s.hoodDamage + severity * severity * 0.45 * clamp((along + 0.1) / 0.8))
    // Per-corner damage [FL, FR, RL, RR]: corner hits isolate the struck lamp; central hits split across both lamps on that end.
    const cornerHit = severity * (0.35 + 0.65 * severity)
    const frontW = clamp((along - 0.1) / 0.6)
    const rearW = clamp((-along - 0.1) / 0.6)
    const leftW = clamp(0.5 - across * 0.85)
    const rightW = clamp(0.5 + across * 0.85)
    s.cornerDamage[0] = clamp(s.cornerDamage[0] + cornerHit * frontW * leftW)
    s.cornerDamage[1] = clamp(s.cornerDamage[1] + cornerHit * frontW * rightW)
    s.cornerDamage[2] = clamp(s.cornerDamage[2] + cornerHit * rearW * leftW)
    s.cornerDamage[3] = clamp(s.cornerDamage[3] + cornerHit * rearW * rightW)
    const sideW = clamp((Math.abs(across) - 0.5) / 0.35) * (1 - Math.max(frontW, rearW))
    loosenPanels(s, severity, frontW, rearW, sideW, across > 0, clamp(Math.abs(axis === 0 ? dx : dz) / Math.hypot(dx, dy, dz)))
    const glass = clamp((severity - 0.2) / 0.8) * clamp(py / size[1] * 2) * 0.55
    const zone = Math.abs(along) >= Math.abs(across) ? (along >= 0 ? 0 : 1) : (across >= 0 ? 3 : 2)
    if (zone === 0) {
      s.frontCollisionCrack = clamp(s.frontCollisionCrack + glass)
      s.glassCrack[0] = Math.max(s.glassCrack[0], s.frontCollisionCrack)
    } else {
      s.glassCrack[zone] = clamp(s.glassCrack[zone] + glass)
    }
    s.revision++
    if (!old) this.vehicles.set(id, s)
    return s
  }
}

const defaultTracker = new VehicleDeformation()
export const recordImpact = defaultTracker.recordImpact.bind(defaultTracker)
export const clearVehicle = defaultTracker.clearVehicle.bind(defaultTracker)
export const repairVehicle = defaultTracker.repairVehicle.bind(defaultTracker)
export const getVehicleDamage = defaultTracker.get.bind(defaultTracker)

export type CrashMode = 'field'
export const CRASH_MODES: readonly CrashMode[] = ['field']
export interface CrashSettings {
  /** Always `field` (the 10 cm Rust/Wasm crash displacement field; legacy 6-dent mode retired in #1147). */
  readonly mode: CrashMode
  /** Half the texels on each axis (a phone): about 25 kB a car instead of 155 kB. */
  readonly halfRes: boolean
  /** The fragment's wrinkle and scratch noise on compressed metal (off on a phone). */
  readonly detail: boolean
}
let settings: CrashSettings = { mode: 'field', halfRes: false, detail: true }
let revision = 0
export const crashSettings = (): CrashSettings => settings
/** Changes whenever the settings do, so a renderer knows to rebuild its grids. */
export const crashSettingsRevision = (): number => revision
export function setCrashMode(mode: string): CrashMode {
  if (!CRASH_MODES.includes(mode as CrashMode)) throw new RangeError(`crash mode must be field (legacy 6-dent mode was removed in #1147; got ${mode})`)
  return settings.mode
}
/** A phone builds half-resolution grids and draws no wrinkle or scratch noise. */
export function setCrashTier(phone: boolean): void {
  if (settings.halfRes === phone && settings.detail === !phone) return
  settings = { ...settings, halfRes: phone, detail: !phone }
  revision++
}

/** The rig (#584 stage 2, `crash_field.rs` `Field::rig`): four rigid groups (kidney low and high side, headlamp subroles
 * 1 and 2) of centre and half extent, then the hood (hinge along, front along, lateral low, lateral high, top, axis
 * code), then the front fenders' rear edge along and the doors' rear edge along (NaN for none), all in the field's fine
 * cells. Out: `CRASH_RIG_OUT_FLOATS` (24 vec4s). Held against the core by
 * `test/ffi-abi.mjs`. */
export const CRASH_RIG_GROUPS = 4
export const CRASH_RIG_GROUP_IN = 6
export const CRASH_RIG_IN_FLOATS = CRASH_RIG_GROUPS * CRASH_RIG_GROUP_IN + 8
export const CRASH_RIG_OUT_FLOATS = 96

import type { CoreSubset } from './core-abi.d.ts'

type CrashCore = CoreSubset<
  | 'crash_field_impacts_room' | 'crash_field_wheels_room' | 'crash_field_build'
  | 'crash_field_out_ptr' | 'crash_field_dim',
  'crash_field_rig_room' | 'crash_field_rig'
>
function crashCore(): CrashCore | null {
  // `main.ts` registers (and on a new device re-registers) its core with fine-core; read it fresh every build.
  const core = getFineCore() as unknown as Partial<CrashCore> | null
  return core && typeof core.crash_field_build === 'function' && typeof core.crash_field_impacts_room === 'function'
    && typeof core.crash_field_wheels_room === 'function'
    && typeof core.crash_field_out_ptr === 'function' && typeof core.crash_field_dim === 'function' ? core as CrashCore : null
}

export interface CrashBuild {
  /** Texels on each axis. */
  readonly dims: readonly [number, number, number]
  /** Fine cells of the struck mesh from one texel centre to the next. */
  readonly texel: number
  /** `(dx, dy, dz, strain)` half floats, x fastest. A view on the core's memory: valid only until the next core call. */
  readonly view: Uint16Array<ArrayBuffer>
  /** The rig for the `rig` input given (a copy), or null when none was given or the core has no rig. */
  readonly rig: Float32Array<ArrayBuffer> | null
}
/** One build: how many impacts, the grid it made (null when refused) and why it was refused. */
export interface CrashBuildRecord { readonly halfRes: boolean; readonly impacts: number; readonly dims: readonly number[] | null; readonly failed: string | null }
let last: CrashBuildRecord | null = null
/** The settings now and the last build (made under whatever settings held then), for the workbench and checks. */
export const crashFieldStatus = (): { mode: CrashMode; halfRes: boolean; impacts: number; last: CrashBuildRecord | null } =>
  ({ mode: settings.mode, halfRes: settings.halfRes, impacts: last?.impacts ?? 0, last })

/** Builds `state`'s grid in the core. Null when there is nothing to build or the core refused it.
 * Upload `view` before anything else calls the core. `rig` (`CRASH_RIG_IN_FLOATS`, the field's fine
 * cells) asks for the rigid parts, hood and seams read from the same grid. */
export function buildCrashField(state: DeformState, halfRes: boolean, rig?: ArrayLike<number> | null): CrashBuild | null {
  const count = state.impactCount, impacts = state.impacts, size = state.fineSize, per = state.per
  const fail = (why: string) => { last = { halfRes, impacts: count, dims: null, failed: why }; return null }
  if (!count || !impacts || !size || !(per > 0)) return null
  const core = crashCore()
  if (!core) return fail('core.wasm has no crash_field exports')
  const room = core.crash_field_impacts_room(count)
  if (!room) return fail(`${count} impacts is more than the core takes`)
  wasmView(Float32Array, core.memory, room, count * CRASH_IMPACT_FLOATS).set(impacts.subarray(0, count * CRASH_IMPACT_FLOATS))
  // The tyres the crushed skin keeps clear of (none on a vehicle with no carved wheels: only the cabin clamps then).
  const wheelCount = Math.min(state.wheelCount ?? 0, CRASH_MAX_WHEELS), wheels = state.wheels
  const wheelRoom = core.crash_field_wheels_room(wheels ? wheelCount : 0)
  if (!wheelRoom) return fail('the core has no room for the wheels')
  if (wheels && wheelCount) wasmView(Float32Array, core.memory, wheelRoom, wheelCount * CRASH_WHEEL_FLOATS).set(wheels.subarray(0, wheelCount * CRASH_WHEEL_FLOATS))
  const c = state.cabin
  const texels = core.crash_field_build(Math.ceil(size[0] / per), Math.ceil(size[1] / per), Math.ceil(size[2] / per), per,
    c[0], c[1], c[2], c[3], c[4], c[5], Number(halfRes), count, wheels ? wheelCount : 0)
  if (!texels) return fail('the core refused the impacts')
  // The rig reads the field just built; it may grow the memory, so it runs before the field's view is taken.
  let rigOut: Float32Array<ArrayBuffer> | null = null
  if (rig && rig.length === CRASH_RIG_IN_FLOATS && core.crash_field_rig_room && core.crash_field_rig) {
    const at = core.crash_field_rig_room()
    wasmView(Float32Array, core.memory, at, CRASH_RIG_IN_FLOATS).set(rig)
    const ptr = core.crash_field_rig()
    if (ptr) rigOut = wasmView(Float32Array, core.memory, ptr, CRASH_RIG_OUT_FLOATS).slice()
  }
  const dims = [core.crash_field_dim(0), core.crash_field_dim(1), core.crash_field_dim(2)] as const
  // Call the export, then read `memory.buffer` (it moves when the memory grows).
  const out = wasmPtr(core.crash_field_out_ptr())
  const view = new Uint16Array(core.memory.buffer, out, texels * 4)
  last = { halfRes, impacts: count, dims, failed: null }
  return { dims, texel: per * (halfRes ? 2 : 1), view, rig: rigOut }
}

/** The grid a renderer last uploaded for a state (#1147): a copy of the half floats, so the CPU reads exactly what is
 * on screen, a revision behind while a rebuild waits (`CRASH_FIELD_GAP`) just as the picture is. */
export interface CrashGridShown {
  /** `DeformState.revision` the grid was built from. */
  readonly revision: number
  readonly dims: readonly [number, number, number]
  /** Fine cells from one texel centre to the next. */
  readonly texel: number
  /** `(dx, dy, dz, strain)` half floats, x fastest, as uploaded. */
  readonly grid: Uint16Array<ArrayBuffer>
  /** The rig the renderer bound with it (`CRASH_RIG_OUT_FLOATS`), or null for none. */
  readonly rig: Float32Array<ArrayBuffer> | null
}
const shown = new WeakMap<DeformState, CrashGridShown>()
/** The renderer's upload site calls this with each grid it builds, copied before anything else calls the core. It
 * returns the copy, which the renderer hands back to `hideCrashGrid`. */
export function showCrashGrid(state: DeformState, built: CrashBuild): CrashGridShown {
  const g = { revision: state.revision, dims: [built.dims[0], built.dims[1], built.dims[2]] as const, texel: built.texel, grid: built.view.slice(), rig: built.rig }
  shown.set(state, g)
  return g
}
/** The renderer dropped its grid `g` for a state, or the core refused a rebuild of it, unless another renderer
 * (a replacement after a lost device) has shown a newer grid since. */
export function hideCrashGrid(state: DeformState, g: CrashGridShown | null): void {
  if (g && shown.get(state) === g) shown.delete(state)
}
/** The grid drawn for `state`, under the renderer's own rule (`crashActive`): some impacts, and a grid built more than
 * one texel wide. Undefined means the car is currently drawn undeformed. */
export function crashGridShown(state: DeformState | undefined): CrashGridShown | undefined {
  if (!state || !state.impactCount) return undefined
  const g = shown.get(state)
  return g && g.dims[0] > 1 ? g : undefined
}

const halfTable = new Float32Array(1 << 16)
for (let h = 0; h < halfTable.length; h++) {
  const e = (h >> 10) & 31, f = h & 1023, sign = h & 0x8000 ? -1 : 1
  halfTable[h] = e === 0 ? sign * f * 2 ** -24 : e === 31 ? (f ? NaN : sign * Infinity) : sign * (1 + f / 1024) * 2 ** (e - 15)
}
/** The grid's trilinear `(dx, dy, dz, strain)` at a fine-cell point, as the shader's `crashAt` samples it (texel
 * centres at `(i + 0.5) * texel`, clamped to the edge), into `out`. */
export function sampleCrashGrid(g: CrashGridShown, p: ArrayLike<number>, out: Float64Array | number[] = [0, 0, 0, 0]): Float64Array | number[] {
  out[0] = out[1] = out[2] = out[3] = 0
  const [nx, ny, nz] = g.dims
  if (!(nx > 0 && ny > 0 && nz > 0) || !(g.texel > 0) || !Number.isFinite(g.texel) || !finite3(p)) return out
  const qx = Math.min(Math.max(p[0] / g.texel - 0.5, 0), nx - 1), qy = Math.min(Math.max(p[1] / g.texel - 0.5, 0), ny - 1), qz = Math.min(Math.max(p[2] / g.texel - 0.5, 0), nz - 1)
  const x0 = Math.floor(qx), y0 = Math.floor(qy), z0 = Math.floor(qz)
  const x1 = Math.min(x0 + 1, nx - 1), y1 = Math.min(y0 + 1, ny - 1), z1 = Math.min(z0 + 1, nz - 1)
  const fx = qx - x0, fy = qy - y0, fz = qz - z0
  for (let c = 0; c < 8; c++) {
    const w = (c & 1 ? fx : 1 - fx) * (c & 2 ? fy : 1 - fy) * (c & 4 ? fz : 1 - fz)
    if (w === 0) continue
    const k = (((c & 4 ? z1 : z0) * ny + (c & 2 ? y1 : y0)) * nx + (c & 1 ? x1 : x0)) * 4
    for (let a = 0; a < 4; a++) {
      const v = halfTable[g.grid[k + a]]
      if (Number.isFinite(v)) out[a] += w * v
    }
  }
  return out
}

/** Exact fine-cell AABB (`[minX, minY, minZ, maxX, maxY, maxZ]`) of every non-zero displacement texel in a built crash
 * grid, expanded by one texel for trilinear interpolation support. Single owner of field support bounds (#1147). */
export function crashGridActiveBounds(g: CrashGridShown): [number, number, number, number, number, number] | null {
  const [nx, ny, nz] = g.dims, t = g.texel, grid = g.grid
  let x0 = nx, y0 = ny, z0 = nz, x1 = -1, y1 = -1, z1 = -1
  let k = 0
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++, k += 4) {
    if (((grid[k] & 0x7fff) | (grid[k + 1] & 0x7fff) | (grid[k + 2] & 0x7fff)) === 0) continue
    if (x < x0) x0 = x; if (x > x1) x1 = x
    if (y < y0) y0 = y; if (y > y1) y1 = y
    if (z < z0) z0 = z; if (z > z1) z1 = z
  }
  if (x1 < x0) return null
  return [
    Math.max(0, (x0 - 0.5) * t),
    Math.max(0, (y0 - 0.5) * t),
    Math.max(0, (z0 - 0.5) * t),
    (x1 + 1.5) * t,
    (y1 + 1.5) * t,
    (z1 + 1.5) * t,
  ]
}

/** Conservative fine-cell AABB covering all displacement and fold pleats of `s` (reads the shown crash grid directly
 * when uploaded; otherwise bounds impacts plus behind-plane folds conservatively without duplicating radius logic). */
export function crashSupportBox(s: DeformState | undefined): [number, number, number, number, number, number] | null {
  if (!s || !s.impactCount) return null
  const shownGrid = crashGridShown(s)
  if (shownGrid) return crashGridActiveBounds(shownGrid)
  const impacts = s.impacts
  if (!impacts) return null
  const per = s.per > 0 ? s.per : 1
  const maxSpan = s.fineSize ? Math.max(s.fineSize[0], s.fineSize[2]) : 200
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
  const L = CRASH_IMPACT_LANES
  for (let i = 0; i < s.impactCount; i++) {
    const o = i * CRASH_IMPACT_FLOATS
    const sev = impactSeverity(impacts[o + L.closingSpeed], impacts[o + L.impulse])
    // Contact footprint plus behind-plane fold train (crash_field.rs FOLD_TRAIN reaches ~14 body cells behind plane).
    const r = Math.min((2.5 + 10.5 * Math.sqrt(sev)) * per, maxSpan * 0.45) * 1.15 + 14.0 * per
    const px = impacts[o], py = impacts[o + 1], pz = impacts[o + 2]
    if (px - r < x0) x0 = px - r; if (px + r > x1) x1 = px + r
    if (py - r < y0) y0 = py - r; if (py + r > y1) y1 = py + r
    if (pz - r < z0) z0 = pz - r; if (pz + r > z1) z1 = pz + r
  }
  return x1 >= x0 ? [x0, y0, z0, x1, y1, z1] : null
}

/** How the CPU moved its crash points since the page loaded (`test/crash-cpu.mjs`). `dents` stays 0 forever (#1147). */
export const crashCpuCounts = { field: 0, dents: 0 }
const scratch = [0, 0, 0, 0]
/** Where a fine-cell rest point of `state`'s vehicle is drawn, without the hero rig's part rules (wheels, the engine
 * vent): the crash grid on screen when there is one, else rest `p` unchanged (matching every renderer, #1147). */
export function crashPointCpu(state: DeformState | undefined, p: DeformVec3, n: DeformVec3): { pos: [number, number, number]; norm: [number, number, number] } {
  const g = crashGridShown(state)
  if (g) {
    crashCpuCounts.field++
    const d = sampleCrashGrid(g, p, scratch)
    if (finite3(d)) return { pos: [p[0] + d[0], p[1] + d[1], p[2] + d[2]], norm: [n[0], n[1], n[2]] }
  }
  return { pos: [p[0], p[1], p[2]], norm: [n[0], n[1], n[2]] }
}

/** Shared WGSL damage-shading helpers (paint scuff/crease, broken lamps, glass cracks, noise); zero 6-dent vertex math. */
export const CRASH_SHADING_WGSL = /* wgsl */ `
struct DeformResult { pos: vec3f, norm: vec3f, scuff: f32, crease: f32 }
struct DeformPaint { albedo: vec3f, roughBoost: f32, clearcoatKeep: f32 }
fn deformHash(p: vec3f) -> f32 { return fract(sin(dot(p, vec3f(127.1, 311.7, 74.7))) * 43758.5453); }
fn deformNoise(p: vec3f) -> f32 {
  let c = floor(p);
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(deformHash(c), deformHash(c + vec3f(1.0, 0.0, 0.0)), e.x),
        mix(deformHash(c + vec3f(0.0, 1.0, 0.0)), deformHash(c + vec3f(1.0, 1.0, 0.0)), e.x), e.y),
    mix(mix(deformHash(c + vec3f(0.0, 0.0, 1.0)), deformHash(c + vec3f(1.0, 0.0, 1.0)), e.x),
        mix(deformHash(c + vec3f(0.0, 1.0, 1.0)), deformHash(c + vec3f(1.0, 1.0, 1.0)), e.x), e.y),
    e.z,
  );
}
fn deformPaint(albedo: vec3f, scuff: f32, crease: f32, p: vec3f) -> DeformPaint { return deformPaintSeen(albedo, scuff, crease, p, 1.0); }
// At the crushed centre a lamp loses its light. A lamp on the shoulder stays lit.
fn deformLamp(scuff: f32) -> f32 { return smoothstep(0.58, 0.88, scuff); }
// A crushed paint edge lifts in irregular patches driven by crash-field strain; position-invariant over rest space p.
fn deformPaintSeen(albedo: vec3f, scuff: f32, crease: f32, p: vec3f, detail: f32) -> DeformPaint {
  if (scuff <= 0.0 && crease <= 0.0) { return DeformPaint(albedo, 0.0, 1.0); }
  let grain = deformNoise(p * vec3f(2.8, 5.3, 2.2));
  let flake = deformNoise(p * vec3f(1.1, 1.9, 1.1) + vec3f(9.4, 2.5, 0.3));
  let scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35);
  let rubbed = smoothstep(0.10, 0.46, scuff) * scar * detail;
  // Crisp sheet-metal buckle fold contrast: inside high-strain strips expose dark primer & scraped bare steel;
  // across the wider fold crease craze roughness and strip factory clearcoat without staining paint outside contact.
  let foldCrease = smoothstep(0.32, 0.84, crease) * detail;
  let scratchLine = smoothstep(0.54, 0.82, deformNoise(p * vec3f(7.5, 1.8, 7.5) + vec3f(2.1, 0.4, 5.8))) * foldCrease;
  let steel = max(smoothstep(0.52, 0.76, grain) * smoothstep(0.24, 0.66, scuff), scratchLine * 0.92);
  let primer = mix(vec3f(0.14, 0.13, 0.12), albedo, 0.14);
  let bareSteel = vec3f(0.46, 0.48, 0.52);
  let colour = mix(albedo, mix(primer, bareSteel, steel), rubbed);
  // A crushed coat crazes on both flanks; bare-steel scratches stay subtly metallic while primer/creases turn matte.
  let crazed = smoothstep(0.10, 0.65, scuff) * (0.50 + 0.50 * crease);
  let rough = min(0.92, scuff * 0.02 + crazed * 0.54 + rubbed * 0.62 - scratchLine * rubbed * 0.24);
  return DeformPaint(colour, max(0.0, rough), (1.0 - crazed * 0.88) * (1.0 - rubbed * 0.98) * (1.0 - foldCrease * 0.55));
}
// p is window-local, relative to the impact center, in the same fine cells as scuff.
fn deformGlass(crack: f32, scuff: f32, p: vec3f) -> f32 {
  if (crack <= 0.0 || scuff <= 0.0) { return 0.0; }
  let radial = length(p);
  let angle = atan2(p.y + p.z * 0.37, p.x + 0.0001);
  let jag = (deformNoise(p * 0.45 + vec3f(2.3, 5.1, 1.7)) - 0.5) * 0.55;
  let spokes = 1.0 - smoothstep(0.015, 0.095, abs(sin(angle * 7.0 + jag + sin(radial * 0.55) * 0.22)));
  let sector = floor((angle + 3.14159) * 2.23);
  let ringShift = deformHash(vec3f(sector, 1.0, 4.0)) * 3.14;
  let rings = 1.0 - smoothstep(0.02, 0.12, abs(sin(radial * 1.45 + ringShift + sin(angle * 5.0) * 0.35)));
  return clamp(crack, 0.0, 1.0) * clamp(scuff, 0.0, 1.0) * clamp(max(spokes, rings * 0.72) + crack * 0.12, 0.0, 1.0);
}
`
