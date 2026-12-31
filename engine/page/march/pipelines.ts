// The march's shader modules, bind-group layouts and pipelines: built at boot, warmed later, all through pipeline-registry.ts (#1603).
import type { MarchState } from './state.ts'
import { type EnvProbeSize, createEnvProbe, ENV_PROBE_PARAMS_BYTES, type EnvProbe } from '../env-probe.ts'
import { type ShadeCodeDeps, shadeCode } from '../march-shade.ts'
import { shadeTiledClassConstants } from '../march-shade/shade-class.ts'
import { SHADE_TILE_BUCKET_NAMES, SHADE_TILE_BUCKETS } from '../march-shade/tile-lists.ts'
import { makeLampTiles } from '../march-shade/lamp-tiles.ts'
import type { ShadeClassCompileMs, ShadeClassCompileRecord, TiledShadePipelines } from './types.ts'
import { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText } from './wgsl-lib.ts'
import { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, materials } from './materials.ts'
import { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, VIS_NORMAL_FORMAT, VELOCITY_FORMAT, HALF_VEL_FORMAT, HALF_DEPTH_FLOAT_FORMAT, CS_SURFACE_GBUF_OFF, TILE_LISTS_OFF, PANES_FORMAT, TERRACE_SUN_ON, BEAM_ON, GLOBALS_BYTES, EDITS_AT, SUN_COMPUTE_ON } from './config.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE, SunMaps } from '../sun.ts'
import { shader, DEPTH, withShader } from '../../probe/gpu.ts'
import { sunCode, beamCode, visCode, visPodiumCode, halfGbufCode, reflCode } from '../march-trace.ts'
import { createComputePipelineAsync, createRenderPipelineAsync, createComputePipeline, createRenderPipeline, isLoaderDismissed, opensOnStandIns, prioritizeUpgradeCompiles, takesUpgrades } from '../pipeline-registry.ts'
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
  PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH,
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
    /** The reflection module for `cs_refl_classify` alone: the half G-buffer's, with split reflections off. */
    readonly surface?: boolean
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
    st.hasCompute && !st.behind && ((st.splitReflOn && (all || include?.refl)) || (all ? surfaceAsked(st) && wantsHalfGbuf(st) : include?.surface)) ? shader(st.device, 'march-refl', reflCode(st.world, st.reflDeps, st.canF16)) : Promise.resolve(null),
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
  layout: st.visCoarseLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis_coarse',
    constants: {
      MIRRORS: mirrors ? 1 : 0,
      FAR_MODEL: far ? 1 : 0,
      UNDERWATER: isUnder ? 1 : 0,
      USE_FOLIAGE_WARP: foliageWarp ? 1 : 0,
      WARP_LATER: 0,
      ...st.visExtraConstants,
      ...visLater(st, mirrors, true),
    },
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
    constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...st.visExtraConstants, ...visLater(st, false, false) },
  },
})
}

export function visEdgeDesc(st: MarchState, mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false, whole: boolean = false): GPUComputePipelineDescriptor {
  return ({
  label: `march-vis-${whole ? 'panes' : 'edges'}${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
  layout: st.visEdgeLayout,
  compute: {
    module: mod,
    entryPoint: 'cs_vis_edges',
    constants: {
      MIRRORS: mirrors ? 1 : 0,
      FAR_MODEL: far ? 1 : 0,
      UNDERWATER: isUnder ? 1 : 0,
      USE_FOLIAGE_WARP: foliageWarp ? 1 : 0,
      WARP_LATER: 0,
      ...st.visExtraConstants,
      ...(whole ? visLater(st, false, true) : visLater(st, mirrors, true)),
    },
  },
})
}

/** The coarse, flat and edge stages leave far walls to `cs_vis_walls`, near L0 refinement to `cs_vis_near`, and panes/unveiled foliage to `wholePipe`. */
const visLater = (st: MarchState, panes: boolean, near: boolean): Record<string, number> => ({
  ...(st.farWallsEnabled ? { FAR_LATER: 1 } : {}),
  ...(near && st.nearLaterEnabled ? { NEAR_LATER: 1 } : {}),
  ...(panes && st.panesLaterEnabled ? { PANES_LATER: 1 } : {}),
})

/** Far walls laid smooth, of the pixels the coarse and the edge stage left: one program, whatever is drawn with it. */
export function makeVisWallsPipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute && st.farWallsEnabled
    ? createComputePipelineAsync(st.device, {
        label: 'march-vis-walls',
        layout: st.visWallsLayout,
        compute: { module: mod, entryPoint: 'cs_vis_walls', constants: { MIRRORS: 0, FAR_MODEL: 0, UNDERWATER: 0, USE_FOLIAGE_WARP: 0, ...st.visExtraConstants, FAR_PASS: 1 } },
      }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

/** Near L0 surface refinement (road/wall/house/upperWindow/deck/pane) split out of coarse and edge marching (#2855). */
export function makeVisNearPipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute && st.nearLaterEnabled
    ? createComputePipelineAsync(st.device, {
        label: 'march-vis-near',
        layout: st.visNearLayout,
        compute: {
          module: mod,
          entryPoint: 'cs_vis_near',
          constants: {
            MIRRORS: 0,
            FAR_MODEL: 0,
            UNDERWATER: 0,
            USE_FOLIAGE_WARP: 0,
            WARP_LATER: 0,
            PANES_LATER: 0,
            ...st.visExtraConstants,
            ...(st.farWallsEnabled ? { FAR_LATER: 1 } : {}),
            NEAR_LATER: 0,
            FAR_PASS: 0,
          },
        },
      }, { warmPhase: 'boot' })
    : Promise.resolve(null)
}

export function makeBeamPipeline(st: MarchState, mod: GPUShaderModule | null) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, { label: 'march-beam', layout: st.beamLayout, compute: { module: mod, entryPoint: 'cs_beam' } }, { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisPodiumPipeline(st: MarchState, mod: GPUShaderModule | null) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, { label: 'march-vis-podium', layout: st.visLayout, compute: { module: mod, entryPoint: 'cs_vis_podium' } }, { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisPipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisCoarsePipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visCoarseDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisFlatPipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visFlatDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

export function makeVisEdgePipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute ? createComputePipelineAsync(st.device, visEdgeDesc(st, mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null) }

/** The edge stage with transparent pane traversal in it, still deferring near/far surface refinement (#2855). */
export function makeVisPanesPipeline(st: MarchState, mod: GPUShaderModule | null, mirrors: boolean, far: boolean = false, isUnder: boolean = false, foliageWarp: boolean = false) { return mod && st.hasCompute && mirrors && st.panesLaterEnabled ? createComputePipelineAsync(st.device, visEdgeDesc(st, mod, mirrors, far, isUnder, foliageWarp, true), { warmPhase: 'boot' }) : Promise.resolve(null) }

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
            { format: HALF_VEL_FORMAT },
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

export function makeTileSpansPipeline(st: MarchState, mod: GPUShaderModule | null) {
  return mod && st.hasCompute
    ? createComputePipelineAsync(st.device, { label: 'march-shade-tile-spans', layout: st.reflClassifyLayout, compute: { module: mod, entryPoint: 'cs_shade_tile_spans' } }, { warmPhase: 'boot' })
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

function trackCShadeMask(st: MarchState) {
  return (st.brickSurfaceEnabled ? 1 : 0)
    | (st.canGroundTrails && st.groundTrailsEnabled ? 2 : 0)
    | (st.foliageShadeEnabled ? 4 : 0)
    | (st.layeredAsphaltEnabled ? 8 : 0)
    | (st.upperWindowEnabled ? 16 : 0)
}

// A variant captures every mutable specialization input before compilation starts.
// The cache key, GPU constants, probe and fallback all describe that same draw.
interface ShadeRequest {
  mirrors: boolean
  night?: boolean
  foggy?: boolean
  isUnder?: boolean
  occ?: boolean
  format?: GPUTextureFormat
  readback?: boolean
  useGtao?: boolean
  useCluster?: boolean
  useClusterGobo?: boolean
  useGi?: boolean
  useRestir?: boolean
  useSplitRefl?: boolean
  useCaustics?: boolean
  useStudioPodium?: boolean
}

/**
 * Whether every night variant is made with the lamps' occlusion. A lit night at this quality draws with it anyway, and
 * its own switch (`localLights.info.z`) turns it off, so the ones without served only a night with no lamp near, at
 * twice the compile: 14.1 to 15.2 s against 7.4 to 7.6 s alone on an RTX 4090 with an empty driver cache (#2385).
 */
export function occludesEveryNight(st: MarchState): boolean {
  return !st.isPhone && !st.fastShadeOn && !!st.giOn && st.localLights?.stats.quality === 'high' && opensOnStandIns(st.device)
}

export function shadeVariant(st: MarchState, r: ShadeRequest) {
  const isUnder = r.isUnder ?? false
  const readback = r.readback ?? false
  const surface = !isUnder && !readback
  const mirrors = surface && !!r.mirrors
  // The night path checks darkness before adding lights and can also serve daylight underwater.
  const night = isUnder || !!r.night
  const useCluster = surface && night && !!r.useCluster
  return {
    format: r.format ?? st.format, readback, isUnder, mirrors, night,
    foggy: surface && !!r.foggy,
    occ: surface && (!!r.occ || (night && occludesEveryNight(st))),
    useGtao: surface && !!r.useGtao,
    useCluster,
    useClusterGobo: useCluster && !st.fastShadeOn && !!r.useClusterGobo,
    useGi: surface && !!r.useGi,
    useRestir: surface && night && !!r.useRestir,
    useSplitRefl: mirrors && !!r.useSplitRefl,
    useCaustics: surface && !!r.useCaustics,
    useStudioPodium: surface && !!(r.useStudioPodium ?? st.podiumBoot),
    useFastShade: isUnder || !!st.fastShadeOn,
    useAutotile: !isUnder && !!st.autotileOn,
    trackCMask: surface && !st.fastShadeOn ? trackCShadeMask(st) : 0,
    // The ray to the sun, inlined, was 44% of the shader's instructions on Intel (#1880), so it is compiled only for a
    // page without sun maps, and on a desk where the maps leave it work: the live sky empties them every minute, and
    // `fineSun` asks for cells finer than a map's.
    traceSun: !st.maps || (!st.isPhone && (!!st.liveSun || !!st.world?.options.fineSun)),
  }
}

export type ShadeVariant = ReturnType<typeof shadeVariant>
export type CompiledShade = ShadeVariant & { key: string; pipeline: GPURenderPipeline }

/** Strict live cap on tiled class pipeline sets: active on-screen variant + its day/night neighbour (<= 10 pipelines). */
export const MAX_LIVE_CLASS_VARIANTS = 2

export type CompiledTiledShade = ShadeVariant & {
  readonly key: string
  readonly pipelines: TiledShadePipelines
  readonly compile: ShadeClassCompileRecord
}

export function shadeKeyOf(s: ShadeVariant) {
  // One underwater specialization per target, independent of surface settings (#1820).
  if (s.isUnder) return `${s.format}:under`
  const mask = (s.mirrors ? 1 : 0) | (s.foggy ? 2 : 0) | (s.night ? 4 : 0) | (s.occ ? 16 : 0)
    | (s.useGtao ? 32 : 0) | (s.useCluster ? 64 : 0) | (s.useGi ? 128 : 0) | (s.useRestir ? 256 : 0)
    | (s.useSplitRefl ? 512 : 0) | (s.useClusterGobo ? 1024 : 0) | (s.useCaustics ? 2048 : 0)
    | (s.useFastShade ? 4096 : 0) | (s.useAutotile ? 8192 : 0) | (s.useStudioPodium ? 32768 : 0)
    | (s.traceSun ? 65536 : 0)
  return `${s.format}:${s.readback ? 'rb:' : ''}${mask}:tc${s.trackCMask}`
}

function shadeLabel(st: MarchState, s: ShadeVariant) {
  const { mirrors, foggy, night, isUnder, occ, format: targetFormat, readback, useGtao, useCluster, useGi, useRestir,
    useSplitRefl: sr, useClusterGobo: cg, useCaustics: wc, useStudioPodium: sp } = s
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

export function shadeConstants(st: MarchState, s: ShadeVariant) {
  return {
    MIRRORS: +s.mirrors,
    SPLIT_REFL: +s.useSplitRefl,
    INLINE_REFL: +st.inlineRefl,
    SUN_SHADOW_TRACE: +s.traceSun,
    FOGGY: +s.foggy,
    NIGHT: +s.night,
    UNDERWATER: +s.isUnder,
    LOCAL_OCCLUDE: +s.occ,
    USE_GTAO: +s.useGtao,
    USE_CLUSTER_LIGHTS: +s.useCluster,
    USE_CLUSTER_GOBO: +s.useClusterGobo,
    USE_GI: +s.useGi,
    USE_RESTIR: +s.useRestir,
    USE_WATER_CAUSTICS: +s.useCaustics,
    USE_VOL_CLOUDS: !s.readback && !s.useFastShade ? 1 : 0,
    USE_BRICK_SURFACE: s.trackCMask & 1,
    USE_GROUND_TRAILS: (s.trackCMask >> 1) & 1,
    USE_FOLIAGE_SHADE: (s.trackCMask >> 2) & 1,
    USE_LAYERED_ASPHALT: (s.trackCMask >> 3) & 1,
    USE_UPPER_WINDOW: (s.trackCMask >> 4) & 1,
    USE_STUDIO_PODIUM: +s.useStudioPodium,
    AUTOTILE: +s.useAutotile,
    TERRACE_SUN: TERRACE_SUN_ON ? 1 : 0,
    FAST_SHADE: +s.useFastShade,
    ...st.shadeExtraConstants,
  }
}

function shadeDesc(st: MarchState, mod: GPUShaderModule, s: ShadeVariant): GPURenderPipelineDescriptor {
  return {
    label: shadeLabel(st, s),
    layout: st.shadeLayout,
    vertex: { module: mod, entryPoint: 'vs' },
    fragment: {
      module: mod, entryPoint: 'fs',
      constants: shadeConstants(st, s),
      targets: shadeTargets(st, s.mirrors, s.format, s.readback),
    },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
  }
}

/**
 * Descriptor for one disjoint 16x16 tiled shade bucket (`0..4`, WS1 slice S7a, #2646).
 * Shares `st.shadeLayout` with the full-screen monolith (`vs` + `fs`): bucket `0` draws mixed/clear tiles with `CLASS=0`,
 * while pure buckets `1..4` specialize with `CLASS=1..4`, `CLASS_EXACT=1`, and `CLASS_CHECK_DISCARD=0`.
 */
export function tiledShadeDesc(st: MarchState, mod: GPUShaderModule, s: ShadeVariant, bucket: number): GPURenderPipelineDescriptor {
  const bucketName = SHADE_TILE_BUCKET_NAMES[bucket]
  if (!bucketName) throw new RangeError(`${bucket} is no tiled shading bucket`)
  return {
    label: `${shadeLabel(st, s)} tile:${bucketName}`,
    layout: st.shadeLayout,
    vertex: { module: mod, entryPoint: 'vsTile', constants: { TILE_BUCKET: bucket, NIGHT: +s.night } },
    fragment: {
      module: mod,
      entryPoint: 'fs',
      constants: { ...shadeConstants(st, s), ...shadeTiledClassConstants(bucket) },
      targets: shadeTargets(st, s.mirrors, s.format, s.readback),
    },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
  }
}

/** Returns the day/night neighbour of an interactive on-screen shade variant (preserving active tier features). */
export function dayNightNeighbour(st: MarchState, s: ShadeVariant): ShadeVariant {
  if (s.night) {
    return shadeVariant(st, {
      format: s.format,
      mirrors: s.mirrors,
      foggy: s.foggy,
      night: false,
      occ: false,
      useGtao: s.useGtao,
      useCluster: false,
      useClusterGobo: false,
      useGi: s.useGi,
      useRestir: false,
      useSplitRefl: s.useSplitRefl,
      useCaustics: s.useCaustics,
      useStudioPodium: s.useStudioPodium,
    })
  }
  const useCluster = preferClusteredLights(st)
  const useRestir = !s.useFastShade && useCluster && st.restirExpected
  const occ = useRestir ? s.useGi : expectLocalOcc(st)
  return shadeVariant(st, {
    format: s.format,
    mirrors: s.mirrors,
    foggy: s.foggy,
    night: true,
    occ,
    useGtao: s.useGtao,
    useCluster,
    useClusterGobo: false,
    useGi: s.useGi,
    useRestir,
    useSplitRefl: s.useSplitRefl,
    useCaustics: s.useCaustics,
    useStudioPodium: s.useStudioPodium,
  })
}

function canWarmTiledClass(st: MarchState, s: ShadeVariant): boolean {
  return Boolean(
    !st.marchDestroyed && st.hasCompute && !st.behind && !st.podiumBoot && st.tileListsOn && st.shadeModNow
    && !s.isUnder && !s.readback && !s.useStudioPodium && !s.useFastShade,
  )
}

/**
 * True when `s` is missing a lighting/reflection feature configured ON for the active quality tier
 * (GI while `voxelizer`/`halfMaker`/`giActive` ramp up, ReSTIR or clustered lights at night while ramping up,
 * GTAO before `gtaoPass`, or split reflections before `reflPipesReady`). Transient boot frames must never
 * evict or thrash the already-queued steady-state tiled class pair (#2646, S7a).
 */
export function isTransientClassVariant(st: MarchState, s: ShadeVariant): boolean {
  if (st.fastShadeOn || s.useFastShade) return false
  if (st.giOn && !s.useGi) return true
  if (s.night && st.restirExpected && !s.useRestir) return true
  if (s.night && preferClusteredLights(st) && !s.useCluster) return true
  if (st.gtaoWanted && st.hasCompute && !st.behind && !s.useGtao) return true
  if (st.splitReflOn && s.mirrors && !s.useSplitRefl) return true
  return false
}

async function compileTiledShadeSet(st: MarchState, mod: GPUShaderModule, s: ShadeVariant): Promise<CompiledTiledShade | null> {
  const key = shadeKeyOf(s)
  const gen = st.reshadeGen
  const bucketMs: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  let firstDoneStart = Infinity
  let lastDoneEnd = 0
  const round2 = (v: number) => Math.round(v * 100) / 100
  const pipelines = await Promise.all(
    Array.from({ length: SHADE_TILE_BUCKETS }, (_, bucket) =>
      createRenderPipelineAsync(st.device, tiledShadeDesc(st, mod, s, bucket), {
        warmPhase: 'upgrade',
        heavy: true,
        onCompiled: (compileMs) => {
          const end = performance.now()
          const start = end - compileMs
          if (start < firstDoneStart) firstDoneStart = start
          if (end > lastDoneEnd) lastDoneEnd = end
          bucketMs[bucket] = round2(compileMs)
        },
      })),
  )
  if (st.marchDestroyed || gen !== st.reshadeGen || !st.shadeClassPipelines.hasKey(key)) return null
  const total = round2(bucketMs[0] + bucketMs[1] + bucketMs[2] + bucketMs[3] + bucketMs[4] + bucketMs[5])
  const wall = Number.isFinite(firstDoneStart) ? round2(Math.max(0, lastDoneEnd - firstDoneStart)) : total
  const compile: ShadeClassCompileRecord = { buckets: bucketMs, total, wall }
  st.shadeClassCompileByVariant.set(key, compile)
  st.lastClassCompileKey = key
  return {
    ...s,
    key,
    pipelines: pipelines as unknown as TiledShadePipelines,
    compile,
  }
}

/**
 * Queues the 5 disjoint tiled class pipelines (`buckets 0..4`) strictly as `warmPhase: 'upgrade'` (`heavy: true`)
 * when `takesUpgrades(device)` is true. Caps live tiled sets strictly to at most 2 variants (the active on-screen
 * variant and its day/night neighbour -> `<= 10` pipelines alive; never 5 x 8 = 40).
 */
export function warmClassPipelines(st: MarchState, active: ShadeVariant, includeNeighbour = true): void {
  if (!takesUpgrades(st.device) || !canWarmTiledClass(st, active) || isTransientClassVariant(st, active)) return
  const activeKey = shadeKeyOf(active)
  const neighbour = dayNightNeighbour(st, active)
  const neighbourKey = shadeKeyOf(neighbour)
  const keep = new Set<string>([activeKey, neighbourKey])
  for (const existing of [...st.shadeClassPipelines.keys()]) {
    if (!keep.has(existing)) st.shadeClassPipelines.delete(existing)
  }
  const mod = st.shadeModNow
  st.shadeClassPipelines.warm(activeKey, 'march-shade-tile', () => compileTiledShadeSet(st, mod, active), true)
  prioritizeUpgradeCompiles(st.device, `${shadeLabel(st, active)} tile:`)
  warmLampTiles(st)
  if (includeNeighbour && neighbourKey !== activeKey && canWarmTiledClass(st, neighbour) && !isTransientClassVariant(st, neighbour) && st.shadeClassPipelines.size < MAX_LIVE_CLASS_VARIANTS) {
    st.shadeClassPipelines.warm(neighbourKey, 'march-shade-tile', () => compileTiledShadeSet(st, mod, neighbour), true)
  }
}

/** Queues the two dispatches that share a day's tiles between the day and the night class set (#2855), once. */
function warmLampTiles(st: MarchState): void {
  if (st.lampTiles || st.lampTilesAsked || !st.tileListsOn) return
  st.lampTilesAsked = true
  makeLampTiles(st.device, st.shadeLayout2).then(
    (made) => { if (!st.marchDestroyed) st.lampTiles = made },
    // Without them such a day is drawn by the night set, as it was.
    (error: unknown) => { console.error('The march-lamp-tiles pipelines could not be compiled', error) },
  )
}

/**
 * The day class set for a frame whose night variant `s` is asked for by its lamps alone, when all that takes is ready:
 * both sets, and the dispatches that tell the tiles apart. Null leaves the frame to the night set.
 */
export function lampSplitReady(st: MarchState, s: CompiledShade): TiledShadePipelines | null {
  if (!s.night || !s.useCluster || !st.lampTiles || !classPipelinesReady(st, s.key)) return null
  return classPipelinesReady(st, shadeKeyOf(dayNightNeighbour(st, s)))
}

/**
 * Returns the 5 disjoint tiled shade pipelines (`[fallback, sky, ground, wall, soft]`) for `variantKey`
 * (defaulting to the current active shade variant) ONLY when ALL 5 are compiled and ready; `null` otherwise.
 */
export function classPipelinesReady(st: MarchState, variantKey?: string): TiledShadePipelines | null {
  const key = variantKey ?? (st.requestedShadeKey || st.lastDrawnShade?.key || '')
  if (!key) return null
  const ready = st.shadeClassPipelines.get(key)
  return ready && ready.pipelines.length === SHADE_TILE_BUCKETS ? ready.pipelines : null
}

/** Snapshot of per-class tiled pipeline compile timings (ms) recorded on `st`, or `null` until one set completes. */
export function classCompileMsSnapshot(st: MarchState): ShadeClassCompileMs | null {
  if (!st.shadeClassCompileByVariant || st.shadeClassCompileByVariant.size === 0) return null
  const key = st.lastClassCompileKey || [...st.shadeClassCompileByVariant.keys()].at(-1) || ''
  const latest = st.shadeClassCompileByVariant.get(key)
  if (!latest) return null
  const byVariant: Record<string, ShadeClassCompileRecord> = {}
  for (const [k, rec] of st.shadeClassCompileByVariant) {
    byVariant[k] = { buckets: [...rec.buckets] as unknown as readonly [number, number, number, number, number, number], total: rec.total, wall: rec.wall }
  }
  return {
    key,
    buckets: [...latest.buckets] as unknown as readonly [number, number, number, number, number, number],
    total: latest.total,
    wall: latest.wall,
    byVariant,
  }
}

async function shadingAs(st: MarchState, mod: GPUShaderModule, s: ShadeVariant, upgrade = false): Promise<CompiledShade> {
  const pipeline = await createRenderPipelineAsync(st.device, shadeDesc(st, mod, s), { warmPhase: upgrade ? 'upgrade' : 'boot', heavy: true })
  return { ...s, key: shadeKeyOf(s), pipeline }
}

export function shading(st: MarchState, mod: GPUShaderModule, defer: boolean, useGtao: boolean, useSplitRefl: boolean, skipPlain = false, night = false) {
  return Promise.all([
    defer ? null : shadingAs(st, mod, shadeVariant(st, { mirrors: true, useGtao, useSplitRefl, night })),
    skipPlain ? null : shadingAs(st, mod, shadeVariant(st, { mirrors: false, useGtao })),
  ])
}

export function installShadePair(st: MarchState, mirrors: CompiledShade | null, plain: CompiledShade | null) {
  st.shadePipelines.clear()
  st.shadeClassPipelines.clear()
  st.initMirrors = mirrors
  st.initPlain = plain
  if (mirrors) st.shadePipelines.set(mirrors.key, mirrors)
  if (plain) st.shadePipelines.set(plain.key, plain)
}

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

/**
 * Whether the half G-buffer is `cs_refl_classify`'s to write (#2646), not the `march-half-gbuf` render pass's. Phase 6 GI
 * binds its depth as a depth texture, which only the render pass draws.
 */
export function surfaceAsked(st: MarchState): boolean {
  return st.csSurfaceHalfGbuf && !st.extPhase6Gi?.isActive && !st.self?.ablate?.has(CS_SURFACE_GBUF_OFF)
}

/** Whether `cs_refl_classify` emits 16x16 disjoint shade-class tile lists and `drawIndirect` args (#2646, slice S5). */
export function tileListsWanted(st: MarchState): boolean {
  return st.tileListsOn && !st.self?.ablate?.has(TILE_LISTS_OFF)
}

/** Whether GI or ReSTIR is on or expected: the only readers of the half G-buffer. */
export function wantsHalfGbuf(st: MarchState): boolean {
  return Boolean(st.giOn || st.restirExpected || st.eagerGi || st.eagerRestir || st.extGi || st.extRestir || st.extPhase6Gi?.isActive)
}

/** What can write this frame's half G-buffer: the pass asked for, or the other while that one compiles. Null: neither yet. */
export function halfGbufMaker(st: MarchState): 'surface' | 'raster' | null {
  const surface = st.reflClassifyPipe ? 'surface' : null
  const raster = st.halfGbufPipeline ? 'raster' : null
  if (st.extPhase6Gi?.isActive) return raster
  return surfaceAsked(st) ? surface ?? raster : raster ?? surface
}

/** Compiles whichever pass writes the half G-buffer, and only that one. */
export function ensureHalfGbuf(st: MarchState) {
  if (surfaceAsked(st)) void ensureSurface(st)
  else ensureRasterHalfGbuf(st)
}

/** Compiles `cs_refl_classify` and `cs_shade_tile_spans`, shared by the half G-buffer, reflections, and tiled shading. */
export function ensureSurface(st: MarchState): Promise<void> {
  if (!st.hasCompute || st.behind || (st.reflClassifyPipe && st.tileSpansPipe)) return Promise.resolve()
  if (st.surfaceLoading) return st.surfaceLoading
  const gen = st.reshadeGen
  const loading = ensureReflMod(st)
    .then(async (mod): Promise<[GPUComputePipeline | null, GPUComputePipeline | null]> => (mod && gen === st.reshadeGen
      ? Promise.all([
          st.reflClassifyPipe ? Promise.resolve(st.reflClassifyPipe) : makeReflClassifyPipeline(st, mod),
          st.tileSpansPipe ? Promise.resolve(st.tileSpansPipe) : makeTileSpansPipeline(st, mod),
        ])
      : [null, null]))
    .then(
      ([cls, spans]) => {
        if (gen !== st.reshadeGen) return
        if (cls && !st.reflClassifyPipe) st.reflClassifyPipe = cls
        if (spans && !st.tileSpansPipe) st.tileSpansPipe = spans
      },
      (error: unknown) => { console.error('The march-refl-classify pipeline could not be compiled', error) },
    ).then(() => {
      // GI and ReSTIR do not go dark over it: the render pass writes the same targets.
      if (!st.reflClassifyPipe && gen === st.reshadeGen && !st.marchDestroyed && wantsHalfGbuf(st)) ensureRasterHalfGbuf(st)
    }).finally(() => { st.surfaceLoading = null })
  st.surfaceLoading = loading
  return loading
}

function ensureRasterHalfGbuf(st: MarchState) {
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
    const [, trDay, den, envDay] = await Promise.all([
      ensureSurface(st),
      st.reflTraceDayPipe ? Promise.resolve(st.reflTraceDayPipe) : makeReflTracePipeline(st, mod, false),
      st.reflDenoisePipe ? Promise.resolve(st.reflDenoisePipe) : makeReflDenoisePipeline(st, mod),
      st.envProbeDayPipe ? Promise.resolve(st.envProbeDayPipe) : makeEnvProbePipeline(st, mod, false),
    ])
    if (gen !== st.reshadeGen) {
      if (probe && probe !== st.envProbe) probe.destroy()
      return
    }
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
        warmShade(st, { mirrors: st.warmMirrors, useGi: true })
      }
    },
    (error: unknown) => { st.voxelizerFailed = true; console.error('WorldVoxelizer lazy init failed', error); void noteLazyFailure('GI voxelizer', error) },
  ).finally(() => { st.voxelizerLoading = null })
}

/** The far walls' pipeline, made once for each module: every set of sparse stages waits for it. */
async function visWalls(st: MarchState, mod: GPUShaderModule | null): Promise<GPUComputePipeline | null> {
  if (st.visWallsOf !== mod) {
    st.visWallsOf = mod
    st.visWallsMade = makeVisWallsPipeline(st, mod)
  }
  const made = await st.visWallsMade
  if (st.visWallsOf === mod) st.visWallsPipeline = made
  return made
}

/** The near L0 refinement pipeline, made once for each module: every set of sparse stages waits for it (#2855). */
async function visNear(st: MarchState, mod: GPUShaderModule | null): Promise<GPUComputePipeline | null> {
  if (st.visNearOf !== mod) {
    st.visNearOf = mod
    st.visNearMade = makeVisNearPipeline(st, mod)
  }
  const made = await st.visNearMade
  if (st.visNearOf === mod) st.visNearPipeline = made
  return made
}

export function warmSparseVis(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp: boolean = false) {
  if (st.marchDestroyed || !st.hasCompute || !st.visModNow || !st.sparseVisOn || isUnder) return
  const k = visKeyOf(st, mirrors, far, isUnder, foliageWarp)
  if (st.sparsePipelines.has(k)) return
  const mod = st.visModNow
  st.sparsePipelines.warm(k, 'march-vis sparse', async () => {
    const [coarse, flat, edge, panes, walls, near] = await Promise.all([
      makeVisCoarsePipeline(st, mod, mirrors, far, isUnder, foliageWarp),
      makeVisFlatPipeline(st, mod, mirrors, far, isUnder, foliageWarp),
      makeVisEdgePipeline(st, mod, mirrors, far, isUnder, foliageWarp),
      makeVisPanesPipeline(st, mod, mirrors, far, isUnder, foliageWarp),
      visWalls(st, mod),
      visNear(st, mod),
    ])
    return coarse && flat && edge && (walls || !st.farWallsEnabled) && (near || !st.nearLaterEnabled)
      ? [coarse, flat, edge, panes ?? edge] as const : null
  })
}

export function warmVis(st: MarchState, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false) {
  if (st.marchDestroyed || !st.hasCompute || !st.visModNow) return
  if (isUnder && (mirrors || far || foliageWarp)) return
  if (!isUnder) warmSparseVis(st, mirrors, far, false, foliageWarp)
  const k = visKeyOf(st, mirrors, far, isUnder, foliageWarp)
  st.visPipelines.warm(k, 'march-vis', () => makeVisPipeline(st, st.visModNow, mirrors, far, isUnder, foliageWarp))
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

// Immediate and paced startup share one list. Each slice reads the active
// settings when it runs, even if the player changed tiers since scheduling.
const litByNight = (st: MarchState) => (Number.isFinite(st.day) ? lightsNow(st) : 0) > 0 || (st.screen?.up ?? 0) > 0 || (st.localLights?.count ?? 0) > 0

/**
 * Whether the loader may go before this variant is made (`takesUpgrades`). By day the boot march stands in for all of
 * them. By night one variant must be there: the lamps, without bounce or ReSTIR, which `cachedFallback` draws for the
 * rest. Its occlusion is compiled in where every night's is (`occludesEveryNight`).
 */
export function shadeCanWait(st: MarchState, s: ShadeVariant): boolean {
  const boot = s.mirrors ? st.initMirrors : st.initPlain
  if (!takesUpgrades(st.device) || !boot || s.isUnder || s.readback || s.useStudioPodium || s.format !== st.format) return false
  const night = litByNight(st)
  return s.night !== night || !night || s.occ !== occludesEveryNight(st) || s.useGi || s.useRestir
}

export function warmActiveShadeVariants(st: MarchState, slice: 'all' | 'current' | 'lighting' | 'alternate' = 'all') {
  if (st.marchDestroyed || st.behind || st.podiumBoot) return
  const base = { mirrors: st.warmMirrors, useGtao: st.gtaoWanted && st.hasCompute }
  const wantGi = !st.fastShadeOn && (st.giOn || Boolean(st.extGi && st.voxelizer))
  const wantRestir = !st.fastShadeOn && Boolean(st.extRestir || st.restirExpected)
  const nightNow = litByNight(st)
  const warm = (night: boolean) => {
    const active = { ...base, night, useCluster: night && preferClusteredLights(st) }
    const occ = night && expectLocalOcc(st)
    if (slice !== 'lighting') warmShade(st, { ...active, occ })
    // Night with zero local lights skips local occlusion and ReSTIR (#1796). It also stands in for the rest (`shadeCanWait`).
    if (occ && slice !== 'lighting' && (slice !== 'current' || takesUpgrades(st.device))) warmShade(st, active)
    if (slice === 'current') return
    if (wantGi && (slice !== 'alternate' || night)) {
      warmShade(st, { ...active, useGi: true })
      if (occ && slice !== 'lighting') warmShade(st, { ...active, occ, useGi: true })
    }
    if (night && wantRestir) warmShade(st, { ...active, occ: wantGi, useGi: wantGi, useRestir: true })
  }
  if (slice !== 'alternate') warm(nightNow)
  if (slice === 'alternate' || slice === 'all') warm(!nightNow)
  // Upgrade-only tiled class pipelines (WS1 S7a, #2646): strictly behind takesUpgrades(), capped to the active
  // on-screen variant and its day/night neighbour (<= 2 variants, <= 10 pipelines), +0 boot / +0 loader pipelines.
  if (st.fastShadeOn) {
    st.shadeClassPipelines?.clear()
  } else if (takesUpgrades(st.device)) {
    const classWantGi = st.giOn
    const classWantRestir = st.restirExpected
    const includeNeighbour = slice === 'all' || slice === 'alternate'
    const shouldQueueActive = includeNeighbour || slice === 'lighting' || (slice === 'current' && !classWantGi && !classWantRestir)
    if (shouldQueueActive) {
      const activeCluster = nightNow && preferClusteredLights(st)
      const activeRestir = nightNow && classWantRestir && activeCluster
      const activeTarget = shadeVariant(st, {
        ...base,
        night: nightNow,
        useCluster: activeCluster,
        occ: nightNow ? (activeRestir ? classWantGi : expectLocalOcc(st)) : false,
        useGi: classWantGi,
        useRestir: activeRestir,
        useSplitRefl: defaultSplitRefl(st, base.mirrors),
      })
      warmClassPipelines(st, activeTarget, includeNeighbour)
    }
  }
}

// While the loader attaches clustered lights and ReSTIR, a frame, sun change or far-map
// update can request a temporary night pipeline. Each cost 50–64 s on cold integrated graphics.
// Filter only speculative warmups. A required draw still goes through requireShade.
export function transientNightWarmup(st: MarchState, cluster: boolean, occ: boolean, restir: boolean): boolean {
  if (!st.deferNonCritical || isLoaderDismissed(st.device)) return false
  return (!cluster && preferClusteredLights(st)) || (occ && !restir && (st.restirExpected || !!st.extRestir))
}

export function warmVariant(st: MarchState, s: ShadeVariant, upgrade = false) {
  if (st.marchDestroyed || (s.night && !s.isUnder && !s.readback && transientNightWarmup(st, s.useCluster, s.occ && !occludesEveryNight(st), s.useRestir))) return
  queueShade(st, s, upgrade)
}

function queueShade(st: MarchState, s: ShadeVariant, upgrade: boolean) {
  st.shadePipelines.warm(shadeKeyOf(s), 'march-shade', () => shadingAs(st, st.shadeModNow, s, upgrade), upgrade)
}

// High-quality local lights still occlude when ReSTIR has no active clusters.
// GI dispatch is independent, so both draws are required even on a ReSTIR boot
// (#2017). Bypass the speculative filter only for these loader requests.
export function warmNightClusterFallback(st: MarchState, useGi: boolean) {
  if (st.marchDestroyed || st.under || st.podiumBoot || st.fastShadeOn || !st.giOn
      || !defaultSplitRefl(st, st.warmMirrors) || !preferClusteredLights(st)) return
  const s = shadeVariant(st, {
    mirrors: true, night: true, occ: true, useCluster: true, useSplitRefl: true,
    useGtao: defaultUseGtao(st), useGi,
  })
  queueShade(st, s, shadeCanWait(st, s))
}

export function warmShade(st: MarchState, r: ShadeRequest) {
  const s = shadeVariant(st, {
    isUnder: st.under,
    useGtao: defaultUseGtao(st),
    useSplitRefl: defaultSplitRefl(st, r.mirrors),
    ...r,
  })
  warmVariant(st, s, shadeCanWait(st, s))
}

export function requireShade(st: MarchState, s: ShadeVariant): CompiledShade {
  const key = shadeKeyOf(s)
  const ready = st.shadePipelines.get(key)
  if (ready) return ready
  mark(SHADER_COMPILE)
  const pipeline = createRenderPipeline(st.device, shadeDesc(st, st.shadeModNow, s), { warmPhase: 'boot', allowSync: true })
  const compiled = { ...s, key, pipeline }
  st.shadePipelines.set(key, compiled)
  return compiled
}

export function createLayouts(st: MarchState): void {
  st.sunMaps = new SunMaps(st.device, st.world.levels.length, [0.52, 0.62, 0.59])
  st.maps = !st.podiumBoot
  st.globals = st.device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.looks = st.device.createBuffer({ size: EDITS_AT + EDITS * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  st.device.queue.writeBuffer(st.looks, 0, palette())
  st.device.queue.writeBuffer(st.looks, 256 * 16, materials())

  st.F = GPUShaderStage.FRAGMENT
  const C = GPUShaderStage.COMPUTE
  const V = GPUShaderStage.VERTEX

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
  // The columns whose leaves a look from the eye passes (tree-veil.ts, #2647): the 1 x 1 of nothing until a view has trees up.
  const TREE_VEIL: GPUBindGroupLayoutEntry = { binding: 10, visibility: C, texture: { sampleType: 'uint' } }
  st.visLayout1 = st.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      TREE_VEIL,
    ],
  })
  st.visLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visLayout1] })

  // (The coarse and the edge stage also leave pixels to later passes, 11/15: `cs_vis_walls` reads 12 and writes 13; `cs_vis_near` reads 14 and writes 11.)
  const LATER: GPUBindGroupLayoutEntry = { binding: 11, visibility: C, buffer: { type: 'storage' } }
  const NEAR_RW: GPUBindGroupLayoutEntry = { binding: 15, visibility: C, buffer: { type: 'storage' } }
  st.visCoarseLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-coarse-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      TREE_VEIL,
      LATER,
      NEAR_RW,
    ],
  })
  st.visCoarseLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visCoarseLayout1] })
  st.visWallsLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-walls-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 12, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 13, visibility: C, buffer: { type: 'storage' } },
    ],
  })
  st.visWallsLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visWallsLayout1] })
  st.visNearLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-near-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      LATER,
      { binding: 14, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  st.visNearLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.visLayout0, st.visNearLayout1] })

  st.visFlatLayout1 = st.device.createBindGroupLayout({
    label: 'march-vis-flat-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      TREE_VEIL,
      { binding: 4, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 5, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
      { binding: 7, visibility: C, buffer: { type: 'storage' } },
      LATER,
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
      TREE_VEIL,
      LATER,
      { binding: 8, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: C, buffer: { type: 'read-only-storage' } },
      NEAR_RW,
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
      { binding: 0, visibility: st.F | V, buffer: {} },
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
      { binding: 11, visibility: V, buffer: { type: 'read-only-storage' } },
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
      // Four storage textures, the baseline a stage may bind: `reflRawOut` is cleared by the march instead (#2646).
      { binding: 17, visibility: C, storageTexture: { access: 'write-only', format: VIS_NORMAL_FORMAT } },
      { binding: 18, visibility: C, storageTexture: { access: 'write-only', format: HALF_VEL_FORMAT } },
      { binding: 19, visibility: C, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' } },
      { binding: 20, visibility: C, storageTexture: { access: 'write-only', format: HALF_DEPTH_FLOAT_FORMAT } },
      // 16x16 disjoint shade-class indirect args (80 B), scanline-coalesced span lists, and linear tile-bucket grid (#2646, S5/S7b).
      // Total storage buffers across groups 0..1: 2 (world pool/top) + 5 (refl + tile args/lists/grid) = 7 <= 8 core limit.
      { binding: 28, visibility: C, buffer: { type: 'storage' } },
      { binding: 29, visibility: C, buffer: { type: 'storage' } },
      { binding: 30, visibility: C, buffer: { type: 'storage' } },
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
  // Fragment totals across groups 0..3: 16 sampled textures, 8 read-only storage buffers, 11 uniform buffers (12 with probe=true) — all within WebGPU core minimums.
  // Vertex stage binds 1 uniform (`g` @group(0) @binding(0)) and 1 read-only storage buffer (`shadeTileLists` @group(0) @binding(11),
  // #2646 S7a; 4-byte dummy bound when inactive) so the monolith (`vs`) and all 5 tiled class pipelines (`vsTile`) share one layout with +0 fragment bindings.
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
  const initUseGtao = st.hasCompute && st.gtaoWanted && !st.behind
  const bootGtaoPass = initUseGtao && (!st.deferNonCritical || st.eagerGtao)
  const bootGi = st.hasCompute && st.giOn && !st.behind && (!st.deferNonCritical || st.eagerGi)
  const bootSparseVis = st.sparseVisInit && !st.deferNonCritical
  const bootSplitRefl = st.hasCompute && !st.behind && st.splitReflOn && !st.deferNonCritical
  const bootBeam = st.hasCompute && BEAM_ON && !st.podiumBoot && !st.deferNonCritical
  // One of the two is made at boot. `cs_refl_classify` is split reflections' too, so with those it adds no pipeline.
  const bootGbuf = st.hasCompute && !st.behind && (!st.deferNonCritical || st.eagerGi || st.eagerRestir)
  const bootHalfGbuf = bootGbuf && !surfaceAsked(st)
  const bootSurface = bootGbuf && surfaceAsked(st) && wantsHalfGbuf(st)
  const bootPodium = st.hasCompute && st.podiumBoot
  const bootSunCompute = st.hasCompute && SUN_COMPUTE_ON && !st.podiumBoot
  const bootSunRender = !bootSunCompute && !st.podiumBoot
  const initUseSplitRefl = defaultSplitRefl(st, true)

  // A night opening waits for the variant with the lamps (`shadeCanWait`), as slow to make as the boot one: made beside it, not
  // after it (#2591). Nothing here waits for it.
  const lampsAhead = st.eagerNight && !st.oneForm && st.bootMirrorsOnly && !st.isPhone && !st.fastShadeOn && opensOnStandIns(st.device)
  let lamps: { key: string; made: Promise<CompiledShade> } | null = null

  // Start each pipeline concurrently with `getCompilationInfo()` (`withShader`) inside one Promise.all so
  // critical passes never stall on a serial IPC round-trip before Dawn/Metal begins compiling.
  const __marcher1 = await Promise.all([
    withShader(st.device, 'march-shade', shadeCode(st.world, shadeDepsFor(st, st.canF16), st.canF16, false, st.canGroundTrails), async (mod) => {
      if (lampsAhead) {
        const s = shadeVariant(st, { mirrors: true, night: true, occ: !!st.giOn, useCluster: st.hasCompute, useGtao: initUseGtao, useSplitRefl: initUseSplitRefl })
        lamps = { key: shadeKeyOf(s), made: shadingAs(st, mod, s) }
        // (Its failure is told by the variant's entry below.)
        lamps.made.catch(() => {})
      }
      const [[mirrorsPipe, plainPipe], under] = await Promise.all([
        shading(st, mod, !st.bootMirrors, initUseGtao, initUseSplitRefl, st.bootMirrorsOnly, st.oneForm && st.eagerNight),
        dive ? shadingAs(st, mod, shadeVariant(st, { mirrors: false, isUnder: true })).catch(diveFailed) : null,
      ])
      return { mod, mirrorsPipe, plainPipe, under }
    }),
    bootSunRender ? withShader(st.device, 'march-sun', sunCode(st.world, st.traceDeps), (mod) => sunning(st, mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootBeam ? withShader(st.device, 'march-beam', beamCode(st.world, st.traceDeps, st.behind), (mod) => makeBeamPipeline(st, mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    bootPodium ? withShader(st.device, 'march-vis-podium', visPodiumCode(st.traceDeps), (mod) => makeVisPodiumPipeline(st, mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    st.hasCompute
      ? withShader(st.device, 'march-vis', visCode(st.world, st.traceDeps, st.behind), async (mod) => {
          const [plain, mirrors, under, coarsePlain, flatPlain, edgePlain, panesPlain, coarseMirrors, flatMirrors, edgeMirrors, panesMirrors] = await Promise.all([
            st.oneForm ? null : makeVisPipeline(st, mod, false, false, false),
            st.bootMirrors ? makeVisPipeline(st, mod, true, st.oneForm, false) : Promise.resolve(null),
            dive ? makeVisPipeline(st, mod, false, false, true).catch(diveFailed) : null,
            bootSparseVis ? makeVisCoarsePipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisFlatPipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisEdgePipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisPanesPipeline(st, mod, false, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisCoarsePipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisFlatPipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisEdgePipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && st.bootMirrors ? makeVisPanesPipeline(st, mod, true, false, false) : Promise.resolve(null),
            bootSparseVis ? visWalls(st, mod) : Promise.resolve(null),
            bootSparseVis ? visNear(st, mod) : Promise.resolve(null),
          ])
          return { mod, plain, mirrors, under, coarsePlain, flatPlain, edgePlain, panesPlain, coarseMirrors, flatMirrors, edgeMirrors, panesMirrors }
        })
      : Promise.resolve({ mod: null, plain: null, mirrors: null, under: null, coarsePlain: null, flatPlain: null, edgePlain: null, panesPlain: null, coarseMirrors: null, flatMirrors: null, edgeMirrors: null, panesMirrors: null }),
    bootHalfGbuf ? withShader(st.device, 'march-half-gbuf', halfGbufCode(st.traceDeps), (mod) => makeHalfGbufPipeline(st, mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootSplitRefl || bootSurface
      ? withShader(st.device, 'march-refl', reflCode(st.world, st.reflDeps, st.canF16), async (mod) => {
          if (!bootSplitRefl) {
            const [cls, spans] = await Promise.all([makeReflClassifyPipeline(st, mod), makeTileSpansPipeline(st, mod)])
            return { mod, cls, spans, trDay: null, trNight: null, den: null, envDay: null, envNight: null }
          }
          const [cls, spans, trDay, trNight, den, envDay, envNight] = await Promise.all([
            makeReflClassifyPipeline(st, mod),
            makeTileSpansPipeline(st, mod),
            makeReflTracePipeline(st, mod, false),
            st.eagerNight ? makeReflTracePipeline(st, mod, true) : Promise.resolve(null),
            makeReflDenoisePipeline(st, mod),
            makeEnvProbePipeline(st, mod, false),
            st.eagerNight ? makeEnvProbePipeline(st, mod, true) : Promise.resolve(null),
          ])
          return { mod, cls, spans, trDay, trNight, den, envDay, envNight }
        })
      : Promise.resolve({ mod: null, cls: null, spans: null, trDay: null, trNight: null, den: null, envDay: null, envNight: null }),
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
  installShadePair(st, shadeInit.mirrorsPipe, shadeInit.plainPipe)
  const ahead = lamps as { key: string; made: Promise<CompiledShade> } | null
  if (ahead) st.shadePipelines.warm(ahead.key, 'march-shade', () => ahead.made)
  const plainKey = visKeyOf(st, false, false, false)
  const mirrorsKey = visKeyOf(st, true, st.oneForm, false)
  if (visInit.plain) st.visPipelines.set(plainKey, visInit.plain)
  if (visInit.mirrors) st.visPipelines.set(mirrorsKey, visInit.mirrors)
  if (visInit.coarsePlain && visInit.flatPlain && visInit.edgePlain) {
    st.sparsePipelines.set(plainKey, [visInit.coarsePlain, visInit.flatPlain, visInit.edgePlain, visInit.panesPlain ?? visInit.edgePlain])
  }
  if (visInit.coarseMirrors && visInit.flatMirrors && visInit.edgeMirrors) {
    st.sparsePipelines.set(mirrorsKey, [visInit.coarseMirrors, visInit.flatMirrors, visInit.edgeMirrors, visInit.panesMirrors ?? visInit.edgeMirrors])
  }

  st.reshadeGen = 0
  st.secondaryWarmStarted = !st.deferNonCritical || st.oneForm
  if (st.oneForm) st.deferMirrors = false
  st.shadeModNow = shadeInit.mod
  st.visModNow = visInit.mod
  st.reflModNow = reflInit.mod
  st.beamPipeline = initBeam
  st.visPodiumPipeline = initVisPodium
  st.sunPipeline = initSun
  st.halfGbufPipeline = initHalfGbuf
  st.reflClassifyPipe = reflInit.cls
  st.tileSpansPipe = reflInit.spans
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
