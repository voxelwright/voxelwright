// Textures, buffers, bind groups and fallbacks the march owns, grown on demand and never shrunk mid-frame (#1603).
import type { MarchState } from './state.ts'
import { DEPTH } from '../../probe/gpu.ts'
import { HALF_DEPTH_FLOAT_FORMAT, HALF_VEL_FORMAT, VIS_NORMAL_FORMAT, SHADE_EXTRA_BYTES, REFL_PARAMS_BYTES } from './config.ts'
import { SHADE_TILE_ARGS_BYTES, SHADE_TILE_ARGS_RESET, SHADE_TILE_BUCKETS, shadeTileGrid } from '../march-shade/tile-lists.ts'
import type { TargetAux } from './types.ts'
import { GLOBALS, SUNLIT } from './wgsl-lib.ts'
import { treeCommonWgsl, SKY_COLUMN } from '../march-trace.ts'
import { TRACE_PARAMS_BYTES } from '../march-trace/common.ts'
import { LATER_GO, LATER_HEAD, NEAR_HEAD } from '../march-trace/vis.ts'
import { ROAD_BASIS } from '../road-surface.ts'
import { createRoadRunoff } from '../road-runoff.ts'
import { noteLazyFailure } from '../build-skew.ts'
import { createRenderGraph } from '../render-graph.ts'
import { createLocalLights } from '../lights.ts'
import { createTubeLights } from '../tube-lights.ts'
import { createWorkbenchKnobs } from '../workbench-knobs.ts'
import { WIRE_SHADOW_UNIFORM_BYTES } from '../march-shade-wgsl.ts'
import { WIND_SAMPLE_UNIFORM_BYTES } from '../wind-field.ts'
import { fittedAllocationSize } from '../target-fit.ts'

/** Shared by the march and the storefront pass before the sky tables are ready. */
export function createSkyShFallback(device: GPUDevice) {
  return device.createBuffer({ label: 'march-skysh-fallback', size: 9 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM })
}

/** `behind` allows a look to begin at a window plane. A released city's first view can draw while Metal compiles its mirrors. */
/**
 * Bounded LRU cache for per-size MRT auxiliary targets (`panes` / `velocity` / `visNormal`).
 * Hits promote the entry to most-recently-used, and active/pinned entries are never evicted.
 */
export function createAuxCache<T>(
  max: number,
  create: (w: number, h: number) => T,
  destroy: (item: T) => void,
) {
  const kept = new Map<string, T>()
  const pins = new Map<T, number>()
  let active: T | null = null
  const isProtected = (item: T) => item === active || (pins.get(item) ?? 0) > 0
  return {
    get(size: readonly [number, number]): T {
      const w = Math.max(1, size[0]), h = Math.max(1, size[1])
      const key = `${w}x${h}`
      let item = kept.get(key)
      if (item !== undefined) {
        // Re-insert so Map iteration order tracks true LRU recency.
        kept.delete(key)
        kept.set(key, item)
        return item
      }
      while (kept.size >= max) {
        let victimKey: string | null = null
        let victim: T | undefined
        for (const [k, v] of kept) {
          if (!isProtected(v)) { victimKey = k; victim = v; break }
        }
        if (victimKey === null) break
        kept.delete(victimKey)
        destroy(victim!)
      }
      item = create(w, h)
      kept.set(key, item)
      return item
    },
    setActive(item: T | null): void { active = item },
    pin(item: T): void { pins.set(item, (pins.get(item) ?? 0) + 1) },
    unpin(item: T): void {
      const n = (pins.get(item) ?? 0) - 1
      if (n > 0) pins.set(item, n)
      else pins.delete(item)
    },
    evict(item: T): boolean {
      if (isProtected(item)) return false
      for (const [k, v] of kept) {
        if (v === item) {
          kept.delete(k)
          destroy(v)
          return true
        }
      }
      return false
    },
    get size(): number { return kept.size },
    has(size: readonly [number, number]): boolean {
      return kept.has(`${Math.max(1, size[0])}x${Math.max(1, size[1])}`)
    },
    destroyAll(immediate?: (item: T) => void): void {
      const fn = immediate ?? destroy
      for (const v of kept.values()) fn(v)
      kept.clear()
      pins.clear()
      active = null
    },
  }
}

const restirLayers = new WeakMap<GPUTexture, { readonly diffuse: GPUTextureView; readonly specular: GPUTextureView }>()

/**
 * The packed ReSTIR array's two layers as views the scene denoiser writes (#1681): diffuse in layer 0, specular in 1,
 * so the light lands where the shade reads it without a copy. New views when the array is made again (it grows).
 */
export function restirPackedLayers(st: MarchState, w: number, h: number) {
  const tex = ensureRestirPacked(st, w, h)
  let views = restirLayers.get(tex)
  if (!views) {
    views = {
      diffuse: tex.createView({ label: 'march-restir-packed-diffuse', dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }),
      specular: tex.createView({ label: 'march-restir-packed-specular', dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 }),
    }
    restirLayers.set(tex, views)
  }
  return views
}

export function ensureRestirPacked(st: MarchState, w: number, h: number): GPUTexture {
  if (!st.restirPackedTex || st.restirPackedW < w || st.restirPackedH < h) {
    st.restirPackedTex?.destroy()
    const { size } = fittedAllocationSize([st.restirPackedW, st.restirPackedH], [w, h])
    st.restirPackedW = size[0]
    st.restirPackedH = size[1]
    st.restirPackedTex = st.device.createTexture({
      label: 'march-restir-packed',
      size: [st.restirPackedW, st.restirPackedH, 2],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.STORAGE_BINDING,
    })
    st.restirPackedView = st.restirPackedTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  }
  return st.restirPackedTex
}

export function makeShadeBind1With(st: MarchState, reflView: GPUTextureView) {
  return st.device.createBindGroup({
  layout: st.shadeLayout1,
  entries: [
    { binding: 0, resource: st.vis0View },
    { binding: 1, resource: st.vis1View },
    { binding: 2, resource: { buffer: st.shadeExtra } },
    { binding: 3, resource: st.boundGtaoView },
    { binding: 4, resource: st.boundGiView },
    { binding: 5, resource: st.boundRestirView },
    { binding: 6, resource: st.halfGeomView ?? st.zeroHalfView },
    { binding: 7, resource: reflView },
  ],
})
}

export function rebuildShadeBind1(st: MarchState) {
  if (!st.vis0View || !st.vis1View) return
  st.shadeBind1 = makeShadeBind1With(st, st.reflFallbackView)
  st.shadeBind1Refl = st.reflHistView ? [makeShadeBind1With(st, st.reflHistView[0]), makeShadeBind1With(st, st.reflHistView[1])] : null
}

// Releases only GTAO's screen-sized textures while keeping its 4 compiled compute pipelines alive across
// phone rotations and background trims, eliminating `latePipelineCompile` / `cold_draw` bursts (#2114).
export function releaseGtaoTargets(st: MarchState) {
  st.gtaoGen++
  st.gtaoGrowing = null
  st.gtaoMax = [0, 0]
  st.lastGtaoRan = false
  st.boundGtaoView = st.gtaoFallbackView
  if (st.gtaoPass) {
    rebuildShadeBind1(st)
    st.gtaoPass.releaseTargets()
  }
}

// The viewport may still fit on a smaller display when dropping a tier.
// Cancel pending work too, so a late completion cannot put the large pass back.
export function releaseGtao(st: MarchState) {
  st.gtaoGen++
  st.gtaoGrowing = null
  const old = st.gtaoPass
  st.gtaoPass = null
  st.gtaoMax = [0, 0]
  st.boundGtaoView = st.gtaoFallbackView
  if (old) {
    rebuildShadeBind1(st)
    old.destroy()
  }
}

/** Drops `cs_refl_classify`'s bind group and the views it was made with, so the next frame binds live ones. */
function unbindSurface(st: MarchState) {
  st.reflClassifyBind1 = null
  st.reflBoundHalfGeomView = null
  st.reflBoundHalfVelView = null
  st.reflBoundHalfMatView = null
  st.reflBoundHalfDepthView = null
}

/** The half G-buffer textures the march owns, each once (material and albedo share one). */
const halfGbufTextures = (st: MarchState): GPUTexture[] =>
  [...new Set([st.halfDepthTex, st.halfDepthFloatTex, st.halfVelTex, st.halfMatTex, st.halfAlbedoTex])].filter((t) => !!t)

/** Forgets them (the caller destroys them): the next `ensureHalfGbufTextures` makes what its frame needs. */
function forgetHalfGbuf(st: MarchState) {
  st.halfDepthTex = null
  st.halfDepthRasterView = null
  st.halfDepthFloatTex = null
  st.halfDepthFloatView = null
  st.halfVelTex = null
  st.halfMatTex = null
  st.halfAlbedoTex = null
  st.halfMatAlbedoView = null
  st.halfAllocW = 0
  st.halfAllocH = 0
}

/** Releases split-reflection history/meta textures and tile list buffer when split reflections turn off (#2509). */
export function releaseSplitRefl(st: MarchState) {
  const had = Boolean(
    st.reflHistTex || st.reflMetaTex || st.reflListBuf
    || st.reflHalfGeomFallbackTex || st.reflHalfVelFallbackTex || st.reflHalfMatFallbackTex || st.reflHalfDepthFallbackTex,
  )
  const hist = st.reflHistTex
  const meta = st.reflMetaTex
  const list = st.reflListBuf
  const fbGeom = st.reflHalfGeomFallbackTex
  const fbVel = st.reflHalfVelFallbackTex
  const fbMat = st.reflHalfMatFallbackTex
  const fbDepth = st.reflHalfDepthFallbackTex
  st.reflHistTex = null
  st.reflHistView = null
  st.reflMetaTex = null
  st.reflMetaView = null
  st.reflListBuf = null
  st.reflHalfGeomFallbackTex = null
  st.reflHalfGeomFallbackView = null
  st.reflHalfVelFallbackTex = null
  st.reflHalfVelFallbackView = null
  st.reflHalfMatFallbackTex = null
  st.reflHalfMatFallbackView = null
  st.reflHalfDepthFallbackTex = null
  st.reflHalfDepthFallbackView = null
  unbindSurface(st)
  st.reflAllocW = 0
  st.reflAllocH = 0
  st.reflListCap = 0
  st.reflNeedsReset = true
  st.reflTraceBind1 = null
  st.reflDenoiseBind1 = null
  if (had) {
    rebuildShadeBind1(st)
    const destroy = () => {
      try { if (hist) { hist[0].destroy(); hist[1].destroy() } } catch { /* ignore */ }
      try { if (meta) { meta[0].destroy(); meta[1].destroy() } } catch { /* ignore */ }
      try { list?.destroy() } catch { /* ignore */ }
      try { fbGeom?.destroy() } catch { /* ignore */ }
      try { fbVel?.destroy() } catch { /* ignore */ }
      try { fbMat?.destroy() } catch { /* ignore */ }
      try { fbDepth?.destroy() } catch { /* ignore */ }
    }
    const q = st.device.queue
    if (typeof q?.onSubmittedWorkDone === 'function') void q.onSubmittedWorkDone().then(destroy, destroy)
    else destroy()
  }
}

/** Releases the packed ReSTIR output array texture when ReSTIR turns off (#2509). */
export function releaseRestirPacked(st: MarchState) {
  const old = st.restirPackedTex
  if (!old) return
  st.restirPackedTex = null
  st.restirPackedView = null
  st.restirPackedW = 0
  st.restirPackedH = 0
  st.boundRestirView = st.zeroHalfArrayView
  rebuildShadeBind1(st)
  const destroy = () => { try { old.destroy() } catch { /* ignore */ } }
  const q = st.device.queue
  if (typeof q?.onSubmittedWorkDone === 'function') void q.onSubmittedWorkDone().then(destroy, destroy)
  else destroy()
}

/** Releases the screen-sized 16x16 shade-class tile list & grid buffers when neither reflections nor half-Gbuf are active (#2646, S5/S7b). */
export function releaseTileLists(st: MarchState) {
  const old = st.tileListsBuf
  const oldGrid = st.tileGridBuf
  st.tileListsBuf = null
  st.tileGridBuf = null
  st.tileMaxTiles = 0
  st.tileGrid[0] = 0
  st.tileGrid[1] = 0
  st.lastTileListsRan = false
  st.lastShadeTiled = false
  if (!old && !oldGrid) return
  unbindSurface(st)
  if (st.shadeBind0) st.shadeBind0 = makeShadeBind0(st)
  const destroy = () => {
    try { old?.destroy() } catch { /* ignore */ }
    try { oldGrid?.destroy() } catch { /* ignore */ }
  }
  const q = st.device.queue
  if (typeof q?.onSubmittedWorkDone === 'function') void q.onSubmittedWorkDone().then(destroy, destroy)
  else destroy()
}

/** Releases half-res G-buffer textures when both GI and ReSTIR are disabled (#2509). */
export function releaseHalfGbuf(st: MarchState) {
  const doomed = halfGbufTextures(st)
  if (!doomed.length) return
  forgetHalfGbuf(st)
  st.halfGeomView = null
  unbindSurface(st)
  const destroy = () => { for (const t of doomed) try { t.destroy() } catch { /* ignore */ } }
  const q = st.device.queue
  if (typeof q?.onSubmittedWorkDone === 'function') void q.onSubmittedWorkDone().then(destroy, destroy)
  else destroy()
}

export function ensureGtaoSize(st: MarchState, needW: number, needH: number) {
  if (st.marchDestroyed || !st.gtaoWanted || !st.hasCompute || st.behind || st.gtaoGrowing || st.gtaoFailed) return
  if (needW < 16 || needH < 16) return
  if (st.gtaoPass?.ready && needW <= st.gtaoMax[0] && needH <= st.gtaoMax[1]) return
  const { size } = fittedAllocationSize(st.gtaoPass?.ready ? st.gtaoMax : [0, 0], [needW, needH])
  const nextMax: [number, number] = [Math.max(16, size[0]), Math.max(16, size[1])]
  // Fast path (#2114): when the pass already exists with compiled compute pipelines, resize textures in place
  // synchronously instead of destroying and recompiling all 4 GTAO pipelines on every rotation/resize.
  if (st.gtaoPass) {
    st.gtaoPass.resize(nextMax)
    st.gtaoMax = nextMax
    st.boundGtaoView = st.gtaoPass.view
    rebuildShadeBind1(st)
    return
  }
  const gen = st.gtaoGen
  const p = import('../gtao.ts')
    .then(({ createGtao }) => createGtao(st.device, nextMax, { halfRes: true, temporal: st.taaMetaOn, visInput: true, skipPrivateRaw: true }))
    .then(
      (nextPass) => {
        if (st.marchDestroyed || gen !== st.gtaoGen) { nextPass.destroy(); return }
        const oldPass = st.gtaoPass
        st.gtaoPass = nextPass
        st.gtaoMax = nextMax
        st.boundGtaoView = nextPass.view
        rebuildShadeBind1(st)
        if (oldPass) {
          const done = st.device.queue.onSubmittedWorkDone?.()
          if (done) void done.then(() => oldPass.destroy(), () => oldPass.destroy())
          else oldPass.destroy()
        }
      },
      (error: unknown) => {
        if (st.marchDestroyed || gen !== st.gtaoGen) return
        st.gtaoFailed = true; console.error('GTAO init/resize failed', error); void noteLazyFailure('GTAO', error)
      },
    ).finally(() => { if (st.gtaoGrowing === p) st.gtaoGrowing = null })
  st.gtaoGrowing = p
}

/** The half G-buffer's own textures for a frame `by` writes, with only that maker's depth: `depth32float` or `r32float`. */
export function ensureHalfGbufTextures(st: MarchState, w: number, h: number, by: 'surface' | 'raster') {
  growHalfGbufColour(st, w, h)
  const size = [st.halfAllocW, st.halfAllocH]
  if (by === 'surface') {
    if (!st.halfDepthFloatTex || !st.halfDepthFloatView) {
      st.halfDepthFloatTex = st.device.createTexture({ label: 'march-half-depth-float', size, format: HALF_DEPTH_FLOAT_FORMAT, usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      st.halfDepthFloatView = st.halfDepthFloatTex.createView()
    }
    st.halfDepthView = st.halfDepthFloatView
  } else {
    if (!st.halfDepthTex || !st.halfDepthRasterView) {
      st.halfDepthTex = st.device.createTexture({ label: 'march-half-depth', size, format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      st.halfDepthRasterView = st.halfDepthTex.createView()
    }
    st.halfDepthView = st.halfDepthRasterView
  }
}

function growHalfGbufColour(st: MarchState, w: number, h: number) {
  const needHalfW = Math.max(1, (w + 1) >> 1)
  const needHalfH = Math.max(1, (h + 1) >> 1)
  if (needHalfW <= st.halfAllocW && needHalfH <= st.halfAllocH && st.halfVelTex && st.halfMatTex && st.halfAlbedoTex && st.halfMatAlbedoView) return
  const { size } = fittedAllocationSize([st.halfAllocW, st.halfAllocH], [needHalfW, needHalfH])
  for (const old of halfGbufTextures(st)) old.destroy()
  forgetHalfGbuf(st)
  st.halfAllocW = size[0]
  st.halfAllocH = size[1]
  const halfColorUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
  st.halfVelTex = st.device.createTexture({ label: 'march-half-vel', size: [st.halfAllocW, st.halfAllocH], format: HALF_VEL_FORMAT, usage: halfColorUsage })
  // Pack material (layer 0) and albedo (layer 1) in one 2-layer rgba8unorm array so cs_refl_classify stays within WebGPU's baseline 4-storage-texture limit (#2646).
  const matAlbedoTex = st.device.createTexture({ label: 'march-half-mat-albedo', size: [st.halfAllocW, st.halfAllocH, 2], format: 'rgba8unorm', usage: halfColorUsage })
  st.halfMatTex = matAlbedoTex
  st.halfAlbedoTex = matAlbedoTex
  st.halfVelView = st.halfVelTex.createView()
  st.halfMatView = matAlbedoTex.createView({ label: 'march-half-mat', dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 })
  st.halfAlbedoView = matAlbedoTex.createView({ label: 'march-half-albedo', dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 })
  st.halfMatAlbedoView = matAlbedoTex.createView({ label: 'march-half-mat-albedo', dimension: '2d-array', arrayLayerCount: 2 })
  unbindSurface(st)
  rebuildShadeBind1(st)
}

function makeVisBind1(st: MarchState): void {
  st.visBind1 = st.device.createBindGroup({
    layout: st.visLayout1,
    entries: [
      { binding: 0, resource: { buffer: st.traceParams } },
      { binding: 1, resource: st.beamView },
      { binding: 2, resource: st.vis0View },
      { binding: 3, resource: st.vis1View },
      { binding: 10, resource: st.treeVeilView },
    ],
  })
}

/** Puts the veil's texture (null: the 1 x 1 of nothing) where the visibility passes read it. False if it was not there yet, and so is not in passes already recorded. */
export function bindTreeVeil(st: MarchState, view: GPUTextureView | null): boolean {
  const next = view ?? st.treeVeilFallbackView
  if (st.treeVeilView === next) return true
  st.treeVeilView = next
  if (st.visBind1) makeVisBind1(st)
  st.visCoarseBind1 = st.visFlatBind1 = st.visEdgeBind1 = st.visPanesBind1 = st.visAgainBind1 = null
  return false
}

export function ensureVisTextures(st: MarchState, w: number, h: number) {
  const needW = Math.max(1, w), needH = Math.max(1, h)
  if (needW <= st.visAllocW && needH <= st.visAllocH && st.beamTex && st.vis0Tex && st.vis1Tex) return
  const { size } = fittedAllocationSize([st.visAllocW, st.visAllocH], [needW, needH])
  st.visAllocW = size[0]
  st.visAllocH = size[1]
  const bw = Math.max(1, Math.ceil(st.visAllocW / 4))
  const bh = Math.max(1, Math.ceil(st.visAllocH / 4))
  st.beamTex?.destroy()
  st.vis0Tex?.destroy()
  st.vis1Tex?.destroy()
  st.beamTex = st.device.createTexture({ label: 'march-beam', size: [bw, bh], format: 'r32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
  st.vis0Tex = st.device.createTexture({ label: 'march-vis0', size: [st.visAllocW, st.visAllocH], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
  st.vis1Tex = st.device.createTexture({ label: 'march-vis1', size: [st.visAllocW, st.visAllocH], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
  st.beamView = st.beamTex.createView()
  st.vis0View = st.vis0Tex.createView()
  st.vis1View = st.vis1Tex.createView()
  st.beamBind1 = st.device.createBindGroup({
    layout: st.beamLayout1,
    entries: [{ binding: 0, resource: { buffer: st.traceParams } }, { binding: 1, resource: st.beamView }],
  })
  makeVisBind1(st)
  st.halfGbufBind1 = st.device.createBindGroup({
    layout: st.halfGbufLayout1,
    entries: [
      { binding: 0, resource: { buffer: st.shadeExtra } },
      { binding: 1, resource: st.vis0View },
      { binding: 2, resource: st.vis1View },
    ],
  })
  st.visCoarseBind1 = null
  st.visFlatBind1 = null
  st.visEdgeBind1 = null
  st.visPanesBind1 = null
  st.visAgainBind1 = null
  st.visWallsBind1 = null
  st.visNearBind1 = null
  st.reflClassifyBind1 = null
  st.reflTraceBind1 = null
  st.reflDenoiseBind1 = null
  st.neonBind = null
  st.sdfClayBind = null
  // (Each maker's depth comes back at the new size when a frame next asks for it.)
  if (st.halfVelTex) growHalfGbufColour(st, st.visAllocW, st.visAllocH)
  rebuildShadeBind1(st)
}

/** How often a ray may go on past the end of a far wall, each time with a trace and a far-wall pass of its own. */
export const FAR_GOES = 3
/** What a list of what is left for later begins as: its two indirect calls and counts, one row for each number of goes. */
export const LATER_RESET_BYTES = (LATER_GO + 4) * 4
/** Reset row size for `nearBuf`: `[wgX=0, wgY=1, wgZ=1, count=0, coarse=0|1, 0, 0, 0]` (`NEAR_HEAD * 4` bytes, #2855). */
export const NEAR_RESET_BYTES = NEAR_HEAD * 4

export function ensureCoarseVisTextures(st: MarchState, w: number, h: number) {
  const needW = Math.max(1, (w + 1) >> 1)
  const needH = Math.max(1, (h + 1) >> 1)
  const needPixels = Math.max(1, w * h)
  if (!st.edgeArgsResetBuf) {
    st.edgeArgsResetBuf = st.device.createBuffer({ label: 'march-vis-edge-reset', size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
    new Uint32Array(st.edgeArgsResetBuf.getMappedRange()).set([0, 1, 1, 0])
    st.edgeArgsResetBuf.unmap()
  }
  if (!st.edgeArgsBuf) {
    st.edgeArgsBuf = st.device.createBuffer({ label: 'march-vis-edge-args', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    st.visFlatBind1 = null
    st.visEdgeBind1 = null
  }
  if (needPixels > st.edgeListCapPixels || !st.edgeListBuf) {
    st.edgeListCapPixels = Math.max(st.edgeListCapPixels, needPixels)
    st.edgeListBuf?.destroy()
    st.edgeListBuf = st.device.createBuffer({ label: 'march-vis-edge-list', size: st.edgeListCapPixels * 4, usage: GPUBufferUsage.STORAGE })
    st.visFlatBind1 = null
    st.visEdgeBind1 = null
  }
  // What the walking stages leave to later passes: two words for each pixel (it is on the list once), and for one in eight
  // a ray that goes on past the end of a far wall (they are the edges of towers against the sky). Where nothing is left to
  // a later pass they are as short as can be bound.
  const laterPixels = st.farWallsEnabled || st.panesLaterEnabled ? needPixels : 8
  if (laterPixels > st.laterCapPixels || !st.laterBuf || !st.againBuf) {
    st.laterCapPixels = Math.max(st.laterCapPixels, laterPixels)
    st.laterBuf?.destroy()
    st.againBuf?.destroy()
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    st.laterBuf = st.device.createBuffer({ label: 'march-vis-later', size: (LATER_HEAD + st.laterCapPixels * 2) * 4, usage })
    st.againBuf = st.device.createBuffer({ label: 'march-vis-again', size: (LATER_HEAD + 2 * Math.ceil(st.laterCapPixels / 8)) * 4, usage })
    st.visCoarseBind1 = null
    st.visFlatBind1 = null
    st.visEdgeBind1 = null
    st.visPanesBind1 = null
    st.visAgainBind1 = null
    st.visWallsBind1 = null
    st.visNearBind1 = null
  }
  const nearPixels = st.nearLaterEnabled ? needPixels : 1
  if (nearPixels > st.nearCapPixels || !st.nearBuf) {
    st.nearCapPixels = Math.max(st.nearCapPixels, nearPixels)
    st.nearBuf?.destroy()
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    st.nearBuf = st.device.createBuffer({ label: 'march-vis-near', size: (NEAR_HEAD + st.nearCapPixels * 4) * 4, usage })
    st.visCoarseBind1 = null
    st.visEdgeBind1 = null
    st.visNearBind1 = null
  }
  if (!st.nearResetBuf) {
    st.nearResetBuf = st.device.createBuffer({ label: 'march-vis-near-reset', size: 2 * NEAR_RESET_BYTES, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
    const words = new Uint32Array(st.nearResetBuf.getMappedRange())
    // Row 0: full-res edge pass (coarse = 0); Row 1: coarse 2x2 pass (coarse = 1).
    words.set([0, 1, 1, 0, 0, 0, 0, 0], 0)
    words.set([0, 1, 1, 0, 1, 0, 0, 0], NEAR_HEAD)
    st.nearResetBuf.unmap()
  }
  if (!st.laterResetBuf) {
    st.laterResetBuf = st.device.createBuffer({ label: 'march-vis-later-reset', size: (FAR_GOES + 1) * LATER_RESET_BYTES, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
    const words = new Uint32Array(st.laterResetBuf.getMappedRange())
    for (let goes = 0; goes <= FAR_GOES; goes++) {
      words.set([0, 1, 1, 0, goes], goes * (LATER_RESET_BYTES / 4))
      // (The rays that are taken up again are told by the top bit of their count: TAKEN_UP.)
      words.set([0, 1, 1, 0x80000000], goes * (LATER_RESET_BYTES / 4) + LATER_GO)
    }
    st.laterResetBuf.unmap()
  }
  st.laterNoneBuf ??= st.device.createBuffer({ label: 'march-vis-later-none', size: (LATER_HEAD + 2) * 4, usage: GPUBufferUsage.STORAGE })
  if (needW > st.coarseAllocW || needH > st.coarseAllocH || !st.vis0CoarseTex || !st.vis1CoarseTex) {
    const { size } = fittedAllocationSize([st.coarseAllocW, st.coarseAllocH], [needW, needH])
    st.coarseAllocW = size[0]
    st.coarseAllocH = size[1]
    st.vis0CoarseTex?.destroy()
    st.vis1CoarseTex?.destroy()
    st.vis0CoarseTex = st.device.createTexture({ label: 'march-vis0-coarse', size: [st.coarseAllocW, st.coarseAllocH], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    st.vis1CoarseTex = st.device.createTexture({ label: 'march-vis1-coarse', size: [st.coarseAllocW, st.coarseAllocH], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    st.vis0CoarseView = st.vis0CoarseTex.createView()
    st.vis1CoarseView = st.vis1CoarseTex.createView()
    st.visCoarseBind1 = null
    st.visFlatBind1 = null
    st.visWallsBind1 = null
    st.visNearBind1 = null
  }
  if (!st.visCoarseBind1) {
    st.visCoarseBind1 = st.device.createBindGroup({
      layout: st.visCoarseLayout1,
      entries: [
        { binding: 0, resource: { buffer: st.traceParams } },
        { binding: 1, resource: st.beamView },
        { binding: 2, resource: st.vis0CoarseView! },
        { binding: 3, resource: st.vis1CoarseView! },
        { binding: 10, resource: st.treeVeilView },
        { binding: 11, resource: { buffer: st.laterBuf } },
        { binding: 15, resource: { buffer: st.nearBuf } },
      ],
    })
  }
  if (!st.visFlatBind1) {
    st.visFlatBind1 = st.device.createBindGroup({
      layout: st.visFlatLayout1,
      entries: [
        { binding: 0, resource: { buffer: st.traceParams } },
        { binding: 1, resource: st.beamView },
        { binding: 2, resource: st.vis0View },
        { binding: 3, resource: st.vis1View },
        { binding: 10, resource: st.treeVeilView },
        { binding: 4, resource: st.vis0CoarseView! },
        { binding: 5, resource: st.vis1CoarseView! },
        { binding: 6, resource: { buffer: st.edgeArgsBuf } },
        { binding: 7, resource: { buffer: st.edgeListBuf } },
        { binding: 11, resource: { buffer: st.laterBuf } },
      ],
    })
  }
  const edges = (args: GPUBufferBinding, list: GPUBufferBinding, later: GPUBuffer, near: GPUBuffer) => st.device.createBindGroup({
    layout: st.visEdgeLayout1,
    entries: [
      { binding: 0, resource: { buffer: st.traceParams } },
      { binding: 1, resource: st.beamView },
      { binding: 2, resource: st.vis0View },
      { binding: 3, resource: st.vis1View },
      { binding: 10, resource: st.treeVeilView },
      { binding: 8, resource: args },
      { binding: 9, resource: list },
      { binding: 11, resource: { buffer: later } },
      { binding: 15, resource: { buffer: near } },
    ],
  })
  const takenUp = (list: GPUBuffer, later: GPUBuffer, near: GPUBuffer) => edges({ buffer: list, offset: LATER_GO * 4, size: 16 }, { buffer: list, offset: LATER_HEAD * 4 }, later, near)
  st.visEdgeBind1 ??= edges({ buffer: st.edgeArgsBuf }, { buffer: st.edgeListBuf }, st.laterBuf, st.nearBuf)
  // A ray deferred for panes either writes its 2-layer glass hit directly or routes single-hit window glass (level <= 1)
  // into `nearBuf` so `cs_vis_near` refines it (and forwards any L1 top/bottom face to `laterBuf`) without aliasing `laterBuf`.
  st.visPanesBind1 ??= takenUp(st.laterBuf, st.laterNoneBuf, st.nearBuf)
  st.visAgainBind1 ??= takenUp(st.againBuf, st.laterBuf, st.nearBuf)
  if (!st.visWallsBind1) {
    const walls = (vis0: GPUTextureView, vis1: GPUTextureView) => st.device.createBindGroup({
      layout: st.visWallsLayout1,
      entries: [
        { binding: 0, resource: { buffer: st.traceParams } },
        { binding: 2, resource: vis0 },
        { binding: 3, resource: vis1 },
        { binding: 12, resource: { buffer: st.laterBuf! } },
        { binding: 13, resource: { buffer: st.againBuf! } },
      ],
    })
    st.visWallsBind1 = [walls(st.vis0CoarseView!, st.vis1CoarseView!), walls(st.vis0View, st.vis1View)]
  }
  if (!st.visNearBind1) {
    const near = (vis0: GPUTextureView, vis1: GPUTextureView) => st.device.createBindGroup({
      layout: st.visNearLayout1,
      entries: [
        { binding: 0, resource: { buffer: st.traceParams } },
        { binding: 2, resource: vis0 },
        { binding: 3, resource: vis1 },
        { binding: 11, resource: { buffer: st.laterBuf! } },
        { binding: 14, resource: { buffer: st.nearBuf! } },
      ],
    })
    st.visNearBind1 = [near(st.vis0CoarseView!, st.vis1CoarseView!), near(st.vis0View, st.vis1View)]
  }
}

export function destroyAux(st: MarchState, gone: TargetAux) {
  const release = () => {
    gone.panes.destroy()
    gone.velocity.destroy()
    gone.visNormal.destroy()
  }
  const done = st.device.queue.onSubmittedWorkDone?.()
  if (done) void done.then(release, release)
  else release()
}

export function auxFor(st: MarchState, size: readonly [number, number]): TargetAux { return st.auxCache.get(size) }

export function panesView(st: MarchState, size: readonly [number, number]) { return auxFor(st, size).panesView }

export function runoffCommon(st: MarchState) { return GLOBALS + treeCommonWgsl(st.world) + SKY_COLUMN + SUNLIT + ROAD_BASIS }

export function ensureRunoff(st: MarchState) {
  if (st.marchDestroyed || !st.world.options.surveyedWalls || !st.detailedRain || !st.hasCompute || st.behind || st.runoff || st.runoffLoading || st.runoffFailed) return
  st.runoffLoading = createRoadRunoff(st.device, st.world, st.globals, st.roadBuffer, st.sunMaps.all, runoffCommon(st)).then(
    (r) => {
      if (st.marchDestroyed) { r.destroy(); return }
      st.runoff = r
      st.runoff.parked = st.pendingRunoffParked
      st.shadeBind0 = makeShadeBind0(st)
      if (st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
    },
    (err: unknown) => { st.runoffFailed = true; console.warn('road-runoff lazy init failed:', err) },
  ).finally(() => { st.runoffLoading = null })
}

export function activeWaterMap(st: MarchState) { return st.runoff?.map ?? st.fallbackWaterMap }

export function invalidateVisBind0(st: MarchState) { st.visBind0Cache = new WeakMap<GPUTextureView, GPUBindGroup>() }

export function invalidateShadeBind3(st: MarchState) { st.shadeBind3Cache = new WeakMap<GPUTextureView, GPUBindGroup>() }

export function resolveShadeBind3(st: MarchState) {
  const cloudView = st.extVolClouds?.view ?? st.volCloudsFallbackView
  const trailView = st.extGroundTrails?.textureView ?? st.groundTrailFallbackView
  const brickBuf = st.extBrickSurface?.buffer ?? st.brickSurfaceFallbackBuf
  if (trailView !== st.lastGroundTrailView || brickBuf !== st.lastBrickSurfaceBuf) {
    st.lastGroundTrailView = trailView
    st.lastBrickSurfaceBuf = brickBuf
    invalidateShadeBind3(st)
  }
  let bg = st.shadeBind3Cache.get(cloudView)
  if (!bg) {
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: st.extDynShadows?.uniformBuffer ?? st.dynShadowFallbackUniform } },
      { binding: 1, resource: st.extDynShadows?.shadowTextureView ?? st.dynShadowFallbackView },
      { binding: 2, resource: st.extDynShadows?.compareSampler ?? st.dynShadowFallbackCmp },
      { binding: 3, resource: st.extSkyLut?.skyView ?? st.skyViewFallbackView },
      { binding: 4, resource: st.extSkyLut?.skyViewSampler ?? st.skyFallbackLinear },
      { binding: 5, resource: st.extSkyLut?.aerialView ?? st.skyAerialFallbackView },
      { binding: 6, resource: st.extSkyLut?.clampSampler ?? st.skyFallbackLinear },
      { binding: 7, resource: { buffer: st.extSkyLut?.shBuffer ?? st.skyShFallbackBuf } },
      { binding: 8, resource: { buffer: st.waterCausticsFeed?.buffer ?? st.waterCausticsFallbackBuf } },
      { binding: 9, resource: { buffer: st.extCatenaryWires?.shadowUniformBuffer ?? st.wireShadowFallbackUniform } },
      { binding: 10, resource: st.extCatenaryWires?.shadowTextureView ?? st.wireShadowFallbackView },
      { binding: 11, resource: st.extCatenaryWires?.shadowSampler ?? st.wireShadowFallbackSamp },
      { binding: 12, resource: cloudView },
      { binding: 13, resource: st.extVolClouds?.sampler ?? st.skyFallbackLinear },
      { binding: 14, resource: { buffer: brickBuf } },
    ]
    if (st.canGroundTrails) {
      entries.push(
        { binding: 15, resource: trailView },
        { binding: 16, resource: st.extGroundTrails?.sampler ?? st.groundTrailFallbackSamp },
      )
    }
    bg = st.device.createBindGroup({
      label: 'march-shade-atmo-shadow-bg',
      layout: st.shadeLayout3,
      entries,
    })
    st.shadeBind3Cache.set(cloudView, bg)
  }
  return bg
}

export function resolveShadeBind2(st: MarchState) {
  const c = st.localLights.clustered
  if (!c) return st.clusterFallbackBind
  if (st.cachedClusterRef !== c.paramsBuffer || !st.cachedClusterBg) {
    st.cachedClusterRef = c.paramsBuffer
    st.cachedClusterBg = st.device.createBindGroup({
      label: 'march-shade-cluster-bg',
      layout: st.shadeLayout2,
      entries: [
        { binding: 0, resource: { buffer: c.paramsBuffer } },
        { binding: 1, resource: { buffer: c.lightsBuffer } },
        { binding: 2, resource: { buffer: c.clusterGridBuffer } },
        { binding: 3, resource: { buffer: c.lightIndexBuffer } },
        { binding: 4, resource: { buffer: c.goboBuffer } },
        { binding: 5, resource: c.goboAtlasView },
        { binding: 6, resource: c.goboSampler },
      ],
    })
  }
  return st.cachedClusterBg
}

/** The bind group of `march-shade/lamp-tiles.ts`, made again when what it reads or writes was. Null while there are no tile lists to write. */
export function resolveLampTilesBind(st: MarchState, layout: GPUBindGroupLayout): GPUBindGroup | null {
  const { tileGridBuf: grid, tileListsBuf: lists, tileArgsBuf: args } = st
  if (!grid || !lists || !args) return null
  const of = [layout, st.globals, st.shadeExtra, st.vis0View, st.vis1View, grid, lists, args]
  const had = st.lampTilesBind
  if (had && of.every((part, i) => part === had.of[i])) return had.group
  const group = st.device.createBindGroup({
    label: 'march-lamp-tiles-bg',
    layout,
    entries: [
      { binding: 0, resource: { buffer: st.globals } },
      { binding: 1, resource: { buffer: st.shadeExtra } },
      { binding: 2, resource: st.vis0View },
      { binding: 3, resource: st.vis1View },
      { binding: 4, resource: { buffer: grid } },
      { binding: 5, resource: { buffer: lists } },
      { binding: 6, resource: { buffer: args } },
    ],
  })
  st.lampTilesBind = { group, of }
  return group
}

export function makeBeamBind0(st: MarchState) {
  return st.device.createBindGroup({
  layout: st.beamLayout0,
  entries: [{ binding: 0, resource: { buffer: st.globals } }, { binding: 1, resource: { buffer: st.world.poolBuffer } }, { binding: 2, resource: { buffer: st.world.topBuffer } }],
})
}

export function makeVisBind0(st: MarchState) {
  invalidateVisBind0(st)
  const wView = st.extWindField?.textureView ?? st.windFallbackView
  const bg = st.device.createBindGroup({
    layout: st.visLayout0,
    entries: [
      { binding: 0, resource: { buffer: st.globals } },
      { binding: 1, resource: { buffer: st.world.poolBuffer } },
      { binding: 2, resource: { buffer: st.world.topBuffer } },
      { binding: 3, resource: { buffer: st.looks } },
      { binding: 4, resource: { buffer: st.roadBuffer } },
      { binding: 5, resource: { buffer: st.extWindField?.sampleUniformBuffer ?? st.windFallbackUniform } },
      { binding: 6, resource: wView },
      { binding: 7, resource: st.extWindField?.sampler ?? st.windFallbackSamp },
    ],
  })
  st.visBind0Cache.set(wView, bg)
  return bg
}

export function resolveVisBind0(st: MarchState) {
  const wView = st.extWindField?.textureView ?? st.windFallbackView
  let bg = st.visBind0Cache.get(wView)
  if (!bg) {
    bg = st.device.createBindGroup({
      layout: st.visLayout0,
      entries: [
        { binding: 0, resource: { buffer: st.globals } },
        { binding: 1, resource: { buffer: st.world.poolBuffer } },
        { binding: 2, resource: { buffer: st.world.topBuffer } },
        { binding: 3, resource: { buffer: st.looks } },
        { binding: 4, resource: { buffer: st.roadBuffer } },
        { binding: 5, resource: { buffer: st.extWindField?.sampleUniformBuffer ?? st.windFallbackUniform } },
        { binding: 6, resource: wView },
        { binding: 7, resource: st.extWindField?.sampler ?? st.windFallbackSamp },
      ],
    })
    st.visBind0Cache.set(wView, bg)
  }
  return bg
}

export function makeShadeBind0(st: MarchState) {
  return st.device.createBindGroup({
  layout: st.shadeLayout0,
  entries: [
    { binding: 0, resource: { buffer: st.globals } },
    { binding: 1, resource: { buffer: st.world.poolBuffer } },
    { binding: 2, resource: { buffer: st.world.topBuffer } },
    { binding: 3, resource: { buffer: st.looks } },
    { binding: 4, resource: st.sunMaps.all },
    { binding: 5, resource: st.screen.view },
    { binding: 6, resource: { buffer: st.marksBuffer } },
    { binding: 7, resource: { buffer: st.localLights.buffer } },
    { binding: 8, resource: { buffer: st.tubeLights.buffer } },
    { binding: 9, resource: { buffer: st.knobs.buffer } },
    { binding: 10, resource: { buffer: activeWaterMap(st) } },
    { binding: 11, resource: { buffer: st.tileListsBuf ?? st.tileListsDummyBuf } },
  ],
})
}

export function makeReflWorldBind0(st: MarchState) {
  return st.device.createBindGroup({
  label: 'march-refl-world-bg0',
  layout: st.reflWorldLayout0,
  entries: [
    { binding: 0, resource: { buffer: st.globals } },
    { binding: 1, resource: { buffer: st.world.poolBuffer } },
    { binding: 2, resource: { buffer: st.world.topBuffer } },
    { binding: 3, resource: { buffer: st.looks } },
    { binding: 4, resource: st.sunMaps.all },
    { binding: 10, resource: { buffer: activeWaterMap(st) } },
  ],
})
}

export function makeReflSkyBind2(st: MarchState) {
  return st.device.createBindGroup({
  label: 'march-refl-sky-bg2',
  layout: st.reflSkyLayout2,
  entries: [
    { binding: 0, resource: st.extSkyLut?.skyView ?? st.skyViewFallbackView },
    { binding: 1, resource: st.extSkyLut?.skyViewSampler ?? st.skyFallbackLinear },
    { binding: 2, resource: st.extSkyLut?.aerialView ?? st.skyAerialFallbackView },
    { binding: 3, resource: st.extSkyLut?.clampSampler ?? st.skyFallbackLinear },
    { binding: 4, resource: { buffer: st.extSkyLut?.shBuffer ?? st.skyShFallbackBuf } },
  ],
})
}

export interface ReflHalfGbufTargets {
  readonly geomView: GPUTextureView
  readonly velView: GPUTextureView
  readonly matAlbedoView: GPUTextureView
  readonly depthView: GPUTextureView
}

/** `cs_refl_classify`'s parameters and indirect arguments: all it needs when it only writes the half G-buffer. */
function ensureSurfaceBuffers(st: MarchState) {
  if (!st.reflParamsBuf) {
    st.reflParamsBuf = st.device.createBuffer({ label: 'march-refl-params', size: REFL_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  }
  if (!st.reflArgsResetBuf) {
    st.reflArgsResetBuf = st.device.createBuffer({ label: 'march-refl-args-reset', size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
    new Uint32Array(st.reflArgsResetBuf.getMappedRange()).set([0, 1, 1, 0])
    st.reflArgsResetBuf.unmap()
  }
  if (!st.reflArgsBuf) {
    st.reflArgsBuf = st.device.createBuffer({ label: 'march-refl-args', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    st.reflClassifyBind1 = null
    st.reflTraceBind1 = null
  }
  if (!st.tileArgsResetBuf) {
    st.tileArgsResetBuf = st.device.createBuffer({ label: 'march-shade-tile-args-reset', size: SHADE_TILE_ARGS_BYTES, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
    new Uint32Array(st.tileArgsResetBuf.getMappedRange()).set(SHADE_TILE_ARGS_RESET)
    st.tileArgsResetBuf.unmap()
  }
  if (!st.tileArgsBuf) {
    st.tileArgsBuf = st.device.createBuffer({ label: 'march-shade-tile-args', size: SHADE_TILE_ARGS_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    st.reflClassifyBind1 = null
  }
}

/** Grow-only 16x16 shade-class tile span list (`5 * maxTiles * 4` B) and linear tile-bucket grid (`maxTiles * 4` B, #2646 S5/S7b). */
export function ensureTileListBuffers(st: MarchState, w: number, h: number) {
  ensureSurfaceBuffers(st)
  const [tilesX, tilesY] = shadeTileGrid(w, h)
  const needMaxTiles = tilesX * tilesY
  if (!st.tileListsBuf || !st.tileGridBuf || needMaxTiles > st.tileMaxTiles) {
    st.tileMaxTiles = Math.max(st.tileMaxTiles, needMaxTiles)
    const prev = st.tileListsBuf
    const prevGrid = st.tileGridBuf
    st.tileListsBuf = st.device.createBuffer({
      label: 'march-shade-tile-lists',
      size: st.tileMaxTiles * SHADE_TILE_BUCKETS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    st.tileGridBuf = st.device.createBuffer({
      label: 'march-shade-tile-grid',
      size: st.tileMaxTiles * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    st.reflClassifyBind1 = null
    if (st.shadeBind0) st.shadeBind0 = makeShadeBind0(st)
    prev?.destroy()
    prevGrid?.destroy()
  }
}

/**
 * Binds `cs_refl_classify` (#2646): the half G-buffer it writes, or 1x1 stand-ins on a frame that only classifies
 * reflections, and the reflection worklist, or a stand-in on a frame that only writes the half G-buffer.
 * It binds four storage textures, WebGPU's baseline for a stage: `reflRawOut` is the trace's alone.
 */
export function ensureSurfaceBind(st: MarchState, half: ReflHalfGbufTargets | null) {
  ensureSurfaceBuffers(st)
  const usage = GPUTextureUsage.STORAGE_BINDING
  if (!half) {
    if (!st.reflHalfGeomFallbackTex) {
      st.reflHalfGeomFallbackTex = st.device.createTexture({ label: 'march-refl-half-geom-fallback', size: [1, 1], format: VIS_NORMAL_FORMAT, usage })
      st.reflHalfGeomFallbackView = st.reflHalfGeomFallbackTex.createView()
    }
    if (!st.reflHalfVelFallbackTex) {
      st.reflHalfVelFallbackTex = st.device.createTexture({ label: 'march-refl-half-vel-fallback', size: [1, 1], format: HALF_VEL_FORMAT, usage })
      st.reflHalfVelFallbackView = st.reflHalfVelFallbackTex.createView()
    }
    if (!st.reflHalfMatFallbackTex) {
      st.reflHalfMatFallbackTex = st.device.createTexture({ label: 'march-refl-half-mat-fallback', size: [1, 1, 2], format: 'rgba8unorm', usage })
      st.reflHalfMatFallbackView = st.reflHalfMatFallbackTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
    }
    if (!st.reflHalfDepthFallbackTex) {
      st.reflHalfDepthFallbackTex = st.device.createTexture({ label: 'march-refl-half-depth-fallback', size: [1, 1], format: HALF_DEPTH_FLOAT_FORMAT, usage })
      st.reflHalfDepthFallbackView = st.reflHalfDepthFallbackTex.createView()
    }
  }
  const geom = half?.geomView ?? st.reflHalfGeomFallbackView!
  const vel = half?.velView ?? st.reflHalfVelFallbackView!
  const mat = half?.matAlbedoView ?? st.reflHalfMatFallbackView!
  const depth = half?.depthView ?? st.reflHalfDepthFallbackView!
  if (st.reflBoundHalfGeomView !== geom || st.reflBoundHalfVelView !== vel || st.reflBoundHalfMatView !== mat || st.reflBoundHalfDepthView !== depth) {
    st.reflBoundHalfGeomView = geom
    st.reflBoundHalfVelView = vel
    st.reflBoundHalfMatView = mat
    st.reflBoundHalfDepthView = depth
    st.reflClassifyBind1 = null
  }
  if (!st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
  if (st.reflClassifyBind1) return
  // (Making or growing the real worklist drops this bind group, so the stand-in never outlives it.)
  if (!st.reflListBuf && !st.reflNoListBuf) {
    st.reflNoListBuf = st.device.createBuffer({ label: 'march-refl-no-list', size: 16, usage: GPUBufferUsage.STORAGE })
  }
  if ((!st.tileListsBuf || !st.tileGridBuf) && !st.tileNoListBuf) {
    st.tileNoListBuf = st.device.createBuffer({ label: 'march-shade-tile-no-list', size: SHADE_TILE_BUCKETS * 4, usage: GPUBufferUsage.STORAGE })
  }
  st.reflClassifyBind1 = st.device.createBindGroup({
    label: 'march-refl-classify-bg1',
    layout: st.reflClassifyLayout1,
    entries: [
      { binding: 0, resource: { buffer: st.reflParamsBuf! } },
      { binding: 1, resource: { buffer: st.shadeExtra } },
      { binding: 2, resource: st.vis0View },
      { binding: 3, resource: st.vis1View },
      { binding: 4, resource: { buffer: st.reflArgsBuf! } },
      { binding: 5, resource: { buffer: st.reflListBuf ?? st.reflNoListBuf! } },
      { binding: 17, resource: geom },
      { binding: 18, resource: vel },
      { binding: 19, resource: mat },
      { binding: 20, resource: depth },
      { binding: 28, resource: { buffer: st.tileArgsBuf! } },
      { binding: 29, resource: { buffer: st.tileListsBuf ?? st.tileNoListBuf! } },
      { binding: 30, resource: { buffer: st.tileGridBuf ?? st.tileNoListBuf! } },
    ],
  })
}

export function ensureReflTextures(st: MarchState, w: number, h: number, activeRawView: GPUTextureView) {
  const needW = Math.max(1, (w + 1) >> 1)
  const needH = Math.max(1, (h + 1) >> 1)
  const needTiles = needW * needH
  let rebuiltTex = false
  ensureSurfaceBuffers(st)
  if (!st.reflListBuf || needTiles > st.reflListCap) {
    const hadList = st.reflListBuf !== null
    st.reflListCap = Math.max(st.reflListCap, needTiles)
    st.reflListBuf?.destroy()
    st.reflListBuf = st.device.createBuffer({ label: 'march-refl-list', size: st.reflListCap * 4, usage: GPUBufferUsage.STORAGE })
    st.reflClassifyBind1 = null
    st.reflTraceBind1 = null
    if (hadList) rebuiltTex = true
  }
  if (!st.reflHistTex || !st.reflMetaTex || needW > st.reflAllocW || needH > st.reflAllocH) {
    const hadTex = st.reflHistTex !== null
    const { size } = fittedAllocationSize([st.reflAllocW, st.reflAllocH], [needW, needH])
    st.reflAllocW = size[0]
    st.reflAllocH = size[1]
    if (st.reflHistTex) { st.reflHistTex[0].destroy(); st.reflHistTex[1].destroy() }
    if (st.reflMetaTex) { st.reflMetaTex[0].destroy(); st.reflMetaTex[1].destroy() }
    const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    const hist0 = st.device.createTexture({ label: 'march-refl-hist-0', size: [st.reflAllocW, st.reflAllocH], format: 'rgba16float', usage })
    const hist1 = st.device.createTexture({ label: 'march-refl-hist-1', size: [st.reflAllocW, st.reflAllocH], format: 'rgba16float', usage })
    const meta0 = st.device.createTexture({ label: 'march-refl-meta-0', size: [st.reflAllocW, st.reflAllocH], format: 'rgba16float', usage })
    const meta1 = st.device.createTexture({ label: 'march-refl-meta-1', size: [st.reflAllocW, st.reflAllocH], format: 'rgba16float', usage })
    st.reflHistTex = [hist0, hist1]
    st.reflHistView = [hist0.createView(), hist1.createView()]
    st.reflMetaTex = [meta0, meta1]
    st.reflMetaView = [meta0.createView(), meta1.createView()]
    st.reflTraceBind1 = null
    st.reflDenoiseBind1 = null
    st.reflNeedsReset = true
    rebuildShadeBind1(st)
    if (hadTex) rebuiltTex = true
  }
  st.reflRawView = activeRawView
  if (st.reflBoundRawView !== activeRawView) {
    st.reflBoundRawView = activeRawView
    st.reflTraceBind1 = null
    st.reflDenoiseBind1 = null
  }
  if (rebuiltTex) st.reflReallocs++
  if (!st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
  if (!st.reflSkyBind2) st.reflSkyBind2 = makeReflSkyBind2(st)
  if (!st.reflTraceBind1) {
    st.reflTraceBind1 = st.device.createBindGroup({
      label: 'march-refl-trace-bg1',
      layout: st.reflTraceLayout1,
      entries: [
        { binding: 0, resource: { buffer: st.reflParamsBuf! } },
        { binding: 1, resource: { buffer: st.shadeExtra } },
        { binding: 2, resource: st.vis0View },
        { binding: 3, resource: st.vis1View },
        { binding: 6, resource: st.reflRawView! },
        { binding: 7, resource: { buffer: st.reflArgsBuf! } },
        { binding: 8, resource: { buffer: st.reflListBuf } },
        { binding: 16, resource: { buffer: st.localLights.buffer } },
      ],
    })
  }
  if (!st.reflDenoiseBind1) {
    const makeDen = (readIdx: 0 | 1) => {
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0
      return st.device.createBindGroup({
        label: `march-refl-denoise-bg1-${readIdx}`,
        layout: st.reflDenoiseLayout1,
        entries: [
          { binding: 0, resource: { buffer: st.reflParamsBuf! } },
          { binding: 1, resource: { buffer: st.shadeExtra } },
          { binding: 2, resource: st.vis0View },
          { binding: 3, resource: st.vis1View },
          { binding: 9, resource: st.reflRawView! },
          { binding: 10, resource: st.reflHistView![readIdx] },
          { binding: 11, resource: st.reflMetaView![readIdx] },
          { binding: 12, resource: st.reflHistView![writeIdx] },
          { binding: 13, resource: st.reflMetaView![writeIdx] },
        ],
      })
    }
    st.reflDenoiseBind1 = [makeDen(0), makeDen(1)]
  }
}

export function createFrameBuffers(st: MarchState): void {
  st.traceParams = st.device.createBuffer({ label: 'march-trace-params', size: TRACE_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.shadeExtra = st.device.createBuffer({ label: 'march-shade-extra', size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.traceParamsRaw = new ArrayBuffer(TRACE_PARAMS_BYTES)
  st.traceParamsU32 = new Uint32Array(st.traceParamsRaw)
  st.traceParamsF32 = new Float32Array(st.traceParamsRaw)
  st.shadeExtraRaw = new ArrayBuffer(SHADE_EXTRA_BYTES)
  st.shadeExtraBuf = new Float32Array(st.shadeExtraRaw)
  st.shadeExtraU32 = new Uint32Array(st.shadeExtraRaw)

  st.treeVeilFallbackTex = st.device.createTexture({ label: 'march-tree-veil-fallback', size: [1, 1], format: 'rg16uint', usage: GPUTextureUsage.TEXTURE_BINDING })
  st.treeVeilFallbackView = st.treeVeilView = st.treeVeilFallbackTex.createView()

  st.visAllocW = 0
  st.visAllocH = 0
  st.coarseAllocW = 0
  st.coarseAllocH = 0
  st.halfAllocW = 0
  st.halfAllocH = 0
  st.beamTex = null
  st.vis0Tex = null
  st.vis1Tex = null
  st.vis0CoarseTex = null
  st.vis0CoarseView = null
  st.vis1CoarseTex = null
  st.vis1CoarseView = null
  forgetHalfGbuf(st)
  st.halfGeomView = null
  st.halfGbufBy = null
  st.marchGraph = createRenderGraph(st.device, { cullUnused: 'explicit', mergePasses: true })
  st.beamBind1 = null
  st.visBind1 = null
  st.visCoarseBind1 = null
  st.visFlatBind1 = null
  st.visEdgeBind1 = null
  st.visPanesBind1 = null
  st.visAgainBind1 = null
  st.visWallsBind1 = null
  st.visNearBind1 = null
  st.edgeArgsResetBuf = null
  st.edgeArgsBuf = null
  st.edgeArgsReadBuf = null
  st.edgeListBuf = null
  st.edgeListCapPixels = 0
  st.laterBuf = null
  st.againBuf = null
  st.laterCapPixels = 0
  st.laterResetBuf = null
  st.laterNoneBuf = null
  st.nearBuf = null
  st.nearCapPixels = 0
  st.nearResetBuf = null
  st.halfGbufBind1 = null
  st.shadeBind1 = null
  st.shadeBind1Refl = null
  st.boundGtaoView = st.gtaoPass?.ready ? st.gtaoPass.view : st.gtaoFallbackView
  st.boundGiView = st.zeroHalfView
  st.boundRestirView = st.zeroHalfArrayView

  // Grow-only Pass 1.6 compacted reflection resources (allocated lazily ONLY when splitRefl runs -> 0 bytes on phones).
  st.reflParamsRaw = new ArrayBuffer(REFL_PARAMS_BYTES)
  st.reflParamsU32 = new Uint32Array(st.reflParamsRaw)
  st.reflParamsF32 = new Float32Array(st.reflParamsRaw)
  st.reflParamsBuf = null
  st.reflArgsResetBuf = null
  st.reflArgsBuf = null
  st.reflArgsReadBuf = null
  st.reflListBuf = null
  st.reflNoListBuf = null
  st.tileArgsResetBuf = null
  st.tileArgsBuf = null
  st.tileArgsReadBuf = null
  st.tileListsBuf = null
  st.tileGridBuf = null
  st.tileGridReadBuf = null
  st.tileNoListBuf = null
  st.tileMaxTiles = 0
  st.tileGrid = [0, 0]
  st.lastTileListsRan = false
  st.lastShadeTiled = false
  st.reflListCap = 0
  st.reflAllocW = 0
  st.reflAllocH = 0
  st.reflReallocs = 0
  st.reflDispatches = 0
  st.reflRawView = null
  st.reflBoundRawView = null
  st.reflHalfGeomFallbackTex = null
  st.reflHalfGeomFallbackView = null
  st.reflHalfVelFallbackTex = null
  st.reflHalfVelFallbackView = null
  st.reflHalfMatFallbackTex = null
  st.reflHalfMatFallbackView = null
  st.reflHalfDepthFallbackTex = null
  st.reflHalfDepthFallbackView = null
  unbindSurface(st)
  st.reflHistTex = null
  st.reflHistView = null
  st.reflMetaTex = null
  st.reflMetaView = null
  st.reflWorldBind0 = null
  st.reflSkyBind2 = null
  st.reflTraceBind1 = null
  st.reflDenoiseBind1 = null
  st.reflPing = 0
  st.prevReflW = 0
  st.prevReflH = 0
  st.prevFullW = 0
  st.prevFullH = 0
  st.reflNeedsReset = true
  st.reflAutoFrame = 0
  st.lastReflTiles = 0
}

export function createFallbacks(st: MarchState): void {
  st.marksBuffer = st.device.createBuffer({ label: 'marks', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  st.tileListsDummyBuf = st.device.createBuffer({ label: 'march-shade-tile-lists-dummy', size: 4, usage: GPUBufferUsage.STORAGE })
  st.localLights = createLocalLights(st.device)
  st.tubeLights = createTubeLights(st.device, st.format)
  st.knobs = createWorkbenchKnobs(st.device)

  // Lightweight fallback bindings for @group(2) (clustered lights) and @group(3) (dynamic shadows + sky LUTs)
  // so standalone marchers (portal / ?flag=0) validate cleanly with zero per-frame allocations.
  st.clusterFallbackParams = st.device.createBuffer({ label: 'march-cluster-fallback-params', size: 112, usage: GPUBufferUsage.UNIFORM })
  st.clusterFallbackLights = st.device.createBuffer({ label: 'march-cluster-fallback-lights', size: 64, usage: GPUBufferUsage.STORAGE })
  st.clusterFallbackGrid = st.device.createBuffer({ label: 'march-cluster-fallback-grid', size: 16, usage: GPUBufferUsage.STORAGE })
  st.clusterFallbackIndices = st.device.createBuffer({ label: 'march-cluster-fallback-indices', size: 16, usage: GPUBufferUsage.STORAGE })
  st.clusterFallbackGobos = st.device.createBuffer({ label: 'march-cluster-fallback-gobos', size: 32, usage: GPUBufferUsage.STORAGE })
  st.clusterFallbackGoboTex = st.device.createTexture({ label: 'march-cluster-fallback-gobo-atlas', size: [1, 1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const clusterFallbackGoboView = st.clusterFallbackGoboTex.createView({ dimension: '2d-array', arrayLayerCount: 1 })
  const clusterFallbackGoboSamp = st.device.createSampler({ label: 'march-cluster-fallback-gobo-samp', magFilter: 'linear', minFilter: 'linear' })
  st.clusterFallbackBind = st.device.createBindGroup({
    label: 'march-cluster-fallback-bg',
    layout: st.shadeLayout2,
    entries: [
      { binding: 0, resource: { buffer: st.clusterFallbackParams } },
      { binding: 1, resource: { buffer: st.clusterFallbackLights } },
      { binding: 2, resource: { buffer: st.clusterFallbackGrid } },
      { binding: 3, resource: { buffer: st.clusterFallbackIndices } },
      { binding: 4, resource: { buffer: st.clusterFallbackGobos } },
      { binding: 5, resource: clusterFallbackGoboView },
      { binding: 6, resource: clusterFallbackGoboSamp },
    ],
  })

  st.dynShadowFallbackUniform = st.device.createBuffer({ label: 'march-dynshadow-fallback-u', size: 176, usage: GPUBufferUsage.UNIFORM })
  st.dynShadowFallbackTex = st.device.createTexture({
    label: 'march-dynshadow-fallback-tex',
    size: [1, 1, 2],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  st.dynShadowFallbackView = st.dynShadowFallbackTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  {
    const enc = st.device.createCommandEncoder({ label: 'march-dynshadow-fallback-clear' })
    for (let layer = 0; layer < 2; layer++) {
      enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: st.dynShadowFallbackTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }),
          depthClearValue: 1,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      }).end()
    }
    st.device.queue.submit([enc.finish()])
  }
  st.dynShadowFallbackCmp = st.device.createSampler({ label: 'march-dynshadow-fallback-cmp', compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' })
  st.skyViewFallbackTex = st.device.createTexture({ label: 'march-skyview-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  st.skyViewFallbackView = st.skyViewFallbackTex.createView()
  st.skyAerialFallbackTex = st.device.createTexture({ label: 'march-skyaerial-fallback', dimension: '3d', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  st.skyAerialFallbackView = st.skyAerialFallbackTex.createView({ dimension: '3d' })
  st.skyFallbackLinear = st.device.createSampler({ label: 'march-sky-fallback-samp', magFilter: 'linear', minFilter: 'linear' })
  st.skyShFallbackBuf = createSkyShFallback(st.device)
  st.waterCausticsFallbackBuf = st.device.createBuffer({ label: 'march-caustics-fallback', size: st.WATER_CAUSTICS_BYTES, usage: GPUBufferUsage.UNIFORM })
  st.wireShadowFallbackUniform = st.device.createBuffer({ label: 'march-wireshadow-fallback-u', size: WIRE_SHADOW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM })
  st.wireShadowFallbackTex = st.device.createTexture({
    label: 'march-wireshadow-fallback-tex',
    size: [1, 1, 2],
    format: 'rg16float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  st.wireShadowFallbackView = st.wireShadowFallbackTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  st.wireShadowFallbackSamp = st.device.createSampler({ label: 'march-wireshadow-fallback-samp', magFilter: 'linear', minFilter: 'linear' })
  st.volCloudsFallbackTex = st.device.createTexture({ label: 'march-volclouds-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.volCloudsFallbackTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
  st.volCloudsFallbackView = st.volCloudsFallbackTex.createView()
  st.brickSurfaceFallbackBuf = st.device.createBuffer({ label: 'march-bricksurf-fallback', size: 128, usage: GPUBufferUsage.STORAGE })
  st.groundTrailFallbackTex = st.device.createTexture({ label: 'march-groundtrails-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.groundTrailFallbackTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  st.groundTrailFallbackView = st.groundTrailFallbackTex.createView()
  st.groundTrailFallbackSamp = st.device.createSampler({ label: 'march-groundtrails-fallback-samp', addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear' })
  st.windFallbackUniform = st.device.createBuffer({ label: 'march-wind-fallback-u', size: WIND_SAMPLE_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM })
  st.windFallbackTex = st.device.createTexture({ label: 'march-wind-fallback-3d', dimension: '3d', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  st.windFallbackView = st.windFallbackTex.createView({ dimension: '3d' })
  st.windFallbackSamp = st.device.createSampler({ label: 'march-wind-fallback-samp', magFilter: 'linear', minFilter: 'linear' })

  st.extDynShadows = null
  
  st.dynShadowSource = null
  st.extCatenaryWires = null
  st.extSkyLut = null
  st.extVolClouds = null
  st.extGroundTrails = null
  st.lastGroundTrailView = null
  st.extBrickSurface = null
  st.lastBrickSurfaceBuf = null
  st.extWindField = null
  st.visBind0Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
}

/**
 * Releases all screen-sized GPU targets owned by the marcher (vis0/vis1/beam, coarse vis + edge list, half G-buffer,
 * aux MRT cache, GTAO, split reflection history, packed ReSTIR array, and transient render-graph pool) while leaving
 * pipelines, world bindings, and 1x1 fallback placeholders intact so the next draw recreates them cleanly (#1733).
 */
export function releaseScreenTargets(st: MarchState): void {
  if (st.marchDestroyed) return
  const safe = (fn: () => void) => { try { fn() } catch { /* already destroyed or device lost */ } }
  // Reset shade bind-group views to 1x1 fallbacks BEFORE destroying textures and rebuilding shadeBind1,
  // so no bind group can retain a destroyed ReSTIR, half-geom, or transient GI view if those passes skip a frame (#1733).
  st.boundGiView = st.zeroHalfView
  st.boundRestirView = st.zeroHalfArrayView
  st.halfGeomView = null
  safe(() => releaseGtaoTargets(st))
  if (st.restirPackedTex) { safe(() => st.restirPackedTex!.destroy()); st.restirPackedTex = null; st.restirPackedView = null }
  st.restirPackedW = 0; st.restirPackedH = 0
  if (st.vis0CoarseTex) { safe(() => st.vis0CoarseTex!.destroy()); st.vis0CoarseTex = null; st.vis0CoarseView = null }
  if (st.vis1CoarseTex) { safe(() => st.vis1CoarseTex!.destroy()); st.vis1CoarseTex = null; st.vis1CoarseView = null }
  if (st.edgeListBuf) { safe(() => st.edgeListBuf!.destroy()); st.edgeListBuf = null }
  st.coarseAllocW = 0; st.coarseAllocH = 0; st.edgeListCapPixels = 0
  if (st.laterBuf) { safe(() => st.laterBuf!.destroy()); st.laterBuf = null }
  if (st.againBuf) { safe(() => st.againBuf!.destroy()); st.againBuf = null }
  st.laterCapPixels = 0
  if (st.nearBuf) { safe(() => st.nearBuf!.destroy()); st.nearBuf = null }
  st.nearCapPixels = 0
  st.visCoarseBind1 = null; st.visFlatBind1 = null; st.visEdgeBind1 = null; st.visPanesBind1 = null; st.visAgainBind1 = null; st.visWallsBind1 = null; st.visNearBind1 = null
  for (const tex of halfGbufTextures(st)) safe(() => tex.destroy())
  forgetHalfGbuf(st)
  if (st.reflHistTex) { safe(() => st.reflHistTex![0].destroy()); safe(() => st.reflHistTex![1].destroy()); st.reflHistTex = null; st.reflHistView = null }
  if (st.reflMetaTex) { safe(() => st.reflMetaTex![0].destroy()); safe(() => st.reflMetaTex![1].destroy()); st.reflMetaTex = null; st.reflMetaView = null }
  if (st.reflListBuf) { safe(() => st.reflListBuf!.destroy()); st.reflListBuf = null }
  const oldTileLists = st.tileListsBuf
  const oldTileGrid = st.tileGridBuf
  st.tileListsBuf = null
  st.tileGridBuf = null
  st.tileMaxTiles = 0; st.tileGrid[0] = 0; st.tileGrid[1] = 0; st.lastTileListsRan = false; st.lastShadeTiled = false
  if (oldTileLists) {
    if (st.shadeBind0) st.shadeBind0 = makeShadeBind0(st)
    safe(() => oldTileLists.destroy())
  }
  if (oldTileGrid) safe(() => oldTileGrid.destroy())
  st.reflAllocW = 0; st.reflAllocH = 0; st.reflListCap = 0; st.reflNeedsReset = true
  unbindSurface(st); st.reflTraceBind1 = null; st.reflDenoiseBind1 = null
  st.visAllocW = 0; st.visAllocH = 0
  ensureVisTextures(st, 1, 1)
  st.lastRenderW = 0; st.lastRenderH = 0; st.lastAllocW = 0; st.lastAllocH = 0
  st.auxCache.destroyAll((gone) => {
    safe(() => gone.panes.destroy())
    safe(() => gone.velocity.destroy())
    safe(() => gone.visNormal.destroy())
  })
  st.lastAux = auxFor(st, [1, 1])
  st.auxCache.setActive(st.lastAux)
  st.marchGraph.releaseAll()
}
