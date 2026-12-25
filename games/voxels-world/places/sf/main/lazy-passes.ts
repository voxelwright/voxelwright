// The lazy secondary GPU passes (#83, #1684): what asks for each, how it is built, installed and disposed. Every one
// goes through `lazy-owner.ts`, so a creation that resolves after its setting changed, was switched off or the pipelines
// were destroyed is disposed, and the latest request is what gets installed.
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import { GROUND_TRAIL_HIGH_DIM, GROUND_TRAIL_LOW_DIM } from '../../../../../engine/page/ground-trails.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import { environmentEffects, qualitySpecFor, type QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { RestirDIOptions } from '../../../../../engine/page/restir.ts'
import type { VoxelGIOptions } from '../../../../../engine/page/gi.ts'
import type { DynamicShadowOptions } from '../../../../../engine/page/dynamic-shadows.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import { createLazyOwner, type LazyOwner, type LazySpec, type LazyTrace } from './lazy-owner.ts'
import type { WarmupContext } from './pipeline-warmup.ts'
import type { PipelinesController, PipelinesDeps } from './pipelines.ts'

/** The modules each pass is built from, fetched when the pass is first wanted. */
export const PASS_MODULES = {
  space: () => import('../../../../../engine/page/space.ts'),
  eggSky: () => import('../../../../../engine/page/eggs-sky.ts'),
  catenary: () => import('../../../../../engine/page/catenary-wires.ts'),
  groundTrails: () => import('../../../../../engine/page/ground-trails.ts'),
  brickSurface: () => import('../../../../../engine/page/brick-surface.ts'),
  windField: () => import('../../../../../engine/page/wind-field.ts'),
  clothBanners: () => import('../../../../../engine/page/cloth-banners.ts'),
  ambientAir: () => import('../../../../../engine/page/ambient-air.ts'),
  drivingVfx: () => import('../../../../../engine/page/driving-vfx.ts'),
  racingRibbon: () => import('../../../../../engine/page/racing/racing-line.ts'),
  spanGlow: () => import('../../../../../engine/page/span-glow.ts'),
  spanFog: () => import('../../../../../engine/page/span-fog.ts'),
  particles: () => import('../../../../../engine/page/gpu-particles.ts'),
  water: () => import('../../../../../engine/page/water.ts'),
  smokeGrid: () => import('../../../../../engine/page/smoke-grid.ts'),
  sdfSculpt: () => import('../../../../../engine/page/sdf-sculpt.ts'),
  skyLut: () => import('../../../../../engine/page/sky-lut.ts'),
  taa: () => import('../../../../../engine/page/taa.ts'),
  dynShadows: () => import('../../../../../engine/page/dynamic-shadows.ts'),
  gi: () => import('../../../../../engine/page/gi.ts'),
  froxelFog: () => import('../../../../../engine/page/froxel-fog.ts'),
  volClouds: () => import('../../../../../engine/page/volumetric-clouds.ts'),
  restir: () => import('../../../../../engine/page/restir.ts'),
}

type Size2 = readonly [number, number]
type Dims3 = readonly [number, number, number]

export interface LazyPassesContext {
  readonly deps: PipelinesDeps
  readonly march: Marcher
  /** The controller the passes are installed on; read once it exists. */
  readonly ctrl: () => PipelinesController
  readonly destroyed: () => boolean
  readonly wanted: WarmupContext['wanted']
  /** This place has overhead wires. */
  readonly wires: boolean
  readonly taaPrepared: boolean
  readonly isWebKitUa: boolean
  readonly dynShadowOptions: DynamicShadowOptions | undefined
  readonly giOptions: (maxSize: Size2) => VoxelGIOptions
  readonly restirOptions: (maxSize: Size2) => RestirDIOptions
  readonly currentHalfSize: () => [number, number]
  readonly resetTaa: () => void
  readonly resetGi: () => void
  readonly resetRestir: () => void
  /** Stand-ins for the pass modules, for headless checks. */
  readonly modules?: typeof PASS_MODULES
}

interface Disposable { destroy?(): void }

export interface SpanOverlayWarmupOptions {
  readonly bayOn: boolean
  readonly stageWorkbench: boolean
  readonly podiumActive: boolean
  readonly hasCompute: boolean
  readonly phone: boolean
  readonly tier: QualityTier
  readonly shaderWarmEnabled: boolean
  readonly ensureSpanGlow: () => Promise<void>
  readonly ensureSpanFog: () => Promise<void>
}

/**
 * Prewarms the bridge lamp glow and Golden Gate fog overlays (`warmPhase: 'first5m'`) behind the loader
 * so dusk/night lamp activation or fog arrival never compiles pipelines mid-play (#2646).
 */
export function warmSpanOverlays(opts: SpanOverlayWarmupOptions): Promise<void> {
  if (!opts.bayOn || opts.stageWorkbench || opts.podiumActive || !opts.shaderWarmEnabled) {
    return Promise.resolve()
  }
  const jobs: Promise<void>[] = [opts.ensureSpanGlow()]
  if (opts.hasCompute && !opts.phone && opts.tier !== 'min') {
    jobs.push(opts.ensureSpanFog())
  }
  return Promise.allSettled(jobs).then(() => undefined)
}

/**
 * Builds with the options as they are now, and tells the result if they changed while it was building (the car
 * renderer: a tier change only warms a renderer that already exists).
 */
export async function buildWithLatestOptions<O extends object, R extends { warmMode?(options: O): unknown; destroy?(): void }>(
  options: () => O,
  create: (asked: O) => Promise<R>,
  stopped?: () => boolean,
): Promise<R> {
  const asked = options()
  const built = await create(asked)
  if (stopped?.()) {
    built.destroy?.()
    throw new Error('pipeline controller destroyed')
  }
  const now = options()
  if ((Object.keys(now) as (keyof O)[]).some((key) => now[key] !== asked[key])) void built.warmMode?.(now)
  return built
}

export function createLazyPasses(context: LazyPassesContext) {
  const { deps, march, ctrl, destroyed } = context
  const { gpu, phone, query, canvas, hasCompute, stageWorkbench, initMax, renderMax } = deps
  const { device } = gpu
  const modules = context.modules ?? PASS_MODULES
  const tierSpec = () => qualitySpecFor(deps.getActiveTier(), phone)
  const owners: LazyOwner[] = []
  /** The passes a settings change waits for before it reports itself applied. */
  const settling: LazyOwner[] = []
  const own = <C, R>(name: string, spec: LazySpec<C, R>, settles = false): LazyOwner => {
    const owner = createLazyOwner(name, spec, destroyed, deps.getLost)
    owners.push(owner)
    if (settles) settling.push(owner)
    return owner
  }

  /** A pass with nothing to choose: wanted while `can`, until it is installed. `latch` gives up after one failure. */
  const once = <R extends Disposable>(
    name: string,
    pass: {
      can: () => boolean
      present: () => unknown
      create: () => Promise<R>
      install: (resource: R) => void
      failed?: () => void
      latch?: boolean
      settles?: boolean
    },
  ): (() => Promise<void>) => {
    let gaveUp = false
    const owner = own<true, R>(name, {
      wanted: () => (!gaveUp && pass.can() ? true : null),
      installed: () => (pass.present() ? true : null),
      create: pass.create,
      install: pass.install,
      dispose: (resource) => resource.destroy?.(),
      failed: (e) => {
        gaveUp = pass.latch === true
        console.warn(`${name} lazy init failed:`, e)
        pass.failed?.()
      },
    }, pass.settles)
    return owner.ensure
  }

  const ensurePlanet = once('space', {
    can: () => true,
    present: () => ctrl().planet,
    create: () => modules.space().then(({ space }) => space(device, gpu.sceneFormat)),
    install: (p) => { ctrl().planet = p },
  })
  const ensureSkyEggs = once('eggSky', {
    can: () => true,
    present: () => ctrl().skyEggs,
    create: () => modules.eggSky().then(({ eggSky }) => eggSky(device, gpu.sceneFormat, march)),
    install: (p) => { ctrl().skyEggs = p },
  })
  const ensureCatenaryWires = once<CatenaryWires>('catenaryWires', {
    can: () => context.wires,
    present: () => ctrl().catenaryWires,
    create: () => modules.catenary().then(({ createCatenaryWires }) => createCatenaryWires(device, gpu.sceneFormat, { shadowResolution: phone ? 512 : 1024 })),
    install: (p) => { ctrl().catenaryWires = p; march.setExternalPasses({ catenaryWires: p }) },
    failed: () => { ctrl().catenaryEnabled = false },
  })

  // The trail size and brick preset follow the tier asked for while the pass is pending; an installed one is kept.
  const effects = () => environmentEffects(tierSpec(), deps.getActiveFeatures().fastShade, query, phone, context.wanted)
  let groundTrailsFailed = false
  const groundTrails = own('groundTrails', {
    wanted: () => {
      const level = effects().groundTrails
      return groundTrailsFailed || level === 'off' ? null : level === 'low' ? GROUND_TRAIL_LOW_DIM : GROUND_TRAIL_HIGH_DIM
    },
    installed: () => ctrl().groundTrails?.dim ?? null,
    keeps: () => true,
    create: (dim: number) => modules.groundTrails().then(({ createGroundTrails }) => createGroundTrails(device, { dim })),
    install: (pass) => { ctrl().groundTrails = pass; march.setExternalPasses({ groundTrails: pass }) },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { groundTrailsFailed = true; console.warn('groundTrails lazy init failed:', e) },
  }, true)
  let brickSurfaceFailed = false
  const brickSurface = own('brickSurface', {
    wanted: () => {
      const level = effects().brickSurface
      return brickSurfaceFailed || level === 'off' ? null : level
    },
    installed: () => ctrl().brickSurface?.preset ?? null,
    keeps: () => true,
    create: (preset: 'low' | 'high') => modules.brickSurface().then(({ createBrickSurface }) => createBrickSurface(device, { preset })),
    install: (pass) => {
      ctrl().brickSurface = pass
      march.setExternalPasses({ brickSurface: pass })
    },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { brickSurfaceFailed = true; console.warn('brickSurface lazy init failed:', e) },
  }, true)

  const ensureWindField = once('windField', {
    can: () => effects().windField,
    latch: true,
    settles: true,
    present: () => ctrl().windField,
    create: () => modules.windField().then(({ createWindField }) => createWindField(device)),
    install: (pass) => { ctrl().windField = pass; march.setExternalPasses({ windField: pass }) },
  })
  const ensureClothBanners = once('clothBanners', {
    can: () => effects().clothBanners,
    latch: true,
    settles: true,
    present: () => ctrl().clothBanners,
    create: () => modules.clothBanners().then(({ createClothBanners }) => createClothBanners(device, gpu.sceneFormat)),
    install: (pass) => { ctrl().clothBanners = pass },
  })
  const ensureAmbientAir = once('ambientAir', {
    can: () => effects().ambientAir,
    latch: true,
    settles: true,
    present: () => ctrl().ambientAir,
    create: () => modules.ambientAir().then(({ createAmbientAir }) => createAmbientAir(device, gpu.sceneFormat)),
    install: (p) => { ctrl().ambientAir = p },
  })
  const ensureDrivingVfx = once('drivingVfx', {
    can: () => !stageWorkbench,
    latch: true,
    present: () => ctrl().drivingVfx,
    create: () => modules.drivingVfx().then(({ createDrivingVfx }) => createDrivingVfx(device, gpu.sceneFormat)),
    install: (p) => { ctrl().drivingVfx = p },
  })
  const ensureRacingRibbon = once('racingRibbon', {
    can: () => !stageWorkbench,
    latch: true,
    present: () => ctrl().racingRibbon,
    create: () => modules.racingRibbon().then(({ createRacingRibbon }) => createRacingRibbon(device, gpu.sceneFormat)),
    install: (p) => { ctrl().racingRibbon = p },
  })
  const ensureSpanGlow = once('spanGlow', {
    can: () => !stageWorkbench,
    latch: true,
    present: () => ctrl().spanGlow,
    create: () => modules.spanGlow().then(({ spanGlow }) => spanGlow(device, gpu.sceneFormat)),
    install: (p) => { ctrl().spanGlow = p },
  })
  const ensureSpanFog = once('spanFog', {
    can: () => !stageWorkbench && hasCompute && !phone && deps.getActiveTier() !== 'min',
    latch: true,
    settles: true,
    present: () => ctrl().spanFog,
    create: () => modules.spanFog().then(({ spanFog }) => spanFog(device, gpu.sceneFormat)),
    install: (p) => { ctrl().spanFog = p },
  })
  const particles = (capacity: number, maxSpawnsPerFrame: number, shardCapacity = 0) => () =>
    modules.particles().then(({ createGpuParticles }) => createGpuParticles(device, { capacity, maxSpawnsPerFrame, shardCapacity, colorFormat: gpu.sceneFormat, reactiveTarget: true }))
  const ensureRoosterParticles = once('roosterParticles', {
    can: () => !stageWorkbench && hasCompute,
    latch: true,
    present: () => ctrl().roosterParticles,
    create: particles(phone ? 1024 : 4096, phone ? 256 : 512),
    install: (p) => { ctrl().roosterParticles = p },
  })
  const ensureShallowWaterWakes = once('shallowWaterWakes', {
    can: () => !stageWorkbench && hasCompute && !phone && query.get('quality') !== 'min' && query.get('wakes') !== '0',
    present: () => ctrl().shallowWaterWakes,
    create: () => modules.water().then(({ createShallowWaterWakes }) => createShallowWaterWakes(device, { colorFormat: gpu.sceneFormat, enabled: !phone })),
    install: (p) => { ctrl().shallowWaterWakes = p },
  })
  const ensureDebrisParticles = once('debrisParticles', {
    can: () => !stageWorkbench && hasCompute && query.get('debris_gpu') !== '0',
    present: () => ctrl().debrisParticles,
    create: particles(phone ? 2048 : 16384, phone ? 512 : 4096, phone ? 1024 : 8192),
    install: (p) => { ctrl().debrisParticles = p },
  })
  const ensureGpuSmokeGrid = once('gpuSmokeGrid', {
    can: () => !stageWorkbench && hasCompute && !phone && query.get('quality') !== 'min' && query.get('smokegrid') !== '0',
    present: () => ctrl().gpuSmokeGrid,
    create: () => modules.smokeGrid().then(({ createGpuSmokeGrid }) => createGpuSmokeGrid(device, { colorFormat: gpu.sceneFormat, enabled: !phone })),
    install: (p) => { ctrl().gpuSmokeGrid = p },
  })
  const ensureGpuSdfSculpt = once('gpuSdfSculpt', {
    can: () => !stageWorkbench && hasCompute,
    present: () => ctrl().gpuSdfSculpt,
    create: () => modules.sdfSculpt().then(({ createGpuSdfSculpt }) => createGpuSdfSculpt(device, { colorFormat: gpu.sceneFormat, enabled: true })),
    install: (p) => { ctrl().gpuSdfSculpt = p },
  })
  const ensureSkyLut = once('skyLut', {
    settles: true,
    can: () => ctrl().skyLutEnabled && hasCompute,
    present: () => ctrl().skyLut,
    create: () => modules.skyLut().then(({ createSkyLut }) => createSkyLut(device)),
    install: (pass) => { ctrl().skyLut = pass; march.setExternalPasses({ skyLut: pass }) },
    failed: () => { ctrl().skyLutEnabled = false },
  })
  // (The clustered lights belong to the marcher, which owns their buffers: there is nothing here to install.)
  const clusterLights = own('clusterLights', {
    wanted: () => (ctrl().clusterLightsEnabled && hasCompute ? true : null),
    installed: () => (march.localLights.clustered ? true : null),
    create: () => march.localLights.initClustered(),
    install: () => {},
    dispose: () => {},
    failed: (e) => {
      console.warn('clusterLights lazy init failed:', e)
      ctrl().clusterLightsEnabled = false
      march.setClusterExpected?.(false)
    },
  }, true)

  // ── TAA: its mode is the latest one chosen, read when the pass arrives (not the one that asked for it) ──
  let taaFailed = false
  const upscaleMode = (): UpscaleMode => deps.getUpscaleMode?.() ?? ctrl().pendingUpscaleMode
  const taa = own('taa', {
    wanted: () => (!taaFailed && hasCompute && upscaleMode() !== 'off' ? tierSpec().taaMeta && !deps.getActiveFeatures().fastShade : null),
    installed: () => ctrl().taaPass?.stats().depthHistory ?? null,
    keeps: () => true,
    create: (depthHistory: boolean) => {
      const targetSize: [number, number] = [Math.max(initMax[0], canvas.width || 1280), Math.max(initMax[1], canvas.height || 720)]
      return modules.taa().then(({ createTaa }) => createTaa(device, targetSize, { depthHistory, prepared: context.taaPrepared }))
    },
    install: (pass) => {
      const c = ctrl()
      c.taaPass = pass
      march.setExternalPasses({ taa: pass })
      c.upscaleMode = c.pendingUpscaleMode = upscaleMode()
      c.taaEnabled = c.upscaleMode !== 'off'
      deps.onUpscaleReady?.(c.upscaleMode, c.taaEnabled)
      context.resetTaa()
    },
    dispose: (pass) => pass.destroy(),
    failed: (e) => {
      console.warn('taa lazy init failed:', e)
      taaFailed = true
      ctrl().upscaleMode = 'off'
      ctrl().taaEnabled = false
      deps.onTaaFailed?.()
    },
  }, true)
  const ensureTaa = (want: UpscaleMode): Promise<void> => {
    if (destroyed()) return Promise.resolve()
    ctrl().pendingUpscaleMode = want
    return taa.ensure()
  }

  // ── Sized passes: the size asked for is the caller's, or the active tier's as it is when the pass arrives ──
  const tierShadowSize = (): number => tierSpec().dynShadowSize
  let shadowSize = tierShadowSize
  const dynShadows = own('dynShadows', {
    wanted: () => (ctrl().dynShadowsEnabled ? shadowSize() : null),
    installed: () => (ctrl().dynShadows ? ctrl().dynShadowsSize : null),
    create: (size: number) => modules.dynShadows().then(({ createDynamicShadows }) => createDynamicShadows(device, size, context.dynShadowOptions)),
    install: (pass, size) => {
      const c = ctrl()
      const prev = c.dynShadows
      c.dynShadows = pass
      c.dynShadowsSize = size
      march.setExternalPasses({ dynShadows: pass })
      prev?.destroy()
    },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { console.warn('dynShadows lazy init failed:', e); ctrl().dynShadowsEnabled = false },
  }, true)
  const ensureDynShadows = (size?: number): Promise<void> => {
    shadowSize = size === undefined ? tierShadowSize : () => size
    return dynShadows.ensure()
  }

  const tierFroxelDims = (): Dims3 => tierSpec().froxelDims
  let froxelDims = tierFroxelDims
  const froxelFog = own('froxelFog', {
    wanted: () => (ctrl().froxelFogEnabled && hasCompute ? froxelDims() : null),
    installed: () => ctrl().froxelFog?.dims ?? null,
    same: (have: Dims3, want: Dims3) => have[0] === want[0] && have[1] === want[1] && have[2] === want[2],
    create: (dims) => modules.froxelFog().then(({ createFroxelFog }) => createFroxelFog(device, dims)),
    install: (pass) => {
      const c = ctrl()
      const prev = c.froxelFog
      c.froxelFog = pass
      c.froxelFogNeedsReset = true
      deps.onFroxelFogReset?.()
      march.setExternalPasses({ froxelFog: pass })
      prev?.destroy()
    },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { console.warn('froxelFog lazy init failed:', e); ctrl().froxelFogEnabled = false },
  }, true)
  const ensureFroxelFog = (dims?: Dims3): Promise<void> => {
    froxelDims = dims === undefined ? tierFroxelDims : () => dims
    return froxelFog.ensure()
  }

  // Clouds only grow: any pass at least as large as the largest size asked for will do.
  let cloudsAsked: Size2 | null = null
  let cloudsRefused: Size2 | null = null
  const covers = (have: Size2, want: Size2) => have[0] >= want[0] && have[1] >= want[1]
  const refused = (size: Size2) => cloudsRefused !== null && size[0] === cloudsRefused[0] && size[1] === cloudsRefused[1]
  const askClouds = (w: number, h: number) => {
    const max = ctrl().volCloudsMax
    // A size that was refused is not built on: the request starts from the installed one again.
    const from = cloudsAsked && !refused(cloudsAsked) ? cloudsAsked : ctrl().volClouds ? max : null
    if (!from) cloudsAsked = [w, h]
    else if (!covers(from, [w, h])) cloudsAsked = [Math.max(from[0], w), Math.max(from[1], h)]
    else cloudsAsked = from
  }
  const volClouds = own('volClouds', {
    wanted: () => (ctrl().volCloudsEnabled && hasCompute && cloudsAsked && !refused(cloudsAsked) ? cloudsAsked : null),
    installed: () => (ctrl().volClouds ? ctrl().volCloudsMax : null),
    same: covers,
    create: (size: Size2) => modules.volClouds().then(({ createVolumetricClouds }) => createVolumetricClouds(device, [size[0], size[1]])),
    install: (pass, size) => {
      const c = ctrl()
      const prev = c.volClouds
      c.volClouds = pass
      c.volCloudsMax = [size[0], size[1]]
      c.volCloudsNeedsReset = true
      march.setExternalPasses({ volClouds: pass })
      deps.onVolCloudsReset?.()
      prev?.destroy()
    },
    dispose: (pass) => pass.destroy(),
    failed: (e, size) => {
      // A failed growth keeps the smaller pass and is not asked again every frame; a failed first build turns clouds off.
      if (ctrl().volClouds) {
        cloudsRefused = size
        console.warn('volClouds resize failed:', e)
      } else {
        console.warn('volClouds lazy init failed:', e)
        ctrl().volCloudsEnabled = false
      }
    },
  }, true)
  const ensureVolClouds = (): Promise<void> => {
    if (!destroyed() && !ctrl().volClouds) {
      const scale = deps.getScale()
      askClouds(Math.max(renderMax[0], Math.round((canvas.width || 1280) * scale)), Math.max(renderMax[1], Math.round((canvas.height || 720) * scale)))
      cloudsRefused = null
    }
    return volClouds.ensure()
  }
  const ensureVolCloudsSize = (needW: number, needH: number) => {
    if (destroyed() || !ctrl().volCloudsEnabled || !hasCompute) return
    const max = ctrl().volCloudsMax
    if (needW <= max[0] && needH <= max[1]) return
    askClouds(needW, needH)
    void volClouds.ensure()
  }

  // `qualityProfileFor` owns the GI and ReSTIR defaults (#1664): the live profile already folds in tier, features,
  // phone and XR limits. The runtime override and the `?gi=0` / `?restir=0` switches are applied where the pass is made.
  const wantGi = () => {
    if (!hasCompute || deps.giParam === '0') return false
    return ctrl().giOverride ?? deps.getActiveSpec().gi
  }
  const wantRestir = () => {
    if (!hasCompute || deps.restirParam === '0' || deps.getActiveFeatures().fastShade) return false
    return ctrl().restirOverride ?? (wantGi() && deps.getActiveSpec().restir)
  }

  const gi = own('gi', {
    wanted: () => (wantGi() ? true : null),
    installed: () => (ctrl().giPass ? true : null),
    create: () => modules.gi().then(({ createVoxelGI }) => createVoxelGI(device, context.giOptions(context.currentHalfSize()))),
    install: (pass) => { ctrl().giPass = pass; march.setExternalPasses({ gi: pass }); context.resetGi() },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { console.warn('gi lazy init failed:', e) },
  }, true)
  const restir = own('restir', {
    wanted: () => (wantRestir() ? true : null),
    installed: () => (ctrl().restirPass ? true : null),
    create: () => modules.restir().then(({ createRestirDI }) => createRestirDI(device, context.restirOptions(context.currentHalfSize()))),
    install: (pass) => { ctrl().restirPass = pass; march.setExternalPasses({ restir: pass }); context.resetRestir() },
    dispose: (pass) => pass.destroy(),
    failed: (e) => { console.warn('restir lazy init failed:', e) },
  }, true)

  const traces: LazyTrace[] = []
  return {
    ensurePlanet,
    ensureSkyEggs,
    ensureCatenaryWires,
    ensureGroundTrails: groundTrails.ensure,
    ensureBrickSurface: brickSurface.ensure,
    ensureWindField,
    ensureClothBanners,
    ensureAmbientAir,
    ensureDrivingVfx,
    ensureRacingRibbon,
    ensureSpanGlow,
    ensureSpanFog,
    ensureRoosterParticles,
    ensureShallowWaterWakes,
    ensureDebrisParticles,
    ensureGpuSmokeGrid,
    ensureGpuSdfSculpt,
    ensureSkyLut,
    ensureClusterLights: clusterLights.ensure,
    ensureTaa,
    ensureDynShadows,
    ensureFroxelFog,
    ensureVolClouds,
    ensureVolCloudsSize,
    ensureGiPass: gi.ensure,
    ensureRestirPass: restir.ensure,
    taaFailed: () => taaFailed,
    pendingOpenings: (): Promise<void>[] => {
      const list: Promise<void>[] = []
      for (const owner of settling) {
        const p = owner.pending()
        if (p) list.push(p)
      }
      return list
    },
    /** What each lazy pass was asked for and what is installed, as of this call. */
    trace: (): readonly LazyTrace[] => {
      for (let i = 0; i < owners.length; i++) traces[i] = owners[i].trace()
      return traces
    },
  }
}
