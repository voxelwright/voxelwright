// Primary world-marching, atmosphere, dynamic shadows, catenary wire shadows, GI/ReSTIR, rubble, and grass passes inside `frame()` (#140, #165, #407, #584, #704).
import type { Gpu, Offscreen } from '../../probe/gpu.ts'
import type { AvbdRubble } from '../avbd-rubble.ts'
import { overheadMasts, overheadWires, overheadWiresRevision } from '../bay.ts'
import { tieWires } from '../wire-ties.ts'
import type { CatenaryWires } from '../catenary-wires.ts'
import type { DynamicShadows } from '../dynamic-shadows.ts'
import type { EggSky } from '../eggs-sky.ts'
import type { Far } from '../far.ts'
import type { CarPlayFeature } from '../features/carplay.ts'
import type { Fog } from '../fog.ts'
import type { FroxelFogPass } from '../froxel-fog.ts'
import type { VoxelGIPass } from '../gi.ts'
import type { Grass } from '../grass.ts'
import { GROUND_TRAIL_HIGH_DIM, GROUND_TRAIL_LOW_DIM, type GroundTrails } from '../ground-trails.ts'
import type { BrickSurfacePass } from '../brick-surface.ts'
import type { World } from '../world.ts'
import { patrolPulseMask } from '../hero-constants.ts'
import { HERO_ALL_PARTS } from '../hero-limits.mjs'
import type { HeroRenderer, HeroShadowCaster } from '../hero-mesh.ts'
import { hasHeroEngineBay, type HeroPosed } from '../hero-vehicle.ts'
import { huskStreet, type HuskStreetPass } from '../husk-car.ts'
import { furniture, furnitureView } from '../street-furniture.ts'
import { lightBudgetFor, setLightBudget } from '../light-budget.ts'
import {
  COUNT,
  DEFAULT_SKY_EXPOSURE,
  FLAT,
  HEAT,
  PICK,
  PLAIN,
  SHADOWS,
  type Marcher,
  type MarcherDrawExtra,
  type OverlayTemporal,
  type View,
} from '../march.ts'
import type { People, Person } from '../people.ts'
import type { BudgetTier, QualityFeatures } from '../perf-mode.ts'
import type { Piece, Pieces } from '../pieces.ts'
import type { PillarsLoop } from '../pillars-loop.ts'
import type { Pose } from '../realms.ts'
import type { QualityStep } from '../res-governor.ts'
import type { RestirDIPass } from '../restir.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from '../shader-probe.ts'
import { DEFAULT_ATMOSPHERE, type SkyLut } from '../sky-lut.ts'
import { BAY_DAWN_SKY, DEFAULT_ATMO_HAZE_FLOOR, fadeSkyControls, fogBank, getSkyControls, goldenWarmAmount, horizonWhitenAmount, skyDayFade, makeSkyControlsScratch, resolveSkyExposures, STYLE_C_SKY_CONTROLS, type ResolvedSkyExposures } from '../style.ts'
import { playClock } from '../play-clock.ts'
import type { Space } from '../space.ts'
import type { TaaPass } from '../taa.ts'
import { upscaleJitter, type UpscaleMode } from '../taa-config.ts'
import type { VolumetricClouds, VolumetricCloudsParams } from '../volumetric-clouds.ts'
import type { Flowing } from '../water.ts'
import type { ShownLight } from './atmosphere.ts'
import { M, type PlayHooks } from './types.ts'

declare global { var VW_LANDING: boolean | undefined }

const ZERO_JITTER: readonly [number, number] = [0, 0]

export interface PendingShaderProbe {
  readonly uvs: readonly (readonly [number, number])[]
  readonly resolve: (v: ShaderProbeBreakdown[]) => void
  readonly reject: (e: unknown) => void
}

export interface ActiveShaderProbe {
  uvs: readonly (readonly [number, number])[]
  scissor: [number, number, number, number]
  resolve: (v: ShaderProbeBreakdown[]) => void
  reject: (e: unknown) => void
}

export interface SceneOverlayPasses {
  passes: number
  merged: number
  mask: number
}

export interface SceneRendererDeps {
  readonly gpu: Pick<Gpu, 'sceneFormat'>
  readonly canvas: Pick<HTMLCanvasElement, 'width'>
  readonly world: World
  readonly march: Marcher
  readonly farModel: Pick<Far, 'draw' | 'depth' | 'portalMask'>
  readonly pose: Pick<Pose, 'x' | 'y' | 'z'>
  readonly shown: ShownLight
  readonly bayDawn?: () => boolean
  readonly seen: { readonly first: number }
  readonly off: ReadonlySet<string>
  readonly started: number
  readonly phone: boolean
  readonly eagerAll: boolean
  readonly spaceY: number
  readonly clock: { readonly set: GPUQuerySet } | null
  readonly overlayPasses: SceneOverlayPasses
  readonly folkSeen: Map<number, Person>
  readonly carplay: Pick<CarPlayFeature, 'unit'>
  readonly shedding: (step: QualityStep) => boolean
  readonly updateLocalLights: (v: View, phases: number) => void
  readonly ensurePlanet: () => void
  readonly ensureFroxelFog: () => void
  readonly ensureVolCloudsSize: (needW: number, needH: number) => void
  readonly resetTaa: () => void
  readonly getPendingShaderProbe: () => PendingShaderProbe | null
  readonly clearPendingShaderProbe: () => void
  readonly getLost: () => boolean
  readonly getActiveFeatures: () => QualityFeatures
  readonly getBudgetTier: () => BudgetTier
  readonly getUpscaleMode: () => UpscaleMode
  readonly getTaaEnabled: () => boolean
  readonly getTaaPass: () => TaaPass | null
  readonly getClusterLightsEnabled: () => boolean
  readonly getDynShadowsEnabled: () => boolean
  readonly getDynShadows: () => DynamicShadows | null
  readonly getSkyLutEnabled: () => boolean
  readonly getSkyLut: () => SkyLut | null
  readonly getVolCloudsEnabled: () => boolean
  readonly getVolClouds: () => VolumetricClouds | null
  readonly getVolCloudsMax: () => readonly [number, number]
  readonly getFroxelFogEnabled: () => boolean
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly getGiOverride: () => boolean | null
  readonly getGiPass: () => VoxelGIPass | null
  readonly getRestirOverride: () => boolean | null
  readonly getRestirPass: () => RestirDIPass | null
  readonly getCatenaryWires: () => CatenaryWires | null
  readonly getCatenaryEnabled: () => boolean
  readonly getCatenaryShadowsEnabled: () => boolean
  readonly getLampPhaseOverride: () => number | null
  readonly getFlames: () => Float32Array
  readonly getPlanet: () => Space | null
  readonly getSkyEggs: () => EggSky | null
  readonly getMarine: () => Fog | null
  readonly getWater: () => Flowing | null
  readonly getRubble: () => AvbdRubble | null
  readonly getGrass: () => Grass | null
  readonly getGroundTrails?: () => GroundTrails | null
  readonly ensureGroundTrails?: () => void
  readonly getBrickSurface?: () => BrickSurfacePass | null
  readonly ensureBrickSurface?: () => void
  readonly getFolk: () => People | null
  readonly getFalling: () => Pieces | null
  readonly getHeroRenderer: () => HeroRenderer | undefined
  readonly getShaderProbeGpu: () => ShaderProbeGpu | null
  readonly getPortalDraw: () => ((encoder: GPUCommandEncoder, to: Offscreen, v: View, time: number, timing?: GPURenderPassTimestampWrites, velocity?: GPUTextureView | null) => boolean) | null
  readonly getPillars: () => PillarsLoop | null
  readonly getPlayHooks: () => PlayHooks | null
}

export interface ScenePassInput {
  encoder: GPUCommandEncoder
  to: Offscreen
  v: View
  extView: View
  flags: number
  dt: number
  now: number
  worldRate: number
  indoors: boolean
  podiumActive: boolean
  cameraCut: boolean
  timed: boolean
  timedPhase: number
  timedBase: boolean
  timedPace: boolean
  streetMeshCars?: readonly HeroPosed[]
  resetInProgress?: boolean
}

export interface ScenePassOut {
  inSpace: boolean
  upscaleActive: boolean
  taaActive: boolean
  taaReset: boolean
  jitter: readonly [number, number]
  overlayTemporal: OverlayTemporal
  activeProbe: ActiveShaderProbe | null
  seconds: number
  aspect: number
  isDebugOrPlain: boolean
  fogLvl: number
  overcast: number
  physSun: readonly [number, number, number]
  twilight: number
  dayFade: number
  goldenHaze: number
  podiumDarkroom: boolean
  skyLutActive: boolean
  /** The march drew voxel GI this frame; true on the early paths, so a car there keeps today's night fill (#1117 round 5). */
  giActive: boolean
  skyExposure: number
  froxelFogActive: boolean
  lampPhases: number
  aerialStrength: number
  drawPeople: boolean
  catenaryWanted: boolean
  studioDarkBackdrop: boolean
  clusterRan: boolean
  dynShadowRan: boolean
  volCloudsRan: boolean
  gtaoRan: boolean
  giRan: boolean
  restirRan: boolean
  contactShadowsActive: boolean
  windowed: boolean
  readonly heroPieces: readonly Piece[]
}

export interface SceneRenderer {
  taaFrame: number
  taaNeedsReset: boolean
  taaWasActive: boolean
  prevOverlayValid: boolean
  prevOverlayAspect: number
  readonly prevOverlayView: View
  lastClusterActive: boolean
  lastDynShadowActive: boolean
  lastSkyLutActive: boolean
  lastVolCloudsActive: boolean
  lastFroxelFogActive: boolean
  lastGiActive: boolean
  lastRestirActive: boolean
  lastCatenaryActive: boolean
  lastCatenaryShadowActive: boolean
  clusterHadLights: boolean
  volCloudsNeedsReset: boolean
  froxelFogNeedsReset: boolean
  giNeedsReset: boolean
  giSvgfReset: boolean
  giForceFullFrames: number
  restirNeedsReset: boolean
  restirFrame: number
  grassNeedsRefresh: boolean
  lastWireRev: number
  lastWireX: number
  lastWireZ: number
  giMs: number
  giCascadeMs: number
  giTraceMs: number
  giSvgfMs: number
  readonly out: ScenePassOut
  bumpGiForceFull(): void
  recordPrevOverlayView(v: View, aspect: number): void
  renderScenePass(input: ScenePassInput): ScenePassOut
}

interface MutableSkyLutParams {
  sunDir: readonly [number, number, number]
  rayleighScattering: [number, number, number]
  horizonWhiten: number
  horizonWarm: number
  haze: number
  cameraAltitudeKm: number
  cameraForward: readonly [number, number, number]
  cameraRight: readonly [number, number, number]
  cameraUp: readonly [number, number, number]
  cameraTanHalfFovY: number
  cameraAspect: number
}

interface MutableVolCloudsParams {
  renderSize: readonly [number, number]
  cameraPosKm: readonly [number, number, number]
  cameraForward: readonly [number, number, number]
  cameraRight: readonly [number, number, number]
  cameraUp: readonly [number, number, number]
  tanHalfFovY: number
  aspect: number
  sunDir: readonly [number, number, number]
  sunColor: readonly [number, number, number]
  applySunTransmittance: boolean
  ambientSky: readonly [number, number, number]
  ambientGround: readonly [number, number, number]
  silverLiningG: number
  coverage: number
  densityScale: number
  cloudType: number
  detailErosion: number
  time: number
  strength: number
  reset: boolean
  timestampWrites: VolumetricCloudsParams['timestampWrites']
}

interface MutableMarchExtra {
  dt: number
  podiumActive: boolean
  waterCausticsPool: MarcherDrawExtra['waterCausticsPool']
  jitter: readonly [number, number]
  resetHistory: boolean
  gtaoFrame: number
  gtaoTiming: MarcherDrawExtra['gtaoTiming']
  skyLutBlend: number
  skySunDir: readonly [number, number, number]
  skyExposure: number
  visibleSkyGain: number
  reflectedSkyGain: number
  reflectedSkyWhiten: number
  bayWaterStyle: number
  foliageClean: number
  skyShExposure: number
  aerialExposure: number
  skyOvercast: number
  aerialStrength: number
  camAltKm: number
  dayFade: number
  volCloudsActive: boolean
  dynShadowActive: boolean
  clusterActive: boolean
  skipLocalLights: boolean
  froxelFogActive: boolean
  giActive: boolean
  giReset: boolean
  giSvgfReset: boolean
  giForceFull: boolean
  giAmortizeStride: number
  giFlames: Float32Array
  giTiming: MarcherDrawExtra['giTiming']
  restirActive: boolean
  restirReset: boolean
  restirFrame: number
  restirDt: number
}

/**
 * Extracts the primary world-marching, sky/atmosphere, volumetric clouds, clustering,
 * dynamic/catenary shadow, GI/ReSTIR, rubble, and grass passes from `frame()`, keeping
 * every per-frame scratch container pre-allocated for zero steady-state GC.
 */
export function createSceneRenderer(deps: SceneRendererDeps): SceneRenderer {
  const {
    gpu, canvas, world, march, farModel, pose, shown, seen, off, started, phone, eagerAll,
    spaceY, clock, overlayPasses, folkSeen, carplay, shedding, updateLocalLights,
    ensurePlanet, ensureFroxelFog, ensureVolCloudsSize, resetTaa,
    getPendingShaderProbe, clearPendingShaderProbe, getLost, getActiveFeatures,
    getBudgetTier, getUpscaleMode, getTaaEnabled, getTaaPass, getClusterLightsEnabled,
    getDynShadowsEnabled, getDynShadows, getSkyLutEnabled, getSkyLut,
    getVolCloudsEnabled, getVolClouds, getVolCloudsMax, getFroxelFogEnabled,
    getFroxelFog, getGiOverride, getGiPass, getRestirOverride, getRestirPass,
    getCatenaryWires, getCatenaryEnabled, getCatenaryShadowsEnabled,
    getLampPhaseOverride, getFlames, getPlanet, getSkyEggs, getMarine, getWater,
    getRubble, getGrass, getGroundTrails, ensureGroundTrails, getBrickSurface, ensureBrickSurface, getFolk, getFalling, getHeroRenderer, getShaderProbeGpu,
    getPortalDraw, getPillars, getPlayHooks,
  } = deps

  const prevOverlayEye: [number, number, number] = [0, 0, 0]
  const prevOverlayFwd: [number, number, number] = [0, 0, 1]
  const prevOverlayRight: [number, number, number] = [1, 0, 0]
  const prevOverlayUp: [number, number, number] = [0, 1, 0]
  const prevOverlayView: View = {
    eye: prevOverlayEye,
    forward: prevOverlayFwd,
    right: prevOverlayRight,
    up: prevOverlayUp,
    tanHalf: 1,
  }

  const ndcJitterScratch: [number, number] = [0, 0]
  const overlayTemporalScratch: {
    ndcJitter: readonly [number, number]
    prevView: View | null
    prevAspect: number
    writeVelocity: boolean
  } = { ndcJitter: ndcJitterScratch, prevView: null, prevAspect: 1, writeVelocity: false }

  const heroPiecesScratch: Piece[] = []
  const planetOverScratch: [number, number] = [0, 0]
  const pxCoordPool: [number, number][] = []
  const pxCoordsScratch: [number, number][] = []
  const activeProbeScratch: ActiveShaderProbe = {
    uvs: [],
    scissor: [0, 0, 1, 1],
    resolve: () => {},
    reject: () => {},
  }
  const lightStepsScratch = {
    giFarLean: false,
    lightsBudget: false,
    restirOff: false,
    giOff: false,
    fastShade: false,
  }
  const cloudPosKmScratch: [number, number, number] = [0, 0, 0]
  const cloudSunDirScratch: [number, number, number] = [0, 0, 0]
  const cloudSunColScratch: [number, number, number] = [0, 0, 0]
  const cloudAmbSkyScratch: [number, number, number] = [0, 0, 0]
  const cloudAmbGndScratch: [number, number, number] = [0, 0, 0]
  const wireAnchorScratch: [number, number, number] = [0, 0, 0]
  /** The overhead lines tied to their poles, and the `furniture.told` and `furniture.stir` they were last tied and hung for. */
  let wiresStrung: readonly number[] = []
  let lastWireTold = -1
  let lastWireStir = -1
  const marchAnchorScratch: [number, number, number] = [0, 0, 0]
  const npcHalfStride = new Map<number, number>()
  const wheelContactScratch: [number, number, number] = [0, 0, 0]
  const groundSampleScratch = { y: 0, kind: 0 }
  const charStepScratch = {
    actorId: 0 as number | string,
    at: wheelContactScratch as readonly [number, number, number],
    yaw: 0,
    kind: 0,
    speed: 0,
    rain: 0,
  }
  const wheelStepScratch = {
    wheelKey: 0,
    at: wheelContactScratch as readonly [number, number, number],
    kind: 0,
    rain: 0,
    slip: 0,
    airborne: false,
  }
  const stepTrailActors = (
    trails: GroundTrails,
    eye: readonly [number, number, number],
    groundSample: (x: number, z: number, out?: { y: number; kind: number }) => { y: number; kind: number },
    wheelVehicles: () => readonly import('../wheels.ts').WheelVehicle[],
    rain: number,
  ) => {
    // 1. Nearby walking NPCs (within 32 m of camera, capped to 24 per frame, zero allocations).
    let npcFed = 0
    for (const p of folkSeen.values()) {
      if (p.inCar || p.own || (p.down ?? 0) > 0.2) continue
      const dx = p.at[0] - eye[0], dz = p.at[2] - eye[2]
      if (dx * dx + dz * dz > 320 * 320) continue
      const hs = Math.floor((p.stride ?? 0) * 2)
      const prev = npcHalfStride.get(p.seed)
      if (prev === undefined) {
        npcHalfStride.set(p.seed, hs)
      } else if (hs !== prev) {
        npcHalfStride.set(p.seed, hs)
        if ((p.walking ?? 0) > 0.08 && npcFed < 24) {
          const g = groundSample(p.at[0], p.at[2], groundSampleScratch)
          charStepScratch.actorId = p.seed
          charStepScratch.at = p.at
          charStepScratch.yaw = p.yaw
          charStepScratch.kind = g.kind
          charStepScratch.speed = (p.walking ?? 0.5) * 28
          charStepScratch.rain = rain
          trails.stepCharacter(charStepScratch)
          npcFed++
        }
      }
    }
    if (npcHalfStride.size > 96) {
      for (const seed of npcHalfStride.keys()) {
        if (!folkSeen.has(seed)) npcHalfStride.delete(seed)
      }
    }
    // 2. Active wheeled vehicles within 34 m of camera (continuous tire ruts & fading wet/muddy tracks).
    const vehicles = wheelVehicles()
    for (let vi = 0; vi < vehicles.length; vi++) {
      const veh = vehicles[vi]
      const vdx = veh.pos[0] - eye[0], vdz = veh.pos[2] - eye[2]
      if (vdx * vdx + vdz * vdz > 340 * 340) continue
      const q = veh.rot
      const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
      const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qz * qw), r02 = 2 * (qx * qz + qy * qw)
      const r10 = 2 * (qx * qy + qz * qw), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qx * qw)
      const r20 = 2 * (qx * qz - qy * qw), r21 = 2 * (qy * qz + qx * qw), r22 = 1 - 2 * (qx * qx + qy * qy)
      const detached = veh.detachedWheels ?? 0
      const slip = veh.slip ?? 0
      const oxBase = veh.bornLow[0] - veh.low[0] + veh.bornCom[0]
      const oyBase = veh.bornLow[1] - veh.low[1] + veh.bornCom[1]
      const ozBase = veh.bornLow[2] - veh.low[2] + veh.bornCom[2]
      const feet = veh.feet
      for (let fi = 0; fi < feet.length; fi++) {
        const key = veh.id * 8 + fi
        if ((detached & (1 << fi)) !== 0) {
          trails.liftWheel(key)
          continue
        }
        const f = feet[fi]
        const lx = f.at[0] - oxBase
        const ly = f.at[1] - f.reach * 0.72 - oyBase
        const lz = f.at[2] - ozBase
        const wx = veh.pos[0] + r00 * lx + r01 * ly + r02 * lz
        const wy = veh.pos[1] + r10 * lx + r11 * ly + r12 * lz
        const wz = veh.pos[2] + r20 * lx + r21 * ly + r22 * lz
        const g = groundSample(wx, wz, groundSampleScratch)
        wheelContactScratch[0] = wx
        wheelContactScratch[1] = g.y
        wheelContactScratch[2] = wz
        wheelStepScratch.wheelKey = key
        wheelStepScratch.at = wheelContactScratch
        wheelStepScratch.kind = g.kind
        wheelStepScratch.rain = rain
        wheelStepScratch.slip = slip
        wheelStepScratch.airborne = wy - g.y > 4.5
        trails.stepWheel(wheelStepScratch)
      }
    }
  }

  const planetTimingScratch: GPURenderPassTimestampWrites | undefined = clock
    ? { querySet: clock.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
    : undefined
  const clusterTimingScratch: { readonly cull: GPUComputePassTimestampWrites } | undefined = clock
    ? { cull: { querySet: clock.set, beginningOfPassWriteIndex: 10, endOfPassWriteIndex: 11 } }
    : undefined
  const volCloudsTimingScratch: VolumetricCloudsParams['timestampWrites'] = clock
    ? {
        trace: { querySet: clock.set, beginningOfPassWriteIndex: 14 },
        reproject: { querySet: clock.set, endOfPassWriteIndex: 15 },
      }
    : undefined
  const dynTimingScratch: readonly GPURenderPassTimestampWrites[] | undefined = clock
    ? [
        { querySet: clock.set, beginningOfPassWriteIndex: 12 },
        { querySet: clock.set, endOfPassWriteIndex: 13 },
      ]
    : undefined
  const marchTimingScratch: GPURenderPassTimestampWrites | undefined = clock
    ? { querySet: clock.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
    : undefined
  const gtaoTimingScratch: MarcherDrawExtra['gtaoTiming'] = clock
    ? {
        prefilter0: { querySet: clock.set, beginningOfPassWriteIndex: 6 },
        denoise: { querySet: clock.set, endOfPassWriteIndex: 7 },
      }
    : undefined
  const giTimingPhase1Scratch: MarcherDrawExtra['giTiming'] = clock
    ? {
        cascadeBegin: { querySet: clock.set, beginningOfPassWriteIndex: 6 },
        svgfEnd: { querySet: clock.set, endOfPassWriteIndex: 7 },
      }
    : undefined
  const giTimingPhase2Scratch: MarcherDrawExtra['giTiming'] = clock
    ? {
        cascadeBegin: { querySet: clock.set, beginningOfPassWriteIndex: 6 },
        cascadeEnd: { querySet: clock.set, endOfPassWriteIndex: 7 },
      }
    : undefined
  const giTimingPhase3Scratch: MarcherDrawExtra['giTiming'] = clock
    ? {
        trace: { querySet: clock.set, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 },
        svgfBegin: { querySet: clock.set, beginningOfPassWriteIndex: 8 },
        svgfEnd: { querySet: clock.set, endOfPassWriteIndex: 9 },
      }
    : undefined
  const portalTimingScratch: GPURenderPassTimestampWrites | undefined = clock
    ? { querySet: clock.set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 }
    : undefined

  const skyLutParamsScratch: MutableSkyLutParams = {
    sunDir: shown.rawSun,
    horizonWhiten: 0,
    horizonWarm: 0,
    rayleighScattering: [DEFAULT_ATMOSPHERE.rayleighScattering[0], DEFAULT_ATMOSPHERE.rayleighScattering[1], DEFAULT_ATMOSPHERE.rayleighScattering[2]],
    haze: 1.0,
    cameraAltitudeKm: 0.05,
    cameraForward: [0, 0, -1],
    cameraRight: [1, 0, 0],
    cameraUp: [0, 1, 0],
    cameraTanHalfFovY: 1,
    cameraAspect: 1,
  }
  const volCloudsParamsScratch: MutableVolCloudsParams = {
    renderSize: [1, 1],
    cameraPosKm: cloudPosKmScratch,
    cameraForward: [0, 0, -1],
    cameraRight: [1, 0, 0],
    cameraUp: [0, 1, 0],
    tanHalfFovY: 1,
    aspect: 1,
    sunDir: cloudSunDirScratch,
    sunColor: cloudSunColScratch,
    applySunTransmittance: true,
    ambientSky: cloudAmbSkyScratch,
    ambientGround: cloudAmbGndScratch,
    silverLiningG: 0.72,
    coverage: 0,
    densityScale: 7.4,
    cloudType: 0.78,
    detailErosion: 0.36,
    time: 0,
    strength: 0,
    reset: false,
    timestampWrites: undefined,
  }
  const marchExtraScratch: MutableMarchExtra = {
    dt: 0,
    podiumActive: false,
    waterCausticsPool: null,
    jitter: ZERO_JITTER,
    resetHistory: false,
    gtaoFrame: 0,
    gtaoTiming: undefined,
    skyLutBlend: 0,
    skySunDir: shown.rawSun,
    skyExposure: DEFAULT_SKY_EXPOSURE,
    visibleSkyGain: 1.0,
    reflectedSkyGain: 1.0,
    reflectedSkyWhiten: 0,
    bayWaterStyle: 0,
    foliageClean: 0,
    skyShExposure: DEFAULT_SKY_EXPOSURE,
    aerialExposure: DEFAULT_SKY_EXPOSURE,
    skyOvercast: 0,
    aerialStrength: 0,
    camAltKm: 0.05,
    dayFade: 1,
    volCloudsActive: false,
    dynShadowActive: false,
    clusterActive: false,
    skipLocalLights: false,
    froxelFogActive: false,
    giActive: false,
    giReset: false,
    giSvgfReset: false,
    giForceFull: false,
    giAmortizeStride: 8,
    giFlames: new Float32Array(0),
    giTiming: undefined,
    restirActive: false,
    restirReset: false,
    restirFrame: 0,
    restirDt: 0,
  }
  const grassUpdateScratch: { dt: number; pushPos: readonly [number, number, number] | null; forceRefresh: boolean } = {
    dt: 0,
    pushPos: null,
    forceRefresh: false,
  }
  const skyControlsScratch = makeSkyControlsScratch()
  const resolvedSkyScratch: ResolvedSkyExposures = {
    visibleSkyGain: 1.0,
    reflectedSkyGain: 1.0,
    skyShGain: 1.0,
    aerialGain: 1.0,
    visibleSkyExposure: DEFAULT_SKY_EXPOSURE,
    reflectedSkyExposure: DEFAULT_SKY_EXPOSURE,
    skyShExposure: DEFAULT_SKY_EXPOSURE,
    aerialExposure: DEFAULT_SKY_EXPOSURE,
    atmoHazeFloor: DEFAULT_ATMO_HAZE_FLOOR,
  }
  interface MutableHeroShadowCaster {
    skin: HeroShadowCaster['skin']
    worldMat: Float32Array
    deform: HeroShadowCaster['deform']
    deformOrigin: HeroShadowCaster['deformOrigin']
    frontZ: boolean
    frontNegative: boolean
    doorFLOpen: number
    partMask: number
    ejected: boolean
    planes: HeroShadowCaster['planes']
    live: HeroShadowCaster['live']
    hasEngineBay: boolean
  }
  const heroShadowPool: MutableHeroShadowCaster[] = []
  const heroShadowCastersScratch: MutableHeroShadowCaster[] = []
  const pushHeroShadowCaster = (p: HeroPosed): void => {
    const hero = p.hero
    if (!hero || !(p.cell > 0)) return
    const idx = heroShadowCastersScratch.length
    let slot = heroShadowPool[idx]
    if (!slot) {
      slot = {
        skin: hero.skin,
        worldMat: new Float32Array(16),
        deform: undefined,
        deformOrigin: undefined,
        frontZ: false,
        frontNegative: false,
        doorFLOpen: 0,
        partMask: HERO_ALL_PARTS >>> 0,
        ejected: false,
        planes: undefined,
        live: undefined,
        hasEngineBay: false,
      }
      heroShadowPool[idx] = slot
    }
    const [x, y, z, w] = p.rot
    const s = p.cell
    const ax = (1 - 2 * (y * y + z * z)) * s, ay = 2 * (x * y + w * z) * s, az = 2 * (x * z - w * y) * s
    const bx = 2 * (x * y - w * z) * s, by = (1 - 2 * (x * x + z * z)) * s, bz = 2 * (y * z + w * x) * s
    const cx = 2 * (x * z + w * y) * s, cy = 2 * (y * z - w * x) * s, cz = (1 - 2 * (x * x + y * y)) * s
    const crop = p.texOffset
    const tx = p.born.com[0] + (crop ? crop[0] : 0)
    const ty = p.born.com[1] + (crop ? crop[1] : 0)
    const tz = p.born.com[2] + (crop ? crop[2] : 0)
    const m = slot.worldMat
    m[0] = ax; m[1] = ay; m[2] = az; m[3] = 0
    m[4] = bx; m[5] = by; m[6] = bz; m[7] = 0
    m[8] = cx; m[9] = cy; m[10] = cz; m[11] = 0
    m[12] = p.pos[0] - (ax * tx + bx * ty + cx * tz)
    m[13] = p.pos[1] - (ay * tx + by * ty + cy * tz)
    m[14] = p.pos[2] - (az * tx + bz * ty + cz * tz)
    m[15] = 1
    const doorOpen = (p.doorFL ?? 0) > 0.005
    const intact = !doorOpen && !hero.hulk && !hero.ejected && hero.planes.length === 0 && !hero.live
      && !(p.deform?.impactCount)
      && (hero.partMask === undefined || (hero.partMask >>> 0) === (HERO_ALL_PARTS >>> 0))
    slot.skin = intact && hero.lod1 ? hero.lod1 : hero.skin
    slot.deform = p.deform
    slot.deformOrigin = crop
    slot.frontZ = hero.front >= 2
    slot.frontNegative = (hero.front & 1) !== 0
    slot.doorFLOpen = doorOpen ? (p.doorFL ?? 0) : 0
    let partMask = (hero.partMask ?? HERO_ALL_PARTS) >>> 0
    if (hero.livery && !hero.liveryOn) partMask = (partMask & ~hero.livery.equipmentParts) >>> 0
    slot.partMask = partMask
    slot.ejected = Boolean(hero.ejected)
    slot.planes = hero.planes.length ? hero.planes : undefined
    slot.live = hero.live
    slot.hasEngineBay = hasHeroEngineBay(hero)
    heroShadowCastersScratch.push(slot)
  }

  let shadowPiecesThisFrame = false
  let shadowHeroThisFrame = false
  let shadowHuskThisFrame = false
  let shadowHuskPass: HuskStreetPass | null = null
  let shadowSkinnedThisFrame = false
  const recordShadowCastersCb = (shadowPass: GPURenderPassEncoder, cascade: 0 | 1) => {
    if (shadowPiecesThisFrame) getFalling()?.recordShadowMeshes(shadowPass, cascade)
    if (shadowHeroThisFrame) getHeroRenderer()?.recordShadow(shadowPass, cascade)
    if (shadowHuskThisFrame) shadowHuskPass?.recordShadow?.(shadowPass, cascade)
    if (shadowSkinnedThisFrame) getFolk()?.characters?.recordShadow(shadowPass, cascade)
  }

  const out: ScenePassOut = {
    inSpace: false,
    upscaleActive: false,
    taaActive: false,
    taaReset: false,
    jitter: ZERO_JITTER,
    overlayTemporal: overlayTemporalScratch,
    activeProbe: null,
    seconds: 0,
    aspect: 1,
    isDebugOrPlain: false,
    fogLvl: 0,
    overcast: 0,
    physSun: shown.rawSun,
    twilight: 0,
    dayFade: 0,
    goldenHaze: 0,
    podiumDarkroom: false,
    skyLutActive: false,
    giActive: true,
    skyExposure: DEFAULT_SKY_EXPOSURE,
    froxelFogActive: false,
    lampPhases: 0,
    aerialStrength: 0,
    drawPeople: false,
    catenaryWanted: false,
    studioDarkBackdrop: false,
    clusterRan: false,
    dynShadowRan: false,
    volCloudsRan: false,
    gtaoRan: false,
    giRan: false,
    restirRan: false,
    contactShadowsActive: false,
    windowed: false,
    heroPieces: heroPiecesScratch,
  }

  const state: SceneRenderer = {
    taaFrame: 0,
    taaNeedsReset: true,
    taaWasActive: false,
    prevOverlayValid: false,
    prevOverlayAspect: 1,
    prevOverlayView,
    lastClusterActive: false,
    lastDynShadowActive: false,
    lastSkyLutActive: false,
    lastVolCloudsActive: false,
    lastFroxelFogActive: false,
    lastGiActive: false,
    lastRestirActive: false,
    lastCatenaryActive: false,
    lastCatenaryShadowActive: false,
    clusterHadLights: false,
    volCloudsNeedsReset: true,
    froxelFogNeedsReset: true,
    giNeedsReset: true,
    giSvgfReset: false,
    giForceFullFrames: 8,
    restirNeedsReset: true,
    restirFrame: 0,
    grassNeedsRefresh: false,
    lastWireRev: -1,
    lastWireX: NaN,
    lastWireZ: NaN,
    giMs: 0,
    giCascadeMs: 0,
    giTraceMs: 0,
    giSvgfMs: 0,
    out,
    bumpGiForceFull() {
      state.giForceFullFrames = Math.max(state.giForceFullFrames, 2)
    },
    recordPrevOverlayView(v: View, aspect: number) {
      prevOverlayEye[0] = v.eye[0]; prevOverlayEye[1] = v.eye[1]; prevOverlayEye[2] = v.eye[2]
      prevOverlayFwd[0] = v.forward[0]; prevOverlayFwd[1] = v.forward[1]; prevOverlayFwd[2] = v.forward[2]
      prevOverlayRight[0] = v.right[0]; prevOverlayRight[1] = v.right[1]; prevOverlayRight[2] = v.right[2]
      prevOverlayUp[0] = v.up[0]; prevOverlayUp[1] = v.up[1]; prevOverlayUp[2] = v.up[2]
      prevOverlayView.tanHalf = v.tanHalf
      state.prevOverlayAspect = aspect
      state.prevOverlayValid = true
    },
    renderScenePass(input: ScenePassInput): ScenePassOut {
      const {
        encoder, to, v, extView, flags, dt, now, worldRate,
        indoors, podiumActive, cameraCut, timed, timedPhase, timedBase, timedPace,
      } = input
      const taaPass = getTaaPass()
      const taaEnabled = getTaaEnabled()
      const upscaleMode = getUpscaleMode()
      const upscaleActive = Boolean(!indoors && taaPass && taaEnabled && upscaleMode !== 'off' && !off.has('taa') && pose.y <= spaceY && (flags & (PICK | COUNT | HEAT | PLAIN)) === 0)
      const taaActive = upscaleActive && upscaleMode === 'tsr'
      let taaReset = false
      let jitter: readonly [number, number] = ZERO_JITTER
      if (taaActive) {
        taaReset = state.taaNeedsReset || !state.taaWasActive || cameraCut
        jitter = upscaleJitter(state.taaFrame, to.size[0], canvas.width)
      } else if (state.taaWasActive) {
        resetTaa()
      }
      ndcJitterScratch[0] = taaActive ? (2 * jitter[0]) / to.size[0] : 0
      ndcJitterScratch[1] = taaActive ? -(2 * jitter[1]) / to.size[1] : 0
      overlayTemporalScratch.prevView = taaActive && !taaReset && state.prevOverlayValid ? prevOverlayView : null
      overlayTemporalScratch.prevAspect = state.prevOverlayAspect
      overlayTemporalScratch.writeVelocity = taaActive
      const overlayTemporal: OverlayTemporal = overlayTemporalScratch

      out.upscaleActive = upscaleActive
      out.taaActive = taaActive
      out.taaReset = taaReset
      out.jitter = jitter
      out.overlayTemporal = overlayTemporal
      out.activeProbe = null
      out.windowed = false
      out.gtaoRan = false
      out.clusterRan = false
      out.dynShadowRan = false
      out.volCloudsRan = false
      out.giRan = false
      out.restirRan = false

      const seconds = (now - started) / 1000
      const aspect = to.size[0] / Math.max(1, to.size[1])
      out.seconds = seconds
      out.aspect = aspect

      if (pose.y > spaceY) {
        out.inSpace = true
        const dropped = getPendingShaderProbe()
        if (dropped) {
          clearPendingShaderProbe()
          dropped.resolve([])
        }
        march.localLights.clear()
        state.lastClusterActive = false; state.lastDynShadowActive = false; state.lastSkyLutActive = false; state.lastVolCloudsActive = false; state.lastFroxelFogActive = false
        state.lastGiActive = false; state.lastRestirActive = false; state.lastCatenaryActive = false
        state.giMs = 0; state.giCascadeMs = 0; state.giTraceMs = 0; state.giSvgfMs = 0
        overlayPasses.passes = 0; overlayPasses.merged = 0; overlayPasses.mask = 0
        out.isDebugOrPlain = false
        out.fogLvl = 0
        out.overcast = 0
        out.physSun = shown.rawSun
        out.twilight = 0
        out.dayFade = 0
        out.goldenHaze = 0
        out.podiumDarkroom = false
        out.skyLutActive = false
        out.giActive = true
        out.skyExposure = DEFAULT_SKY_EXPOSURE
        out.froxelFogActive = false
        out.lampPhases = 0
        out.aerialStrength = 0
        out.drawPeople = false
        out.catenaryWanted = false
        out.studioDarkBackdrop = false
        heroPiecesScratch.length = 0
        // Where the page starts is the land's middle (land.rs HOME), 70 m east and 407 m south of the world's corner.
        const planet = getPlanet()
        if (planet) {
          planetOverScratch[0] = (pose.x - 70) / 1000
          planetOverScratch[1] = (pose.z - 407) / 1000
          planet.draw(encoder, to, v, pose.y / 1000, planetOverScratch, march.sun.s, march.day, seconds, timed ? planetTimingScratch : undefined)
        } else {
          ensurePlanet()
        }
        return out
      }

      out.inSpace = false
      const shaderProbeGpu = getShaderProbeGpu()
      const pendingProbe = getPendingShaderProbe()
      if (pendingProbe && shaderProbeGpu && !getLost()) {
        clearPendingShaderProbe()
        try {
          pxCoordsScratch.length = 0
          const n = pendingProbe.uvs.length
          while (pxCoordPool.length < n) pxCoordPool.push([0, 0])
          for (let i = 0; i < n; i++) {
            const [u, vv] = pendingProbe.uvs[i]
            const pair = pxCoordPool[i]
            pair[0] = Math.max(0, Math.min(to.size[0] - 1, Math.floor(Math.max(0, Math.min(1, u)) * to.size[0])))
            pair[1] = Math.max(0, Math.min(to.size[1] - 1, Math.floor(Math.max(0, Math.min(1, vv)) * to.size[1])))
            pxCoordsScratch.push(pair)
          }
          const scissor = shaderProbeGpu.prepare(pxCoordsScratch, to.size)
          activeProbeScratch.uvs = pendingProbe.uvs
          activeProbeScratch.scissor = scissor
          activeProbeScratch.resolve = pendingProbe.resolve
          activeProbeScratch.reject = pendingProbe.reject
          out.activeProbe = activeProbeScratch
        } catch (err) {
          pendingProbe.reject(err)
        }
      }

      const activeFeatures = getActiveFeatures()
      const budgetTier = getBudgetTier()
      const marineRef = getMarine()
      const dynShadows = getDynShadows()
      const skyLut = getSkyLut()
      const volClouds = getVolClouds()
      const giPass = getGiPass()
      const restirPass = getRestirPass()
      const catenaryWires = getCatenaryWires()
      const ph = getPlayHooks()
      const folkRef = getFolk()
      const fallingRef = getFalling()
      const heroRenderer = getHeroRenderer()
      const pillars = getPillars()
      const portalDraw = getPortalDraw()
      const skyEggs = getSkyEggs()
      const waterRef = getWater()
      const rubble = getRubble()
      const grass = getGrass()

      const isDebugOrPlain = (flags & (PICK | COUNT | HEAT | PLAIN)) !== 0 || march.under
      const fogLvl = Math.max(march.fog, marineRef?.strength ?? 0)
      // Style C (#1051) keeps fog a low bank: the sky, clouds and air above it read as clear (`fogLowLying`, style.ts).
      const fogSky = fogLvl * (1 - 0.85 * getSkyControls().fogLowLying * fogBank(fogLvl))
      const overcast = Math.max(march.rain, march.cloud, 0.72 * fogSky)
      const physSun = shown.rawSun
      // Keep physical sky LUT, clouds, aerial perspective, and fog ambient lit through civil twilight (rawSun.y in [-0.1, 0.1]) even after direct sunlight fades at the horizon (#407).
      const twT = Math.max(0, Math.min(1, (physSun[1] + 0.1) / 0.2))
      const twilight = Math.max(march.day, twT * twT * (3 - 2 * twT))
      const dayT = Math.max(0, Math.min(1, twilight / 0.22))
      const dayFade = dayT * dayT * (3 - 2 * dayT)
      const camAltKm = Math.max(0.005, (extView.eye[1] / M) * 0.001)
      // Clear-day golden-hour atmospheric Mie haze (#810): desktop/tablet only when sun is low so
      // sunlit street canyons and distant landmarks get shadowed golden depth without midday froxel cost.
      const goldenHaze = !phone && !globalThis.VW_LANDING
        ? march.day * shown.direct * Math.max(0, Math.min(1, (shown.low - 0.14) / 0.56)) * Math.max(0, 1 - Math.max(fogLvl, march.rain, march.cloud))
        : 0
      const weatherFogActive = fogLvl >= 0.02 || march.rain >= 0.02 || march.cloud >= 0.15 || goldenHaze >= 0.04

      const podiumDarkroom = podiumActive && march.tubeLights.darkBackdrop > 0.5
      const studioDarkBackdrop = march.tubeLights.darkBackdrop > 0.01
      const clusterActive = Boolean(getClusterLightsEnabled() && march.localLights.clustered && !off.has('lights') && !off.has('clusterLights'))
      const dynShadowActive = Boolean(!indoors && !podiumDarkroom && getDynShadowsEnabled() && dynShadows && activeFeatures.shadows && !activeFeatures.fastShade && (flags & SHADOWS) !== 0 && !isDebugOrPlain && !off.has('dynShadows') && march.day > 0.05 && shown.direct > 0.01 && march.sun.s[1] > 0.04)
      const skyLutActive = Boolean(getSkyLutEnabled() && skyLut && !isDebugOrPlain && !off.has('skyLut'))
      const volCloudsActive = Boolean(!indoors && !podiumDarkroom && !studioDarkBackdrop && getVolCloudsEnabled() && volClouds && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('volClouds') && march.air.clouds > 0.01 && dayFade >= 0.12)
      const froxelFogEnabled = getFroxelFogEnabled()
      if (!indoors && !podiumDarkroom && froxelFogEnabled && !getFroxelFog() && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('froxelFog') && pose.y <= 2500 && weatherFogActive) ensureFroxelFog()
      const froxelFogActive = Boolean(!indoors && !podiumDarkroom && froxelFogEnabled && getFroxelFog() && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('froxelFog') && pose.y <= 2500 && weatherFogActive)
      const giOverride = getGiOverride()
      const giWanted = giOverride !== null ? giOverride : (activeFeatures.gi && !activeFeatures.fastShade)
      // Quality steps `giFarLean`, `lightsBudget`, `restirOff`, `giOff` (res-governor.ts): the lighting budget this frame draws with.
      lightStepsScratch.giFarLean = shedding('giFarLean')
      lightStepsScratch.lightsBudget = shedding('lightsBudget')
      lightStepsScratch.restirOff = shedding('restirOff')
      lightStepsScratch.giOff = shedding('giOff')
      lightStepsScratch.fastShade = activeFeatures.fastShade
      const lit = lightBudgetFor(lightStepsScratch); setLightBudget(lit)
      const giActive = Boolean(!podiumActive && giPass && giWanted && lit.gi && !off.has('gi') && !isDebugOrPlain && (flags & (SHADOWS | FLAT)) === SHADOWS)
      if (!volCloudsActive) state.volCloudsNeedsReset = true
      if (!froxelFogActive) state.froxelFogNeedsReset = true
      if (!giActive) { state.giNeedsReset = true; state.giMs = 0; state.giCascadeMs = 0; state.giTraceMs = 0; state.giSvgfMs = 0 }
      state.lastClusterActive = clusterActive
      state.lastDynShadowActive = dynShadowActive
      state.lastSkyLutActive = skyLutActive
      state.lastVolCloudsActive = volCloudsActive
      state.lastFroxelFogActive = froxelFogActive

      // 1. Unified local lights + 512-light GPU compute 3D frustum clustering.
      const lampPhases = getLampPhaseOverride() ?? patrolPulseMask(seconds)
      updateLocalLights(v, lampPhases)
      const restirOverride = getRestirOverride()
      const restirWanted = restirOverride !== null ? restirOverride : (activeFeatures.gi && !activeFeatures.fastShade && budgetTier !== 'xr')
      const restirActive = Boolean(!podiumActive && restirPass && restirWanted && clusterActive && march.localLights.clusterCount > 0 && lit.restir && !off.has('restir') && !isDebugOrPlain)
      if (!restirActive) state.restirNeedsReset = true
      if (clusterActive && (march.localLights.clusterCount > 0 || state.clusterHadLights)) {
        march.localLights.dispatchCluster(
          encoder,
          v,
          aspect,
          undefined,
          undefined,
          timedBase ? clusterTimingScratch : undefined,
        )
        state.clusterHadLights = march.localLights.clusterCount > 0
        out.clusterRan = true
      }

      // 2. Physically based Sky & Atmosphere LUTs (dirty-tracked; ~0.03 ms cached noop).
      // Style C's clear-day sky fades out as the sun nears the horizon (golden hour keeps today's warm sky), unless a fog bank lies on the scene (dawn keeps its clear warm sky).
      const styleFade = Math.max(skyDayFade(physSun[1]), Math.min(1, fogLvl * 2))
      const skyControls = deps.bayDawn?.() ? BAY_DAWN_SKY : fadeSkyControls(getSkyControls(), styleFade, skyControlsScratch)
      let skyExposure = DEFAULT_SKY_EXPOSURE
      let aerialStrength = 0
      if (skyLutActive && skyLut) {
        const altQuantKm = Math.round(Math.max(0.01, camAltKm) * 100) / 100
        // Cap warm Mie haze during fog so foreground glass reflects cool misty coastal slate-blue sky.
        const atmoHaze = Math.max(skyControls.atmoHazeFloor, Math.min(2.6, (march.air.haze ?? 1.0) * (1.0 + Math.min(0.35, fogLvl * 0.35) + march.rain * 0.55 + march.cloud * 0.30)))
        skyLutParamsScratch.sunDir = physSun
        skyLutParamsScratch.haze = atmoHaze
        skyLutParamsScratch.horizonWhiten = horizonWhitenAmount(skyControls, styleFade, physSun[1])
        skyLutParamsScratch.horizonWarm = goldenWarmAmount(skyControls, physSun[1], fogLvl)
        for (let k = 0; k < 3; k++) skyLutParamsScratch.rayleighScattering[k] = DEFAULT_ATMOSPHERE.rayleighScattering[k] * skyControls.rayleighScale[k]
        skyLutParamsScratch.cameraAltitudeKm = altQuantKm
        skyLutParamsScratch.cameraForward = extView.forward
        skyLutParamsScratch.cameraRight = extView.right
        skyLutParamsScratch.cameraUp = extView.up
        skyLutParamsScratch.cameraTanHalfFovY = extView.tanHalf
        skyLutParamsScratch.cameraAspect = aspect
        skyLut.update(encoder, skyLutParamsScratch)
        // Calibrate physical Hillaire radiance to vibrant California clear-day blue (~1.12) and a gentle
        // golden-hour boost (~1.26 max) so sunset stays rich amber without clipping or bleaching downtown.
        skyExposure = (DEFAULT_SKY_EXPOSURE + 0.14 * shown.low) * (1.0 - 0.18 * overcast)
        aerialStrength = Math.exp(-Math.max(camAltKm - 1.0, 0) * 0.65) * dayFade * (1.0 - Math.min(1, fogSky * 0.85)) * (1.0 - 0.38 * shown.low) * (1.0 - 0.35 * (froxelFogActive ? goldenHaze : 0))
      }
      resolveSkyExposures(skyExposure, skyControls, resolvedSkyScratch)

      // 3. Quarter-res 4x4 temporally amortized Volumetric 3D Clouds (faded cleanly off at night).
      if (volCloudsActive && volClouds) {
        const volCloudsMax = getVolCloudsMax()
        if (to.size[0] > volCloudsMax[0] || to.size[1] > volCloudsMax[1]) {
          ensureVolCloudsSize(to.size[0], to.size[1])
        }
        const airCloud = Math.max(0, Math.min(1, march.air.clouds))
        let cov = airCloud <= 0 ? 0 : 0.49 + 0.07 * airCloud
        let dens = 7.4
        let cType = 0.78
        let erosion = 0.36
        // Style C (#1051): clear days keep readable white cumulus puffs instead of thin wisps; weather paths below win.
        if (airCloud > 0 && skyControls.clearCloudCover > cov) cov = skyControls.clearCloudCover
        // Its puffs are cut harder too (#1440): at the base erosion their sides faded over a street's width of sky.
        // By the share of the clear day sky that is left, so golden hour, the Bay's dawn, cloud, fog and rain keep their own.
        const crisp = airCloud > 0 && skyControls !== BAY_DAWN_SKY ? Math.min(1, skyControls.clearCloudCover / STYLE_C_SKY_CONTROLS.clearCloudCover) * Math.max(0, 1 - Math.max(march.cloud, march.rain, fogSky) * 4) : 0
        dens += 2.6 * crisp
        erosion += 0.2 * crisp
        if (march.cloud > 0) {
          cov = Math.max(cov, 0.58 + march.cloud * 0.32)
          dens = Math.max(dens, 7.2 + march.cloud * 2.0)
          cType = Math.min(cType, 0.78 - march.cloud * 0.46)
          erosion = Math.min(erosion, 0.36 - march.cloud * 0.12)
        }
        // Style C (#1160): over a low dawn bank the sky stays mostly clear (`fogBankCloudCover`), not the fog's overcast.
        const bankSky = skyControls.fogBankCloudCover > 0 ? skyControls.fogLowLying * fogBank(fogLvl) : 0
        if (fogSky > 0) {
          cov = Math.max(cov, 0.60 + fogSky * 0.26)
          dens = Math.max(dens, 6.2 + fogSky * 1.8)
          cType = Math.min(cType, 0.35)
          erosion = Math.min(erosion, 0.24)
        }
        if (march.rain > 0) {
          cov = Math.max(cov, 0.66 + march.rain * 0.28)
          dens = Math.max(dens, 6.4 + march.rain * 2.8)
          cType = Math.min(cType, 0.22)
          erosion = Math.min(erosion, 0.20)
        }
        const drySky = Math.max(0, 1 - Math.max(march.rain, march.cloud) * 4)
        if (bankSky > 0 && drySky > 0) cov += (skyControls.fogBankCloudCover - cov) * bankSky * drySky
        // Style C golden hour (C-04, #1160): crisp sculpted clouds with bright gold sun-lit rims and rose-lavender shadow faces.
        const goldenCloud = goldenWarmAmount(skyControls, physSun[1], fogLvl) * drySky
        if (goldenCloud > 0) {
          dens += 3.2 * goldenCloud
          erosion = Math.min(0.46, erosion + 0.09 * goldenCloud)
        }
        cov = Math.min(0.94, cov)
        const twilightFade = Math.min(1, Math.max(0, (dayFade - 0.12) / 0.26))
        const cloudStrength = twilightFade * (0.86 + 0.14 * Math.max(airCloud, march.cloud, fogSky, march.rain))
        const sunAtten = (1.0 - march.rain * 0.45 - march.cloud * 0.28 - fogSky * 0.30) * (1.0 - 0.34 * shown.low)
        cloudPosKmScratch[0] = pose.x * 0.001; cloudPosKmScratch[1] = camAltKm; cloudPosKmScratch[2] = pose.z * 0.001
        cloudSunDirScratch[0] = physSun[0]; cloudSunDirScratch[1] = physSun[1]; cloudSunDirScratch[2] = physSun[2]
        cloudSunColScratch[0] = 3.55 * sunAtten * (1 + 1.05 * goldenCloud)
        cloudSunColScratch[1] = 3.40 * sunAtten * (1 + 0.65 * goldenCloud)
        cloudSunColScratch[2] = 3.22 * sunAtten * (1 + 0.04 * goldenCloud)
        const cloudSilverG = (0.72 - 0.18 * shown.low) * (1.0 - 0.35 * fogSky)
        const fogAmbBoost = fogSky > 0.05 || march.cloud > 0.1 ? Math.max(fogSky, march.cloud) : 0
        if (fogAmbBoost > 0) {
          cloudAmbSkyScratch[0] = 0.34 + 0.20 * fogAmbBoost
          cloudAmbSkyScratch[1] = 0.42 + 0.18 * fogAmbBoost
          cloudAmbSkyScratch[2] = 0.54 + 0.14 * fogAmbBoost
          cloudAmbGndScratch[0] = 0.22 + 0.14 * fogAmbBoost
          cloudAmbGndScratch[1] = 0.25 + 0.15 * fogAmbBoost
          cloudAmbGndScratch[2] = 0.30 + 0.16 * fogAmbBoost
        } else {
          cloudAmbSkyScratch[0] = 0.30 + 0.08 * shown.low + 0.14 * goldenCloud
          cloudAmbSkyScratch[1] = 0.44 - 0.12 * shown.low - 0.09 * goldenCloud
          cloudAmbSkyScratch[2] = 0.68 - 0.26 * shown.low + 0.09 * goldenCloud
          cloudAmbGndScratch[0] = 0.15 + 0.08 * shown.low + 0.08 * goldenCloud
          cloudAmbGndScratch[1] = 0.17 - 0.02 * shown.low - 0.03 * goldenCloud
          cloudAmbGndScratch[2] = 0.22 - 0.06 * shown.low + 0.11 * goldenCloud
        }
        volCloudsParamsScratch.renderSize = to.size
        volCloudsParamsScratch.cameraPosKm = cloudPosKmScratch
        volCloudsParamsScratch.cameraForward = v.forward
        volCloudsParamsScratch.cameraRight = v.right
        volCloudsParamsScratch.cameraUp = v.up
        volCloudsParamsScratch.tanHalfFovY = v.tanHalf
        volCloudsParamsScratch.aspect = aspect
        volCloudsParamsScratch.sunDir = cloudSunDirScratch
        volCloudsParamsScratch.sunColor = cloudSunColScratch
        volCloudsParamsScratch.applySunTransmittance = true
        volCloudsParamsScratch.ambientSky = cloudAmbSkyScratch
        volCloudsParamsScratch.ambientGround = cloudAmbGndScratch
        volCloudsParamsScratch.silverLiningG = cloudSilverG
        volCloudsParamsScratch.coverage = cov
        volCloudsParamsScratch.densityScale = dens
        volCloudsParamsScratch.cloudType = cType
        volCloudsParamsScratch.detailErosion = erosion
        volCloudsParamsScratch.time = seconds
        volCloudsParamsScratch.strength = cloudStrength
        volCloudsParamsScratch.reset = taaReset || state.volCloudsNeedsReset
        volCloudsParamsScratch.timestampWrites = timedBase ? volCloudsTimingScratch : undefined
        volClouds.update(encoder, volCloudsParamsScratch)
        state.volCloudsNeedsReset = false
        out.volCloudsRan = true
      }

      // 4. Sync character weapon pose, prepare people (populating `me.handR`), then step combat weapons
      //    using this frame's exact right-hand transform so blades/muzzles stay locked to the figure with zero lag.
      ph?.syncWeapon(dt, v, worldRate)
      folkSeen.clear()
      const drawPeople = Boolean(folkRef && (seen.first > 0 || eagerAll) && !off.has('people') && folkRef.prepare(to, v, (playClock.at(now) - started) / 1000, dynShadowActive, overlayTemporal))
      ph?.stepFight(dt, v, worldRate)

      // 5. Dynamic-object 2-cascade directional shadow maps (cars/pieces + mesh LOD cars + people -> sampled in march-shade.ts).
      if (dynShadowActive && dynShadows) {
        dynShadows.beginFrame()
        dynShadows.updateView(v.eye, march.sun.s)
        const carShadowsOn = !off.has('pieces') && !off.has('pieceShadows')
        const hasShadowMeshes = Boolean(fallingRef && carShadowsOn && fallingRef.castShadows(dynShadows, v))
        const heroRef = getHeroRenderer()
        heroShadowCastersScratch.length = 0
        if (heroRef && carShadowsOn && !indoors) {
          if (fallingRef && !off.has('hero')) {
            const list = fallingRef.list()
            for (let i = 0; i < list.length; i++) {
              const p = list[i]
              if (p.hero && p.cell > 0) pushHeroShadowCaster(p)
            }
          }
          const streetCars = input.streetMeshCars
          if (streetCars && !off.has('streetCars')) {
            for (let i = 0; i < streetCars.length; i++) pushHeroShadowCaster(streetCars[i])
          }
        }
        let hasHeroShadows = false
        try {
          hasHeroShadows = Boolean(heroRef && heroRef.castShadows(dynShadows, heroShadowCastersScratch))
        } finally {
          for (let i = 0; i < heroShadowCastersScratch.length; i++) {
            const s = heroShadowCastersScratch[i]
            s.deform = undefined; s.deformOrigin = undefined; s.planes = undefined; s.live = undefined
          }
          heroShadowCastersScratch.length = 0
        }
        const huskActive = carShadowsOn && !off.has('husk') && !indoors && !input.resetInProgress ? huskStreet() : null
        const hasHuskShadows = Boolean(huskActive?.castShadows?.(dynShadows))
        if (drawPeople && folkRef) folkRef.castShadows(dynShadows)
        if (!indoors && !podiumActive && !off.has('furniture') && !off.has('furnitureShadows')) furnitureView()?.castShadows(dynShadows, v.eye)
        // Skinned people cast their own bodies (#1066); a street with no pieces still needs the cascade passes for them.
        const hasSkinnedCasters = Boolean(drawPeople && folkRef?.hasSkinned && folkRef.characters?.castShadows(dynShadows))
        shadowPiecesThisFrame = Boolean(hasShadowMeshes && fallingRef)
        shadowHeroThisFrame = hasHeroShadows
        shadowHuskThisFrame = hasHuskShadows
        shadowHuskPass = hasHuskShadows ? huskActive : null
        shadowSkinnedThisFrame = hasSkinnedCasters
        dynShadows.render(
          encoder,
          shadowPiecesThisFrame || shadowHeroThisFrame || shadowHuskThisFrame || hasSkinnedCasters ? recordShadowCastersCb : undefined,
          timedBase ? dynTimingScratch : undefined,
        )
        const dynLive = dynShadows.stats().active
        if (dynLive) out.dynShadowRan = true
        if (drawPeople && folkRef?.hasSkinned) folkRef.characters?.setDynamicShadowLive(dynLive)
      }

      // 5b. Analytic overhead catenary wire span sync + 2-cascade light-space soft shadow map (`rg16float`, sampled in march-shade.ts).
      const catenaryWanted = Boolean(catenaryWires && getCatenaryEnabled() && !podiumActive && !indoors && march.tubeLights.darkBackdrop <= 0.01 && !isDebugOrPlain && !off.has('catenary'))
      if (catenaryWires) {
        if (catenaryWanted) {
          const wRev = overheadWiresRevision()
          const strung = wRev !== state.lastWireRev || furniture.told !== lastWireTold || !Number.isFinite(state.lastWireX) || Math.hypot(v.eye[0] - state.lastWireX, v.eye[2] - state.lastWireZ) > 320
          if (strung || furniture.stir !== lastWireStir) {
            const wireRadius = phone ? 2800 : 4400
            if (strung) wiresStrung = tieWires(overheadWires(v.eye[0], v.eye[2], wireRadius), overheadMasts(v.eye[0], v.eye[2], wireRadius + 80), furniture.poles(v.eye[0], v.eye[2], wireRadius))
            lastWireTold = furniture.told
            // Lines tied to a pole that was knocked down go with it (#1450).
            lastWireStir = furniture.stir
            const spans = furniture.slack(wiresStrung)
            wireAnchorScratch[0] = Math.floor(v.eye[0] / 64) * 64
            wireAnchorScratch[1] = Math.floor(v.eye[1] / 64) * 64
            wireAnchorScratch[2] = Math.floor(v.eye[2] / 64) * 64
            catenaryWires.setSpans(spans, wireAnchorScratch)
            state.lastWireRev = wRev
            state.lastWireX = v.eye[0]
            state.lastWireZ = v.eye[2]
          }
        }
        marchAnchorScratch[0] = Math.floor(extView.eye[0] / 64) * 64
        marchAnchorScratch[1] = Math.floor(extView.eye[1] / 64) * 64
        marchAnchorScratch[2] = Math.floor(extView.eye[2] / 64) * 64
        const wireShadowStrength =
          catenaryWanted &&
          getCatenaryShadowsEnabled() &&
          activeFeatures.shadows &&
          !activeFeatures.fastShade &&
          (flags & SHADOWS) !== 0 &&
          march.day > 0.05 &&
          shown.direct > 0.02 &&
          march.sun.s[1] > 0.04
            ? Math.max(0, Math.min(1, shown.direct * march.day * (1 - overcast * 0.85)))
            : 0
        state.lastCatenaryShadowActive = catenaryWires.renderShadows(encoder, extView.eye, march.sun.s, marchAnchorScratch, wireShadowStrength)
      } else {
        state.lastCatenaryShadowActive = false
      }

      // GI's clipmap is world-space and both SVGF and ReSTIR reproject across dynamic render-scale steps via prevRenderInfo (#407).
      const giDoReset = state.giNeedsReset || cameraCut
      const giDoForceFull = state.giForceFullFrames > 0 || giDoReset
      const restirDoReset = state.restirNeedsReset || cameraCut
      const pillarsFrame = pillars?.beforeDraw(dt, extView, seconds, giActive, froxelFogActive)
      marchExtraScratch.dt = dt
      marchExtraScratch.podiumActive = podiumActive
      marchExtraScratch.waterCausticsPool = pillarsFrame?.waterCausticsPool ?? null
      marchExtraScratch.jitter = jitter
      marchExtraScratch.resetHistory = taaReset || cameraCut
      marchExtraScratch.gtaoFrame = taaActive ? state.taaFrame : 0
      marchExtraScratch.gtaoTiming = timedBase ? gtaoTimingScratch : undefined
      // Blend physical sky LUT smoothly back to calibrated legacy navy night sky as dayFade -> 0.
      marchExtraScratch.skyLutBlend = skyLutActive ? dayFade : 0.0
      marchExtraScratch.skySunDir = physSun
      marchExtraScratch.skyExposure = skyExposure
      marchExtraScratch.visibleSkyGain = resolvedSkyScratch.visibleSkyGain
      marchExtraScratch.reflectedSkyGain = resolvedSkyScratch.reflectedSkyGain
      marchExtraScratch.reflectedSkyWhiten = skyControls.reflectedSkyWhiten
      marchExtraScratch.bayWaterStyle = skyControls.bayWaterStyle
      marchExtraScratch.foliageClean = skyControls.foliageClean
      marchExtraScratch.skyShExposure = resolvedSkyScratch.skyShExposure
      marchExtraScratch.aerialExposure = resolvedSkyScratch.aerialExposure
      marchExtraScratch.skyOvercast = overcast
      marchExtraScratch.aerialStrength = aerialStrength
      marchExtraScratch.camAltKm = camAltKm
      marchExtraScratch.dayFade = dayFade
      marchExtraScratch.volCloudsActive = volCloudsActive
      marchExtraScratch.dynShadowActive = dynShadowActive && (dynShadows?.stats().active ?? false)
      marchExtraScratch.clusterActive = clusterActive
      marchExtraScratch.skipLocalLights = indoors
      marchExtraScratch.froxelFogActive = froxelFogActive
      marchExtraScratch.giActive = giActive
      marchExtraScratch.giReset = giDoReset
      marchExtraScratch.giSvgfReset = state.giSvgfReset
      marchExtraScratch.giForceFull = giDoForceFull
      // Quality step `giHalfRate` (res-governor.ts): the cascades re-traced over 16 frames, not 8.
      marchExtraScratch.giAmortizeStride = shedding('giHalfRate') ? 16 : 8
      marchExtraScratch.giFlames = getFlames()
      marchExtraScratch.giTiming = timedPhase === 1 || timedPace
        ? giTimingPhase1Scratch
        : timedPhase === 2
          ? giTimingPhase2Scratch
          : timedPhase === 3
            ? giTimingPhase3Scratch
            : undefined
      const contactShadowsActive = !phone && !activeFeatures.fastShade && activeFeatures.shadows && activeFeatures.volumetrics && (flags & SHADOWS) !== 0 && !podiumActive && !off.has('contact')
      out.contactShadowsActive = contactShadowsActive
      marchExtraScratch.restirActive = restirActive
      marchExtraScratch.restirReset = restirDoReset
      marchExtraScratch.restirFrame = state.restirFrame
      marchExtraScratch.restirDt = dt
      const groundTrails = getGroundTrails?.() ?? null
      const suppressTrails = podiumActive || indoors || off.has('trails')
      if (!groundTrails && !podiumActive && !off.has('trails')) ensureGroundTrails?.()
      if (groundTrails) {
        groundTrails.setSuppressed(suppressTrails)
        if (!suppressTrails) {
          const wantTrailDim = (phone || activeFeatures.fastShade) ? GROUND_TRAIL_LOW_DIM : GROUND_TRAIL_HIGH_DIM
          if (groundTrails.dim !== wantTrailDim) groundTrails.setResolution(wantTrailDim)
          if (ph && worldRate > 0) stepTrailActors(groundTrails, extView.eye, ph.groundSample, ph.wheelVehicles, march.rain)
          groundTrails.update(encoder, extView.eye, dt * worldRate)
        }
      }
      const brickSurface = getBrickSurface?.() ?? null
      const suppressBrickSurf = podiumActive || activeFeatures.fastShade || off.has('brickSurface')
      if (!brickSurface && !podiumActive && !activeFeatures.fastShade && !off.has('brickSurface')) ensureBrickSurface?.()
      if (brickSurface) {
        brickSurface.setSuppressed(suppressBrickSurf)
        if (!suppressBrickSurf) brickSurface.update(encoder, world, extView.eye)
      }
      // (ReSTIR is not timed, #255: with timestamps written on its passes, a Mac busy with other work lost the
      // device in the first frames with a lamp in view, about one boot in ten. Metal failed the frame's command buffer
      // as "Insufficient Memory", though almost nothing was held. test/sf-device-loss.mjs counts it.)
      march.draw(
        encoder,
        to,
        extView,
        flags,
        seconds,
        timed ? marchTimingScratch : undefined,
        undefined,
        undefined,
        marchExtraScratch,
      )
      out.gtaoRan = march.gtaoRan
      const giRan = march.giRan
      // Skinned people take their ambient light from the cascades the march's GI just wrote (#1066), before the overlays draw them.
      if (drawPeople && folkRef?.hasSkinned) folkRef.characters?.recordGiProbe(encoder, giRan ? giPass : null)
      const restirRan = march.restirRan
      out.giRan = giRan
      out.restirRan = restirRan
      state.lastGiActive = giRan
      state.lastRestirActive = restirRan
      if (giRan) {
        state.giNeedsReset = false
        state.giSvgfReset = false
        if (state.giForceFullFrames > 0) state.giForceFullFrames--
      }
      if (restirRan) {
        state.restirNeedsReset = false
        state.restirFrame++
      }
      if (out.activeProbe && shaderProbeGpu) {
        march.probeShade(encoder, to, shaderProbeGpu.queryBuffer, shaderProbeGpu.worldTexView, out.activeProbe.scissor)
        shaderProbeGpu.copyWorldToOut(encoder)
      }
      const sceneVelocity = taaActive ? march.velocityView : null
      out.windowed = portalDraw?.(encoder, to, v, seconds, timed ? portalTimingScratch : undefined, sceneVelocity) === true
      if (!march.under) {
        // Volumetric 3D clouds are now composited inline in march-shade.ts's sky-miss branch behind USE_VOL_CLOUDS (#1182);
        // farModel and portalDraw overwrite sky pixels cleanly on top.
        if (!podiumActive && !studioDarkBackdrop && !off.has('far')) farModel.draw(encoder, to, extView, sceneVelocity)
        if (skyEggs && !indoors && !studioDarkBackdrop && !podiumDarkroom) skyEggs.draw(encoder, to, farModel.depth, v, seconds, farModel.portalMask, sceneVelocity)
        if (marineRef && !froxelFogActive && !studioDarkBackdrop && !podiumDarkroom) marineRef.draw(encoder, to, farModel.depth, extView, seconds)
      }
      if (waterRef && !podiumActive && !off.has('water')) waterRef.draw(encoder, to, extView, seconds)
      // Far model emits static camera-reprojected velocity directly; portal, rubble, and sky-eggs write their own (2, 2) markers (#1181).
      if (rubble && !indoors && !off.has('avbd') && rubble.count > 0) { rubble.step(encoder, Math.min(dt * worldRate, 1 / 30)); rubble.drawTo(encoder, to, v, undefined, sceneVelocity) }
      // Grass over the ground (#226): depth-tested into the picture with per-blade wind velocity and Halton jitter.
      // Skipped on `min` (`fastShade`) to save 400K blade vertices + a full target load/store pass on integrated GPUs (#941).
      if (grass && ph && !activeFeatures.fastShade && !podiumActive && !indoors && !off.has('grass')) {
        grassUpdateScratch.dt = dt * worldRate
        grassUpdateScratch.pushPos = ph.me.feet?.at ?? null
        grassUpdateScratch.forceRefresh = state.grassNeedsRefresh
        grass.update(v.eye, ph.groundSample, grassUpdateScratch)
        state.grassNeedsRefresh = false
        grass.draw(encoder, to, v, undefined, taaActive ? march.velocityView : null, overlayTemporal)
      }
      if (!indoors && !off.has('carplay')) carplay.unit?.frame(now, seconds, v.eye)
      heroPiecesScratch.length = 0
      if (heroRenderer && fallingRef && !off.has('pieces') && !off.has('hero') && !indoors) {
        const list = fallingRef.list()
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          if (p.hero && p.cell > 0) heroPiecesScratch.push(p)
        }
      }

      out.isDebugOrPlain = isDebugOrPlain
      out.fogLvl = fogLvl
      out.overcast = overcast
      out.physSun = physSun
      out.twilight = twilight
      out.dayFade = dayFade
      out.goldenHaze = goldenHaze
      out.podiumDarkroom = podiumDarkroom
      out.skyLutActive = skyLutActive
      out.giActive = giActive
      // Forward the decoupled diffuse SH / hero IBL exposure (`skyShExposure`) to overlays (#1042).
      out.skyExposure = resolvedSkyScratch.skyShExposure
      out.froxelFogActive = froxelFogActive
      out.lampPhases = lampPhases
      out.aerialStrength = aerialStrength
      out.drawPeople = drawPeople
      out.catenaryWanted = catenaryWanted
      out.studioDarkBackdrop = studioDarkBackdrop
      return out
    },
  }

  return state
}
