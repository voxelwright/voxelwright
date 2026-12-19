// The frame loop's reusable objects: each pass's input is written into one of these every frame, so that `frame()`
// allocates nothing.
import type { Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { FroxelFogApplyParams } from '../../../../../engine/page/froxel-fog.ts'
import type { GlowLookInput, HeroChassisMask } from '../../../../../engine/page/looks.ts'
import type { CombatOpticsInput } from '../../../../../engine/page/glow.ts'
import type { SpeedOpticsLevel } from '../../../../../engine/page/hud-shell.ts'
import { FINE } from '../../../../../engine/page/main/types.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { TaaInput } from '../../../../../engine/page/taa.ts'
import type { OverlayFrameInput } from './frame-overlays.ts'
import type { ScenePassInput, ScenePassOut } from './frame-scene.ts'

import type { FrameLoopDeps, FrameTimestampClock } from './frame-loop-contract.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import type { QualitySpec } from '../../../../../engine/page/perf-mode.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'

export const EMPTY_STREET_MESH_CARS: readonly StreetMeshCar[] = []

interface MutableOverlayFrameInput {
  encoder: GPUCommandEncoder
  to: Offscreen
  view: View
  overlayTemporal: OverlayFrameInput['overlayTemporal']
  seconds: number
  dt: number
  worldRate: number
  qualityTier: QualityTier
  qualitySpec: QualitySpec | undefined
  groundY: number | undefined
  groundSlope: number
  aspect: number
  flags: number
  indoors: boolean
  podiumActive: boolean
  podiumDarkroom: boolean
  studioDarkBackdrop: boolean
  isDebugOrPlain: boolean
  cameraCut: boolean
  taaActive: boolean
  overlayAuxNeeded: boolean
  taaReset: boolean
  upscaleActive: boolean
  upscaleMode: UpscaleMode
  jitter: readonly [number, number]
  fogLvl: number
  overcast: number
  goldenHaze: number
  twilight: number
  dayFade: number
  physSun: readonly [number, number, number]
  skyLutActive: boolean
  giActive: boolean
  dynShadowRan: boolean
  skyExposure: number
  aerialStrength: number
  shownDirect: number
  shownLow: number
  lampPhases: number
  drawPeople: boolean
  catenaryWanted: boolean
  froxelFogActive: boolean
  contactShadowsActive: boolean
  timedBase: boolean
  timedPace: boolean
  streetMeshCars: readonly StreetMeshCar[]
  activeProbe: OverlayFrameInput['activeProbe']
}

interface MutablePortalMask {
  view: GPUTextureView
  uvMax: readonly [number, number]
  uvClamp: readonly [number, number]
}

export function createFrameScratch(clock: FrameTimestampClock | null, rawSun: OverlayFrameInput['physSun'], tier: QualityTier, world: FrameLoopDeps['world']) {
  const heroMaskScratch: {
    center: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    forward: readonly [number, number, number]
    halfExtents: readonly [number, number, number]
    wheels: readonly (readonly [number, number, number, number])[]
  } = {
    center: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], halfExtents: [10, 7, 22], wheels: [],
  }
  const glowLookScratch: {
    theme?: GlowLookInput['theme']
    buffers?: GlowLookInput['buffers']
    view?: View | null
    aspect?: number
    worldAnchor?: GlowLookInput['worldAnchor']
    motionBlur?: number
    motionBlurMaxPx?: number
    heroMask?: HeroChassisMask | null
    reducedMotion?: boolean
    cameraCut?: boolean
    dof?: GlowLookInput['dof']
    inkScale?: number
    exposureEv?: number
    albedoPreserveBloom?: boolean
    letterbox?: number
    time?: number
    cityLamps?: boolean
  } = {}
  const drivingOpticsScratch: {
    night: number; rain: number; speedKmh: number; boost: number
    chromaticLevel: SpeedOpticsLevel; reducedMotion: boolean
    surfaceAux: GPUTextureView | null; lowTier: boolean
  } = {
    night: 0, rain: 0, speedKmh: 0, boost: 0,
    chromaticLevel: 'high', reducedMotion: false,
    surfaceAux: null, lowTier: false,
  }
  const atmosphereOpticsScratch: {
    heatMirage: number
    time: number
    depthView: GPUTextureView
    depthSize: readonly [number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    tanHalf: number
    eyeAboveGroundCells: number
    disabled: boolean
  } = {
    heatMirage: 0,
    time: 0,
    depthView: null as unknown as GPUTextureView,
    depthSize: [1, 1],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 0.7,
    eyeAboveGroundCells: 20,
    disabled: true,
  }
  const eyeWasScratch: [number, number, number] = [0, 0, 0]
  const taaPrevEyeScratch: [number, number, number] = [0, 0, 0]
  const hwUiSizeScratch: [number, number] = [1, 1]
  const taaPrevFwdScratch: [number, number, number] = [0, 0, 1]
  const frustumScratch: {
    eye: readonly [number, number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    tanHalfX: number
  } = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], tanHalfX: 1 }
  const canvasSizeScratch: [number, number] = [1, 1]
  const sunTendTimingScratch: { querySet: GPUQuerySet; begin: number; end: number } | undefined = clock
    ? { querySet: clock.set, begin: 4, end: 5 }
    : undefined
  const taaTimingScratch: GPURenderPassTimestampWrites | undefined = clock
    ? { querySet: clock.set, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 }
    : undefined
  const sceneInputScratch: ScenePassInput = {
    encoder: null as unknown as GPUCommandEncoder,
    to: null as unknown as Offscreen,
    v: null as unknown as View,
    extView: null as unknown as View,
    flags: 0,
    dt: 0,
    now: 0,
    worldRate: 1,
    indoors: false,
    podiumActive: false,
    cameraCut: false,
    timed: false,
    timedPhase: -1,
    timedBase: false,
    timedPace: false,
    streetMeshCars: EMPTY_STREET_MESH_CARS,
  }
  const overlayInputScratch: MutableOverlayFrameInput = {
    encoder: null as unknown as GPUCommandEncoder,
    to: null as unknown as Offscreen,
    view: null as unknown as View,
    overlayTemporal: null as unknown as OverlayFrameInput['overlayTemporal'],
    seconds: 0,
    dt: 0,
    worldRate: 1,
    qualityTier: 'high',
    qualitySpec: undefined,
    groundY: undefined,
    groundSlope: 0,
    aspect: 1,
    flags: 0,
    indoors: false,
    podiumActive: false,
    podiumDarkroom: false,
    studioDarkBackdrop: false,
    isDebugOrPlain: false,
    cameraCut: false,
    taaActive: false,
    overlayAuxNeeded: false,
    taaReset: false,
    upscaleActive: false,
    upscaleMode: 'tsr',
    jitter: [0, 0] as readonly [number, number],
    fogLvl: 0,
    overcast: 0,
    goldenHaze: 0,
    twilight: 0,
    dayFade: 0,
    physSun: rawSun,
    skyLutActive: false,
    giActive: true,
    dynShadowRan: false,
    skyExposure: 1,
    aerialStrength: 0,
    shownDirect: 1,
    shownLow: 0,
    lampPhases: 0,
    drawPeople: false,
    catenaryWanted: false,
    froxelFogActive: false,
    contactShadowsActive: false,
    timedBase: false,
    timedPace: false,
    streetMeshCars: EMPTY_STREET_MESH_CARS,
    activeProbe: null,
  }
  const combatOpticsPacedScratch: { -readonly [K in keyof CombatOpticsInput]: CombatOpticsInput[K] } = {
    view: null as unknown as View,
    time: 0,
    depth: null,
    depthSize: undefined,
    night: 0,
    exposure: undefined,
    adsBokeh: 0,
    adsFocusDepth: 0,
    thermalMode: 'off',
    reticle: null,
    ambientRim: 0,
    hitPulse: 0,
    hitAngleRad: 0,
    suppression: 0,
    reducedFlash: false,
    wakes: undefined,
    wakeCount: 0,
    emitters: undefined,
    emitterCount: 0,
  }
  let lastEdit = -1, lastMade = -1
  const taaInputScratch: TaaInput = {
    color: null as unknown as GPUTextureView,
    depth: null as unknown as GPUTextureView,
    velocity: null as unknown as GPUTextureView,
    vis0: null,
    vis1: null,
    surfaceAux: null,
    disableDemod: false,
    renderSize: canvasSizeScratch,
    allocSize: canvasSizeScratch,
    outputSize: canvasSizeScratch,
    marchScale: FINE,
    jitter: [0, 0],
    reset: false,
    dt: 0,
    sharpness: 0,
    mode: 'tsr',
  }
  // Bind the scene and the camera pair that produced its motion vectors together.
  // With glow enabled, its display composite performs RCAS and saves a full-size pass.
  function prepareResolve(
    scene: ScenePassOut, march: Marcher, mode: UpscaleMode, off: ReadonlySet<string>,
    disableDemod: boolean, canvas: { width: number; height: number }, exposure: GPUBuffer, sharpness: number,
  ): number {
    const { to, v, dt } = sceneInputScratch
    const foldRcas = !off.has('glow')
    canvasSizeScratch[0] = canvas.width
    canvasSizeScratch[1] = canvas.height
    const input = taaInputScratch
    input.color = to.color
    input.depth = to.depth
    input.velocity = march.velocityView
    input.vis0 = march.vis0View
    input.vis1 = march.vis1View
    // An edit can reach the GPU later, on the frame the last stale sector
    // lands. Require a clean frame on both sides before trusting a corner.
    const clean = world.stats.stale === 0 && world.moved.length === 0
    input.voxelHistory = clean && world.editCount === lastEdit
      ? world.stats.made === lastMade ? 'steady' : 'streaming'
      : undefined
    lastEdit = clean ? world.editCount : -1
    lastMade = world.stats.made
    input.surfaceAux = march.surfaceAuxView
    input.disableDemod = disableDemod
    input.renderSize = to.size
    input.allocSize = to.allocSize
    input.jitter = scene.jitter
    input.view = v
    input.prevView = scene.overlayTemporal.prevView
    input.prevAspect = scene.overlayTemporal.prevAspect
    input.exposureBuffer = foldRcas ? exposure : null
    input.reset = scene.taaReset
    input.dt = dt
    input.sharpness = foldRcas ? 0 : sharpness
    input.mode = mode === 'easu' ? 'easu' : 'tsr'
    input.prepared = off.has('tsrPrepared') ? true : off.has('tsrLegacy') ? false : undefined
    if (!foldRcas || sharpness <= 1e-4) return 0
    const ratio = Math.max(canvasSizeScratch[0] / Math.max(1, to.size[0]), canvasSizeScratch[1] / Math.max(1, to.size[1]))
    const t = Math.max(0, Math.min(1, (ratio - 1.05) / 0.80))
    return Math.max(0, Math.min(1, sharpness * (1 + 0.28 * t * t * (3 - 2 * t))))
  }
  const froxelApplyScratch: FroxelFogApplyParams = {
    target: null as unknown as GPUTextureView,
    format: 'rgba16float',
    depth: null as unknown as GPUTextureView,
    farDepth: null,
    viewportSize: canvasSizeScratch,
    skyWeight: 1,
  }
  const portalMaskUvMaxScratch: [number, number] = [1, 1]
  const portalMaskUvClampScratch: [number, number] = [1, 1]
  const portalMaskScratch: MutablePortalMask = {
    view: null as unknown as GPUTextureView,
    uvMax: portalMaskUvMaxScratch,
    uvClamp: portalMaskUvClampScratch,
  }
  // Pre-allocated mutable sample for `autoDetectCtrl.tickSettler` (zero per-frame GC allocation).
  const settlerSample: {
    dtMs: number; eligible: boolean; tier: QualityTier; driving: boolean
    scale: number; floor: number; shed: number; clocked: boolean
    totalGpuMs: number; budgetMs: number; lateShare: number; workCpuMs: number; given: boolean; whole: boolean; canLock30: boolean
  } = {
    dtMs: 0, eligible: false, tier: tier, driving: false,
    scale: 1, floor: 0.5, shed: 0, clocked: false,
    totalGpuMs: 0, budgetMs: 16.67, lateShare: 0, workCpuMs: 0, given: false, whole: false, canLock30: false,
  }
  return {
    portalMaskUvMaxScratch,
    portalMaskUvClampScratch,
    heroMaskScratch,
    glowLookScratch,
    drivingOpticsScratch,
    atmosphereOpticsScratch,
    eyeWasScratch,
    taaPrevEyeScratch,
    hwUiSizeScratch,
    taaPrevFwdScratch,
    frustumScratch,
    canvasSizeScratch,
    sunTendTimingScratch,
    taaTimingScratch,
    sceneInputScratch,
    overlayInputScratch,
    combatOpticsPacedScratch,
    taaInputScratch,
    prepareResolve,
    froxelApplyScratch,
    portalMaskScratch,
    settlerSample,
  }
}
