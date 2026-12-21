// Single-owner canonical sculpted-car damage mapping with zero Rust ABI churn (#2166).
// Consumed by Wave 0–3 Track B systems (living continuity, husk-street/sculpted-car-runtime,
// crash-field vertex crumple, detached panel bodies, and glass shatter/cracking).
// Strictly vehicle-agnostic and zero DOM/WebGPU dependencies (runs identically in Node, workers, and browser).
import { FINE_LOOK_PER, HERO_ALL_PARTS } from './hero-limits.mjs'
import {
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  sculptedPaneZone,
  type SculptedTierKind,
} from './sculpted-car-decode.ts'
import {
  getSculptedCarManifest,
  sculptedCarFit,
  type SculptedCarFit,
  type SculptedCarManifest,
  type Vec3,
} from './sculpted-car-manifest.ts'
import type { SkinClip } from './told.ts'
import { detachedPanelsPartMask, PANEL_PART_MASKS } from './vehicle-damage.ts'

/** Authoritative breakaway panel count in `engine/core/src/bodies/living/vehicle.rs`. */
export const SCULPTED_PANEL_COUNT = 6

/** Authoritative `SKIN_CLIP` cutKind emitted by `living/mod.rs:1271` (`spawn_detached_part`). */
export const SCULPTED_DETACHED_BODY_CUT_KIND = 5

/** Authoritative `vehicle.rs` panel indices (`0..5`, matching `LIVING_DAMAGE_LANES.panelHealth` & `detachedPanels`). */
export const SCULPTED_PANEL_INDEX = Object.freeze({
  FRONT_BUMPER: 0,
  REAR_BUMPER: 1,
  HOOD: 2,
  TAILGATE: 3,
  DOOR_L: 4,
  DOOR_R: 5,
} as const)

export type SculptedPanelIndex = 0 | 1 | 2 | 3 | 4 | 5
export type SculptedPanelName = 'frontBumper' | 'rearBumper' | 'hood' | 'tailgate' | 'doorL' | 'doorR'

/** Metadata binding one authoritative `vehicle.rs` breakaway panel to its physical detached body (`living/mod.rs:1271`). */
export interface SculptedDetachedBodyBinding {
  /** `SKIN_CLIP.cutKind` (`5 = SKIN_CUT_BREAKAWAY_PANEL`). */
  readonly skinCutKind: 5
  /** `SKIN_CLIP.params[0]` panel slot index (`0..5`). */
  readonly paramPanelIndex: SculptedPanelIndex
  /** `SKIN_CLIP.params[1]` flag on the detached physical rigid-body child (`0`). */
  readonly childRemoveFlag: 0
  /** `SKIN_CLIP.params[1]` flag on the parent vehicle self-clip (`1`). */
  readonly parentRemoveFlag: 1
  /** Detached panels collide physically (`passing = false`) and remain resting on sleep (`persist_sleep = true`). */
  readonly passing: false
  readonly persistSleep: true
}

/** Canonical mapping from one authoritative `vehicle.rs` panel slot (`0..5`) to sculpted `partId`s, rig bones, and detached body metadata. */
export interface SculptedPanelSpec {
  readonly index: SculptedPanelIndex
  readonly name: SculptedPanelName
  /** Bit in authoritative `vehicle.rs` `detached_panels` u8 (`1 << index`). */
  readonly panelBit: number
  /** Sculpted `SCULPTED_PART_ID` values hidden on the parent mesh when detached (matches `PANEL_PART_MASKS[index]`). */
  readonly partIds: readonly number[]
  /** Combined 32-bit `partMask` bitset for `partIds`. */
  readonly partMask: number
  /** Primary frozen 28-bone rig index (`20..23` for body panels, `1..2` for doors). */
  readonly primaryBone: number
  /** All frozen 28-bone rig indices bound to or following this panel (`24` grille follows `frontBumper`; `25` aux follows `tailgate`). */
  readonly boneIndices: readonly number[]
  /** Matches `vehicle.rs` fragility multiplier (`1.25` bumpers, `0.95` hood/tailgate, `0.85` doors). */
  readonly fragility: number
  /** Physical detached rigid-body binding metadata (`living/mod.rs:1271` `spawn_detached_part`). */
  readonly detachedBody: SculptedDetachedBodyBinding
}

function makeDetachedBinding(index: SculptedPanelIndex): SculptedDetachedBodyBinding {
  return Object.freeze({
    skinCutKind: SCULPTED_DETACHED_BODY_CUT_KIND,
    paramPanelIndex: index,
    childRemoveFlag: 0,
    parentRemoveFlag: 1,
    passing: false,
    persistSleep: true,
  })
}

/**
 * The 6 authoritative `vehicle.rs` breakaway panels mapped to sculpted-car `partId` sets,
 * frozen 28-bone rig indices (`20..25`, `1..2`), and `living/mod.rs:1271` detached physical body bindings.
 * Zero Rust ABI additions: fenders (`14/15`) and grille deform in place via `crash_field.rs`, and
 * `Grille_FRONT` (bone 24, `partId = FRONT_BUMPER`) follows `frontBumper` (`0`) nose damage/detachment.
 */
export const SCULPTED_PANELS: readonly [
  SculptedPanelSpec,
  SculptedPanelSpec,
  SculptedPanelSpec,
  SculptedPanelSpec,
  SculptedPanelSpec,
  SculptedPanelSpec,
] = Object.freeze([
  Object.freeze({
    index: 0,
    name: 'frontBumper',
    panelBit: 1 << 0,
    partIds: Object.freeze([SCULPTED_PART_ID.FRONT_BUMPER]),
    partMask: PANEL_PART_MASKS[0],
    primaryBone: SCULPTED_BONE.PANEL_FRONT_BUMPER,
    boneIndices: Object.freeze([SCULPTED_BONE.PANEL_FRONT_BUMPER, SCULPTED_BONE.PANEL_GRILLE_FRONT]),
    fragility: 1.25,
    detachedBody: makeDetachedBinding(0),
  }),
  Object.freeze({
    index: 1,
    name: 'rearBumper',
    panelBit: 1 << 1,
    partIds: Object.freeze([SCULPTED_PART_ID.REAR_BUMPER]),
    partMask: PANEL_PART_MASKS[1],
    primaryBone: SCULPTED_BONE.PANEL_REAR_BUMPER,
    boneIndices: Object.freeze([SCULPTED_BONE.PANEL_REAR_BUMPER]),
    fragility: 1.25,
    detachedBody: makeDetachedBinding(1),
  }),
  Object.freeze({
    index: 2,
    name: 'hood',
    panelBit: 1 << 2,
    partIds: Object.freeze([SCULPTED_PART_ID.HOOD]),
    partMask: PANEL_PART_MASKS[2],
    primaryBone: SCULPTED_BONE.PANEL_HOOD,
    boneIndices: Object.freeze([SCULPTED_BONE.PANEL_HOOD]),
    fragility: 0.95,
    detachedBody: makeDetachedBinding(2),
  }),
  Object.freeze({
    index: 3,
    name: 'tailgate',
    panelBit: 1 << 3,
    partIds: Object.freeze([SCULPTED_PART_ID.TAILGATE]),
    partMask: PANEL_PART_MASKS[3],
    primaryBone: SCULPTED_BONE.PANEL_TAILGATE,
    boneIndices: Object.freeze([SCULPTED_BONE.PANEL_TAILGATE, SCULPTED_BONE.PANEL_AUX]),
    fragility: 0.95,
    detachedBody: makeDetachedBinding(3),
  }),
  Object.freeze({
    index: 4,
    name: 'doorL',
    panelBit: 1 << 4,
    partIds: Object.freeze([SCULPTED_PART_ID.DOOR_FL, SCULPTED_PART_ID.DOOR_RL]),
    partMask: PANEL_PART_MASKS[4],
    primaryBone: SCULPTED_BONE.DOOR_FL,
    boneIndices: Object.freeze([SCULPTED_BONE.DOOR_FL]),
    fragility: 0.85,
    detachedBody: makeDetachedBinding(4),
  }),
  Object.freeze({
    index: 5,
    name: 'doorR',
    panelBit: 1 << 5,
    partIds: Object.freeze([SCULPTED_PART_ID.DOOR_FR, SCULPTED_PART_ID.DOOR_RR]),
    partMask: PANEL_PART_MASKS[5],
    primaryBone: SCULPTED_BONE.DOOR_FR,
    boneIndices: Object.freeze([SCULPTED_BONE.DOOR_FR]),
    fragility: 0.85,
    detachedBody: makeDetachedBinding(5),
  }),
])

/** Exterior parts that deform in place via `crash_field.rs` without adding Rust ABI panel slots. */
export interface SculptedInPlacePartSpec {
  readonly name: 'fenderFL' | 'fenderFR' | 'grilleFront' | 'panelAux'
  readonly partId: number
  readonly bone: number
  readonly deformInPlace: true
  /** Authoritative panel slot (`0..5`) whose detachment/nose damage this part follows, or `null` if body-attached only. */
  readonly followsPanel: SculptedPanelIndex | null
}

export const SCULPTED_IN_PLACE_PARTS = Object.freeze({
  FENDER_FL: Object.freeze<SculptedInPlacePartSpec>({
    name: 'fenderFL',
    partId: SCULPTED_PART_ID.FENDER_FL,
    bone: SCULPTED_BONE.BODY,
    deformInPlace: true,
    followsPanel: null,
  }),
  FENDER_FR: Object.freeze<SculptedInPlacePartSpec>({
    name: 'fenderFR',
    partId: SCULPTED_PART_ID.FENDER_FR,
    bone: SCULPTED_BONE.BODY,
    deformInPlace: true,
    followsPanel: null,
  }),
  GRILLE_FRONT: Object.freeze<SculptedInPlacePartSpec>({
    name: 'grilleFront',
    partId: SCULPTED_PART_ID.FRONT_BUMPER,
    bone: SCULPTED_BONE.PANEL_GRILLE_FRONT,
    deformInPlace: true,
    followsPanel: SCULPTED_PANEL_INDEX.FRONT_BUMPER,
  }),
  PANEL_AUX: Object.freeze<SculptedInPlacePartSpec>({
    name: 'panelAux',
    partId: SCULPTED_PART_ID.TAILGATE,
    bone: SCULPTED_BONE.PANEL_AUX,
    deformInPlace: true,
    followsPanel: SCULPTED_PANEL_INDEX.TAILGATE,
  }),
})

/** Canonical 4-corner wheel detachment mapping (sculpted corner bits `0: FL, 1: FR, 2: RL, 3: RR` -> `TIRE_*`/`WHEEL_*` partIds while preserving `HUB_*` rotors/calipers). */
export interface SculptedWheelCornerSpec {
  readonly corner: 0 | 1 | 2 | 3
  readonly name: 'FL' | 'FR' | 'RL' | 'RR'
  readonly wheelBit: number
  readonly tirePartId: number
  readonly wheelPartId: number
  /** Non-detachable hub hardware (`32..35`, outside 32-bit `partMask` so calipers & rotors stay mounted). */
  readonly hubPartId: number
  readonly partMask: number
  readonly fixedBone: number
  readonly rollBone: number
  readonly rotorBone: number
}

export const SCULPTED_WHEELS: readonly [
  SculptedWheelCornerSpec,
  SculptedWheelCornerSpec,
  SculptedWheelCornerSpec,
  SculptedWheelCornerSpec,
] = Object.freeze([
  Object.freeze({
    corner: 0,
    name: 'FL',
    wheelBit: 1 << 0,
    tirePartId: SCULPTED_PART_ID.TIRE_FL,
    wheelPartId: SCULPTED_PART_ID.WHEEL_FL,
    hubPartId: SCULPTED_PART_ID.HUB_FL,
    partMask: ((1 << SCULPTED_PART_ID.TIRE_FL) | (1 << SCULPTED_PART_ID.WHEEL_FL)) >>> 0,
    fixedBone: SCULPTED_BONE.WHEEL_FL,
    rollBone: SCULPTED_BONE.WHEEL_FL_ROLL,
    rotorBone: SCULPTED_BONE.ROTOR_FL,
  }),
  Object.freeze({
    corner: 1,
    name: 'FR',
    wheelBit: 1 << 1,
    tirePartId: SCULPTED_PART_ID.TIRE_FR,
    wheelPartId: SCULPTED_PART_ID.WHEEL_FR,
    hubPartId: SCULPTED_PART_ID.HUB_FR,
    partMask: ((1 << SCULPTED_PART_ID.TIRE_FR) | (1 << SCULPTED_PART_ID.WHEEL_FR)) >>> 0,
    fixedBone: SCULPTED_BONE.WHEEL_FR,
    rollBone: SCULPTED_BONE.WHEEL_FR_ROLL,
    rotorBone: SCULPTED_BONE.ROTOR_FR,
  }),
  Object.freeze({
    corner: 2,
    name: 'RL',
    wheelBit: 1 << 2,
    tirePartId: SCULPTED_PART_ID.TIRE_RL,
    wheelPartId: SCULPTED_PART_ID.WHEEL_RL,
    hubPartId: SCULPTED_PART_ID.HUB_RL,
    partMask: ((1 << SCULPTED_PART_ID.TIRE_RL) | (1 << SCULPTED_PART_ID.WHEEL_RL)) >>> 0,
    fixedBone: SCULPTED_BONE.WHEEL_RL,
    rollBone: SCULPTED_BONE.WHEEL_RL_ROLL,
    rotorBone: SCULPTED_BONE.ROTOR_RL,
  }),
  Object.freeze({
    corner: 3,
    name: 'RR',
    wheelBit: 1 << 3,
    tirePartId: SCULPTED_PART_ID.TIRE_RR,
    wheelPartId: SCULPTED_PART_ID.WHEEL_RR,
    hubPartId: SCULPTED_PART_ID.HUB_RR,
    partMask: ((1 << SCULPTED_PART_ID.TIRE_RR) | (1 << SCULPTED_PART_ID.WHEEL_RR)) >>> 0,
    fixedBone: SCULPTED_BONE.WHEEL_RR,
    rollBone: SCULPTED_BONE.WHEEL_RR_ROLL,
    rotorBone: SCULPTED_BONE.ROTOR_RR,
  }),
])

/**
 * Maps authoritative `vehicle.rs` `detached_wheels` foot-index bits (`1 << footIndex`, which may be front-first
 * or rear-first depending on the vehicle's `motor.feet` layout) into canonical sculpted corner bits
 * (`0: FL, 1: FR, 2: RL, 3: RR`), zero allocations. Falls back to identity when `feet` has fewer than 4 entries.
 */
export function detachedWheelCornersFromFeet(
  detachedFootBits: number,
  feet: readonly { readonly at: readonly [number, number, number] }[] | undefined,
  front = 0,
): number {
  const bits = detachedFootBits & 0x0f
  if (bits === 0) return 0
  if (!feet || feet.length < 4) return bits
  const f = front & 3
  let minAlong = Infinity
  let maxAlong = -Infinity
  let minRight = Infinity
  let maxRight = -Infinity
  for (let i = 0; i < 4; i++) {
    const p = feet[i].at
    const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
    const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
    if (along < minAlong) minAlong = along
    if (along > maxAlong) maxAlong = along
    if (right < minRight) minRight = right
    if (right > maxRight) maxRight = right
  }
  const midAlong = (minAlong + maxAlong) * 0.5
  const midRight = (minRight + maxRight) * 0.5
  let corners = 0
  for (let i = 0; i < 4; i++) {
    if ((bits & (1 << i)) === 0) continue
    const p = feet[i].at
    const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
    const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
    const corner = (along >= midAlong ? 0 : 2) + (right >= midRight ? 1 : 0)
    corners |= 1 << corner
  }
  return corners & 0x0f
}

/** Returns the combined 32-bit `TIRE_* | WHEEL_*` mask for canonical sculpted corner bits (`0: FL, 1: FR, 2: RL, 3: RR`), leaving `HUB_*` untouched. */
export function detachedWheelsPartMask(detachedWheelCorners: number): number {
  let mask = 0
  const bits = detachedWheelCorners >>> 0
  for (let i = 0; i < SCULPTED_WHEELS.length; i++) {
    if ((bits & SCULPTED_WHEELS[i].wheelBit) !== 0) mask |= SCULPTED_WHEELS[i].partMask
  }
  return mask >>> 0
}

/** Returns the canonical panel spec for authoritative `vehicle.rs` panel index `0..5`, or `null` if out of range. */
export function sculptedPanelSpec(panelIndex: number): SculptedPanelSpec | null {
  if (!Number.isInteger(panelIndex) || panelIndex < 0 || panelIndex >= SCULPTED_PANELS.length) return null
  return SCULPTED_PANELS[panelIndex]
}

/** Returns the authoritative breakaway panel spec owning `partId`, or `null` for non-breakaway parts. */
export function sculptedPanelForPartId(partId: number): SculptedPanelSpec | null {
  for (let i = 0; i < SCULPTED_PANELS.length; i++) {
    if (SCULPTED_PANELS[i].partIds.includes(partId)) return SCULPTED_PANELS[i]
  }
  return null
}

/** Returns the authoritative breakaway panel spec bound to frozen 28-bone index `boneIndex`, or `null`. */
export function sculptedPanelForBone(boneIndex: number): SculptedPanelSpec | null {
  for (let i = 0; i < SCULPTED_PANELS.length; i++) {
    if (SCULPTED_PANELS[i].boneIndices.includes(boneIndex)) return SCULPTED_PANELS[i]
  }
  return null
}

export interface ParsedDetachedPanelClip {
  readonly panel: SculptedPanelSpec
  /** `'parent'` hides the detached panel on the car mesh (`params[1] >= 0.5`); `'child'` binds the physical rigid body (`params[1] < 0.5`). */
  readonly role: 'parent' | 'child'
  readonly bodyId: number
  readonly parentId: number
}

/** Decodes one `living/mod.rs:1271` breakaway-panel `SKIN_CLIP` record (`cutKind === 5`), or `null` if not a valid panel clip. */
export function parseDetachedPanelSkinClip(
  clip: Pick<SkinClip, 'childId' | 'parentId' | 'cutKind' | 'params'>,
): ParsedDetachedPanelClip | null {
  if (clip.cutKind !== SCULPTED_DETACHED_BODY_CUT_KIND) return null
  const panel = sculptedPanelSpec(Math.round(clip.params[0]))
  if (!panel) return null
  const isParent = clip.childId === clip.parentId && clip.params[1] >= 0.5
  const isChild = clip.childId !== clip.parentId && clip.params[1] < 0.5
  if (!isParent && !isChild) return null
  return {
    panel,
    role: isParent ? 'parent' : 'child',
    bodyId: clip.childId,
    parentId: clip.parentId,
  }
}

// ── 6 Sculpted Glass Panes -> 4 Durable `DeformState.glassCrack` Zones ──────

/** Durable `glassCrack[zone]` severity threshold at which a window shatters and hides its pane ranges (matches `damage.ts` / `skin.ts`). */
export const SCULPTED_GLASS_SHATTER_THRESHOLD = 0.72

/** Durable 4-zone glass damage indices matching `DeformState.glassCrack` and `VehicleDamageSnapshot.glassCrack`. */
export const SCULPTED_GLASS_ZONE = Object.freeze({
  FRONT: 0,
  REAR: 1,
  LEFT: 2,
  RIGHT: 3,
} as const)

export type SculptedGlassZone = 0 | 1 | 2 | 3
export type SculptedGlassZoneName = 'front' | 'rear' | 'left' | 'right'
/** Automotive glazing construction: laminated (front windscreen, holds with hole + crack web) vs tempered (side/rear, shatters whole pane). */
export type VehicleGlassType = 'laminated' | 'tempered'

export interface SculptedGlassPaneSpec {
  readonly name: 'Windshield' | 'Backlight' | 'Door_FL' | 'Door_FR' | 'Quarter_L' | 'Quarter_R'
  readonly paneId: number
  readonly zone: SculptedGlassZone
  readonly zoneName: SculptedGlassZoneName
  /** Automotive glazing type (`'laminated'` for front windscreen; `'tempered'` for side & rear glass). */
  readonly glassType: VehicleGlassType
  /** Part ID physically carrying this glass pane (`GLASS_FIXED` for fixed body glass, `DOOR_FL`/`DOOR_FR` for door glass). */
  readonly ownerPartId: number
  /** Authoritative panel index if mounted on a detachable door (`4` for `Door_FL`, `5` for `Door_FR`), else `null`. */
  readonly ownerPanel: SculptedPanelIndex | null
}

/**
 * The 6 canonical sculpted glass panes mapped onto the 4 durable `DeformState.glassCrack` zones:
 * - `0: front` -> `Windshield` (laminated)
 * - `1: rear`  -> `Backlight` (tempered)
 * - `2: left`  -> `Door_FL` + `Quarter_L` (tempered)
 * - `3: right` -> `Door_FR` + `Quarter_R` (tempered)
 */
export const SCULPTED_GLASS_PANES: readonly [
  SculptedGlassPaneSpec,
  SculptedGlassPaneSpec,
  SculptedGlassPaneSpec,
  SculptedGlassPaneSpec,
  SculptedGlassPaneSpec,
  SculptedGlassPaneSpec,
] = Object.freeze([
  Object.freeze({
    name: 'Windshield',
    paneId: SCULPTED_PANE_ID.WINDSHIELD,
    zone: SCULPTED_GLASS_ZONE.FRONT,
    zoneName: 'front',
    glassType: 'laminated',
    ownerPartId: SCULPTED_PART_ID.GLASS_FIXED,
    ownerPanel: null,
  }),
  Object.freeze({
    name: 'Backlight',
    paneId: SCULPTED_PANE_ID.BACKLIGHT,
    zone: SCULPTED_GLASS_ZONE.REAR,
    zoneName: 'rear',
    glassType: 'tempered',
    ownerPartId: SCULPTED_PART_ID.GLASS_FIXED,
    ownerPanel: null,
  }),
  Object.freeze({
    name: 'Door_FL',
    paneId: SCULPTED_PANE_ID.DOOR_FL,
    zone: SCULPTED_GLASS_ZONE.LEFT,
    zoneName: 'left',
    glassType: 'tempered',
    ownerPartId: SCULPTED_PART_ID.DOOR_FL,
    ownerPanel: SCULPTED_PANEL_INDEX.DOOR_L,
  }),
  Object.freeze({
    name: 'Door_FR',
    paneId: SCULPTED_PANE_ID.DOOR_FR,
    zone: SCULPTED_GLASS_ZONE.RIGHT,
    zoneName: 'right',
    glassType: 'tempered',
    ownerPartId: SCULPTED_PART_ID.DOOR_FR,
    ownerPanel: SCULPTED_PANEL_INDEX.DOOR_R,
  }),
  Object.freeze({
    name: 'Quarter_L',
    paneId: SCULPTED_PANE_ID.QUARTER_L,
    zone: SCULPTED_GLASS_ZONE.LEFT,
    zoneName: 'left',
    glassType: 'tempered',
    ownerPartId: SCULPTED_PART_ID.GLASS_FIXED,
    ownerPanel: null,
  }),
  Object.freeze({
    name: 'Quarter_R',
    paneId: SCULPTED_PANE_ID.QUARTER_R,
    zone: SCULPTED_GLASS_ZONE.RIGHT,
    zoneName: 'right',
    glassType: 'tempered',
    ownerPartId: SCULPTED_PART_ID.GLASS_FIXED,
    ownerPanel: null,
  }),
])

/** Reverse lookup from durable glass zone (`0..3`) to its canonical sculpted glass pane specs. */
export const SCULPTED_GLASS_ZONE_PANES: readonly [
  readonly SculptedGlassPaneSpec[],
  readonly SculptedGlassPaneSpec[],
  readonly SculptedGlassPaneSpec[],
  readonly SculptedGlassPaneSpec[],
] = Object.freeze([
  Object.freeze([SCULPTED_GLASS_PANES[0]]),
  Object.freeze([SCULPTED_GLASS_PANES[1]]),
  Object.freeze([SCULPTED_GLASS_PANES[2], SCULPTED_GLASS_PANES[4]]),
  Object.freeze([SCULPTED_GLASS_PANES[3], SCULPTED_GLASS_PANES[5]]),
])

/** Maps any `SCULPTED_PANE_ID` (including optional rear door/sunroof panes) to durable glass zone `0..3`, or `-1`. */
export function sculptedGlassZoneForPane(paneId: number): SculptedGlassZone | -1 {
  const z = sculptedPaneZone(paneId)
  return z >= 0 && z <= 3 ? (z as SculptedGlassZone) : -1
}

/** Returns the canonical sculpted glass panes belonging to durable glass zone `0..3`. */
export function sculptedPanesForZone(zone: SculptedGlassZone): readonly SculptedGlassPaneSpec[] {
  return SCULPTED_GLASS_ZONE_PANES[zone]
}

/** Derives the 4-bit shattered glass zone bitmask (`0..0xf`) from `glassCrack` severities (`>= 0.72`) plus any already-shattered zones. */
export function shatteredGlassMaskFromCracks(
  glassCrack: ArrayLike<number> | null | undefined,
  existingShattered = 0,
): number {
  let bits = existingShattered & 0x0f
  if (glassCrack) {
    for (let z = 0; z < 4; z++) {
      const v = glassCrack[z]
      if (typeof v === 'number' && Number.isFinite(v) && v >= SCULPTED_GLASS_SHATTER_THRESHOLD) {
        bits |= 1 << z
      }
    }
  }
  return bits & 0x0f
}

// ── Exact GLB-Meter <-> Fine-Cell Crash-Field Transform ─────────────────────

const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0])

export type SculptedScaleFitInput =
  | number
  | Pick<SculptedCarFit, 'fit'>
  | Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters'>

function assertFiniteVec3(v: Vec3, label: string): void {
  if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
    throw new RangeError(`${label} must contain finite coordinates`)
  }
}

function assertPositiveVec3(v: Vec3, label: string): void {
  assertFiniteVec3(v, label)
  if (!(v[0] > 0 && v[1] > 0 && v[2] > 0)) {
    throw new RangeError(`${label} dimensions must be positive`)
  }
}

/** Resolves a dimensionless manifest `scaleFit` (number, `SculptedCarFit`, or manifest length pair) into exact cell conversion scales. */
export function resolveSculptedScaleFit(scaleFit: SculptedScaleFitInput): SculptedCarFit {
  const fit = typeof scaleFit === 'number'
    ? scaleFit
    : 'fit' in scaleFit
      ? scaleFit.fit
      : sculptedCarFit(scaleFit).fit
  if (!Number.isFinite(fit) || !(fit > 0)) {
    throw new RangeError(`scaleFit must be a finite positive number (got ${String(fit)})`)
  }
  return {
    fit,
    cellsPerMeter: 10 * fit,
    fineCellsPerMeter: 40 * fit,
  }
}

/**
 * Converts a point in authored GLB meters (`+x` forward, `+y` up from tyre bottom `y = 0`, `+z` right,
 * origin at box bottom-center) into fine-cell `crash_field.rs` / `DeformState` coordinates
 * (`[0..coarseSize[0]*per, 0..coarseSize[1]*per, 0..coarseSize[2]*per]` when `low = [0, 0, 0]`).
 * Matches `huskModelMatrix` (`husk-car.ts`) + `fillSculptedRig` (`sculpted-car-rig.ts`) identically.
 */
export function glbMetersToCrashFineCell(
  pointMeters: Vec3,
  scaleFit: SculptedScaleFitInput,
  coarseSize: Vec3,
  per: number = FINE_LOOK_PER,
  low: Vec3 = ZERO_VEC3,
): [number, number, number] {
  assertFiniteVec3(pointMeters, 'pointMeters')
  assertPositiveVec3(coarseSize, 'coarseSize')
  assertFiniteVec3(low, 'low')
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`per must be a finite positive number (got ${String(per)})`)
  }
  const { cellsPerMeter } = resolveSculptedScaleFit(scaleFit)
  return [
    (coarseSize[0] * 0.5 + pointMeters[0] * cellsPerMeter - low[0]) * per,
    (pointMeters[1] * cellsPerMeter - low[1]) * per,
    (coarseSize[2] * 0.5 + pointMeters[2] * cellsPerMeter - low[2]) * per,
  ]
}

/**
 * Exact inverse of `glbMetersToCrashFineCell`: converts a fine-cell `crash_field.rs` / `DeformState`
 * coordinate back into authored GLB meters (`+x` forward, `+y` up from tyre bottom, `+z` right).
 */
export function crashFineCellToGlbMeters(
  fineCell: Vec3,
  scaleFit: SculptedScaleFitInput,
  coarseSize: Vec3,
  per: number = FINE_LOOK_PER,
  low: Vec3 = ZERO_VEC3,
): [number, number, number] {
  assertFiniteVec3(fineCell, 'fineCell')
  assertPositiveVec3(coarseSize, 'coarseSize')
  assertFiniteVec3(low, 'low')
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`per must be a finite positive number (got ${String(per)})`)
  }
  const { cellsPerMeter } = resolveSculptedScaleFit(scaleFit)
  const invPer = 1 / per
  const invCpm = 1 / cellsPerMeter
  return [
    (fineCell[0] * invPer + low[0] - coarseSize[0] * 0.5) * invCpm,
    (fineCell[1] * invPer + low[1]) * invCpm,
    (fineCell[2] * invPer + low[2] - coarseSize[2] * 0.5) * invCpm,
  ]
}

/** Converts a displacement vector in authored GLB meters into fine-cell crash-field units. */
export function glbMetersDeltaToCrashFineCell(
  deltaMeters: Vec3,
  scaleFit: SculptedScaleFitInput,
  per: number = FINE_LOOK_PER,
): [number, number, number] {
  assertFiniteVec3(deltaMeters, 'deltaMeters')
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`per must be a finite positive number (got ${String(per)})`)
  }
  const scale = resolveSculptedScaleFit(scaleFit).cellsPerMeter * per
  return [deltaMeters[0] * scale, deltaMeters[1] * scale, deltaMeters[2] * scale]
}

/** Converts a fine-cell crash-field displacement vector (`crash_field.rs` output) back into authored GLB meters. */
export function crashFineDeltaToGlbMeters(
  deltaFine: Vec3,
  scaleFit: SculptedScaleFitInput,
  per: number = FINE_LOOK_PER,
): [number, number, number] {
  assertFiniteVec3(deltaFine, 'deltaFine')
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`per must be a finite positive number (got ${String(per)})`)
  }
  const invScale = 1 / (resolveSculptedScaleFit(scaleFit).cellsPerMeter * per)
  return [deltaFine[0] * invScale, deltaFine[1] * invScale, deltaFine[2] * invScale]
}

/**
 * Resolves the fine crash-field rest box (`size`, `per`, `low`) for a sculpted vehicle when `looks: []`,
 * using `coarseMesh` if set, else `coarseSize * FINE_LOOK_PER`, falling back to manifest length when `coarseSize` is degenerate.
 */
export function sculptedCrashRestBox(
  coarseSize: readonly [number, number, number],
  coarseMesh?: { readonly size: readonly [number, number, number]; readonly per: number; readonly low: readonly [number, number, number] },
  modelId?: string,
): { readonly size: [number, number, number]; readonly per: number; readonly low: [number, number, number] } {
  if (
    coarseMesh &&
    coarseMesh.per > 0 &&
    coarseMesh.size[0] > 0 &&
    coarseMesh.size[1] > 0 &&
    coarseMesh.size[2] > 0
  ) {
    return {
      size: [coarseMesh.size[0], coarseMesh.size[1], coarseMesh.size[2]],
      per: coarseMesh.per,
      low: [coarseMesh.low[0], coarseMesh.low[1], coarseMesh.low[2]],
    }
  }
  const manifest = modelId ? getSculptedCarManifest(modelId) : null
  const sx = coarseSize[0] > 0 ? coarseSize[0] : (manifest ? Math.max(1, Math.round(manifest.lengthMm / 100)) : 44)
  const sy = coarseSize[1] > 0 ? coarseSize[1] : 14
  const sz = coarseSize[2] > 0 ? coarseSize[2] : 20
  return {
    size: [sx * FINE_LOOK_PER, sy * FINE_LOOK_PER, sz * FINE_LOOK_PER],
    per: FINE_LOOK_PER,
    low: [0, 0, 0],
  }
}

// ── Hidden `partRanges` Filter Helper (LOD-Invariant Across L0–L4) ───────────

export interface SculptedDamageMaskInput {
  /** Base 32-bit visibility partMask (1 = visible, 0 = hidden). Defaults to `HERO_ALL_PARTS` (`0xffffffff`). */
  readonly partMask?: number
  /** 6-bit authoritative `vehicle.rs` detached panels bitmask (`0: frontBumper .. 5: doorR`). */
  readonly detachedPanels?: number
  /** Alias matching `VehicleDamageSnapshot.detached_panels` / `PhysicalVehicleDamage.detached_panels`. */
  readonly detached_panels?: number
  /** 4-bit canonical sculpted detached wheel corner bitmask (`0: FL, 1: FR, 2: RL, 3: RR`; use `detachedWheelCornersFromFeet` for raw `vehicle.rs` foot indices). */
  readonly detachedWheels?: number
  /** Alias matching `VehicleDamageSnapshot.detached_wheels` / `PhysicalVehicleDamage.detached_wheels` (canonical corner bits `0: FL .. 3: RR`). */
  readonly detached_wheels?: number
  /** 4-bit shattered glass zone bitmask (`0: front, 1: rear, 2: left, 3: right`). */
  readonly shatteredGlass?: number
  /** Per-zone glass crack severity `[front, rear, left, right]` in `[0, 1]` (`>= 0.72` shatters that zone). */
  readonly glassCrack?: ArrayLike<number> | null
  /** Single panes shattered by bullets, bit `SCULPTED_PANE_ID` (`DeformState.shatteredPanes`, #2266). */
  readonly shatteredPanes?: number
  /** True when the vehicle is wrecked (hides all glass panes, matching hero wreck semantics). */
  readonly wrecked?: boolean
}

export interface SculptedHiddenMask {
  /** Effective 32-bit visibility partMask (`1` = visible, `0` = hidden), ready for `sculptedVisiblePartRanges`. */
  readonly partMask: number
  /** Effective 32-bit hidden part bitmask (`~partMask >>> 0`; `1` = hidden). */
  readonly hiddenPartMask: number
  /** Effective 4-bit shattered glass zone bitmask (`0..0xf`; `1` = zone shattered & hidden). */
  readonly shatteredGlass: number
  /** Bitmask indexed by `SCULPTED_PANE_ID` (`bit paneId = 1` when that pane is hidden by shatter, wreck, or door detachment). */
  readonly hiddenPaneMask: number
  /** Single panes shattered by bullets, bit `SCULPTED_PANE_ID` (also set in `hiddenPaneMask`; pass to `sculptedVisiblePartRanges`). */
  readonly shatteredPanes: number
  /** True when any panel, wheel, or glass pane is hidden (drives `partRanges` skipping vs fast intact batching). */
  readonly hasHidden: boolean
  /** LOD tier class this mask applies to (`'hero'` L0, `'traffic'` L1, `'coarse'` L2–L4). */
  readonly tierKind: SculptedTierKind
}

const ALL_GLASS_ZONES = 0x0f
const EXTRA_GLASS_PANES: readonly { readonly paneId: number; readonly zone: SculptedGlassZone; readonly ownerPartId: number }[] = Object.freeze([
  { paneId: SCULPTED_PANE_ID.DOOR_RL, zone: SCULPTED_GLASS_ZONE.LEFT, ownerPartId: SCULPTED_PART_ID.DOOR_RL },
  { paneId: SCULPTED_PANE_ID.DOOR_RR, zone: SCULPTED_GLASS_ZONE.RIGHT, ownerPartId: SCULPTED_PART_ID.DOOR_RR },
  { paneId: SCULPTED_PANE_ID.SUNROOF, zone: SCULPTED_GLASS_ZONE.FRONT, ownerPartId: SCULPTED_PART_ID.GLASS_FIXED },
])

export interface MutableSculptedHiddenMask {
  partMask: number
  hiddenPartMask: number
  shatteredGlass: number
  hiddenPaneMask: number
  shatteredPanes: number
  hasHidden: boolean
  tierKind: SculptedTierKind
}

/** Zero-allocation version of `computeSculptedHiddenMask` writing into caller-owned `out` (hot render path). */
export function computeSculptedHiddenMaskInto(
  damage: SculptedDamageMaskInput | null | undefined,
  tierKind: SculptedTierKind,
  out: MutableSculptedHiddenMask,
): SculptedHiddenMask {
  let partMask = (damage?.partMask !== undefined ? damage.partMask : HERO_ALL_PARTS) >>> 0
  const detachedPanels = (((damage?.detachedPanels ?? 0) | (damage?.detached_panels ?? 0)) & 0x3f) >>> 0
  if (detachedPanels !== 0) {
    partMask = (partMask & ~detachedPanelsPartMask(detachedPanels)) >>> 0
  }
  const detachedWheels = (((damage?.detachedWheels ?? 0) | (damage?.detached_wheels ?? 0)) & 0x0f) >>> 0
  if (detachedWheels !== 0) {
    partMask = (partMask & ~detachedWheelsPartMask(detachedWheels)) >>> 0
  }
  if (damage?.wrecked) {
    partMask = (partMask & ~(1 << SCULPTED_PART_ID.GLASS_FIXED)) >>> 0
  }
  const fixedGlassVisible = ((partMask >>> SCULPTED_PART_ID.GLASS_FIXED) & 1) !== 0
  let shatteredGlass = shatteredGlassMaskFromCracks(damage?.glassCrack, damage?.shatteredGlass ?? 0)
  if (!fixedGlassVisible) {
    shatteredGlass = ALL_GLASS_ZONES
  }

  let hiddenPaneMask = 0
  for (let i = 0; i < SCULPTED_GLASS_PANES.length; i++) {
    const p = SCULPTED_GLASS_PANES[i]
    const ownerVisible = ((partMask >>> p.ownerPartId) & 1) !== 0
    const zoneShattered = ((shatteredGlass >>> p.zone) & 1) !== 0
    if (!fixedGlassVisible || !ownerVisible || zoneShattered) {
      hiddenPaneMask |= 1 << p.paneId
    }
  }
  for (let i = 0; i < EXTRA_GLASS_PANES.length; i++) {
    const p = EXTRA_GLASS_PANES[i]
    const ownerVisible = ((partMask >>> p.ownerPartId) & 1) !== 0
    const zoneShattered = ((shatteredGlass >>> p.zone) & 1) !== 0
    if (!fixedGlassVisible || !ownerVisible || zoneShattered) {
      hiddenPaneMask |= 1 << p.paneId
    }
  }

  const shatteredPanes = ((damage?.shatteredPanes ?? 0) & ~1) >>> 0
  hiddenPaneMask |= shatteredPanes

  const hiddenPartMask = (~partMask) >>> 0
  out.partMask = partMask
  out.hiddenPartMask = hiddenPartMask
  out.shatteredGlass = shatteredGlass
  out.hiddenPaneMask = hiddenPaneMask >>> 0
  out.shatteredPanes = shatteredPanes
  out.hasHidden = hiddenPartMask !== 0 || shatteredGlass !== 0 || shatteredPanes !== 0
  out.tierKind = tierKind
  return out
}

/**
 * Computes the canonical LOD-invariant hidden-part & shattered-pane mask for a sculpted car
 * across ALL LOD tiers (`'hero'` L0, `'traffic'` L1, `'coarse'` L2–L4) so detached panels,
 * detached tires/rims (preserving `HUB_*` calipers/rotors), and shattered glass panes stay hidden
 * across every LOD transition and never regrow.
 */
export function computeSculptedHiddenMask(
  damage: SculptedDamageMaskInput | null | undefined,
  tierKind: SculptedTierKind = 'hero',
): SculptedHiddenMask {
  return computeSculptedHiddenMaskInto(damage, tierKind, {
    partMask: HERO_ALL_PARTS >>> 0,
    hiddenPartMask: 0,
    shatteredGlass: 0,
    hiddenPaneMask: 0,
    shatteredPanes: 0,
    hasHidden: false,
    tierKind,
  })
}

/**
 * Returns true ONLY when `id` is actively opted into the sculpted-car renderer (`huskStreet()?.sculptedModels`).
 * Never falls back to manifest registration alone so stock HSK1 builds without `?sculptedCar=<id>` keep exact
 * legacy HSK1 damage behavior (#1151, #2166).
 */
export function isSculptedCarId(
  id: string | undefined,
  activeSculpted?: readonly string[] | null,
): boolean {
  if (!id || !activeSculpted || activeSculpted.length === 0) return false
  return activeSculpted.includes(id)
}
