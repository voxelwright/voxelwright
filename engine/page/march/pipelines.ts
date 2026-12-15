// The march's shader modules, bind-group layouts and pipelines: built at boot, warmed later, all through pipeline-registry.ts (#1603).
import type { MarchState } from './state.ts'
import { type EnvProbeSize, createEnvProbe, ENV_PROBE_PARAMS_BYTES, type EnvProbe } from '../env-probe.ts'
import { type ShadeCodeDeps, shadeCode } from '../march-shade.ts'
import { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText } from './wgsl-lib.ts'
import { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, materials } from './materials.ts'
import { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, INLOOP, VIS_NORMAL_FORMAT, VELOCITY_FORMAT, PANES_FORMAT, TERRACE_SUN_ON, BEAM_ON, GLOBALS_BYTES, EDITS_AT, SUN_COMPUTE_ON } from './config.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE, SunMaps } from '../sun.ts'
import { shader, DEPTH, withShader } from '../../probe/gpu.ts'
import { sunCode, beamCode, visCode, visPodiumCode, halfGbufCode, reflCode } from '../march-trace.ts'
import { createComputePipelineAsync, createRenderPipelineAsync, createComputePipeline, createRenderPipeline, isLoaderDismissed } from '../pipeline-registry.ts'
import type { WorldVoxelizer } from '../gi-world.ts'
import { lightsNow } from './globals.ts'
import { mark, SHADER_COMPILE } from '../pace-probe.ts'
import { palette } from '../palette.ts'
import { WIND_SAMPLE_UNIFORM_BYTES } from '../wind-field.ts'
import { sunning, makeSunUpdater } from './sun-tiles.ts'
import type { ComputeSunUpdater } from '../sun-compute.ts'
import type { GtaoPass } from '../gtao.ts'
import { noteLazyFailure } from '../build-skew.ts'

export function envProbeOpts(st: MarchState, size: EnvProbeSize | undefined) { return ({ size, facesPerFrame: st.envProbeFacesPerFrame }) }

export function shadeDepsFor(st: MarchState, useF16: boolean): ShadeCodeDeps {
  return ({
  GLOBALS, SCREEN, LIGHT: lightWgsl(useF16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
  NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
  PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, INLOOP,
  SUN_AROUND, SUN_SIDE, SUN_TILE,
  WATER_CAUSTICS_WGSL: st.WATER_CAUSTICS_WGSL,
  WATER_CAUSTICS_BINDING: st.waterCausticsBinding(3, 8),
})
}

export async function buildModules(st: MarchState, change?: (wgsl: string) => string, changeTrace?: (wgsl: string) => string, include?: {
    readonly all?: boolean
    readonly sunRender?: boolean
    readonly beam?: boolean
    readonly visPodium?: boolean
    readonly halfGbuf?: boolean
    readonly refl?: boolean
  }) {
  const all = include?.all ?? true
  const shadeSrc = shadeCode(st.world, shadeDepsFor(st, st.canF16), st.canF16, false, st.canGroundTrails)
  const traced = (wgsl: string) => (changeTrace ? changeTrace(wgsl) : wgsl)
  const [shadeMod, sunMod, beamMod, visMod, visPodiumMod, halfGbufMod, reflMod] = await Promise.all([
    shader(st.device, 'march-shade', change ? change(shadeSrc) : shadeSrc),
    all || include?.sunRender ? shader(st.device, 'march-sun', traced(sunCode(st.world, st.traceDeps))) : Promise.resolve(null),
    st.hasCompute && (all || include?.beam) ? shader(st.device, 'march-beam', beamCode(st.world, st.traceDeps, st.behind)) : Promise.resolve(null),
    st.hasCompute ? shader(st.device, 'march-vis', traced(visCode(st.world, st.traceDeps, st.behind))) : Promise.resolve(null),
    st.hasCompute && (all || include?.visPodium) ? shader(st.device, 'march-vis-podium', visPodiumCode(st.traceDeps)) : Promise.resolve(null),
    st.hasCompute && !st.behind && (all || include?.halfGbuf) ? shader(st.device, 'march-half-gbuf', halfGbufCode(st.traceDeps)) : Promise.resolve(null),
    st.hasCompute && !st.behind && st.splitReflOn && (all || include?.refl) ? shader(st.device, 'march-refl', reflCode(st.world, st.reflDeps, st.canF16)) : Promise.resolve(null),
  ])
  return { shadeMod, sunMod, beamMod, visMod, visPodiumMod, halfGbufMod, reflMod }
}

// ── Compute pipeline caches (Pass 0 beam & Pass 1 vis) ──
export function visKeyOf(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false) { return `${(mirrors ? 1 : 0) | (far ? 2 : 0) | (isUnder ? 4 : 0) | (foliageWarp ? 8 : 0)}` }

export function visDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false): GPUComputePipelineDescriptor {
  return ({
  label: `march-vis${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
  layout: st.visLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis',
    constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...st.visExtraConstants },
  },
})
}

export function visCoarseDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false): GPUComputePipelineDescriptor {
  return ({
  label: `march-vis-coarse${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
  layout: st.visLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis_coarse',
    constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...st.visExtraConstants },
  },
})
}

export function visFlatDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false): GPUComputePipelineDescriptor {
  return ({
  label: `march-vis-flat${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
  layout: st.visFlatLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis_flat',
    constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...st.visExtraConstants },
  },
})
}

export function visEdgeDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false): GPUComputePipelineDescriptor {
  return ({
  label: `march-vis-edges${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
  layout: st.visEdgeLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis_edges',
    constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...st.visExtraConstants },
  },
})
}

export function makeBeamPipeline(st: MarchState, mod: GPUShaderModule | null) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, { label: 'march-beam', layout: st.beamLayout, compute: { module: mod, entryPoint: 'cs_beam' } }, { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisPodiumPipeline(st: MarchState, mod: GPUShaderModule | null) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, { label: 'march-vis-podium', layout: st.visLayout, compute: { module: mod, entryPoint: 'cs_vis_podium' } }, { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisPipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisCoarsePipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visCoarseDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisFlatPipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visFlatDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisEdgePipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visEdgeDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeHalfGbufPipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute
    ? createRenderPipelineAsync(st.device, {
        label: 'march-half-gbuf',
        layout: st.halfGbufLayout,
        vertex: { module: mod, entryPoint: 'vs' },
        fragment: {
          module: mod,
          entryPoint: 'fs_half_gbuf',
          targets: [
            { format: VIS_NORMAL_FORMAT },
            { format: VELOCITY_FORMAT },
            { format: 'rgba8unorm' },
            { format: 'rgba8unorm' },
          ],
        },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
      }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeReflClassifyPipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute
    ? createComputePipelineAsync(st.device, { label: 'march-refl-classify', layout: st.reflClassifyLayout, compute: { module: mod, entryPoint: 'cs_refl_classify' } }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeReflTracePipeline(st: MarchState, mod: GPUShaderModule | null, night: boolean) {
  return mod && st.hasCompute
    ? createComputePipelineAsync(st.device, { label: `march-refl-trace${night ? ' night' : ''}`, layout: st.reflTraceLayout, compute: { module: mod, entryPoint: 'cs_refl_trace', constants: { NIGHT: night ? 1 : 0, ...st.reflExtraConstants } } }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeReflDenoisePipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute
    ? createComputePipelineAsync(st.device, { label: 'march-refl-denoise', layout: st.reflDenoiseLayout, compute: { module: mod, entryPoint: 'cs_refl_denoise' } }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeEnvProbePipeline(st: MarchState, mod: GPUShaderModule | null, night: boolean) {
  return mod && st.hasCompute
    ? createComputePipelineAsync(st.device, { label: `march-env-probe${night ? ' night' : ''}`, layout: st.envProbeLayout, compute: { module: mod, entryPoint: 'cs_env_probe', constants: { NIGHT: night ? 1 : 0, ...st.reflExtraConstants } } }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeVoxelizer(st: MarchState) {
  return st.hasCompute && !st.behind && st.giOn
    ? import('../gi-world.ts').then(({ createWorldVoxelizer }) => createWorldVoxelizer(
        st.device,
        st.world,
        { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
        { globals: st.globals, looks: st.looks, sunMap: st.sunMaps.all },
      ))
    : Promise.resolve<WorldVoxelizer | null>(null)
}

// ── Deferred Shade pipeline cache (Pass 2: no FAR_MODEL permutation needed!) ──
export function defaultSplitRefl(st: MarchState, mirrors: boolean) { return mirrors && st.splitReflOn && st.hasCompute && !st.behind }

export function trackCShadeMask(st: MarchState, isUnder: boolean, readback: boolean) {
  return (st.brickSurfaceEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0)
  | (st.canGroundTrails && st.groundTrailsEnabled && !isUnder && !readback && !st.fastShadeOn ? 2 : 0)
  | (st.foliageShadeEnabled && !isUnder && !readback && !st.fastShadeOn ? 4 : 0)
  | (st.layeredAsphaltEnabled && !isUnder && !readback && !st.fastShadeOn ? 8 : 0)
  | (st.upperWindowEnabled && !isUnder && !readback && !st.fastShadeOn ? 16 : 0)
}

export function shadeKeyOf(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean = false, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = false, useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false, useSplitRefl: boolean = false, useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot) {
  if (isUnder) return `${targetFormat}:under`
  return `${targetFormat}:${readback ? 'rb:' : ''}${(mirrors ? 1 : 0) | (foggy ? 2 : 0) | (night ? 4 : 0) | (occ ? 16 : 0) | (useGtao ? 32 : 0) | (useCluster ? 64 : 0) | (useGi ? 128 : 0) | (useRestir ? 256 : 0) | (mirrors && useSplitRefl && !readback ? 512 : 0) | (useCluster && useClusterGobo && night && !readback && !st.fastShadeOn ? 1024 : 0) | (useCaustics && !readback ? 2048 : 0) | (st.fastShadeOn ? 4096 : 0) | (st.autotileOn ? 8192 : 0) | (useStudioPodium && !readback ? 32768 : 0) | (st.isPhone && !st.maps ? 65536 : 0)}:tc${trackCShadeMask(st, isUnder, readback)}`
}

export function shadeLabel(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean, targetFormat: GPUTextureFormat, readback: boolean, useGtao: boolean, useCluster: boolean, useGi: boolean, useRestir: boolean, useSplitRefl: boolean, useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot) {
  const sr = mirrors && useSplitRefl && !isUnder && !readback
  const cg = useCluster && useClusterGobo && night && !isUnder && !readback && !st.fastShadeOn
  const wc = useCaustics && !isUnder && !readback
  const sp = useStudioPodium && !isUnder && !readback
  if (!foggy && !night && !isUnder && !occ && !readback && !useCluster && !useGi && !useRestir && !sr && !cg && !wc && !sp && targetFormat === st.format) return `${mirrors ? 'march' : 'march without mirrors'}${useGtao ? ' gtao' : ''}`
  return `march${mirrors ? '' : ' without mirrors'}${foggy ? ' in fog' : ''}${night ? ' night' : ''}${isUnder ? ' under' : ''}${occ ? ' occ' : ''}${useGtao ? ' gtao' : ''}${useCluster ? ' cluster' : ''}${cg ? ' gobo' : ''}${useGi ? ' gi' : ''}${useRestir ? ' restir' : ''}${sr ? ' split-refl' : ''}${wc ? ' caustics' : ''}${sp ? ' studio' : ''}${readback ? ' readback' : ''} (${targetFormat})`
}

export function shadeTargets(st: MarchState, mirrors: boolean, targetFormat: GPUTextureFormat, readback: boolean): GPUColorTargetState[] {
  if (readback) return [{ format: targetFormat }]
  if (!st.hasCompute) return mirrors ? [{ format: targetFormat }, { format: PANES_FORMAT }] : [{ format: targetFormat }]
  return mirrors
    ? [{ format: targetFormat }, { format: VELOCITY_FORMAT }, { format: VIS_NORMAL_FORMAT }, { format: PANES_FORMAT }]
    : [{ format: targetFormat }, { format: VELOCITY_FORMAT }, { format: VIS_NORMAL_FORMAT }]
}

// One underwater specialization per target. The night path already checks
// darkness before adding lights, so it can serve daylight too. Surface quality
// changes must never invalidate the pair exercised before play (#1820).
export function shadeDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, foggy: boolean = false, night: boolean = false, isUnder: boolean = false, occ: boolean = false, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = false, useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false, useSplitRefl: boolean = false, useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot): GPURenderPipelineDescriptor {
  if (isUnder) {
    mirrors = foggy = occ = false
    night = true
  }
  return ({
  label: shadeLabel(st, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium),
  layout: st.shadeLayout,
  vertex: { module: mod, entryPoint: 'vs' },
  fragment: {
    module: mod,
    entryPoint: 'fs',
    constants: {
      MIRRORS: mirrors && !isUnder ? 1 : 0,
      SPLIT_REFL: mirrors && useSplitRefl && !isUnder && !readback ? 1 : 0,
      INLINE_REFL: st.isPhone ? 0 : 1,
      SUN_SHADOW_TRACE: (st.isPhone && st.maps) ? 0 : 1,
      FOGGY: foggy ? 1 : 0,
      NIGHT: night ? 1 : 0,
      UNDERWATER: isUnder ? 1 : 0,
      LOCAL_OCCLUDE: occ ? 1 : 0,
      USE_GTAO: useGtao && !isUnder && !readback ? 1 : 0,
      USE_CLUSTER_LIGHTS: useCluster && night && !isUnder && !readback ? 1 : 0,
      USE_CLUSTER_GOBO: useCluster && useClusterGobo && night && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_GI: useGi && !isUnder && !readback ? 1 : 0,
      USE_RESTIR: useRestir && night && !isUnder && !readback ? 1 : 0,
      USE_WATER_CAUSTICS: useCaustics && !isUnder && !readback ? 1 : 0,
      USE_VOL_CLOUDS: !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_BRICK_SURFACE: st.brickSurfaceEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_GROUND_TRAILS: st.canGroundTrails && st.groundTrailsEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_FOLIAGE_SHADE: st.foliageShadeEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_LAYERED_ASPHALT: st.layeredAsphaltEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_UPPER_WINDOW: st.upperWindowEnabled && !isUnder && !readback && !st.fastShadeOn ? 1 : 0,
      USE_STUDIO_PODIUM: useStudioPodium && !isUnder && !readback ? 1 : 0,
      AUTOTILE: !isUnder && st.autotileOn ? 1 : 0,
      TERRACE_SUN: TERRACE_SUN_ON ? 1 : 0,
      FAST_SHADE: isUnder || st.fastShadeOn ? 1 : 0,
      ...st.shadeExtraConstants,
    },
    targets: shadeTargets(st, mirrors, targetFormat, readback),
  },
  depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
})
}

export function shadingAs(st: MarchState, mod: GPUShaderModule, mirrors: boolean, foggy: boolean = false, night: boolean = false, isUnder: boolean = false, occ: boolean = false, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = false, useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false, useSplitRefl: boolean = false, useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot) { return createRenderPipelineAsync(st.device, shadeDesc(st, mod, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium), { warmPhase: 'boot', heavy: true }) }

export function shading(st: MarchState, mod: GPUShaderModule, defer: boolean = false, useGtao: boolean = st.gtaoWanted, useSplitRefl: boolean = defaultSplitRefl(st, true), skipPlain: boolean = false) { return Promise.all([defer ? null : shadingAs(st, mod, true, false, false, false, false, st.format, false, useGtao, false, false, false, useSplitRefl), skipPlain ? null : shadingAs(st, mod, false, false, false, false, false, st.format, false, useGtao, false, false, false, false)]) }

export function adoptPendingEnvProbe(st: MarchState) {
  if (!st.pendingEnvProbe) return
  const old = st.envProbe
  st.envProbe = st.pendingEnvProbe
  st.pendingEnvProbe = null
  st.envProbeBind1 = null
  // Frames already submitted may still sample the old cubemap; destroy it once that work drains.
  if (old) void st.device.queue.onSubmittedWorkDone().then(() => old.destroy(), () => old.destroy())
}

export function ensureBeam(st: MarchState) {
  if (!st.hasCompute || !BEAM_ON || st.beamPipeline || st.beamLoading) return
  const gen = st.reshadeGen
  st.beamLoading = shader(st.device, 'march-beam', beamCode(st.world, st.traceDeps, st.behind))
    .then((mod) => makeBeamPipeline(st, mod))
    .then(
      (pipe) => { if (pipe && gen === st.reshadeGen && !st.beamPipeline) st.beamPipeline = pipe },
      (error: unknown) => { console.error('The march-beam pipeline could not be compiled', error) },
    ).finally(() => { st.beamLoading = null })
}

export function ensureVisPodium(st: MarchState) {
  if (!st.hasCompute || st.visPodiumPipeline || st.visPodiumLoading) return
  const gen = st.reshadeGen
  st.visPodiumLoading = shader(st.device, 'march-vis-podium', visPodiumCode(st.traceDeps))
    .then((mod) => makeVisPodiumPipeline(st, mod))
    .then(
      (pipe) => { if (pipe && gen === st.reshadeGen && !st.visPodiumPipeline) st.visPodiumPipeline = pipe },
      (error: unknown) => { console.error('The march-vis-podium pipeline could not be compiled', error) },
    ).finally(() => { st.visPodiumLoading = null })
}

export function ensureHalfGbuf(st: MarchState) {
  if (!st.hasCompute || st.behind || st.halfGbufPipeline || st.halfGbufLoading) return
  st.halfGbufLoading = shader(st.device, 'march-half-gbuf', halfGbufCode(st.traceDeps))
    .then((mod) => makeHalfGbufPipeline(st, mod))
    .then(
      (pipe) => { if (pipe && !st.halfGbufPipeline) st.halfGbufPipeline = pipe },
      (error: unknown) => { console.error('The march-half-gbuf pipeline could not be compiled', error) },
    ).finally(() => { st.halfGbufLoading = null })
}

export function ensureReflMod(st: MarchState): Promise<GPUShaderModule | null> {
  if (!st.hasCompute || st.behind) return Promise.resolve(null)
  if (st.reflModNow) return Promise.resolve(st.reflModNow)
  if (st.reflModLoading) return st.reflModLoading
  const gen = st.reshadeGen
  st.reflModLoading = shader(st.device, 'march-refl', reflCode(st.world, st.reflDeps, st.canF16)).then(
    (mod) => { if (gen === st.reshadeGen) st.reflModNow = mod; return gen === st.reshadeGen ? mod : st.reflModNow },
    (error: unknown) => { console.error('The march-refl shader module could not be compiled', error); return null },
  ).finally(() => { st.reflModLoading = null })
  return st.reflModLoading
}

export function ensureReflPipelines(st: MarchState) {
  if (!st.hasCompute || st.behind || !st.splitReflOn) return
  if (st.reflClassifyPipe && st.reflTraceDayPipe && st.reflDenoisePipe && st.envProbeDayPipe && st.envProbe) return
  if (st.reflLoading) return
  const gen = st.reshadeGen
  const needNightNow = st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0
  st.reflLoading = (async () => {
    const [mod, probe] = await Promise.all([
      ensureReflMod(st),
      st.envProbe ? Promise.resolve(st.envProbe) : createEnvProbe(st.device, envProbeOpts(st, st.requestedEnvProbeSize)),
    ])
    if (!mod || gen !== st.reshadeGen) {
      if (probe && probe !== st.envProbe) probe.destroy()
      return
    }
    const [cls, trDay, den, envDay] = await Promise.all([
      st.reflClassifyPipe ? Promise.resolve(st.reflClassifyPipe) : makeReflClassifyPipeline(st, mod),
      st.reflTraceDayPipe ? Promise.resolve(st.reflTraceDayPipe) : makeReflTracePipeline(st, mod, false),
      st.reflDenoisePipe ? Promise.resolve(st.reflDenoisePipe) : makeReflDenoisePipeline(st, mod),
      st.envProbeDayPipe ? Promise.resolve(st.envProbeDayPipe) : makeEnvProbePipeline(st, mod, false),
    ])
    if (gen !== st.reshadeGen) {
      if (probe && probe !== st.envProbe) probe.destroy()
      return
    }
    st.reflClassifyPipe = cls
    st.reflTraceDayPipe = trDay
    st.reflDenoisePipe = den
    st.envProbeDayPipe = envDay
    if (!st.envProbe && probe) {
      st.envProbe = probe
      st.envProbeBind1 = null
    }
    if (needNightNow) ensureReflNightPipelines(st)
  })().catch((error: unknown) => {
    console.error('The march-refl compute pipelines could not be compiled', error)
  }).finally(() => { st.reflLoading = null })
}

export function ensureReflNightPipelines(st: MarchState) {
  if (!st.hasCompute || st.behind || !st.splitReflOn) return
  if (st.reflTraceNightPipe && st.envProbeNightPipe) return
  if (st.reflNightLoading) return
  const gen = st.reshadeGen
  st.reflNightLoading = (async () => {
    const mod = await ensureReflMod(st)
    if (!mod || gen !== st.reshadeGen) return
    const [trNight, envNight] = await Promise.all([
      st.reflTraceNightPipe ? Promise.resolve(st.reflTraceNightPipe) : makeReflTracePipeline(st, mod, true),
      st.envProbeNightPipe ? Promise.resolve(st.envProbeNightPipe) : makeEnvProbePipeline(st, mod, true),
    ])
    if (gen !== st.reshadeGen) return
    st.reflTraceNightPipe = trNight
    st.envProbeNightPipe = envNight
  })().catch((error: unknown) => {
    console.error('The march-refl night compute pipelines could not be compiled', error)
  }).finally(() => { st.reflNightLoading = null })
}

export function ensureVoxelizer(st: MarchState) {
  if (st.marchDestroyed || !st.hasCompute || st.behind || st.voxelizer || st.voxelizerLoading || st.voxelizerFailed) return
  st.voxelizerLoading = import('../gi-world.ts').then(({ createWorldVoxelizer }) => createWorldVoxelizer(
    st.device,
    st.world,
    { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
    { globals: st.globals, looks: st.looks, sunMap: st.sunMaps.all },
  )).then(
    (v) => {
      if (st.marchDestroyed) { v.destroy(); return }
      st.voxelizer = v
      st.voxelizer.rebind()
      if (st.extGi && !st.behind) {
        warmShade(st, true, false, false, st.under, false, undefined, st.format, false, defaultUseGtao(st), false, true, false)
      }
    },
    (error: unknown) => { st.voxelizerFailed = true; console.error('WorldVoxelizer lazy init failed', error); void noteLazyFailure('GI voxelizer', error) },
  ).finally(() => { st.voxelizerLoading = null })
}

export function warmSparseVis(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false) {
  if (!st.hasCompute || !st.visModNow || !st.sparseVisOn || isUnder) return
  const k = visKeyOf(st, mirrors, far, isUnder, foliageWarp)
  if ((st.visCoarsePipelines.has(k) && st.visFlatPipelines.has(k) && st.visEdgePipelines.has(k)) || st.visSparseMaking.has(k)) return
  const of = st.visModNow
  const p = Promise.all([
    makeVisCoarsePipeline(st, of, mirrors, far, isUnder, foliageWarp),
    makeVisFlatPipeline(st, of, mirrors, far, isUnder, foliageWarp),
    makeVisEdgePipeline(st, of, mirrors, far, isUnder, foliageWarp),
  ]).then(
    ([coarse, flat, edge]) => {
      if (coarse && flat && edge && of === st.visModNow) {
        st.visCoarsePipelines.set(k, coarse)
        st.visFlatPipelines.set(k, flat)
        st.visEdgePipelines.set(k, edge)
      }
    },
    (error: unknown) => { console.error('The sparse vis compute pipeline could not be compiled', error) },
  ).finally(() => { if (st.visSparseMaking.get(k) === p) st.visSparseMaking.delete(k) })
  st.visSparseMaking.set(k, p)
}

export function warmVis(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false) {
  if (!st.hasCompute || !st.visModNow) return
  if (isUnder && (mirrors || far || foliageWarp)) return
  if (!isUnder) warmSparseVis(st, mirrors, far, false, foliageWarp)
  const k = visKeyOf(st, mirrors, far, isUnder, foliageWarp)
  if (st.visPipelines.has(k) || st.visMaking.has(k)) return
  const of = st.visModNow
  const p = makeVisPipeline(st, of, mirrors, far, isUnder, foliageWarp).then(
    (ready) => { if (ready && of === st.visModNow && !st.visPipelines.has(k)) st.visPipelines.set(k, ready) },
    (error: unknown) => { console.error('The vis compute pipeline could not be compiled', error) },
  ).finally(() => { if (st.visMaking.get(k) === p) st.visMaking.delete(k) })
  st.visMaking.set(k, p)
}

export function requireVisPipeline(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false) {
  const k = visKeyOf(st, mirrors, far, isUnder, foliageWarp)
  let p = st.visPipelines.get(k)
  if (!p && st.visModNow) {
    mark(SHADER_COMPILE)
    p = createComputePipeline(st.device, visDesc(st, st.visModNow, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot', allowSync: true })
    st.visPipelines.set(k, p)
  }
  return p!
}

export function defaultUseGtao(st: MarchState) { return st.gtaoWanted && st.hasCompute && !st.behind && (st.deferNonCritical || st.gtaoPass !== null) }

/** Returns true when 3D frustum-clustered local lights are active or expected at boot (#1796). */
export function preferClusteredLights(st: MarchState): boolean {
  return st.hasCompute && (Boolean(st.localLights?.clustered) || st.clusterExpected)
}

/**
 * Returns true when `LOCAL_OCCLUDE = 1` should be prewarmed for non-ReSTIR night frames.
 * `localLights.stats.quality` defaults to `'high'` before the first `beginFrame()`, so only enable
 * `LOCAL_OCCLUDE` on non-fastShade GI tiers (when ReSTIR is not handling local lights) or after
 * `beginFrame` actually sets `'high'` with active lights (#1796).
 */
export function expectLocalOcc(st: MarchState): boolean {
  if (st.fastShadeOn) return false
  if (st.extRestir || st.restirExpected) return false
  return st.giOn || ((st.localLights?.count ?? 0) > 0 && st.localLights?.stats.quality === 'high')
}

/** Warms the active tier's steady-state day + night shade variants for the active mirrors mode only (#1796). */
export function warmActiveShadeVariants(st: MarchState, opts?: { readonly includeNight?: boolean }): void {
  if (st.marchDestroyed || st.behind || st.podiumBoot) return
  const wantMirrors = st.mirrorsEnabled && (st.mirrorsStarted || st.mirrorsReady)
  const shadeGtao = st.gtaoWanted && !st.behind && st.hasCompute
  const targetSplit = wantMirrors && defaultSplitRefl(st, true)
  const useCluster = preferClusteredLights(st)
  const wantOcc = expectLocalOcc(st)
  const wantGi = !st.fastShadeOn && (st.giOn || Boolean(st.extGi && st.voxelizer))
  const wantRestir = !st.fastShadeOn && Boolean(st.extRestir || st.restirExpected)
  const isNightNow = lightsNow(st) > 0 || st.screen.up > 0 || st.localLights.count > 0
  const onMirrorsReady = wantMirrors ? () => { st.mirrorsReady = true } : undefined
  const warmDay = () => {
    warmShadeWith(st, wantMirrors, false, false, st.under, false, onMirrorsReady, st.format, false, shadeGtao, false, false, false, targetSplit)
    if (wantGi) {
      warmShadeWith(st, wantMirrors, false, false, st.under, false, onMirrorsReady, st.format, false, shadeGtao, false, true, false, targetSplit)
    }
  }
  const warmNight = () => {
    warmShadeWith(st, wantMirrors, false, true, st.under, wantOcc, onMirrorsReady, st.format, false, shadeGtao, useCluster, false, false, targetSplit)
    if (wantOcc) {
      warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrorsReady, st.format, false, shadeGtao, useCluster, false, false, targetSplit)
    }
    if (wantGi) {
      // Covers night frames with GI active and 0 local lights (wantOcc=false, runRestir=false) as well as non-ReSTIR GI night (#1796).
      warmShadeWith(st, wantMirrors, false, true, st.under, false, onMirrorsReady, st.format, false, shadeGtao, useCluster, true, false, targetSplit)
      if (wantOcc) {
        warmShadeWith(st, wantMirrors, false, true, st.under, true, onMirrorsReady, st.format, false, shadeGtao, useCluster, true, false, targetSplit)
      }
    }
    if (wantRestir) {
      warmShadeWith(st, wantMirrors, false, true, st.under, wantGi, onMirrorsReady, st.format, false, shadeGtao, useCluster, wantGi, true, targetSplit)
    }
  }
  if (isNightNow) {
    if (opts?.includeNight !== false) warmNight()
    warmDay()
  } else {
    warmDay()
    if (opts?.includeNight !== false) warmNight()
  }
}

// While the loader attaches clustered lights and ReSTIR, a frame, sun change or far-map
// update can request a temporary night pipeline. Each cost 50–64 s on cold integrated graphics.
// Filter only speculative warmups. A required draw still goes through requireShadePipelineWith.
export function transientNightWarmup(st: MarchState, cluster: boolean, occ: boolean, restir: boolean): boolean {
  if (!st.deferNonCritical || isLoaderDismissed(st.device)) return false
  return (!cluster && preferClusteredLights(st)) || (occ && !restir && (st.restirExpected || !!st.extRestir))
}

export function warmShadeWith(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean = false, onReady?: () => void, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = defaultUseGtao(st), useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false, useSplitRefl: boolean = defaultSplitRefl(st, mirrors), useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot) {
  if (night && !isUnder && !readback && transientNightWarmup(st, useCluster, occ, useRestir)) return
  const k = shadeKeyOf(st, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium)
  if (st.shadePipelines.has(k) || st.shadeMaking.has(k)) return
  const of = st.shadeModNow
  const p = shadingAs(st, of, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium).then(
    (ready) => { if (of === st.shadeModNow) { if (!st.shadePipelines.has(k)) st.shadePipelines.set(k, ready); onReady?.() } },
    (error: unknown) => { console.error('The march pipeline could not be compiled', error) },
  ).finally(() => { if (st.shadeMaking.get(k) === p) st.shadeMaking.delete(k) })
  st.shadeMaking.set(k, p)
}

export function warmShade(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean = false, onReady?: () => void, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = defaultUseGtao(st), useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false) {
  warmShadeWith(st, mirrors, foggy, night, isUnder, occ, onReady, targetFormat, readback, useGtao, useCluster, useGi, useRestir, defaultSplitRefl(st, mirrors))
}

export function requireShadePipelineWith(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean = false, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = false, useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false, useSplitRefl: boolean = false, useClusterGobo: boolean = false, useCaustics: boolean = false, useStudioPodium: boolean = st.podiumBoot) {
  const k = shadeKeyOf(st, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium)
  let p = st.shadePipelines.get(k)
  if (!p) {
    mark(SHADER_COMPILE)
    p = createRenderPipeline(st.device, shadeDesc(st, st.shadeModNow, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium), { warmPhase: 'boot', allowSync: true })
    st.shadePipelines.set(k, p)
  }
  return p
}

export function requireShadePipeline(st: MarchState, mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean = false, targetFormat: GPUTextureFormat = st.format, readback: boolean = false, useGtao: boolean = false, useCluster: boolean = false, useGi: boolean = false, useRestir: boolean = false) {
  return requireShadePipelineWith(st, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, false)
}

export function createLayouts(st: MarchState): void {
  st.sunMaps = new SunMaps(st.device, st.world.levels.length, [0.52, 0.62, 0.59])
  st.maps = true
  st.globals = st.device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.looks = st.device.createBuffer({ size: EDITS_AT + EDITS * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.device.queue.writeBuffer(st.looks, 0, palette())
  st.device.queue.writeBuffer(st.looks, 256 * 16, materials())

  st.F = GPUShaderStage.FRAGMENT
  const C = GPUShaderStage.COMPUTE

  // Explicit layouts so dead-code elimination from override constants never invalidates shared bind groups.
  st.beamLayout0 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  st.beamLayout1 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })
  st.beamLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.beamLayout0, st.beamLayout1] })

  st.visLayout0 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: {} },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: C, buffer: { type: 'uniform', minBindingSize: WIND_SAMPLE_UNIFORM_BYTES } },
      { binding: 6, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 7, visibility: C, sampler: { type: 'filtering' } },
    ],
  })
  st.visLayout1 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
    ],
  })
  st.visLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visLayout1] })

  st.visFlatLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-flat-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 4, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 5, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
      { binding: 7, visibility: C, buffer: { type: 'storage' } },
    ],
  })
  st.visFlatLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visFlatLayout1] })

  st.visEdgeLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-edge-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 8, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  st.visEdgeLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visEdgeLayout1] })

  st.halfGbufLayout0 = st.device.createBindGroupLayout({
    label: 'march-half-gbuf-bgl0',
    entries: [
      { binding: 0, visibility: st.F, buffer: {} },
      { binding: 1, visibility: st.F, buffer: {} },
    ],
  })
  st.halfGbufLayout1 = st.device.createBindGroupLayout({
    label: 'march-half-gbuf-bgl1',
    entries: [
      { binding: 0, visibility: st.F, buffer: {} },
      { binding: 1, visibility: st.F, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  st.halfGbufLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.halfGbufLayout0, st.halfGbufLayout1] })

  st.shadeLayout0 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: st.F, buffer: {} },
      { binding: 1, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: st.F, buffer: {} },
      { binding: 4, visibility: st.F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 5, visibility: st.F, texture: {} },
      { binding: 6, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: st.F, buffer: {} },
      { binding: 8, visibility: st.F, buffer: {} },
      { binding: 9, visibility: st.F, buffer: {} },
      { binding: 10, visibility: st.F, buffer: {} },
    ],
  })
  st.shadeLayout1 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: st.F, texture: { sampleType: 'uint' } },
      { binding: 1, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: st.F, buffer: {} },
      { binding: 3, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: st.F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 6, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 7, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  // Pass 1.6 compacted material-split reflection compute layouts (#601).
  st.reflWorldLayout0 = st.device.createBindGroupLayout({
    label: 'march-refl-world-bgl0',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: {} },
      { binding: 4, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 10, visibility: C, buffer: {} },
    ],
  })
  st.reflClassifyLayout1 = st.device.createBindGroupLayout({
    label: 'march-refl-classify-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: C, buffer: { type: 'storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  st.reflTraceLayout1 = st.device.createBindGroupLayout({
    label: 'march-refl-trace-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 7, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 16, visibility: C, buffer: {} },
    ],
  })
  st.reflDenoiseLayout1 = st.device.createBindGroupLayout({
    label: 'march-refl-denoise-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 9, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 10, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 11, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 12, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 13, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  st.reflSkyLayout2 = st.device.createBindGroupLayout({
    label: 'march-refl-sky-bgl2',
    entries: [
      { binding: 0, visibility: C, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 1, visibility: C, sampler: { type: 'filtering' } },
      { binding: 2, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: C, sampler: { type: 'filtering' } },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  st.reflClassifyLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, st.reflClassifyLayout1] })
  st.reflTraceLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, st.reflTraceLayout1, st.reflSkyLayout2] })
  st.reflDenoiseLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, st.reflDenoiseLayout1] })
  st.envProbeLayout1 = st.device.createBindGroupLayout({
    label: 'march-env-probe-bgl1',
    entries: [
      { binding: 1, visibility: C, buffer: {} },
      { binding: 14, visibility: C, buffer: { type: 'uniform', minBindingSize: ENV_PROBE_PARAMS_BYTES } },
      { binding: 15, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } },
    ],
  })
  st.envProbeLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.reflWorldLayout0, st.envProbeLayout1, st.reflSkyLayout2] })
  // @group(2): 512-light 3D frustum-clustered light buffers (0..3) + textured gobo projection atlas (4..6, lights-cluster.ts).
  st.shadeLayout2 = st.device.createBindGroupLayout({
    label: 'march-shade-cluster-bgl',
    entries: [
      { binding: 0, visibility: st.F | C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: st.F | C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: st.F | C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: st.F | C, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: st.F | C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: st.F | C, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 6, visibility: st.F | C, sampler: { type: 'filtering' } },
    ],
  })
  // @group(3): Dynamic-object directional shadows (0..2) + physically based Sky LUTs (3..7; skySh as uniform) + water caustics uniforms (8) + analytic catenary wire shadows (9..11) + volumetric clouds texture/sampler (12..13; params inlined in ShadeExtra) + brickmap-v2 smooth/bent normals, crevice AO & weathering cache (14, #1560) + rolling toroidal ground trails (15..16, #1559).
  // Totals across groups 0..3: 16 sampled textures, 8 read-only storage buffers, 11 uniform buffers (12 with probe=true) — all within WebGPU core minimums.
  st.canGroundTrails = true
  st.shadeLayout3 = st.device.createBindGroupLayout({
    label: 'march-shade-atmo-shadow-bgl',
    entries: [
      { binding: 0, visibility: st.F, buffer: { type: 'uniform' } },
      { binding: 1, visibility: st.F, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 2, visibility: st.F, sampler: { type: 'comparison' } },
      { binding: 3, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 4, visibility: st.F, sampler: { type: 'filtering' } },
      { binding: 5, visibility: st.F, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 6, visibility: st.F, sampler: { type: 'filtering' } },
      { binding: 7, visibility: st.F, buffer: { type: 'uniform' } },
      { binding: 8, visibility: st.F, buffer: { type: 'uniform' } },
      { binding: 9, visibility: st.F, buffer: { type: 'uniform' } },
      { binding: 10, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 11, visibility: st.F, sampler: { type: 'filtering' } },
      { binding: 12, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 13, visibility: st.F, sampler: { type: 'filtering' } },
      { binding: 14, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 15, visibility: st.F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 16, visibility: st.F, sampler: { type: 'filtering' } },
    ],
  })
  st.shadeLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.shadeLayout0, st.shadeLayout1, st.shadeLayout2, st.shadeLayout3] })

  st.sunLayout0 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: st.F, buffer: {} },
      { binding: 1, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: st.F, buffer: { type: 'read-only-storage' } },
    ],
  })
  st.sunLayout1 = st.device.createBindGroupLayout({ entries: [{ binding: 0, visibility: st.F, buffer: {} }] })
  st.sunLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.sunLayout0, st.sunLayout1] })
}

export async function bootPipelines(st: MarchState, dive: boolean) {
  const diveFailed = (error: unknown) => {
    console.warn('Underwater warmup failed. Retrying on approach to water.', error)
    return null
  }
  st.bootMirrorsOnly = Boolean(st.bootMirrorsRequested && !st.behind && !st.podiumBoot && st.deferNonCritical)
  st.bootMirrors = (!st.deferMirrors && !st.deferNonCritical) || st.bootMirrorsOnly
  // Keep `USE_GTAO = 1` in `march-shade` whenever GTAO is wanted (even while `createGtao()` is deferred),
  // because `USE_GTAO = 1` dead-code-eliminates the legacy `openness()` raymarch loop (preventing a ~10 s
  // cold SPIR-V/LLVM compile cliff on `FAST_SHADE = 0`) and samples `gtaoFallbackView` (1.0) until GTAO finishes.
  st.initUseGtao = st.hasCompute && st.gtaoWanted && !st.behind
  const bootGtaoPass = st.initUseGtao && (!st.deferNonCritical || st.eagerGtao)
  const bootGi = st.hasCompute && st.giOn && !st.behind && (!st.deferNonCritical || st.eagerGi)
  const bootSparseVis = st.sparseVisInit && !st.deferNonCritical
  const bootSplitRefl = st.hasCompute && !st.behind && st.splitReflOn && !st.deferNonCritical
  const bootBeam = st.hasCompute && BEAM_ON && !st.podiumBoot && !st.deferNonCritical
  const bootHalfGbuf = st.hasCompute && !st.behind && (!st.deferNonCritical || st.eagerGi || st.eagerRestir)
  const bootPodium = st.hasCompute && st.podiumBoot
  const bootSunCompute = st.hasCompute && SUN_COMPUTE_ON && !st.podiumBoot
  const bootSunRender = !bootSunCompute && !st.podiumBoot
  st.initUseSplitRefl = defaultSplitRefl(st, true)

  // Start each pipeline concurrently with `getCompilationInfo()` (`withShader`) inside one Promise.all so
  // critical passes never stall on a serial IPC round-trip before Dawn/Metal begins compiling.
  const __marcher1 = await Promise.all([
    withShader(st.device, 'march-shade', shadeCode(st.world, shadeDepsFor(st, st.canF16), st.canF16, false, st.canGroundTrails), async (mod) => {
      const [[mirrorsPipe, plainPipe], under] = await Promise.all([
        shading(st, mod, !st.bootMirrors, st.initUseGtao, st.initUseSplitRefl, st.bootMirrorsOnly),
        dive ? shadingAs(st, mod, false, false, true, true).catch(diveFailed) : null,
      ])
      return { mod, mirrorsPipe, plainPipe, under }
    }),
    bootSunRender ? withShader(st.device, 'march-sun', sunCode(st.world, st.traceDeps), (mod) => sunning(st, mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootBeam ? withShader(st.device, 'march-beam', beamCode(st.world, st.traceDeps, st.behind), (mod) => makeBeamPipeline(st, mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    bootPodium ? withShader(st.device, 'march-vis-podium', visPodiumCode(st.traceDeps), (mod) => makeVisPodiumPipeline(st, mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    st.hasCompute
      ? withShader(st.device, 'march-vis', visCode(st.world, st.traceDeps, st.behind), async (mod) => {
          const [plain, mirrors, under, coarsePlain, flatPlain, edgePlain, coarseMirrors, flatMirrors, edgeMirrors] = await Promise.all([
            makeVisPipeline(st, mod, false, false, false),
            st.bootMirrors ? makeVisPipeline(st, mod, true, false, false) : Promise.resolve(null),
            dive ? makeVisPipeline(st, mod, false, false, true).catch(diveFailed) : null,
            bootSparseVis ? makeVisCoarsePipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisFlatPipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisEdgePipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisCoarsePipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisFlatPipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisEdgePipeline(st, mod, true, false, false) : Promise.resolve(null),
          ])
          return { mod, plain, mirrors, under, coarsePlain, flatPlain, edgePlain, coarseMirrors, flatMirrors, edgeMirrors }
        })
      : Promise.resolve({ mod: null, plain: null, mirrors: null, under: null, coarsePlain: null, flatPlain: null, edgePlain: null, coarseMirrors: null, flatMirrors: null, edgeMirrors: null }),
    bootHalfGbuf ? withShader(st.device, 'march-half-gbuf', halfGbufCode(st.traceDeps), (mod) => makeHalfGbufPipeline(st, mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootSplitRefl
      ? withShader(st.device, 'march-refl', reflCode(st.world, st.reflDeps, st.canF16), async (mod) => {
          const [cls, trDay, trNight, den, envDay, envNight] = await Promise.all([
            makeReflClassifyPipeline(st, mod),
            makeReflTracePipeline(st, mod, false),
            st.eagerNight ? makeReflTracePipeline(st, mod, true) : Promise.resolve(null),
            makeReflDenoisePipeline(st, mod),
            makeEnvProbePipeline(st, mod, false),
            st.eagerNight ? makeEnvProbePipeline(st, mod, true) : Promise.resolve(null),
          ])
          return { mod, cls, trDay, trNight, den, envDay, envNight }
        })
      : Promise.resolve({ mod: null, cls: null, trDay: null, trNight: null, den: null, envDay: null, envNight: null }),
    bootSplitRefl ? createEnvProbe(st.device, envProbeOpts(st, st.requestedEnvProbeSize)) : Promise.resolve<EnvProbe | null>(null),
    bootSunCompute ? makeSunUpdater(st) : Promise.resolve<ComputeSunUpdater | null>(null),
    bootGtaoPass ? import('../gtao.ts').then(({ createGtao }) => createGtao(st.device, st.gtaoMax, { halfRes: true, temporal: st.taaMetaOn, visInput: true, skipPrivateRaw: true })) : Promise.resolve<GtaoPass | null>(null),
    bootGi ? makeVoxelizer(st) : Promise.resolve<WorldVoxelizer | null>(null),
  ])
  const shadeInit = __marcher1[0]
  const initSun = __marcher1[1]
  const initBeam = __marcher1[2]
  const initVisPodium = __marcher1[3]
  const visInit = __marcher1[4]
  const initHalfGbuf = __marcher1[5]
  const reflInit = __marcher1[6]
  const initEnvProbe = __marcher1[7]
  st.initSunUpdater = __marcher1[8]
  st.initGtao = __marcher1[9]
  st.initVoxelizer = __marcher1[10]
  st.initMirrors = shadeInit.mirrorsPipe
  st.initPlain = shadeInit.plainPipe
  st.initVisPlain = visInit.plain
  st.initVisMirrors = visInit.mirrors
  st.initVisCoarsePlain = visInit.coarsePlain
  st.initVisFlatPlain = visInit.flatPlain
  st.initVisEdgePlain = visInit.edgePlain
  st.initVisCoarseMirrors = visInit.coarseMirrors
  st.initVisFlatMirrors = visInit.flatMirrors
  st.initVisEdgeMirrors = visInit.edgeMirrors

  st.reshadeGen = 0
  st.secondaryWarmStarted = !st.deferNonCritical
  st.shadeModNow = shadeInit.mod
  st.visModNow = visInit.mod
  st.reflModNow = reflInit.mod
  st.beamPipeline = initBeam
  st.visPodiumPipeline = initVisPodium
  st.sunPipeline = initSun
  st.halfGbufPipeline = initHalfGbuf
  st.reflClassifyPipe = reflInit.cls
  st.reflTraceDayPipe = reflInit.trDay
  st.reflTraceNightPipe = reflInit.trNight
  st.reflDenoisePipe = reflInit.den
  st.envProbeDayPipe = reflInit.envDay
  st.envProbeNightPipe = reflInit.envNight
  st.envProbe = initEnvProbe
  // A resized probe waits here until the next `updateEnvProbe`, so it never swaps mid-encode.
  st.pendingEnvProbe = null
  st.envProbeResize = 0
  st.envProbeBind1 = null
  return { vis: visInit.under, shade: shadeInit.under }
}
