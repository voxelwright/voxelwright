// Vehicle-agnostic WebGPU pipeline & asset manager for sculpted glTF 2.0 cars (#2162, #2163).
// All pipelines route through `pipeline-registry.ts` (`createRenderPipelineAsync`, `warmPhase: 'first5m'`).
// Keeps settled opaque Early-Z pipelines (`LOD_DITHER = 0`, zero discard) strictly separate from
// dithered LOD cross-fade pipelines (`LOD_DITHER = 1`), skips detached panels and shattered panes
// via contiguous `batch.partRanges` with zero `discard`, and pre-sizes pose buffers for 256 instances.
import type { createHuskGpu } from './husk-view.ts'
import type { HuskStreetInput } from './husk-street.ts'
import type { HuskCarPose, HuskPlanned } from './husk-car.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import type { DeformState } from './crash-field.ts'
import { createVehicleDamageBridge, extractCarDeformState } from './vehicle-damage-bridge.ts'
import { DetachedWheelTracker } from './vehicle-damage-wheels.ts'
import { streetSculptSource, withReleaseAssets } from './sculpted-car-release.ts'
import {
  defaultSculptedCarManifest,
  getSculptedCarManifest,
  type SculptedCarManifest,
  type ShippedSculptedPackage,
  type Vec3,
} from './sculpted-car-manifest.ts'
import {
  sculptedDriverCabin,
  sculptedSeatPlaces,
  sculptedSteeringGripLocal,
  sculptedWheelKey,
  type SculptedDriverTelemetry,
} from './sculpted-car-rig.ts'
import type {
  SculptedCrossFadeDraw,
  SculptedModelDrawStats,
  SculptedCarRuntime,
  SculptedCarRuntimeOptions,
} from './sculpted-car-runtime/types.ts'
import { createModelSlots } from './sculpted-car-runtime/slots.ts'
import { createCarBindings } from './sculpted-car-runtime/bindings.ts'
import { hasAnyLoadedTier, type RuntimeState } from './sculpted-car-runtime/model.ts'
import { createCarPipelines } from './sculpted-car-runtime/pipelines.ts'
import { createResidency } from './sculpted-car-runtime/residency.ts'
import { applyLodControls, planTier, selectTiers } from './sculpted-car-runtime/lod.ts'
import { drawStats, emptyDrawStats, totalDrawStats } from './sculpted-car-runtime/stats.ts'
import { createInstancePlanner, resetInstances } from './sculpted-car-runtime/instances.ts'
import { createRigDamage } from './sculpted-car-runtime/damage.ts'
import { createDamageEffects } from './sculpted-car-runtime/effects.ts'
import { createPoseStaging } from './sculpted-car-runtime/poses.ts'
import { createColorPass } from './sculpted-car-runtime/draw.ts'
import { createShadowPass } from './sculpted-car-runtime/shadows.ts'
import { plates } from './vehicle-plates.ts'

export { SCULPTED_MAX_INSTANCES } from './sculpted-car-runtime/types.ts'
export type {
  SculptedCarRuntime,
  SculptedCarRuntimeOptions,
  SculptedCrossFadeDraw,
  SculptedLoadAssetResult,
  SculptedLodControls,
  SculptedModelDrawStats,
  SculptedStreamStats,
} from './sculpted-car-runtime/types.ts'
export { decodeSculptedGlbOffThread } from './sculpted-car-runtime/decode.ts'

/**
 * Creates a unified, vehicle-agnostic WebGPU runtime for one or more opted-in sculpted car ids.
 * Returns `null` when no registered sculpted car ids are requested so stock HSK1 paths allocate nothing.
 */
export function createSculptedCarRuntime(
  device: GPUDevice,
  gpu: ReturnType<typeof createHuskGpu>,
  uniform: GPUBuffer,
  requestedIds: readonly string[],
  opts: SculptedCarRuntimeOptions = {},
): SculptedCarRuntime | null {
  const shippedList = opts.shipped ?? opts.shippedSculpts
  const variant = opts.maxL0 === 0 ? 'phone' : 'desktop'
  const shippedById = new Map<string, ShippedSculptedPackage>()
  for (const pkg of shippedList ?? []) {
    if (pkg && streetSculptSource(pkg, variant) === 'vlod1') shippedById.set(pkg.id, pkg)
  }
  const manifests: SculptedCarManifest[] = []
  const seen = new Set<string>()
  for (let i = 0; i < requestedIds.length; i++) {
    const id = requestedIds[i]
    if (seen.has(id)) continue
    const shippedPkg = shippedById.get(id)
    const manifest = getSculptedCarManifest(id) ?? (shippedPkg ? defaultSculptedCarManifest(id, shippedPkg.fit) : null)
    if (!manifest) continue
    seen.add(id)
    manifests.push(shippedPkg ? manifest : withReleaseAssets(manifest, shippedList))
  }
  if (!manifests.length) return null

  const damageBridge = createVehicleDamageBridge(device, opts.damageBridge)
  const bindings = createCarBindings(device, gpu, uniform, damageBridge)
  const { slots, byId } = createModelSlots(device, manifests, shippedById, opts, damageBridge, bindings.createShadowGroup)
  const detachedWheelTracker = new DetachedWheelTracker()
  const state: RuntimeState = {
    device, slots, byId, damageBridge, detachedWheelTracker,
    unloaded: false,
    frame: {
      number: 0,
      velocityFlag: 0,
      worldGroup: null,
      wheels: undefined,
      rain: 0,
      simTimeSec: 0,
      dtSec: 1 / 60,
    },
  }
  const { frame } = state
  const hasVlodModels = slots.some((s) => s.vlodMode)
  const { pipes, warm, ghosts } = createCarPipelines(state, gpu, bindings, hasVlodModels)
  const residency = createResidency(state, gpu, opts, bindings)
  const { loadModel, readAhead, ensureHiLoaded, evictModel, tickStreams, destroyAllTiers } = residency
  const damage = createRigDamage(frame)
  const effects = createDamageEffects(detachedWheelTracker)
  const { planInstances } = createInstancePlanner(damageBridge)
  const { hasDetachedWheels, stagePoses, evaluateProbeSkyCover } = createPoseStaging(state, damage, effects)
  const { tallyDraws, draw, ghosts: ghostDraws } = createColorPass(state, pipes, bindings)
  const { beginCastShadows, castShadow, finishCast, recordShadow } = createShadowPass(state, pipes, bindings, damage)
  let frameAdvancedSincePrepare = false
  const ownedWheelIds = new Set<number>()

  function resetFrame(): void {
    ownedWheelIds.clear()
    effects.reset()
    damageBridge.beginFrame()
    // The shadows are cast between this and `beginPrepare`, and must read the panel angles that prepare will draw (#2590).
    if (!frameAdvancedSincePrepare) frame.number++
    frameAdvancedSincePrepare = true
    for (const slot of slots) {
      resetInstances(slot)
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.damagedCastCascades[0].length = 0
      slot.damagedCastCascades[1].length = 0
      slot.shadowDetachedWheels.length = 0
      slot.shadowDrawsNow = 0
      slot.preparedThisFrame = false
      slot.nearestPlannedDistM = Infinity
    }
  }

  function planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) return
    ownedWheelIds.add(sculptedWheelKey(planned.car.key))
    planTier(slot, planned, heroCarKey)
  }

  function beginPrepare(input: HuskStreetInput, worldGroup: GPUBindGroup): void {
    if (!frameAdvancedSincePrepare) {
      damageBridge.beginFrame()
      frame.number++
    }
    frameAdvancedSincePrepare = false
    plates.beginFrame()
    effects.reset()
    frame.worldGroup = worldGroup
    frame.wheels = input.wheels
    frame.rain = input.rain ?? 0
    frame.simTimeSec = typeof input.simTimeSec === 'number' && Number.isFinite(input.simTimeSec) ? input.simTimeSec : frame.number / 60
    frame.dtSec = typeof input.dtSec === 'number' && Number.isFinite(input.dtSec) && input.dtSec > 0 ? input.dtSec : 1 / 60
    frame.velocityFlag = input.writeVelocity ? 1 : 0
    if (input.livePieceIds && detachedWheelTracker.count > 0) {
      detachedWheelTracker.pruneDespawned(input.livePieceIds)
    } else if (input.livePieceById && detachedWheelTracker.count > 0) {
      const lookup = input.livePieceById
      detachedWheelTracker.pruneDespawned((id) => Boolean(typeof lookup === 'function' ? lookup(id) : lookup.has(id)))
    }
  }

  function prepareModel(
    modelId: string,
    shown: readonly HuskPlanned[],
    input: HuskStreetInput,
    origin: Vec3,
    driver?: SculptedDriverTelemetry,
    fading?: readonly SculptedCrossFadeDraw[],
    deformOf: (car: HuskCarPose) => DeformState | undefined = extractCarDeformState,
    allPlanned?: readonly HuskPlanned[],
    paintOf?: (car: HuskCarPose) => HuskPaintOverride | null | undefined,
  ): SculptedModelDrawStats {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) {
      return emptyDrawStats()
    }

    resetInstances(slot)
    slot.preparedThisFrame = true
    const hasDetached = hasDetachedWheels(slot, origin, input)
    const { effectiveShown, fadeList } = selectTiers(slot, residency, shown, input, driver, fading, allPlanned, () => ghosts(input.format, input.writeVelocity ? 1 : 0))
    if (!effectiveShown.length && !fadeList && !hasDetached) {
      return emptyDrawStats()
    }

    const resolvedMeta = planInstances(slot, effectiveShown, fadeList, deformOf)
    bindings.bindSlot(slot, input)
    stagePoses(slot, resolvedMeta, input, origin, deformOf, driver, paintOf)
    return tallyDraws(slot, input.glassSplit)
  }

  function repairVehicle(carKey: number): void {
    // Orphan still-live detached street wheel pieces instead of unbinding them so they remain
    // sculpted GLB wheels (meshDrawn = true, zero voxel pop-back) until the solver despawns them (#2189).
    detachedWheelTracker.repairVehicle(carKey, { orphanLive: true })
    for (const slot of slots) {
      slot.panelSprings.delete(carKey)
      if (slot.glassPaneMasks.has(carKey)) slot.glassPaneMasks.set(carKey, 0)
      slot.carShreddedTires.delete(carKey)
    }
  }

  function unload(): void {
    if (state.unloaded) return
    state.unloaded = true
    readAhead(null)
    ownedWheelIds.clear()
    effects.reset()
    detachedWheelTracker.clear()
    for (const slot of slots) {
      slot.hiSeq++
      slot.modelParamsBuf.destroy()
      slot.dynamicBuf.destroy()
      slot.crashMetaBuf.destroy()
      slot.shadowBuf.destroy()
      slot.shadowCrashMetaBuf.destroy()
      slot.damagedShadowGroups = new WeakMap()
      slot.instCrashViews.fill(null)
      slot.instPrevCrashViews.fill(null)
      slot.shadowCrashViews.fill(null)
      slot.history.clear()
      slot.panelSprings.clear()
      slot.glassPaneMasks.clear()
      slot.carShreddedTires.clear()
      slot.lod.reset()
      destroyAllTiers(slot)
    }
    damageBridge.destroy()
  }

  return {
    activeIds: slots.map((s) => s.id),
    damageBridge,
    detachedWheelTracker,
    hasVlodModels,
    handles: (id) => byId.has(id),
    manifestFor: (id) => byId.get(id)?.manifest ?? null,
    paintFallbackFor: (id) => byId.get(id)?.manifest.paintFallbackRgb ?? null,
    cabinFracFor: (id) => byId.get(id)?.manifest.cabinFrac ?? null,
    paneGeometryFor: (id) => byId.get(id)?.paneGeometry ?? null,
    understructureAnchorsFor: (id) => byId.get(id)?.understructureAnchors ?? null,
    wheelSparks: effects.wheelSparks,
    repairVehicle,
    warm,
    loadModel,
    readAhead,
    ensureHiLoaded,
    evictModel,
    resetFrame,
    tickStreams,
    sweepDamage: () => damageBridge.sweep(),
    damageBridgeStats: () => damageBridge.stats(),
    planCar,
    evaluateProbeSkyCover: (probePos, skyLos, dtSec, cameraCut, editSeq = 0, roadEpoch = 0, probeSize = null, probeOff = null) =>
      evaluateProbeSkyCover(
        probePos,
        skyLos,
        dtSec,
        frameAdvancedSincePrepare ? frame.number : frame.number + 1,
        cameraCut,
        editSeq,
        roadEpoch,
        probeSize,
        probeOff,
      ),
    beginPrepare,
    prepareModel,
    draw,
    glassReactiveReady: () => Boolean(pipes.glass1React),
    ghosts: ghostDraws,
    beginCastShadows,
    castShadow,
    finishCast,
    recordShadow,
    ownsWheel: (wheelId) => ownedWheelIds.has(wheelId),
    driverCabinFor(modelId, size, baseCabin) {
      const slot = byId.get(modelId)
      if (!slot || !hasAnyLoadedTier(slot)) return undefined
      return sculptedDriverCabin(size, baseCabin, slot.manifest)
    },
    seatPlacesFor(modelId, size) {
      const slot = byId.get(modelId)
      return slot && hasAnyLoadedTier(slot) ? sculptedSeatPlaces(size, slot.manifest) : undefined
    },
    steeringGripLocalFor(modelId, size, steerRad) {
      const slot = byId.get(modelId)
      if (!slot || !hasAnyLoadedTier(slot)) return null
      return sculptedSteeringGripLocal(size, steerRad, slot.manifest)
    },
    statsFor(modelId) {
      const slot = byId.get(modelId)
      if (!slot) return null
      return drawStats(slot)
    },
    streamStatsFor(modelId) {
      const slot = byId.get(modelId)
      if (!slot) return null
      return {
        vlodMode: slot.vlodMode,
        hiState: slot.hiStream.state,
        hiError: slot.hiError,
        hiLoads: slot.hiStream.loads,
        hiEvictions: slot.hiStream.evictions,
        farSeconds: slot.hiStream.farSeconds,
        baseGpuBytes: slot.baseGpuBytes,
        hiGpuBytes: slot.hiGpuBytes,
        byTier: slot.lastByTier,
        activeTransitions: slot.lastActiveTransitions,
        l0HeldAtL1: slot.lastL0HeldAtL1,
        nearestDistM: slot.lastNearestDistM,
        ditherDraws: slot.ditherDrawsNow,
      }
    },
    setLodControlsFor(modelId, controls) {
      const slot = byId.get(modelId)
      if (!slot) return false
      applyLodControls(slot, controls, residency)
      return true
    },
    totalStats() {
      return totalDrawStats(slots)
    },
    unload,
  }
}
