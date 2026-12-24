// First-five-minutes warmup (#1610): the batched prewarm that starts with the boot downloads, its idle queue, and
// the hidden offscreen frames run before the loader goes.
import { CATENARY_WIRES_ON, FURNITURE_ON, ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import { furnitureView } from '../../../../../engine/page/street-furniture.ts'
import { postFx } from '../../../../../engine/page/glow.ts'
import { MIRRORS, SHADOWS } from '../../../../../engine/page/march.ts'
import { shouldWarmAtmosphereOptics } from '../../../../../engine/page/atmosphere-optics.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import {
  enqueueIdlePrewarm,
  isLoaderDismissed,
  runHiddenWarmupFrames,
  setPipelineRegistryMode,
  startOverlappedPrewarm,
  tierAllows,
  warmUndrawnPipelines,
  type HiddenWarmupResult,
  type HiddenWarmupOptions,
  type WarmDraw,
  type PrewarmBatchResult,
  type PrewarmTask,
} from '../../../../../engine/page/pipeline-registry.ts'
import type { WarmupContext } from './pipeline-warmup.ts'
import type { PipelinesController } from './pipelines.ts'
import type { Billows } from '../../../../../engine/page/billows.ts'

/** Prepare only the immutable pipelines. Live tools, signs and rubble may be created after dismissal.
 * Populate each slot independently so the loader's timeout still leaves all completed hooks usable. */
export function firstDrawWarmups(
  device: GPUDevice, format: GPUTextureFormat, query: URLSearchParams, hasCompute: boolean,
  overlay: GPUBuffer | undefined, billows: () => Billows | undefined,
) {
  const effects: NonNullable<HiddenWarmupOptions['effects']> = {
    billows: ctx => billows()?.warmDraw(ctx, 'billows') ?? false,
    flameTongues: ctx => billows()?.warmDraw(ctx, 'flameTongues') ?? false,
  }
  const pending: Promise<void>[] = []
  function add(name: keyof typeof effects, ready: Promise<WarmDraw>) {
    pending.push(ready.then(draw => { effects[name] = draw }, error => {
      effects[name] = () => { throw error }
    }))
  }
  add('combatTools', import('../../../../../kits/combat/combat-tools.ts').then(m => m.prepareCombatWarmDraw(device, format)))
  add('storefrontSigns', import('../../../../../engine/page/storefront-signs.ts').then(m => m.prepareStorefrontWarmDraw(device, format)))
  if (hasCompute) {
    if (overlay) add('pagedPredict', import('../../../../../engine/page/paged-predict.ts').then(m => ctx => m.GpuBrickPredictor.warmDraw(ctx, overlay)))
    if (query.get('avbd') !== '0' && typeof device.createComputePipelineAsync === 'function') {
      add('avbdRubble', import('../../../../../engine/page/avbd-rubble.ts').then(m => m.prepareAvbdWarmDraw(device, format)))
    }
    add('dynamicSbv', import('../../../../../engine/page/dynamic-sbv.ts').then(m => m.prepareDynamicSbvWarmDraw(device, format)))
  }
  return { effects, pending }
}

export function createFirst5mPrewarm(context: WarmupContext, isWebKitUa: boolean) {
  const { deps, march, blit, farModel, isStopped } = context
  const {
    gpu,
    query,
    phone,
    stageWorkbench,
    hasCompute,
    giParam,
    restirParam,
    getPodiumActive,
    earlyEye,
    earlyYaw,
    earlyPitch,
    earlyFov,
  } = deps
  const { device } = gpu
  const { groundTrailsWanted, brickSurfaceWanted, windFieldWanted, clothBannersWanted, ambientAirWanted, treeMeshWanted, fittingsWanted } = context.wanted
  const { ensureFurniture, ensureStreetTrees, ensureFittings, ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners, ensureAmbientAir, ensureDrivingVfx, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles, ensureGpuSmokeGrid, ensureSkyLut, ensureClusterLights, ensureTaa, ensureDynShadows, ensureGiPass, ensureFroxelFog, ensureVolClouds, ensureRestirPass } = context.ensure
  // Bound once, as soon as the controller exists; nothing here runs before that.
  let ctrl!: PipelinesController

  let overlappedPrewarmPromise: Promise<PrewarmBatchResult> | null = null
  let hiddenWarmupPromise: Promise<HiddenWarmupResult> | null = null
  let tier2OverlaysExpected = false
  let tier2OverlaysWarmPromise: Promise<unknown> | null = null
  let tier2OverlaysResolve: ((p: Promise<unknown>) => void) | null = null
  const tier2OverlaysReady = new Promise<Promise<unknown>>((resolve) => { tier2OverlaysResolve = resolve })

  const markTier2OverlaysExpected = () => {
    tier2OverlaysExpected = true
  }
  const setTier2OverlaysWarm = (p: Promise<unknown>) => {
    tier2OverlaysWarmPromise = p
    tier2OverlaysResolve?.(p)
    tier2OverlaysResolve = null
  }

  /**
   * Executes 2 hidden offscreen warmup frames before loader dismiss covering first-5-minute effects
   * (`boost`, `tracers`, `explosions`, `glass`, `rain`) followed by `device.queue.onSubmittedWorkDone()` (#1610).
   */
  const runHiddenWarmup = (): Promise<HiddenWarmupResult> => {
    if (hiddenWarmupPromise) return hiddenWarmupPromise
    if (stageWorkbench || query.get('shader_warm') === '0' || isStopped()) {
      hiddenWarmupPromise = Promise.resolve({
        frames: 0,
        coveredEffects: [],
        durationMs: 0,
        workDoneMs: 0,
        skipped: true,
      })
      return hiddenWarmupPromise
    }
    hiddenWarmupPromise = (async () => {
      // Wait for overlapped t=0 first-5m pipeline compilations, bounded as a whole so a slow or failing optional pass never stalls loader dismissal (#1610).
      const activeTier = deps.getActiveTier()
      const activeFeats = deps.getActiveFeatures()
      const activeSpec = deps.getActiveSpec()
      const wantOptics = hasCompute && !activeFeats.fastShade && tierAllows(activeTier, 'med')
      const wantAtmosphereOptics = shouldWarmAtmosphereOptics({
        hasCompute,
        phone,
        tier: activeTier,
        fastShade: activeFeats.fastShade,
        podiumActive: getPodiumActive(),
        gpuFluids: activeSpec.gpuFluids,
        query,
      })
      const wantGiProbe = Boolean(
        hasCompute &&
        giParam !== '0' &&
        query.get('charGi') !== '0' &&
        (ctrl.giOverride ?? activeSpec.gi) &&
        typeof device.createComputePipelineAsync === 'function',
      )
      const waitTier2Overlays = tier2OverlaysWarmPromise
        ? tier2OverlaysWarmPromise
        : tier2OverlaysExpected
          ? tier2OverlaysReady.then((p) => p)
          : Promise.resolve()
      let normalOctMod: typeof import('../../../../../engine/page/normal-oct.ts') | null = null
      let charsMod: typeof import('../../../../../kits/characters/characters.ts') | null = null
      const firstDraws = firstDrawWarmups(device, gpu.sceneFormat, query, hasCompute,
        deps.world.paged?.predictionOverlayBuffer, () => ctrl.smoke?.billows)
      const allWarmups = Promise.allSettled([
        ...firstDraws.pending,
        deps.world.paged?.whenWarm?.(),
        overlappedPrewarmPromise ?? Promise.resolve(),
        waitTier2Overlays,
        blit.warmFirst5m?.({ optics: wantOptics, atmosphereOptics: wantAtmosphereOptics, scope: true }),
        blit.warmFx(),
        ctrl.smoke?.warm?.(),
        ctrl.debris?.warm?.(),
        ctrl.roadTracks?.warm?.(),
        ctrl.falling?.warm?.(),
        ctrl.carWheels?.warm?.(),
        ctrl.folk?.warm?.(),
        ctrl.drivingVfx ? Promise.resolve() : ensureDrivingVfx(),
        treeMeshWanted && !ctrl.streetTreeView && ensureStreetTrees ? ensureStreetTrees() : Promise.resolve(),
        fittingsWanted && !ctrl.fittingsView && ensureFittings ? ensureFittings() : Promise.resolve(),
        // Made here rather than by the idle queue after the loader, so their warm draws are in the hidden frames.
        deps.recover ? Promise.resolve() : makeTierPasses(),
        hasCompute && query.get('debris_gpu') !== '0' && !ctrl.debrisParticles ? ensureDebrisParticles() : Promise.resolve(),
        import('../../../../../engine/page/normal-oct.ts').then((m) => {
          normalOctMod = m
          return m.warmNormalOctPipelines(device)
        }),
        import('../../../../../kits/characters/characters.ts').then((m) => {
          charsMod = m
          return m.warmCharacterPipelines(device, gpu.sceneFormat, {
            skinCache: !phone && query.get('charCompute') === '1',
            giProbe: wantGiProbe,
          })
        }),
      ])
      let warmupTimeoutId: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        allWarmups,
        new Promise<void>((resolve) => { warmupTimeoutId = setTimeout(resolve, 15_000) }),
      ])
      if (warmupTimeoutId !== null) clearTimeout(warmupTimeoutId)
      if (isStopped()) {
        return { frames: 0, coveredEffects: [], durationMs: 0, workDoneMs: 0, skipped: true }
      }
      const warmView = {
        eye: earlyEye,
        forward: [Math.sin(earlyYaw) * Math.cos(earlyPitch), Math.sin(earlyPitch), -Math.cos(earlyYaw) * Math.cos(earlyPitch)] as const,
        right: [Math.cos(earlyYaw), 0, Math.sin(earlyYaw)] as const,
        up: [0, 1, 0] as const,
        tanHalf: Math.tan((earlyFov * Math.PI) / 360),
      }
      const hiddenSrc = {
        texture: null as unknown as GPUTexture,
        color: null as unknown as GPUTextureView,
        size: [64, 64] as [number, number],
        allocSize: [64, 64] as [number, number],
      }
      const explosionFx = postFx()
      explosionFx.view = warmView
      explosionFx.aspect = 1
      explosionFx.shock = {
        at: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
        radius: 0.2,
        power: 0.35,
      }
      const ranOnce = {
        tracks: false,
        puffs: false,
        pieces: false,
        debrisShards: false,
        gpuParticles: false,
        sceneVel: false,
      }
      const worldRef = {
        globals: march.globals,
        sunMap: march.sun.all,
        localLights: march.localLights.buffer,
      }
      return runHiddenWarmupFrames(device, {
        sceneFormat: gpu.sceneFormat,
        displayFormat: gpu.format,
        width: 64,
        height: 64,
        frames: 2,
        isStopped,
        effects: {
          ...firstDraws.effects,
          boost: (ctx) => {
            if (!ctrl.drivingVfx) return false
            const ready = ctrl.drivingVfx.prepare({
              view: warmView,
              target: {
                color: ctx.colorView,
                depth: ctx.depthView,
                size: [ctx.width, ctx.height],
              },
              dt: 0.016,
              worldRate: 1,
              time: 0,
              day: 1,
              rain: 0,
              fog: 0,
              speedKmh: 220,
              exhausts: [{
                pos: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
                dir: [warmView.forward[0], warmView.forward[1], warmView.forward[2]],
                boost: true,
                strength: 0.8,
              }],
            })
            if (!ready) return false
            const pass = ctx.encoder.beginRenderPass({
              label: `warmup-boost-${ctx.frameIndex}`,
              colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
            })
            ctrl.drivingVfx.record(pass, false)
            pass.end()
            // With the temporal upscaler the plumes also write their reactive mask, a pipeline of their own.
            const reactive = ctx.encoder.beginRenderPass({
              label: `warmup-boost-reactive-${ctx.frameIndex}`,
              colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }, { view: ctx.reactiveView, loadOp: 'load', storeOp: 'store' }],
            })
            ctrl.drivingVfx.record(reactive, true)
            reactive.end()
            return true
          },
          tracers: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Pass time=0 so auto-exposure never consumes resetEyeNext or perturbs lastEyeTime on hidden frames (#1610).
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
              [ctx.width, ctx.height],
            )
            return true
          },
          explosions: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Exercise glow lastFx (blast shockwave + FX composite) with time=0 so eye adaptation is untouched.
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              explosionFx,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
            )
            return true
          },
          glass: (ctx) => {
            if (typeof march.renderAuxView !== 'function') return false
            // Exercise march-vis + march-shade mirrors/glass pipelines on the hidden 64x64 target without touching main history.
            march.renderAuxView(
              ctx.encoder,
              { color: ctx.colorView, depth: ctx.depthView, size: [ctx.width, ctx.height], format: gpu.sceneFormat },
              warmView,
              SHADOWS | MIRRORS,
              0,
            )
            return true
          },
          rain: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            const sharp = activeFeats.fastShade ? 0 : 0.34
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              sharp,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0.7,
            )
            return true
          },
          tracks: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.tracks
            ranOnce.tracks = Boolean(ctrl.roadTracks?.warmDraw?.(ctx.encoder, ctx))
            return ranOnce.tracks
          },
          puffs: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.puffs
            ranOnce.puffs = Boolean(ctrl.smoke?.warmDraw?.(ctx.encoder, ctx))
            return ranOnce.puffs
          },
          pieces: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.pieces
            ranOnce.pieces = Boolean(ctrl.falling?.warmDraw?.(ctx.encoder, ctx))
            return ranOnce.pieces
          },
          debrisShards: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.debrisShards
            ranOnce.debrisShards = Boolean(ctrl.debrisParticles?.shards?.warmDraw?.(ctx.encoder, ctx))
            return ranOnce.debrisShards
          },
          gpuParticles: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.gpuParticles
            const ranDebris = Boolean(ctrl.debrisParticles?.warmDraw?.(ctx.encoder, ctx))
            const ranRooster = Boolean(ctrl.roosterParticles?.warmDraw?.(ctx.encoder, ctx))
            ranOnce.gpuParticles = ranDebris || ranRooster
            return ranOnce.gpuParticles
          },
          sceneVel: (ctx) => {
            if (ctx.frameIndex > 0) return ranOnce.sceneVel
            let any = false
            const runSafely = (label: string, fn: () => boolean | undefined) => {
              try {
                if (fn()) any = true
              } catch (err) {
                console.warn(`pipeline-prewarm sceneVel "${label}" failed:`, err)
              }
            }
            runSafely('normal-oct', () => normalOctMod?.warmDrawNormalOctPipelines(device, ctx.encoder, ctx.deferDestroy))
            runSafely('catenary-wires', () => ctrl.catenaryWires?.warmDraw?.(ctx.encoder, ctx))
            runSafely('street-furniture', () => furnitureView()?.warmDraw?.(ctx.encoder, ctx, worldRef))
            runSafely('street-trees', () => ctrl.streetTreeView?.warmDraw?.(ctx.encoder, ctx, march))
            runSafely('fittings', () => ctrl.fittingsView?.warmDraw?.(ctx.encoder, ctx, march))
            runSafely('characters', () => charsMod?.warmDrawCharacterPipelines(device, ctx.encoder, gpu.sceneFormat, march, ctx))
            runSafely('wheels', () => ctrl.carWheels?.warmDraw?.(ctx.encoder, ctx))
            runSafely('people', () => ctrl.folk?.warmDraw?.(ctx.encoder, ctx))
            runSafely('far', () => farModel.warmDraw?.(ctx.encoder, ctx))
            ranOnce.sceneVel = any
            return any
          },
        },
      })
    })()
    return hiddenWarmupPromise
  }

  /** The passes a tier adds that only the idle queue or a settings change makes, each behind its own predicate. */
  const tierPassTasks = (): PrewarmTask[] => {
      const tasks: PrewarmTask[] = []
      if (windFieldWanted) {
        tasks.push({
          id: 'wind-field',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.windField && !deps.getActiveFeatures().fastShade && (query.get('wind') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureWindField() : undefined),
        })
      }
      if (groundTrailsWanted) {
        tasks.push({
          id: 'ground-trails',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.groundTrails && !deps.getActiveFeatures().fastShade && (query.get('trails') === '1' || qualitySpecFor(deps.getActiveTier(), phone).groundTrails !== 'off') ? ensureGroundTrails() : undefined),
        })
      }
      if (brickSurfaceWanted) {
        tasks.push({
          id: 'brick-surface',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.brickSurface && !deps.getActiveFeatures().fastShade && (query.get('bricksurf') === '1' || qualitySpecFor(deps.getActiveTier(), phone).brickSurface !== 'off') ? ensureBrickSurface() : undefined),
        })
      }
      if (clothBannersWanted) {
        tasks.push({
          id: 'cloth-banners',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.clothBanners && !deps.getActiveFeatures().fastShade && (query.get('banners') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureClothBanners() : undefined),
        })
      }
      if (ambientAirWanted) {
        tasks.push({
          id: 'ambient-air',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!deps.getActiveFeatures().fastShade && (query.get('ambient_air') === '1' || qualitySpecFor(deps.getActiveTier(), phone).ambientAir) ? (ctrl.ambientAir ? ctrl.ambientAir.warm() : ensureAmbientAir()) : undefined),
        })
      }
      return tasks
  }
  const makeTierPasses = (): Promise<unknown> => Promise.allSettled(tierPassTasks().map((task) => task.run()))

  let rewarming: Promise<unknown> = Promise.resolve()
  /**
   * Settings were applied (#1658): makes the passes it adds now, waits for the march's variants, then sets each
   * new pipeline once, so driving, crashing or nightfall does not pay its first use. Before the loader goes, the
   * hidden warmup frames do the same.
   */
  const rewarmPasses = (covered?: () => boolean): Promise<unknown> => {
    if (stageWorkbench || query.get('shader_warm') === '0' || !isLoaderDismissed(device)) return rewarming
    rewarming = rewarming.then(async () => {
      if (isStopped()) return
      await makeTierPasses()
      await Promise.allSettled(ctrl.pendingOpenings())
      await march.whenWarm()
      if (isStopped()) return
      await warmUndrawnPipelines(device, { isStopped, covered })
    }).catch((error) => { console.warn('pipeline re-warm after a tier change failed', error) })
    return rewarming
  }

  const startBootPrewarm = () => {
    // Overlapped t=0 batched `Promise.all` prewarm for active-tier `'first5m'` passes (parallel with chunk/car downloads,
    // never prewarming `'studio'`, `'lazy'`, `'idle'`, or higher-tier shaders, #1610).
    if (!stageWorkbench && query.get('shader_warm') !== '0') {
      const bootTierNow = deps.getActiveTier()
      const bootFeatsNow = deps.getActiveFeatures()
      const bootSpecNow = deps.getActiveSpec()
      const initUpscaleNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
      // Schedule lightweight boot/first5m passes BEFORE `march-secondary` so clustered lights, furniture,
      // paged compute pipelines, sky-lut, and TAA complete immediately in the open compile slot instead of
      // queueing behind monolithic `march-shade` compilation (#1796). Tier-2 overlays warm once created in tier2.ts.
      const first5mTasks: PrewarmTask[] = [
        {
          id: 'paged-world',
          warmPhase: 'boot',
          minTier: 'min',
          run: () => deps.world.paged?.whenWarm?.(),
        },
        {
          id: 'far-secondary',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => farModel.warmSecondary?.(),
        },
        {
          id: 'glow-first5m',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => Promise.all([
            blit.warmFirst5m?.({
              optics: hasCompute && !bootFeatsNow.fastShade && tierAllows(bootTierNow, 'med'),
              atmosphereOptics: shouldWarmAtmosphereOptics({
                hasCompute,
                phone,
                tier: bootTierNow,
                fastShade: bootFeatsNow.fastShade,
                podiumActive: getPodiumActive(),
                gpuFluids: bootSpecNow.gpuFluids,
                query,
              }),
              scope: true,
            }),
            blit.warmFx(),
          ]),
        },
        {
          id: 'driving-vfx',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => ensureDrivingVfx(),
        },
      ]
      if (phone) first5mTasks.push({
        id: 'rewind',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => import('../../../../../engine/page/rewind.ts').then((m) => m.warmRewindPipelines(device, gpu.sceneFormat)),
      })
      if (BAY_ON && FURNITURE_ON && !furnitureView()) {
        first5mTasks.push({ id: 'furniture', warmPhase: 'first5m', minTier: 'min', run: () => ensureFurniture() })
      }
      if (treeMeshWanted && !ctrl.streetTreeView && ensureStreetTrees) {
        first5mTasks.push({ id: 'street-trees', warmPhase: 'first5m', minTier: 'min', run: () => ensureStreetTrees() })
      }
      if (fittingsWanted && !ctrl.fittingsView && ensureFittings) {
        first5mTasks.push({ id: 'fittings', warmPhase: 'first5m', minTier: 'min', run: () => ensureFittings() })
      }
      if (ctrl.clusterLightsEnabled && !march.localLights.clustered && hasCompute) {
        first5mTasks.push({ id: 'cluster-lights', warmPhase: 'first5m', minTier: 'min', run: () => ensureClusterLights() })
      }
      if (ctrl.skyLutEnabled && !ctrl.skyLut && hasCompute) {
        first5mTasks.push({ id: 'sky-lut', warmPhase: 'first5m', minTier: 'min', run: () => ensureSkyLut() })
      }
      if (initUpscaleNow !== 'off' && !ctrl.taaPass && hasCompute) {
        first5mTasks.push({ id: 'taa', warmPhase: 'first5m', minTier: 'min', run: () => ensureTaa(initUpscaleNow) })
      }
      if (ctrl.dynShadowsEnabled && !ctrl.dynShadows && !bootFeatsNow.fastShade) {
        first5mTasks.push({ id: 'dyn-shadows', warmPhase: 'first5m', minTier: 'med', run: () => ensureDynShadows() })
      }
      if (ctrl.volCloudsEnabled && !ctrl.volClouds && hasCompute && !bootFeatsNow.fastShade) {
        first5mTasks.push({ id: 'vol-clouds', warmPhase: 'first5m', minTier: 'med', run: () => ensureVolClouds() })
      }
      if (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !bootFeatsNow.fastShade && hasCompute) {
        first5mTasks.push({ id: 'froxel-fog', warmPhase: 'first5m', minTier: 'med', run: () => ensureFroxelFog() })
      }
      if (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires) {
        first5mTasks.push({ id: 'catenary-wires', warmPhase: 'first5m', minTier: 'min', run: () => ensureCatenaryWires() })
      }
      if (hasCompute) {
        first5mTasks.push(
          { id: 'rooster-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureRoosterParticles() },
          { id: 'debris-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureDebrisParticles() },
        )
        if (!phone && !bootFeatsNow.fastShade) {
          first5mTasks.push(
            { id: 'gpu-smoke-grid', warmPhase: 'first5m', minTier: 'med', run: () => ensureGpuSmokeGrid() },
            { id: 'shallow-water-wakes', warmPhase: 'first5m', minTier: 'med', run: () => ensureShallowWaterWakes() },
          )
        }
      }
      // `qualityProfileFor` owns the GI and ReSTIR defaults (#1664); the runtime override and `?gi=0` / `?restir=0` still win.
      const profileNow = deps.getActiveSpec()
      if ((ctrl.giOverride ?? profileNow.gi) && !ctrl.giPass && hasCompute && giParam !== '0') {
        first5mTasks.push({ id: 'gi', warmPhase: 'first5m', minTier: 'high', run: () => ensureGiPass() })
      }
      if ((ctrl.restirOverride ?? ((ctrl.giOverride ?? profileNow.gi) && profileNow.restir)) && !ctrl.restirPass && hasCompute && restirParam !== '0') {
        first5mTasks.push({ id: 'restir', warmPhase: 'first5m', minTier: 'high', run: () => ensureRestirPass() })
      }
      first5mTasks.push({
        id: 'march-secondary',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => { march.warmSecondary(); return march.whenWarm() },
      })
      overlappedPrewarmPromise = startOverlappedPrewarm(device, first5mTasks, {
        activeTier: bootTierNow,
        isStopped,
        maxConcurrency: isWebKitUa || deps.recover ? 2 : undefined,
      })
      if (deps.recover) {
        void overlappedPrewarmPromise.finally(() => {
          if (!isStopped()) setPipelineRegistryMode(device, 'play')
        })
      }

      // Soft background `'idle'` queue (drained at most 1 per 200 ms when CPU frame work < 10 ms in `frame-loop.ts`).
      // Each Track C idle task reuses the exact #1600 `qualitySpecFor` predicate so disabled tiers never allocate it.
      const idleTasks: PrewarmTask[] = [
        { id: 'planet', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.planet ? ensurePlanet() : undefined) },
        { id: 'sky-eggs', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.skyEggs ? ensureSkyEggs() : undefined) },
      ]
      if (!phone) {
        idleTasks.push({ id: 'glow-look', warmPhase: 'idle', minTier: 'med', run: () => blit.warmLook() })
      }
      idleTasks.push(...tierPassTasks())
      enqueueIdlePrewarm(device, idleTasks, { activeTier: bootTierNow })
    }
  }

  return {
    bind: (controller: PipelinesController) => { ctrl = controller },
    runHiddenWarmup,
    rewarmPasses,
    markTier2OverlaysExpected,
    setTier2OverlaysWarm,
    startBootPrewarm,
  }
}
