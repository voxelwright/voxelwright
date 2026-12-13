// Per-frame overlay, hero/street mesh, Studio Podium planar reflection, shared TBDR overlay pass,
// 3D froxel volumetric fog, and plugin draw orchestration extracted from `engine/page/main.ts` (#165, #584, #630).
import { ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import { huskStreet } from '../../../../../engine/page/husk-car.ts'
import { furnitureView, sparksView } from '../../../../../engine/page/street-furniture.ts'
import type { HuskStreet, HuskStreetInput } from '../../../../../engine/page/husk-street.ts'
import { FAR, NEAR, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { AmbientAirFrameParams } from '../../../../../engine/page/ambient-air.ts'
import { AERO_VORTEX_MIN_KMH, type DrivingVfxExhaust, type DrivingVfxInput } from '../../../../../engine/page/driving-vfx.ts'
import { isReducedMotion } from '../../../../../engine/page/hud-shell.ts'
import type { RacingRibbonInput } from '../../../../../engine/page/racing/racing-line.ts'
import type { CarPlay } from '../../../../../engine/page/carplay.ts'
import type { CatenaryLighting, CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { FroxelFogApplyParams, FroxelFogPass, FroxelFogUpdateParams, FroxelOrographicParams } from '../../../../../engine/page/froxel-fog.ts'
import type { VoxelCollisionWorld } from '../../../../../engine/page/gpu-particles.ts'
import type {
  HeroFrame,
  HeroInstance,
  HeroRenderer,
  HeroSkin,
  HeroTarget,
  HeroTemporal,
  HeroView,
  ShaderDebugView,
} from '../../../../../engine/page/hero-mesh.ts'
import { DOOR_BITS, type HeroPosed } from '../../../../../engine/page/hero-vehicle.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import { streetLampTint } from '../../../../../engine/page/lights.ts'
import { MIRRORS, MOON_DIRECT_SHARE, SHADOWS, type Marcher, type OverlayTemporal, type View } from '../../../../../engine/page/march.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { SourceDisplayInput, SourceDisplayPass } from '../../../../../engine/page/oracle-glb.ts'
import { PACE_GPU_PIECES_HERO, paceRan } from '../../../../../engine/page/pace-probe.ts'
import type { People } from '../../../../../engine/page/people.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import { createOverlayPass } from './overlay-pass.ts'
import type { Passes } from '../../../../../engine/page/plugins.ts'
import type { PodiumReflection } from '../../../../../engine/page/podium-refl.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import { createRenderGraph } from '../../../../../engine/page/render-graph.ts'
import { createHiZPyramid, type HiZSnapshot } from '../../../../../engine/page/hiz-cull.ts'
import { createContactShadowPass } from '../../../../../engine/page/gtao.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import type { QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { ShaderProbeGpu } from '../../../../../engine/page/shader-probe.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import { STREET_WHEEL_ID } from '../../../../../engine/page/vehicle-surface.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import { usesNativeDemod, type UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { Under } from '../../../../../engine/page/under.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import { SIDE } from '../../../../../engine/page/world.ts'
import { FROXEL_NIGHT_GROUND, FROXEL_NIGHT_SKY, STYLE_C, fogBank, fogBankDayAmount, fogBankWarmAmount, getSkyControls, nightWeight } from '../../../../../engine/page/style.ts'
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

interface HeroEntry {
  instance: HeroInstance
  depth: number
  dist: number
  /** The exterior a sub-mesh rides (its instance as first acquired), or null for an exterior. */
  parent: HeroInstance | null
}

interface HeroPrepResult {
  frame: HeroFrame
  glassSkins: readonly HeroSkin[]
}

type MutableHeroInstance = { -readonly [K in keyof HeroInstance]: HeroInstance[K] }

interface MutableHeroView {
  localLightOffset: [number, number, number]
  lampPhases: number
  vp: Float32Array
  origin: [number, number, number]
  eye: [number, number, number]
  sun: [number, number, number, number]
  sunColour: readonly [number, number, number, number]
  ambient: readonly [number, number, number, number]
  tubeAnchor: readonly [number, number, number]
  clipBelowY: number | undefined
  tubeLights: GPUBuffer
  knobs: GPUBuffer
  sky: {
    lut: Pick<SkyLut, 'skyView' | 'skyViewSampler' | 'shBuffer'>
    sun: readonly [number, number, number]
    exposure: number
    blend: number
  } | undefined
  envProbe: {
    texture: GPUTextureView
    sampler: GPUSampler
    weight: number
    maxMip: number
    exposureScale: number
    softboxGain: number
  } | undefined
  lighting: {
    globals: GPUBuffer
    sunMap: GPUTextureView
    localLights: GPUBuffer
    reflected: boolean
  }
  giActive: boolean
}

interface MutableHeroTarget {
  width: number
  height: number
  format: GPUTextureFormat
}

interface MutableHeroTemporal {
  ndcJitter: readonly [number, number]
  prevVP: Float32Array | undefined
  previousOrigin: [number, number, number]
  writeVelocity: boolean
  cameraCut: boolean
  main: boolean
}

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

interface MutableFroxelUpdateParams {
  view: View
  aspect: number
  time: number
  nearDist: number
  maxDist: number
  baseDensity: number
  heightDensity: number
  heightBase: number
  heightTop: number
  heightFalloff: number
  noiseAmount: number
  albedo: [number, number, number]
  extinctionScale: number
  sunDir: readonly [number, number, number]
  sunColor: [number, number, number]
  sunAnisotropy: number
  sunVisibility: number
  ambientSky: [number, number, number]
  ambientGround: [number, number, number]
  bankBreakup: number
  cloudShadowMap?: GPUTextureView | null
  cloudShadowStrength?: number
  rainCurtains?: number
  nightUrbanDome?: number
  neonBleedGain?: number
  coastalDrift?: number
  temporalAlpha: number
  dt: number
  temporalJitter: boolean
  reset: boolean
  injectTimestampWrites: GPUComputePassTimestampWrites | undefined
  integrateTimestampWrites: GPUComputePassTimestampWrites | undefined
}

interface MutableFroxelApplyParams {
  target: GPUTextureView
  format: GPUTextureFormat
  depth: GPUTextureView
  farDepth: GPUTextureView | null
  viewportSize: readonly [number, number]
  skyWeight: number
  view?: View
  aspect?: number
  withReactive?: boolean
}

const FOUR_PI = 12.5663706
const ZERO_V3: readonly [number, number, number] = [0, 0, 0]
const NDC_ZERO: readonly [number, number] = [0, 0]

const vpViewScratch = new Float32Array(16)
const vpProjScratch = new Float32Array(16)

function writeViewProjection(out: Float32Array, c: View, aspect: number, near: number, _far: number): Float32Array {
  const f = 1 / c.tanHalf
  const bx = -c.forward[0], by = -c.forward[1], bz = -c.forward[2]
  const rx = c.right[0], ry = c.right[1], rz = c.right[2]
  const ux = c.up[0], uy = c.up[1], uz = c.up[2]
  const ex = c.eye[0], ey = c.eye[1], ez = c.eye[2]

  vpViewScratch[0] = rx; vpViewScratch[1] = ux; vpViewScratch[2] = bx; vpViewScratch[3] = 0
  vpViewScratch[4] = ry; vpViewScratch[5] = uy; vpViewScratch[6] = by; vpViewScratch[7] = 0
  vpViewScratch[8] = rz; vpViewScratch[9] = uz; vpViewScratch[10] = bz; vpViewScratch[11] = 0
  vpViewScratch[12] = -(rx * ex + ry * ey + rz * ez)
  vpViewScratch[13] = -(ux * ex + uy * ey + uz * ez)
  vpViewScratch[14] = -(bx * ex + by * ey + bz * ez)
  vpViewScratch[15] = 1

  vpProjScratch[0] = f / aspect; vpProjScratch[1] = 0; vpProjScratch[2] = 0; vpProjScratch[3] = 0
  vpProjScratch[4] = 0; vpProjScratch[5] = f; vpProjScratch[6] = 0; vpProjScratch[7] = 0
  vpProjScratch[8] = 0; vpProjScratch[9] = 0; vpProjScratch[10] = 0; vpProjScratch[11] = -1
  vpProjScratch[12] = 0; vpProjScratch[13] = 0; vpProjScratch[14] = near; vpProjScratch[15] = 0

  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += vpProjScratch[k * 4 + row] * vpViewScratch[col * 4 + k]
      out[col * 4 + row] = sum
    }
  }
  return out
}

const compareDepthDesc = (a: HeroEntry, b: HeroEntry): number => b.depth - a.depth
const compareDistAsc = (a: HeroEntry, b: HeroEntry): number => a.dist - b.dist

const froxelGeoLerp = (night: number, dayLevel: number, fogDayT: number): number =>
  night * Math.pow(Math.max(dayLevel, 1e-6) / night, fogDayT)

function copyHeroInstanceOpaque(dst: MutableHeroInstance, src: HeroInstance): HeroInstance {
  dst.skin = src.skin
  dst.worldMat = src.worldMat
  dst.deform = src.deform
  dst.deformScale = src.deformScale
  dst.deformOrigin = src.deformOrigin
  dst.live = src.live
  dst.planes = src.planes
  dst.sheetThickness = src.sheetThickness
  dst.ejected = src.ejected
  dst.hasEngineBay = src.hasEngineBay
  dst.frontZ = src.frontZ
  dst.frontNegative = src.frontNegative
  dst.paintTint = src.paintTint
  dst.paintMaterialId = src.paintMaterialId
  dst.lampMask = src.lampMask
  dst.glassCrack = src.glassCrack
  dst.crackCenter = src.crackCenter
  dst.heatGain = src.heatGain
  dst.surface = src.surface
  dst.rain = src.rain
  dst.partMask = src.partMask
  dst.opaqueGlass = true
  dst.coarse = src.coarse
  dst.cabin = src.cabin
  dst.wrecked = src.wrecked
  dst.strobes = src.strobes
  dst.livery = src.livery
  dst.liveryOn = src.liveryOn
  dst.lamps = src.lamps
  dst.doorFLOpen = src.doorFLOpen
  dst.doorFLHinge = src.doorFLHinge
  return dst
}

/**
 * Builds the zero-allocation per-frame overlay, hero/street mesh, Studio Podium reflection,
 * shared TBDR overlay pass, 3D froxel fog, and plugin draw orchestrator.
 */
export function createOverlayRenderer(deps: OverlayRendererDeps): OverlayRenderer {
  const {
    device,
    sceneFormat,
    canvas,
    phone,
    query,
    off,
    march,
    farModel,
    billowsAsked,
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
    getAmbientAir,
    getDrivingVfx,
    ensureDrivingVfx,
    getRacingRibbon,
    ensureRacingRibbon,
    getRoosterParticles,
    getShallowWaterWakes,
    ensureShallowWaterWakes,
    getDebrisParticles,
    getGpuSmokeGrid,
    getGpuSdfSculpt,
    getVolClouds,
    getWorld,
    groundAtM,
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
    getFroxelFogNeedsReset,
    setFroxelFogNeedsReset,
    shedding,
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

  // Persistent probe & froxel-carry state across frames.
  let heroLodCount0 = 0, heroLodCount1 = 0
  let lastProbeHero: object | undefined
  let lastHuskProbePiece: Piece | undefined
  let lastProbePosX = NaN
  let lastProbePosY = NaN
  let lastProbePosZ = NaN
  let fogCarried = 0
  let fogCarriedDt = 0
  let lastCatenaryActive = false

  // Pre-allocated scratch containers for zero per-frame heap allocations.
  const heroPiecesScratch: Piece[] = []
  const heroPosedScratch: HeroPosed[] = []
  const heroGlassSkinSet = new Set<object>()
  /** Exteriors this frame drew with opaque glass over `HERO_GLASS_MAX`: their cabins are hidden behind it. */
  const heroOpaqueParents = new Set<HeroInstance>()
  const ZERO3: readonly [number, number, number] = [0, 0, 0]
  type MutableExhaust = { pos: readonly [number, number, number]; dir: readonly [number, number, number]; boost: boolean; strength: number; phase: number }
  const drivingExhaustPool: MutableExhaust[] = Array.from({ length: 4 }, () => ({ pos: ZERO3, dir: ZERO3, boost: true, strength: 0, phase: 0 }))
  const drivingExhaustScratch: DrivingVfxExhaust[] = []
  const drivingVfxInputScratch: {
    view: View | null; target: Offscreen | null; dt: number; worldRate: number; time: number
    day: number; rain: number; fog: number; speedKmh: number
    aeroAnchors: readonly (readonly [number, number, number])[] | null
    carForward: readonly [number, number, number] | null
    cornerLoad: number; exhausts: DrivingVfxExhaust[]
    lowTier: boolean; reducedMotion: boolean; ndcJitter: readonly [number, number]
  } = {
    view: null, target: null, dt: 0, worldRate: 1, time: 0,
    day: 1, rain: 0, fog: 0, speedKmh: 0,
    aeroAnchors: null, carForward: null, cornerLoad: 0, exhausts: drivingExhaustScratch,
    lowTier: false, reducedMotion: false, ndcJitter: NDC_ZERO,
  }
  const racingRibbonInputScratch: {
    view: View | null; target: Offscreen | null
    lineCells: Float64Array | null; carPosCells: readonly [number, number, number] | null
    speedMps: number; ground: (xM: number, zM: number) => number | null
    time: number; day: number; rain: number; ndcJitter: readonly [number, number]
  } = {
    view: null, target: null, lineCells: null, carPosCells: null,
    speedMps: 0, ground: groundAtM ?? (() => null),
    time: 0, day: 1, rain: 0, ndcJitter: NDC_ZERO,
  }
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
    ndcJitter: NDC_ZERO,
    prevVP: undefined,
    previousOrigin: heroOriginScratch,
    writeVelocity: false,
    cameraCut: false,
    main: true,
  }
  const heroTemporalReflScratch: MutableHeroTemporal = {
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
  }
  const huskInputScratch: { -readonly [K in keyof HuskStreetInput]?: HuskStreetInput[K] } = {
    world: huskWorldScratch,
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

  const fSunColScratch: [number, number, number] = [0, 0, 0]
  const fAmbSkyScratch: [number, number, number] = [0, 0, 0]
  const fAmbGndScratch: [number, number, number] = [0, 0, 0]
  const fAlbedoScratch: [number, number, number] = [0, 0, 0]
  const v4AnchorScratch: [number, number, number] = [0, 0, 0]
  const v4WindScratch: [number, number] = [4.5, 2.8]
  const v4WindCellsXZScratch: [number, number] = [45, 28]
  const v4Wind3Scratch: [number, number, number] = [4.5, 0, 2.8]
  const v4SdfOriginScratch: [number, number, number] = [0, 0, 0]
  const v4VoxOriginScratch: [number, number, number] = [0, 0, 0]
  const v4VoxWrapScratch: [number, number, number] = [0, 0, 0]
  const v4VoxGridScratch: [number, number, number] = [0, 0, 0]
  const v4VoxelWorldScratch = {
    poolBuffer: null as unknown as GPUBuffer,
    topBuffer: null as unknown as GPUBuffer,
    origin: v4VoxOriginScratch,
    wrap: v4VoxWrapScratch,
    grid: v4VoxGridScratch,
    slots: 0,
  }
  const froxelInjectTsScratch: GPUComputePassTimestampWrites = {
    querySet: null as unknown as GPUQuerySet,
    beginningOfPassWriteIndex: 16,
  }
  const froxelIntegrateTsScratch: GPUComputePassTimestampWrites = {
    querySet: null as unknown as GPUQuerySet,
    endOfPassWriteIndex: 17,
  }
  const froxelUpdateParamsScratch: MutableFroxelUpdateParams = {
    view: null as unknown as View,
    aspect: 1,
    time: 0,
    nearDist: 110,
    maxDist: 6000,
    baseDensity: 0,
    heightDensity: 0,
    heightBase: 0,
    heightTop: 1200,
    heightFalloff: 360,
    noiseAmount: 0.12,
    bankBreakup: 0,
    albedo: fAlbedoScratch,
    extinctionScale: 1.0,
    sunDir: ZERO_V3,
    sunColor: fSunColScratch,
    sunAnisotropy: 0.65,
    sunVisibility: 1.0,
    ambientSky: fAmbSkyScratch,
    ambientGround: fAmbGndScratch,
    temporalAlpha: 0.10,
    dt: 0,
    temporalJitter: true,
    reset: false,
    injectTimestampWrites: undefined,
    integrateTimestampWrites: undefined,
  }
  const froxelApplyParamsScratch: MutableFroxelApplyParams = {
    target: null as unknown as GPUTextureView,
    format: sceneFormat,
    depth: null as unknown as GPUTextureView,
    farDepth: null,
    viewportSize: ZERO_V3 as unknown as readonly [number, number],
    skyWeight: 0,
    view: undefined,
    aspect: 1,
  }
  const ambientAirParamsScratch: { -readonly [K in keyof AmbientAirFrameParams]: AmbientAirFrameParams[K] } = {
    view: null as unknown as View,
    target: null as unknown as Offscreen,
    dt: 0,
    worldRate: 1,
    day: 1,
    sunDir: ZERO_V3,
    sunDirect: 1,
    sunColor: [1, 1, 1],
    fillColor: [0.3, 0.35, 0.45],
    rain: 0,
    cloud: 0,
    fog: 0,
    tier: 'high',
    phone,
    groundY: undefined,
    groundSlope: 0,
    seaY: 0,
    coastalWeight: 1,
    ndcJitter: NDC_ZERO,
    march,
  }

  const resultScratch: OverlayDrawResult = {
    heroFrame: undefined,
    reflectedHeroFrame: undefined,
    drewPieces: false,
    lastCatenaryActive: false,
    froxelFogRan: false,
    deferredFroxelSkyWeight: null,
  }
  const overlayGraph = createRenderGraph(device, { cullUnused: false, mergePasses: true })
  const hizPyramid = createHiZPyramid(device, { maxWidth: phone ? 256 : 512, maxHeight: phone ? 128 : 256 })
  const contactShadows = createContactShadowPass(device, sceneFormat)
  const contactQuery = query.get('contact')
  const contactProjScratch = {
    tanHalfFovY: 0.7,
    aspect: 1,
    near: NEAR,
    far: FAR,
    right: ZERO_V3 as readonly [number, number, number],
    up: ZERO_V3 as readonly [number, number, number],
    forward: ZERO_V3 as readonly [number, number, number],
  }
  const contactPrepScratch = {
    depth: null as unknown as GPUTextureView,
    vis1: null as GPUTextureView | null,
    renderSize: ZERO_V3 as unknown as readonly [number, number],
    projParams: contactProjScratch,
    sunDir: ZERO_V3 as readonly [number, number, number],
    strength: 1,
    jitter: ZERO_V3 as unknown as readonly [number, number],
  }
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
  const piecesMainRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  const piecesReflRingScratch = { append: false, tubeLights: march.tubeLights.buffer }
  // Pre-allocated mutable V4 compute/draw parameter structs (zero per-frame heap allocations, #1568).
  const v4SwStepScratch = { eye: ZERO_V3 as readonly [number, number, number], dt: 0, time: 0, seaLevel: 0, rain: 0, reset: false }
  const v4SwDrawScratch = {
    view: null as unknown as View,
    size: [1, 1] as readonly [number, number],
    depthView: null as unknown as GPUTextureView,
    time: 0,
    sunDir: ZERO_V3 as readonly [number, number, number],
    day: 1,
    seaLevel: 0,
    rain: 0,
    puddleY: 0,
    windXZ: [4.5, 2.8] as readonly [number, number],
    bayOn: false,
    withReactive: false,
  }
  const v4DebrisStepScratch = {
    dt: 0,
    camera: null as unknown as View,
    viewport: [1, 1] as readonly [number, number],
    anchor: ZERO_V3 as readonly [number, number, number],
    groundY: 0,
    groundBounce: false,
    collisionDepth: undefined as GPUTextureView | undefined,
    screenBounce: true,
    voxelWorld: null as VoxelCollisionWorld | null,
    wind: ZERO_V3 as readonly [number, number, number],
    sun: ZERO_V3 as readonly [number, number, number],
    day: 1,
    softDepthRange: 2.5,
    turbulence: 8,
  }
  const v4DebrisDrawScratch = { depth: null as unknown as GPUTextureView, withReactive: false }
  const v4SmokeStepScratch = {
    eye: ZERO_V3 as readonly [number, number, number],
    dt: 0,
    time: 0,
    windXZ: [45, 28] as readonly [number, number],
    voxelWorld: null as VoxelCollisionWorld | null,
    reset: false,
  }
  const v4SmokeDrawScratch = {
    view: null as unknown as View,
    size: [1, 1] as readonly [number, number],
    depthView: null as unknown as GPUTextureView,
    time: 0,
    sunDir: ZERO_V3 as readonly [number, number, number],
    day: 1,
    withReactive: false,
  }
  const v4SdfStepScratch = {
    origin: ZERO_V3 as readonly [number, number, number],
    voxelWorld: null as VoxelCollisionWorld | null,
  }
  const v4SdfDrawScratch = {
    view: null as unknown as View,
    size: [1, 1] as readonly [number, number],
    depthView: null as unknown as GPUTextureView,
    time: 0,
    sunDir: ZERO_V3 as readonly [number, number, number],
    day: 1,
    withReactive: false,
  }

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
        worldRate = 1,
        qualityTier = 'high',
        groundY,
        groundSlope = 0,
        aspect,
        flags,
        indoors,
        podiumActive,
        podiumDarkroom,
        studioDarkBackdrop,
        isDebugOrPlain,
        cameraCut,
        taaActive,
        overlayAuxNeeded = false,
        taaReset,
        upscaleActive,
        upscaleMode,
        jitter,
        fogLvl,
        overcast,
        goldenHaze,
        twilight,
        dayFade,
        physSun,
        skyLutActive,
        giActive,
        skyExposure,
        aerialStrength,
        shownDirect,
        shownLow,
        lampPhases,
        drawPeople,
        catenaryWanted,
        froxelFogActive,
        timedBase,
        timedPace,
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

  let froxelFogRan = false
      let deferredFroxelSkyWeight: number | null = null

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
      const drawShade = Boolean(shade && ph && !indoors && !off.has('under') && (ph.alive.things.length > 0 || ph.alive.chunks().length > 0) && shade.prepare(to, v, ph.shades(), ph.groundUnder, shadeLight, march.sun.s, overlayTemporal, march.knobs.values.contactShadowStrength, march.knobs.values.scorchGain))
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
      const husk = huskActive; let drawHusk = false
      if (husk && !indoors && !podiumActive && !off.has('husk')) {
        heroSunScratch[0] = march.sun.s[0]; heroSunScratch[1] = march.sun.s[1]; heroSunScratch[2] = march.sun.s[2]; heroSunScratch[3] = 1
        const h = huskInputScratch; h.width = to.size[0]; h.height = to.size[1]; h.format = to.format; h.view = v; h.cameraCut = taaReset
        h.prevView = overlayTemporal?.prevView ?? undefined; h.prevAspect = overlayTemporal?.prevAspect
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
        h.world = huskWorldScratch
        h.wheels = carWheels?.state
        h.rain = march.rain
        drawHusk = husk.prepare(huskInputScratch as HuskStreetInput)
      }
      const drawSigns = !podiumActive && !indoors && !off.has('signs') && (neighborhood?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), farModel.depth, overlayTemporal) ?? false)
      const drawWalkInSigns = !podiumActive && !indoors && !off.has('signs') && (walkInSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      const drawInteriorSigns = !podiumActive && !off.has('signs') && (interiorSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      let drawCrumbs = false
      if (debris && (seenFirst > 0 || eagerAll) && !indoors && !off.has('crumbs')) {
        // (crumbs and sparks bounce off what the picture shows, #166)
        debris.setDepthSource(off.has('crumbdepth') ? null : to.depth)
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
      const inlineCarplay = Boolean(overlayMask && !indoors && !off.has('pieces') && !off.has('carplay') && getCarplayUnit()?.prepareMips(encoder))
      // All active overlay-aux passes share `(march.surfaceAuxView, to.depth)` and auto-merge into 1 pass via RenderGraph (#1495).
      overlayPasses.passes = (overlayMask ? 1 : 0) + (drawCrumbs && !off.has('crumbsInline') ? 1 : 0) + (anyOverlayAux ? 1 : 0)
      // GPU-driven Reversed-Z Hi-Z pyramid + compute culling for pieces and HSK1 street cars (#1495).
      // Scheduled through the declarative Render Graph before `overlay-tbdr` opens so `hiz-build` orders strictly before cull dispatches.
      const runPiecesCull = Boolean(drawPieces && falling && !activeProbe)
      const runHuskCull = Boolean(drawHusk && husk && husk.dispatchCull)
      if (runPiecesCull || runHuskCull) {
        const useHiZ = !indoors && !podiumActive && !off.has('hiz') && Boolean(to.depth)
        let hizSnapshot: HiZSnapshot | null = null
        overlayGraph.beginFrame()
        const sceneDepthH = useHiZ ? overlayGraph.importTexture('scene-depth-hiz', null, to.depth) : null
        const hizOutH = useHiZ ? overlayGraph.importTexture('hiz-pyramid', null, hizPyramid.dummyView) : null
        if (useHiZ && sceneDepthH !== null && hizOutH !== null) {
          overlayGraph.addPass({
            name: 'hiz-build',
            kind: 'custom',
            reads: [sceneDepthH],
            writes: [hizOutH],
            sideEffect: true,
            execute: ({ encoder: enc }) => {
              hizSnapshot = hizPyramid.build(enc, to.depth, to.size[0], to.size[1])
            },
          })
        }
        if (runPiecesCull && falling) {
          overlayGraph.addPass({
            name: 'pieces-gpu-cull',
            kind: 'custom',
            reads: hizOutH !== null ? [hizOutH] : undefined,
            sideEffect: true,
            execute: ({ encoder: enc }) => {
              falling.dispatchCull(enc, hizSnapshot)
            },
          })
        }
        if (runHuskCull && husk) {
          overlayGraph.addPass({
            name: 'husk-gpu-cull',
            kind: 'custom',
            reads: hizOutH !== null ? [hizOutH] : undefined,
            sideEffect: true,
            execute: ({ encoder: enc }) => {
              husk.dispatchCull?.(enc, hizSnapshot)
            },
          })
        }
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
        const tail = drawCrumbs && debris ? overlayPass.tail(encoder, pass, to.size, off.has('crumbsInline')) : pass
        if (drawCrumbs && debris) debris.record(tail)
        if (drawSparks) sparkling?.record(tail)
        if (drawTubes) march.tubeLights.record(tail)
        if (drawBeacons) racing?.recordBeacons(tail)
        // The glass last of all: it lays its nearest pane's depth, and whoever is behind it (the driver) is seen through it.
        if (drawSource && sourceDisplay) sourceDisplay.recordGlass?.(tail)
        if (drawHusk && husk) husk.recordGlass(tail)
        if (hasHeroGlass && mainHero) recordHeroGlass(tail, mainHero)
        if (drawVoxelGlass && falling) falling.recordGlass(tail)
        tail.end()
        if (anyOverlayAux) {
          // Declarative Render Graph auto-merges adjacent overlay-aux passes sharing `(surfaceAuxView, to.depth)` into ONE pass (#1495).
          overlayGraph.beginFrame()
          const auxColH = overlayGraph.importTexture('surface-aux', null, march.surfaceAuxView)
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
              sideEffect: true,
              execute: ({ pass }) => mainHero.frame.recordAux(pass),
            })
          } else if (drawSourceAux && sourceDisplay) {
            overlayGraph.addPass({
              name: 'source-aux',
              kind: 'render',
              colorAttachments: auxCol,
              depthStencilAttachment: auxDep,
              viewport: to.size,
              sideEffect: true,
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
              sideEffect: true,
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
              sideEffect: true,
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
      // Before the fog: smoke's solid flames write depth, and the fog's composite finds its depth edges in `prepareApply`.
      const reactiveView = taaActive && taaPass ? taaPass.reactiveTarget(to.allocSize ?? to.size) : null
      let reactiveWritten = false
      let drawPuffs = false
      if (smoke) {
        smoke.billowsEnabled = billowsAsked && !off.has('billows')
        // Smoke, steam and flames are effects, not surfaces: debug views leave them out (#584).
        if (!indoors && !off.has('puffs') && (falling?.debugView ?? 'beauty') === 'beauty') {
          drawPuffs = smoke.prepare(encoder, to, v, taaActive ? march.velocityView : null, overlayTemporal, reactiveView, true)
          if (smoke.billowsWroteReactive) reactiveWritten = true
        }
      }

      // Merge adjacent colour-only depth-reading passes (puffs, combat-tools, froxel-fog) into ONE render pass (#1182):
      // hoist `march.updateFroxelFog` + `froxelFog.prepareApply` compute work before opening the shared pass.
      let drawFroxel = false
      if (froxelFogActive && froxelFog && !studioDarkBackdrop) {
        march.localLights.feedFroxel(froxelFog, 64)
        const cloudMist = Math.max(0, march.cloud - 0.15)
        const weatherBlend = Math.min(1, fogLvl * 2.5 + march.rain * 2.0 + cloudMist * 2.0)
        const clearGolden = goldenHaze * (1 - weatherBlend)
        // froxel-fog.ts multiplies ambientSky/ambientGround by INV_4PI (1 / 12.566): the day's ambient is scaled by 4*PI
        // for cool coastal mist, while night fog stays moody, dark navy (unscaled). Day and night were switched at
        // day = 0.03, a step of about x17 (#407): they are now blended through twilight, the ambient geometrically so
        // that each moment of dawn is the same small ratio brighter than the one before.
        const fogDayT = Math.max(0, Math.min(1, twilight / 0.5))
        const fogDayBlend = fogDayT * fogDayT * (3 - 2 * fogDayT)
        // Style C (#1051): fog keeps to a low bank over the water instead of filling the whole view (`fogLowLying`).
        // Style C (#1160): daytime/dawn bank reach, breakup and extra gap clarity (`fogLowDay`) stay zero at night (#1117).
        const skyC = getSkyControls()
        const fogLow = skyC.fogLowLying * fogBank(fogLvl)
        const fogLowDay = fogBankDayAmount(skyC, fogLvl, fogDayBlend)
        const baseDens = fogLvl * (0.00095 + 0.00145 * fogLvl) * (1 - 0.9 * fogLow - 0.1 * fogLowDay) + march.rain * 0.00075 + cloudMist * 0.00025 + clearGolden * 0.000032
        const heightDens = fogLvl * (0.0049 + 0.0048 * fogLvl) + march.rain * 0.0014 + cloudMist * 0.00045 + clearGolden * 0.00014
        // Push fog onset past the immediate foreground (13 m in dense coastal fog, 19 m in light mist, 16 m in golden haze) so the
        // hero vehicle stays razor-crisp while mid-ground SF city blocks dissolve smoothly into atmospheric depth.
        const nearDist = fogLvl > 0.45 ? Math.round(190 - 65 * Math.min(1, (fogLvl - 0.45) / 0.45)) : (fogLvl > 0.05 ? 190 : (clearGolden > 0.04 ? 160 : 110))
        const wNoise = fogLvl > 0.05 ? 0.65 : (march.rain > 0.05 ? 0.52 : (weatherBlend > 0.05 ? 0.32 : 0.12))
        const sunVis = Math.max(0, (1.0 - fogLvl * 0.85) * (1.0 - march.rain * 0.55) * (1.0 - march.cloud * 0.35))
        const sunAniso = (0.65 - 0.12 * clearGolden) * (1.0 - fogLvl) + 0.25 * fogLvl
        const sunMul = march.day * shownDirect * (1.0 - fogLvl * 0.65) * (1.0 - march.rain * 0.45) * (1.0 - march.cloud * 0.30)
        const lowMix = shownLow * (1.0 - fogLvl * 0.85)
        const daySunR = ((3.4 + 1.55 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.84 * fogLvl) * sunMul
        const daySunG = ((3.4 - 0.55 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.88 * fogLvl) * sunMul
        const daySunB = ((3.4 - 1.85 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.95 * fogLvl) * sunMul
        const nightSunR = 0.055 * MOON_DIRECT_SHARE * march.moon.light
        const nightSunG = 0.075 * MOON_DIRECT_SHARE * march.moon.light
        const nightSunB = 0.13 * MOON_DIRECT_SHARE * march.moon.light
        fSunColScratch[0] = nightSunR + (daySunR - nightSunR) * fogDayBlend
        fSunColScratch[1] = nightSunG + (daySunG - nightSunG) * fogDayBlend
        fSunColScratch[2] = nightSunB + (daySunB - nightSunB) * fogDayBlend
        const dayLit = 0.16 + 0.84 * twilight
        const rainDim = 1.0 - 0.24 * march.rain
        // Clear golden-hour air ambient in-scatter stays warm-neutral (B/R <= 1.0) so distant shaded roads
        // never accumulate a blue haze cast when looking away from the low sun (#810).
        const coolSkyR = (0.66 * (1.0 - fogLvl) + 0.84 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.16 * clearGolden)
        const coolSkyG = (0.72 * (1.0 - fogLvl) + 0.88 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.24 * clearGolden)
        const coolSkyB = (0.80 * (1.0 - fogLvl) + 0.95 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.34 * clearGolden)
        // Style C (#1117 round 4): the night ends of these blends turn cobalt at full night (style.ts FROXEL_NIGHT_SKY / _GROUND),
        // by the night weight, so dusk and the switch off keep exactly today's.
        const froxelNight = STYLE_C ? nightWeight(march.day) : 0
        fAmbSkyScratch[0] = froxelGeoLerp(0.09 + (FROXEL_NIGHT_SKY[0] - 0.09) * froxelNight, coolSkyR, fogDayT)
        fAmbSkyScratch[1] = froxelGeoLerp(0.12 + (FROXEL_NIGHT_SKY[1] - 0.12) * froxelNight, coolSkyG, fogDayT)
        fAmbSkyScratch[2] = froxelGeoLerp(0.21 + (FROXEL_NIGHT_SKY[2] - 0.21) * froxelNight, coolSkyB, fogDayT)
        fAmbGndScratch[0] = froxelGeoLerp(0.08 + (FROXEL_NIGHT_GROUND[0] - 0.08) * froxelNight, coolSkyR * (0.78 + 0.35 * clearGolden), fogDayT)
        fAmbGndScratch[1] = froxelGeoLerp(0.09 + (FROXEL_NIGHT_GROUND[1] - 0.09) * froxelNight, coolSkyG * (0.79 + 0.18 * clearGolden), fogDayT)
        fAmbGndScratch[2] = froxelGeoLerp(0.13 + (FROXEL_NIGHT_GROUND[2] - 0.13) * froxelNight, coolSkyB * (0.81 - 0.14 * clearGolden), fogDayT)
        fAlbedoScratch[0] = 0.92 + 0.08 * clearGolden
        fAlbedoScratch[1] = 0.94 - 0.02 * clearGolden
        fAlbedoScratch[2] = 0.97 - 0.18 * clearGolden
        // Style C dawn bank (C-03, #1160): a low sun lights the bank warm ivory-cream (R > G > B, not yellow or cool grey). 0 with the switch off and at night.
        const bankWarm = fogBankWarmAmount(skyC, march.sun.s[1], fogLvl, fogDayBlend)
        if (bankWarm > 0) {
          fSunColScratch[0] *= 1 + 0.44 * bankWarm; fSunColScratch[1] *= 1 + 0.10 * bankWarm; fSunColScratch[2] *= 1 - 0.44 * bankWarm
          fAmbSkyScratch[0] *= 1 + 0.32 * bankWarm; fAmbSkyScratch[1] *= 1 + 0.08 * bankWarm; fAmbSkyScratch[2] *= 1 - 0.26 * bankWarm
          fAmbGndScratch[0] *= 1 + 0.32 * bankWarm; fAmbGndScratch[1] *= 1 + 0.08 * bankWarm; fAmbGndScratch[2] *= 1 - 0.26 * bankWarm
          fAlbedoScratch[0] = Math.min(1, fAlbedoScratch[0] + 0.03 * bankWarm)
          fAlbedoScratch[2] = Math.max(0.5, fAlbedoScratch[2] - 0.04 * bankWarm)
        }
        const fogSkyWeight = Math.min(1, Math.max(0, fogLvl * 1.15 + march.rain * 0.65 + cloudMist * 0.45))
        // Quality step `fogHalfRate` (res-governor.ts): the volume is refreshed every other frame and composited every
        // frame; its temporal blend carries the frame between (a reset always refreshes).
        const froxelFogNeedsReset = getFroxelFogNeedsReset()
        const fogRefresh = froxelFogNeedsReset || taaReset || !shedding('fogHalfRate') || fogCarried >= 1
        if (!fogRefresh) { fogCarried++; fogCarriedDt += dt }
        if (fogRefresh) {
          froxelUpdateParamsScratch.view = v; froxelUpdateParamsScratch.aspect = aspect
          froxelUpdateParamsScratch.time = seconds; froxelUpdateParamsScratch.nearDist = nearDist
          // Style C (#1160): a daytime/dawn low bank reaches out past the usual 600 m (`fogBankReach`) and breaks into banks (`fogBankBreakup`), leaving night fog (#1117) untouched.
          froxelUpdateParamsScratch.maxDist = skyC.fogBankReach > 600 ? 6000 + (skyC.fogBankReach * 10 - 6000) * fogLowDay : 6000
          froxelUpdateParamsScratch.bankBreakup = skyC.fogBankBreakup * fogLowDay
          froxelUpdateParamsScratch.baseDensity = baseDens; froxelUpdateParamsScratch.heightDensity = heightDens
          froxelUpdateParamsScratch.heightBase = 0
          froxelUpdateParamsScratch.heightTop = (fogLvl < 0.05 && clearGolden > 0.04 ? 1050 : 1200) * (1 - fogLow) + (450 - 70 * fogLowDay) * fogLow
          froxelUpdateParamsScratch.heightFalloff = (fogLvl < 0.05 && clearGolden > 0.04 ? 300 : 360) * (1 - fogLow) + (160 + 320 * fogLowDay) * fogLow
          froxelUpdateParamsScratch.noiseAmount = wNoise; froxelUpdateParamsScratch.extinctionScale = 1.0
          froxelUpdateParamsScratch.sunDir = march.sun.s; froxelUpdateParamsScratch.sunAnisotropy = sunAniso
          froxelUpdateParamsScratch.sunVisibility = sunVis; froxelUpdateParamsScratch.temporalAlpha = 0.10
          froxelUpdateParamsScratch.dt = dt + fogCarriedDt; froxelUpdateParamsScratch.temporalJitter = true
          froxelUpdateParamsScratch.reset = taaReset || froxelFogNeedsReset
          // Coastal atmosphere polish (#1568): advected marine-layer drift, rolling volumetric cloud shadows,
          // coloured neon/taillight fog bleed, night urban light-pollution dome, and distant rain curtains.
          const specNow = frameInput.qualitySpec ?? qualitySpecFor(qualityTier, phone)
          const vcNow = getVolClouds?.() ?? null
          const useCloudShadow = Boolean(vcNow && vcNow.cloudShadowActive && specNow.gpuFluids === 'full' && !phone && qualityTier !== 'min')
          froxelUpdateParamsScratch.cloudShadowMap = useCloudShadow ? vcNow!.cloudShadowView : null
          froxelUpdateParamsScratch.cloudShadowStrength = useCloudShadow ? 1.0 : 0.0
          froxelUpdateParamsScratch.rainCurtains = march.rain > 0.05 ? Math.min(1, march.rain) : 0
          froxelUpdateParamsScratch.nightUrbanDome = march.day < 0.30 ? Math.max(0, Math.min(1, (0.30 - march.day) / 0.25)) : 0
          // Strictly zero in bright clear #1407 daylight so calibrated daytime height fog stays untouched.
          froxelUpdateParamsScratch.neonBleedGain = march.day < 0.55 ? Math.max(0, Math.min(1, (0.55 - march.day) / 0.45)) * 0.95 : 0
          froxelUpdateParamsScratch.coastalDrift = (specNow.gpuFluids === 'full' && !phone && qualityTier !== 'min' && heightDens > 0 && (fogLvl > 0.08 || march.cloud > 0.45)) ? 0.65 : 0
          if ((timedBase || timedPace) && clock) {
            froxelInjectTsScratch.querySet = clock.set
            froxelIntegrateTsScratch.querySet = clock.set
            froxelUpdateParamsScratch.injectTimestampWrites = froxelInjectTsScratch
            froxelUpdateParamsScratch.integrateTimestampWrites = froxelIntegrateTsScratch
          } else {
            froxelUpdateParamsScratch.injectTimestampWrites = undefined
            froxelUpdateParamsScratch.integrateTimestampWrites = undefined
          }
          march.updateFroxelFog(
            encoder,
            froxelUpdateParamsScratch as Omit<FroxelFogUpdateParams, 'orographic'> & { orographic?: FroxelOrographicParams },
          )
          setFroxelFogNeedsReset(false)
          fogCarried = 0
          fogCarriedDt = 0
        }
        // Defer froxel fog after TSR only when 1:1 irradiance demodulation is active (`usesNativeDemod`, #1129);
        // jittered TSR Native resolves through the standard prepared path with froxel fog composited pre-TAA.
        const deferFroxelAfterTaa = upscaleActive && !!taaPass && !activeProbe && usesNativeDemod({
          depthHistory: taaPass.stats().depthHistory,
          hasSurfAux: Boolean(march.surfaceAuxView),
          hasVis: Boolean(march.vis0View && march.vis1View),
          mode: upscaleMode,
          renderW: to.size[0],
          renderH: to.size[1],
          outW: canvas.width,
          outH: canvas.height,
          jitter,
        })
        if (deferFroxelAfterTaa) {
          deferredFroxelSkyWeight = fogSkyWeight
        } else {
          froxelApplyParamsScratch.target = to.color; froxelApplyParamsScratch.format = sceneFormat
          froxelApplyParamsScratch.depth = to.depth; froxelApplyParamsScratch.farDepth = farModel.depth
          froxelApplyParamsScratch.viewportSize = to.size; froxelApplyParamsScratch.skyWeight = fogSkyWeight
          froxelApplyParamsScratch.view = v; froxelApplyParamsScratch.aspect = aspect
          froxelApplyParamsScratch.withReactive = Boolean(reactiveView)
          drawFroxel = froxelFog.prepareApply(encoder, froxelApplyParamsScratch as FroxelFogApplyParams)
        }
        // (Timed only when refreshed: a carried frame writes no froxel stamps.)
        froxelFogRan = fogRefresh
      }

      const drawCombat = Boolean(combat && !off.has('combat') && combat.prepare(to, v, seconds))
      const wantContactShadows = contactQuery === '1'
        ? true
        : contactQuery === '0'
          ? false
          : (frameInput.contactShadowsActive ?? !phone)
      let drawContact = false
      // Sun-directed multiplicative contact grounding over unified refined `to.depth` (#1557):
      // smoothly fades out well before dusk (`march.day <= 0.18`) so streetlamp/headlight-lit dusk & night curbs stay untouched.
      const contactDayWeight = Math.max(0, Math.min(1, (march.day - 0.18) / 0.35))
      if (wantContactShadows && !indoors && !podiumActive && !off.has('contact') && contactShadows.ready && to.depth && contactDayWeight > 0.01 && shownDirect > 0.05) {
        contactProjScratch.tanHalfFovY = v.tanHalf
        contactProjScratch.aspect = aspect
        contactProjScratch.right = v.right
        contactProjScratch.up = v.up
        contactProjScratch.forward = v.forward
        contactPrepScratch.depth = to.depth
        // Single unified contact-shadow pass over exact refined scene + overlay depth (`to.depth`, #1557):
        // grounds curbs, tires, character shoes, and props without unrefined-vis1 stair-step self-occlusion.
        contactPrepScratch.vis1 = null
        contactPrepScratch.renderSize = to.size
        contactPrepScratch.sunDir = march.sun.s
        contactPrepScratch.strength = Math.max(0, Math.min(1, shownDirect * contactDayWeight * (1 - overcast * 0.75)))
        contactPrepScratch.jitter = jitter
        drawContact = contactShadows.prepare(contactPrepScratch)
      }
      const activeSpec = frameInput.qualitySpec ?? qualitySpecFor(qualityTier, phone)
      const lowTier = phone || qualityTier === 'min'
      const ambientAir = getAmbientAir?.() ?? null
      let drawAmbientAir = false
      if (ambientAir && ambientAir.ready && (!lowTier || query.get('ambient_air') === '1') && (activeSpec.ambientAir || query.get('ambient_air') === '1') && !indoors && !podiumActive && !studioDarkBackdrop && !isDebugOrPlain && !march.under && !off.has('ambientAir') && (falling?.debugView ?? 'beauty') === 'beauty') {
        ambientAirParamsScratch.view = v
        ambientAirParamsScratch.target = to
        ambientAirParamsScratch.dt = dt
        ambientAirParamsScratch.worldRate = worldRate
        ambientAirParamsScratch.day = march.day
        ambientAirParamsScratch.sunDir = march.sun.s
        ambientAirParamsScratch.sunDirect = shownDirect
        ambientAirParamsScratch.sunColor = march.overlaySun
        ambientAirParamsScratch.fillColor = march.overlayAmbient
        ambientAirParamsScratch.rain = march.rain
        ambientAirParamsScratch.cloud = march.cloud
        ambientAirParamsScratch.fog = fogLvl
        ambientAirParamsScratch.tier = qualityTier
        ambientAirParamsScratch.phone = phone
        ambientAirParamsScratch.groundY = groundY
        ambientAirParamsScratch.groundSlope = groundSlope
        ambientAirParamsScratch.seaY = 0
        const elev = groundY !== undefined ? Math.max(0, groundY) : 0
        ambientAirParamsScratch.coastalWeight = elev < 260 ? 1.0 : Math.max(0.55, 1.0 - (elev - 260) / 900)
        ambientAirParamsScratch.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO
        ambientAirParamsScratch.march = march
        ambientAirParamsScratch.windHeader = windField && windField.enabled ? windField.windHeader : undefined
        ambientAirParamsScratch.windBurst = windField && windField.enabled ? windField.windState[2] : 0
        drawAmbientAir = ambientAir.prepare(ambientAirParamsScratch)
      }

      // Post-v1 asphalt-conforming dynamic braking-zone racing ribbon (0 GPU work when no race is active, #1567).
      const reducedMotionNow = isReducedMotion()
      const dv = ph?.alive.drivingVisuals ?? null
      let drawRacingRibbon = false
      const racingRibbon = getRacingRibbon?.() ?? null
      const raceLine = (racing?.state === 'racing' || racing?.state === 'countdown') && !indoors && !podiumActive && !off.has('racingRibbon')
        ? racing.courseLine
        : null
      if (raceLine && raceLine.length >= 4 && dv && groundAtM) {
        if (!racingRibbon) {
          ensureRacingRibbon?.()
        } else {
          racingRibbonInputScratch.view = v
          racingRibbonInputScratch.target = to
          racingRibbonInputScratch.lineCells = raceLine
          racingRibbonInputScratch.carPosCells = dv.center
          racingRibbonInputScratch.speedMps = dv.kmh / 3.6
          racingRibbonInputScratch.ground = groundAtM
          racingRibbonInputScratch.time = seconds
          racingRibbonInputScratch.day = march.day
          racingRibbonInputScratch.rain = march.rain
          racingRibbonInputScratch.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO
          drawRacingRibbon = racingRibbon.prepare(racingRibbonInputScratch as RacingRibbonInput)
        }
      }

      // >160 km/h airflow condensation vortices & Mach-diamond nitrous/downshift exhaust backfires (#1567, #1600).
      let drawDrivingVfx = false
      const drivingVfx = getDrivingVfx?.() ?? null
      const drivingOpticsMode = activeSpec.drivingOptics
      const drivingVfxLowTier = lowTier || drivingOpticsMode !== 'full'
      if (drivingOpticsMode !== 'off' && !indoors && !podiumActive && !march.under && !off.has('drivingVfx')) {
        const wantVfxBoot = Boolean(dv && ((!drivingVfxLowTier && !reducedMotionNow && dv.kmh > AERO_VORTEX_MIN_KMH) || dv.boosting))
        if (wantVfxBoot && !drivingVfx) ensureDrivingVfx?.()
        if (drivingVfx) {
          drivingExhaustScratch.length = 0
          if (dv && dv.boosting && dv.exhaustTips.length > 0) {
            const nTips = Math.min(dv.exhaustTips.length, drivingExhaustPool.length)
            for (let ti = 0; ti < nTips; ti++) {
              const slot = drivingExhaustPool[ti]
              slot.pos = dv.exhaustTips[ti]
              slot.dir = dv.exhaustDir
              slot.boost = true
              slot.strength = Math.max(0.75, dv.boostEnergy)
              slot.phase = seconds + ti * 0.43
              drivingExhaustScratch.push(slot)
            }
          }
          drivingVfxInputScratch.view = v
          drivingVfxInputScratch.target = to
          drivingVfxInputScratch.dt = dt
          drivingVfxInputScratch.worldRate = worldRate
          drivingVfxInputScratch.time = seconds
          drivingVfxInputScratch.day = march.day
          drivingVfxInputScratch.rain = march.rain
          drivingVfxInputScratch.fog = fogLvl
          drivingVfxInputScratch.speedKmh = dv?.kmh ?? 0
          drivingVfxInputScratch.aeroAnchors = dv?.aeroAnchors ?? null
          drivingVfxInputScratch.carForward = dv?.forward ?? null
          drivingVfxInputScratch.cornerLoad = dv?.slip ?? 0
          drivingVfxInputScratch.lowTier = drivingVfxLowTier
          drivingVfxInputScratch.reducedMotion = reducedMotionNow
          drivingVfxInputScratch.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO
          drawDrivingVfx = drivingVfx.prepare(drivingVfxInputScratch as DrivingVfxInput)
        }
      }

      // Velocity-scaled GPU rain tire rooster-tails (0 compute dispatches & 0 draws when dry/idle or off, #1567, #1600).
      const roosterParticles = getRoosterParticles?.() ?? null
      let drawRooster = false
      if (drivingOpticsMode === 'full' && roosterParticles && roosterParticles.active && !indoors && !podiumActive && !march.under && !off.has('roosterTails')) {
        roosterParticles.step(encoder, {
          dt: worldRate > 0 ? Math.min(0.1, dt * worldRate) : 0,
          camera: v,
          viewport: to.size,
          groundY: groundY ?? 0,
          groundBounce: groundY !== undefined,
          sun: march.sun.s,
          day: march.day,
          softDepthRange: 5.5,
          smokeGrowRate: 3.4,
          turbulence: 14,
        })
        drawRooster = true
      }

      // Shared L0 voxel octree handle + wind vector for #1568 GPU compute world simulations (zero GC).
      const gpuFluidsMode = activeSpec.gpuFluids
      const lowTierV4 = phone || qualityTier === 'min' || gpuFluidsMode === 'off'
      const fullFluidsV4 = !lowTierV4 && gpuFluidsMode === 'full'
      const worldRef = getWorld?.() ?? null
      let voxWorldNow: typeof v4VoxelWorldScratch | null = null
      if (worldRef && worldRef.poolBuffer && worldRef.topBuffer && worldRef.levels.length > 0) {
        const l0 = worldRef.levels[0]
        const gx = l0.grid[0], gy = l0.grid[1], gz = l0.grid[2]
        const ox = l0.origin[0], oy = l0.origin[1], oz = l0.origin[2]
        v4VoxelWorldScratch.poolBuffer = worldRef.poolBuffer
        v4VoxelWorldScratch.topBuffer = worldRef.topBuffer
        v4VoxOriginScratch[0] = ox * 64; v4VoxOriginScratch[1] = oy * 64; v4VoxOriginScratch[2] = oz * 64
        v4VoxWrapScratch[0] = ((ox % gx) + gx) % gx
        v4VoxWrapScratch[1] = ((oy % gy) + gy) % gy
        v4VoxWrapScratch[2] = ((oz % gz) + gz) % gz
        v4VoxGridScratch[0] = gx; v4VoxGridScratch[1] = gy; v4VoxGridScratch[2] = gz
        v4VoxelWorldScratch.slots = gx * gy * gz
        voxWorldNow = v4VoxelWorldScratch
      }
      const wfNow = getWindField?.() ?? null
      if (wfNow && wfNow.enabled) {
        const wh = wfNow.windHeader
        v4WindScratch[0] = wh[0] * wh[2]
        v4WindScratch[1] = wh[1] * wh[2]
        v4WindCellsXZScratch[0] = wh[0] * wh[2] * 10
        v4WindCellsXZScratch[1] = wh[1] * wh[2] * 10
        v4Wind3Scratch[0] = v4WindCellsXZScratch[0]
        v4Wind3Scratch[1] = 0
        v4Wind3Scratch[2] = v4WindCellsXZScratch[1]
      } else {
        v4WindScratch[0] = 4.5; v4WindScratch[1] = 2.8
        v4WindCellsXZScratch[0] = 45; v4WindCellsXZScratch[1] = 28
        v4Wind3Scratch[0] = 45; v4Wind3Scratch[1] = 0; v4Wind3Scratch[2] = 28
      }
      v4AnchorScratch[0] = Math.floor(v.eye[0] / 64) * 64
      v4AnchorScratch[1] = Math.floor(v.eye[1] / 64) * 64
      v4AnchorScratch[2] = Math.floor(v.eye[2] / 64) * 64
      const v4WorldDt = worldRate > 0 ? Math.min(0.05, dt * worldRate) : 0

      // 1. 2D Shallow-water compute wakes & shoreline sea-spray (Desktop/Deck High; 0 ms when idle/inland or Mobile/Low, #1568).
      // Only activate shoreline pass when the player is near Bay waterfront elevation (ground <= 2.4 m above sea) or has active wakes/puddles.
      const nearWaterfront = BAY_ON && groundY !== undefined && groundY <= 24 && v.eye[1] > -30 && v.eye[1] < 180
      const shallowWater = getShallowWaterWakes?.() ?? null
      if (!shallowWater && !lowTierV4 && !indoors && !podiumActive && !off.has('wakes') && nearWaterfront) {
        ensureShallowWaterWakes?.()
      }
      let drawShallowWater = false
      if (shallowWater && !indoors && !podiumActive && !march.under && !off.has('wakes')) {
        shallowWater.setEnabled(!lowTierV4)
        if (!lowTierV4) {
          if (shallowWater.active) {
            v4SwStepScratch.eye = v.eye
            v4SwStepScratch.dt = v4WorldDt
            v4SwStepScratch.time = seconds
            v4SwStepScratch.seaLevel = 0
            v4SwStepScratch.rain = march.rain
            v4SwStepScratch.reset = cameraCut
            shallowWater.step(encoder, v4SwStepScratch)
          }
          drawShallowWater = shallowWater.active || nearWaterfront
        }
      }

      // 2. Depth + L0 voxel-colliding GPU visual debris shards (0 ms when idle, #1568).
      const debrisGpu = getDebrisParticles?.() ?? null
      let drawDebrisGpu = false
      if (debrisGpu && debrisGpu.active && !podiumActive && !off.has('debrisGpu')) {
        v4DebrisStepScratch.dt = v4WorldDt
        v4DebrisStepScratch.camera = v
        v4DebrisStepScratch.viewport = to.size
        v4DebrisStepScratch.anchor = v4AnchorScratch
        v4DebrisStepScratch.groundY = groundY ?? 0
        v4DebrisStepScratch.groundBounce = groundY !== undefined
        v4DebrisStepScratch.collisionDepth = to.depth
        v4DebrisStepScratch.screenBounce = true
        v4DebrisStepScratch.voxelWorld = lowTierV4 ? null : voxWorldNow
        v4DebrisStepScratch.wind = v4Wind3Scratch
        v4DebrisStepScratch.sun = march.sun.s
        v4DebrisStepScratch.day = march.day
        debrisGpu.step(encoder, v4DebrisStepScratch)
        drawDebrisGpu = true
      }

      // 3. GPU compute 32^3 buoyant fire/smoke advection & volumetric raymarch (Ultra `'full'` only; 0 ms when idle/paced/off, #1568, #1600).
      const gpuSmoke = getGpuSmokeGrid?.() ?? null
      let drawGpuSmoke = false
      if (gpuSmoke && !podiumActive && !march.under && !off.has('smokeGrid')) {
        gpuSmoke.setEnabled(fullFluidsV4)
        if (fullFluidsV4 && gpuSmoke.active) {
          v4SmokeStepScratch.eye = v.eye
          v4SmokeStepScratch.dt = v4WorldDt
          v4SmokeStepScratch.time = seconds
          v4SmokeStepScratch.windXZ = v4WindCellsXZScratch
          v4SmokeStepScratch.voxelWorld = voxWorldNow
          v4SmokeStepScratch.reset = cameraCut
          gpuSmoke.step(encoder, v4SmokeStepScratch)
          drawGpuSmoke = true
        }
      }

      // 4. 120 fps GPU compute SDF brickmap sculpting & hardware-trilinear brush preview (0 ms when idle, #1568).
      // Anchor the 64^3 volume to the clay bounds (brick-snapped) rather than the camera so moving the camera never re-seeds!
      const gpuSdf = getGpuSdfSculpt?.() ?? null
      let drawGpuSdf = false
      if (gpuSdf && gpuSdf.active && !podiumActive && !off.has('sdfSculpt')) {
        const clayOrigin = gpuSdf.recommendedOrigin()
        if (clayOrigin) {
          v4SdfOriginScratch[0] = clayOrigin[0]
          v4SdfOriginScratch[1] = clayOrigin[1]
          v4SdfOriginScratch[2] = clayOrigin[2]
        }
        v4SdfStepScratch.origin = v4SdfOriginScratch
        v4SdfStepScratch.voxelWorld = voxWorldNow
        gpuSdf.step(encoder, v4SdfStepScratch)
        drawGpuSdf = true
      }

      if (drawContact || drawRacingRibbon || drawShallowWater || drawPuffs || drawDebrisGpu || drawGpuSmoke || drawRooster || drawDrivingVfx || drawAmbientAir || drawCombat || drawGpuSdf || drawFroxel) {
        // Declarative Render Graph preserves contact -> racing-line -> shallow-water -> puffs -> debris-shards -> gpu-smoke -> rooster-tails -> driving-vfx -> ambient-air -> combat -> sdf-preview -> froxel
        // while auto-merging adjacent passes sharing `(scene-color, taa-reactive)` into ONE TBDR render pass (#1182, #1492, #1495, #1557, #1558, #1567, #1568).
        overlayGraph.beginFrame()
        const colH = overlayGraph.importTexture('scene-color', null, to.color)
        const reactH = reactiveView ? overlayGraph.importTexture('taa-reactive', null, reactiveView) : null
        const useReact = Boolean(reactH)
        if (drawContact) {
          overlayGraph.addPass({
            name: 'post-contact-shadows',
            kind: 'render',
            colorAttachments: [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => contactShadows.record(pass),
          })
        }
        if (drawRacingRibbon && racingRibbon) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-racing-line',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => racingRibbon.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawShallowWater && shallowWater) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          v4SwDrawScratch.view = v
          v4SwDrawScratch.size = to.size
          v4SwDrawScratch.depthView = to.depth
          v4SwDrawScratch.time = seconds
          v4SwDrawScratch.sunDir = march.sun.s
          v4SwDrawScratch.day = march.day
          v4SwDrawScratch.seaLevel = 0
          v4SwDrawScratch.rain = march.rain
          v4SwDrawScratch.puddleY = groundY ?? 0
          v4SwDrawScratch.windXZ = v4WindScratch
          v4SwDrawScratch.bayOn = nearWaterfront
          v4SwDrawScratch.withReactive = useReact
          overlayGraph.addPass({
            name: 'post-shallow-water',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => shallowWater.record(pass, v4SwDrawScratch),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawPuffs && smoke) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-puffs',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => smoke.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawDebrisGpu && debrisGpu) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          v4DebrisDrawScratch.depth = to.depth
          v4DebrisDrawScratch.withReactive = useReact
          overlayGraph.addPass({
            name: 'post-debris-shards',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => debrisGpu.draw(pass, v4DebrisDrawScratch),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawGpuSmoke && gpuSmoke) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          v4SmokeDrawScratch.view = v
          v4SmokeDrawScratch.size = to.size
          v4SmokeDrawScratch.depthView = to.depth
          v4SmokeDrawScratch.time = seconds
          v4SmokeDrawScratch.sunDir = march.sun.s
          v4SmokeDrawScratch.day = march.day
          v4SmokeDrawScratch.withReactive = useReact
          overlayGraph.addPass({
            name: 'post-gpu-smoke',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => gpuSmoke.record(pass, v4SmokeDrawScratch),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawRooster && roosterParticles) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-rooster-tails',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => roosterParticles.draw(pass, { depth: to.depth, withReactive: useReact }),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawDrivingVfx && drivingVfx) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-driving-vfx',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => drivingVfx.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawAmbientAir && ambientAir) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-ambient-air',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => ambientAir.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawCombat && combat) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-combat',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => combat.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawGpuSdf && gpuSdf) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          v4SdfDrawScratch.view = v
          v4SdfDrawScratch.size = to.size
          v4SdfDrawScratch.depthView = to.depth
          v4SdfDrawScratch.time = seconds
          v4SdfDrawScratch.sunDir = march.sun.s
          v4SdfDrawScratch.day = march.day
          v4SdfDrawScratch.withReactive = useReact
          overlayGraph.addPass({
            name: 'post-sdf-preview',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => gpuSdf.recordPreview(pass, v4SdfDrawScratch),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawFroxel && froxelFog) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-froxel',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            sideEffect: true,
            execute: ({ pass }) => froxelFog.recordApply(pass),
          })
          if (useReact) reactiveWritten = true
        }
        accumOverlayFrameStats(overlayGraph.execute(encoder))
      }
      taaPass?.setFrameReactive(reactiveWritten)

      // What the engine's plugins draw (plugins.ts `passes`): after the world and whoever is in it, before the wand's marker.
      if (!podiumActive) pluginDraws.draw(encoder, to, v, seconds)
      staff?.draw(encoder, to, v, seconds)
      if (activeProbe && shaderProbeGpu) { shaderProbeGpu.captureHdr(encoder, to.color); shaderProbeGpu.copyForReadback(encoder) }
      resultScratch.heroFrame = heroFrame; resultScratch.reflectedHeroFrame = reflectedHeroFrame; resultScratch.drewPieces = drewPieces
      resultScratch.lastCatenaryActive = lastCatenaryActive; resultScratch.froxelFogRan = froxelFogRan
      resultScratch.deferredFroxelSkyWeight = deferredFroxelSkyWeight
      return resultScratch
    },
    renderGraph: overlayGraph,
    renderGraphStats: () => ({ ...overlayFrameStats }),
    destroy() {
      contactShadows.destroy()
      hizPyramid.destroy()
      overlayGraph.destroy()
    },
  }
}
