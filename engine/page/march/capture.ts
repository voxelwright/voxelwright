// Readbacks and off-screen views: picking, photo mode, buffer QA captures and the probe shade (#1603).
import type { MarchState } from './state.ts'
import type { View, PhotoCaptureOptions, BufferCaptureOptions } from './types.ts'
import { PICK, CELLS, PLAIN, SHADOWS, MIRRORS } from './config.ts'
import { DEPTH, type Target } from '../../probe/gpu.ts'
import { marchView, tell, wrap2048, lightsNow } from './globals.ts'
import { TRACE_PARAMS_BYTES } from '../march-trace/common.ts'
import { shadeCode } from '../march-shade.ts'
import { shadeDepsFor, shadeKeyOf, shadeConstants, visKeyOf, requireVisPipeline } from './pipelines.ts'
import { createRenderPipeline } from '../pipeline-registry.ts'
import { resolveShadeBind2, resolveShadeBind3, resolveVisBind0 } from './resources.ts'

/** A visibility hit as a pick answers it: material is the kind's low four bits, colour its high byte. Null for no hit. */
export function pickedHit(st: MarchState, kind: number, hitT: number) {
  const material = hitT >= 0 ? kind & 15 : 0
  return material ? { t: hitT / st.fineScale, material, colour: (kind >> 8) & 255 } : null
}

/**
 * The pipeline a pick traces with. Under `PICK` the shader looks past no pane and sways no tree (`vis.ts`, `core.ts`,
 * `g.flags & 16u`), so every dry variant with the same far model answers alike, and one the frames already compiled
 * serves. A pick never warms its own: the first blast did, and held the page 3.3 s on a ROG Ally (#1877). While the
 * far variant is still warming it traces the cells alone, as the frames do.
 */
function pickPipeline(st: MarchState) {
  const far = st.farMap[3] > 0
  for (const withFar of far ? [true, false] : [false]) {
    for (const mirrors of [st.warmMirrors, !st.warmMirrors]) {
      for (const warp of [false, true]) {
        const ready = st.visPipelines.get(visKeyOf(st, mirrors, withFar, false, warp))
        if (ready) return ready
      }
    }
  }
  return requireVisPipeline(st, st.warmMirrors, far, false)
}

/** Where a pick traces: one texel of its own, so the last drawn frame's visibility stays what `pickDrawn` reads. */
export function createPickTarget(st: MarchState) {
  const { STORAGE_BINDING, TEXTURE_BINDING, COPY_SRC } = GPUTextureUsage
  const texel = (label: string, format: GPUTextureFormat, usage: number) => st.device.createTexture({ label, size: [1, 1], format, usage })
  const beam = texel('march-pick-beam', 'r32float', TEXTURE_BINDING)
  const vis0 = texel('march-pick-vis0', 'rgba32uint', STORAGE_BINDING | COPY_SRC)
  const vis1 = texel('march-pick-vis1', 'rgba32float', STORAGE_BINDING | COPY_SRC)
  const params = st.device.createBuffer({ label: 'march-pick-params', size: TRACE_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const words = new Uint32Array(TRACE_PARAMS_BYTES / 4) // no beam, no jitter, no podium, no veil: a pick meets the leaf cells
  words[2] = 1; words[3] = 1 // onlyRect: the one pixel
  st.device.queue.writeBuffer(params, 0, words)
  const bind = st.device.createBindGroup({
    label: 'march-pick', layout: st.visLayout1,
    entries: [
      { binding: 0, resource: { buffer: params } },
      { binding: 1, resource: beam.createView() },
      { binding: 2, resource: vis0.createView() },
      { binding: 3, resource: vis1.createView() },
      { binding: 10, resource: st.treeVeilFallbackView },
    ],
  })
  return { vis0, vis1, bind, destroy() { for (const gone of [beam, vis0, vis1, params]) gone.destroy() } }
}
export type PickTarget = ReturnType<typeof createPickTarget>

/** `traced` is null where there is no compute, and the pick draws its pixel. Picks queue, so one may start after destroy. */
export async function once(st: MarchState, traced: PickTarget | null, view: View, plain: boolean) {
  if (st.marchDestroyed) return null
  const encoder = st.device.createCommandEncoder()
  const flags = PICK | CELLS | (plain ? PLAIN : 0)
  if (traced) return onceTraced(st, traced, encoder, { ...view, tanHalf: 0.0001 }, flags)
  st.self.draw(encoder, st.point, { ...view, tanHalf: 0.0001 }, flags, 0)
  encoder.copyTextureToBuffer({ texture: st.pointTexture }, { buffer: st.pointRead }, [1, 1])
  st.device.queue.submit([encoder.finish()])
  await st.pointRead.mapAsync(GPUMapMode.READ)
  const b = new Uint8Array(st.pointRead.getMappedRange().slice(0, 4))
  st.pointRead.unmap()
  const v = b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)
  const material = (v >>> 20) & 15
  return material ? { t: (v & 0xfffff) / (8 * st.fineScale), material, colour: v >>> 24 } : null
}

/** One ray through the visibility pass. */
async function onceTraced(st: MarchState, target: PickTarget, encoder: GPUCommandEncoder, rawView: View, flags: number) {
  // The cells as they are now: a pick right after an edit must not answer from before it (#330).
  if (st.world.paged?.flushFrame) st.world.paged.flushFrame(st.world, encoder)
  else st.world.flush()
  tell(st, marchView(st, rawView), [1, 1], flags, 0)
  const pass = encoder.beginComputePass({ label: 'march-pick' })
  pass.setPipeline(pickPipeline(st))
  pass.setBindGroup(0, resolveVisBind0(st))
  pass.setBindGroup(1, target.bind)
  pass.dispatchWorkgroups(1, 1, 1)
  pass.end()
  encoder.copyTextureToBuffer({ texture: target.vis0 }, { buffer: st.pointRead }, [1, 1])
  encoder.copyTextureToBuffer({ texture: target.vis1 }, { buffer: st.pointRead, offset: 16 }, [1, 1])
  st.device.queue.submit([encoder.finish()])
  await st.pointRead.mapAsync(GPUMapMode.READ)
  const read = st.pointRead.getMappedRange()
  const packed = new Uint32Array(read)[3], hitT = new Float32Array(read)[4]
  st.pointRead.unmap()
  // Bit 23 says the ray met something. An eighth of a cell, rounded towards the eye, as a drawn pick packs it.
  return pickedHit(st, packed, packed & (1 << 23) ? Math.floor(Math.min(hitT, 131071) * 8) / 8 : -1)
}

export function saveMainState(st: MarchState) {
  st.auxCache.pin(st.lastAux)
  return {
    hasPrevView: st.hasPrevView,
    prevEye: [st.prevEye[0], st.prevEye[1], st.prevEye[2]] as const,
    prevFwd: [st.prevFwd[0], st.prevFwd[1], st.prevFwd[2]] as const,
    prevRight: [st.prevRight[0], st.prevRight[1], st.prevRight[2]] as const,
    prevUp: [st.prevUp[0], st.prevUp[1], st.prevUp[2]] as const,
    prevTanHalf: st.prevCam.tanHalf,
    prevAspect: st.prevAspect,
    lastAux: st.lastAux,
    lastColorView: st.lastColorView,
    lastDepthView: st.lastDepthView,
    lastRenderW: st.lastRenderW,
    lastRenderH: st.lastRenderH,
    lastAllocW: st.lastAllocW,
    lastAllocH: st.lastAllocH,
    lastView: st.lastView,
    lastAnchor: [st.lastAnchor[0], st.lastAnchor[1], st.lastAnchor[2]] as const,
    lastCameraCut: st.lastCameraCut,
    lastTime: st.lastTime,
    reflNeedsReset: st.reflNeedsReset,
    froxelsOwnFog: st.froxelsOwnFog,
    lastShadeTiled: st.lastShadeTiled,
    lastLampSplit: st.lastLampSplit,
  }
}

export function restoreMainState(st: MarchState, saved: ReturnType<typeof saveMainState>) {
  st.hasPrevView = saved.hasPrevView
  st.prevEye[0] = saved.prevEye[0]; st.prevEye[1] = saved.prevEye[1]; st.prevEye[2] = saved.prevEye[2]
  st.prevFwd[0] = saved.prevFwd[0]; st.prevFwd[1] = saved.prevFwd[1]; st.prevFwd[2] = saved.prevFwd[2]
  st.prevRight[0] = saved.prevRight[0]; st.prevRight[1] = saved.prevRight[1]; st.prevRight[2] = saved.prevRight[2]
  st.prevUp[0] = saved.prevUp[0]; st.prevUp[1] = saved.prevUp[1]; st.prevUp[2] = saved.prevUp[2]
  st.prevCam.tanHalf = saved.prevTanHalf
  st.prevAspect = saved.prevAspect
  st.lastAux = saved.lastAux
  st.auxCache.setActive(st.lastAux)
  st.auxCache.unpin(saved.lastAux)
  st.lastColorView = saved.lastColorView
  st.lastDepthView = saved.lastDepthView
  st.lastRenderW = saved.lastRenderW
  st.lastRenderH = saved.lastRenderH
  st.lastAllocW = saved.lastAllocW
  st.lastAllocH = saved.lastAllocH
  st.lastView = saved.lastView
  st.lastAnchor[0] = saved.lastAnchor[0]; st.lastAnchor[1] = saved.lastAnchor[1]; st.lastAnchor[2] = saved.lastAnchor[2]
  st.lastCameraCut = saved.lastCameraCut
  st.lastTime = saved.lastTime
  st.reflNeedsReset = saved.reflNeedsReset
  st.froxelsOwnFog = saved.froxelsOwnFog
  st.lastShadeTiled = saved.lastShadeTiled
  st.lastLampSplit = saved.lastLampSplit
}

export async function capturePhoto(st: MarchState, options?: PhotoCaptureOptions) {
  const photoView = options?.view ?? st.lastView
  if (!photoView) throw new Error('march.capturePhoto: draw a frame first or pass options.view')
  const reqW = Math.max(1, Math.round(options?.size?.[0] ?? options?.target?.size[0] ?? (st.lastRenderW > 0 ? st.lastRenderW : 640)))
  const reqH = Math.max(1, Math.round(options?.size?.[1] ?? options?.target?.size[1] ?? (st.lastRenderH > 0 ? st.lastRenderH : 360)))
  const drawFlags = options?.flags ?? (SHADOWS | MIRRORS)
  const photoTime = options?.time ?? st.lastTime
  if (!st.photoPass) {
    const { createPhotoMode } = await import('../photo.ts')
    st.photoPass = await createPhotoMode(st.device, [reqW, reqH])
  }
  let renderTarget = options?.target
  if (!renderTarget) {
    if (!st.photoScratchTex || !st.photoScratchDepth || st.photoScratchW < reqW || st.photoScratchH < reqH) {
      st.photoScratchTex?.destroy()
      st.photoScratchDepth?.destroy()
      st.photoScratchW = Math.max(st.photoScratchW, reqW)
      st.photoScratchH = Math.max(st.photoScratchH, reqH)
      st.photoScratchTex = st.device.createTexture({
        label: 'march-photo-scratch',
        size: [st.photoScratchW, st.photoScratchH],
        format: st.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      st.photoScratchDepth = st.device.createTexture({
        label: 'march-photo-scratch-depth',
        size: [st.photoScratchW, st.photoScratchH],
        format: DEPTH,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
    }
    renderTarget = {
      color: st.photoScratchTex.createView(),
      depth: st.photoScratchDepth.createView(),
      size: [reqW, reqH],
      allocSize: [st.photoScratchW, st.photoScratchH],
      format: st.format,
    }
  }
  const saved = saveMainState(st)
  try {
    st.photoPass.begin({
      theme: st.lookTheme,
      ...(st.dofSettings ? { dof: st.dofSettings } : {}),
      ...options?.config,
    })
    const total = st.photoPass.config.targetSamples
    const targetAlloc = renderTarget.allocSize ?? renderTarget.size
    for (let i = 0; i < total; i++) {
      const sample = st.photoPass.nextJitter(reqW, reqH)
      const enc = st.device.createCommandEncoder({ label: `march-photo-sample-${i}` })
      st.self.draw(enc, renderTarget, photoView, drawFlags, photoTime, undefined, undefined, undefined, {
        ...options?.extra,
        jitter: sample.jitter,
        resetHistory: i === 0,
      })
      st.photoPass.accumulate(enc, {
        color: renderTarget.color,
        renderSize: [reqW, reqH],
        allocSize: targetAlloc,
        outputSize: [reqW, reqH],
        reset: i === 0,
      })
      st.device.queue.submit([enc.finish()])
    }
    const photoLook = st.photoPass.buildLookOptions(
      {
        vis0: st.vis0View,
        vis1: st.vis1View,
        surfaceAux: st.lastAux.visNormalView,
        velocity: st.lastAux.velocityView,
        depth: renderTarget.depth,
        renderSize: [reqW, reqH],
        allocSize: targetAlloc,
      },
      {
        view: marchView(st, photoView),
        aspect: reqW / reqH,
        worldAnchor: [wrap2048(st, st.lastAnchor[0]), wrap2048(st, st.lastAnchor[1]), wrap2048(st, st.lastAnchor[2])],
        reducedMotion: st.reducedMotion,
        cameraCut: true,
        time: photoTime,
        cityLamps: !st.world.options.surveyedWalls,
      },
    )
    if (options?.presentTo && st.extGlow) {
      const presentEnc = st.device.createCommandEncoder({ label: 'march-photo-present' })
      st.extGlow(presentEnc, st.photoPass.source, options.presentTo, st.rain, photoTime, undefined, lightsNow(st), undefined, 0, 0, null, renderTarget.depth, null, photoLook, st.day, 1, st.low)
      st.device.queue.submit([presentEnc.finish()])
    }
    return {
      source: st.photoPass.source,
      texture: st.photoPass.texture,
      look: photoLook,
      stats: st.photoPass.stats(),
      photo: st.photoPass,
    }
  } finally {
    restoreMainState(st, saved)
  }
}

export async function captureBuffers(st: MarchState, options?: BufferCaptureOptions) {
  const color = options?.color ?? st.lastColorView
  const width = options?.width ?? st.lastRenderW
  const height = options?.height ?? st.lastRenderH
  if (!color || width <= 0 || height <= 0) {
    throw new Error('march.captureBuffers: draw a non-readback frame first or pass color, width, and height')
  }
  const { captureBufferFrame } = await import('../buffer-qa.ts')
  return captureBufferFrame(st.device, {
    width,
    height,
    color,
    surfaceAux: st.lastAux.visNormalView,
    velocityView: st.lastAux.velocityView,
    ...(options?.includeVis0 !== false && st.vis0View ? { vis0: { kind: 'packed', view: st.vis0View } } : {}),
  })
}

export function probeShade(st: MarchState, encoder: GPUCommandEncoder, to: Target, queryBuf: GPUBuffer, worldTexView: GPUTextureView, scissor: readonly [number, number, number, number]) {
  if (!st.vis0View || !st.vis1View || !st.lastDrawnShade) return
  // Regular march-shade uses 12 fragment uniform buffers (the WebGPU core minimum); adding probeQuery in group 1
  // pushes the pipeline layout to 13 unless the adapter allows >= 13. On 12-UBO devices, trim group 3 binding 8
  // (waterCaustics) from the probe variant and stub evalWaterCaustics so the layout stays within 12 uniform buffers.
  const trimCaustics = (st.device.limits?.maxUniformBuffersPerShaderStage ?? 12) < 13
  if (!st.probeShadeMod) {
    const baseDeps = shadeDepsFor(st, st.canF16)
    const probeDeps = trimCaustics
      ? {
          ...baseDeps,
          WATER_CAUSTICS_BINDING: '',
          WATER_CAUSTICS_WGSL: 'fn evalWaterCaustics(worldPosRel: vec3f, normal: vec3f, sunVis: f32, viewDist: f32, pixelWidthCells: f32) -> vec3f { return vec3f(0.0); }',
        }
      : baseDeps
    const probeSrc = shadeCode(st.world, probeDeps, st.canF16, true, st.canGroundTrails)
    st.probeShadeMod = st.device.createShaderModule({ label: 'march-shade-probe', code: probeSrc })
    st.probeShadeLayout1 = st.device.createBindGroupLayout({
      label: 'march-shade-probe-bgl1',
      entries: [
        { binding: 0, visibility: st.F, texture: { sampleType: 'uint' } },
        { binding: 1, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: st.F, buffer: {} },
        { binding: 3, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
        { binding: 4, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
        { binding: 5, visibility: st.F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
        { binding: 6, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
        { binding: 7, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
        { binding: 8, visibility: st.F, buffer: { type: 'uniform' } },
        { binding: 9, visibility: st.F, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      ],
    })
    if (trimCaustics) {
      const bgl3Entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: st.F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: st.F, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 2, visibility: st.F, sampler: { type: 'comparison' } },
        { binding: 3, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 4, visibility: st.F, sampler: { type: 'filtering' } },
        { binding: 5, visibility: st.F, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 6, visibility: st.F, sampler: { type: 'filtering' } },
        { binding: 7, visibility: st.F, buffer: { type: 'uniform' } },
        { binding: 9, visibility: st.F, buffer: { type: 'uniform' } },
        { binding: 10, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 11, visibility: st.F, sampler: { type: 'filtering' } },
        { binding: 12, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 13, visibility: st.F, sampler: { type: 'filtering' } },
        { binding: 14, visibility: st.F, buffer: { type: 'read-only-storage' } },
      ]
      if (st.canGroundTrails) {
        bgl3Entries.push(
          { binding: 15, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
          { binding: 16, visibility: st.F, sampler: { type: 'filtering' } },
        )
      }
      st.probeShadeLayout3 = st.device.createBindGroupLayout({
        label: 'march-shade-probe-bgl3',
        entries: bgl3Entries,
      })
    }
    st.probeShadeLayout = st.device.createPipelineLayout({
      bindGroupLayouts: [
        st.shadeLayout0,
        st.probeShadeLayout1,
        st.shadeLayout2,
        st.probeShadeLayout3 ?? st.shadeLayout3,
      ],
    })
  }
  if (!st.probeShadeMod || !st.probeShadeLayout1 || !st.probeShadeLayout) return
  const s = trimCaustics ? { ...st.lastDrawnShade, useCaustics: false } : st.lastDrawnShade
  const key = shadeKeyOf(s)
  let pipe = st.probeShadePipelines.get(key)
  if (!pipe) {
    pipe = createRenderPipeline(st.device, {
      label: 'march-shade-probe-pipe',
      layout: st.probeShadeLayout,
      vertex: { module: st.probeShadeMod, entryPoint: 'vs' },
      fragment: {
        module: st.probeShadeMod,
        entryPoint: 'fs',
        constants: { ...shadeConstants(st, s), USE_VOL_CLOUDS: 0 },
        targets: [{ format: s.format, writeMask: 0 }],
      },
    }, { warmPhase: 'studio', allowSync: true })
    st.probeShadePipelines.set(key, pipe)
  }
  const reflView = s.useSplitRefl && st.reflHistView ? st.reflHistView[st.reflPing] : st.zeroHalfView
  const probeBg1 = st.device.createBindGroup({
    layout: st.probeShadeLayout1,
    entries: [
      { binding: 0, resource: st.vis0View },
      { binding: 1, resource: st.vis1View },
      { binding: 2, resource: { buffer: st.shadeExtra } },
      { binding: 3, resource: st.boundGtaoView },
      { binding: 4, resource: st.boundGiView },
      { binding: 5, resource: st.boundRestirView },
      { binding: 6, resource: st.halfGeomView ?? st.zeroHalfView },
      { binding: 7, resource: reflView },
      { binding: 8, resource: { buffer: queryBuf } },
      { binding: 9, resource: worldTexView },
    ],
  })
  const probeBg3 = st.probeShadeLayout3
    ? (() => {
        const cloudView = st.extVolClouds?.view ?? st.volCloudsFallbackView
        const trailView = st.extGroundTrails?.textureView ?? st.groundTrailFallbackView
        const brickBuf = st.extBrickSurface?.buffer ?? st.brickSurfaceFallbackBuf
        const bg3Entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: st.extDynShadows?.uniformBuffer ?? st.dynShadowFallbackUniform } },
          { binding: 1, resource: st.extDynShadows?.shadowTextureView ?? st.dynShadowFallbackView },
          { binding: 2, resource: st.extDynShadows?.compareSampler ?? st.dynShadowFallbackCmp },
          { binding: 3, resource: st.extSkyLut?.skyView ?? st.skyViewFallbackView },
          { binding: 4, resource: st.extSkyLut?.skyViewSampler ?? st.skyFallbackLinear },
          { binding: 5, resource: st.extSkyLut?.aerialView ?? st.skyAerialFallbackView },
          { binding: 6, resource: st.extSkyLut?.clampSampler ?? st.skyFallbackLinear },
          { binding: 7, resource: { buffer: st.extSkyLut?.shBuffer ?? st.skyShFallbackBuf } },
          { binding: 9, resource: { buffer: st.extCatenaryWires?.shadowUniformBuffer ?? st.wireShadowFallbackUniform } },
          { binding: 10, resource: st.extCatenaryWires?.shadowTextureView ?? st.wireShadowFallbackView },
          { binding: 11, resource: st.extCatenaryWires?.shadowSampler ?? st.wireShadowFallbackSamp },
          { binding: 12, resource: cloudView },
          { binding: 13, resource: st.extVolClouds?.sampler ?? st.skyFallbackLinear },
          { binding: 14, resource: { buffer: brickBuf } },
        ]
        if (st.canGroundTrails) {
          bg3Entries.push(
            { binding: 15, resource: trailView },
            { binding: 16, resource: st.extGroundTrails?.sampler ?? st.groundTrailFallbackSamp },
          )
        }
        return st.device.createBindGroup({
          label: 'march-shade-probe-bg3',
          layout: st.probeShadeLayout3,
          entries: bg3Entries,
        })
      })()
    : resolveShadeBind3(st)
  const pass = encoder.beginRenderPass({
    label: 'march-shade-probe',
    colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
  })
  pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
  pass.setScissorRect(scissor[0], scissor[1], scissor[2], scissor[3])
  pass.setPipeline(pipe)
  pass.setBindGroup(0, st.shadeBind0)
  pass.setBindGroup(1, probeBg1)
  pass.setBindGroup(2, resolveShadeBind2(st))
  pass.setBindGroup(3, probeBg3)
  pass.draw(3)
  pass.end()
}
