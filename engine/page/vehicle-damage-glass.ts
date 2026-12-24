// Vehicle-agnostic sculpted-car glass cracking, threshold pane shattering, ceramic-frit border
// retention (the panes themselves are measured in `sculpted-car-measure.ts`), tumbling tempered-glass shard emission, door-pane
// inheritance, and 1st-person cockpit windshield rain-clip sync (#2186, Wave 3.2).
// Zero DOM or WebGPU dependencies at module load (runs identically in Node, workers, and browser).
import {
  projectWindshieldMask,
  type WindshieldMaskPolygon,
} from './cockpit.ts'
import { MAX_BULLET_GLASS_HITS, type BulletGlassSnapshot } from './vehicle-damage.ts'
import type { BulletGlassHitRecord, DeformState } from './crash-field.ts'
import type { Crumbs } from './crumbs.ts'
import type { View } from './march.ts'
import {
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  type SculptedPartRange,
  type SculptedTierKind,
} from './sculpted-car-decode.ts'
import {
  sculptedCarFit,
  type SculptedCarManifest,
  type Vec3,
} from './sculpted-car-manifest.ts'
import {
  sculptedVisiblePartRanges,
  type SculptedVisibleSpan,
} from './sculpted-car-rig.ts'
import {
  computeSculptedHiddenMask,
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  type SculptedGlassPaneSpec,
  type SculptedGlassZone,
  type SculptedHiddenMask,
  type VehicleGlassType,
} from './vehicle-damage-map.ts'
import { deriveGlassTypeFromGeometry, glassTypeForPaneId, type GlassTypeSource, type SculptedPaneBoundsMeters, type SculptedPaneGeometry } from './sculpted-car-measure.ts'
import { VEHICLE_GLASS_CRACK_SPEC } from './vehicle-damage-wgsl.ts'
import { VEHICLE_PBR_GLASS_SPEC } from './vehicle-pbr-glass.ts'

export {
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  VEHICLE_GLASS_CRACK_SPEC,
}
export type { VehicleGlassType }

/** Single-owner shatter severity threshold (`0.72` from `vehicle-damage-map.ts`; `>= 0.72`, including `1.0`, shatters cleanly). */
export const VEHICLE_GLASS_SHATTER_THRESHOLD = SCULPTED_GLASS_SHATTER_THRESHOLD
/** Crack severity no-op epsilon matching `vehicleDamageGlassCrack` in `vehicle-damage-wgsl.ts`. */
export const VEHICLE_GLASS_CRACK_EPS = VEHICLE_GLASS_CRACK_SPEC.crackNoopEps
/** Ceramic-frit optical role code (`m.flags.w == 7.0`) matching `VEHICLE_PBR_GLASS_SPEC.fritOpticalRole`. */
export const VEHICLE_GLASS_FRIT_OPTICAL_ROLE = VEHICLE_PBR_GLASS_SPEC.fritOpticalRole

/**
 * Bullet impact tuning for laminated vs tempered automotive glazing (#2266).
 * - Tempered side/rear glass shatters whole-pane on a single bullet impact (`crack = 1.0`, #2186 shard burst + audio).
 * - Laminated windscreen retains the pane in its PVB interlayer (`crack < 0.72`), opening a crisp bullet hole
 *   and growing the radial + concentric crack web with each additional hit.
 */
export const VEHICLE_BULLET_GLASS_SPEC = Object.freeze({
  /** Initial laminated crack severity after the first bullet hit (`> 0.001`, well below `0.72` shatter threshold). */
  laminatedFirstHitCrack: 0.28,
  /** Incremental laminated crack severity added by each subsequent bullet hit. */
  laminatedPerHitCrack: 0.14,
  /** Maximum bullet-induced laminated crack severity (strictly below `0.72` so bullets never vanish laminated glass). */
  laminatedMaxBulletCrack: 0.68,
  /** Maximum tracked bullet hole records retained per vehicle (ring cap, cleared on repair). */
  maxBulletGlassHits: MAX_BULLET_GLASS_HITS,
  /** Local-space slab expansion (meters) around measured pane AABBs for reliable ray intersection on curved glass. */
  paneHitMarginMeters: 0.06,
  /** Default beltline height fraction (`localY / height`) separating exterior glass from lower body panels when pane geometry is absent. */
  fallbackBeltlineFrac: 0.52,
})

const ALL_GLASS_ZONES = 0x0f
/** Bits of the panes with no crash spec (`Door_RL`, `Door_RR`, `Sunroof`): only bullets shatter them. */
const EXTRA_BULLET_PANE_BITS = ((1 << SCULPTED_PANE_ID.DOOR_RL) | (1 << SCULPTED_PANE_ID.DOOR_RR) | (1 << SCULPTED_PANE_ID.SUNROOF)) >>> 0
/** A bullet-only pane (`Door_RL`, `Door_RR`, `Sunroof`): mounted like the crash panes but with no crash zone of its own. */
export type VehicleExtraGlassPaneSpec = Omit<SculptedGlassPaneSpec, 'name'> & { readonly name: 'Door_RL' | 'Door_RR' | 'Sunroof' }
const EXTRA_BULLET_PANES: readonly VehicleExtraGlassPaneSpec[] = Object.freeze([
  Object.freeze({ name: 'Door_RL', paneId: SCULPTED_PANE_ID.DOOR_RL, zone: SCULPTED_GLASS_ZONE.LEFT, zoneName: 'left', glassType: 'tempered', ownerPartId: SCULPTED_PART_ID.DOOR_RL, ownerPanel: null } as const),
  Object.freeze({ name: 'Door_RR', paneId: SCULPTED_PANE_ID.DOOR_RR, zone: SCULPTED_GLASS_ZONE.RIGHT, zoneName: 'right', glassType: 'tempered', ownerPartId: SCULPTED_PART_ID.DOOR_RR, ownerPanel: null } as const),
  Object.freeze({ name: 'Sunroof', paneId: SCULPTED_PANE_ID.SUNROOF, zone: SCULPTED_GLASS_ZONE.FRONT, zoneName: 'front', glassType: 'tempered', ownerPartId: SCULPTED_PART_ID.GLASS_FIXED, ownerPanel: null } as const),
])
const DEFAULT_CAR_SIZE_CELLS: Vec3 = Object.freeze([44, 14, 19])

/** Frozen tempered-glass shard emission tuning shared across every sculpted vehicle. */
export const VEHICLE_GLASS_SHARD_SPEC = Object.freeze({
  /** Primary tumbling glossy cyan-silver tempered glass shards (linear RGB). */
  shardColor: Object.freeze([0.76, 0.88, 0.94] as const),
  /** Secondary bright crystalline tempered safety-glass dice/frost crumbs (linear RGB). */
  diceColor: Object.freeze([0.88, 0.94, 0.98] as const),
  shardEdgeCells: 0.24,
  diceEdgeCells: 0.13,
  shardLifeSec: 2.4,
  diceLifeSec: 1.6,
  shardFast: 0.62,
  diceFast: 0.78,
  /** Per-pane shard/dice burst counts and fallback spawn radius in 10 cm world cells. */
  byPaneId: Object.freeze({
    [SCULPTED_PANE_ID.WINDSHIELD]: Object.freeze({ shards: 34, dice: 18, radiusCells: 4.8, sfxForce: 0.92 }),
    [SCULPTED_PANE_ID.BACKLIGHT]: Object.freeze({ shards: 28, dice: 14, radiusCells: 4.2, sfxForce: 0.84 }),
    [SCULPTED_PANE_ID.DOOR_FL]: Object.freeze({ shards: 20, dice: 10, radiusCells: 3.2, sfxForce: 0.74 }),
    [SCULPTED_PANE_ID.DOOR_FR]: Object.freeze({ shards: 20, dice: 10, radiusCells: 3.2, sfxForce: 0.74 }),
    [SCULPTED_PANE_ID.QUARTER_L]: Object.freeze({ shards: 14, dice: 8, radiusCells: 2.4, sfxForce: 0.64 }),
    [SCULPTED_PANE_ID.QUARTER_R]: Object.freeze({ shards: 14, dice: 8, radiusCells: 2.4, sfxForce: 0.64 }),
  } as Readonly<Record<number, { readonly shards: number; readonly dice: number; readonly radiusCells: number; readonly sfxForce: number }>>),
})

export type VehicleGlassPaneStatus = 'intact' | 'cracked' | 'shattered' | 'detached'

export interface VehicleGlassDamageInput {
  /** Durable 4-zone glass crack severities `[front, rear, left, right]` in `[0, 1]`. */
  readonly glassCrack?: ArrayLike<number> | null
  /** Localized bullet impacts recorded on laminated glass panes (`DeformState.bulletGlassHits`, #2266). */
  readonly bulletGlassHits?: readonly BulletGlassHitRecord[] | null
  /** Existing 4-bit shattered glass zone bitmask (`0..0xf`). */
  readonly shatteredGlass?: number
  /** Single panes shattered by bullets, bit `SCULPTED_PANE_ID` (`DeformState.shatteredPanes`, #2266). */
  readonly shatteredPanes?: number
  /** Optional 32-bit visibility partMask (`1 = visible, 0 = hidden`). */
  readonly partMask?: number
  /** 6-bit authoritative `vehicle.rs` detached panels bitmask (`0: frontBumper .. 5: doorR`). */
  readonly detachedPanels?: number
  /** Alias matching `VehicleDamageSnapshot.detached_panels` / `PhysicalVehicleDamage.detached_panels`. */
  readonly detached_panels?: number
  /** True when the vehicle is wrecked (shatters all mounted glass panes). */
  readonly wrecked?: boolean
}

export interface VehicleGlassEvalOptions {
  /** Target LOD tier class forwarded to `computeSculptedHiddenMask` (default `'hero'`). */
  readonly tierKind?: SculptedTierKind
  /** Optional shatter severity threshold override (defaults to `VEHICLE_GLASS_SHATTER_THRESHOLD = 0.72`). */
  readonly shatterThreshold?: number
  /** Optional decoded pane geometry providing per-package glass type overrides. */
  readonly paneGeometry?: SculptedPaneGeometry | null
}

export interface VehicleGlassPaneState {
  /** The six crash panes in `panes`; bullet-only panes (`VehicleExtraGlassPaneSpec`) appear only in `newlyShattered`. */
  readonly pane: SculptedGlassPaneSpec | VehicleExtraGlassPaneSpec
  /** Automotive glazing type for this pane (`'laminated'` windscreen vs `'tempered'` side/rear). */
  readonly glassType: VehicleGlassType
  /** Bit `1 << pane.paneId` matching `SCULPTED_PANE_ID` and `SculptedHiddenMask.hiddenPaneMask`. */
  readonly paneBit: number
  /** Clamped crack severity `[0, 1]` from durable `glassCrack[pane.zone]`. */
  readonly crack: number
  /** Number of localized crack-web bullet hits on this intact pane (`0` when intact/shattered or never shot). */
  readonly crackWebCount: number
  readonly status: VehicleGlassPaneStatus
  /** True when mounted, unshattered, and visually spiderweb-cracked (`crack > 0.001`). */
  readonly cracked: boolean
  /** True when shattered in place on the vehicle body (excludes panes detached intact with a door). */
  readonly shattered: boolean
  /** True when this door-mounted pane (`Door_FL`/`Door_FR`) inherited detachment from `doorL`/`doorR`. */
  readonly detachedWithDoor: boolean
  /** True when clear glass geometry is skipped on the parent mesh (either shattered or detached with its door). */
  readonly hidden: boolean
  /** True ONLY on the single frame this pane transitioned intact/cracked -> shattered (triggers shards + SFX once). */
  readonly newlyShattered: boolean
}

export interface VehicleGlassDamageResult {
  readonly panes: readonly [
    VehicleGlassPaneState,
    VehicleGlassPaneState,
    VehicleGlassPaneState,
    VehicleGlassPaneState,
    VehicleGlassPaneState,
    VehicleGlassPaneState,
  ]
  /** Normalized durable 4-zone crack severities `[front, rear, left, right]` in `[0, 1]`. */
  readonly zoneCracks: readonly [number, number, number, number]
  /** Per-pane bitmask (`1 << paneId`) of panes shattered on the body (pass back as `prevShatteredMask` next frame). */
  readonly shatteredPaneMask: number
  /** Durable 4-bit shattered zone mask (`0..0xf`) matching `computeSculptedHiddenMask`. */
  readonly shatteredZoneMask: number
  /** Per-pane bitmask (`1 << paneId`) of door panes inherited/detached via `doorL`/`doorR`. */
  readonly detachedPaneMask: number
  /** Per-pane bitmask (`1 << paneId`) of panes that JUST shattered this frame (zero duplicate bursts). */
  readonly newlyShatteredMask: number
  /** Ordered list of panes that JUST shattered this frame (feed directly to `emitGlassShatterShards`). */
  readonly newlyShattered: readonly VehicleGlassPaneState[]
  /** Per-pane bitmask (`1 << paneId`) of panes that were shattered in `prevShatteredMask` and are now repaired. */
  readonly repairedPaneMask: number
  /** True when at least one pane newly shattered this frame (trigger shatter SFX once). */
  readonly shouldPlayShatterSfx: boolean
  /** True when the front windshield (`SCULPTED_PANE_ID.WINDSHIELD`) is shattered (feeds `cockpit.setWindshieldShattered`). */
  readonly windshieldShattered: boolean
  /** Canonical LOD-invariant hidden mask from `computeSculptedHiddenMask` (skips clear panes with zero `discard`). */
  readonly hiddenMask: SculptedHiddenMask
}

export interface SculptedGlassRangeFilterOptions {
  /** True for transmissive clear-glass batches (`batch.glass`); false for opaque batches carrying ceramic-frit borders. Defaults to `true`. */
  readonly batchGlass?: boolean
  /** LOD tier kind (`'coarse'` L2-L4 may bake opaque glass into `!batch.glass` and still skips shattered panes). */
  readonly tierKind?: SculptedTierKind
}

function clamp01(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0
}

function normalizeThreshold(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return VEHICLE_GLASS_SHATTER_THRESHOLD
  return Math.max(VEHICLE_GLASS_CRACK_EPS, Math.min(1, raw))
}

function isGlassDamageResult(v: unknown): v is VehicleGlassDamageResult {
  return Boolean(
    v &&
      typeof v === 'object' &&
      'windshieldShattered' in v &&
      'shatteredPaneMask' in v &&
      'hiddenMask' in v,
  )
}

/**
 * Evaluates per-pane glass crack, threshold shattering, door-pane inheritance (`doorL`/`doorR` ->
 * `Door_FL`/`Door_FR`), and single-fire shatter transitions across all 6 sculpted glass panes.
 * Pass `prevShatteredMask = null` on the very first observation of a streamed-in or restored car to
 * seed `shatteredPaneMask` without emitting false shatter bursts; on subsequent frames pass the
 * previous frame's `shatteredPaneMask` (or `0` for an intact newly spawned car).
 */
export function evaluateVehicleGlassDamage(
  state: VehicleGlassDamageInput | null | undefined,
  detachedPanels = 0,
  prevShatteredMask: number | null = 0,
  options: VehicleGlassEvalOptions = {},
): VehicleGlassDamageResult {
  const tierKind: SculptedTierKind = options.tierKind ?? 'hero'
  const threshold = normalizeThreshold(options.shatterThreshold)
  const useCanonicalThreshold = Math.abs(threshold - SCULPTED_GLASS_SHATTER_THRESHOLD) <= 1e-6

  const gc = state?.glassCrack
  const zoneCracks: [number, number, number, number] = [
    clamp01(gc?.[0]),
    clamp01(gc?.[1]),
    clamp01(gc?.[2]),
    clamp01(gc?.[3]),
  ]

  const mergedDetachedPanels = (
    ((detachedPanels ?? 0) | (state?.detachedPanels ?? 0) | (state?.detached_panels ?? 0)) & 0x3f
  ) >>> 0

  let thresholdZoneMask = (state?.shatteredGlass ?? 0) & ALL_GLASS_ZONES
  for (let z = 0; z < 4; z++) {
    if (zoneCracks[z] >= threshold) thresholdZoneMask |= 1 << z
  }
  if (state?.wrecked) thresholdZoneMask = ALL_GLASS_ZONES

  const hiddenMask = computeSculptedHiddenMask(
    {
      ...(state?.partMask !== undefined ? { partMask: state.partMask } : {}),
      detachedPanels: mergedDetachedPanels,
      shatteredGlass: thresholdZoneMask,
      shatteredPanes: state?.shatteredPanes ?? 0,
      ...(useCanonicalThreshold ? { glassCrack: zoneCracks } : {}),
      wrecked: Boolean(state?.wrecked),
    },
    tierKind,
  )

  const fixedGlassCleared = ((hiddenMask.partMask >>> SCULPTED_PART_ID.GLASS_FIXED) & 1) === 0
  const effectiveZoneMask = (hiddenMask.shatteredGlass & ALL_GLASS_ZONES) >>> 0
  const seeding = prevShatteredMask === null
  const prevMask = seeding ? 0 : (prevShatteredMask >>> 0)

  const panes: VehicleGlassPaneState[] = []
  const newlyShattered: VehicleGlassPaneState[] = []
  let shatteredPaneMask = 0
  let detachedPaneMask = 0
  let newlyShatteredMask = 0

  const bulletHits = state?.bulletGlassHits ?? null
  for (let i = 0; i < SCULPTED_GLASS_PANES.length; i++) {
    const pane = SCULPTED_GLASS_PANES[i]
    const paneBit = (1 << pane.paneId) >>> 0
    const crack = zoneCracks[pane.zone]
    const glassType = options.paneGeometry?.byPaneId[pane.paneId]?.glassType ?? pane.glassType

    const ownerPanelDetached =
      pane.ownerPanel !== null && ((mergedDetachedPanels >>> pane.ownerPanel) & 1) !== 0
    const ownerPartHidden =
      pane.ownerPanel !== null && ((hiddenMask.partMask >>> pane.ownerPartId) & 1) === 0
    const detachedWithDoor = ownerPanelDetached || ownerPartHidden

    const zoneShattered = ((effectiveZoneMask >>> pane.zone) & 1) !== 0 || fixedGlassCleared
    const paneShot = ((hiddenMask.shatteredPanes >>> pane.paneId) & 1) !== 0
    const shattered = !detachedWithDoor && (zoneShattered || paneShot)
    const hidden = detachedWithDoor || shattered || ((hiddenMask.hiddenPaneMask >>> pane.paneId) & 1) !== 0
    const cracked = !hidden && crack > VEHICLE_GLASS_CRACK_EPS
    let crackWebCount = 0
    if (!hidden && bulletHits && bulletHits.length > 0) {
      for (let b = 0; b < bulletHits.length; b++) {
        if (bulletHits[b].paneId === pane.paneId) crackWebCount++
      }
    }
    const newly = !seeding && shattered && (prevMask & paneBit) === 0
    const status: VehicleGlassPaneStatus = detachedWithDoor
      ? 'detached'
      : shattered
        ? 'shattered'
        : cracked
          ? 'cracked'
          : 'intact'

    const paneState: VehicleGlassPaneState = {
      pane,
      glassType,
      paneBit,
      crack,
      crackWebCount,
      status,
      cracked,
      shattered,
      detachedWithDoor,
      hidden,
      newlyShattered: newly,
    }
    panes.push(paneState)
    if (detachedWithDoor) detachedPaneMask = (detachedPaneMask | paneBit) >>> 0
    if (shattered) shatteredPaneMask = (shatteredPaneMask | paneBit) >>> 0
    if (newly) {
      newlyShatteredMask = (newlyShatteredMask | paneBit) >>> 0
      newlyShattered.push(paneState)
    }
  }

  // Rear-door and sunroof panes have no crash spec: they shatter only by bullet, so their bits pass straight through.
  const extraShot = (hiddenMask.shatteredPanes & EXTRA_BULLET_PANE_BITS & ~detachedPaneMask) >>> 0
  shatteredPaneMask = (shatteredPaneMask | extraShot) >>> 0
  const extraNew = seeding ? 0 : ((extraShot & ~prevMask) >>> 0)
  newlyShatteredMask = (newlyShatteredMask | extraNew) >>> 0
  // Their shard burst and shatter sound fire through `newlyShattered` like any other pane's.
  for (let i = 0; i < EXTRA_BULLET_PANES.length && extraNew; i++) {
    const pane = EXTRA_BULLET_PANES[i]
    const paneBit = (1 << pane.paneId) >>> 0
    if ((extraNew & paneBit) === 0) continue
    newlyShattered.push({
      pane,
      glassType: options.paneGeometry?.byPaneId[pane.paneId]?.glassType ?? pane.glassType,
      paneBit,
      crack: zoneCracks[pane.zone],
      crackWebCount: 0,
      status: 'shattered',
      cracked: false,
      shattered: true,
      detachedWithDoor: false,
      hidden: true,
      newlyShattered: true,
    })
  }
  const repairedPaneMask = seeding ? 0 : ((prevMask & ~shatteredPaneMask & ~detachedPaneMask) >>> 0)
  const windshieldShattered = ((shatteredPaneMask >>> SCULPTED_PANE_ID.WINDSHIELD) & 1) !== 0

  return {
    panes: panes as unknown as VehicleGlassDamageResult['panes'],
    zoneCracks,
    shatteredPaneMask,
    shatteredZoneMask: effectiveZoneMask,
    detachedPaneMask,
    newlyShatteredMask,
    newlyShattered,
    repairedPaneMask,
    shouldPlayShatterSfx: newlyShattered.length > 0,
    windshieldShattered,
    hiddenMask,
  }
}

/** True when a sculpted material represents the dark ceramic-frit window frame border (`m.flags.w == 7.0`). */
export function isCeramicFritMaterial(opticalRole: number, extra0Z = 0): boolean {
  return Math.round(opticalRole) === VEHICLE_GLASS_FRIT_OPTICAL_ROLE || (Number.isFinite(extra0Z) && extra0Z >= 0.5)
}

/**
 * Filters a batch's contiguous `(partId, paneId)` sub-ranges using `hiddenMask` (`computeSculptedHiddenMask`)
 * with zero fragment `discard`, skipping shattered clear panes (`batchGlass = true` or coarse opaque-glass
 * tiers) while retaining opaque ceramic-frit borders (`m.flags.w == 7.0`, `paneId === 0`, or non-glass hero/traffic
 * batches) around the window opening unless their owning door (`Door_FL`/`Door_FR`) detached.
 */
export function filterSculptedGlassRanges(
  ranges: readonly SculptedPartRange[],
  hiddenMask: Pick<SculptedHiddenMask, 'partMask' | 'shatteredGlass'> & {
    readonly tierKind?: SculptedTierKind
    readonly shatteredPanes?: number
  },
  isFritRange?: (range: SculptedPartRange, index: number) => boolean,
  out: SculptedVisibleSpan[] = [],
  options: SculptedGlassRangeFilterOptions = {},
): SculptedVisibleSpan[] {
  const batchGlass = options.batchGlass ?? true
  const tierKind = options.tierKind ?? hiddenMask.tierKind ?? 'hero'
  const skipShatteredPanes = batchGlass || tierKind === 'coarse'
  if (!isFritRange) {
    return sculptedVisiblePartRanges(
      ranges, hiddenMask.partMask, hiddenMask.shatteredGlass, skipShatteredPanes, out, hiddenMask.shatteredPanes ?? 0,
    )
  }
  const paneBits = (hiddenMask.shatteredPanes ?? 0) >>> 0
  out.length = 0
  const mask = hiddenMask.partMask >>> 0
  const glassBits = hiddenMask.shatteredGlass >>> 0
  const fixedGlassVisible = ((mask >>> SCULPTED_PART_ID.GLASS_FIXED) & 1) !== 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.count <= 0) continue
    const frit = isFritRange(r, i)
    const isDoorPart =
      r.partId === SCULPTED_PART_ID.DOOR_FL ||
      r.partId === SCULPTED_PART_ID.DOOR_FR ||
      r.partId === SCULPTED_PART_ID.DOOR_RL ||
      r.partId === SCULPTED_PART_ID.DOOR_RR
    const partHidden = r.partId >= 0 && r.partId < 32 && ((mask >>> r.partId) & 1) === 0
    if (frit) {
      // Retain ceramic-frit borders around shattered fixed openings; hide door-mounted frit only if the door detached.
      if (isDoorPart && partHidden) continue
      if (!isDoorPart && r.partId !== SCULPTED_PART_ID.GLASS_FIXED && partHidden) continue
    } else {
      if (partHidden) continue
      if (skipShatteredPanes && r.paneId > 0) {
        if (!fixedGlassVisible) continue
        let paneZone = -1
        for (let p = 0; p < SCULPTED_GLASS_PANES.length; p++) {
          if (SCULPTED_GLASS_PANES[p].paneId === r.paneId) {
            paneZone = SCULPTED_GLASS_PANES[p].zone
            break
          }
        }
        if (paneZone < 0) {
          if (r.paneId === SCULPTED_PANE_ID.SUNROOF) paneZone = SCULPTED_GLASS_ZONE.FRONT
          else if (r.paneId === SCULPTED_PANE_ID.DOOR_RL) paneZone = SCULPTED_GLASS_ZONE.LEFT
          else if (r.paneId === SCULPTED_PANE_ID.DOOR_RR) paneZone = SCULPTED_GLASS_ZONE.RIGHT
        }
        if (paneZone >= 0 && ((glassBits >>> paneZone) & 1) !== 0) continue
        if (r.paneId < 32 && ((paneBits >>> r.paneId) & 1) !== 0) continue
      }
    }
    const prev = out.length > 0 ? out[out.length - 1] : null
    if (prev && prev.first + prev.count === r.first) {
      prev.count += r.count
    } else {
      out.push({ first: r.first, count: r.count })
    }
  }
  return out
}

// ── Vehicle-Agnostic Pane Geometry & Tempered-Glass Shard Emitter ────────────

export interface VehicleWorldPose {
  /** World-space vehicle origin in 10 cm cells (full f64 precision). */
  readonly at: Vec3
  /** Optional world rotation quaternion `[x, y, z, w]` (defaults to identity). */
  readonly rot?: readonly [number, number, number, number]
  /** Optional vehicle box size `[length, height, width]` in 10 cm cells. */
  readonly size?: Vec3
  /** Optional sculpted car manifest for exact length/cabin scaling. */
  readonly manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'cabin' | 'door'> | null
  /** Optional measured glass pane geometry extracted from the decoded GLB (`extractSculptedPaneGeometry`). */
  readonly paneGeometry?: SculptedPaneGeometry | null
  /** `'bottom-center'` (sculpted GLB origin, default) or `'center'` (body COM at `size[1] * 0.5`). */
  readonly originMode?: 'bottom-center' | 'center'
  /** Suppresses particle bursts when `prefers-reduced-motion: reduce` is active. */
  readonly reducedMotion?: boolean
  /** Vehicle forward axis in body-local space (`0: +X, 1: -X, 2: +Z, 3: -Z`, default `0`): the same basis the bullet hit test uses. */
  readonly front?: 0 | 1 | 2 | 3
}

export interface GlassShatterAudioTarget {
  /** Dedicated glass shatter SFX hook (world cells, 0..1 intensity). */
  glassShatter?(at: Vec3, intensity: number): void
  /** Living-vehicle FX glass shatter hook (`kits/vehicles/living/damage.ts` `fx.shatterGlass`). */
  shatterGlass?(at: Vec3, intensity: number): void
  /** Legacy fallback vehicle crash audio hook (`sound/world.ts` `carCrash`; capped to at most 1 combined call per burst). */
  carCrash?(at: Vec3, force: number, speed: number): void
}

export interface GlassShatterEmitResult {
  readonly panesShattered: number
  readonly shardsEmitted: number
  readonly sfxTriggered: number
  readonly origins: readonly [number, number, number][]
}

function rotateByQuat(v: Vec3, q?: readonly [number, number, number, number]): [number, number, number] {
  if (!q) return [v[0], v[1], v[2]]
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
  const len = Math.hypot(qx, qy, qz, qw)
  if (!Number.isFinite(len) || len <= 1e-8) return [v[0], v[1], v[2]]
  const x = qx / len, y = qy / len, z = qz / len, w = qw / len
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + y * tz - z * ty,
    v[1] + w * ty + z * tx - x * tz,
    v[2] + w * tz + x * ty - y * tx,
  ]
}

function resolveCarSizeCells(
  size?: Vec3 | null,
  manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'cabin' | 'door'> | null,
): [number, number, number] {
  if (size && size[0] > 0 && size[1] > 0 && size[2] > 0 &&
    Number.isFinite(size[0]) && Number.isFinite(size[1]) && Number.isFinite(size[2])) {
    return [size[0], size[1], size[2]]
  }
  if (manifest) {
    const { cellsPerMeter } = sculptedCarFit(manifest)
    const len = Math.max(10, manifest.lengthMm / 100)
    const roofY = manifest.cabin.floorYMeters * cellsPerMeter + manifest.cabin.ceilHeightCells
    const height = Math.max(8, roofY * 1.05)
    const width = Math.max(12, Math.max(Math.abs(manifest.cabin.seatOffsetMeters[2]) * 2.2 * cellsPerMeter, manifest.cabin.halfWidthCells * 4.4))
    return [len, height, width]
  }
  return [DEFAULT_CAR_SIZE_CELLS[0], DEFAULT_CAR_SIZE_CELLS[1], DEFAULT_CAR_SIZE_CELLS[2]]
}

/**
 * Computes a vehicle-agnostic local pane centroid in 10 cm cells (bottom-center origin:
 * `+x` forward, `+y` up from tyre bottom, `+z` right). Uses exact decoded GLB bounds when
 * `paneGeometry` is supplied, falling back to manifest/size proportions otherwise.
 */
export function paneLocalCenterCells(
  paneId: number,
  size?: Vec3 | null,
  manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'cabin' | 'door'> | null,
  paneGeometry?: SculptedPaneGeometry | null,
): [number, number, number] {
  const measured = paneGeometry?.byPaneId[paneId]
  if (measured) {
    const cellsPerMeter = manifest ? sculptedCarFit(manifest).cellsPerMeter : 10
    return [
      measured.centerMeters[0] * cellsPerMeter,
      measured.centerMeters[1] * cellsPerMeter,
      measured.centerMeters[2] * cellsPerMeter,
    ]
  }
  const [len, height, width] = resolveCarSizeCells(size, manifest)
  const glassY = manifest
    ? manifest.cabin.floorYMeters * sculptedCarFit(manifest).cellsPerMeter + manifest.cabin.ceilHeightCells * 0.72
    : height * 0.75
  const sideZ = width * 0.46
  switch (paneId) {
    case SCULPTED_PANE_ID.WINDSHIELD:
      return [len * 0.19, glassY, 0]
    case SCULPTED_PANE_ID.BACKLIGHT:
      return [-len * 0.25, glassY, 0]
    case SCULPTED_PANE_ID.DOOR_FL:
      return [len * 0.02, glassY * 0.96, -sideZ]
    case SCULPTED_PANE_ID.DOOR_FR:
      return [len * 0.02, glassY * 0.96, sideZ]
    case SCULPTED_PANE_ID.QUARTER_L:
      return [-len * 0.21, glassY * 0.98, -sideZ * 0.96]
    case SCULPTED_PANE_ID.QUARTER_R:
      return [-len * 0.21, glassY * 0.98, sideZ * 0.96]
    default:
      return [0, glassY, 0]
  }
}

/** Transforms a local sculpted glass pane centroid into f64 world-space 10 cm cells. */
export function paneWorldCenterCells(paneId: number, pose: VehicleWorldPose): [number, number, number] {
  const [len, height, width] = resolveCarSizeCells(pose.size, pose.manifest)
  // Authored panes are `+x` forward: turn them onto the body's own front first, as `rayHitVehicleGlass` does.
  const local = forwardToBodyMeters(paneLocalCenterCells(paneId, [len, height, width], pose.manifest, pose.paneGeometry), ((pose.front ?? 0) & 3) as 0 | 1 | 2 | 3)
  const yOffset = pose.originMode === 'center' ? -height * 0.5 : 0
  const shifted: Vec3 = [local[0], local[1] + yOffset, local[2]]
  const worldOff = rotateByQuat(shifted, pose.rot)
  return [
    pose.at[0] + worldOff[0],
    pose.at[1] + worldOff[1],
    pose.at[2] + worldOff[2],
  ]
}

/**
 * Spawns tumbling refractive tempered-glass shard particles (reusing `crumbs.ts`'s `burst(..., shard = true)`)
 * and fires shatter SFX strictly once per newly shattered pane returned by `evaluateVehicleGlassDamage`.
 * Prefers dedicated `glassShatter` / `shatterGlass` audio hooks; if only `carCrash` is supplied, fires at most
 * one combined crash call per invocation to avoid stacking multiple chassis crunches on multi-pane wrecks.
 */
export function emitGlassShatterShards(
  crumbs: Pick<Crumbs, 'burst'> | null | undefined,
  panes: readonly VehicleGlassPaneState[],
  pose: VehicleWorldPose,
  audio?: GlassShatterAudioTarget | null,
): GlassShatterEmitResult {
  if (!panes.length) {
    return { panesShattered: 0, shardsEmitted: 0, sfxTriggered: 0, origins: [] }
  }
  const origins: [number, number, number][] = []
  let shardsEmitted = 0
  let sfxTriggered = 0
  let maxFallbackForce = 0
  const S = VEHICLE_GLASS_SHARD_SPEC
  const suppressParticles = Boolean(pose.reducedMotion)
  const cellsPerMeter = pose.manifest ? sculptedCarFit(pose.manifest).cellsPerMeter : 10
  const hasDedicatedAudio = Boolean(
    audio && (typeof audio.glassShatter === 'function' || typeof audio.shatterGlass === 'function'),
  )

  for (let i = 0; i < panes.length; i++) {
    const entry = panes[i]
    if (!entry.newlyShattered) continue
    const spec = S.byPaneId[entry.pane.paneId] ?? S.byPaneId[SCULPTED_PANE_ID.DOOR_FL]
    const measured = pose.paneGeometry?.byPaneId[entry.pane.paneId]
    const radiusCells = measured ? Math.max(1.4, Math.min(7.0, measured.radiusMeters * cellsPerMeter)) : spec.radiusCells
    const origin = paneWorldCenterCells(entry.pane.paneId, pose)
    origins.push(origin)
    if (spec.sfxForce > maxFallbackForce) maxFallbackForce = spec.sfxForce

    if (crumbs && !suppressParticles) {
      // Primary glossy tumbling tempered-glass shards (spinning flat crystals with crisp sun glints).
      crumbs.burst(
        origin,
        radiusCells,
        spec.shards,
        S.shardColor,
        S.shardEdgeCells,
        S.shardLifeSec,
        S.shardFast,
        true,
      )
      // Secondary fine sparkling safety-glass dice/frost burst.
      crumbs.burst(
        origin,
        radiusCells * 0.72,
        spec.dice,
        S.diceColor,
        S.diceEdgeCells,
        S.diceLifeSec,
        S.diceFast,
        true,
      )
      shardsEmitted += spec.shards + spec.dice
    }

    if (hasDedicatedAudio && audio) {
      if (typeof audio.glassShatter === 'function') {
        audio.glassShatter(origin, spec.sfxForce)
        sfxTriggered++
      } else if (typeof audio.shatterGlass === 'function') {
        audio.shatterGlass(origin, spec.sfxForce)
        sfxTriggered++
      }
    }
  }

  if (!hasDedicatedAudio && origins.length > 0 && audio && typeof audio.carCrash === 'function') {
    let sx = 0, sy = 0, sz = 0
    for (let i = 0; i < origins.length; i++) {
      sx += origins[i][0]
      sy += origins[i][1]
      sz += origins[i][2]
    }
    const inv = 1 / origins.length
    audio.carCrash([sx * inv, sy * inv, sz * inv], Math.min(0.65, maxFallbackForce * 0.72), 62)
    sfxTriggered = 1
  }

  return {
    panesShattered: origins.length,
    shardsEmitted,
    sfxTriggered,
    origins,
  }
}

// ── Live 1st-Person Cockpit Windshield Rain-Clip & Shatter Sync ──────────────

export interface CockpitWindshieldTarget {
  setWindshieldMask(poly: WindshieldMaskPolygon | null): void
  setWindshieldShattered(shattered: boolean): void
}

export interface CockpitWindshieldSyncInput {
  /** True while the player sits inside the vehicle in 1st-person driver view; false resets cleanly. */
  readonly inside: boolean
  /** Evaluated `VehicleGlassDamageResult`, raw `VehicleGlassDamageInput` (`DeformState`/snapshot), or explicit shattered boolean. */
  readonly damage?: VehicleGlassDamageResult | VehicleGlassDamageInput | boolean | null
  /** Optional active camera `View` in world 10 cm cells for projecting the windshield aperture polygon. */
  readonly view?: View | null
  /** Viewport aspect ratio (`width / height`). */
  readonly aspect?: number
  /** Vehicle world pose in 10 cm cells (`at`, `rot`, optional `size`, `manifest` & `paneGeometry`). */
  readonly pose?: VehicleWorldPose | null
  /** Optional measured decoded glass pane geometry (`extractSculptedPaneGeometry`), overriding fallback derivation. */
  readonly paneGeometry?: SculptedPaneGeometry | null
  /** Optional explicit windshield aperture loop in authored GLB meters (`[BL, BR, TR, TL]`). */
  readonly windshieldCornersMeters?: readonly Vec3[] | null
  /** Optional explicit windshield aperture loop already in world 10 cm cells. */
  readonly windshieldCornersWorld?: readonly Vec3[] | null
  /** Optional detached panel bitmask (used only when `damage` is a raw `VehicleGlassDamageInput`). */
  readonly detachedPanels?: number
}

export interface CockpitWindshieldSyncResult {
  readonly inside: boolean
  readonly shattered: boolean
  readonly maskApplied: boolean
  readonly maskVisible: boolean
  readonly polygon: WindshieldMaskPolygon | null
}

/**
 * Fallback vehicle-agnostic 4-corner windshield glass aperture loop `[BL, BR, TR, TL]` in authored GLB
 * meters (`+x` forward, `+y` up from tyre bottom, `+z` right) derived from `manifest` cabin/door dimensions
 * (or `fallbackSizeCells`) when decoded GLB `paneGeometry` (`extractSculptedPaneGeometry`) is unavailable.
 */
export function deriveSculptedWindshieldCornersMeters(
  manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'cabin' | 'door'> | null,
  fallbackSizeCells?: Vec3 | null,
): readonly [Vec3, Vec3, Vec3, Vec3] {
  if (manifest) {
    const { cellsPerMeter } = sculptedCarFit(manifest)
    const invCpm = 1 / cellsPerMeter
    const seat = manifest.cabin.seatOffsetMeters
    const floorY = manifest.cabin.floorYMeters
    const ceilM = manifest.cabin.ceilHeightCells * invCpm
    const roofHeaderY = floorY + ceilM * 1.0
    const cowlY = Math.max(floorY + ceilM * 0.56, manifest.door.topMeters)
    const yBot = Math.min(cowlY, roofHeaderY - 0.22)
    const yTop = Math.max(roofHeaderY, yBot + 0.28)
    const xBot = seat[0] + Math.max(0.76, manifest.authoredLengthMeters * 0.22)
    const xTop = seat[0] + Math.max(0.24, manifest.authoredLengthMeters * 0.055)
    const halfWBot = Math.max(
      0.62,
      Math.abs(seat[2]) * 1.85,
      manifest.cabin.halfWidthCells * invCpm * 2.05,
    )
    const halfWTop = halfWBot * 0.85
    return [
      [xBot, yBot, -halfWBot],
      [xBot, yBot, halfWBot],
      [xTop, yTop, halfWTop],
      [xTop, yTop, -halfWTop],
    ]
  }
  const [lenC, hC, wC] = resolveCarSizeCells(fallbackSizeCells, null)
  const lenM = lenC * 0.1
  const hM = hC * 0.1
  const wM = wC * 0.1
  const xBot = lenM * 0.24
  const xTop = lenM * 0.06
  const yBot = hM * 0.66
  const yTop = hM * 0.96
  const halfWBot = wM * 0.39
  const halfWTop = halfWBot * 0.85
  return [
    [xBot, yBot, -halfWBot],
    [xBot, yBot, halfWBot],
    [xTop, yTop, halfWTop],
    [xTop, yTop, -halfWTop],
  ]
}

function cornersMetersToWorldCells(
  cornersMeters: readonly Vec3[],
  pose: VehicleWorldPose,
): [number, number, number][] {
  const manifest = pose.manifest
  const cellsPerMeter = manifest ? sculptedCarFit(manifest).cellsPerMeter : 10
  const [, height] = resolveCarSizeCells(pose.size, manifest)
  const yOffset = pose.originMode === 'center' ? -height * 0.5 : 0
  const out: [number, number, number][] = []
  for (let i = 0; i < cornersMeters.length; i++) {
    const c = cornersMeters[i]
    const localCells: Vec3 = [
      c[0] * cellsPerMeter,
      c[1] * cellsPerMeter + yOffset,
      c[2] * cellsPerMeter,
    ]
    const worldOff = rotateByQuat(localCells, pose.rot)
    out.push([
      pose.at[0] + worldOff[0],
      pose.at[1] + worldOff[1],
      pose.at[2] + worldOff[2],
    ])
  }
  return out
}

/**
 * Bridges live sculpted-car windshield state into `cockpit.ts`'s `setWindshieldMask` & `setWindshieldShattered`
 * API: projects measured decoded-GLB (or fallback manifest/size) windshield aperture corners into screen space
 * for 1st-person rain clipping, immediately calls `setWindshieldShattered(true)` when the windshield shatters,
 * restores rain clipping cleanly on repair, and resets both mask and shattered flag on vehicle exit.
 */
export function syncCockpitWindshieldDamage(
  target: CockpitWindshieldTarget,
  input: CockpitWindshieldSyncInput,
): CockpitWindshieldSyncResult {
  if (!input.inside) {
    target.setWindshieldShattered(false)
    target.setWindshieldMask(null)
    return {
      inside: false,
      shattered: false,
      maskApplied: false,
      maskVisible: false,
      polygon: null,
    }
  }

  let shattered = false
  if (typeof input.damage === 'boolean') {
    shattered = input.damage
  } else if (isGlassDamageResult(input.damage)) {
    shattered = input.damage.windshieldShattered
  } else if (input.damage) {
    shattered = evaluateVehicleGlassDamage(input.damage, input.detachedPanels ?? 0, null).windshieldShattered
  }

  target.setWindshieldShattered(shattered)

  let worldCorners: readonly Vec3[] | null = null
  if (input.windshieldCornersWorld && input.windshieldCornersWorld.length >= 3) {
    worldCorners = input.windshieldCornersWorld
  } else if (input.pose) {
    const geom = input.paneGeometry ?? input.pose.paneGeometry
    const meters =
      input.windshieldCornersMeters && input.windshieldCornersMeters.length >= 3
        ? input.windshieldCornersMeters
        : geom?.windshieldCornersMeters ?? deriveSculptedWindshieldCornersMeters(input.pose.manifest, input.pose.size)
    worldCorners = cornersMetersToWorldCells(meters, input.pose)
  }

  if (worldCorners && input.view && typeof input.aspect === 'number' && Number.isFinite(input.aspect) && input.aspect > 0) {
    const poly = projectWindshieldMask(worldCorners, input.view, input.aspect)
    target.setWindshieldMask(poly)
    return {
      inside: true,
      shattered,
      maskApplied: true,
      maskVisible: poly.length >= 3,
      polygon: poly,
    }
  }

  return {
    inside: true,
    shattered,
    maskApplied: false,
    maskVisible: false,
    polygon: null,
  }
}

// ── Bullet-on-Vehicle Glass Hit Detection & Laminated/Tempered Resolution ────

export interface VehicleBulletGlassCarInput extends VehicleWorldPose {
  /** Existing 4-bit shattered glass zone bitmask (`0..0xf`). */
  readonly shatteredGlass?: number
  /** Single panes already shattered by bullets, bit `SCULPTED_PANE_ID` (`DeformState.shatteredPanes`). */
  readonly shatteredPanes?: number
  /** 6-bit authoritative detached panel bitmask (`0..0x3f`). */
  readonly detachedPanels?: number
  /** Optional 32-bit visibility partMask. */
  readonly partMask?: number
  /** True when the vehicle is wrecked. */
  readonly wrecked?: boolean
}

/** A pane a bullet can hit: the six crash panes plus the optional rear-door and sunroof panes. */
export interface VehicleBulletPaneSpec {
  readonly name: SculptedGlassPaneSpec['name'] | 'Door_RL' | 'Door_RR' | 'Sunroof'
  readonly paneId: number
  readonly zone: SculptedGlassZone
  readonly glassType: VehicleGlassType
}

const BULLET_PANES: readonly VehicleBulletPaneSpec[] = Object.freeze([
  ...SCULPTED_GLASS_PANES,
  Object.freeze({ name: 'Door_RL', paneId: SCULPTED_PANE_ID.DOOR_RL, zone: SCULPTED_GLASS_ZONE.LEFT, glassType: 'tempered' } as const),
  Object.freeze({ name: 'Door_RR', paneId: SCULPTED_PANE_ID.DOOR_RR, zone: SCULPTED_GLASS_ZONE.RIGHT, glassType: 'tempered' } as const),
  Object.freeze({ name: 'Sunroof', paneId: SCULPTED_PANE_ID.SUNROOF, zone: SCULPTED_GLASS_ZONE.FRONT, glassType: 'tempered' } as const),
])

export interface VehicleBulletGlassHit {
  readonly paneId: number
  readonly paneName: VehicleBulletPaneSpec['name']
  readonly zone: SculptedGlassZone
  readonly glassType: VehicleGlassType
  readonly glassTypeSource: GlassTypeSource
  readonly hitWorld: readonly [number, number, number]
  readonly normalWorld: readonly [number, number, number]
  readonly localMeters: readonly [number, number, number]
  /** Pane-aligned 2D crack-web coordinate `(u, v)` in fine cells matching `vehicleDamageGlassCrack` `p2`. */
  readonly paneUv: readonly [number, number]
}

export interface VehicleBulletGlassHooks {
  readonly crumbs?: Pick<Crumbs, 'burst'> | null
  readonly audio?: GlassShatterAudioTarget | null
}

export interface VehicleBulletGlassApplyResult {
  readonly hit: VehicleBulletGlassHit
  readonly glassType: VehicleGlassType
  readonly shattered: boolean
  readonly crackWebCount: number
  readonly glassEval: VehicleGlassDamageResult
  readonly emitResult: GlassShatterEmitResult | null
}

function unrotateByQuat(v: Vec3, q?: readonly [number, number, number, number]): [number, number, number] {
  if (!q) return [v[0], v[1], v[2]]
  return rotateByQuat(v, [-q[0], -q[1], -q[2], q[3]])
}

function bodyToForwardMeters(v: Vec3, front: 0 | 1 | 2 | 3): [number, number, number] {
  switch (front & 3) {
    case 1: return [-v[0], v[1], -v[2]]
    case 2: return [v[2], v[1], -v[0]]
    case 3: return [-v[2], v[1], v[0]]
    default: return [v[0], v[1], v[2]]
  }
}

function forwardToBodyMeters(v: Vec3, front: 0 | 1 | 2 | 3): [number, number, number] {
  switch (front & 3) {
    case 1: return [-v[0], v[1], -v[2]]
    case 2: return [-v[2], v[1], v[0]]
    case 3: return [v[2], v[1], -v[0]]
    default: return [v[0], v[1], v[2]]
  }
}

function unit3(v: Vec3, fallback: Vec3): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-6 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]]
}

/**
 * Projects a car-local authored-meter point onto the exact continuous 2D pane coordinate `p2`
 * used by `vehicleDamageGlassCrack` in `vehicle-damage-wgsl.ts` (fine-cell units).
 */
export function paneUvFromLocalMeters(
  localMeters: Vec3,
  zone: SculptedGlassZone,
  manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters'> | null,
): readonly [number, number] {
  const finePerMeter = manifest ? sculptedCarFit(manifest).fineCellsPerMeter : 40
  const rx = localMeters[0] * finePerMeter
  const ry = localMeters[1] * finePerMeter
  const rz = localMeters[2] * finePerMeter
  if (zone >= 2) return Object.freeze([rx, ry] as const)
  const rakeSign = zone === 0 ? -0.57 : 0.57
  return Object.freeze([rz, ry * 0.82 + rx * rakeSign] as const)
}

function intersectRayAabb(
  o: Vec3,
  d: Vec3,
  minB: Vec3,
  maxB: Vec3,
  maxT: number,
): number | null {
  let tMin = 0
  let tMax = maxT
  for (let a = 0; a < 3; a++) {
    const dir = d[a]
    if (Math.abs(dir) < 1e-8) {
      if (o[a] < minB[a] || o[a] > maxB[a]) return null
      continue
    }
    const inv = 1 / dir
    let t1 = (minB[a] - o[a]) * inv
    let t2 = (maxB[a] - o[a]) * inv
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp }
    if (t1 > tMin) tMin = t1
    if (t2 < tMax) tMax = t2
    if (tMin > tMax) return null
  }
  return tMin >= 0 && tMin <= maxT ? tMin : null
}

/** Barycentric slack for a round grazing a pane's edge (fraction of the triangle). */
const PANE_EDGE_EPS = 0.02

/** Steel this close in front of the glass (meters along the ray) is the pane's own frame, not cover. */
const BODY_OCCLUDER_SLACK_METERS = 0.03

/**
 * Nearest two-sided ray hit on packed triangles (9 floats each), or `null`. `skip(tri)` drops a triangle;
 * `edgeEps` widens each triangle by that barycentric fraction.
 */
function intersectRayTriangles(
  o: Vec3,
  d: Vec3,
  tris: Float32Array,
  maxT: number,
  edgeEps = PANE_EDGE_EPS,
  skip?: (tri: number) => boolean,
): number | null {
  let best: number | null = null
  for (let k = 0; k + 8 < tris.length; k += 9) {
    if (skip && skip(k / 9)) continue
    const e1x = tris[k + 3] - tris[k], e1y = tris[k + 4] - tris[k + 1], e1z = tris[k + 5] - tris[k + 2]
    const e2x = tris[k + 6] - tris[k], e2y = tris[k + 7] - tris[k + 1], e2z = tris[k + 8] - tris[k + 2]
    const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x
    const det = e1x * px + e1y * py + e1z * pz
    if (Math.abs(det) < 1e-12) continue
    const inv = 1 / det
    const sx = o[0] - tris[k], sy = o[1] - tris[k + 1], sz = o[2] - tris[k + 2]
    const u = (sx * px + sy * py + sz * pz) * inv
    if (u < -edgeEps || u > 1 + edgeEps) continue
    const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x
    const v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv
    if (v < -edgeEps || u + v > 1 + edgeEps) continue
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv
    if (t >= 0 && t <= maxT && (best === null || t < best)) best = t
  }
  return best
}

function paneSpecById(paneId: number): VehicleBulletPaneSpec | null {
  for (let i = 0; i < BULLET_PANES.length; i++) {
    if (BULLET_PANES[i].paneId === paneId) return BULLET_PANES[i]
  }
  return null
}

/**
 * Tests whether a firearm bullet hit on a vehicle struck a mounted, unshattered glass pane.
 * Uses exact decoded GLB `paneGeometry` bounds when supplied, falling back to manifest/size
 * beltline & forward-axis geometry derivation otherwise. Returns `null` for lower body panels,
 * already-shattered panes, or glass mounted on detached doors.
 */
export function rayHitVehicleGlass(
  car: VehicleBulletGlassCarInput,
  worldHitPoint: Vec3,
  rayOrigin?: Vec3,
  rayDir?: Vec3,
  hitNormal?: Vec3,
): VehicleBulletGlassHit | null {
  if (car.wrecked) return null
  const front = ((car.front ?? 0) & 3) as 0 | 1 | 2 | 3
  const [lenCells, heightCells] = resolveCarSizeCells(car.size, car.manifest)
  const cellsPerMeter = car.manifest ? sculptedCarFit(car.manifest).cellsPerMeter : 10
  const invCpm = 1 / cellsPerMeter
  const yShiftCells = car.originMode === 'center' ? heightCells * 0.5 : 0

  const toLocalMeters = (worldP: Vec3): [number, number, number] => {
    const bodyCells = unrotateByQuat(
      [worldP[0] - car.at[0], worldP[1] - car.at[1], worldP[2] - car.at[2]],
      car.rot,
    )
    const bottomCells: Vec3 = [bodyCells[0], bodyCells[1] + yShiftCells, bodyCells[2]]
    const f = bodyToForwardMeters(bottomCells, front)
    return [f[0] * invCpm, f[1] * invCpm, f[2] * invCpm]
  }
  const toWorldCells = (localM: Vec3): [number, number, number] => {
    const bodyM = forwardToBodyMeters(localM, front)
    const shifted: Vec3 = [bodyM[0] * cellsPerMeter, bodyM[1] * cellsPerMeter - yShiftCells, bodyM[2] * cellsPerMeter]
    const w = rotateByQuat(shifted, car.rot)
    return [car.at[0] + w[0], car.at[1] + w[1], car.at[2] + w[2]]
  }
  const vecToLocal = (worldV: Vec3): [number, number, number] =>
    bodyToForwardMeters(unrotateByQuat(worldV, car.rot), front)
  const vecToWorld = (localV: Vec3): [number, number, number] =>
    unit3(rotateByQuat(forwardToBodyMeters(localV, front), car.rot), [0, 1, 0])

  const hiddenMask = computeSculptedHiddenMask({
    ...(car.partMask !== undefined ? { partMask: car.partMask } : {}),
    detachedPanels: car.detachedPanels ?? 0,
    shatteredGlass: car.shatteredGlass ?? 0,
    shatteredPanes: car.shatteredPanes ?? 0,
    wrecked: false,
  })
  const paneHidden = (paneId: number): boolean => ((hiddenMask.hiddenPaneMask >>> paneId) & 1) !== 0

  const hitLocalM = toLocalMeters(worldHitPoint)
  const geom = car.paneGeometry
  const margin = VEHICLE_BULLET_GLASS_SPEC.paneHitMarginMeters

  if (geom && Object.keys(geom.byPaneId).length > 0) {
    let bestPane: SculptedPaneBoundsMeters | null = null
    let bestDist = Infinity
    let bestLocalHit: [number, number, number] = hitLocalM
    let bestOnSurface = false

    const hasRay = Boolean(rayOrigin && rayDir && Math.hypot(rayDir[0], rayDir[1], rayDir[2]) > 1e-6)
    if (hasRay && rayOrigin && rayDir) {
      const oLocal = toLocalMeters(rayOrigin)
      const dLocal = unit3(vecToLocal(rayDir), [1, 0, 0])
      const hitDistM = Math.hypot(hitLocalM[0] - oLocal[0], hitLocalM[1] - oLocal[1], hitLocalM[2] - oLocal[2])
      // The outer box face can sit a whole bonnet ahead of the glass: search the car's full length past it.
      const maxT = hitDistM + lenCells * invCpm
      for (let i = 0; i < BULLET_PANES.length; i++) {
        const spec = BULLET_PANES[i]
        if (paneHidden(spec.paneId)) continue
        const bounds = geom.byPaneId[spec.paneId]
        if (!bounds) continue
        const minB: Vec3 = [bounds.minMeters[0] - margin, bounds.minMeters[1] - margin, bounds.minMeters[2] - margin]
        const maxB: Vec3 = [bounds.maxMeters[0] + margin, bounds.maxMeters[1] + margin, bounds.maxMeters[2] + margin]
        // The padded box only rejects misses; the hit point is on the pane's own triangles (boxes overlap and
        // their faces sit off the glass, so a box entry would move the hole away from the aim point).
        const tBox = intersectRayAabb(oLocal, dLocal, minB, maxB, maxT)
        if (tBox === null) continue
        const tris = bounds.trianglesMeters
        const t = tris && tris.length >= 9 ? intersectRayTriangles(oLocal, dLocal, tris, maxT) : tBox
        if (t !== null && t < bestDist) {
          bestDist = t
          bestPane = bounds
          bestOnSurface = Boolean(tris && tris.length >= 9)
          bestLocalHit = [oLocal[0] + dLocal[0] * t, oLocal[1] + dLocal[1] * t, oLocal[2] + dLocal[2] * t]
        }
      }
      // The search runs a car length past the reported hit, so it can pass through steel: a round that meets
      // visible bodywork before the pane stops there (a lower-door shot never breaks the far window).
      const body = geom.bodyTrianglesMeters
      if (bestPane && body && body.length >= 9 && bestDist > BODY_OCCLUDER_SLACK_METERS) {
        const parts = geom.bodyTrianglePartIds
        const partMask = hiddenMask.partMask >>> 0
        const skip = parts && parts.length * 9 === body.length
          ? (tri: number) => parts[tri] < 32 && ((partMask >>> parts[tri]) & 1) === 0
          : undefined
        if (intersectRayTriangles(oLocal, dLocal, body, bestDist - BODY_OCCLUDER_SLACK_METERS, 0, skip) !== null) return null
      }
    } else {
      for (let i = 0; i < BULLET_PANES.length; i++) {
        const spec = BULLET_PANES[i]
        if (paneHidden(spec.paneId)) continue
        const bounds = geom.byPaneId[spec.paneId]
        if (!bounds) continue
        const cx = Math.max(bounds.minMeters[0], Math.min(bounds.maxMeters[0], hitLocalM[0]))
        const cy = Math.max(bounds.minMeters[1], Math.min(bounds.maxMeters[1], hitLocalM[1]))
        const cz = Math.max(bounds.minMeters[2], Math.min(bounds.maxMeters[2], hitLocalM[2]))
        const d = Math.hypot(hitLocalM[0] - cx, hitLocalM[1] - cy, hitLocalM[2] - cz)
        if (d <= margin * 3.5 && d < bestDist) {
          bestDist = d
          bestPane = bounds
          bestLocalHit = [cx, cy, cz]
        }
      }
    }

    if (!bestPane) return null
    const spec = paneSpecById(bestPane.paneId)
    if (!spec) return null
    const clampedLocal: [number, number, number] = bestOnSurface ? bestLocalHit : [
      Math.max(bestPane.minMeters[0], Math.min(bestPane.maxMeters[0], bestLocalHit[0])),
      Math.max(bestPane.minMeters[1], Math.min(bestPane.maxMeters[1], bestLocalHit[1])),
      Math.max(bestPane.minMeters[2], Math.min(bestPane.maxMeters[2], bestLocalHit[2])),
    ]
    const nWorld = hitNormal && Math.hypot(hitNormal[0], hitNormal[1], hitNormal[2]) > 1e-6
      ? unit3(hitNormal, [0, 1, 0])
      : vecToWorld(bestPane.normalMeters)
    return {
      paneId: spec.paneId,
      paneName: spec.name,
      zone: spec.zone,
      glassType: bestPane.glassType,
      glassTypeSource: bestPane.glassTypeSource,
      hitWorld: hasRay ? toWorldCells(clampedLocal) : [worldHitPoint[0], worldHitPoint[1], worldHitPoint[2]],
      normalWorld: nWorld,
      localMeters: clampedLocal,
      paneUv: paneUvFromLocalMeters(clampedLocal, spec.zone, car.manifest),
    }
  }

  // Fallback when decoded GLB pane geometry is unavailable: classify upper-greenhouse hits via beltline + forward-axis geometry.
  const heightMeters = heightCells * invCpm
  const beltlineMeters = car.manifest
    ? Math.max(car.manifest.door.topMeters * 0.96, heightMeters * VEHICLE_BULLET_GLASS_SPEC.fallbackBeltlineFrac)
    : heightMeters * VEHICLE_BULLET_GLASS_SPEC.fallbackBeltlineFrac
  if (hitLocalM[1] < beltlineMeters) return null

  const localN = hitNormal && Math.hypot(hitNormal[0], hitNormal[1], hitNormal[2]) > 1e-6
    ? unit3(vecToLocal(hitNormal), [0, 1, 0])
    : unit3([hitLocalM[0], Math.max(0.2, hitLocalM[1] - beltlineMeters), hitLocalM[2]], [1, 0, 0])
  const derived = deriveGlassTypeFromGeometry(hitLocalM, localN)
  // Without measured panes nothing says this car has a sunroof: a top-down hit on the roof is steel.
  if (derived.paneId === SCULPTED_PANE_ID.SUNROOF) return null
  const spec = paneSpecById(derived.paneId)
  if (!spec || paneHidden(spec.paneId)) return null
  const nWorld = hitNormal && Math.hypot(hitNormal[0], hitNormal[1], hitNormal[2]) > 1e-6
    ? unit3(hitNormal, [0, 1, 0])
    : vecToWorld(localN)
  return {
    paneId: spec.paneId,
    paneName: spec.name,
    zone: spec.zone,
    glassType: derived.glassType,
    glassTypeSource: 'geometry',
    hitWorld: [worldHitPoint[0], worldHitPoint[1], worldHitPoint[2]],
    normalWorld: nWorld,
    localMeters: hitLocalM,
    paneUv: paneUvFromLocalMeters(hitLocalM, spec.zone, car.manifest),
  }
}

function laminatedCrack(count: number): number {
  const s = VEHICLE_BULLET_GLASS_SPEC
  return count === 0 ? 0 : Math.min(s.laminatedMaxBulletCrack, s.laminatedFirstHitCrack + (count - 1) * s.laminatedPerHitCrack)
}

/** Restore the rig's pane mask and first-hole web without replaying shots, shards or sound. */
export function restoreVehicleBulletGlass(deform: DeformState, glass: BulletGlassSnapshot | undefined, frontCrack: number): void {
  const mask = glass?.[0] ?? 0
  const count = glass?.[1] ?? 0
  const hits = deform.bulletGlassHits
  const hub = hits?.[0]?.paneUv
  const crack = count || hits?.length ? Math.max(frontCrack, laminatedCrack(count)) : deform.glassCrack[0]
  const sameWeb = (hits?.length ?? 0) === count && (!count || (hub?.[0] === glass?.[2] && hub?.[1] === glass?.[3]))
  if (sameWeb && (deform.shatteredPanes ?? 0) === mask && deform.glassCrack[0] === crack) return
  if (!sameWeb) {
    // The rig reads the first UV and counts windscreen records. Later locations are not transmitted.
    deform.bulletGlassHits = glass?.length === 4
      ? Array<BulletGlassHitRecord>(count).fill({ paneId: SCULPTED_PANE_ID.WINDSHIELD, zone: SCULPTED_GLASS_ZONE.FRONT, paneUv: [glass[2], glass[3]] })
      : []
  }
  deform.shatteredPanes = mask
  deform.glassCrack[0] = crack
  deform.revision++
}

/**
 * Applies a firearm bullet hit to a vehicle glass pane (#2266):
 * - Tempered pane (`Backlight`, `Door_*`, `Quarter_*`): shatters the whole pane through the existing
 *   #2186 crash-shatter path (`evaluateVehicleGlassDamage` + `emitGlassShatterShards` shards + audio).
 * - Laminated pane (`Windshield`): keeps the pane intact inside its frame, opens a localized bullet
 *   hole + radial/concentric crack web (`crackWebCount >= 1`), and grows crack density on further hits
 *   while staying strictly below `VEHICLE_GLASS_SHATTER_THRESHOLD`.
 */
export function applyVehicleBulletGlassHit(
  car: VehicleBulletGlassCarInput,
  deform: Pick<DeformState, 'glassCrack' | 'bulletGlassHits' | 'revision' | 'shatteredPanes'>,
  hit: VehicleBulletGlassHit,
  prevShatteredMask: number | null = 0,
  hooks?: VehicleBulletGlassHooks | null,
): VehicleBulletGlassApplyResult {
  const S = VEHICLE_BULLET_GLASS_SPEC
  const nextShatteredZones = (car.shatteredGlass ?? 0) & ALL_GLASS_ZONES

  if (hit.glassType === 'tempered') {
    // A round shatters the one pane it hit; its zone neighbours (Door_FL beside Quarter_L) stay whole.
    deform.shatteredPanes = ((deform.shatteredPanes ?? 0) | (1 << hit.paneId)) >>> 0
    deform.revision++
  } else {
    const list = (deform.bulletGlassHits ??= [])
    // At the cap drop the oldest later hit, never the first: it is the hub the crack web grows around.
    if (list.length >= S.maxBulletGlassHits) list.splice(list.length > 1 ? 1 : 0, 1)
    list.push({
      paneId: hit.paneId,
      zone: hit.zone,
      paneUv: hit.paneUv,
      localMeters: hit.localMeters,
    })
    let hitsOnPane = 0
    for (let i = 0; i < list.length; i++) {
      if (list[i].paneId === hit.paneId) hitsOnPane++
    }
    const targetCrack = laminatedCrack(hitsOnPane)
    if (deform.glassCrack[hit.zone] < targetCrack) {
      deform.glassCrack[hit.zone] = targetCrack
    }
    deform.revision++
  }

  const glassEval = evaluateVehicleGlassDamage(
    {
      glassCrack: deform.glassCrack,
      bulletGlassHits: deform.bulletGlassHits,
      shatteredGlass: nextShatteredZones,
      shatteredPanes: ((deform.shatteredPanes ?? 0) | (car.shatteredPanes ?? 0)) >>> 0,
      partMask: car.partMask,
      detachedPanels: car.detachedPanels ?? 0,
      wrecked: Boolean(car.wrecked),
    },
    car.detachedPanels ?? 0,
    prevShatteredMask,
    { paneGeometry: car.paneGeometry },
  )

  let emitResult: GlassShatterEmitResult | null = null
  if (glassEval.newlyShattered.length > 0 && hooks && (hooks.crumbs || hooks.audio)) {
    emitResult = emitGlassShatterShards(
      hooks.crumbs ?? null,
      glassEval.newlyShattered,
      car,
      hooks.audio ?? null,
    )
  }

  const paneState = glassEval.panes.find((p) => p.pane.paneId === hit.paneId)
  return {
    hit,
    glassType: hit.glassType,
    shattered: paneState ? paneState.shattered : ((glassEval.shatteredPaneMask >>> hit.paneId) & 1) !== 0,
    crackWebCount: paneState?.crackWebCount ?? 0,
    glassEval,
    emitResult,
  }
}
