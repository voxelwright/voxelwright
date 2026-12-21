import type { createHuskGpu, HuskLoaded } from '../husk-view.ts'
import {
  SCULPTED_LOD_COUNT,
  type SculptedCarDecoded,
  type SculptedDecodedInfo,
  type SculptedVlodDecoded,
} from '../sculpted-car-decode.ts'
import { sculptedCarFit, type Vec3 } from '../sculpted-car-manifest.ts'
import { sculptedDriverDoor } from '../sculpted-car-rig.ts'
import type { RuntimeBatch, TierTiming, SculptedTierMesh, SculptedModelSlot } from './model.ts'
import { createSlicedUpload, createUploadPace, type UploadPaceOptions } from '../sliced-upload.ts'

/** A white 1x1 texture every tier carries last, for batches without an image. */
const WHITE_FALLBACK = {
  name: 'white-fallback',
  levels: [new Uint8Array([255, 255, 255, 255])],
  width: 1,
  height: 1,
  srgb: false,
  nearest: true,
  kind: 'linear' as const,
  clamp: true,
}

/**
 * Uploads a tier's buffers and textures. Every byte goes through one sliced writer (`sliced-upload.ts`, #2269): a
 * high tier is 14-55 MB of RGBA8 textures plus its geometry, and written in one task it held the page and the GPU
 * queue for 170-380 ms each time a car came within 24 m. `slicing` is for checks (a counting `nextFrame`, a budget).
 */
export function createTierStorage(
  device: GPUDevice,
  gpu: ReturnType<typeof createHuskGpu>,
  slicing: UploadPaceOptions = {},
) {
  // One budget for every tier this storage writes: two cars streaming in at once share it.
  const pace = createUploadPace(slicing)
  const uploadImages = async (
    writer: ReturnType<typeof createSlicedUpload>,
    prefix: string,
    images: readonly SculptedCarDecoded['images'][number][],
  ): Promise<{ textures: GPUTexture[]; textureBytes: number; allImages: { clamp: boolean }[] }> => {
    const allImages = [...images, WHITE_FALLBACK]
    let textureBytes = 0
    const textures: GPUTexture[] = []
    for (const im of allImages) {
      textures.push(await writer.texture({
        label: `${prefix}${im.name}`,
        format: im.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        size: [im.width, im.height],
        mipLevelCount: im.levels.length,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, im))
      for (const level of im.levels) textureBytes += level.byteLength
    }
    return { textures, textureBytes, allImages }
  }

  const destroyTier = (tier: SculptedTierMesh): void => {
    if (tier.ownsShared) {
      gpu.destroy(tier.model)
    } else {
      tier.model.vertex.destroy()
      tier.model.index.destroy()
    }
  }
  const destroyAllTiers = (slot: SculptedModelSlot): void => {
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (tier) destroyTier(tier)
      slot.tiers[t] = null
    }
    if (slot.understructure) {
      destroyTier(slot.understructure)
      slot.understructure = null
    }
    slot.baseGpuBytes = 0
    slot.hiGpuBytes = 0
    slot.baseRig = null
  }

  async function uploadTier(
    slot: SculptedModelSlot,
    decoded: SculptedCarDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
    tierIdx: number,
  ): Promise<SculptedTierMesh> {
    const stageStart = performance.now()
    const { info, images, geo, indices, mats, rig, batches, shadowCount } = decoded
    const tierTag = tierIdx === 0 ? '' : tierIdx === 1 ? 'traffic-' : `lod${tierIdx}-`
    const prefix = `sculpted-${slot.id}-${tierTag}`
    const writer = createSlicedUpload(device, { pace, name: `sculpted ${slot.id} ${tierTag || 'hi-'}tier` })
    const vbo = await writer.buffer(prefix + 'vertex', geo, GPUBufferUsage.VERTEX)
    const ibo = await writer.buffer(prefix + 'index', indices, GPUBufferUsage.INDEX)
    const matBuf = await writer.buffer(prefix + 'materials', mats, GPUBufferUsage.STORAGE)
    const { textures, textureBytes, allImages } = await uploadImages(writer, prefix, images)
    writer.finish()

    const { fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const mirrorPair = (p: Vec3): [number, number, number][] => [
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, -p[2] * fineCellsPerMeter],
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, p[2] * fineCellsPerMeter],
    ]
    const exhaustTips: [number, number, number][] = slot.manifest.lamps.exhaustTipsMeters.map((p) => [
      p[0] * fineCellsPerMeter,
      p[1] * fineCellsPerMeter,
      p[2] * fineCellsPerMeter,
    ])

    const views = textures.map((t) => t.createView())
    const clamp = allImages.map((im) => im.clamp)
    const model: HuskLoaded = {
      vertex: vbo,
      index: ibo,
      frame: matBuf,
      textures,
      driverDoor: rig[1]?.present ? sculptedDriverDoor(rig[1], slot.manifest) : undefined,
      passengerDoor: rig[2]?.present ? sculptedDriverDoor(rig[2], slot.manifest) : undefined,
      paintRefLum: 1,
      levelRanges: [],
      draws: [],
      levels: [{ level: 0, triangles: info.triangles, draws: [] }],
      header: {
        parts: [],
        wheels: [],
        lengthMm: slot.manifest.lengthMm,
        lamps: {
          head: mirrorPair(slot.manifest.lamps.headMeters),
          tail: mirrorPair(slot.manifest.lamps.tailMeters),
        },
        exhaustTips,
      },
    }

    const runtimeBatches: RuntimeBatch[] = batches.map((b) => ({ ...b }))
    const timing: TierTiming = {
      fetchMs,
      decodeMs,
      stageMs: performance.now() - stageStart,
      geometryBytes: vbo.size + ibo.size,
      textureBytes,
      materialBytes: matBuf.size,
    }
    return {
      tierKind: info.tierKind,
      info,
      rig,
      batches: runtimeBatches,
      shadowCount,
      model,
      views,
      clamp,
      timing,
      url,
      ownsShared: true,
    }
  }

  async function uploadVlodBase(
    slot: SculptedModelSlot,
    decoded: SculptedVlodDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
  ): Promise<{ primary: SculptedTierMesh; allTiers: HuskLoaded[] }> {
    const stageStart = performance.now()
    const prefix = `sculpted-${slot.id}-vlod-`
    const writer = createSlicedUpload(device, { pace, name: `sculpted ${slot.id} base tiers` })
    const matBuf = await writer.buffer(prefix + 'materials', decoded.mats, GPUBufferUsage.STORAGE)
    const { textures: sharedTextures, textureBytes, allImages } = await uploadImages(writer, prefix, decoded.images)
    const views = sharedTextures.map((t) => t.createView())
    const clamp = allImages.map((im) => im.clamp)

    const { fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const mirrorPair = (p: Vec3): [number, number, number][] => [
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, -p[2] * fineCellsPerMeter],
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, p[2] * fineCellsPerMeter],
    ]
    const exhaustTips: [number, number, number][] = slot.manifest.lamps.exhaustTipsMeters.map((p) => [
      p[0] * fineCellsPerMeter,
      p[1] * fineCellsPerMeter,
      p[2] * fineCellsPerMeter,
    ])
    const baseHeader: HuskLoaded['header'] = {
      parts: [],
      wheels: [],
      lengthMm: slot.manifest.lengthMm,
      lamps: {
        head: mirrorPair(slot.manifest.lamps.headMeters),
        tail: mirrorPair(slot.manifest.lamps.tailMeters),
      },
      exhaustTips,
    }

    let totalGeomBytes = 0
    const allTiers: HuskLoaded[] = []
    let primary: SculptedTierMesh | null = null
    const levelSummaries: { level: number; triangles: number; draws: [] }[] = []
    const built: [number, SculptedTierMesh][] = []

    for (const td of decoded.tiers) {
      const ownsShared = td.level === 1
      const vbo = await writer.buffer(`${prefix}l${td.level}-vertex`, td.geo, GPUBufferUsage.VERTEX)
      const ibo = await writer.buffer(`${prefix}l${td.level}-index`, td.indices, GPUBufferUsage.INDEX)
      totalGeomBytes += vbo.size + ibo.size
      const model: HuskLoaded = {
        vertex: vbo,
        index: ibo,
        frame: matBuf,
        textures: ownsShared ? sharedTextures : [],
        driverDoor: decoded.rig[1]?.present ? sculptedDriverDoor(decoded.rig[1], slot.manifest) : undefined,
        passengerDoor: decoded.rig[2]?.present ? sculptedDriverDoor(decoded.rig[2], slot.manifest) : undefined,
        paintRefLum: 1,
        levelRanges: [],
        draws: [],
        levels: [{ level: td.level, triangles: td.triangles, draws: [] }],
        header: baseHeader,
      }
      const info: SculptedDecodedInfo = {
        sha256: decoded.info.sha256,
        sceneName: decoded.info.name,
        tierKind: td.tierKind,
        bytes: decoded.info.bytes,
        vertices: td.vertices,
        triangles: td.triangles,
        counts: td.counts,
        shadowTriangles: Math.round(td.shadowCount / 3),
        batches: td.batches.length,
        primitives: td.batches.length,
        nodes: decoded.rig.length,
        materials: decoded.info.materials,
        textures: decoded.info.textures,
        rigPresentMask: 0xffff,
        missingBones: [],
        hasInterior: td.counts.interior > 0,
        hasGlass: td.counts.glass > 0,
        hasCabinControls: td.level === 1,
        hasSeparateRotors: false,
        wheelbaseMeters: null,
        geometryMs: decoded.info.geometryMs,
        decodeMs: decoded.info.decodeMs,
      }
      const mesh: SculptedTierMesh = {
        tierKind: td.tierKind,
        info,
        rig: decoded.rig,
        batches: td.batches.map((b) => ({ ...b })),
        shadowCount: td.shadowCount,
        model,
        views,
        clamp,
        timing: {
          fetchMs,
          decodeMs,
          stageMs: performance.now() - stageStart,
          geometryBytes: vbo.size + ibo.size,
          textureBytes: ownsShared ? textureBytes : 0,
          materialBytes: ownsShared ? matBuf.size : 0,
        },
        url,
        ownsShared,
      }
      built.push([td.level, mesh])
      allTiers.push(model)
      levelSummaries.push({ level: td.level, triangles: td.triangles, draws: [] })
      if (td.level === 1) primary = mesh
    }

    writer.finish()
    if (!primary) throw new Error(`SculptedCar "${slot.id}": VLOD1 base missing required L1 tier`)
    // Only now, after the last slice: a slot with some tiers and no rig or levels would be drawn half-made.
    for (const [level, mesh] of built) slot.tiers[level] = mesh
    primary.model.levels = levelSummaries
    slot.baseRig = decoded.rig
    slot.baseGpuBytes = totalGeomBytes + textureBytes + matBuf.size
    return { primary, allTiers }
  }

  return { uploadTier, uploadVlodBase, destroyTier, destroyAllTiers }
}
