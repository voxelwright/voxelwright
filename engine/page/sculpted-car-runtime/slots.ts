import { SCULPTED_CRASH_META_WORDS, type VehicleDamageBridge } from '../vehicle-damage-bridge.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import {
  createSculptedHiStreamTracker,
  SCULPTED_HI_EVICT_HOLD_SEC,
  SculptedLodController,
} from '../sculpted-car-lod.ts'
import {
  resolveSculptedCarAssets,
  type SculptedCarManifest,
  type ShippedSculptedPackage,
} from '../sculpted-car-manifest.ts'
import { SCULPTED_MODEL_PARAMS_WORDS, SCULPTED_POSE_WORDS, writeSculptedModelParams } from '../sculpted-car-rig.ts'
import { SCULPTED_MAX_INSTANCES, type SculptedCarRuntimeOptions } from './types.ts'
import type { CarBindings } from './bindings.ts'
import type { SculptedModelSlot } from './model.ts'

export function createModelSlots(
  device: GPUDevice,
  manifests: readonly SculptedCarManifest[],
  shippedById: ReadonlyMap<string, ShippedSculptedPackage>,
  opts: SculptedCarRuntimeOptions,
  damageBridge: VehicleDamageBridge,
  createShadowGroup: CarBindings['createShadowGroup'],
) {
  const defaultCap = opts.maxL0 === 0 ? 48 : SCULPTED_MAX_INSTANCES
  const maxInstances = Math.max(
    1,
    Math.min(
      SCULPTED_MAX_INSTANCES,
      typeof opts.maxInstances === 'number' && Number.isFinite(opts.maxInstances)
        ? Math.floor(opts.maxInstances)
        : defaultCap,
    ),
  )
  const createPoseBuffer = (label: string, cap: number): GPUBuffer =>
    device.createBuffer({
      label,
      size: cap * SCULPTED_POSE_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })

  const createCrashMetaBuffer = (label: string, cap: number): GPUBuffer =>
    device.createBuffer({
      label,
      size: cap * SCULPTED_CRASH_META_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })

  const slots: SculptedModelSlot[] = []
  const byId = new Map<string, SculptedModelSlot>()
  const defaultEvictHoldSec = typeof opts.vlodEvictHoldSec === 'number' && Number.isFinite(opts.vlodEvictHoldSec) && opts.vlodEvictHoldSec > 0
    ? opts.vlodEvictHoldSec
    : SCULPTED_HI_EVICT_HOLD_SEC

  for (const manifest of manifests) {
    const assets = resolveSculptedCarAssets(manifest, opts.query, opts.baseHref, shippedById.get(manifest.id), opts.maxL0 === 0)
    const paramsData = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), manifest)
    const modelParamsBuf = device.createBuffer({
      label: `sculpted-params-${manifest.id}`,
      size: SCULPTED_MODEL_PARAMS_WORDS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(modelParamsBuf, 0, paramsData)

    const dynamicBuf = createPoseBuffer(`sculpted-poses-${manifest.id}`, maxInstances)
    const crashMetaBuf = createCrashMetaBuffer(`sculpted-crash-meta-${manifest.id}`, maxInstances)
    const shadowBuf = createPoseBuffer(`sculpted-shadow-poses-${manifest.id}`, maxInstances)
    const shadowCrashMetaBuf = createCrashMetaBuffer(`sculpted-shadow-crash-meta-${manifest.id}`, maxInstances)
    const slot: SculptedModelSlot = {
      id: manifest.id,
      manifest,
      assets,
      modelParamsBuf,
      tiers: Array.from({ length: SCULPTED_LOD_COUNT }, () => null),
      understructure: null,
      understructureAnchors: manifest.understructureAnchors
        ? {
          radiatorAnchor: manifest.understructureAnchors.radiatorAnchor ?? null,
          engineBaySteamAnchor: manifest.understructureAnchors.engineBaySteamAnchor ?? null,
        }
        : null,
      paneGeometry: null,
      dynamicBuf,
      dynamicCap: maxInstances,
      cpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      crashMetaBuf,
      crashMetaCpu: new Float32Array(maxInstances * SCULPTED_CRASH_META_WORDS),
      shadowBuf,
      shadowCap: maxInstances,
      shadowCrashMetaBuf,
      shadowCrashMetaCpu: new Float32Array(maxInstances * SCULPTED_CRASH_META_WORDS),
      shadowGroup: createShadowGroup(manifest.id, shadowBuf, shadowCrashMetaBuf, damageBridge.fallbackView, 'intact'),
      damagedShadowGroups: new WeakMap(),
      sunCpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      instPartMask: new Uint32Array(maxInstances),
      instShatteredGlass: new Uint8Array(maxInstances),
      instShatteredPanes: new Uint16Array(maxInstances),
      instUnderstructureMask: new Uint8Array(maxInstances),
      instCrashViews: Array.from({ length: maxInstances }, () => null),
      instPrevCrashViews: Array.from({ length: maxInstances }, () => null),
      detachedWheelRange: { first: 0, count: 0 },
      detachedWheelCorners: new Uint8Array(maxInstances),
      detachedWheelShredded: new Uint8Array(maxInstances),
      shadowLod: new Uint8Array(maxInstances),
      shadowDistM: new Float32Array(maxInstances),
      shadowPartMask: new Uint32Array(maxInstances),
      shadowShatteredGlass: new Uint8Array(maxInstances),
      shadowCrashViews: Array.from({ length: maxInstances }, () => null),
      shadowDetachedWheels: [],
      shadowDetachedWheelCorners: new Uint8Array(maxInstances),
      shadowDetachedWheelShredded: new Uint8Array(maxInstances),
      lod: new SculptedLodController({ ...(opts.maxL0 !== undefined ? { maxL0: Math.max(0, Math.floor(opts.maxL0)) } : {}) }),
      hiStream: createSculptedHiStreamTracker(),
      vlodMode: Boolean(assets.vlodBase),
      hiSeq: 0,
      baseSeq: 0,
      hiError: null,
      hiPinned: false,
      allowEvict: true,
      evictHoldSec: defaultEvictHoldSec,
      fadeEnabled: true,
      forceTier: null,
      baseGpuBytes: 0,
      hiGpuBytes: 0,
      baseRig: null,
      lastEye: null,
      lastStepMs: 0,
      preparedThisFrame: false,
      nearestPlannedDistM: Infinity,
      lastByTier: [0, 0, 0, 0, 0, 0],
      lastActiveTransitions: 0,
      lastL0HeldAtL1: 0,
      lastNearestDistM: Infinity,
      ditherDrawsNow: 0,
      history: new Map(),
      panelSprings: new Map(),
      glassPaneMasks: new Map(),
      carShreddedTires: new Map(),
      ordered: [],
      settledRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      damagedSettledRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      fadingRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      damagedFadingRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      castCascades: [[], []],
      damagedCastCascades: [[], []],
      totalCount: 0,
      carCount: 0,
      settledCount: 0,
      damagedSettledCount: 0,
      fadingCount: 0,
      damagedFadingCount: 0,
      ghosts: false,
      casts: 0,
      boundLightBuf: null,
      boundKnobBuf: null,
      drawsNow: 0,
      solidDrawsNow: 0,
      trianglesNow: 0,
      shadowDrawsNow: 0,
      damagedCarsNow: 0,
      damagedDrawsNow: 0,
      understructureDrawsNow: 0,
      detachedWheelDrawsNow: 0,
    }
    slots.push(slot)
    byId.set(manifest.id, slot)
  }

  return { slots, byId }
}
