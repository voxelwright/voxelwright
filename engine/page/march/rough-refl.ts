// Rough reflection rays that read the GI clipmap where they hit (#2646, slice R5). Off by default.
// This is the switch, the two pipelines and their fourth bind group. The shader is `reflCode(..., roughClipmap)`.
import type { MarchState } from './state.ts'
import type { VoxelGIPass } from '../gi.ts'
import { shader } from '../../probe/gpu.ts'
import { reflCode } from '../march-trace.ts'
import { createComputePipelineAsync } from '../pipeline-registry.ts'
import { ROUGH_REFL_CLIPMAP } from '../rough-refl.ts'

export interface RoughRefl {
  layout3: GPUBindGroupLayout | null
  module: Promise<GPUShaderModule> | null
  day: GPUComputePipeline | null
  night: GPUComputePipeline | null
  loading: Promise<void> | null
  /** A failed compile is not asked for again: the shipped trace draws on. */
  failed: boolean
  /** One group for each of the two cascade sets `inject()` swaps between, by the set's identity. */
  binds: WeakMap<VoxelGIPass['cascadeViews'], GPUBindGroup>
  /** The last drawn frame traced its reflections this way. */
  live: boolean
}

export const newRoughRefl = (): RoughRefl => ({
  layout3: null, module: null, day: null, night: null, loading: null, failed: false, binds: new WeakMap(), live: false,
})

/** Asked for by the switch, and not left out by `engine.off(ROUGH_REFL_CLIPMAP)`. */
export function roughReflWanted(st: MarchState): boolean {
  return st.roughReflClipmap && !st.self?.ablate?.has(ROUGH_REFL_CLIPMAP)
}

/**
 * The trace for a frame that wants it and runs the voxel GI, or null: the shipped trace. That is every frame without a
 * lit clipmap (no GI on this tier, GI off or shed, Phase 6 GI, the first frame), and those before the pipeline is in,
 * which the first frame that could use it asks for.
 */
export function roughReflPipe(st: MarchState, runGi: boolean, night: boolean): GPUComputePipeline | null {
  if (!runGi || !roughReflWanted(st) || !st.extGi?.lit || st.extPhase6Gi?.isActive) return null
  const pipe = night ? st.roughRefl.night : st.roughRefl.day
  if (!pipe) ensureRoughRefl(st, night)
  return pipe
}

function ensureRoughRefl(st: MarchState, night: boolean): void {
  const rough = st.roughRefl
  if (rough.loading || rough.failed || !st.hasCompute || st.behind || st.marchDestroyed) return
  rough.loading = makePipe(st, night).then(
    (pipe) => { if (night) rough.night = pipe; else rough.day = pipe },
    (error: unknown) => {
      rough.failed = true
      console.error('The rough reflections\' clipmap trace could not be compiled', error)
    },
  ).finally(() => { rough.loading = null })
}

async function makePipe(st: MarchState, night: boolean): Promise<GPUComputePipeline> {
  const visibility = GPUShaderStage.COMPUTE, rough = st.roughRefl
  const cascade = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { sampleType: 'float', viewDimension: '3d' } })
  // With the trace's own groups: 8 sampled textures, 5 storage buffers, 7 uniform buffers and 1 storage texture.
  const layout3 = rough.layout3 ??= st.device.createBindGroupLayout({
    label: 'march-refl-clipmap-bgl3',
    entries: [cascade(0), cascade(1), cascade(2), { binding: 3, visibility, sampler: { type: 'filtering' } }, { binding: 4, visibility, buffer: {} }],
  })
  const module = await (rough.module ??= shader(st.device, 'march-refl-clipmap', reflCode(st.world, st.reflDeps, st.canF16, false, true)))
  return createComputePipelineAsync(st.device, {
    label: `march-refl-trace-clipmap${night ? ' night' : ''}`,
    layout: st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, st.reflTraceLayout1, st.reflSkyLayout2, layout3] }),
    compute: { module, entryPoint: 'cs_refl_trace', constants: { NIGHT: night ? 1 : 0, ...st.reflExtraConstants } },
  }, { warmPhase: 'first5m', minTier: 'high' })
}

/** Group 3 of that trace, for the cascades as the GI last left them. */
export function roughReflBind(st: MarchState): GPUBindGroup {
  const gi = st.extGi!, rough = st.roughRefl, views = gi.cascadeViews
  let bind = rough.binds.get(views)
  if (!bind) {
    bind = st.device.createBindGroup({
      label: 'march-refl-clipmap-bg3',
      layout: rough.layout3!,
      entries: [
        { binding: 0, resource: views[0] },
        { binding: 1, resource: views[1] },
        { binding: 2, resource: views[2] },
        { binding: 3, resource: gi.cascadeSampler },
        { binding: 4, resource: { buffer: gi.specularParams } },
      ],
    })
    rough.binds.set(views, bind)
  }
  return bind
}
