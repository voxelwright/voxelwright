// Per-frame overlay, hero/street mesh, Studio Podium planar reflection, shared TBDR overlay pass,
// 3D froxel volumetric fog, and plugin draw orchestration extracted from `engine/page/main.ts` (#165, #584, #630).
import { huskStreet } from '../../../../../engine/page/husk-car.ts'
import { furnitureView, sparksView } from '../../../../../engine/page/street-furniture.ts'
import type { HuskStreet, HuskStreetInput } from '../../../../../engine/page/husk-street.ts'
import { FAR, NEAR, type Offscreen, type Target } from '../../../../../engine/probe/gpu.ts'
import type { CatenaryLighting } from '../../../../../engine/page/catenary-wires.ts'
import type {
  HeroFrame,
  HeroInstance,
  HeroSkin,
  HeroTarget,
  HeroTemporal,
  HeroView,
  ShaderDebugView,
} from '../../../../../engine/page/hero-mesh.ts'
import { DOOR_BITS, type HeroPosed } from '../../../../../engine/page/hero-vehicle.ts'
import { streetLampTint } from '../../../../../engine/page/lights.ts'
import { MIRRORS, SHADOWS, type OverlayTemporal, type View } from '../../../../../engine/page/march.ts'
import type { SourceDisplayInput } from '../../../../../engine/page/oracle-glb.ts'
import { PACE_GPU_PIECES_HERO, paceRan } from '../../../../../engine/page/pace-probe.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import { compareDepthDesc, compareDistAsc, copyHeroInstanceOpaque, writeViewProjection, type HeroEntry, type HeroPrepResult, type MutableHeroInstance, type MutableHeroTarget, type MutableHeroTemporal, type MutableHeroView } from './frame-hero-view.ts'
import { createPostOverlayFx } from './frame-post-fx.ts'
import { createOverlayPass } from './overlay-pass.ts'
import { createRenderGraph, type RenderGraph } from '../../../../../engine/page/render-graph.ts'
import { createHiZPyramid, type HiZSnapshot, type HiZPyramid } from '../../../../../engine/page/hiz-cull.ts'
import { createSceneColorCopy, isVehicleGlassRefractionEnabled } from '../../../../../engine/page/scene-color-copy.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import { STREET_WHEEL_ID } from '../../../../../engine/page/vehicle-surface.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import { SIDE } from '../../../../../engine/page/world.ts'
import { fogBank, getSkyControls, nightWeight } from '../../../../../engine/page/style.ts'
import { nearestPosed, type PlayHooks } from '../../../../../engine/page/main/types.ts'

import type {
  OverlayCensus,
  OverlayDrawResult,
  OverlayFrameInput,
  OverlayPasses,
  OverlayRenderer,
  OverlayRendererDeps,
} from './frame-overlays-types.ts'

export type {
  OverlayCensus,
  OverlayDrawResult,
  OverlayFrameInput,
  OverlayPasses,
  OverlayProbeTarget,
  OverlayRenderer,
  OverlayRendererDeps,
  OverlayTimestampClock,
} from './frame-overlays-types.ts'

export const OVERLAY_STAGES = ['under', 'tracks', 'wheels', 'pieces', 'signs', 'people', 'crumbs'] as const

export type OverlayStage = (typeof OVERLAY_STAGES)[number]

interface MutableCatenaryLighting {
  sunDir: readonly [number, number, number]
  sunColor: [number, number, number]
  ambientColor: [number, number, number]
  hazeColor: [number, number, number]
  hazeDensity: number
  hazeNear: number
  day: number
  goldenLow: number
  fadeStart: number
  maxDist: number
}

const ZERO_V3: readonly [number, number, number] = [0, 0, 0]
const NDC_ZERO: readonly [number, number] = [0, 0]

/** The pyramid's view is chosen during build. Only the indirect draws outside this graph are roots. */
export function addOverlayCulling(
  graph: RenderGraph, to: Target, pyramid: HiZPyramid | null,
  pieces: Pick<Pieces, 'dispatchCull'> | null, husk: Pick<HuskStreet, 'dispatchCull'> | null,
) {
  graph.beginFrame()
  let snapshot: HiZSnapshot | null = null
  const dependsOn = pyramid ? [graph.addPass({
    name: 'hiz-build',
    kind: 'custom',
    reads: [graph.importTexture('scene-depth-hiz', null, to.depth)],
    execute: ({ encoder }) => { snapshot = pyramid.build(encoder, to.depth, to.size[0], to.size[1]) },
  })] : undefined
  if (pieces) graph.addPass({
    name: 'pieces-gpu-cull',
    kind: 'custom',
    dependsOn,
    sideEffect: true,
    execute: ({ encoder }) => { pieces.dispatchCull(encoder, snapshot) },
  })
  if (husk) graph.addPass({
    name: 'husk-gpu-cull',
    kind: 'custom',
    dependsOn,
    sideEffect: true,
    execute: ({ encoder }) => { husk.dispatchCull(encoder, snapshot) },
  })
}

/**
 * Builds the zero-allocation per-frame overlay, hero/street mesh, Studio Podium reflection,
 * shared TBDR overlay pass, 3D froxel fog, and plugin draw orchestrator.
 */
export function createOverlayRenderer(deps: OverlayRendererDeps): OverlayRenderer {
  const {
    device,
    sceneFormat,
    phone,
    query,
    off,
    march,
    farModel,
    podiumHost,
    pluginDraws,
    getHeroRenderer,
    getHeroVehicleMod,
    getSourceDisplay,
    getStreetMeshOn,
    getFalling,
    getCarWheels,
    getShade,
    getRoadTracks,
    getFolk,
    getDebris,
    getSmoke,
    getCombat,
    getStaff,
    getPodiumRefl,
    getSkyLut,
    getFroxelFog,
    getCatenaryWires,
    getWindField,
    getClothBanners,
    getNeighborhood,
    getWalkInSys,
    getInteriorSys,
    getCarplayUnit,
    getRacing,
    getPlayHooks,
    getShaderProbeGpu,
    getTaaPass,
    getClock,
    getEagerAll,
    getSeenFirst,
  } = deps

  const HERO_GLASS_MAX = deps.heroGlassMax ?? Math.max(0, Number(query.get('heroGlassMax') ?? (phone ? 3 : 6)) || 0)

  const overlayPasses: OverlayPasses = {
    passes: 0,
    merged: 0,
    mask: 0,
    census: { streetCars: 0, heroCars: 0, heroInstances: 0, heroGlassy: 0, heroLod1: 0, heroLod0: 0, heroCalls: 0, heroTriangles: 0, pieces: 0, piecesVisible: 0, pieceFaces: 0 },
    get stages() {
      const out: string[] = []
      for (let i = 0; i < OVERLAY_STAGES.length; i++) if (this.mask & (1 << i)) out.push(OVERLAY_STAGES[i])
      return out
    },
  }

  // Persistent probe state across frames.
  let heroLodCount0 = 0, heroLodCount1 = 0
  let lastProbeHero: object | undefined
  let lastHuskProbePiece: Piece | undefined
  let lastProbePosX = NaN
  let lastProbePosY = NaN
  let lastProbePosZ = NaN
  let lastCatenaryActive = false

  // Pre-allocated scratch containers for zero per-frame heap allocations.
  const heroPiecesScratch: Piece[] = []
  const heroPosedScratch: HeroPosed[] = []
  const heroGlassSkinSet = new Set<object>()
  /** Exteriors this frame drew with opaque glass over `HERO_GLASS_MAX`: their cabins are hidden behind it. */
  const heroOpaqueParents = new Set<HeroInstance>()
  /** Exteriors whose cabin shows past the glass anyway: ridden, a door off, cleaved or wrecked (#1214). */
  const heroOpenCabins = new Set<HeroInstance>()
  const heroEntryPool: HeroEntry[] = []
  const heroEntriesScratch: HeroEntry[] = []
  const heroGlassyScratch: HeroEntry[] = []
  const heroFlatInstancesScratch: HeroInstance[] = []
  const heroGlassSkinsScratch: HeroSkin[] = []
  const heroOpaqueOverridePool: MutableHeroInstance[] = []

  const heroOriginScratch: [number, number, number] = [0, 0, 0]
  const heroLocalEyeScratch: [number, number, number] = [0, 0, 0]
  const heroLocalViewScratch: {
    eye: [number, number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    tanHalf: number
  } = {
    eye: heroLocalEyeScratch,
    forward: [0, 0, 1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const heroPrevLocalEyeScratch: [number, number, number] = [0, 0, 0]
  const heroPrevLocalViewScratch: {
    eye: [number, number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    tanHalf: number
  } = {
    eye: heroPrevLocalEyeScratch,
    forward: [0, 0, 1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const heroVpScratch = new Float32Array(16)
  const heroPrevVpScratch = new Float32Array(16)
  const heroSunScratch: [number, number, number, number] = [0, 0, 0, 1]
  const heroLocalLightOffsetScratch: [number, number, number] = [0, 0, 0]
  const heroLightingScratch: MutableHeroView['lighting'] = {
    globals: march.globals,
    sunMap: march.sun.all,
    localLights: march.localLights.buffer,
    reflected: false,
  }
  const heroSkyScratch: NonNullable<MutableHeroView['sky']> = {
    lut: null as unknown as SkyLut,
    sun: ZERO_V3,
    exposure: 1,
    blend: 1,
  }
  const heroEnvProbeScratch: NonNullable<MutableHeroView['envProbe']> = {
    texture: null as unknown as GPUTextureView,
    sampler: null as unknown as GPUSampler,
    weight: 1,
    maxMip: 0,
    exposureScale: 1,
    softboxGain: 1,
  }
  const heroViewScratch: MutableHeroView = {
    localLightOffset: heroLocalLightOffsetScratch,
    lampPhases: 0,
    vp: heroVpScratch,
    origin: heroOriginScratch,
    eye: heroLocalEyeScratch,
    sun: heroSunScratch,
    sunColour: march.overlaySun,
    ambient: march.overlayAmbient,
    tubeAnchor: ZERO_V3,
    clipBelowY: undefined,
    tubeLights: march.tubeLights.buffer,
    knobs: march.knobs.buffer,
    sky: undefined,
    envProbe: undefined,
    lighting: heroLightingScratch,
    giActive: true,
  }
  const heroTargetScratch: MutableHeroTarget = {
    width: 0,
    height: 0,
    format: sceneFormat,
  }
  const heroTemporalMainScratch: MutableHeroTemporal = {
    textureScale: 1,
    ndcJitter: NDC_ZERO,
    prevVP: undefined,
    previousOrigin: heroOriginScratch,
    writeVelocity: false,
    cameraCut: false,
    main: true,
  }
  const heroTemporalReflScratch: MutableHeroTemporal = {
    textureScale: 1,
    ndcJitter: NDC_ZERO,
    prevVP: undefined,
    previousOrigin: heroOriginScratch,
    writeVelocity: false,
    cameraCut: false,
    main: false,
  }
  const heroPrepScratch: HeroPrepResult = {
    frame: null as unknown as HeroFrame,
    glassSkins: heroGlassSkinsScratch,
  }
  const envProbeOptsScratch = {
    cameraCut: false,
    fog: 0,
    shadows: false,
    podiumDarkroom: false,
  }
  const huskWorldEnvProbeScratch: { texture: GPUTextureView; sampler: GPUSampler; weight: number; maxMip: number; exposureScale: number; softboxGain: number } = {
    texture: null as unknown as GPUTextureView,
    sampler: null as unknown as GPUSampler,
    weight: 1,
    maxMip: 0,
    exposureScale: 1,
    softboxGain: 1,
  }
  const huskWorldSkyShScratch: { shBuffer: GPUBuffer; exposure: number; blend: number } = {
    shBuffer: null as unknown as GPUBuffer,
    exposure: 1,
    blend: 0,
  }
  const huskWorldScratch: HuskStreetInput['world'] = {
    globals: march.globals,
    sunMap: march.sun.all,
    localLights: march.localLights.buffer,
    envProbe: null,
    skySh: null,
    sceneColorTex: null,
    sceneColorSampler: null,
    sceneColorEnabled: false,
    sceneColorUvScale: null,
    sceneColorUvClamp: null,
  }
  const huskDriverScratch = { carKey: 0, rpm: 0, kmh: 0, gear: 0, throttle: 0 }
  const huskDetachedPiecesScratch: Piece[] = []
  let huskWheelSparkAcc = 0
  const huskWheelSparkOptsScratch = { speed: 70, lasts: 0.45, size: 0.16, spread: 0.65 }
  const huskReducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  let huskLivePhRef: PlayHooks | null = null
  const huskLivePieceLookup = (bodyId: number): Piece | undefined => {
    const phCur = huskLivePhRef
    if (!phCur) return undefined
    const m = phCur.moving.get(bodyId)
    if (m) return m
    const lying = phCur.getLying?.()
    if (lying) {
      for (let i = 0; i < lying.length; i++) {
        if (lying[i].piece.born.id === bodyId) return lying[i].piece
      }
    }
    return undefined
  }
  const huskInputScratch: { -readonly [K in keyof HuskStreetInput]?: HuskStreetInput[K] } = {
    world: huskWorldScratch,
  }
  const sceneColorCopy = createSceneColorCopy(device)
  // Pre-allocated scratch args + callback so `overlayPass.glass(...)` allocates zero closures per frame.
  let sceneColorCopyEncoder: GPUCommandEncoder | null = null
  let sceneColorCopySrc: GPUTexture | null = null
  let sceneColorCopySize: readonly [number, number] = [1, 1]
  const runSceneColorCopy = (): void => {
    if (sceneColorCopyEncoder && sceneColorCopySrc) {
      sceneColorCopy.copyFrom(sceneColorCopyEncoder, sceneColorCopySrc, sceneColorCopySize)
    }
  }

  // Reusable GPU render pass attachments and descriptors.
  const reflColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
  ]
  const reflDepthAttach: GPURenderPassDepthStencilAttachment = {
    view: null as unknown as GPUTextureView,
    depthLoadOp: 'clear',
    depthClearValue: 0,
    depthStoreOp: 'store',
  }
  const reflPassDesc: GPURenderPassDescriptor = {
    label: 'podium-refl-scene',
    colorAttachments: reflColorAttach,
    depthStencilAttachment: reflDepthAttach,
  }

  const clearPanesColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
  ]
  const clearPanesPassDesc: GPURenderPassDescriptor = {
    label: 'clear-world-panes-indoors',
    colorAttachments: clearPanesColorAttach,
  }

  const overlayPass = createOverlayPass()

  const probeColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' },
  ]
  const probePassDesc: GPURenderPassDescriptor = {
    label: 'workbench-shader-probe',
    colorAttachments: probeColorAttach,
  }

  const heroProbeColorAttach: [GPURenderPassColorAttachment] = [
    { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' },
  ]
  const heroProbePassDesc: GPURenderPassDescriptor = {
    label: 'hero-shader-probe',
    colorAttachments: heroProbeColorAttach,
  }

  // Pre-allocated catenary and froxel fog parameter blocks.
  const catenarySunScratch: [number, number, number] = [0, 0, 0]
  const catenaryAmbientScratch: [number, number, number] = [0, 0, 0]
  const catenaryHazeScratch: [number, number, number] = [0, 0, 0]
  const catenaryLightingScratch: MutableCatenaryLighting = {
    sunDir: ZERO_V3,
    sunColor: catenarySunScratch,
    ambientColor: catenaryAmbientScratch,
    hazeColor: catenaryHazeScratch,
    hazeDensity: 0,
    hazeNear: 360,
    day: 1,
    goldenLow: 0,
    fadeStart: 1500,
    maxDist: 2750,
  }

  const resultScratch: OverlayDrawResult = {
    heroFrame: undefined,
    reflectedHeroFrame: undefined,
    drewPieces: false,
    lastCatenaryActive: false,
    froxelFogRan: false,
    deferredFroxelSkyWeight: null,
  }
  const overlayGraph = createRenderGraph(device, { cullUnused: 'explicit', mergePasses: true })
  const hizPyramid = createHiZPyramid(device, { maxWidth: phone ? 256 : 512, maxHeight: phone ? 128 : 256 })
  const overlayFrameStats = {
    declaredPassCount: 0,
    compiledPassCount: 0,
    culledPassCount: 0,
    renderPassCount: 0,
    openedRenderPassCount: 0,
    mergedRenderPassCount: 0,
    virtualCount: 0,
    virtualBytes: 0,
    physicalCount: 0,
    physicalBytes: 0,
    savedBytes: 0,
    aliasingRatio: 1,
    poolTextureCount: 0,
    poolBytes: 0,
  }
  const resetOverlayFrameStats = () => {
    overlayFrameStats.declaredPassCount = 0
    overlayFrameStats.compiledPassCount = 0
    overlayFrameStats.culledPassCount = 0
    overlayFrameStats.renderPassCount = 0
    overlayFrameStats.openedRenderPassCount = 0
    overlayFrameStats.mergedRenderPassCount = 0
    overlayFrameStats.virtualCount = 0
    overlayFrameStats.virtualBytes = 0
    overlayFrameStats.physicalCount = 0
    overlayFrameStats.physicalBytes = 0
    overlayFrameStats.savedBytes = 0
    overlayFrameStats.aliasingRatio = 1
    overlayFrameStats.poolTextureCount = 0
    overlayFrameStats.poolBytes = 0
  }
  const accumOverlayFrameStats = (st: ReturnType<typeof overlayGraph.stats>) => {
    overlayFrameStats.declaredPassCount += st.declaredPassCount
    overlayFrameStats.compiledPassCount += st.compiledPassCount
    overlayFrameStats.culledPassCount += st.culledPassCount
    overlayFrameStats.renderPassCount += st.renderPassCount
    overlayFrameStats.openedRenderPassCount += st.openedRenderPassCount
    overlayFrameStats.mergedRenderPassCount += st.mergedRenderPassCount
    overlayFrameStats.virtualCount += st.virtualCount
    overlayFrameStats.virtualBytes += st.virtualBytes
    overlayFrameStats.physicalCount = Math.max(overlayFrameStats.physicalCount, st.physicalCount)
    overlayFrameStats.physicalBytes = Math.max(overlayFrameStats.physicalBytes, st.physicalBytes)
    overlayFrameStats.savedBytes = Math.max(0, overlayFrameStats.virtualBytes - overlayFrameStats.physicalBytes)
    overlayFrameStats.aliasingRatio = overlayFrameStats.virtualBytes > 0 ? overlayFrameStats.physicalBytes / overlayFrameStats.virtualBytes : 1
    overlayFrameStats.poolTextureCount = st.poolTextureCount
    overlayFrameStats.poolBytes = st.poolBytes
  }
  const postFx = createPostOverlayFx(deps, overlayGraph, accumOverlayFrameStats)
  const piecesMainRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  const piecesReflRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  const acquireEntry = (instance: HeroInstance, depth: number, dist: number, parent: HeroInstance | null = null): HeroEntry => {
    const idx = heroEntriesScratch.length
    let entry = heroEntryPool[idx]
    if (!entry) {
      entry = { instance, depth, dist, parent }
      heroEntryPool[idx] = entry
    } else {
      entry.instance = instance
      entry.depth = depth
      entry.dist = dist
      entry.parent = parent
    }
    heroEntriesScratch.push(entry)
    return entry
  }

  const acquireOpaqueInstance = (idx: number, src: HeroInstance): HeroInstance => {
    let slot = heroOpaqueOverridePool[idx]
    if (!slot) {
      slot = {
        skin: src.skin,
        worldMat: src.worldMat,
        deform: src.deform,
        deformScale: src.deformScale,
        deformOrigin: src.deformOrigin,
        live: src.live,
        planes: src.planes,
        sheetThickness: src.sheetThickness,
        ejected: src.ejected,
        hasEngineBay: src.hasEngineBay,
        frontZ: src.frontZ,
        frontNegative: src.frontNegative,
        paintTint: src.paintTint,
        paintMaterialId: src.paintMaterialId,
        lampMask: src.lampMask,
        glassCrack: src.glassCrack,
        crackCenter: src.crackCenter,
        heatGain: src.heatGain,
        surface: src.surface, rain: src.rain,
        partMask: src.partMask,
        opaqueGlass: true,
        coarse: src.coarse,
        cabin: src.cabin,
        wrecked: src.wrecked,
        strobes: src.strobes,
        livery: src.livery,
        liveryOn: src.liveryOn,
        lamps: src.lamps,
        doorFLOpen: src.doorFLOpen,
        doorFLHinge: src.doorFLHinge,
      }
      heroOpaqueOverridePool[idx] = slot
      return slot
    }
    return copyHeroInstanceOpaque(slot, src)
  }

  const drawCarplay = (
    encoder: GPUCommandEncoder,
    to: Offscreen,
    v: View,
    seconds: number,
    taaActive: boolean,
    overlayTemporal: OverlayTemporal,
  ): void => {
    getCarplayUnit()?.draw(
      encoder,
      to,
      v,
      seconds,
      march.day,
      Math.max(march.rain, march.cloud, 0.2 * march.fog),
      farModel.depth,
      taaActive ? march.velocityView : null,
      overlayTemporal,
    )
  }

  return {
    overlayPasses,
    get lastCatenaryActive() { return lastCatenaryActive },
    resetStats() {
      lastCatenaryActive = false
      overlayPasses.passes = 0
      overlayPasses.merged = 0
      overlayPasses.mask = 0
    },
    draw(frameInput: OverlayFrameInput): OverlayDrawResult {
      const {
        encoder,
        to,
        view: v,
        overlayTemporal,
        seconds,
        dt,
        qualityTier = 'high',
        flags,
        indoors,
        podiumActive,
        podiumDarkroom,
        isDebugOrPlain,
        cameraCut,
        taaActive,
        overlayAuxNeeded = false,
        taaReset,
        fogLvl,
        overcast,
        goldenHaze,
        dayFade,
        physSun,
        skyLutActive,
        giActive,
        dynShadowRan,
        skyExposure,
        aerialStrength,
        shownDirect,
        shownLow,
        lampPhases,
        drawPeople,
        catenaryWanted,
        streetMeshCars,
        activeProbe,
      } = frameInput

      const heroRenderer = getHeroRenderer()
      resetOverlayFrameStats()
      const heroVehicleMod = getHeroVehicleMod()
      const falling = getFalling()
      const carWheels = getCarWheels()
      const shade = getShade()
      const roadTracks = getRoadTracks()
      const folk = getFolk()
      const debris = getDebris()
      const smoke = getSmoke()
      const combat = getCombat()
      const staff = getStaff()
      const podiumRefl = getPodiumRefl()
      const skyLut = getSkyLut()
      const froxelFog = getFroxelFog()
      const catenaryWires = getCatenaryWires()
      const windField = getWindField?.() ?? null
      const clothBanners = getClothBanners?.() ?? null
      if (debris && windField && windField.enabled) {
        const wh = windField.windHeader
        debris.setWind(wh[0], wh[1], wh[2])
      }
      const neighborhood = getNeighborhood()
      const walkInSys = getWalkInSys()
      const interiorSys = getInteriorSys()
      const racing = getRacing()
      const ph = getPlayHooks()
      const shaderProbeGpu = getShaderProbeGpu()
      const taaPass = getTaaPass()
      const clock = getClock()
      const eagerAll = getEagerAll()
      const seenFirst = getSeenFirst()

      let drewPieces = false
      const sourceDisplayInputScratch = {
    width: 1,
    height: 1,
    format: sceneFormat,
    view: null as unknown as View,
    prevView: undefined as View | undefined,
    prevAspect: undefined as number | undefined,
    ndcJitter: NDC_ZERO as readonly [number, number],
    writeVelocity: false,
    cameraCut: false,
    main: true,
    reflected: false,
    piece: null as unknown as Piece,
    sun: heroSunScratch,
    sunColour: [1, 1, 1, 1] as readonly [number, number, number, number],
    ambient: [1, 1, 1, 1] as readonly [number, number, number, number],
    clipBelowY: -1e9,
    tubeLights: march.tubeLights.buffer,
    knobs: march.knobs.buffer,
    target: undefined as Offscreen | undefined,
    temporal: undefined as OverlayTemporal | undefined,
    floorY: 0,
    debug: 'beauty' as ShaderDebugView,
  }

      const huskActive = huskStreet() as HuskStreet | null
      const huskOwns = huskActive && !off.has('husk') && !podiumActive ? huskActive : null
      heroPiecesScratch.length = 0
      const fallingList = falling ? falling.list() : null
      if (heroRenderer && fallingList && !off.has('pieces') && !off.has('hero') && !indoors) {
        for (let i = 0; i < fallingList.length; i++) {
          const p = fallingList[i]
          if (p.hero && p.cell > 0 && !huskOwns?.ownsPiece?.(p)) heroPiecesScratch.push(p)
        }
      }
      const heroPieces = heroPiecesScratch
      // Awake cars' worn pieces and sleeping street cars' poses, drawn by one path (#584).
      let heroPosed: readonly HeroPosed[] = heroPieces
      if (heroRenderer && !off.has('pieces') && !off.has('streetCars') && !indoors && streetMeshCars.length) {
        heroPosedScratch.length = 0
        for (let i = 0; i < heroPieces.length; i++) heroPosedScratch.push(heroPieces[i])
        for (let i = 0; i < streetMeshCars.length; i++) heroPosedScratch.push(streetMeshCars[i])
        heroPosed = heroPosedScratch
      }

      // Update the tiered (64/128/256) HDR city environment reflection cubemap around the active hero vehicle (+1.2 m).
      // Skipped completely in darkroom Studio Podium mode; rolls faces while driving and warms all 6 on the first
      // frame, a cut, a weather change, a podium turntable swap, or a large probe origin jump (> 60 m). Switching
      // between adjacent street cars lets the rolling schedule re-center without a 6-face cubemap frame spike.
      let probeHero: HeroPosed | undefined
      if (podiumHost && heroPieces.length > 1) {
        probeHero = heroPieces[0]
        let bestAbs = Math.abs(probeHero.pos[0])
        for (let i = 1; i < heroPieces.length; i++) {
          const ax = Math.abs(heroPieces[i].pos[0])
          if (ax < bestAbs) { bestAbs = ax; probeHero = heroPieces[i] }
        }
      } else {
        probeHero = heroPieces[0] ?? (off.has('streetCars') ? undefined : nearestPosed(streetMeshCars, v.eye))
      }
      let probePos: readonly [number, number, number] | undefined = probeHero?.pos
      // When no old voxel hero car is the probe anchor (e.g. street mesh cars only, or hero/streetCars off),
      // anchor the city envProbe to the player's ridden car or the nearest mesh-drawn car piece with 20% distance
      // hysteresis (0.64 on d^2) so equidistant cars never flicker the rolling cubemap origin. When no mesh car
      // is active, leave probePos undefined so envProbe incurs zero idle tracing cost (#961).
      if (probePos === undefined && huskActive && huskActive.hasVisible && !indoors && !podiumActive && !off.has('husk')) {
        const ridden = ph?.alive.riding !== null && ph?.alive.riding !== undefined ? ph.alive.where(ph.alive.riding)?.at : undefined
        let bestPiece: Piece | undefined
        let riddenMesh = false
        if (fallingList) {
          let bestD2 = Infinity
          let keepD2 = Infinity
          for (let i = 0; i < fallingList.length; i++) {
            const p = fallingList[i]
            if (!p.meshDrawn) continue
            if (ridden) {
              const rdx = p.pos[0] - ridden[0], rdy = p.pos[1] - ridden[1], rdz = p.pos[2] - ridden[2]
              if (rdx * rdx + rdy * rdy + rdz * rdz < 1600) riddenMesh = true
            }
            const dx = p.pos[0] - v.eye[0], dy = p.pos[1] - v.eye[1], dz = p.pos[2] - v.eye[2]
            const d2 = dx * dx + dy * dy + dz * dz
            if (p === lastHuskProbePiece) keepD2 = d2
            if (d2 < bestD2) { bestD2 = d2; bestPiece = p }
          }
          if (Number.isFinite(keepD2) && bestPiece !== lastHuskProbePiece && !(bestD2 < keepD2 * 0.64)) {
            bestPiece = lastHuskProbePiece
          }
        }
        if (ridden && riddenMesh) {
          probePos = ridden
          lastHuskProbePiece = undefined
        } else if (bestPiece) {
          lastHuskProbePiece = bestPiece
          probePos = bestPiece.pos
        } else {
          lastHuskProbePiece = undefined
        }
      } else {
        lastHuskProbePiece = undefined
      }
      let probeHeroJumped = false
      if (probePos !== undefined) {
        const px = probePos[0], py = probePos[1], pz = probePos[2]
        if (probeHero !== lastProbeHero || !Number.isFinite(lastProbePosX)) {
          if (podiumHost || !Number.isFinite(lastProbePosX)) {
            probeHeroJumped = true
          } else {
            const dx = px - lastProbePosX, dy = py - lastProbePosY, dz = pz - lastProbePosZ
            probeHeroJumped = dx * dx + dy * dy + dz * dz > 600 * 600
          }
          lastProbeHero = probeHero
        } else {
          const dx = px - lastProbePosX, dy = py - lastProbePosY, dz = pz - lastProbePosZ
          if (dx * dx + dy * dy + dz * dz > 600 * 600) probeHeroJumped = true
        }
        lastProbePosX = px; lastProbePosY = py; lastProbePosZ = pz
      }
      envProbeOptsScratch.cameraCut = cameraCut || taaReset || probeHeroJumped
      envProbeOptsScratch.fog = fogLvl
      envProbeOptsScratch.shadows = (flags & SHADOWS) !== 0
      envProbeOptsScratch.podiumDarkroom = podiumDarkroom
      const envProbeNow = probePos !== undefined && !podiumDarkroom && !isDebugOrPlain && !off.has('envProbe')
        ? march.updateEnvProbe(encoder, probePos, envProbeOptsScratch)
        : null

      const prepareHero = (
        target: Offscreen,
        camera: View,
        temporal?: OverlayTemporal,
        reflected = false,
      ): HeroPrepResult | undefined => {
        if (!heroRenderer || !heroVehicleMod || !heroPosed.length) return undefined
        const { heroEyeDist, heroInstance, heroSubMeshInstances } = heroVehicleMod
        const ox = Math.floor(camera.eye[0] / 64) * 64
        const oy = Math.floor(camera.eye[1] / 64) * 64
        const oz = Math.floor(camera.eye[2] / 64) * 64
        heroOriginScratch[0] = ox; heroOriginScratch[1] = oy; heroOriginScratch[2] = oz
        heroLocalEyeScratch[0] = camera.eye[0] - ox
        heroLocalEyeScratch[1] = camera.eye[1] - oy
        heroLocalEyeScratch[2] = camera.eye[2] - oz
        heroLocalViewScratch.forward = camera.forward
        heroLocalViewScratch.right = camera.right
        heroLocalViewScratch.up = camera.up
        heroLocalViewScratch.tanHalf = camera.tanHalf

        const aspectLocal = target.size[0] / target.size[1]
        const tanY = camera.tanHalf, tanX = tanY * aspectLocal
        const fx = camera.forward[0], fy = camera.forward[1], fz = camera.forward[2]
        const ux = camera.up[0], uy = camera.up[1], uz = camera.up[2]
        const rx = camera.right[0], ry = camera.right[1], rz = camera.right[2]
        const ex = camera.eye[0], ey = camera.eye[1], ez = camera.eye[2]
        // The rider's own car shows its cabin assemblies from inside regardless of distance LOD (#584).
        const riddenAt = ph?.alive.inside && ph.alive.riding !== null ? ph.alive.where(ph.alive.riding)?.at : undefined
        if (!reflected) { heroLodCount0 = 0; heroLodCount1 = 0 }
        heroEntriesScratch.length = 0
        heroOpenCabins.clear()
        heroOpaqueParents.clear()
        for (let i = 0; i < heroPosed.length; i++) {
          const p = heroPosed[i]
          const bs = p.born.size
          const radius = Math.hypot(bs[0], bs[1], bs[2]) * p.cell
          const dx = p.pos[0] - ex, dy = p.pos[1] - ey, dz = p.pos[2] - ez
          const depth = dx * fx + dy * fy + dz * fz
          const posDepth = depth > 0 ? depth : 0
          const pad = radius * 2
          if (depth + radius < NEAR || depth - radius > FAR
              || Math.abs(dx * ux + dy * uy + dz * uz) > posDepth * tanY + pad
              || Math.abs(dx * rx + dy * ry + dz * rz) > posDepth * tanX + pad) continue
          // An intact car seen from outside at HERO_LOD1_DIST or more draws its coarse far exterior alone (#584);
          // both calls get the same distance so the exterior and its sub-meshes agree.
          const insideCabin = riddenAt !== undefined && Math.hypot(p.pos[0] - riddenAt[0], p.pos[1] - riddenAt[1], p.pos[2] - riddenAt[2]) < radius
          const cameraDistCells = heroEyeDist(p, camera.eye)
          const wheelId = i < heroPieces.length ? p.hero?.skin.id : STREET_WHEEL_ID + (p as StreetMeshCar).key
          const surface = typeof wheelId === 'number' ? carWheels?.state.get(wheelId)?.surface : undefined
          const instance = heroInstance(p, heroOriginScratch, { cameraDistCells, insideCabin, surface, rain: march.rain })
          if (!instance) continue
          if (!reflected) { if (p.hero && instance.skin === p.hero.lod1) heroLodCount1++; else heroLodCount0++ }
          acquireEntry(instance, depth, cameraDistCells)
          if (insideCabin || instance.wrecked || (instance.doorFLOpen ?? 0) > 0.005 || (instance.planes?.length ?? 0) > 0
              || ((instance.partMask ?? DOOR_BITS) & DOOR_BITS) !== DOOR_BITS) heroOpenCabins.add(instance)
          // Independent sub-mesh buffers (cockpit, engine bay, bolt-ons) ride the same pose and depth (#584).
          const subs = heroSubMeshInstances(p, heroOriginScratch, { parent: instance, cameraDistCells, insideCabin })
          for (let j = 0; j < subs.length; j++) acquireEntry(subs[j], depth, cameraDistCells, instance)
        }
        if (!heroEntriesScratch.length) return undefined
        heroEntriesScratch.sort(compareDepthDesc)
        // Each hero with see-through glass costs two blended draws a pane range and their fragments (`recordHeroGlass`,
        // #1155): only skins that actually carry glass (`skin.hasGlass !== false`, skipping opaque sub-meshes like cockpit/engine bay) count
        // toward `HERO_GLASS_MAX` and trigger `recordHeroGlass` (#584, #957).
        if (getStreetMeshOn()) {
          let glassyCount = 0
          for (let i = 0; i < heroEntriesScratch.length; i++) {
            const inst = heroEntriesScratch[i].instance
            if (!inst.opaqueGlass && inst.skin.hasGlass !== false) glassyCount++
          }
          if (glassyCount > HERO_GLASS_MAX) {
            heroGlassyScratch.length = 0
            for (let i = 0; i < heroEntriesScratch.length; i++) {
              const inst = heroEntriesScratch[i].instance
              if (!inst.opaqueGlass && inst.skin.hasGlass !== false) heroGlassyScratch.push(heroEntriesScratch[i])
            }
            heroGlassyScratch.sort(compareDistAsc)
            heroGlassSkinSet.clear()
            for (let i = 0; i < HERO_GLASS_MAX; i++) heroGlassSkinSet.add(heroGlassyScratch[i].instance.skin as unknown as object)
            let overrideIdx = 0
            for (let i = 0; i < heroEntriesScratch.length; i++) {
              const inst = heroEntriesScratch[i].instance
              if (!inst.opaqueGlass && inst.skin.hasGlass !== false && !heroGlassSkinSet.has(inst.skin as unknown as object)) {
                if (!heroOpenCabins.has(inst)) heroOpaqueParents.add(inst)
                heroEntriesScratch[i].instance = acquireOpaqueInstance(overrideIdx++, inst)
              }
            }
            // A cabin behind glass now drawn opaque cannot be seen (#1214): drop it rather than draw it hidden, unless
            // the car is open (a door off, cleaved, wrecked or ridden) and it shows through the gap.
            let kept = 0
            for (let i = 0; i < heroEntriesScratch.length; i++) {
              const entry = heroEntriesScratch[i]
              if (entry.parent && entry.instance.cabin && heroOpaqueParents.has(entry.parent)) continue
              heroEntriesScratch[kept++] = entry
            }
            heroEntriesScratch.length = kept
          }
        }
        heroFlatInstancesScratch.length = 0
        heroGlassSkinsScratch.length = 0
        heroGlassSkinSet.clear()
        for (let i = 0; i < heroEntriesScratch.length; i++) {
          const inst = heroEntriesScratch[i].instance
          heroFlatInstancesScratch.push(inst)
          if (!inst.opaqueGlass && inst.skin.hasGlass !== false && !heroGlassSkinSet.has(inst.skin as unknown as object)) {
            heroGlassSkinSet.add(inst.skin as unknown as object)
            heroGlassSkinsScratch.push(inst.skin)
          }
        }
        const prevView = temporal?.prevView
        let prevVP: Float32Array | undefined
        if (prevView) {
          heroPrevLocalEyeScratch[0] = prevView.eye[0] - ox
          heroPrevLocalEyeScratch[1] = prevView.eye[1] - oy
          heroPrevLocalEyeScratch[2] = prevView.eye[2] - oz
          heroPrevLocalViewScratch.forward = prevView.forward
          heroPrevLocalViewScratch.right = prevView.right
          heroPrevLocalViewScratch.up = prevView.up
          heroPrevLocalViewScratch.tanHalf = prevView.tanHalf
          prevVP = writeViewProjection(heroPrevVpScratch, heroPrevLocalViewScratch, temporal!.prevAspect, NEAR, FAR)
        }

        writeViewProjection(heroVpScratch, heroLocalViewScratch, aspectLocal, NEAR, FAR)
        heroSunScratch[0] = march.sun.s[0]
        heroSunScratch[1] = march.sun.s[1]
        heroSunScratch[2] = march.sun.s[2]
        heroSunScratch[3] = reflected ? 0 : 1
        heroLocalLightOffsetScratch[0] = ox - Math.floor(v.eye[0] / SIDE) * SIDE
        heroLocalLightOffsetScratch[1] = oy - Math.floor(v.eye[1] / SIDE) * SIDE
        heroLocalLightOffsetScratch[2] = oz - Math.floor(v.eye[2] / SIDE) * SIDE
        heroLightingScratch.globals = march.globals
        heroLightingScratch.sunMap = march.sun.all
        heroLightingScratch.localLights = march.localLights.buffer
        heroLightingScratch.reflected = reflected

        if (skyLutActive && skyLut) {
          heroSkyScratch.lut = skyLut
          heroSkyScratch.sun = physSun
          // Decoupled diffuse SH / hero IBL exposure (`skyShExposure`, #1042) — unaffected by `visibleSkyGain`.
          heroSkyScratch.exposure = skyExposure
          heroSkyScratch.blend = dayFade * (1 - 0.90 * overcast)
          heroViewScratch.sky = heroSkyScratch
        } else {
          heroViewScratch.sky = undefined
        }

        if (envProbeNow) {
          heroEnvProbeScratch.texture = envProbeNow.texture
          heroEnvProbeScratch.sampler = envProbeNow.sampler
          heroEnvProbeScratch.weight = 1
          heroEnvProbeScratch.maxMip = envProbeNow.maxMip
          heroEnvProbeScratch.exposureScale = 1
          heroEnvProbeScratch.softboxGain = 1
          heroViewScratch.envProbe = heroEnvProbeScratch
        } else {
          heroViewScratch.envProbe = undefined
        }

        heroViewScratch.lampPhases = lampPhases
        heroViewScratch.giActive = giActive
        heroViewScratch.sunColour = march.overlaySun
        heroViewScratch.ambient = march.overlayAmbient
        heroViewScratch.clipBelowY = reflected ? march.tubeLights.stageCenter[1] - oy : undefined
        heroViewScratch.tubeLights = reflected ? march.tubeLights.bufferFor(1) : march.tubeLights.buffer
        heroViewScratch.knobs = march.knobs.buffer

        heroTargetScratch.width = target.size[0]
        heroTargetScratch.height = target.size[1]
        heroTargetScratch.format = target.format

        const heroTemporal = reflected ? heroTemporalReflScratch : heroTemporalMainScratch
        heroTemporal.textureScale = reflected ? 1 : temporal?.textureScale ?? 1
        heroTemporal.ndcJitter = temporal?.ndcJitter ?? NDC_ZERO
        heroTemporal.writeVelocity = temporal?.writeVelocity ?? false
        heroTemporal.prevVP = prevVP
        heroTemporal.cameraCut = taaReset
        heroTemporal.main = !reflected

        const heroFrame = heroRenderer.prepare(
          heroViewScratch as unknown as HeroView,
          heroTargetScratch as HeroTarget,
          heroTemporal as HeroTemporal,
          heroFlatInstancesScratch,
          falling?.debugView ?? 'beauty',
        )
        // Coarse far skins draw opaque glass (`opaqueGlass`) in the opaque draws: no blended pane draws for them.
        heroPrepScratch.frame = heroFrame
        return heroPrepScratch
      }

      // See-through panes blend at the tail of the pass that drew what is behind them (#1155): car by car from the
      // farthest (`glassSkins` keeps the depth-descending order), its far panes then its near ones, each range a multiply
      // by its tint and an add of its reflection. No copy of the scene and no pass of their own, so a car's own order
      // costs nothing: all far panes first would let a nearer car's far pane depth-cull a farther car's near pane.
      const recordHeroGlass = (pass: GPURenderPassEncoder, prepared: HeroPrepResult): void => {
        const skins = heroGlassSkinSet as unknown as ReadonlySet<HeroSkin>
        for (let index = 0; index < prepared.glassSkins.length; index++) {
          heroGlassSkinSet.clear()
          heroGlassSkinSet.add(prepared.glassSkins[index])
          prepared.frame.recordGlass(pass, skins, 1)
          prepared.frame.recordGlass(pass, skins, 2)
        }
      }

      const sourceDisplay = getSourceDisplay?.() ?? null
      const showSource = Boolean(sourceDisplay?.active && (heroPieces.length > 0 || sourceDisplay.standalone) && !off.has('hero'))
      // A reduced copy is the body only (#947): the engine's own wheels stand in its arches. The full source has its own.
      const hideWheels = showSource && !sourceDisplay?.bodyOnly
      const prepareSourceDisplay = (
        target: Offscreen,
        camera: View,
        temporal?: OverlayTemporal,
        reflected = false,
      ): boolean => {
        if (!showSource || !sourceDisplay) return false
        heroSunScratch[0] = march.sun.s[0]
        heroSunScratch[1] = march.sun.s[1]
        heroSunScratch[2] = march.sun.s[2]
        heroSunScratch[3] = reflected ? 0 : 1
        sourceDisplayInputScratch.width = target.size[0]
        sourceDisplayInputScratch.height = target.size[1]
        sourceDisplayInputScratch.format = target.format
        sourceDisplayInputScratch.view = camera
        sourceDisplayInputScratch.prevView = temporal?.prevView ?? undefined
        sourceDisplayInputScratch.prevAspect = temporal?.prevAspect
        sourceDisplayInputScratch.ndcJitter = temporal?.ndcJitter ?? NDC_ZERO
        sourceDisplayInputScratch.writeVelocity = temporal?.writeVelocity ?? false
        sourceDisplayInputScratch.cameraCut = taaReset
        sourceDisplayInputScratch.main = !reflected
        sourceDisplayInputScratch.reflected = reflected
        sourceDisplayInputScratch.piece = heroPieces[0]
        sourceDisplayInputScratch.sun = heroSunScratch
        sourceDisplayInputScratch.sunColour = march.overlaySun
        sourceDisplayInputScratch.ambient = march.overlayAmbient
        sourceDisplayInputScratch.clipBelowY = reflected ? march.tubeLights.stageCenter[1] - Math.floor(camera.eye[1] / 64) * 64 : -1e9
        sourceDisplayInputScratch.tubeLights = reflected ? march.tubeLights.bufferFor(1) : march.tubeLights.buffer
        sourceDisplayInputScratch.knobs = march.knobs.buffer
        sourceDisplayInputScratch.target = target
        sourceDisplayInputScratch.temporal = temporal
        sourceDisplayInputScratch.floorY = march.tubeLights.stageCenter[1]
        sourceDisplayInputScratch.debug = (falling?.debugView ?? 'beauty') as ShaderDebugView
        return sourceDisplay.prepare(sourceDisplayInputScratch as SourceDisplayInput)
      }

      // Share the exact city HDR envProbeTex, L2 sky SH, and calibrated overlay solar/ambient with carWheels (#1094)
      // so wheels match the car body across day sun, overcast, rainy night street lamps, headlights, and Studio Podium.
      if (carWheels && !indoors && !off.has('wheels')) {
        if (envProbeNow) {
          huskWorldEnvProbeScratch.texture = envProbeNow.texture
          huskWorldEnvProbeScratch.sampler = envProbeNow.sampler
          huskWorldEnvProbeScratch.weight = 1
          huskWorldEnvProbeScratch.maxMip = envProbeNow.maxMip
          huskWorldEnvProbeScratch.exposureScale = 1
          huskWorldEnvProbeScratch.softboxGain = 1
        }
        if (skyLutActive && skyLut) {
          huskWorldSkyShScratch.shBuffer = skyLut.shBuffer
          huskWorldSkyShScratch.exposure = skyExposure
          huskWorldSkyShScratch.blend = dayFade * (1 - 0.90 * overcast)
        }
        carWheels.setEnv?.(envProbeNow ? huskWorldEnvProbeScratch : null, skyLutActive && skyLut ? huskWorldSkyShScratch : null)
        carWheels.light(march.sun.s, march.day, shownDirect, march.overlaySun, march.overlayAmbient)
      }

      // Real-time planar wet-floor Studio Podium reflection (#630, #1495): render reflected vehicle (pieces + wheels + hero)
      // into a half-res HDR target with an exact det=+1 Y-mirrored camera directly on the main `encoder` using ring/dynamic
      // uniform offsets (slot 1 for tube lights / wheels / hero / source, ring-appended dynamic offsets for pieces) so zero
      // mid-frame `queue.submit()` flush occurs before `overlay-tbdr`.
      let drawPodiumRefl = false
      let reflectedHeroFrame: HeroFrame | undefined
      let piecesReflPrepared = false
      if (podiumActive && podiumRefl && falling && carWheels && !indoors && !off.has('pieces') && march.tubeLights.floorGloss > 0.2 && (falling.count > 0 || carWheels.count > 0 || heroPieces.length > 0)) {
        const floorY = march.tubeLights.stageCenter[1]
        if (v.eye[1] > floorY + 0.5) {
          const reflView = podiumRefl.mirrorView(v, floorY)
          const reflTarget = podiumRefl.acquireTarget(to.size, heroPieces.length > 0)
          const rAx = Math.floor(reflView.eye[0] / 64) * 64
          const rAy = Math.floor(reflView.eye[1] / 64) * 64
          const rAz = Math.floor(reflView.eye[2] / 64) * 64
          const reflTubes = march.tubeLights.bufferFor(1)
          march.tubeLights.upload(rAx, rAy, rAz, 1)
          piecesReflRingScratch.append = false
          piecesReflRingScratch.tubeLights = reflTubes
          const rw = !hideWheels && !off.has('wheels') && carWheels.prepare(reflTarget, reflView, undefined, false, 1, reflTubes)
          const rp = !showSource && falling.prepare(reflTarget, reflView, march.sun.s, (flags & MIRRORS) !== 0, undefined, undefined, undefined, false, piecesReflRingScratch)
          piecesReflPrepared = Boolean(rp)
          const reflected = showSource ? undefined : prepareHero(reflTarget, reflView, undefined, true)
          const rSource = showSource && prepareSourceDisplay(reflTarget, reflView, undefined, true)
          if (rw || rp || reflected || rSource) {
            reflColorAttach[0].view = reflTarget.color
            reflDepthAttach.view = reflTarget.depth
            const rpass = encoder.beginRenderPass(reflPassDesc)
            rpass.setViewport(0, 0, reflTarget.size[0], reflTarget.size[1], 0, 1)
            rpass.setScissorRect(0, 0, reflTarget.size[0], reflTarget.size[1])
            if (rw) carWheels.record(rpass)
            if (rp) falling.record(rpass)
            reflected?.frame.recordOpaque(rpass)
            if (rSource && sourceDisplay) sourceDisplay.record(rpass)
            if (rp) falling.recordGlass(rpass)
            if (rSource && sourceDisplay) sourceDisplay.recordGlass?.(rpass)
            if (reflected) recordHeroGlass(rpass, reflected)
            rpass.end()
            reflectedHeroFrame = reflected?.frame
            drawPodiumRefl = podiumRefl.prepareComposite(
              to.size,
              v,
              march.tubeLights.stageCenter,
              march.tubeLights.fadeRadius,
              march.tubeLights.floorGloss,
              march.tubeLights.darkBackdrop,
              overlayTemporal,
              march.knobs.values.podiumReflGain,
              march.knobs.values.podiumReflBlur,
            )
          }
        }
      }

      // Shared TBDR overlay pass (#165): run all CPU prep, queue.writeBuffer uploads, and crumbs-compute BEFORE
      // beginning ONE shared GPURenderPassEncoder over (to.color, to.depth) (plus velocityView when TSR is active).
      const shadeLight = Math.max(march.day, march.tubeLights.active ? 0.94 : 0.52)
      const drawShade = Boolean(shade && ph && !indoors && !off.has('under') && (ph.alive.things.length > 0 || ph.alive.chunks().length > 0) && shade.prepare(to, v, ph.shades(), ph.groundUnder, shadeLight, march.sun.s, overlayTemporal, march.knobs.values.contactShadowStrength, march.knobs.values.scorchGain, dynShadowRan))
      const drawTracks = Boolean(roadTracks && ph && !indoors && !off.has('under') && roadTracks.prepare(to, v, ph.groundUnder, overlayTemporal))
      const drawWheels = Boolean(!hideWheels && carWheels && !indoors && !off.has('wheels') && carWheels.prepare(to, v, overlayTemporal, true, 0))
      if (falling) falling.farCut = off.has('fineFar') ? 600 : Infinity
      piecesMainRingScratch.append = piecesReflPrepared
      piecesMainRingScratch.tubeLights = march.tubeLights.buffer
      const drawPieces = Boolean(!showSource && falling && !off.has('pieces') && !off.has('fine') && falling.prepare(to, v, march.sun.s, (flags & MIRRORS) !== 0, activeProbe ? undefined : encoder, indoors ? 3800 : undefined, overlayTemporal, true, piecesMainRingScratch))
      const mainHero = showSource ? undefined : prepareHero(to, v, overlayTemporal)
      const heroFrame = mainHero?.frame
      const drawSource = showSource && prepareSourceDisplay(to, v, overlayTemporal, false)
      // Generated cars drawn as their HSK1 meshes on the street (#961, `?huskCar=` / `?huskCars=`): intact voxel looks were hidden in collectAll.
      // Prepare the opaque scene-color snapshot for vehicle glass refraction on tier >= med (1x1 fallback + 0 copy cost on min/low, #2181).
      const husk = huskActive; let drawHusk = false
      const wantSceneColorCopy = Boolean(
        husk && !indoors && !podiumActive && !off.has('husk') && to.texture
        && isVehicleGlassRefractionEnabled(qualityTier, off),
      )
      const sceneColorSnap = sceneColorCopy.prepare(to.size[0], to.size[1], to.format, wantSceneColorCopy, to.allocSize)
      if (husk && !indoors && !podiumActive && !off.has('husk')) {
        heroSunScratch[0] = march.sun.s[0]; heroSunScratch[1] = march.sun.s[1]; heroSunScratch[2] = march.sun.s[2]; heroSunScratch[3] = 1
        const h = huskInputScratch; h.width = to.size[0]; h.height = to.size[1]; h.format = to.format; h.view = v; h.cameraCut = taaReset
        h.prevView = overlayTemporal?.prevView ?? undefined; h.prevAspect = overlayTemporal?.prevAspect
        h.temporal = overlayTemporal
        h.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO; h.writeVelocity = overlayTemporal?.writeVelocity ?? false
        h.sun = heroSunScratch; h.sunColour = march.overlaySun; h.ambient = march.overlayAmbient
        h.tubeLights = march.tubeLights.buffer; h.knobs = march.knobs.buffer
        huskWorldScratch.globals = march.globals
        huskWorldScratch.sunMap = march.sun.all
        huskWorldScratch.localLights = march.localLights.buffer
        if (envProbeNow) {
          huskWorldEnvProbeScratch.texture = envProbeNow.texture
          huskWorldEnvProbeScratch.sampler = envProbeNow.sampler
          huskWorldEnvProbeScratch.weight = 1
          huskWorldEnvProbeScratch.maxMip = envProbeNow.maxMip
          huskWorldEnvProbeScratch.exposureScale = 1
          huskWorldEnvProbeScratch.softboxGain = 1
          huskWorldScratch.envProbe = huskWorldEnvProbeScratch
        } else {
          huskWorldScratch.envProbe = null
        }
        if (skyLutActive && skyLut) {
          huskWorldSkyShScratch.shBuffer = skyLut.shBuffer
          huskWorldSkyShScratch.exposure = skyExposure
          huskWorldSkyShScratch.blend = dayFade * (1 - 0.90 * overcast)
          huskWorldScratch.skySh = huskWorldSkyShScratch
        } else {
          huskWorldScratch.skySh = null
        }
        huskWorldScratch.sceneColorTex = sceneColorSnap.view
        huskWorldScratch.sceneColorSampler = sceneColorSnap.sampler
        huskWorldScratch.sceneColorEnabled = sceneColorSnap.enabled
        huskWorldScratch.sceneColorUvScale = sceneColorSnap.uvScale
        huskWorldScratch.sceneColorUvClamp = sceneColorSnap.uvClamp
        h.world = huskWorldScratch
        h.sceneColorTex = sceneColorSnap.view
        h.sceneColorSampler = sceneColorSnap.sampler
        h.sceneColorEnabled = sceneColorSnap.enabled
        h.sceneColorUvScale = sceneColorSnap.uvScale
        h.sceneColorUvClamp = sceneColorSnap.uvClamp
        h.wheels = carWheels?.state
        h.rain = march.rain
        h.simTimeSec = seconds
        h.dtSec = dt
        h.reducedMotion = Boolean(huskReducedMotion?.matches)
        huskDetachedPiecesScratch.length = 0
        if (husk.sculptedModels?.length && ph?.moving.size) {
          for (const piece of ph.moving.values()) huskDetachedPiecesScratch.push(piece)
        }
        h.detachedPieces = huskDetachedPiecesScratch.length > 0 ? huskDetachedPiecesScratch : undefined
        huskLivePhRef = ph ?? null
        h.livePieceById = ph ? huskLivePieceLookup : undefined
        const riding = ph?.alive.riding
        const telem = ph?.alive.telemetry
        if (riding && telem) {
          huskDriverScratch.carKey = riding.id
          huskDriverScratch.rpm = telem.rpm
          huskDriverScratch.kmh = telem.kmh
          huskDriverScratch.gear = telem.gear
          huskDriverScratch.throttle = ph?.alive.wheelDrive?.throttle ?? 0
          h.driver = huskDriverScratch
        } else {
          h.driver = undefined
        }
        drawHusk = husk.prepare(huskInputScratch as HuskStreetInput)
        const wheelSparks = husk.wheelSparks?.()
        if (wheelSparks && wheelSparks.length > 0 && debris && !huskReducedMotion?.matches && dt > 0) {
          // Bound combined wheel-spark emission to the documented <= 96 sparks/sec peak across active corners (#2187, #2189).
          let totalRate = 0
          for (let i = 0; i < wheelSparks.length; i++) {
            if (wheelSparks[i].intensity > 0.01 && wheelSparks[i].rate > 0) totalRate += wheelSparks[i].rate
          }
          const cappedRate = Math.min(96, totalRate)
          huskWheelSparkAcc += dt * cappedRate
          const budget = Math.min(8, Math.floor(huskWheelSparkAcc))
          if (budget > 0) {
            huskWheelSparkAcc -= budget
            let left = budget
            for (let i = 0; i < wheelSparks.length && left > 0; i++) {
              const s = wheelSparks[i]
              if (s.intensity <= 0.01 || s.rate <= 0) continue
              const share = i === wheelSparks.length - 1
                ? left
                : Math.min(left, Math.max(1, Math.round((s.rate / Math.max(1e-3, totalRate)) * budget)))
              left -= share
              huskWheelSparkOptsScratch.speed = 65 + s.intensity * 55
              huskWheelSparkOptsScratch.lasts = 0.40 + s.intensity * 0.22
              huskWheelSparkOptsScratch.size = 0.14 + s.intensity * 0.05
              debris.spark(s.anchorWorld, share, huskWheelSparkOptsScratch)
            }
          }
        } else {
          huskWheelSparkAcc = 0
        }
      }
      if (ph?.alive.inside) {
        ph.alive.syncCockpitWindshield?.(v, to.size[0] / Math.max(1, to.size[1]))
      }
      const drawSigns = !podiumActive && !indoors && !off.has('signs') && (neighborhood?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), farModel.depth, overlayTemporal) ?? false)
      const drawWalkInSigns = !podiumActive && !indoors && !off.has('signs') && (walkInSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      const drawInteriorSigns = !podiumActive && !off.has('signs') && (interiorSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      let drawCrumbs = false
      if (debris && (seenFirst > 0 || eagerAll) && !indoors && !off.has('crumbs')) {
        // (crumbs and sparks bounce off what the picture shows, #166)
        debris.setDepthSource(off.has('crumbdepth') ? null : to.depth)
        debris.light(march.sun.s, march.day, shownDirect, march.overlaySun, march.overlayAmbient)
        debris.defer(overlayTemporal)
        debris.draw(encoder, to, v, overlayTemporal)
        drawCrumbs = debris.ready
      }
      const drawTubes = !indoors && march.tubeLights.prepare(to.size, v, overlayTemporal)
      // A race's checkpoint beacons (#704): added light, depth-tested against the world, no depth written.
      const drawBeacons = !indoors && !off.has('beacons') && (racing?.prepareBeacons(to, v, overlayTemporal) ?? false)
      // The street's lamps, stop signs and poles (#1450), lit as the pieces are.
      const furnishing = furnitureView()
      const drawFurniture = Boolean(furnishing && !indoors && !podiumActive && !off.has('furniture') && furnishing.prepare(to, v, { globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer }, { lit: march.lights, tint: streetLampTint(nightWeight(march.day)) }, farModel.depth, overlayTemporal))
      const sparkling = sparksView(), drawSparks = Boolean(sparkling && drawFurniture && !off.has('sparks') && sparkling.prepare(to, v, march.day, overlayTemporal))
      // Analytic overhead catenary wires (#836) + dynamic GPU spring-mass cloth street banners (#1561).
      let drawWires = false
      let drawBanners = false
      const bannersWanted = Boolean(
        !podiumActive && !indoors && march.tubeLights.darkBackdrop <= 0.01 && !isDebugOrPlain
        && clothBanners && clothBanners.count > 0 && !phone && !off.has('wind') && !off.has('banners')
        && ((frameInput.qualitySpec ?? qualitySpecFor(qualityTier, phone)).windField || query.get('wind') === '1' || query.get('banners') === '1'),
      )
      if ((catenaryWanted && catenaryWires && catenaryWires.count > 0) || bannersWanted) {
        const sunC = march.overlaySun
        const ambC = march.overlayAmbient
        const horC = march.overlayHorizon
        const fogC = march.overlayFogTint
        const fogAir = fogLvl * (1 - 0.85 * getSkyControls().fogLowLying * fogBank(fogLvl))
        const fogMix = Math.min(1, fogAir * 1.15 + march.rain * 0.55 + march.cloud * 0.35)
        const gMix = goldenHaze * (1 - fogMix)
        // Ground distant wire haze in shaded ambient + damped horizon/fog so wires never glow brighter than shadowed streets behind them (`froxelFog` also runs after `overlay-tbdr`).
        const hScale = 0.24 + 0.20 * fogMix
        catenaryHazeScratch[0] = ambC[0] * 0.32 + (horC[0] + (fogC[0] - horC[0]) * fogMix) * hScale + gMix * 0.14
        catenaryHazeScratch[1] = ambC[1] * 0.32 + (horC[1] + (fogC[1] - horC[1]) * fogMix) * hScale + gMix * 0.07
        catenaryHazeScratch[2] = ambC[2] * 0.32 + (horC[2] + (fogC[2] - horC[2]) * fogMix) * hScale - gMix * 0.03
        const hazeNear = fogLvl > 0.45 ? 240 : 360
        const hazeDensity = 0.00007 * aerialStrength + gMix * 0.00010 + fogAir * 0.00042 + march.rain * 0.00022
        catenarySunScratch[0] = sunC[0]; catenarySunScratch[1] = sunC[1]; catenarySunScratch[2] = sunC[2]
        catenaryAmbientScratch[0] = ambC[0]; catenaryAmbientScratch[1] = ambC[1]; catenaryAmbientScratch[2] = ambC[2]
        catenaryLightingScratch.sunDir = march.sun.s
        catenaryLightingScratch.hazeDensity = hazeDensity
        catenaryLightingScratch.hazeNear = hazeNear
        catenaryLightingScratch.day = march.day
        catenaryLightingScratch.goldenLow = shownLow * march.day * shownDirect * (1 - fogMix * 0.85)
        catenaryLightingScratch.fadeStart = phone ? 1100 : 1500
        catenaryLightingScratch.maxDist = phone ? 1900 : 2750
        if (catenaryWanted && catenaryWires && catenaryWires.count > 0) {
          drawWires = catenaryWires.prepare(to, v, catenaryLightingScratch as CatenaryLighting, farModel.depth, overlayTemporal)
        }
        if (bannersWanted && clothBanners) {
          drawBanners = clothBanners.prepare(to, v, catenaryLightingScratch as CatenaryLighting, overlayTemporal)
        }
      }
      lastCatenaryActive = drawWires
      const overlayMask = (drawShade ? 1 : 0) | (drawTracks ? 2 : 0) | (drawWheels ? 4 : 0) | (drawPieces ? 8 : 0) | ((drawSigns || drawWalkInSigns || drawInteriorSigns) ? 16 : 0) | (drawPeople ? 32 : 0) | (drawCrumbs ? 64 : 0) | (drawTubes ? 128 : 0) | (drawPodiumRefl ? 256 : 0) | (mainHero ? 512 : 0) | (drawBeacons ? 1024 : 0) | (drawWires ? 2048 : 0) | (drawSource ? 4096 : 0) | (drawHusk ? 8192 : 0) | (drawFurniture ? 16384 : 0) | (drawBanners ? 32768 : 0)
      overlayPasses.mask = overlayMask
      overlayPasses.merged = (drawShade ? 1 : 0) + (drawTracks ? 1 : 0) + (drawWheels ? 1 : 0) + (drawPieces ? 1 : 0) + ((drawSigns || drawWalkInSigns || drawInteriorSigns) ? 1 : 0) + (drawPeople ? 1 : 0) + (drawCrumbs ? 1 : 0) + (drawTubes ? 1 : 0) + (drawPodiumRefl ? 1 : 0) + (drawBeacons ? 1 : 0) + (drawWires ? 1 : 0) + (drawSource ? 1 : 0) + (drawHusk ? 1 : 0) + (drawFurniture ? 1 : 0) + (drawBanners ? 1 : 0)
      // TSR (`taa.ts`) and albedo-preserving bloom (`looks.ts` `brightAlbedo`) only read `surfaceAux` on marched
      // world pixels (`isMarchedDepth` / `lookIsMarched`), never overlays; skip the extra overlay aux geometry passes
      // unless a stylized look theme or DoF actually reads overlay `surfaceAux` (#957).
      const runOverlayAux = taaActive && overlayAuxNeeded && !off.has('heroAux')
      const drawHeroAux = Boolean(runOverlayAux && mainHero)
      const drawSourceAux = Boolean(runOverlayAux && !mainHero && drawSource && sourceDisplay)
      const drawHuskAux = Boolean(runOverlayAux && drawHusk && husk)
      const drawPeopleAux = Boolean(runOverlayAux && drawPeople && folk?.hasSkinned)
      const anyOverlayAux = drawHeroAux || drawSourceAux || drawHuskAux || drawPeopleAux
      const drawVoxelGlass = Boolean(drawPieces && falling?.hasGlass)
      const hasHeroGlass = Boolean(mainHero && mainHero.glassSkins.length > 0 && !off.has('heroGlass'))
      const copySceneColorForGlass = Boolean(sceneColorSnap.enabled && drawHusk && (husk?.hasGlass ?? true))
      const inlineCarplay = Boolean(overlayMask && !indoors && !off.has('pieces') && !off.has('carplay') && getCarplayUnit()?.prepareMips(encoder))
      // All active overlay-aux passes share `(march.surfaceAuxView, to.depth)` and auto-merge into 1 pass via RenderGraph (#1495).
      overlayPasses.passes = (overlayMask ? 1 : 0) + (drawCrumbs && !off.has('crumbsInline') ? 1 : 0) + (copySceneColorForGlass ? 1 : 0) + (anyOverlayAux ? 1 : 0)
      // GPU-driven Reversed-Z Hi-Z pyramid + compute culling for pieces and HSK1 street cars (#1495).
      // Scheduled through the declarative Render Graph before `overlay-tbdr` opens so `hiz-build` orders strictly before cull dispatches.
      const runPiecesCull = Boolean(drawPieces && falling && !activeProbe)
      const runHuskCull = Boolean(drawHusk && husk && husk.dispatchCull)
      if (runPiecesCull || runHuskCull) {
        const useHiZ = !indoors && !podiumActive && !off.has('hiz') && Boolean(to.depth)
        addOverlayCulling(overlayGraph, to, useHiZ ? hizPyramid : null, runPiecesCull ? falling : null, runHuskCull ? husk : null)
        accumOverlayFrameStats(overlayGraph.execute(encoder))
      }
      if (overlayMask) {
        if (indoors) {
          // Clear street-level world glass panes so exterior buildings never tint interior walls or NPCs via behindPane().
          clearPanesColorAttach[0].view = march.panes(to.allocSize ?? to.size)
          encoder.beginRenderPass(clearPanesPassDesc).end()
        }
        paceRan(PACE_GPU_PIECES_HERO)
        // Indoors, the exterior street backdrop was rendered at ground level into to.color; clear depth so the room
        // geometry at y = 420 m always renders cleanly over it and reveals the street only through storefront glass.
        const pass = overlayPass.begin(encoder, to.color, taaActive ? march.velocityView : null, to.depth, indoors, to.size)
        if (drawPodiumRefl && podiumRefl) podiumRefl.recordComposite(pass)
        if (drawShade && shade) shade.record(pass)
        if (drawTracks && roadTracks) roadTracks.record(pass)
        if (drawWheels && carWheels) carWheels.record(pass)
        if (drawPieces && falling) { falling.record(pass); drewPieces = true }
        heroFrame?.recordOpaque(pass)
        if (inlineCarplay) {
          getCarplayUnit()?.record(pass, to, v, seconds, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), farModel.depth, Boolean(taaActive && overlayTemporal.writeVelocity), overlayTemporal)
        }
        if (drawSource && sourceDisplay) sourceDisplay.record(pass)
        if (drawHusk && husk) husk.record(pass)
        if (drawFurniture) furnishing?.record(pass)
        if (drawSigns && neighborhood) neighborhood.recordSigns(pass)
        if (drawWalkInSigns && walkInSys) walkInSys.recordSigns(pass)
        if (drawInteriorSigns && interiorSys) interiorSys.recordSigns(pass)
        if (drawPeople && folk) folk.record(pass)
        if (drawWires && catenaryWires) catenaryWires.record(pass)
        if (drawBanners && clothBanners) clothBanners.record(pass)
        // The crumbs and all after them in a pass of their own, in the same order (main/overlay-pass.ts, #957).
        let tail = drawCrumbs && debris ? overlayPass.tail(encoder, pass, to.size, off.has('crumbsInline')) : pass
        if (drawCrumbs && debris) debris.record(tail)
        if (drawSparks) sparkling?.record(tail)
        if (drawTubes) march.tubeLights.record(tail)
        if (drawBeacons) racing?.recordBeacons(tail)
        // Opaque -> scene-color snapshot copy -> transparent vehicle glass split (#2181, tier >= med, 0 copy cost on min/low).
        if (copySceneColorForGlass) {
          sceneColorCopyEncoder = encoder
          sceneColorCopySrc = to.texture
          sceneColorCopySize = to.size
          tail = overlayPass.glass(encoder, tail, to.size, runSceneColorCopy)
          sceneColorCopyEncoder = null
          sceneColorCopySrc = null
        }
        // The glass last of all: it lays its nearest pane's depth, and whoever is behind it (the driver) is seen through it.
        if (drawSource && sourceDisplay) sourceDisplay.recordGlass?.(tail)
        if (drawHusk && husk) husk.recordGlass(tail)
        if (hasHeroGlass && mainHero) recordHeroGlass(tail, mainHero)
        if (drawVoxelGlass && falling) falling.recordGlass(tail)
        tail.end()
        if (anyOverlayAux) {
          // Declarative Render Graph auto-merges adjacent overlay-aux passes sharing `(surfaceAuxView, to.depth)` into ONE pass (#1495).
          overlayGraph.beginFrame()
          const auxColH = overlayGraph.importOutput('surface-aux', null, march.surfaceAuxView)
          const auxDepH = overlayGraph.importTexture('scene-depth', null, to.depth)
          const auxCol = [{ texture: auxColH, loadOp: 'load' as const, storeOp: 'store' as const }]
          const auxDep = { texture: auxDepH, depthReadOnly: true }
          if (drawHeroAux && mainHero) {
            overlayGraph.addPass({
              name: 'hero-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => mainHero.frame.recordAux(pass),
            })
          } else if (drawSourceAux && sourceDisplay) {
            overlayGraph.addPass({
              name: 'source-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => sourceDisplay.recordAux(pass),
            })
          }
          if (drawHuskAux && husk) {
            overlayGraph.addPass({
              name: 'husk-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => husk.recordAux(pass),
            })
          }
          if (drawPeopleAux && folk) {
            overlayGraph.addPass({
              name: 'people-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              execute: ({ pass }) => folk.recordAux(pass),
            })
          }
          accumOverlayFrameStats(overlayGraph.execute(encoder))
        }
        // On-demand scissored workbench shader probe pass reading final `to.depth` explicitly so occluded interior faces
        // can never overwrite frontmost visible surface samples regardless of driver early-Z behavior (#584).
        if (activeProbe && shaderProbeGpu && (drawShade || drawPieces || heroFrame)) {
          probeColorAttach[0].view = to.color
          const probePass = encoder.beginRenderPass(probePassDesc)
          probePass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
          probePass.setScissorRect(activeProbe.scissor[0], activeProbe.scissor[1], activeProbe.scissor[2], activeProbe.scissor[3])
          if (drawShade && shade) shade.probe(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          if (drawPieces && falling) {
            falling.probeSolid(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
            falling.probeGlass(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          }
          probePass.end()
          if (heroFrame) {
            heroProbeColorAttach[0].view = march.surfaceAuxView
            const heroProbe = encoder.beginRenderPass(heroProbePassDesc)
            heroProbe.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
            heroFrame.recordProbe(heroProbe, shaderProbeGpu, to.depth, activeProbe.scissor)
            heroProbe.end()
          }
        }
      }
      if (!overlayMask && !indoors && !off.has('pieces') && !off.has('carplay')) {
        drawCarplay(encoder, to, v, seconds, taaActive, overlayTemporal)
      }
      const census = overlayPasses.census
      census.streetCars = heroPosed.length - heroPieces.length
      census.heroCars = heroPieces.length
      census.heroInstances = mainHero ? heroFlatInstancesScratch.length : 0
      census.heroGlassy = mainHero ? mainHero.glassSkins.length : 0
      census.heroLod0 = mainHero ? heroLodCount0 : 0
      census.heroLod1 = mainHero ? heroLodCount1 : 0
      census.heroCalls = heroFrame ? heroFrame.drawn.calls : 0
      census.heroTriangles = heroFrame ? Math.round(heroFrame.drawn.triangles) : 0
      if (falling) {
        const ps = falling.stats()
        census.pieces = ps.total
        census.piecesVisible = drawPieces ? ps.visible : 0
        census.pieceFaces = drawPieces ? ps.faces : 0
      }
      // Froxel fog, contact grounding and the effects that only read depth follow the shared overlay pass.
      postFx.record(frameInput, resultScratch)

      // What the engine's plugins draw (plugins.ts `passes`): after the world and whoever is in it, before the wand's marker.
      if (!podiumActive) pluginDraws.draw(encoder, to, v, seconds)
      staff?.draw(encoder, to, v, seconds)
      if (activeProbe && shaderProbeGpu) { shaderProbeGpu.captureHdr(encoder, to.color); shaderProbeGpu.copyForReadback(encoder) }
      resultScratch.heroFrame = heroFrame; resultScratch.reflectedHeroFrame = reflectedHeroFrame; resultScratch.drewPieces = drewPieces
      resultScratch.lastCatenaryActive = lastCatenaryActive
      return resultScratch
    },
    renderGraph: overlayGraph,
    renderGraphStats: () => ({ ...overlayFrameStats }),
    carReflectionsStats: () => postFx.carReflectionsStats(),
    destroy() {
      sceneColorCopy.destroy()
      postFx.destroy()
      hizPyramid.destroy()
      overlayGraph.destroy()
    },
  }
}
