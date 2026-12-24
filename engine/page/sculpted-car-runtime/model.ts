import type { HuskLoaded } from '../husk-view.ts'
import type { HuskStreetInput } from '../husk-street.ts'
import type { HuskPlanned } from '../husk-car.ts'
import type { VehicleDamageBridge } from '../vehicle-damage-bridge.ts'
import type { PanelSpringState } from '../vehicle-damage-panels.ts'
import type { DetachedWheelTracker } from '../vehicle-damage-wheels.ts'
import type { SculptedPaneGeometry } from '../sculpted-car-measure.ts'
import {
  SCULPTED_LOD_COUNT,
  type SculptedDecodedBatch,
  type SculptedDecodedInfo,
  type SculptedRigBone,
  type SculptedTierKind,
  type SculptedUnderstructureAnchors,
} from '../sculpted-car-decode.ts'
import type { SculptedLodController, SculptedHiStreamTracker } from '../sculpted-car-lod.ts'
import type { ResolvedSculptedCarAssets, SculptedCarManifest } from '../sculpted-car-manifest.ts'

export interface TierInstanceRange {
  first: number
  count: number
}

export interface RuntimeBatch extends SculptedDecodedBatch {
  group?: GPUBindGroup
  damagedGroups?: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>
}

export interface TierTiming {
  fetchMs: number
  decodeMs: number
  stageMs: number
  geometryBytes: number
  textureBytes: number
  materialBytes: number
}

export interface SculptedTierMesh {
  readonly tierKind: SculptedTierKind
  readonly info: SculptedDecodedInfo
  readonly rig: readonly SculptedRigBone[]
  readonly batches: RuntimeBatch[]
  readonly shadowCount: number
  readonly model: HuskLoaded
  readonly views: GPUTextureView[]
  readonly clamp: readonly boolean[]
  readonly timing: TierTiming
  readonly url: string
  /** True when this tier owns `model.frame` and `model.textures` (false for VLOD1 L2..L4 sharing L1's tables). */
  readonly ownsShared: boolean
}

interface PoseHistory {
  at: number
  readonly m: Float32Array
  ox: number
  oy: number
  oz: number
}

export interface SculptedModelSlot {
  readonly id: string
  readonly manifest: SculptedCarManifest
  readonly assets: ResolvedSculptedCarAssets
  readonly modelParamsBuf: GPUBuffer
  /** Fixed L0..L4 tier slots (null when unloaded/absent; never shifted across LOD indices). */
  readonly tiers: (SculptedTierMesh | null)[]
  /** Optional mechanical under-structure GLB mesh revealed selectively on damage/door open (0 intact draws, #2188). */
  understructure: SculptedTierMesh | null
  /** Extracted or manifest-supplied radiator & engine-bay effect anchors (meters). */
  understructureAnchors: SculptedUnderstructureAnchors | null
  /** Measured decoded glass pane geometry & 4-corner windshield aperture from L0 hero GLB (#2186). */
  paneGeometry: SculptedPaneGeometry | null
  readonly dynamicBuf: GPUBuffer
  readonly dynamicCap: number
  readonly cpu: Float32Array
  readonly crashMetaBuf: GPUBuffer
  readonly crashMetaCpu: Float32Array
  readonly shadowBuf: GPUBuffer
  readonly shadowCap: number
  readonly shadowCrashMetaBuf: GPUBuffer
  readonly shadowCrashMetaCpu: Float32Array
  readonly shadowGroup: GPUBindGroup
  damagedShadowGroups: WeakMap<GPUTextureView, GPUBindGroup>
  readonly sunCpu: Float32Array
  readonly instPartMask: Uint32Array
  readonly instShatteredGlass: Uint8Array
  /** Per-instance bullet-shattered pane bits (`SCULPTED_PANE_ID`), skipped beside the zone bits in `instShatteredGlass`. */
  readonly instShatteredPanes: Uint16Array
  readonly instUnderstructureMask: Uint8Array
  readonly instCrashViews: (GPUTextureView | null)[]
  readonly instPrevCrashViews: (GPUTextureView | null)[]
  readonly detachedWheelRange: TierInstanceRange
  readonly detachedWheelCorners: Uint8Array
  readonly detachedWheelShredded: Uint8Array
  readonly shadowLod: Uint8Array
  readonly shadowDistM: Float32Array
  readonly shadowPartMask: Uint32Array
  readonly shadowShatteredGlass: Uint8Array
  readonly shadowCrashViews: (GPUTextureView | null)[]
  readonly shadowDetachedWheels: number[]
  readonly shadowDetachedWheelCorners: Uint8Array
  readonly shadowDetachedWheelShredded: Uint8Array
  readonly lod: SculptedLodController
  readonly hiStream: SculptedHiStreamTracker
  vlodMode: boolean
  hiSeq: number
  /** The newest base load: an older one, or one evicted since, publishes nothing. */
  baseSeq: number
  hiError: string | null
  hiPinned: boolean
  allowEvict: boolean
  evictHoldSec: number
  fadeEnabled: boolean
  forceTier: number | null
  baseGpuBytes: number
  hiGpuBytes: number
  baseRig: readonly SculptedRigBone[] | null
  lastEye: [number, number, number] | null
  lastStepMs: number
  preparedThisFrame: boolean
  nearestPlannedDistM: number
  lastByTier: readonly number[]
  lastActiveTransitions: number
  lastL0HeldAtL1: number
  lastNearestDistM: number
  ditherDrawsNow: number
  readonly history: Map<number, PoseHistory>
  readonly panelSprings: Map<number, PanelSpringState>
  readonly glassPaneMasks: Map<number, number>
  readonly carShreddedTires: Map<number, number>
  readonly ordered: HuskPlanned[]
  readonly settledRanges: TierInstanceRange[]
  readonly damagedSettledRanges: TierInstanceRange[]
  readonly fadingRanges: TierInstanceRange[]
  readonly damagedFadingRanges: TierInstanceRange[]
  readonly castCascades: [number[], number[]]
  readonly damagedCastCascades: [number[], number[]]
  totalCount: number
  carCount: number
  settledCount: number
  damagedSettledCount: number
  fadingCount: number
  damagedFadingCount: number
  /** Whether a passive player's car is among the fading ones, blended (mode -3). */
  ghosts: boolean
  casts: number
  boundLightBuf: GPUBuffer | null
  boundKnobBuf: GPUBuffer | null
  drawsNow: number
  solidDrawsNow: number
  trianglesNow: number
  shadowDrawsNow: number
  damagedCarsNow: number
  damagedDrawsNow: number
  understructureDrawsNow: number
  detachedWheelDrawsNow: number
}

export const hasAnyLoadedTier = (slot: SculptedModelSlot): boolean => {
  for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
    if (slot.tiers[t]) return true
  }
  return false
}

export const resolveLoadedTierIdx = (slot: SculptedModelSlot, wanted: number): number => {
  const start = Math.max(0, Math.min(wanted, SCULPTED_LOD_COUNT - 1))
  for (let t = start; t >= 0; t--) {
    if (slot.tiers[t]) return t
  }
  for (let t = start + 1; t < SCULPTED_LOD_COUNT; t++) {
    if (slot.tiers[t]) return t
  }
  return -1
}

export const coarsestLoadedTierIdx = (slot: SculptedModelSlot): number => {
  for (let t = SCULPTED_LOD_COUNT - 1; t >= 0; t--) {
    if (slot.tiers[t]) return t
  }
  return -1
}

export interface RuntimeState {
  readonly device: GPUDevice
  readonly slots: readonly SculptedModelSlot[]
  readonly byId: ReadonlyMap<string, SculptedModelSlot>
  readonly damageBridge: VehicleDamageBridge
  readonly detachedWheelTracker: DetachedWheelTracker
  readonly frame: {
    number: number
    velocityFlag: number
    worldGroup: GPUBindGroup | null
    wheels: HuskStreetInput['wheels']
    rain: number
    simTimeSec: number
    dtSec: number
  }
  unloaded: boolean
}
