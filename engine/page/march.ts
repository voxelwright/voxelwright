// The drawer (#140, #165): split into a 1/4-res conservative cone beam pre-pass (march-trace.ts),
// a compute primary-geometry + glass visibility pass (vis0/vis1, march-trace.ts), and a deferred
// GGX Metallic/Roughness PBR shading pass (march-shade.ts) that writes linear HDR color, frag_depth,
// rg16float analytic motion vectors (prevUV - curUV), rgba16float world normals, and rgba16float panes.
import { palette } from './palette.ts'
import { DEFAULT_SKY_EXPOSURE } from './style.ts'
import type { World } from './world.ts'
import type { MarcherOptions, Marcher, TargetAux, PortalRenderTarget, Moon, Air, Beacon, NeonLight } from './march/types.ts'
import { MarchState, marchStates } from './march/state.ts'
import { DEVICE, BUDGET, BUDGETS } from './bay.ts'
import { detectQualityTier, parsePhase6GiQuery, TIER_NAMES } from './perf-mode.ts'
import { gtaoQuery, giQuery, fastShadeQuery, autotileQuery, AUTOTILE_ON, SPLIT_REFL_ASKED, CS_SURFACE_GBUF_ON, TILE_LISTS_ON, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES, PANE_LIGHT, THROUGH_NUM, PANES_FORMAT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT, SCREEN_SIZE, SUN_TILES_A_FRAME, GLOBALS_BYTES, GLOBALS_SKY_GAIN_F32, WHOLE_MOON, GLOBALS_LIGHT_SUN_F32, SHADE_EXTRA_SKY_REFLECT_F32, MAX_LEVELS, NEON_LIGHTS, SHADOWS, MIRRORS, UNDER } from './march/config.ts'
import { SHADE_TILE_ARGS_BYTES } from './march-shade/tile-lists.ts'
import { GLOBALS, HANDOVER, EDITED, GLASS, lightWgsl, AIR, NOISE, sunlitText } from './march/wgsl-lib.ts'
import { LANDMARK_LIGHT } from './march/materials.ts'
import type { Span } from './march/span.ts'
import { createLayouts, bootPipelines, visKeyOf, warmShade, ensureReflNightPipelines, warmSparseVis, ensureReflPipelines, defaultSplitRefl, warmVis, buildModules, preferClusteredLights, expectLocalOcc, warmActiveShadeVariants, ensureHalfGbuf, wantsHalfGbuf, classPipelinesReady, classCompileMsSnapshot } from './march/pipelines.ts'
import { createFrameBuffers, ensureVisTextures, createAuxCache, destroyAux, auxFor, runoffCommon, createFallbacks, makeBeamBind0, makeVisBind0, makeShadeBind0, panesView, ensureGtaoSize, releaseGtao, releaseSplitRefl, releaseRestirPacked, releaseHalfGbuf, releaseTileLists, invalidateShadeBind3, makeReflWorldBind0, ensureRunoff, releaseScreenTargets } from './march/resources.ts'
import { WALL_AT, WALL_WORDS, FAR_WALL_AT, FAR_WALL_WORDS, FAR_WALLS_ON } from './wall-surface.ts'
import { BRIDGE_AT, BRIDGE_WORDS } from './bridge-surface.ts'
import { ROAD_WATER_BYTES, createRoadRunoff } from './road-runoff.ts'
import { type VoxelBvh, createVoxelBvh } from './voxel-bvh.ts'
import { createDynamicSbvRenderer } from './dynamic-sbv.ts'
import { loadSavedLookTheme, prefersReducedMotion, saveLookTheme } from './looks.ts'
import { makeSunBind0, tendSunTiles } from './march/sun-tiles.ts'
import { colours, dullness, lightsNow, skyLight, updateFogLight, wrap2048 } from './march/globals.ts'
import { DEPTH } from '../probe/gpu.ts'
import { createPickTarget, once, pickedHit, probeShade, capturePhoto, saveMainState, restoreMainState, captureBuffers } from './march/capture.ts'
import { restirOcclusionWgsl } from './march-trace.ts'
import { warmSdfClay, createMarchDecalSystem } from './march/overlays.ts'
import { updateFroxelFog, setExternalPasses, reshade, destroyMarcher, setTreeVeil, setEnvProbeSize, warmSecondarySteps, warmSecondary, updateEnvProbe } from './march/lifecycle.ts'
import { SIDEWALK_WORDS } from './walk-field.ts'
import { ROAD_BUFFER_WORDS, ROAD_WORDS } from './road-surface.ts'
import { grid as marksGrid } from './marks.ts'
import { releaseBuffer } from './wasm.ts'
import { drawMarch } from './march/draw.ts'
export { bounded, FINE_ASKED, MAX_LEVELS, PANE_LIGHT, LIT_LETTERS, NEON_LIGHTS, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32, GLOBALS_BYTES, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32, SHADE_EXTRA_TRAIL_ORIGIN_F32, SHADE_EXTRA_TRAIL_PARAMS_F32, SHADE_EXTRA_VOL_CLOUDS_F32, SHADE_EXTRA_WIND_INFO_F32, SHADE_EXTRA_WIND_STATE_F32, SHADE_EXTRA_CLOUD_SHADOW0_F32, SHADE_EXTRA_CLOUD_SHADOW1_F32, SHADE_EXTRA_BYTES, SCREEN_SIZE, EDITS, AUTOTILE_ON, TERRACE_SUN_ON, SHADOWS, MIRRORS, HEAT, COUNT, PICK, FLAT, PLAIN, UNDER, CELLS, PANES_FORMAT, VELOCITY_FORMAT, HALF_VEL_FORMAT, VIS_NORMAL_FORMAT, SUN_TILES_A_FRAME, WHOLE_MOON, MOON_DIRECT, MOON_DIRECT_SHARE, SHADE_CLASS_OFF, TILE_LISTS_OFF } from './march/config.ts'
export { LANDMARK_LIGHT, NEON_LIGHT, LEAF_NIGHT, NIGHT_WALL, materials, PAINT, AUTOTILE } from './march/materials.ts'
export { GLOBALS, SCREEN, NOISE, FOG, sunlitText, SUNLIT, GLASS, HANDOVER, EDITED, AIR, NIGHT_LIFT, NIGHT_LIFT_FALLOFF, LIGHT } from './march/wgsl-lib.ts'
export type { View, MarcherDrawExtra, SkylineRadianceFeed, PortalRenderTarget, GlowPresentOptions, PhotoCaptureOptions, PhotoCaptureResult, AuxViewOptions, BufferCaptureOptions, WaterCausticsOptions, MarcherExternalPasses, OverlayTemporal, Marcher, MarcherOptions, Moon, Beacon, NeonLight, Air, TiledShadePipelines, ShadeClassCompileRecord, ShadeClassCompileMs } from './march/types.ts'
export { createSkyShFallback, createAuxCache } from './march/resources.ts'
/** The world's palette lives in palette.ts (#711); the marcher's callers still find it here. */
export { palette }
/** Default linear exposure multiplier applied to Sky-View & Aerial Perspective LUT radiance (#407, owned by style.ts). */
export { DEFAULT_SKY_EXPOSURE }

export async function marcher(device: GPUDevice, format: GPUTextureFormat, world: World, behind = false, deferMirrors = false, maxSize?: readonly [number, number], options?: MarcherOptions): Promise<Marcher> {
  const st = new MarchState()
  const reflDimsScratch: [number, number] = [1, 1]
  st.device = device
  st.format = format
  st.world = world
  st.behind = behind
  st.deferMirrors = deferMirrors
  st.envProbeFacesPerFrame = options?.envProbeFacesPerFrame
  st.grid = st.world.levels[0].grid
  st.hasCompute = typeof st.device.createComputePipelineAsync === 'function'
  st.canF16 = st.device.features?.has?.('shader-f16') ?? false
  // Dynamic import after march.ts module init completes avoids the water.ts -> march.ts top-level TDZ cycle.
  const waterModule = await import('./water.ts')
  st.WATER_CAUSTICS_WGSL = waterModule.WATER_CAUSTICS_WGSL
  st.waterCausticsBinding = waterModule.waterCausticsBinding
  const createWaterCausticsUniforms = waterModule.createWaterCausticsUniforms
  st.WATER_CAUSTICS_BYTES = waterModule.WATER_CAUSTICS_BYTES

  const isPhone = options?.phone ?? (DEVICE === 'phone')
  st.isPhone = isPhone
  // Standalone callers have no settings controller. Keep their device default stable across toggles.
  st.qualityTier = options?.qualityTier ?? detectQualityTier(
    isPhone ? 'phone' : TIER_NAMES.find(tier => BUDGETS[tier] === BUDGET) ?? 'desktop',
  )
  st.restirLodQuery = parsePhase6GiQuery().restirLod ?? null
  st.lastLegacyGiRan = false
  st.detailedRain = (options?.detailedRain ?? !isPhone) && !isPhone
  st.gtaoWanted = options?.gtao ?? (gtaoQuery === '1' || (gtaoQuery !== '0' && BUDGET.gtao))
  st.giOn = options?.gi ?? (giQuery === '1' || (giQuery !== '0' && BUDGET.gi))
  st.fastShadeOn = options?.fastShade ?? (fastShadeQuery === '1' || (fastShadeQuery !== '0' && BUDGET.fastShade))
  st.restirLodEnabled = !isPhone && !st.fastShadeOn && (st.restirLodQuery ?? true)
  st.autotileOn = options?.autotile ?? (autotileQuery === '1' || (autotileQuery !== '0' && AUTOTILE_ON && !st.fastShadeOn))
  st.taaMetaOn = options?.taaMeta ?? BUDGET.taaMeta
  st.sparseVisInit = options?.sparseVis ?? BUDGET.sparseVis
  st.splitReflOn = (options?.splitRefl ?? (SPLIT_REFL_ASKED && st.sparseVisInit && BUDGET.splitRefl)) && st.hasCompute && !st.behind
  st.csSurfaceHalfGbuf = Boolean(options?.csSurfaceHalfGbuf ?? CS_SURFACE_GBUF_ON) && st.hasCompute && !st.behind
  st.tileListsOn = Boolean(options?.tileLists ?? TILE_LISTS_ON) && st.hasCompute && !st.behind
  st.brickSurfaceEnabled = (options?.brickSurface ?? !isPhone) && st.hasCompute
  st.groundTrailsEnabled = (options?.groundTrails ?? !isPhone) && st.hasCompute
  st.foliageShadeEnabled = options?.foliageShade ?? !isPhone
  st.foliageWarpEnabled = (options?.foliageWarp ?? !isPhone) && st.hasCompute
  st.upperWindowEnabled = options?.upperWindow ?? true
  st.layeredAsphaltEnabled = options?.layeredAsphalt ?? !isPhone
  st.panesLaterEnabled = !isPhone
  st.nearLaterEnabled = !isPhone && Boolean(st.world.options.surveyedWalls)
  st.farWallsEnabled = (options?.farWalls ?? (!isPhone && FAR_WALLS_ON)) && Boolean(st.world.options.surveyedWalls)

  st.traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }
  st.reflDeps = {
    GLOBALS, LIGHT: lightWgsl(st.canF16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
  }

  st.deferNonCritical = Boolean(options?.deferNonCritical)
  st.bootMirrorsRequested = Boolean(options?.bootMirrors)
  st.bootMirrorsOnly = false
  st.mirrorsEnabled = options?.bootMirrors !== false
  st.clusterExpected = Boolean(options?.clusterExpected)
  st.restirExpected = Boolean(options?.restirExpected)
  st.podiumBoot = Boolean(options?.podium)
  st.eagerGtao = Boolean(options?.eagerGtao)
  st.eagerGi = Boolean(options?.eagerGi)
  st.eagerRestir = Boolean(options?.eagerRestir)
  st.eagerNight = Boolean(options?.eagerNight)
  st.inlineRefl = options?.inlineRefl ?? !isPhone
  st.oneForm = Boolean(options?.oneForm && st.hasCompute && !st.behind)
  st.requestedEnvProbeSize = options?.envProbeSize


  createLayouts(st)

  st.visExtraConstants = {
    ...(TRIES !== 16 && st.world.options.bricks ? { FINE_TRIES: TRIES } : {}),
    ...(THROUGH_NUM !== 2 ? { GLASS_THROUGH: THROUGH_NUM } : {}),
    ...(PANES !== 2 ? { GLASS_PANES: PANES } : {}),
    ...(st.world.options.surveyedWalls ? { FAR_WALLS: st.farWallsEnabled ? 1 : 0 } : {}),
  }
  st.shadeExtraConstants = {
    ...(TRIES !== 16 && st.world.options.bricks ? { FINE_TRIES: TRIES } : {}),
    ...(THROUGH_NUM !== 2 ? { GLASS_THROUGH: THROUGH_NUM } : {}),
  }
  st.reflExtraConstants = {
    ...(TRIES !== 16 && st.world.options.bricks ? { FINE_TRIES: TRIES } : {}),
  }

  st.gtaoMax = [
    Math.max(16, Math.round(maxSize?.[0] ?? 1920)),
    Math.max(16, Math.round(maxSize?.[1] ?? 1080)),
  ]


  const dive = await bootPipelines(st, Boolean(options?.warmUnderwater && st.hasCompute))
  st.lastDrawAnchor = [0, 0, 0]
  st.beamLoading = null
  st.visPodiumLoading = null
  st.sunRenderLoading = null
  st.sunUpdaterLoading = null
  st.halfGbufLoading = null
  st.surfaceLoading = null
  st.reflModLoading = null
  st.reflLoading = null
  st.reflNightLoading = null
  st.sunUpdater = st.initSunUpdater
  st.marchDestroyed = false
  st.gtaoPass = st.initGtao
  st.gtaoGrowing = null
  st.gtaoGen = 0
  st.gtaoFailed = false
  st.voxelizer = st.initVoxelizer
  st.voxelizerLoading = null
  st.voxelizerFailed = false
  st.lastGtaoRan = false
  st.lastGiRan = false
  st.lastGiCarried = false
  st.lastRestirRan = false
  st.lastReflRan = false

  // 1x1 fallbacks bound when GTAO, GI, or ReSTIR-DI are disabled or unavailable.
  st.gtaoFallbackTex = st.device.createTexture({ label: 'march-gtao-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.gtaoFallbackTex }, new Uint16Array([0x3c00, 0x7bff, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  st.gtaoFallbackView = st.gtaoFallbackTex.createView()

  // Alpha = -1.0 (0xbc00 in f16) signals "no traced reflection sample" so SPLIT_REFL=1 falls back to sky cleanly while split reflections warm (#1796).
  st.reflFallbackTex = st.device.createTexture({ label: 'march-refl-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.reflFallbackTex }, new Uint16Array([0, 0, 0, 0xbc00]), { bytesPerRow: 8 }, [1, 1])
  st.reflFallbackView = st.reflFallbackTex.createView()

  st.zeroHalfTex = st.device.createTexture({ label: 'march-moonshot-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.zeroHalfTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  st.zeroHalfView = st.zeroHalfTex.createView()
  st.zeroHalfArrayTex = st.device.createTexture({ label: 'march-restir-array-fallback', size: [1, 1, 2], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: st.zeroHalfArrayTex }, new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 2])
  st.zeroHalfArrayView = st.zeroHalfArrayTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  st.restirPackedTex = null
  st.restirPackedView = null
  st.restirPackedW = 0
  st.restirPackedH = 0

  st.sparseVisOn = st.sparseVisInit
  st.drawnShadePipelines = new WeakSet<GPURenderPipeline>()
  st.coldShadeDraws = 0
  st.coldShadePending = false
  st.coldShadeToken = 0
  st.probeShadeMod = null
  st.probeShadeLayout1 = null
  st.probeShadeLayout3 = null
  st.probeShadeLayout = null
  st.probeShadePipelines = new Map<string, GPURenderPipeline>()
  st.shadeClassCompileByVariant = new Map()
  st.lastClassCompileKey = ''

  // Background-warm the daytime GI and night mirrors variants only on eager (non-deferred) boots;
  // deferred SF boots schedule them through `warmSecondary()` / `warmClusterShade()` after clustered lights attach (#1796).
  if (st.initMirrors && !st.behind && !st.deferNonCritical) {
    const useCluster = preferClusteredLights(st)
    const wantOcc = !useCluster || st.giOn
    warmShade(st, { mirrors: true, night: true, occ: wantOcc, useGtao: st.initMirrors.useGtao, useCluster, useSplitRefl: st.initMirrors.useSplitRefl })
    if (st.giOn) warmShade(st, { mirrors: true, useGtao: st.initMirrors.useGtao, useGi: true, useSplitRefl: st.initMirrors.useSplitRefl })
  }

  // ── Persistent grow-only Visibility, Beam & Half-Res G-Buffer textures (0 reallocs across steer scale changes!) ──
  createFrameBuffers(st)






  // ── Lazy additive neon-wash pass over vis0/vis1 for marched cells (#429) ──
  // Kept out of the 1,500-line march-shade mega-shader so night/day/park frames pay zero shader cost and
  // approaching a neon sign compiles a tiny ~60-line additive pass in milliseconds instead of duplicating march-shade.
  st.neonLayout = st.device.createBindGroupLayout({
    label: 'march-neon-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  st.neonPipelineLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.neonLayout] })
  st.neonModPromise = null
  st.neonPipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  st.neonMaking = new Set<GPUTextureFormat>()
  st.neonBind = null
  // ── Lazy SDF clay sculpting preview overlay pass (#601, 0 VRAM & 0 compile until SdfSculpt is attached) ──
  st.sdfClayLayout = st.device.createBindGroupLayout({
    label: 'march-sdf-clay-bgl',
    entries: [
      { binding: 0, visibility: st.F, buffer: {} },
      { binding: 1, visibility: st.F, buffer: {} },
      { binding: 2, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: st.F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  st.sdfClayPipelineLayout = st.device.createPipelineLayout({ bindGroupLayouts: [st.sdfClayLayout] })
  st.sdfClayModPromise = null
  st.sdfClayPipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  st.sdfClayMaking = new Set<GPUTextureFormat>()
  st.sdfClayBind = null
  st.sdfClayBoundBuf = null
  ensureVisTextures(st, 1, 1)

  // Per-allocSize MRT auxiliary cache (panes + velocity + visNormal): matches exact target attachment dimensions
  // while causing 0 reallocs on dynamic resolution scaling (`steer`), since `to.allocSize` is grow-only.
  // True LRU eviction protects the live active frame's MRTs (and saved main-frame MRTs during portal/photo renders).
  const auxMax = DEVICE === 'phone' ? 2 : 4
  st.auxCache = createAuxCache<TargetAux>(
    auxMax,
    (w, h) => {
      const panes = st.device.createTexture({ label: 'march-panes', size: [w, h], format: PANES_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const velocity = st.device.createTexture({ label: 'march-velocity', size: [w, h], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const visNormal = st.device.createTexture({ label: 'march-vis-normal', size: [w, h], format: VIS_NORMAL_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      return { panes, panesView: panes.createView(), velocity, velocityView: velocity.createView(), visNormal, visNormalView: visNormal.createView() }
    },
    ((gone: TargetAux) => destroyAux(st, gone)),
  )
  st.lastAux = auxFor(st, [1, 1])
  st.auxCache.setActive(st.lastAux)
  st.glassReady = true
  st.panesWritten = new WeakSet<GPUTexture>()

  // ── Shared Buffers & Bind Groups ──
  st.screenTexture = st.device.createTexture({ label: 'window screen', size: [...SCREEN_SIZE], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT })
  st.screen = { texture: st.screenTexture, view: st.screenTexture.createView(), up: 0, moon: 0, sky: false, portal: false, rect: [0, 0, 1, 1] as [number, number, number, number] }
  const roadBufferWords = WALL_AT + WALL_WORDS + (st.farWallsEnabled ? FAR_WALL_WORDS + BRIDGE_WORDS : 0)
  st.roadBuffer = st.device.createBuffer({ label: 'road survey', size: st.world.options.surveyedWalls ? roadBufferWords * 4 : 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const noWalk = new Float32Array(4)
  st.fallbackWaterMap = st.device.createBuffer({ label: 'march-water-fallback', size: ROAD_WATER_BYTES, usage: GPUBufferUsage.UNIFORM })
  st.runoff = st.world.options.surveyedWalls && st.detailedRain && st.hasCompute && !st.behind && !st.deferNonCritical
    ? await createRoadRunoff(st.device, st.world, st.globals, st.roadBuffer, st.sunMaps.all, runoffCommon(st))
    : null
  st.runoffLoading = null
  st.runoffFailed = false
  st.pendingRunoffParked = undefined
  createFallbacks(st)
  // If clustered-lights initialization fails (e.g. unsupported compute or OOM), immediately clear the boot
  // expectation so night draws fall back cleanly to compiling the non-clustered variant instead of stalling (#1796).
  const origInitClustered = st.localLights.initClustered.bind(st.localLights)
  st.localLights.initClustered = (maxLights?: number) => origInitClustered(maxLights).catch((err: unknown) => {
    st.clusterExpected = false
    throw err
  })
  st.extGi = null
  st.extPhase6Gi = null
  st.extRestir = null
  st.extGlow = null
  st.extTaa = null
  st.extFroxelFog = null
  st.extRewind = null
  st.extVoxelBvh = null
  st.extDynamicSbv = null
  st.ownedDynamicSbv = null
  let ownedVoxelBvh: VoxelBvh | null = null
  st.extDecals = null
  st.ownedDecals = null
  st.extSdfSculpt = null
  st.photoPass = null
  st.photoScratchTex = null
  st.photoScratchDepth = null
  st.photoScratchW = 0
  st.photoScratchH = 0
  st.lookTheme = loadSavedLookTheme()
  st.motionBlurStrength = 0
  let motionBlurMaxPx = 24
  st.dofSettings = null
  let frameInterpEnabled = false
  st.reducedMotion = prefersReducedMotion()
  st.lastCameraCut = true
  st.lastView = null
  st.lastAnchor = [0, 0, 0]
  st.lastRenderW = 0
  st.lastRenderH = 0
  st.lastAllocW = 0
  st.lastAllocH = 0
  st.lastColorView = null
  st.lastDepthView = null
  st.lastTime = 0
  st.hoverWords = new Uint32Array(4)
  st.orographicFog = null
  st.skylineFeed = null
  st.waterCausticsEnabled = false
  st.waterCausticsFeed = null
  st.waterCausticsOpts = {}
  st.causticsSunColor = [1, 1, 1]
  let portalTargetsList: readonly PortalRenderTarget[] = []
  st.giSunIrrBuf = [0, 0, 0]
  st.giSkyZenithBuf = [0, 0, 0]
  st.giSkyHorizonBuf = [0, 0, 0]
  st.giSkyGroundBuf = [0, 0, 0]
  st.giSkyObj = {
    zenith: st.giSkyZenithBuf,
    horizon: st.giSkyHorizonBuf,
    ground: st.giSkyGroundBuf,
    sunGlow: 0,
  }
  st.restirJitterBuf = [0, 0]
  st.shadeBind3Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
  st.cachedClusterBg = null
  st.cachedClusterRef = null



  st.beamBind0 = makeBeamBind0(st)
  st.visBind0 = makeVisBind0(st)
  st.shadeBind0 = makeShadeBind0(st)
  st.sunBind0 = makeSunBind0(st)
  st.halfGbufBind0 = st.device.createBindGroup({
    label: 'march-half-gbuf-bg0',
    layout: st.halfGbufLayout0,
    entries: [{ binding: 0, resource: { buffer: st.globals } }, { binding: 1, resource: { buffer: st.looks } }],
  })
  st.sunTiles = Array.from({ length: SUN_TILES_A_FRAME + 1 }, () => {
    const buffer = st.device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    return { buffer, bind: st.device.createBindGroup({ layout: st.sunLayout1, entries: [{ binding: 0, resource: { buffer } }] }) }
  })

  st.block = new ArrayBuffer(GLOBALS_BYTES)
  st.f = new Float32Array(st.block)
  st.u = new Uint32Array(st.block)
  st.i32 = new Int32Array(st.block)

  st.farMap = [0, 0, 1, 0]
  st.farWedge = null
  st.farKeep = null
  st.farEdits = []
  st.lit = new Float32Array((2 + 2 * LIT_LETTERS) * 4)
  st.farBuf = new Float32Array(4)
  st.wedgeBuf = new Float32Array(8)
  st.keepBuf = new Float32Array(8)
  st.editsBuf = new Float32Array(EDITS * 8)
  st.litBuf = new Float32Array((2 + 2 * LIT_LETTERS) * 4)

  // Zero-GC previous frame camera pose for analytic motion vectors (prevViewProj relative to current anchor).
  st.hasPrevView = false
  st.prevEye = [0, 0, 0]
  st.prevFwd = [0, 0, -1]
  st.prevRight = [1, 0, 0]
  st.prevUp = [0, 1, 0]
  st.prevEyeRel = [0, 0, 0]
  st.prevCam = { eye: st.prevEyeRel, forward: st.prevFwd, right: st.prevRight, up: st.prevUp, tanHalf: 1 }
  st.prevAspect = 1

  /** Fine-cell multiplier of the octree (`1 << world.options.fine`): `View.eye` and `starts[3]` stay in 10 cm world cells and are scaled once here for the march (#397). */
  st.fineScale = 1 << (st.world.options.fine ?? 0)


  st.detail = 1
  st.day = 1
  st.direct = 1
  st.low = 0
  st.under = false
  st.rain = 0
  st.roofed = 0
  st.cloud = 0
  st.fog = 0
  st.front = 0
  /** Whether the last frame's draw had the froxels fog the picture: every `tell` until the next one says so (the sun's
   * plan and a readback write the globals too, and the last write before the submit is what the far model reads). */
  st.froxelsOwnFog = false
  st.skyGain = new Float32Array([1, 1, 0, 1])
  st.f.set(st.skyGain, GLOBALS_SKY_GAIN_F32)
  st.air = { haze: 1, clouds: 1 }
  st.beacons = []
  st.span = null
  st.neonLights = []
  st.neonGain = 1
  st.moon = WHOLE_MOON
  colours(st)

  // One pixel to ask what is under a point: rgba8unorm where a pick must be drawn (no compute), and room to read one
  // texel of both visibility textures where it is traced.
  st.pickFormat = 'rgba8unorm'
  st.pointTexture = st.device.createTexture({ size: [1, 1], format: st.pickFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  st.pointDepthTex = st.device.createTexture({ size: [1, 1], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  st.point = { color: st.pointTexture.createView(), depth: st.pointDepthTex.createView(), size: [1, 1], format: st.pickFormat }
  st.pointRead = st.device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const pickTarget = st.hasCompute ? createPickTarget(st) : null
  let picking: Promise<unknown> = Promise.resolve()



  st.self = {
    get rain() { return st.rain },
    set rain(v: number) {
      const next = Math.max(0, Math.min(1, v))
      if (Math.abs(next - st.rain) > 0.08) st.reflNeedsReset = true
      st.rain = next
      colours(st)
      if (next > 0 && st.secondaryWarmStarted && st.warmMirrors) {
        const useCluster = preferClusteredLights(st)
        const wantOcc = expectLocalOcc(st)
        warmShade(st, { mirrors: true, night: true, occ: wantOcc, useCluster })
      }
    },
    get cloud() { return st.cloud },
    set cloud(v: number) { st.cloud = Math.max(0, Math.min(1, v)); colours(st) },
    get dull() { return dullness(st) },
    get skyLight() { return skyLight(st.day, dullness(st)) },
    get fog() { return st.fog },
    set fog(v: number) { st.fog = Math.max(0, Math.min(1, v)); updateFogLight(st) },
    get front() { return st.front },
    set front(v: number) { st.front = v; updateFogLight(st) },
    setFogEye(eyeX) { updateFogLight(st, eyeX) },
    get under() { return st.under },
    set under(v: boolean) { st.under = v },
    ablate: null,
    countAsDrawn: false,
    get roofed() { return st.roofed },
    set roofed(v: number) { if (v !== st.roofed) { st.roofed = v; colours(st) } },
    get detail() { return st.detail },
    set detail(v: number) { st.detail = v },
    get day() { return st.day },
    get direct() { return st.direct },
    fineScale: st.fineScale,
    get skySh() { return st.extSkyLut?.shBuffer ?? st.skyShFallbackBuf },
    get aerialView() { return st.extSkyLut?.aerialView ?? st.skyAerialFallbackView },
    get skyView() { return st.extSkyLut?.skyView ?? st.skyViewFallbackView },
    get skyViewSampler() { return st.extSkyLut?.skyViewSampler ?? st.skyFallbackLinear },
    get moon() { return st.moon },
    set moon(m: Moon) { if (m.disc !== st.moon.disc || m.light !== st.moon.light || (m.fade ?? 1) !== (st.moon.fade ?? 1) || m.sun.some((v, i) => v !== st.moon.sun[i])) { st.moon = m; colours(st) } },
    get overlaySun(): readonly [number, number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32
      return [st.f[i], st.f[i + 1], st.f[i + 2], st.f[i + 3]]
    },
    get overlayAmbient(): readonly [number, number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32 + 4
      return [st.f[i], st.f[i + 1], st.f[i + 2], 1]
    },
    get overlayHorizon(): readonly [number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32 + 12
      return [st.f[i], st.f[i + 1], st.f[i + 2]]
    },
    get overlayHorizonSun(): readonly [number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32 + 16
      return [st.f[i], st.f[i + 1], st.f[i + 2]]
    },
    get overlayFogTint(): readonly [number, number, number] {
      const i = (144 + MAX_LEVELS * 128 + 128) / 4 + 12
      return [st.f[i], st.f[i + 1], st.f[i + 2]]
    },
    light(light, isDay, isLow, isDirect = 1) {
      // A ray exactly along an axis divides by zero in the march (reflRayAt guards its own the same way): the sun maps
      // stop inside the first cells they meet and nothing throws a shadow. So the light is kept 0.006 degrees off it.
      const away = 1e-4 * Math.hypot(light[0], light[1], light[2])
      const sun = light.map((c) => Math.abs(c) < away ? (c < 0 ? -away : away) : c) as [number, number, number]
      if (Math.abs(isDay - st.day) > 0.08 || Math.abs(isLow - st.low) > 0.08 || Math.hypot(sun[0] - st.sunMaps.s[0], sun[1] - st.sunMaps.s[1], sun[2] - st.sunMaps.s[2]) > (st.sunFollows ? 0.16 : 0.05)) {
        st.reflNeedsReset = true
      }
      if (st.sunFollows) st.sunMaps.follow(sun, st.device); else st.sunMaps.turn(sun)
      st.day = isDay; st.low = isLow; st.direct = isDirect; colours(st)
      if ((isDay < 0.35 || lightsNow(st) > 0) && st.secondaryWarmStarted && st.mirrorsEnabled) ensureReflNightPipelines(st)
      if (lightsNow(st) > 0 && st.secondaryWarmStarted) {
        const wantMirrors = st.warmMirrors
        const useCluster = preferClusteredLights(st)
        const clusterCount = st.localLights.clustered ? Math.max(st.localLights.clusterCount, st.localLights.clustered.stats().lightCount ?? 0) : 0
        const hasLocal = st.localLights.count > 0 || clusterCount > 0
        const wantOcc = !st.fastShadeOn && hasLocal && st.localLights.stats.quality === 'high'
        const wantRestir = !st.fastShadeOn && st.extRestir !== null && useCluster && clusterCount > 0
        warmShade(st, { mirrors: wantMirrors, night: true, occ: wantOcc, useCluster })
        if (!st.fastShadeOn && st.giOn && st.extGi && st.voxelizer) {
          warmShade(st, { mirrors: wantMirrors, night: true, occ: wantOcc, useCluster, useGi: true, useRestir: wantRestir })
        }
      }
    },
    get air() { return st.air },
    set air(a: Air) { st.air = a; colours(st) },
    get beacons() { return st.beacons },
    set beacons(b: readonly Beacon[]) { st.beacons = [...b].sort((p, q) => (q.night[7] > 0 ? 1 : 0) - (p.night[7] > 0 ? 1 : 0)).slice(0, 8) },
    get span() { return st.span },
    set span(b: Span | null) { st.span = b },
    get neonLights() { return st.neonLights },
    set neonLights(n: readonly NeonLight[]) { st.neonLights = n.slice(0, NEON_LIGHTS) },
    get neonGain() { return st.neonGain },
    set neonGain(v: number) { st.neonGain = Number.isFinite(v) ? Math.max(0, Math.min(3, v)) : 1 },
    screen: st.screen,
    pick(view, plain = false) {
      const next = picking.then(() => once(st, pickTarget, view, plain))
      picking = next.catch(() => {})
      return next
    },
    get glassReady() { return st.glassReady },
    get coldShadeDraws() { return st.coldShadeDraws },
    get gtaoRan() { return st.lastGtaoRan },
    get shadeDrawn(): Marcher['shadeDrawn'] {
      const drawn = st.lastDrawnShade
      return {
        key: drawn?.key ?? '', wanted: drawn?.key === st.requestedShadeKey,
        requestedKey: st.requestedShadeKey, requestedState: st.shadePipelines.status(st.requestedShadeKey),
        localLights: drawn?.night ?? false, mirrors: drawn?.mirrors ?? false,
        tiled: st.lastShadeTiled,
        lampSplit: st.lastLampSplit,
      }
    },
    get giRan() { return st.lastGiRan },
    get giCarried() { return st.lastGiCarried },
    get legacyGiRan() { return st.lastLegacyGiRan },
    get restirRan() { return st.lastRestirRan },
    get restirLodAware() { return !st.isPhone && !st.fastShadeOn && st.restirLodEnabled },
    set restirLodAware(v: boolean) { st.restirLodEnabled = !st.isPhone && Boolean(v) },
    get worldBindGroupLayout() { return st.beamLayout0 },
    get restirOcclusionWgsl() { return restirOcclusionWgsl(st.world, st.traceDeps) },
    get gtaoStats() { return st.gtaoPass?.stats() ?? null },
    get sunComputeStats() { return st.sunUpdater?.stats() ?? null },
    get sun() { return st.sunMaps },
    get looks() { return st.looks },
    get globals() { return st.globals },
    get shadeExtra() { return st.shadeExtra },
    get localLights() { return st.localLights },
    get tubeLights() { return st.tubeLights },
    get knobs() { return st.knobs },
    probeShade(encoder, to, queryBuf, worldTexView, scissor) { return probeShade(st, encoder, to, queryBuf, worldTexView, scissor) },
    panes: ((size: readonly [number, number]) => panesView(st, size)),
    dynShadowSource() {
      if (st.dynShadowSourceFor !== st.extDynShadows) {
        st.dynShadowSourceFor = st.extDynShadows
        st.dynShadowSource = {
          uniform: st.extDynShadows?.uniformBuffer ?? st.dynShadowFallbackUniform,
          view: st.extDynShadows?.shadowTextureView ?? st.dynShadowFallbackView,
          sampler: st.extDynShadows?.compareSampler ?? st.dynShadowFallbackCmp,
        }
      }
      return st.dynShadowSource!
    },
    get velocityView() { return st.lastAux.velocityView },
    velocityFor(size) { return st.lastAux.velocity.width === size[0] && st.lastAux.velocity.height === size[1] ? st.lastAux.velocityView : null },
    get visNormalView() { return st.lastAux.visNormalView },
    get surfaceAuxView() { return st.lastAux.visNormalView },
    get sparseVis() { return st.sparseVisOn },
    set sparseVis(v: boolean) {
      const next = Boolean(v) && st.hasCompute
      if (next === st.sparseVisOn) return
      st.sparseVisOn = next
      if (st.sparseVisOn && st.secondaryWarmStarted) warmSparseVis(st, st.warmMirrors, st.farMap[3] > 0, st.under)
    },
    get splitRefl() { return st.splitReflOn },
    set splitRefl(v: boolean) {
      const next = Boolean(v) && st.hasCompute && !st.behind
      if (next === st.splitReflOn) return
      st.splitReflOn = next
      st.reflNeedsReset = true
      if (!next) releaseSplitRefl(st)
      if (next && st.secondaryWarmStarted) ensureReflPipelines(st)
      // A standalone trace-mode switch needs the current light only. Compiling
      // the opposite lighting can stall the first draw of the ready variant.
      if (st.warmMirrors) warmActiveShadeVariants(st, 'current')
    },
    get csSurfaceHalfGbuf() { return st.csSurfaceHalfGbuf },
    set csSurfaceHalfGbuf(v: boolean) {
      const next = Boolean(v) && st.hasCompute && !st.behind
      if (next === st.csSurfaceHalfGbuf) return
      st.csSurfaceHalfGbuf = next
      if (wantsHalfGbuf(st)) ensureHalfGbuf(st)
    },
    get tileLists() { return st.tileListsOn },
    set tileLists(v: boolean) { st.tileListsOn = Boolean(v) && st.hasCompute && !st.behind },
    get tileListsRan() { return st.lastTileListsRan },
    get tileListsBuf() { return st.tileListsBuf },
    get tileGridBuf() { return st.tileGridBuf },
    get tileArgsBuf() { return st.tileArgsBuf },
    get tileMaxTiles() { return st.tileMaxTiles },
    get tileGrid(): readonly [number, number] { return st.tileGrid },
    async readShadeTileStats() {
      if (!st.tileArgsBuf) return null
      if (!st.tileArgsReadBuf) {
        st.tileArgsReadBuf = st.device.createBuffer({ label: 'march-shade-tile-args-read', size: SHADE_TILE_ARGS_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const grid: [number, number] = [st.tileGrid[0], st.tileGrid[1]]
      const totalTiles = grid[0] * grid[1]
      const gridBytes = totalTiles > 0 && st.tileGridBuf ? totalTiles * 4 : 0
      if (gridBytes > 0 && (!st.tileGridReadBuf || st.tileGridReadBuf.size < gridBytes)) {
        st.tileGridReadBuf?.destroy()
        st.tileGridReadBuf = st.device.createBuffer({ label: 'march-shade-tile-grid-read', size: Math.max(gridBytes, st.tileMaxTiles * 4), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const enc = st.device.createCommandEncoder({ label: 'march-shade-tile-stats-readback' })
      enc.copyBufferToBuffer(st.tileArgsBuf, 0, st.tileArgsReadBuf, 0, SHADE_TILE_ARGS_BYTES)
      if (gridBytes > 0 && st.tileGridBuf && st.tileGridReadBuf) {
        enc.copyBufferToBuffer(st.tileGridBuf, 0, st.tileGridReadBuf, 0, gridBytes)
      }
      st.device.queue.submit([enc.finish()])
      await st.tileArgsReadBuf.mapAsync(GPUMapMode.READ, 0, SHADE_TILE_ARGS_BYTES)
      const words = new Uint32Array(st.tileArgsReadBuf.getMappedRange(0, SHADE_TILE_ARGS_BYTES).slice(0))
      st.tileArgsReadBuf.unmap()
      const tileCounts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
      if (gridBytes > 0 && st.tileGridReadBuf) {
        await st.tileGridReadBuf.mapAsync(GPUMapMode.READ, 0, gridBytes)
        const gridWords = new Uint32Array(st.tileGridReadBuf.getMappedRange(0, gridBytes).slice(0))
        st.tileGridReadBuf.unmap()
        for (let i = 0; i < totalTiles; i++) {
          const b = gridWords[i]!
          tileCounts[b < 6 ? b : 0]++
        }
      }
      const counts = [words[1], words[5], words[9], words[13], words[17], words[21]] as const
      const totalSpans = counts[0] + counts[1] + counts[2] + counts[3] + counts[4] + counts[5]
      return {
        counts,
        tileCounts,
        vertexCounts: [words[0], words[4], words[8], words[12], words[16], words[20]] as const,
        totalSpans,
        totalTiles,
        grid,
        maxTiles: st.tileMaxTiles,
      }
    },
    classPipelinesReady(variantKey?: string) { return classPipelinesReady(st, variantKey) },
    get classCompileMs() { return classCompileMsSnapshot(st) },
    get liveClassVariants() { return [...st.shadeClassPipelines.keys()] },
    get halfGbufBy() { return st.halfGbufBy },
    get fastShade() { return st.fastShadeOn },
    set fastShade(v: boolean) {
      const next = Boolean(v)
      if (next === st.fastShadeOn) return
      st.fastShadeOn = next
      if (st.fastShadeOn) st.autotileOn = false
      else if (autotileQuery !== '0' && AUTOTILE_ON) st.autotileOn = true
      st.coldShadePending = false
      warmActiveShadeVariants(st)
    },
    applyQualityFlags(flags) {
      if (flags.qualityTier !== undefined) st.qualityTier = flags.qualityTier
      let shadeChanged = false
      if (flags.gtao !== undefined) {
        const next = Boolean(flags.gtao) && st.hasCompute && !st.behind
        if (next !== st.gtaoWanted) {
          st.gtaoWanted = next
          if (!next && st.isPhone) releaseGtao(st)
          shadeChanged = true
          if (next && st.secondaryWarmStarted) ensureGtaoSize(st, st.gtaoMax[0], st.gtaoMax[1])
        }
      }
      if (flags.autotile !== undefined) {
        const next = Boolean(flags.autotile)
        if (next !== st.autotileOn) { st.autotileOn = next; shadeChanged = true }
      }
      if (flags.taaMeta !== undefined) st.taaMetaOn = Boolean(flags.taaMeta)
      if (flags.sparseVis !== undefined) {
        const next = Boolean(flags.sparseVis) && st.hasCompute
        if (next !== st.sparseVisOn) {
          st.sparseVisOn = next
          if (next && st.secondaryWarmStarted) warmSparseVis(st, st.warmMirrors, st.farMap[3] > 0, st.under)
        }
      }
      if (flags.splitRefl !== undefined) {
        const next = Boolean(flags.splitRefl) && st.hasCompute && !st.behind
        if (next !== st.splitReflOn) {
          st.splitReflOn = next
          st.reflNeedsReset = true
          if (!next) releaseSplitRefl(st)
          shadeChanged = true
          if (next && st.secondaryWarmStarted && st.mirrorsEnabled) ensureReflPipelines(st)
        }
      }
      if (flags.gi !== undefined) {
        const next = Boolean(flags.gi) && st.hasCompute && !st.behind
        if (next !== st.giOn) {
          st.giOn = next
          shadeChanged = true
        }
      }
      if (flags.restir !== undefined) {
        const next = Boolean(flags.restir) && st.hasCompute && !st.behind
        if (next !== st.restirExpected) {
          st.restirExpected = next
          if (!next) releaseRestirPacked(st)
          shadeChanged = true
        }
      }
      if (!st.giOn && !st.restirExpected) releaseHalfGbuf(st)
      if (!st.splitReflOn && !st.giOn && !st.restirExpected) releaseTileLists(st)
      if (flags.mirrors !== undefined) {
        const next = Boolean(flags.mirrors) && !st.behind
        if (next !== st.mirrorsEnabled) {
          st.mirrorsEnabled = next
          if (next) st.deferMirrors = false
          shadeChanged = true
        }
      }
      if (flags.brickSurface !== undefined) {
        const next = Boolean(flags.brickSurface) && st.hasCompute
        if (next !== st.brickSurfaceEnabled) { st.brickSurfaceEnabled = next; shadeChanged = true }
      }
      if (flags.groundTrails !== undefined) {
        const next = Boolean(flags.groundTrails) && st.hasCompute
        if (next !== st.groundTrailsEnabled) { st.groundTrailsEnabled = next; shadeChanged = true }
      }
      if (flags.foliageShade !== undefined) {
        const next = Boolean(flags.foliageShade)
        if (next !== st.foliageShadeEnabled) { st.foliageShadeEnabled = next; shadeChanged = true }
      }
      if (flags.foliageWarp !== undefined) {
        const next = Boolean(flags.foliageWarp) && st.hasCompute
        if (next !== st.foliageWarpEnabled) {
          st.foliageWarpEnabled = next
          if (next && st.extWindField && !st.fastShadeOn && st.secondaryWarmStarted && !st.behind) {
            warmVis(st, st.warmMirrors, st.farMap[3] > 0, st.under, true)
          }
        }
      }
      if (flags.upperWindow !== undefined) {
        const next = Boolean(flags.upperWindow)
        if (next !== st.upperWindowEnabled) { st.upperWindowEnabled = next; shadeChanged = true }
      }
      if (flags.layeredAsphalt !== undefined) {
        const next = Boolean(flags.layeredAsphalt)
        if (next !== st.layeredAsphaltEnabled) { st.layeredAsphaltEnabled = next; shadeChanged = true }
      }
      if (flags.fastShade !== undefined) {
        const next = Boolean(flags.fastShade)
        if (next !== st.fastShadeOn) {
          st.fastShadeOn = next
          if (st.fastShadeOn) st.autotileOn = false
          else if (flags.autotile === undefined && autotileQuery !== '0' && AUTOTILE_ON) st.autotileOn = true
          shadeChanged = true
        }
      }
      if (shadeChanged) {
        st.coldShadePending = false
        warmActiveShadeVariants(st)
      }
    },
    setClusterExpected(expected) {
      st.clusterExpected = Boolean(expected) && st.hasCompute
    },
    get autotile() { return st.autotileOn },
    set autotile(v: boolean) {
      const next = Boolean(v)
      if (next === st.autotileOn) return
      st.autotileOn = next
      st.coldShadePending = false
    },
    get gtao() { return st.gtaoWanted },
    set gtao(v: boolean) {
      const next = Boolean(v) && st.hasCompute && !st.behind
      if (next === st.gtaoWanted) return
      st.gtaoWanted = next
      if (!next && st.isPhone) releaseGtao(st)
      if (next && st.secondaryWarmStarted) ensureGtaoSize(st, st.gtaoMax[0], st.gtaoMax[1])
    },
    get taaMeta() { return st.taaMetaOn },
    set taaMeta(v: boolean) { st.taaMetaOn = Boolean(v) },
    get brickSurface() { return st.brickSurfaceEnabled },
    set brickSurface(v: boolean) {
      const next = Boolean(v) && st.hasCompute
      if (next === st.brickSurfaceEnabled) return
      st.brickSurfaceEnabled = next
      st.coldShadePending = false
    },
    get groundTrails() { return st.groundTrailsEnabled },
    set groundTrails(v: boolean) {
      const next = Boolean(v) && st.hasCompute
      if (next === st.groundTrailsEnabled) return
      st.groundTrailsEnabled = next
      st.coldShadePending = false
    },
    get foliageShade() { return st.foliageShadeEnabled },
    set foliageShade(v: boolean) {
      const next = Boolean(v)
      if (next === st.foliageShadeEnabled) return
      st.foliageShadeEnabled = next
      st.coldShadePending = false
    },
    get foliageWarp() { return st.foliageWarpEnabled },
    set foliageWarp(v: boolean) {
      const next = Boolean(v) && st.hasCompute
      if (next === st.foliageWarpEnabled) return
      st.foliageWarpEnabled = next
    },
    get upperWindow() { return st.upperWindowEnabled },
    set upperWindow(v: boolean) {
      const next = Boolean(v)
      if (next === st.upperWindowEnabled) return
      st.upperWindowEnabled = next
      st.coldShadePending = false
    },
    get layeredAsphalt() { return st.layeredAsphaltEnabled },
    set layeredAsphalt(v: boolean) {
      const next = Boolean(v)
      if (next === st.layeredAsphaltEnabled) return
      st.layeredAsphaltEnabled = next
      st.coldShadePending = false
    },
    get reflRan() { return st.lastReflRan },
    get reflStats() {
      return {
        active: st.lastReflRan,
        size: [st.reflAllocW, st.reflAllocH] as readonly [number, number],
        reallocs: st.reflReallocs,
        dispatches: st.reflDispatches,
      }
    },
    async readReflWorklistStats() {
      if (!st.reflArgsBuf) return null
      if (!st.reflArgsReadBuf) {
        st.reflArgsReadBuf = st.device.createBuffer({ label: 'march-refl-args-read', size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const enc = st.device.createCommandEncoder({ label: 'march-refl-stats-readback' })
      enc.copyBufferToBuffer(st.reflArgsBuf, 0, st.reflArgsReadBuf, 0, 16)
      st.device.queue.submit([enc.finish()])
      await st.reflArgsReadBuf.mapAsync(GPUMapMode.READ, 0, 16)
      const words = new Uint32Array(st.reflArgsReadBuf.getMappedRange(0, 16).slice(0))
      st.reflArgsReadBuf.unmap()
      return { wgX: words[0], wgY: words[1], count: words[3], totalTiles: st.lastReflTiles }
    },
    async readEdgeWorklistStats() {
      if (!st.edgeArgsBuf) return null
      if (!st.edgeArgsReadBuf) {
        st.edgeArgsReadBuf = st.device.createBuffer({ label: 'march-vis-edge-args-read', size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const enc = st.device.createCommandEncoder({ label: 'march-edge-stats-readback' })
      enc.copyBufferToBuffer(st.edgeArgsBuf, 0, st.edgeArgsReadBuf, 0, 16)
      st.device.queue.submit([enc.finish()])
      await st.edgeArgsReadBuf.mapAsync(GPUMapMode.READ, 0, 16)
      const words = new Uint32Array(st.edgeArgsReadBuf.getMappedRange(0, 16).slice(0))
      st.edgeArgsReadBuf.unmap()
      return { wgX: words[0], wgY: words[1], count: words[3] }
    },
    get vis0View() { return st.vis0View },
    get vis1View() { return st.vis1View },
    get gtaoView() { return st.boundGtaoView },
    get giView() { return st.boundGiView },
    get vis0Texture() { return st.vis0Tex },
    get vis1Texture() { return st.vis1Tex },
    get reflView() { return st.lastReflRan && st.reflHistView ? st.reflHistView[st.reflPing] : null },
    get reflDims(): readonly [number, number] {
      reflDimsScratch[0] = st.prevReflW || 1
      reflDimsScratch[1] = st.prevReflH || 1
      return reflDimsScratch
    },
    get wetness() { return st.f[GLOBALS_LIGHT_SUN_F32 + 29] },
    get rainMode() { return st.shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 3] },
    get lookTheme() { return st.lookTheme },
    get motionBlur() { return st.motionBlurStrength },
    get dof() { return st.dofSettings },
    get frameInterp() { return frameInterpEnabled },
    get reducedMotion() { return st.reducedMotion },
    get cameraCut() { return st.lastCameraCut },
    setLookTheme(theme, persist = true) {
      st.lookTheme = theme
      if (persist) saveLookTheme(theme)
      if (theme !== 'natural') void st.extGlow?.warmLook()
      return st.lookTheme
    },
    setMotionBlur(strength, maxPx) {
      st.motionBlurStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0
      if (maxPx !== undefined && Number.isFinite(maxPx)) {
        motionBlurMaxPx = Math.max(4, Math.min(48, maxPx))
      }
      if (st.motionBlurStrength > 0) void st.extGlow?.warmLook()
    },
    setDof(dof) {
      st.dofSettings = dof ? { ...dof } : null
      if (st.dofSettings?.enabled) void st.extGlow?.warmLook()
    },
    setFrameInterp(enabled) {
      frameInterpEnabled = Boolean(enabled)
    },
    setReducedMotion(reduced) {
      st.reducedMotion = Boolean(reduced)
    },
    buildGlowLook(extra) {
      const renderSize = st.lastRenderW > 0 && st.lastRenderH > 0 ? [st.lastRenderW, st.lastRenderH] as const : undefined
      const allocSize = st.lastAllocW > 0 && st.lastAllocH > 0 ? [st.lastAllocW, st.lastAllocH] as const : renderSize
      const defaultBuffers = {
        vis0: st.vis0View,
        vis1: st.vis1View,
        surfaceAux: st.lastAux.visNormalView,
        velocity: st.lastAux.velocityView,
        depth: st.lastDepthView,
        ...(renderSize ? { renderSize } : {}),
        ...(allocSize ? { allocSize } : {}),
      }
      return {
        theme: extra?.theme ?? st.lookTheme,
        buffers: extra?.buffers === null ? null : { ...defaultBuffers, ...extra?.buffers },
        view: extra?.view !== undefined ? extra.view : st.lastView,
        aspect: extra?.aspect ?? (st.lastRenderH > 0 ? st.lastRenderW / st.lastRenderH : 1),
        worldAnchor: extra?.worldAnchor ?? [wrap2048(st, st.lastAnchor[0]), wrap2048(st, st.lastAnchor[1]), wrap2048(st, st.lastAnchor[2])],
        motionBlur: extra?.motionBlur ?? st.motionBlurStrength,
        motionBlurMaxPx: extra?.motionBlurMaxPx ?? motionBlurMaxPx,
        dof: extra?.dof !== undefined ? extra.dof : st.dofSettings,
        reducedMotion: extra?.reducedMotion ?? st.reducedMotion,
        cameraCut: extra?.cameraCut ?? st.lastCameraCut,
        time: extra?.time ?? st.lastTime,
        cityLamps: !st.world.options.surveyedWalls,
        ...(extra?.inkScale !== undefined ? { inkScale: extra.inkScale } : {}),
        ...(extra?.exposureEv !== undefined ? { exposureEv: extra.exposureEv } : {}),
        ...(extra?.albedoPreserveBloom !== undefined ? { albedoPreserveBloom: extra.albedoPreserveBloom } : {}),
        ...(extra?.letterbox !== undefined ? { letterbox: extra.letterbox } : {}),
      }
    },
    resolveTaa(encoder, input, timing) {
      if (!st.extTaa) return null
      return st.extTaa.resolve(encoder, {
        ...input,
        velocity: input.velocity ?? st.lastAux.velocityView,
        vis0: input.vis0 !== undefined ? input.vis0 : st.vis0View,
        vis1: input.vis1 !== undefined ? input.vis1 : st.vis1View,
        surfaceAux: input.surfaceAux !== undefined ? input.surfaceAux : st.lastAux.visNormalView,
        reset: input.reset ?? st.lastCameraCut,
      }, timing)
    },
    interpolateFrame(encoder, input, timing) {
      if (!st.extTaa || !frameInterpEnabled) return null
      const depth = input.depth ?? st.lastDepthView
      if (!depth) return null
      return st.extTaa.interpolateFrame(encoder, {
        ...input,
        velocity: input.velocity ?? st.lastAux.velocityView,
        depth,
        reset: input.reset ?? st.lastCameraCut,
      }, timing)
    },
    presentGlow(encoder, from, to, opts) {
      if (!st.extGlow) return false
      const look = opts?.look === null ? null : st.self.buildGlowLook(opts?.look ?? undefined)
      st.extGlow(
        encoder,
        from,
        to,
        opts?.rain ?? st.rain,
        opts?.time ?? st.lastTime,
        opts?.grade,
        opts?.night ?? lightsNow(st),
        opts?.tint,
        opts?.drive ?? 0,
        opts?.drift ?? 0,
        opts?.fx ?? null,
        opts?.depth !== undefined ? opts.depth : st.lastDepthView,
        opts?.portal ?? null,
        look,
        st.day,
        1,
        st.low,
      )
      return true
    },
    capturePhoto(options) { return capturePhoto(st, options) },
    async pickVis0(u, v) {
      if (!st.vis0Tex || !st.vis1Tex || st.lastRenderW <= 0 || st.lastRenderH <= 0) return null
      if (!Number.isFinite(u) || !Number.isFinite(v)) return null
      const px = Math.min(st.lastRenderW - 1, Math.max(0, Math.floor(u * st.lastRenderW)))
      const py = Math.min(st.lastRenderH - 1, Math.max(0, Math.floor(v * st.lastRenderH)))
      const { pickVis0: pickVis0FromTex } = await import('./wand.ts')
      return pickVis0FromTex(st.device, st.vis0Tex, st.vis1Tex, [px, py])
    },
    async pickDrawn(u, v) {
      const hit = await st.self.pickVis0(u, v)
      return hit && pickedHit(st, hit.kind, hit.hitT)
    },
    setHoverHighlight(hit) {
      if (hit) {
        st.hoverWords[0] = hit.cell[0]
        st.hoverWords[1] = hit.cell[1]
        st.hoverWords[2] = hit.cell[2]
        st.hoverWords[3] = hit.kind | (hit.level << 16) | (hit.faceIdx << 20) | (1 << 23)
      } else {
        st.hoverWords.fill(0)
      }
    },
    get sdfSculpt() { return st.extSdfSculpt },
    setSdfSculpt(sculpt) {
      if (st.extSdfSculpt !== sculpt) {
        st.extSdfSculpt = sculpt
        st.sdfClayBind = null
        st.sdfClayBoundBuf = null
      }
      if (sculpt) warmSdfClay(st, st.format)
    },
    get decalSystem() { return st.extDecals ?? st.ownedDecals },
    async ensureDecalSystem(capacity) {
      const existing = st.extDecals ?? st.ownedDecals
      if (existing) return existing
      st.ownedDecals = await createMarchDecalSystem(st, capacity)
      return st.ownedDecals
    },
    setDecalSystem(system) {
      st.extDecals = system
    },
    async stampDecal(input) {
      const sys = await st.self.ensureDecalSystem()
      return sys.add(input)
    },
    get timeBubbles() { return st.extRewind },
    setTimeBubbles(rewind) {
      st.extRewind = rewind
    },
    get froxelFog() { return st.extFroxelFog },
    get orographicFog() { return st.orographicFog },
    pushFogWake(wake) {
      return st.extFroxelFog ? st.extFroxelFog.pushWake(wake) : -1
    },
    setOrographicFog(params) {
      st.orographicFog = params ? { ...params } : null
    },
    updateFroxelFog(encoder, params) { return updateFroxelFog(st, encoder, params) },
    get voxelBvh() { return st.extVoxelBvh ?? ownedVoxelBvh },
    get voxelBvhBindGroup() { return (st.extVoxelBvh ?? ownedVoxelBvh)?.bindGroup ?? null },
    initVoxelBvh(options) {
      const existing = st.extVoxelBvh ?? ownedVoxelBvh
      if (existing) return existing
      ownedVoxelBvh = createVoxelBvh(st.device, options)
      return ownedVoxelBvh
    },
    setVoxelBvh(bvh) {
      st.extVoxelBvh = bvh
    },
    get dynamicSbv() { return st.extDynamicSbv ?? st.ownedDynamicSbv },
    async ensureDynamicSbv(opts) {
      if (st.marchDestroyed) return null
      const existing = st.extDynamicSbv ?? st.ownedDynamicSbv
      if (existing) {
        await existing.warm()
        return existing
      }
      const created = createDynamicSbvRenderer(st.device, {
        format: st.format,
        constrained: isPhone,
        ...opts,
      })
      st.ownedDynamicSbv = created
      await created.warm()
      return created
    },
    setDynamicSbv(sbv) {
      st.extDynamicSbv = sbv
    },
    get voxelizer() { return st.voxelizer },
    setSkylineRadiance(feed) {
      st.skylineFeed = feed
      if (feed && st.localLights.clustered) {
        st.localLights.clustered.updateVideoGobo(feed.radiance)
      }
    },
    syncSkylineLights(feed) {
      const active = feed !== undefined ? feed : st.skylineFeed
      if (!active || !st.localLights.clustered) return 0
      return st.localLights.clustered.addSkylineVideoLights(active.radiance, active.placement, active.gain)
    },
    setTreeVeil(veil) { return setTreeVeil(st, veil) },
    get waterCausticsEnabled() { return st.waterCausticsEnabled },
    setWaterCaustics(opts) {
      if (opts === null || opts === false) {
        st.waterCausticsEnabled = false
        return
      }
      if (opts === true) {
        st.waterCausticsEnabled = true
      } else {
        st.waterCausticsOpts = { ...st.waterCausticsOpts, ...opts }
        st.waterCausticsEnabled = opts.enabled ?? true
      }
      if (st.waterCausticsEnabled && !st.waterCausticsFeed) {
        st.waterCausticsFeed = createWaterCausticsUniforms(st.device)
        invalidateShadeBind3(st)
      }
      if (st.waterCausticsEnabled && !st.behind) {
        const wantNightNow = lightsNow(st) > 0 || st.screen.up > 0 || st.localLights.count > 0
        warmShade(st, { mirrors: st.warmMirrors, night: wantNightNow, useCaustics: true })
      }
    },
    get portalTargets() { return portalTargetsList },
    setPortalTargets(targets) {
      portalTargetsList = targets ? [...targets] : []
    },
    renderAuxView(encoder, to, view, flags = SHADOWS | MIRRORS, time = st.lastTime, options) {
      const saved = saveMainState(st)
      try {
        st.self.draw(encoder, to, view, flags, time, undefined, options?.only, options?.clip, {
          ...options?.extra,
          resetHistory: true,
          preserveHistory: true,
        })
      } finally {
        restoreMainState(st, saved)
      }
    },
    captureBuffers(options) { return captureBuffers(st, options) },
    get maps() { return st.maps },
    set maps(v: boolean) { st.maps = v },
    get liveSun() { return st.liveSun },
    set liveSun(v: boolean) { st.liveSun = v },
    get sunFollows() { return st.sunFollows },
    set sunFollows(v: boolean) { st.sunFollows = v },
    setExternalPasses(ext) { return setExternalPasses(st, ext) },
    notifyWorldEdit(box) {
      const cx = (box[0] + box[3]) * 0.5
      const cy = (box[1] + box[4]) * 0.5
      const cz = (box[2] + box[5]) * 0.5
      const radius = Math.max(4, Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]) * 0.5)
      if (st.pendingEditRegions.length >= 4) st.pendingEditRegions.shift()
      st.pendingEditRegions.push({ centerWorld: [cx, cy, cz], radiusCells: radius, age: 0 })
      if (st.extPhase6Gi?.isActive) st.extPhase6Gi.notifyEdit([cx, cy, cz], radius)
    },
    notifySectorReady(editBox) {
      if (st.extPhase6Gi?.isActive) st.extPhase6Gi.markDirty()
      if (editBox) st.self.notifyWorldEdit?.(editBox)
    },
    tend(encoder, rawView, ready, most, timing) { return tendSunTiles(st, encoder, rawView, ready, most, timing) },
    rebind() {
      st.beamBind0 = makeBeamBind0(st)
      st.visBind0 = makeVisBind0(st)
      st.shadeBind0 = makeShadeBind0(st)
      st.sunBind0 = makeSunBind0(st)
      if (st.reflWorldBind0) st.reflWorldBind0 = makeReflWorldBind0(st)
      st.runoff?.rebind()
      st.voxelizer?.rebind()
    },
    roadWeather(parked, detailed) {
      const prev = st.detailedRain
      st.detailedRain = detailed && !isPhone
      st.pendingRunoffParked = parked
      if (st.runoff) st.runoff.parked = parked
      if (st.detailedRain && !prev && st.secondaryWarmStarted) ensureRunoff(st)
    },
    roadField(knots, walk) {
      if (st.world.options.surveyedWalls) {
        st.device.queue.writeBuffer(st.roadBuffer, 0, knots)
        const packet = walk && walk.length <= SIDEWALK_WORDS ? walk : noWalk
        // Publish the same generation on both passes, including an empty
        // index when leaving the survey. Wall records start after this slot.
        st.device.queue.writeBuffer(st.roadBuffer, ROAD_BUFFER_WORDS * 4, packet)
        const tail = st.marksBuffer.size - SIDEWALK_WORDS * 4
        if (tail >= 32) st.device.queue.writeBuffer(st.marksBuffer, tail, packet)
        // A rolled-back core with only the two survey planes has no detail flag.
        if (knots.length === ROAD_WORDS) st.device.queue.writeBuffer(st.roadBuffer, ROAD_WORDS * 4, new Uint32Array(1))
      }
    },
    wallField(planes) {
      if (st.world.options.surveyedWalls && planes.length <= WALL_WORDS) st.device.queue.writeBuffer(st.roadBuffer, WALL_AT * 4, planes)
    },
    farWallField(planes) {
      if (!st.world.options.surveyedWalls || !st.farWallsEnabled || planes.length > FAR_WALL_WORDS) return
      // (A field with no plane in it, its bins and nothing after them, is told as none: the passes for far walls are then left out.)
      st.farWallsTold = planes[2] > 0 && planes[3] < planes.length
      st.device.queue.writeBuffer(st.roadBuffer, FAR_WALL_AT * 4, st.farWallsTold ? planes : new Float32Array(4))
    },
    bridgeField(data) {
      if (!st.world.options.surveyedWalls || !st.farWallsEnabled || data.length > BRIDGE_WORDS) return
      st.bridgesTold = data[2] > 0
      st.device.queue.writeBuffer(st.roadBuffer, BRIDGE_AT * 4, data)
    },
    marks(bytes, onFinish) {
      const words = marksGrid(bytes, onFinish, !st.isPhone)
      if (!words) return -1
      const count = words.length > 8 ? words[7] : 0
      st.marksBuffer.destroy()
      st.marksBuffer = st.device.createBuffer({ label: 'marks', size: words.byteLength + SIDEWALK_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      st.device.queue.writeBuffer(st.marksBuffer, 0, words)
      releaseBuffer(words.buffer)
      st.shadeBind0 = makeShadeBind0(st)
      return count
    },
    letters(data) { st.lit = data ?? new Float32Array((2 + 2 * LIT_LETTERS) * 4) },
    get lights() { return lightsNow(st) },
    farCover(corner, size, reach, held, wedge = null, keep = null, edits = []) {
      st.farMap = [corner[0] * size, corner[1] * size, size, reach]
      st.farWedge = wedge
      st.farKeep = keep
      st.farEdits = edits
      st.device.queue.writeBuffer(st.looks, 256 * 16 + 16 * 32 + 16, held.subarray(0, 128))
      if (reach > 0 && st.secondaryWarmStarted) {
        const wantMirrors = st.warmMirrors
        if (!wantMirrors || !st.bootMirrorsOnly) warmVis(st, false, true, st.under)
        if (wantMirrors) warmVis(st, true, true, st.under)
        const hasLocal = st.localLights.count > 0
        const wantNight = lightsNow(st) > 0 || st.screen.up > 0 || hasLocal
        const useCluster = wantNight && preferClusteredLights(st)
        const wantOcc = wantNight && hasLocal && st.localLights.stats.quality === 'high'
        warmShade(st, { mirrors: wantMirrors, night: wantNight, occ: wantOcc, useCluster })
      }
    },
    async checkShaders(change, changeTrace) { await buildModules(st, change, changeTrace, { all: true }) },
    reshade(change, changeTrace) { return reshade(st, change, changeTrace) },
    draw(encoder, to, rawView, flags, time, timing, only, starts, extra) { return drawMarch(st, encoder, to, rawView, flags, time, timing, only, starts, extra) },
    renderGraphStats() { return st.marchGraph.stats() },
    releaseScreenTargets() { return releaseScreenTargets(st) },
    destroy() { destroyMarcher(st); pickTarget?.destroy() },
    get envProbeStats() { return (st.pendingEnvProbe ?? st.envProbe)?.stats ?? null },
    // Also re-reads the night sky and fill (#1117): `engine.style.setSky` calls this after a change.
    invalidateEnvProbe() { colours(st); st.envProbe?.invalidate(); st.pendingEnvProbe?.invalidate() },
    setEnvProbeSize(size) { return setEnvProbeSize(st, size) },
    async whenWarm() {
      for (;;) {
        const pending = [
          ...st.shadePipelines.pending(),
          ...st.visPipelines.pending(),
          ...st.sparsePipelines.pending(),
          ...(st.beamLoading ? [st.beamLoading] : []),
          ...(st.visPodiumLoading ? [st.visPodiumLoading] : []),
          ...(st.halfGbufLoading ? [st.halfGbufLoading] : []),
          ...(st.surfaceLoading ? [st.surfaceLoading] : []),
          ...(st.voxelizerLoading ? [st.voxelizerLoading] : []),
          ...(st.runoffLoading ? [st.runoffLoading] : []),
          ...(st.gtaoGrowing ? [st.gtaoGrowing] : []),
          ...(st.reflLoading ? [st.reflLoading] : []),
          ...(st.reflNightLoading ? [st.reflNightLoading] : []),
        ]
        if (!pending.length) break
        await Promise.allSettled(pending)
      }
    },
    async warmClusterShade() {
      if (st.marchDestroyed || !st.hasCompute || st.behind || st.podiumBoot) return
      const targetGtao = st.gtaoWanted && !st.behind
      const wantMirrors = st.warmMirrors
      const targetSplit = wantMirrors && defaultSplitRefl(st, true)
      const useCluster = preferClusteredLights(st)
      const wantOcc = expectLocalOcc(st)
      // Warm ONLY the active mirrors + local-light shading path sequentially (clustered when available/expected;
      // never throwaway mirrors=false when mirrors are on, and never brute-force USE_CLUSTER_LIGHTS=0
      // or unused LOCAL_OCCLUDE=1 when ReSTIR or med/min tiers are active, #1796).
      warmShade(st, { mirrors: wantMirrors, night: true, occ: wantOcc, useGtao: targetGtao, useCluster, useSplitRefl: targetSplit })
      await st.self.whenWarm()
      if (st.marchDestroyed) return
      if (!st.fastShadeOn && st.giOn && st.extGi && st.voxelizer) {
        warmShade(st, { mirrors: wantMirrors, night: true, useGtao: targetGtao, useCluster, useGi: true, useSplitRefl: targetSplit })
        await st.self.whenWarm()
        if (st.marchDestroyed) return
        if (wantOcc) {
          warmShade(st, { mirrors: wantMirrors, night: true, occ: true, useGtao: targetGtao, useCluster, useGi: true, useSplitRefl: targetSplit })
          await st.self.whenWarm()
          if (st.marchDestroyed) return
        }
      }
      if (!st.fastShadeOn && (st.extRestir || st.restirExpected)) {
        warmShade(st, { mirrors: wantMirrors, night: true, occ: st.giOn, useGtao: targetGtao, useCluster, useGi: Boolean(st.giOn && (st.extGi || st.restirExpected)), useRestir: true, useSplitRefl: targetSplit })
        await st.self.whenWarm()
      }
    },
    warmSecondarySteps() { return warmSecondarySteps(st) },
    warmSecondary() { return warmSecondary(st) },
    updateEnvProbe(encoder, worldPos, opts) { return updateEnvProbe(st, encoder, worldPos, opts) },
  }
  if (dive.vis) st.visPipelines.set(visKeyOf(st, false, false, true), dive.vis)
  if (dive.shade) st.shadePipelines.set(dive.shade.key, dive.shade)
  if (dive.vis && dive.shade) {
    try { await warmUnderwater(st) }
    catch (error) { console.warn('Underwater warmup draw failed', error) }
  }
  marchStates.set(st.self, st)
  return st.self
}

// An async pipeline can still specialize on its first draw on Metal. Run
// both real passes against a private pixel and drain them before play. Use
// the existing point depth and auxiliary textures, never the swap chain.
async function warmUnderwater(st: MarchState): Promise<void> {
  const pixel = st.device.createTexture({ label: 'march-dive-warmup', size: [1, 1], format: st.format, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const saved = saveMainState(st)
  try {
    const encoder = st.device.createCommandEncoder({ label: 'march-dive-warmup' })
    st.self.draw(encoder, { ...st.point, color: pixel.createView(), format: st.format }, {
      eye: [0, -10, 0], forward: [0, 0.6, -0.8], right: [1, 0, 0], up: [0, 0.8, 0.6], tanHalf: 1,
    }, UNDER, 0)
    st.device.queue.submit([encoder.finish()])
    await st.device.queue.onSubmittedWorkDone()
  } finally {
    restoreMainState(st, saved)
    pixel.destroy()
  }
}
