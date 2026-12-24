// ReSTIR's light in the GI's and the reflections' denoisers instead of its own (#2646, slice R3a). Off by default.
// The GI's half is in gi.ts. This is the reflections' half, the switch, and what decides whether a frame folds.
import type { MarchState } from './state.ts'
import { shader } from '../../probe/gpu.ts'
import { reflCode } from '../march-trace.ts'
import { createComputePipelineAsync } from '../pipeline-registry.ts'
import { RESTIR_OWN_DENOISE } from '../lamp-fold.ts'

type Pair<T> = [T, T]
const KEYS = 9

export interface LampFold {
  layout1: GPUBindGroupLayout | null
  pipe: GPUComputePipeline | null
  loading: Promise<void> | null
  /** A failed compile is not asked for again: ReSTIR's own denoiser draws on. */
  failed: boolean
  params: GPUBuffer | null
  readonly paramsF32: Float32Array<ArrayBuffer>
  /** The specular's history, `st.reflPing` telling which is read as it does for the reflections'. */
  hist: Pair<GPUTexture> | null
  histView: Pair<GPUTextureView> | null
  histW: number
  histH: number
  binds: Pair<GPUBindGroup> | null
  readonly bound: (object | null)[]
  /** The last drawn frame folded, so both denoisers' lamp histories are one frame old. */
  live: boolean
}

export const newLampFold = (): LampFold => ({
  layout1: null, pipe: null, loading: null, failed: false, params: null, paramsF32: new Float32Array(4),
  hist: null, histView: null, histW: 0, histH: 0, binds: null, bound: new Array<object | null>(KEYS).fill(null), live: false,
})

/** Whether the fold is asked for: by the switch, or by `engine.off(RESTIR_OWN_DENOISE)`. */
export function lampFoldAsked(st: MarchState): boolean {
  return st.restirFoldDenoise || Boolean(st.self?.ablate?.has(RESTIR_OWN_DENOISE))
}

/**
 * Whether a frame that runs ReSTIR and the split reflections can fold. Until its pipelines are made, with Phase 6 GI, or
 * with no GI pass at all, ReSTIR's own denoiser runs. A GI that is only off or shed still denoises the lamps.
 */
export function lampFoldReady(st: MarchState): boolean {
  return lampFoldAsked(st) && st.lampFold.pipe !== null && Boolean(st.extGi?.lampsReady) && !st.extPhase6Gi?.isActive
}

/** Compiles the fold's three pipelines, on the first frame that would use them. */
export function ensureLampFold(st: MarchState): void {
  const fold = st.lampFold, gi = st.extGi
  if (!gi || fold.loading || fold.failed || (fold.pipe && gi.lampsReady) || !st.hasCompute || st.behind || st.marchDestroyed) return
  const loading = Promise.all([gi.ensureLamps(), fold.pipe ?? makeLampPipe(st)]).then(
    ([, pipe]) => { fold.pipe = pipe },
    (error: unknown) => {
      fold.failed = true
      console.error('The ReSTIR denoise fold could not be compiled', error)
    },
  ).finally(() => { fold.loading = null })
  fold.loading = loading
}

async function makeLampPipe(st: MarchState): Promise<GPUComputePipeline> {
  const visibility = GPUShaderStage.COMPUTE
  const sampled = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { sampleType: 'unfilterable-float' } })
  const stored = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility, storageTexture: { access: 'write-only', format: 'rgba16float' } })
  // Four storage textures, the baseline a stage may bind: the reflections' two and the lamps' two.
  const layout1 = st.lampFold.layout1 ??= st.device.createBindGroupLayout({
    label: 'march-refl-denoise-lamps-bgl1',
    entries: [
      { binding: 0, visibility, buffer: {} },
      { binding: 1, visibility, buffer: {} },
      { binding: 2, visibility, texture: { sampleType: 'uint' } },
      sampled(3), sampled(9), sampled(10), sampled(11), stored(12), stored(13),
      { binding: 21, visibility, buffer: {} },
      sampled(22), sampled(23), sampled(24), sampled(25), stored(26), stored(27),
    ],
  })
  const module = await shader(st.device, 'march-refl-lamps', reflCode(st.world, st.reflDeps, st.canF16, true))
  return createComputePipelineAsync(st.device, {
    label: 'march-refl-denoise-lamps',
    layout: st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, layout1] }),
    compute: { module, entryPoint: 'cs_refl_denoise_lamps' },
  }, { warmPhase: 'first5m', minTier: 'high' })
}

function ensureHistory(st: MarchState): void {
  const fold = st.lampFold
  if (fold.hist && fold.histW === st.reflAllocW && fold.histH === st.reflAllocH) return
  fold.hist?.forEach((tex) => tex.destroy())
  fold.histW = st.reflAllocW
  fold.histH = st.reflAllocH
  const make = (i: 0 | 1) => st.device.createTexture({
    label: `march-lamp-spec-hist-${i}`, size: [fold.histW, fold.histH], format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  })
  fold.hist = [make(0), make(1)]
  fold.histView = [fold.hist[0].createView(), fold.hist[1].createView()]
  fold.live = false
}

/**
 * Group 1 of `cs_refl_denoise_lamps`, after `ensureReflTextures`, for the history `st.reflPing` reads. `raw` is
 * ReSTIR's raw specular and `output` the layer the shade reads. `alpha` is the new frame's share of the blend.
 */
export function bindLampFold(st: MarchState, raw: GPUTextureView, geom: GPUTextureView, output: GPUTextureView, alpha: number, keepHistory: boolean): GPUBindGroup {
  const fold = st.lampFold
  ensureHistory(st)
  fold.params ??= st.device.createBuffer({ label: 'march-lamp-fold-params', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  fold.paramsF32[0] = keepHistory && fold.live ? 1 : 0
  fold.paramsF32[1] = alpha
  st.device.queue.writeBuffer(fold.params, 0, fold.paramsF32)

  const b = fold.bound
  const reflHist = st.reflHistView!, reflMeta = st.reflMetaView!, hist = fold.histView!
  const same = b[0] === raw && b[1] === geom && b[2] === output && b[3] === hist && b[4] === reflHist && b[5] === reflMeta
    && b[6] === st.reflRawView && b[7] === st.vis0View && b[8] === st.halfMatView
  if (!fold.binds || !same) {
    b[0] = raw; b[1] = geom; b[2] = output; b[3] = hist; b[4] = reflHist; b[5] = reflMeta
    b[6] = st.reflRawView; b[7] = st.vis0View; b[8] = st.halfMatView
    const make = (read: 0 | 1) => {
      const write: 0 | 1 = read === 0 ? 1 : 0
      return st.device.createBindGroup({
        label: `march-refl-denoise-lamps-bg1-${read}`,
        layout: fold.layout1!,
        entries: [
          { binding: 0, resource: { buffer: st.reflParamsBuf! } },
          { binding: 1, resource: { buffer: st.shadeExtra } },
          { binding: 2, resource: st.vis0View },
          { binding: 3, resource: st.vis1View },
          { binding: 9, resource: st.reflRawView! },
          { binding: 10, resource: reflHist[read] },
          { binding: 11, resource: reflMeta[read] },
          { binding: 12, resource: reflHist[write] },
          { binding: 13, resource: reflMeta[write] },
          { binding: 21, resource: { buffer: fold.params! } },
          { binding: 22, resource: raw },
          { binding: 23, resource: geom },
          { binding: 24, resource: st.halfMatView },
          { binding: 25, resource: hist[read] },
          { binding: 26, resource: hist[write] },
          { binding: 27, resource: output },
        ],
      })
    }
    fold.binds = [make(0), make(1)]
  }
  return fold.binds[st.reflPing as 0 | 1]
}

/** Drops the specular's history and what binds it, and hands back the textures for the caller to destroy when it may. */
export function takeLampHistory(st: MarchState): readonly GPUTexture[] {
  const fold = st.lampFold, hist = fold.hist
  fold.hist = null
  fold.histView = null
  fold.histW = 0
  fold.histH = 0
  fold.binds = null
  fold.bound.fill(null)
  fold.live = false
  return hist ?? []
}
