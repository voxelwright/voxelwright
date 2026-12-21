import type { createHuskGpu } from '../husk-view.ts'
import type { HuskStreetInput } from '../husk-street.ts'
import type { VehicleDamageBridge } from '../vehicle-damage-bridge.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import { SCULPTED_BINDINGS } from '../sculpted-car-shader.ts'
import { plateAtlasView } from '../vehicle-plate-atlas.ts'
import { type RuntimeBatch, type SculptedTierMesh, type SculptedModelSlot, hasAnyLoadedTier } from './model.ts'

export function createCarBindings(
  device: GPUDevice,
  gpu: ReturnType<typeof createHuskGpu>,
  uniform: GPUBuffer,
  damageBridge: VehicleDamageBridge,
) {
  const F = GPUShaderStage.FRAGMENT
  const V = GPUShaderStage.VERTEX
  const drawLayout = device.createBindGroupLayout({
    label: 'sculpted-car-draw',
    entries: [
      { binding: SCULPTED_BINDINGS.UNIFORM, visibility: F | V, buffer: {} },
      { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: F, sampler: {} },
      { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: F, buffer: {} },
      { binding: SCULPTED_BINDINGS.KNOBS, visibility: F, buffer: {} },
      { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: V | F, texture: { viewDimension: '3d' } },
      { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: V | F, sampler: {} },
      { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: F | V, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: F, sampler: {} },
      { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: F | V, buffer: {} },
      { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: V | F, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: V, texture: { viewDimension: '3d' } },
    ],
  })
  const colorLayout = device.createPipelineLayout({
    label: 'sculpted-car-color',
    bindGroupLayouts: [drawLayout, gpu.worldLayout],
  })
  const shadowModelLayout = device.createBindGroupLayout({
    label: 'sculpted-car-shadow',
    entries: [
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX, visibility: V, texture: { viewDimension: '3d' } },
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_SAMPLER, visibility: V, sampler: {} },
      { binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, visibility: V, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_META_STORAGE, visibility: V, buffer: { type: 'read-only-storage' } },
    ],
  })

  const repeatSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 8,
    addressModeU: 'repeat',
    addressModeV: 'repeat',
  })
  const clampSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 4,
  })
  const nearestSampler = device.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    mipmapFilter: 'nearest',
  })

  const createShadowGroup = (
    id: string,
    poseBuffer: GPUBuffer,
    crashMetaBuffer: GPUBuffer,
    crashView: GPUTextureView,
    tag = 'intact',
  ): GPUBindGroup =>
    device.createBindGroup({
      label: `sculpted-shadow-bg-${id}-${tag}`,
      layout: shadowModelLayout,
      entries: [
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX, resource: crashView },
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_SAMPLER, resource: damageBridge.sampler },
        { binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, resource: { buffer: poseBuffer } },
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_META_STORAGE, resource: { buffer: crashMetaBuffer } },
      ],
    })

  function createBatchBindGroup(
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    batch: RuntimeBatch,
    tubeLights: GPUBuffer,
    knobs: GPUBuffer,
    crashView: GPUTextureView,
    prevCrashView: GPUTextureView,
    tag: string,
  ): GPUBindGroup {
    const fallbackView = tier.views[tier.views.length - 1]
    const texEntry = (binding: number, idx: number): GPUBindGroupEntry => ({
      binding,
      resource: idx >= 0 && idx < tier.views.length ? tier.views[idx] : fallbackView,
    })
    const albedoIdx = batch.tex[0]
    const albedoSampler = batch.plate || (albedoIdx >= 0 && tier.clamp[albedoIdx]) ? clampSampler : repeatSampler
    return device.createBindGroup({
      layout: drawLayout,
      label: `sculpted-bg-${slot.id}-${batch.first}-${tag}`,
      entries: [
        { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: uniform } },
        batch.plate
          ? { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: plateAtlasView(device) }
          : texEntry(SCULPTED_BINDINGS.ALBEDO_TEX, batch.tex[0]),
        { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: albedoSampler },
        { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeLights } },
        { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobs } },
        texEntry(SCULPTED_BINDINGS.NORMAL_TEX, batch.tex[2]),
        texEntry(SCULPTED_BINDINGS.MATERIAL_TEX, batch.tex[1]),
        { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: crashView },
        { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: damageBridge.sampler },
        { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: slot.dynamicBuf } },
        { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: tier.model.frame } },
        texEntry(SCULPTED_BINDINGS.EMISSIVE_TEX, batch.tex[3]),
        texEntry(SCULPTED_BINDINGS.COAT_ROUGH_TEX, batch.tex[4]),
        texEntry(SCULPTED_BINDINGS.SHEEN_TEX, batch.tex[5]),
        { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearestSampler },
        { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: slot.modelParamsBuf } },
        { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: slot.crashMetaBuf } },
        { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: prevCrashView },
      ],
    })
  }

  function damagedBatchGroupFor(
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    batch: RuntimeBatch,
    crashView: GPUTextureView,
    prevCrashView: GPUTextureView,
  ): GPUBindGroup | null {
    if (!slot.boundLightBuf || !slot.boundKnobBuf) return null
    let byCur = batch.damagedGroups
    if (!byCur) {
      byCur = new WeakMap()
      batch.damagedGroups = byCur
    }
    let byPrev = byCur.get(crashView)
    if (!byPrev) {
      byPrev = new WeakMap()
      byCur.set(crashView, byPrev)
    }
    let group = byPrev.get(prevCrashView)
    if (!group) {
      group = createBatchBindGroup(
        slot,
        tier,
        batch,
        slot.boundLightBuf,
        slot.boundKnobBuf,
        crashView,
        prevCrashView,
        'damaged',
      )
      byPrev.set(prevCrashView, group)
    }
    return group
  }

  function damagedShadowGroupFor(slot: SculptedModelSlot, crashView: GPUTextureView): GPUBindGroup {
    let group = slot.damagedShadowGroups.get(crashView)
    if (!group) {
      group = createShadowGroup(slot.id, slot.shadowBuf, slot.shadowCrashMetaBuf, crashView, 'damaged')
      slot.damagedShadowGroups.set(crashView, group)
    }
    return group
  }

  function bindSlot(slot: SculptedModelSlot, input: HuskStreetInput): void {
    if (!hasAnyLoadedTier(slot)) return
    const buffersChanged = slot.boundLightBuf !== input.tubeLights || slot.boundKnobBuf !== input.knobs
    slot.boundLightBuf = input.tubeLights
    slot.boundKnobBuf = input.knobs
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (!tier) continue
      const needsBind = buffersChanged || tier.batches.some((b) => !b.group)
      if (!needsBind) continue
      for (const batch of tier.batches) {
        batch.damagedGroups = undefined
        batch.group = createBatchBindGroup(
          slot,
          tier,
          batch,
          input.tubeLights,
          input.knobs,
          damageBridge.fallbackView,
          damageBridge.fallbackView,
          'intact',
        )
      }
    }
    if (slot.understructure) {
      const under = slot.understructure
      for (const batch of under.batches) {
        batch.damagedGroups = undefined
        batch.group = createBatchBindGroup(
          slot,
          under,
          batch,
          input.tubeLights,
          input.knobs,
          damageBridge.fallbackView,
          damageBridge.fallbackView,
          'under-intact',
        )
      }
    }
  }

  return {
    colorLayout, shadowModelLayout, createShadowGroup, createBatchBindGroup,
    bindSlot, damagedBatchGroupFor, damagedShadowGroupFor,
  }
}

export type CarBindings = ReturnType<typeof createCarBindings>
