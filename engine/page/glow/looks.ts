// Look themes, velocity-tile motion blur and depth of field, built lazily the first time a look is on (#601, #1603).
import type { GlowState } from './state.ts'
import type { LookState } from './types.ts'
import { createRenderPipelineAsync, createComputePipelineAsync, createRenderPipeline, createComputePipeline } from '../pipeline-registry.ts'
import { variantLabel, compositeConstants } from './binds.ts'
import { DEPTH, shader } from '../../probe/gpu.ts'
import { LOOK_UNIFORM_BYTES, MOTION_UNIFORM_BYTES, DOF_UNIFORM_BYTES, LOOK_FRAG_WGSL, BRIGHT_ALBEDO_WGSL, MOTION_BLUR_WGSL, DOF_BOKEH_WGSL, MOTION_TILE_K } from '../looks.ts'
import { HEAD, DISPLAY } from './tonemap.ts'
import { fittedAllocationSize } from '../target-fit.ts'

export function lookPipeFor(gs: GlowState, ls: LookState, mask: number): GPURenderPipeline {
  const ready = ls.lookPipes[mask]
  if (ready) return ready
  if (!ls.lookMaking[mask]) {
    ls.lookMaking[mask] = true
    void createRenderPipelineAsync(gs.device, {
      label: `glow lastLook${variantLabel(gs, mask)}`,
      layout: ls.lookPipeLayout,
      vertex: { module: ls.lookMod, entryPoint: 'vs' },
      fragment: { module: ls.lookMod, entryPoint: 'lastLook', constants: compositeConstants(gs, mask), targets: [{ format: gs.gpu.format }] },
    }, { warmPhase: 'boot' }).then((p) => { ls.lookPipes[mask] = p }, (e) => { ls.lookMaking[mask] = false; console.error('glow lastLook variant failed', e) })
  }
  if (mask & 4) return lookPipeFor(gs, ls, mask & 3)
  return ls.lookPipes[mask & 1] ?? ls.lookPipes[0]!
}

export function makeLookResources(gs: GlowState, lookMod: GPUShaderModule, lookPipeLayout: GPUPipelineLayout, lookLayout: GPUBindGroupLayout, lookPipe: GPURenderPipeline, brightAuxLayout: GPUBindGroupLayout, brightAlbedoPipe: GPURenderPipeline, motionLayout: GPUBindGroupLayout, tileMaxPipe: GPUComputePipeline, neighborMaxPipe: GPUComputePipeline, motionBlurPipe: GPUComputePipeline, dofLayout: GPUBindGroupLayout, dofCocPipe: GPUComputePipeline, dofGatherPipe: GPUComputePipeline): LookState {
  const dummyVis0Tex = gs.device.createTexture({ label: 'glow-look-d-vis0', size: [1, 1], format: 'rgba32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  gs.device.queue.writeTexture({ texture: dummyVis0Tex }, new Uint32Array([0, 0, 0, 0]), { bytesPerRow: 16 }, [1, 1])
  const dummyVis1Tex = gs.device.createTexture({ label: 'glow-look-d-vis1', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  gs.device.queue.writeTexture({ texture: dummyVis1Tex }, new Float32Array([-1, -1, 0, 1]), { bytesPerRow: 16 }, [1, 1])
  const dummySurfAuxTex = gs.device.createTexture({ label: 'glow-look-d-surfaux', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  gs.device.queue.writeTexture({ texture: dummySurfAuxTex }, new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0]), { bytesPerRow: 8 }, [1, 1])
  const dummyVelTex = gs.device.createTexture({ label: 'glow-look-d-vel', size: [1, 1], format: 'rg16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  gs.device.queue.writeTexture({ texture: dummyVelTex }, new Uint16Array([0, 0]), { bytesPerRow: 4 }, [1, 1])
  const dummyDepthTex = gs.device.createTexture({ label: 'glow-look-d-depth', size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT })
  const dummyColorTex = gs.device.createTexture({ label: 'glow-look-d-color', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  gs.device.queue.writeTexture({ texture: dummyColorTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
  return {
    lookMod,
    lookPipeLayout,
    lookLayout,
    lookPipes: [lookPipe, null, null, null, null, null, null, null],
    lookMaking: Array.from({ length: gs.COMP_VARIANTS }, () => false),
    lookUbo: gs.device.createBuffer({ label: 'glow-look-u', size: LOOK_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    brightAuxLayout,
    brightAlbedoPipe,
    brightAuxUbo: gs.device.createBuffer({ label: 'glow-bright-aux-u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    motionLayout,
    tileMaxPipe,
    neighborMaxPipe,
    motionBlurPipe,
    motionUbo: gs.device.createBuffer({ label: 'glow-motion-u', size: MOTION_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    dofLayout,
    dofCocPipe,
    dofGatherPipe,
    dofUbo: gs.device.createBuffer({ label: 'glow-dof-u', size: DOF_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    dummyVis0Tex,
    dummyVis0: dummyVis0Tex.createView(),
    dummyVis1Tex,
    dummyVis1: dummyVis1Tex.createView(),
    dummySurfAuxTex,
    dummySurfAux: dummySurfAuxTex.createView(),
    dummyVelTex,
    dummyVel: dummyVelTex.createView(),
    dummyDepthTex,
    dummyDepth: dummyDepthTex.createView(),
    dummyColorTex,
    dummyColor: dummyColorTex.createView(),
    capW: 0,
    capH: 0,
    tileW: 0,
    tileH: 0,
    tileMaxTex: null,
    tileMaxView: null,
    neighborMaxTex: null,
    neighborMaxView: null,
    motionOutTex: null,
    motionOutView: null,
    dofCocTex: null,
    dofCocView: null,
    dofOutTex: null,
    dofOutView: null,
    baBind: null,
    baSurfAux: null,
    baVis1: null,
    baDepth: null,
    mBgTile: null,
    mBgNeigh: null,
    mBgGather: null,
    mVel: null,
    mDepth: null,
    mColor: null,
    mTileOut: null,
    mNeighOut: null,
    mOut: null,
    dBgCoc: null,
    dBgGather: null,
    dColor: null,
    dDepth: null,
    dSurfAux: null,
    dCocOut: null,
    dOut: null,
    lBind: null,
    lVis0: null,
    lVis1: null,
    lSurfAux: null,
    lVel: null,
    lDepth: null,
  }
}

export function createLookLayouts(gs: GlowState) {
  const lookLayout = gs.device.createBindGroupLayout({
    label: 'glow-look-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const brightAuxLayout = gs.device.createBindGroupLayout({
    label: 'glow-bright-aux-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const motionLayout = gs.device.createBindGroupLayout({
    label: 'glow-motion-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const dofLayout = gs.device.createBindGroupLayout({
    label: 'glow-dof-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  return { lookLayout, brightAuxLayout, motionLayout, dofLayout }
}

export async function buildLookAsync(gs: GlowState): Promise<boolean> {
  if (gs.lookState) return true
  const [lookMod, brightMod, motionMod, dofMod] = await Promise.all([
    shader(gs.device, 'glow look', `${HEAD}${DISPLAY}${LOOK_FRAG_WGSL}`),
    shader(gs.device, 'glow bright-albedo', `${HEAD}${BRIGHT_ALBEDO_WGSL}`),
    shader(gs.device, 'glow motion-blur', MOTION_BLUR_WGSL),
    shader(gs.device, 'glow dof-bokeh', DOF_BOKEH_WGSL),
  ])
  if (gs.lookState) return true
  const { lookLayout, brightAuxLayout, motionLayout, dofLayout } = createLookLayouts(gs)
  const lookPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout, lookLayout] })
  const motionPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [motionLayout] })
  const dofPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [dofLayout] })
  const [lookPipe, brightAlbedoPipe, tileMaxPipe, neighborMaxPipe, motionBlurPipe, dofCocPipe, dofGatherPipe] = await Promise.all([
    createRenderPipelineAsync(gs.device, {
      label: 'glow lastLook',
      layout: lookPipeLayout,
      vertex: { module: lookMod, entryPoint: 'vs' },
      fragment: { module: lookMod, entryPoint: 'lastLook', constants: compositeConstants(gs, 0), targets: [{ format: gs.gpu.format }] },
    }, { warmPhase: 'idle' }),
    createRenderPipelineAsync(gs.device, {
      label: 'glow brightAlbedo',
      layout: gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout, brightAuxLayout] }),
      vertex: { module: brightMod, entryPoint: 'vs' },
      fragment: { module: brightMod, entryPoint: 'brightAlbedo', targets: [{ format: gs.small }] },
    }, { warmPhase: 'idle' }),
    createComputePipelineAsync(gs.device, { label: 'glow tileMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_tile_max' } }, { warmPhase: 'idle' }),
    createComputePipelineAsync(gs.device, { label: 'glow neighborMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_neighbor_max' } }, { warmPhase: 'idle' }),
    createComputePipelineAsync(gs.device, { label: 'glow motionBlur', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_motion_blur' } }, { warmPhase: 'idle' }),
    createComputePipelineAsync(gs.device, { label: 'glow dofCoc', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_coc' } }, { warmPhase: 'idle' }),
    createComputePipelineAsync(gs.device, { label: 'glow dofGather', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_gather' } }, { warmPhase: 'idle' }),
  ])
  if (!gs.lookState && !gs.destroyed) {
    gs.lookState = makeLookResources(gs, 
      lookMod, lookPipeLayout, lookLayout, lookPipe, brightAuxLayout, brightAlbedoPipe,
      motionLayout, tileMaxPipe, neighborMaxPipe, motionBlurPipe,
      dofLayout, dofCocPipe, dofGatherPipe,
    )
  }
  return true
}

export function ensureLookSync(gs: GlowState): LookState {
  if (gs.lookState) return gs.lookState
  const lookMod = gs.device.createShaderModule({ label: 'glow look', code: `${HEAD}${DISPLAY}${LOOK_FRAG_WGSL}` })
  const brightMod = gs.device.createShaderModule({ label: 'glow bright-albedo', code: `${HEAD}${BRIGHT_ALBEDO_WGSL}` })
  const motionMod = gs.device.createShaderModule({ label: 'glow motion-blur', code: MOTION_BLUR_WGSL })
  const dofMod = gs.device.createShaderModule({ label: 'glow dof-bokeh', code: DOF_BOKEH_WGSL })
  const { lookLayout, brightAuxLayout, motionLayout, dofLayout } = createLookLayouts(gs)
  const lookPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout, lookLayout] })
  const motionPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [motionLayout] })
  const dofPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [dofLayout] })
  gs.lookState = makeLookResources(gs, 
    lookMod,
    lookPipeLayout,
    lookLayout,
    createRenderPipeline(gs.device, {
      label: 'glow lastLook',
      layout: lookPipeLayout,
      vertex: { module: lookMod, entryPoint: 'vs' },
      fragment: { module: lookMod, entryPoint: 'lastLook', constants: compositeConstants(gs, 0), targets: [{ format: gs.gpu.format }] },
    }, { warmPhase: 'idle', allowSync: true }),
    brightAuxLayout,
    createRenderPipeline(gs.device, {
      label: 'glow brightAlbedo',
      layout: gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout, brightAuxLayout] }),
      vertex: { module: brightMod, entryPoint: 'vs' },
      fragment: { module: brightMod, entryPoint: 'brightAlbedo', targets: [{ format: gs.small }] },
    }, { warmPhase: 'idle', allowSync: true }),
    motionLayout,
    createComputePipeline(gs.device, { label: 'glow tileMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_tile_max' } }, { warmPhase: 'idle', allowSync: true }),
    createComputePipeline(gs.device, { label: 'glow neighborMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_neighbor_max' } }, { warmPhase: 'idle', allowSync: true }),
    createComputePipeline(gs.device, { label: 'glow motionBlur', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_motion_blur' } }, { warmPhase: 'idle', allowSync: true }),
    dofLayout,
    createComputePipeline(gs.device, { label: 'glow dofCoc', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_coc' } }, { warmPhase: 'idle', allowSync: true }),
    createComputePipeline(gs.device, { label: 'glow dofGather', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_gather' } }, { warmPhase: 'idle', allowSync: true }),
  )
  return gs.lookState
}

export function warmLook(gs: GlowState) {
  return (gs.lookWarming ??= buildLookAsync(gs).catch((e) => {
  console.warn('glow: stylised look passes could not be built', e)
  return false
}))
}

export function ensureLookComputeTargets(gs: GlowState, ls: LookState, w: number, h: number, needMotion: boolean, needDof: boolean) {
  const rw = Math.max(1, w)
  const rh = Math.max(1, h)
  const grow = rw > ls.capW || rh > ls.capH
  if (grow) {
    const { size } = fittedAllocationSize([ls.capW, ls.capH], [rw, rh])
    ls.capW = size[0]
    ls.capH = size[1]
    ls.tileW = Math.max(1, Math.ceil(ls.capW / MOTION_TILE_K))
    ls.tileH = Math.max(1, Math.ceil(ls.capH / MOTION_TILE_K))
    ls.tileMaxTex?.destroy(); ls.tileMaxTex = null; ls.tileMaxView = null
    ls.neighborMaxTex?.destroy(); ls.neighborMaxTex = null; ls.neighborMaxView = null
    ls.motionOutTex?.destroy(); ls.motionOutTex = null; ls.motionOutView = null
    ls.dofCocTex?.destroy(); ls.dofCocTex = null; ls.dofCocView = null
    ls.dofOutTex?.destroy(); ls.dofOutTex = null; ls.dofOutView = null
  }
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
  if (needMotion && !ls.motionOutTex) {
    ls.tileMaxTex = gs.device.createTexture({ label: 'glow-tile-max', size: [ls.tileW, ls.tileH], format: 'rgba16float', usage })
    ls.tileMaxView = ls.tileMaxTex.createView()
    ls.neighborMaxTex = gs.device.createTexture({ label: 'glow-neighbor-max', size: [ls.tileW, ls.tileH], format: 'rgba16float', usage })
    ls.neighborMaxView = ls.neighborMaxTex.createView()
    ls.motionOutTex = gs.device.createTexture({ label: 'glow-motion-out', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
    ls.motionOutView = ls.motionOutTex.createView()
  }
  if (needDof && !ls.dofOutTex) {
    ls.dofCocTex = gs.device.createTexture({ label: 'glow-dof-coc', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
    ls.dofCocView = ls.dofCocTex.createView()
    ls.dofOutTex = gs.device.createTexture({ label: 'glow-dof-out', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
    ls.dofOutView = ls.dofOutTex.createView()
  }
}
