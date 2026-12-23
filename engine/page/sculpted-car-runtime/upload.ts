import type { createHuskGpu, HuskLoaded } from '../husk-view.ts'
import {
  SCULPTED_LOD_COUNT,
  SCULPTED_MATERIAL_LAYOUT,
  type SculptedCarDecoded,
  type SculptedDecodedInfo,
  type SculptedRigBone,
  type SculptedVlodDecoded,
} from '../sculpted-car-decode.ts'
import { sculptedCarFit, type SculptedCarManifest, type Vec3 } from '../sculpted-car-manifest.ts'
import { sculptedDriverDoor, sculptedRearDoor, SCULPTED_BONE } from '../sculpted-car-rig.ts'
import { extractSculptedPaneGeometry, tagInferredGlassPanes } from '../vehicle-damage-glass.ts'
import { compressedMipChainBytes, getTextureCompressor } from '../tex-compress.ts'
import type { RuntimeBatch, TierTiming, SculptedTierMesh, SculptedModelSlot } from './model.ts'

/** The podium, Valet and every street tier must expose the same surfaces to a paint override.
 * Keep the authored colours and decoded fleet flags intact. */
export function renderMaterials(manifest: SculptedCarManifest, decoded: Pick<SculptedCarDecoded, 'mats' | 'materials'>): Float32Array {
  const names = manifest.resprayMaterials
  if (!names?.length) return decoded.mats
  const mats = decoded.mats.slice()
  const { TOTAL_FLOATS, FLAGS_OFFSET } = SCULPTED_MATERIAL_LAYOUT
  decoded.materials.forEach(({ name }, i) => {
    if (names.includes(name)) mats[i * TOTAL_FLOATS + FLAGS_OFFSET] = 1
  })
  return mats
}

export function createTierStorage(device: GPUDevice, gpu: ReturnType<typeof createHuskGpu>) {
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

  const rearDoors = (rig: readonly SculptedRigBone[], geo: ArrayBuffer, manifest: SculptedModelSlot['manifest']): Pick<HuskLoaded, 'rearLeftDoor' | 'rearRightDoor'> => {
    const of = (i: number) => rig[i]?.present ? sculptedRearDoor(rig[i], i, geo, manifest) : undefined
    return { rearLeftDoor: of(SCULPTED_BONE.DOOR_RL), rearRightDoor: of(SCULPTED_BONE.DOOR_RR) }
  }

  /**
   * Uploads decoded RGBA8 mip chains into GPU textures, using hardware-supported ASTC 4x4 (Apple GPU)
   * or BC7 (desktop) compute compression for 4x VRAM savings whenever dimensions are block-aligned (#2509).
   */
  function uploadImages(
    images: readonly {
      readonly name: string
      readonly levels: readonly Uint8Array[]
      readonly width: number
      readonly height: number
      readonly srgb: boolean
      readonly nearest: boolean
      readonly clamp: boolean
    }[],
    prefix: string,
  ): { textures: GPUTexture[]; textureBytes: number } {
    const hasCompressor = Boolean(
      device.features?.has?.('texture-compression-astc') || device.features?.has?.('texture-compression-bc'),
    )
    const compressor = hasCompressor ? getTextureCompressor(device) : null
    let textureBytes = 0
    const textures = images.map((im) => {
      const spec = compressor && !im.nearest ? compressor.choose(im.width, im.height, im.srgb, 'detail') : null
      const canCompress = Boolean(
        spec && spec.compressed && spec.width === im.width && spec.height === im.height,
      )
      if (canCompress && compressor && spec) {
        const mipCount = Math.min(im.levels.length, spec.mipLevelCount)
        const clampedSpec = { ...spec, mipLevelCount: mipCount }
        const tex = device.createTexture({
          label: `${prefix}${im.name}`,
          format: clampedSpec.format,
          size: [clampedSpec.width, clampedSpec.height],
          mipLevelCount: mipCount,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        })
        compressor.encodeRawLevels(im.levels, tex, clampedSpec)
        textureBytes += compressedMipChainBytes(clampedSpec)
        return tex
      }
      const tex = device.createTexture({
        label: `${prefix}${im.name}`,
        format: im.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        size: [im.width, im.height],
        mipLevelCount: im.levels.length,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      })
      for (let k = 0; k < im.levels.length; k++) {
        const level = im.levels[k]
        const w = Math.max(1, im.width >> k)
        const h = Math.max(1, im.height >> k)
        device.queue.writeTexture({ texture: tex, mipLevel: k }, level as Uint8Array<ArrayBuffer>, { bytesPerRow: w * 4 }, [w, h])
        textureBytes += level.byteLength
      }
      return tex
    })
    return { textures, textureBytes }
  }

  function uploadTier(
    slot: SculptedModelSlot,
    decoded: SculptedCarDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
    tierIdx: number,
  ): SculptedTierMesh {
    const stageStart = performance.now()
    // Unlabelled window glass gets per-pane draw ranges before the index buffer leaves the CPU (#2266).
    tagInferredGlassPanes(decoded)
    const { info, images, geo, indices, rig, batches, shadowCount } = decoded
    const mats = renderMaterials(slot.manifest, decoded)
    const tierTag = tierIdx === 0 ? '' : tierIdx === 1 ? 'traffic-' : `lod${tierIdx}-`
    const prefix = `sculpted-${slot.id}-${tierTag}`
    const alloc = (name: string, src: ArrayBuffer, usage: GPUBufferUsageFlags): GPUBuffer => {
      const alignedSize = Math.max(4, (src.byteLength + 3) & ~3)
      const buf = device.createBuffer({ label: prefix + name, usage, size: alignedSize, mappedAtCreation: true })
      new Uint8Array(buf.getMappedRange(), 0, src.byteLength).set(new Uint8Array(src))
      buf.unmap()
      return buf
    }
    const vbo = alloc('vertex', geo, GPUBufferUsage.VERTEX)
    const ibo = alloc('index', indices.buffer as ArrayBuffer, GPUBufferUsage.INDEX)
    const matBuf = alloc('materials', mats.buffer as ArrayBuffer, GPUBufferUsage.STORAGE)

    const allImages = [
      ...images,
      {
        name: 'white-fallback',
        levels: [new Uint8Array([255, 255, 255, 255])],
        width: 1,
        height: 1,
        srgb: false,
        nearest: true,
        kind: 'linear' as const,
        clamp: true,
      },
    ]
    const { textures, textureBytes } = uploadImages(allImages, prefix)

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
      ...rearDoors(rig, geo, slot.manifest),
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

  function uploadVlodBase(
    slot: SculptedModelSlot,
    decoded: SculptedVlodDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
  ): { primary: SculptedTierMesh; allTiers: HuskLoaded[] } {
    const stageStart = performance.now()
    const prefix = `sculpted-${slot.id}-vlod-`
    const alloc = (name: string, src: ArrayBuffer, usage: GPUBufferUsageFlags): GPUBuffer => {
      const alignedSize = Math.max(4, (src.byteLength + 3) & ~3)
      const buf = device.createBuffer({ label: prefix + name, usage, size: alignedSize, mappedAtCreation: true })
      new Uint8Array(buf.getMappedRange(), 0, src.byteLength).set(new Uint8Array(src))
      buf.unmap()
      return buf
    }
    const matBuf = alloc('materials', renderMaterials(slot.manifest, decoded).buffer as ArrayBuffer, GPUBufferUsage.STORAGE)

    const allImages = [
      ...decoded.images,
      {
        name: 'white-fallback',
        levels: [new Uint8Array([255, 255, 255, 255])],
        width: 1,
        height: 1,
        srgb: false,
        nearest: true,
        kind: 'linear' as const,
        clamp: true,
      },
    ]
    const { textures: sharedTextures, textureBytes } = uploadImages(allImages, prefix)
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

    // (Measured once, off the nearest level: the far ones may have lost the panel's edge.)
    const nearest = decoded.tiers.find((td) => td.level === 1) ?? decoded.tiers[0]
    const rear = nearest ? rearDoors(decoded.rig, nearest.geo, slot.manifest) : {}
    for (const td of decoded.tiers) {
      const ownsShared = td.level === 1
      const vbo = alloc(`l${td.level}-vertex`, td.geo, GPUBufferUsage.VERTEX)
      tagInferredGlassPanes(td)
      // The street boots on the base package alone: bullets hit the L1 panes' own triangles until L0 streams in (#2266).
      if (td.level === 1) slot.paneGeometry = extractSculptedPaneGeometry(td)
      const ibo = alloc(`l${td.level}-index`, td.indices.buffer as ArrayBuffer, GPUBufferUsage.INDEX)
      totalGeomBytes += vbo.size + ibo.size
      const model: HuskLoaded = {
        vertex: vbo,
        index: ibo,
        frame: matBuf,
        textures: ownsShared ? sharedTextures : [],
        driverDoor: decoded.rig[1]?.present ? sculptedDriverDoor(decoded.rig[1], slot.manifest) : undefined,
        passengerDoor: decoded.rig[2]?.present ? sculptedDriverDoor(decoded.rig[2], slot.manifest) : undefined,
        ...rear,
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
      slot.tiers[td.level] = mesh
      allTiers.push(model)
      levelSummaries.push({ level: td.level, triangles: td.triangles, draws: [] })
      if (td.level === 1) primary = mesh
    }

    if (!primary) throw new Error(`SculptedCar "${slot.id}": VLOD1 base missing required L1 tier`)
    primary.model.levels = levelSummaries
    slot.baseRig = decoded.rig
    slot.baseGpuBytes = totalGeomBytes + textureBytes + matBuf.size
    return { primary, allTiers }
  }

  return { uploadTier, uploadVlodBase, destroyTier, destroyAllTiers }
}
