// Vehicle-agnostic sculpted-car glass cracking, threshold pane shattering, ceramic-frit border
// retention, decoded pane geometry extraction, tumbling tempered-glass shard emission, door-pane
// inheritance, and 1st-person cockpit windshield rain-clip sync (#2186, Wave 3.2).
// Zero DOM or WebGPU dependencies at module load (runs identically in Node, workers, and browser).
import {
  projectWindshieldMask,
  type WindshieldMaskPolygon,
} from './cockpit.ts'
import type { Crumbs } from './crumbs.ts'
import type { View } from './march.ts'
import {
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecoded,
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
  type SculptedHiddenMask,
} from './vehicle-damage-map.ts'
import { VEHICLE_GLASS_CRACK_SPEC } from './vehicle-damage-wgsl.ts'
import { VEHICLE_PBR_GLASS_SPEC } from './vehicle-pbr-glass.ts'

export {
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  VEHICLE_GLASS_CRACK_SPEC,
}

/** Single-owner shatter severity threshold (`0.72` from `vehicle-damage-map.ts`; `>= 0.72`, including `1.0`, shatters cleanly). */
export const VEHICLE_GLASS_SHATTER_THRESHOLD = SCULPTED_GLASS_SHATTER_THRESHOLD
/** Crack severity no-op epsilon matching `vehicleDamageGlassCrack` in `vehicle-damage-wgsl.ts`. */
export const VEHICLE_GLASS_CRACK_EPS = VEHICLE_GLASS_CRACK_SPEC.crackNoopEps
/** Ceramic-frit optical role code (`m.flags.w == 7.0`) matching `VEHICLE_PBR_GLASS_SPEC.fritOpticalRole`. */
export const VEHICLE_GLASS_FRIT_OPTICAL_ROLE = VEHICLE_PBR_GLASS_SPEC.fritOpticalRole

const ALL_GLASS_ZONES = 0x0f
const DEFAULT_CAR_SIZE_CELLS: Vec3 = Object.freeze([44, 14, 19])
const VERTEX_FLOATS = SCULPTED_VERTEX_STRIDE >> 2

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
  /** Existing 4-bit shattered glass zone bitmask (`0..0xf`). */
  readonly shatteredGlass?: number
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
}

export interface VehicleGlassPaneState {
  readonly pane: SculptedGlassPaneSpec
  /** Bit `1 << pane.paneId` matching `SCULPTED_PANE_ID` and `SculptedHiddenMask.hiddenPaneMask`. */
  readonly paneBit: number
  /** Clamped crack severity `[0, 1]` from durable `glassCrack[pane.zone]`. */
  readonly crack: number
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

export interface SculptedPaneBoundsMeters {
  readonly paneId: number
  readonly minMeters: readonly [number, number, number]
  readonly maxMeters: readonly [number, number, number]
  readonly centerMeters: readonly [number, number, number]
  readonly radiusMeters: number
  readonly triangles: number
}

/** Exact vehicle-agnostic glass pane geometry extracted from a decoded sculpted GLB (`extractSculptedPaneGeometry`). */
export interface SculptedPaneGeometry {
  readonly byPaneId: Readonly<Record<number, SculptedPaneBoundsMeters>>
  /** Measured 4-corner windshield aperture loop `[BL, BR, TR, TL]` in authored GLB meters, or `null` if no windshield pane exists. */
  readonly windshieldCornersMeters: readonly [Vec3, Vec3, Vec3, Vec3] | null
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

  for (let i = 0; i < SCULPTED_GLASS_PANES.length; i++) {
    const pane = SCULPTED_GLASS_PANES[i]
    const paneBit = (1 << pane.paneId) >>> 0
    const crack = zoneCracks[pane.zone]

    const ownerPanelDetached =
      pane.ownerPanel !== null && ((mergedDetachedPanels >>> pane.ownerPanel) & 1) !== 0
    const ownerPartHidden =
      pane.ownerPanel !== null && ((hiddenMask.partMask >>> pane.ownerPartId) & 1) === 0
    const detachedWithDoor = ownerPanelDetached || ownerPartHidden

    const zoneShattered = ((effectiveZoneMask >>> pane.zone) & 1) !== 0 || fixedGlassCleared
    const shattered = !detachedWithDoor && zoneShattered
    const hidden = detachedWithDoor || shattered || ((hiddenMask.hiddenPaneMask >>> pane.paneId) & 1) !== 0
    const cracked = !hidden && crack > VEHICLE_GLASS_CRACK_EPS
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
      paneBit,
      crack,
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
  hiddenMask: Pick<SculptedHiddenMask, 'partMask' | 'shatteredGlass'> & { readonly tierKind?: SculptedTierKind },
  isFritRange?: (range: SculptedPartRange, index: number) => boolean,
  out: SculptedVisibleSpan[] = [],
  options: SculptedGlassRangeFilterOptions = {},
): SculptedVisibleSpan[] {
  const batchGlass = options.batchGlass ?? true
  const tierKind = options.tierKind ?? hiddenMask.tierKind ?? 'hero'
  const skipShatteredPanes = batchGlass || tierKind === 'coarse'
  if (!isFritRange) {
    return sculptedVisiblePartRanges(ranges, hiddenMask.partMask, hiddenMask.shatteredGlass, skipShatteredPanes, out)
  }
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

// ── Decoded GLB Glass Pane Geometry Extraction (Vehicle-Agnostic) ────────────

/**
 * Extracts exact vehicle-agnostic glass pane bounds, centroids, and the 4-corner windshield aperture
 * loop (`[BL, BR, TR, TL]` in authored GLB meters) directly from decoded `paneId` vertices.
 * Prefers transmissive glass batches (`batch.glass === true`) and falls back to opaque batches carrying
 * `paneId > 0` for coarse LOD tiers. Zero hardcoded vehicle dimensions.
 */
export function extractSculptedPaneGeometry(
  decoded: Pick<SculptedCarDecoded, 'geo' | 'indices' | 'batches'>,
): SculptedPaneGeometry {
  const f32 = new Float32Array(decoded.geo)
  const indices = decoded.indices
  const hasGlassBatches = decoded.batches.some(
    (b) => b.glass && b.partRanges.some((r) => r.paneId > 0 && r.count > 0),
  )

  interface PaneAcc {
    minX: number; minY: number; minZ: number
    maxX: number; maxY: number; maxZ: number
    triangles: number
  }
  const accs = new Map<number, PaneAcc>()
  const wsRanges: { first: number; count: number }[] = []

  for (let bi = 0; bi < decoded.batches.length; bi++) {
    const batch = decoded.batches[bi]
    if (hasGlassBatches && !batch.glass) continue
    for (let ri = 0; ri < batch.partRanges.length; ri++) {
      const r = batch.partRanges[ri]
      if (r.paneId <= 0 || r.count <= 0) continue
      let acc = accs.get(r.paneId)
      if (!acc) {
        acc = {
          minX: Infinity, minY: Infinity, minZ: Infinity,
          maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity,
          triangles: 0,
        }
        accs.set(r.paneId, acc)
      }
      acc.triangles += Math.floor(r.count / 3)
      if (r.paneId === SCULPTED_PANE_ID.WINDSHIELD) {
        wsRanges.push({ first: r.first, count: r.count })
      }
      const end = Math.min(indices.length, r.first + r.count)
      for (let ii = r.first; ii < end; ii++) {
        const base = indices[ii] * VERTEX_FLOATS
        const x = f32[base], y = f32[base + 1], z = f32[base + 2]
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
        if (x < acc.minX) acc.minX = x
        if (x > acc.maxX) acc.maxX = x
        if (y < acc.minY) acc.minY = y
        if (y > acc.maxY) acc.maxY = y
        if (z < acc.minZ) acc.minZ = z
        if (z > acc.maxZ) acc.maxZ = z
      }
    }
  }

  const byPaneId: Record<number, SculptedPaneBoundsMeters> = {}
  for (const [paneId, acc] of accs) {
    if (!Number.isFinite(acc.minX)) continue
    const dx = acc.maxX - acc.minX
    const dy = acc.maxY - acc.minY
    const dz = acc.maxZ - acc.minZ
    byPaneId[paneId] = Object.freeze({
      paneId,
      minMeters: Object.freeze([acc.minX, acc.minY, acc.minZ] as const),
      maxMeters: Object.freeze([acc.maxX, acc.maxY, acc.maxZ] as const),
      centerMeters: Object.freeze([
        (acc.minX + acc.maxX) * 0.5,
        (acc.minY + acc.maxY) * 0.5,
        (acc.minZ + acc.maxZ) * 0.5,
      ] as const),
      radiusMeters: Math.max(0.12, Math.hypot(dx, dy, dz) * 0.42),
      triangles: acc.triangles,
    })
  }

  let windshieldCornersMeters: readonly [Vec3, Vec3, Vec3, Vec3] | null = null
  const ws = byPaneId[SCULPTED_PANE_ID.WINDSHIELD]
  if (ws && wsRanges.length > 0) {
    const minY = ws.minMeters[1]
    const maxY = ws.maxMeters[1]
    const spanY = Math.max(1e-4, maxY - minY)
    const botCut = minY + spanY * 0.14
    const topCut = maxY - spanY * 0.14
    let botXSum = 0, botCount = 0, botMinZ = Infinity, botMaxZ = -Infinity
    let topXSum = 0, topCount = 0, topMinZ = Infinity, topMaxZ = -Infinity
    for (let ri = 0; ri < wsRanges.length; ri++) {
      const { first, count } = wsRanges[ri]
      const end = Math.min(indices.length, first + count)
      for (let ii = first; ii < end; ii++) {
        const base = indices[ii] * VERTEX_FLOATS
        const x = f32[base], y = f32[base + 1], z = f32[base + 2]
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
        if (y <= botCut) {
          botXSum += x
          botCount++
          if (z < botMinZ) botMinZ = z
          if (z > botMaxZ) botMaxZ = z
        }
        if (y >= topCut) {
          topXSum += x
          topCount++
          if (z < topMinZ) topMinZ = z
          if (z > topMaxZ) topMaxZ = z
        }
      }
    }
    const xBot = botCount > 0 ? botXSum / botCount : ws.maxMeters[0]
    const xTop = topCount > 0 ? topXSum / topCount : ws.minMeters[0]
    const zBotMin = Number.isFinite(botMinZ) ? botMinZ : ws.minMeters[2]
    const zBotMax = Number.isFinite(botMaxZ) ? botMaxZ : ws.maxMeters[2]
    const zTopMin = Number.isFinite(topMinZ) ? topMinZ : ws.minMeters[2]
    const zTopMax = Number.isFinite(topMaxZ) ? topMaxZ : ws.maxMeters[2]
    if (zBotMax > zBotMin && zTopMax > zTopMin && maxY > minY) {
      windshieldCornersMeters = Object.freeze([
        Object.freeze([xBot, minY, zBotMin] as const),
        Object.freeze([xBot, minY, zBotMax] as const),
        Object.freeze([xTop, maxY, zTopMax] as const),
        Object.freeze([xTop, maxY, zTopMin] as const),
      ] as const)
    }
  }

  return Object.freeze({
    byPaneId: Object.freeze(byPaneId),
    windshieldCornersMeters,
  })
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
  const local = paneLocalCenterCells(paneId, [len, height, width], pose.manifest, pose.paneGeometry)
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
