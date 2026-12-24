// Per-frame optics, overlay input packing, blit optics preparation, and shader probe readback
// extracted from `frame-loop.ts` (#1883). Zero steady-state allocations (writes into pre-allocated scratch).
import type { AtmosphereOpticsInput, CombatOpticsInput, DrivingOpticsInput, GlowSource, PortalMask } from '../../../../../engine/page/glow.ts'
import { isReducedMotion, type SpeedOpticsLevel } from '../../../../../engine/page/hud-shell.ts'
import type { GlowLookInput, HeroChassisMask } from '../../../../../engine/page/looks.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import { PACE_GPU_POST_FX, paceRan } from '../../../../../engine/page/pace-probe.ts'
import type { QualitySpec, QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { Core, PlayHooks } from '../../../../../engine/page/main/types.ts'
import type { FrameLoopDeps } from './frame-loop-contract.ts'
import type { OverlayFrameInput } from './frame-overlays.ts'
import type { ActiveShaderProbe, ScenePassOut, SceneRenderer } from './frame-scene.ts'
import type { createFrameScratch } from './frame-scratch.ts'

type FrameScratch = ReturnType<typeof createFrameScratch>

export interface ResolvedBlitOptics {
  portalMask: PortalMask | null
  combatOptics: CombatOpticsInput | null
  drivingOptics: DrivingOpticsInput | null
  atmosphereOptics: AtmosphereOpticsInput | null
}

/** The frame a shutter's angle is a share of: 1/30 s, the pace the quality mode's 180 degrees were set at. */
const SHUTTER_FRAME_MS = 1000 / 30
/** How far a driven street may smear (px either way of a 1080-line picture's 48 px limit). */
const DRIVEN_BLUR_PX = 28
/**
 * The blur of a street driven past: the shutter's time, not its share of a frame. The velocity buffer holds one frame's
 * travel, so a quarter of it is 8 ms at 30 fps and 1.5 ms at 165: the faster the machine, the stiller 60 mph looked (#2591).
 */
export const drivenBlur = (strength: number, frameMs: number, kmh = 100): number => {
  // Parked or creeping there is nothing to smear, and at 0 the passes are not run at all.
  if (strength <= 0 || kmh < 12) return 0
  // Town speed hardly smears and 100 km/h does in full: an even shutter made a parked car at 50 look like one at 100.
  const pace = Math.max(0, Math.min(1, (kmh - 35) / 65))
  return Math.min(6, strength * SHUTTER_FRAME_MS / Math.max(2, frameMs)) * (0.2 + 0.8 * pace * pace * (3 - 2 * pace))
}

/** Resolves per-frame look-composite options with motion-blur suppression and hero OBB mask into scratch. */
export function resolveGlowLook(
  rawGlowLook: GlowLookInput | null,
  ph: PlayHooks | null,
  lowTierNow: boolean,
  activeSpecNow: QualitySpec,
  getUserSetMotionBlur: (() => boolean) | undefined,
  v: View,
  aspect: number,
  glowLookScratch: FrameScratch['glowLookScratch'],
  heroMaskScratch: FrameScratch['heroMaskScratch'],
  frameMs = SHUTTER_FRAME_MS,
): GlowLookInput | null {
  const dvNow = ph?.alive.drivingVisuals ?? null
  // On foot a quick look round smeared the street, the gun and the hands. Only a drive blurs, or a player who asked for it (#2591).
  const asked = !!getUserSetMotionBlur?.()
  const suppressMotionBlur = lowTierNow || (!asked && (!activeSpecNow.motionBlur || !dvNow))
  if (!rawGlowLook) return null
  if (!((suppressMotionBlur && (rawGlowLook.motionBlur ?? 0) > 0) || (dvNow && !ph?.alive.inside && (rawGlowLook.motionBlur ?? 0) > 0.001))) {
    return rawGlowLook
  }
  glowLookScratch.theme = rawGlowLook.theme
  glowLookScratch.buffers = rawGlowLook.buffers
  glowLookScratch.worldAnchor = rawGlowLook.worldAnchor
  glowLookScratch.motionBlurMaxPx = rawGlowLook.motionBlurMaxPx
  glowLookScratch.reducedMotion = rawGlowLook.reducedMotion
  glowLookScratch.cameraCut = rawGlowLook.cameraCut
  glowLookScratch.dof = rawGlowLook.dof
  glowLookScratch.inkScale = rawGlowLook.inkScale
  glowLookScratch.exposureEv = rawGlowLook.exposureEv
  glowLookScratch.albedoPreserveBloom = rawGlowLook.albedoPreserveBloom
  glowLookScratch.letterbox = rawGlowLook.letterbox
  glowLookScratch.time = rawGlowLook.time
  glowLookScratch.cityLamps = rawGlowLook.cityLamps
  if (suppressMotionBlur) {
    glowLookScratch.motionBlur = 0
    glowLookScratch.view = rawGlowLook.view
    glowLookScratch.aspect = rawGlowLook.aspect
    glowLookScratch.heroMask = null
  } else {
    heroMaskScratch.center = dvNow!.center
    heroMaskScratch.right = dvNow!.right
    heroMaskScratch.up = dvNow!.up
    heroMaskScratch.forward = dvNow!.forward
    heroMaskScratch.halfExtents = dvNow!.halfExtents
    heroMaskScratch.wheels = dvNow!.wheels
    glowLookScratch.motionBlur = drivenBlur(rawGlowLook.motionBlur ?? 0, frameMs, ph!.alive.telemetry?.kmh ?? 0)
    glowLookScratch.motionBlurMaxPx = Math.max(rawGlowLook.motionBlurMaxPx ?? 0, DRIVEN_BLUR_PX)
    glowLookScratch.view = v
    glowLookScratch.aspect = aspect
    glowLookScratch.heroMask = heroMaskScratch as HeroChassisMask
  }
  return glowLookScratch
}

/** Populates `overlayInputScratch` for `OverlayRenderer.draw()` with zero allocations. */
export function populateOverlayInput(
  scratch: FrameScratch['overlayInputScratch'],
  encoder: GPUCommandEncoder,
  to: Offscreen,
  v: View,
  sceneOut: ScenePassOut,
  dt: number,
  worldRate: number,
  activeTierNow: QualityTier,
  activeSpecNow: QualitySpec,
  flags: number,
  podiumActive: boolean,
  cameraCut: boolean,
  overlayAuxNeeded: boolean,
  upscaleMode: OverlayFrameInput['upscaleMode'],
  shownDirect: number,
  shownLow: number,
  timedBase: boolean,
  timedPace: boolean,
  heldAt: (x: number, z: number) => boolean,
  groundAtFloor: (x: number, z: number) => number,
): OverlayFrameInput {
  scratch.encoder = encoder
  scratch.to = to
  scratch.view = v
  scratch.overlayTemporal = sceneOut.overlayTemporal
  scratch.seconds = sceneOut.seconds
  scratch.airSeconds = sceneOut.airSeconds
  scratch.dt = dt
  scratch.worldRate = worldRate
  scratch.qualityTier = activeTierNow
  scratch.qualitySpec = activeSpecNow
  const gx = v.eye[0], gz = v.eye[2]
  const hasGroundAtEye = heldAt(gx, gz)
  scratch.groundY = hasGroundAtEye ? groundAtFloor(gx, gz) : undefined
  if (hasGroundAtEye && heldAt(gx + 80, gz) && heldAt(gx - 80, gz) && heldAt(gx, gz + 80) && heldAt(gx, gz - 80)) {
    const sx = Math.abs(groundAtFloor(gx + 80, gz) - groundAtFloor(gx - 80, gz)) / 160
    const sz = Math.abs(groundAtFloor(gx, gz + 80) - groundAtFloor(gx, gz - 80)) / 160
    scratch.groundSlope = sx > sz ? sx : sz
  } else {
    scratch.groundSlope = 0
  }
  scratch.aspect = sceneOut.aspect
  scratch.flags = flags
  scratch.podiumActive = podiumActive
  scratch.podiumDarkroom = sceneOut.podiumDarkroom
  scratch.studioDarkBackdrop = sceneOut.studioDarkBackdrop
  scratch.isDebugOrPlain = sceneOut.isDebugOrPlain
  scratch.cameraCut = cameraCut
  scratch.taaActive = sceneOut.taaActive
  scratch.overlayAuxNeeded = overlayAuxNeeded
  scratch.taaReset = sceneOut.taaReset
  scratch.upscaleActive = sceneOut.upscaleActive
  scratch.upscaleMode = upscaleMode
  scratch.jitter = sceneOut.jitter
  scratch.fogLvl = sceneOut.fogLvl
  scratch.overcast = sceneOut.overcast
  scratch.goldenHaze = sceneOut.goldenHaze
  scratch.twilight = sceneOut.twilight
  scratch.dayFade = sceneOut.dayFade
  scratch.physSun = sceneOut.physSun
  scratch.skyLutActive = sceneOut.skyLutActive
  scratch.giActive = sceneOut.giActive
  scratch.dynShadowRan = sceneOut.dynShadowRan
  scratch.skyExposure = sceneOut.skyExposure
  scratch.aerialStrength = sceneOut.aerialStrength
  scratch.shownDirect = shownDirect
  scratch.shownLow = shownLow
  scratch.lampPhases = sceneOut.lampPhases
  scratch.drawPeople = sceneOut.drawPeople
  scratch.catenaryWanted = sceneOut.catenaryWanted
  scratch.froxelFogActive = sceneOut.froxelFogActive
  scratch.contactShadowsActive = sceneOut.contactShadowsActive
  scratch.timedBase = timedBase
  scratch.timedPace = timedPace
  scratch.activeProbe = sceneOut.activeProbe
  return scratch as OverlayFrameInput
}

/** Populates portal mask, combat optics, driving optics, and asphalt heat mirage into pre-allocated scratch structs. */
export function prepareBlitOptics(
  out: ResolvedBlitOptics,
  scratch: Pick<FrameScratch, 'portalMaskUvMaxScratch' | 'portalMaskUvClampScratch' | 'portalMaskScratch' | 'combatOpticsPacedScratch' | 'drivingOpticsScratch' | 'atmosphereOpticsScratch'>,
  portalAlpha: boolean,
  portalMaskView: GPUTextureView | null | undefined,
  to: Offscreen,
  v: View,
  march: Marcher,
  core: Pick<Core, 'ground_at'>,
  query: Pick<URLSearchParams, 'get' | 'has'>,
  off: ReadonlySet<string>,
  activeSpecNow: QualitySpec,
  lowTierNow: boolean,
  podiumActive: boolean,
  poseY: number,
  spaceY: number,
  rainTime: number,
  glowNight: number,
  shownDirect: number,
  ph: PlayHooks | null,
  getDriveEnergy: () => number,
): ResolvedBlitOptics {
  let portalMask: PortalMask | null = null
  if (portalAlpha && march.screen.portal && march.screen.up > 0 && portalMaskView) {
    scratch.portalMaskUvMaxScratch[0] = to.size[0] / to.allocSize[0]
    scratch.portalMaskUvMaxScratch[1] = to.size[1] / to.allocSize[1]
    scratch.portalMaskUvClampScratch[0] = Math.max(0.5 / to.allocSize[0], (to.size[0] - 0.5) / to.allocSize[0])
    scratch.portalMaskUvClampScratch[1] = Math.max(0.5 / to.allocSize[1], (to.size[1] - 0.5) / to.allocSize[1])
    scratch.portalMaskScratch.view = portalMaskView
    portalMask = scratch.portalMaskScratch
  }
  out.portalMask = portalMask

  const rawCombatOptics = activeSpecNow.combatOptics !== 'off' && ph?.combatOptics && !off.has('combatOptics')
    ? ph.combatOptics(to, v, rainTime, glowNight)
    : null
  let combatOpticsNow: CombatOpticsInput | null = rawCombatOptics
  if (rawCombatOptics && activeSpecNow.combatOptics === 'paced' && (rawCombatOptics.adsBokeh ?? 0) > 0) {
    const s = scratch.combatOpticsPacedScratch
    s.view = rawCombatOptics.view
    s.time = rawCombatOptics.time
    s.depth = rawCombatOptics.depth
    s.depthSize = rawCombatOptics.depthSize
    s.night = rawCombatOptics.night
    s.exposure = rawCombatOptics.exposure
    s.adsBokeh = 0
    s.adsFocusDepth = rawCombatOptics.adsFocusDepth
    s.thermalMode = rawCombatOptics.thermalMode
    s.ambientRim = rawCombatOptics.ambientRim
    s.hitPulse = rawCombatOptics.hitPulse
    s.hitAngleRad = rawCombatOptics.hitAngleRad
    s.suppression = rawCombatOptics.suppression
    s.reducedFlash = rawCombatOptics.reducedFlash
    s.wakes = rawCombatOptics.wakes
    s.wakeCount = rawCombatOptics.wakeCount
    s.emitters = rawCombatOptics.emitters
    s.emitterCount = rawCombatOptics.emitterCount
    combatOpticsNow = s
  }
  out.combatOptics = combatOpticsNow

  const dvNow = ph?.alive.drivingVisuals ?? null
  let drivingOpticsNow: DrivingOpticsInput | null = null
  if (activeSpecNow.drivingOptics !== 'off' && dvNow && !podiumActive && !march.under && poseY <= spaceY && !off.has('drivingOptics')) {
    const ds = typeof document !== 'undefined' ? document.documentElement.dataset : null
    const chromaRaw = ds?.vxChromatic
    const chromaticLevel: SpeedOpticsLevel = chromaRaw === 'off' || chromaRaw === 'low' || chromaRaw === 'high' ? chromaRaw : 'high'
    const reducedMotion = isReducedMotion()
    const d = scratch.drivingOpticsScratch
    d.night = glowNight
    d.rain = march.rain
    d.speedKmh = dvNow.kmh
    d.boost = Math.max(dvNow.boostEnergy, getDriveEnergy() * 0.65)
    d.chromaticLevel = chromaticLevel
    d.reducedMotion = reducedMotion
    d.surfaceAux = march.surfaceAuxView
    d.lowTier = lowTierNow || activeSpecNow.drivingOptics !== 'full'
    drivingOpticsNow = d
  }
  out.drivingOptics = drivingOpticsNow

  // Hot-asphalt heat mirage (#1568, #1600): Ultra `'full'` gpuFluids while driving (or `?mirage=1`),
  // keeping default standing `#1407` SF daylight frames and non-Ultra/Mobile/Low/reducedMotion at strictly 0 ms.
  let atmosphereOpticsNow: AtmosphereOpticsInput | null = null
  const reducedMotionAtmo = isReducedMotion()
  const forceMirage = query.get('mirage') === '1'
  const fastRoadHeat = activeSpecNow.gpuFluids === 'full' && dvNow && dvNow.kmh > 35 && march.day > 0.85 && shownDirect > 0.65 && march.rain < 0.01 && march.cloud < 0.15
  const mirageAllowed = !podiumActive && !march.under && !lowTierNow && !reducedMotionAtmo && !off.has('mirage')
    && poseY <= spaceY && (forceMirage || fastRoadHeat)
  if (mirageAllowed) {
    const groundHere = core.ground_at(Math.round(v.eye[0]), Math.round(v.eye[2]))
    const aboveGnd = Math.max(0, v.eye[1] - groundHere)
    if (aboveGnd < 95) {
      const sunHeat = forceMirage
        ? 0.85
        : Math.max(0, Math.min(1, (march.day - 0.80) / 0.20)) * Math.max(0, Math.min(1, (shownDirect - 0.55) / 0.45)) * (1 - march.cloud * 2.0)
      const a = scratch.atmosphereOpticsScratch
      a.heatMirage = Math.max(0, Math.min(0.85, sunHeat * 0.78))
      a.time = rainTime
      a.depthView = to.depth
      a.depthSize = to.size
      a.forward = v.forward
      a.right = v.right
      a.up = v.up
      a.tanHalf = v.tanHalf
      a.eyeAboveGroundCells = aboveGnd
      a.disabled = false
      atmosphereOpticsNow = a
    }
  }
  out.atmosphereOptics = atmosphereOpticsNow
  return out
}

export interface TaaResolveOut {
  blitSrc: GlowSource
  taaRan: boolean
  glowRcasSharp: number
}

/** Runs TAA/TSR resolve, optional deferred froxel fog apply, and frame interpolation into `out` (zero allocations). */
export function resolveTaaAndFroxel(
  out: TaaResolveOut,
  encoder: GPUCommandEncoder,
  to: Offscreen,
  v: View,
  sceneOut: ScenePassOut,
  sceneRenderer: SceneRenderer,
  march: Marcher,
  farDepth: GPUTextureView | null,
  canvas: HTMLCanvasElement,
  exposureBuffer: GPUBuffer,
  taaGlowSrc: FrameLoopDeps['taaGlowSrc'],
  taaPass: ReturnType<FrameLoopDeps['getTaaPass']>,
  froxelFog: ReturnType<FrameLoopDeps['getFroxelFog']>,
  pillars: ReturnType<FrameLoopDeps['getPillars']>,
  upscaleMode: OverlayFrameInput['upscaleMode'],
  taaSharpness: number,
  off: ReadonlySet<string>,
  deferredFroxelSkyWeight: number | null,
  timedBase: boolean,
  timedPace: boolean,
  scratch: Pick<FrameScratch, 'prepareResolve' | 'taaInputScratch' | 'taaTimingScratch' | 'froxelApplyScratch' | 'canvasSizeScratch'>,
  clearTaaTiming: () => void,
): TaaResolveOut {
  out.blitSrc = to
  out.taaRan = false
  out.glowRcasSharp = 0
  if (sceneOut.upscaleActive && taaPass) {
    paceRan(PACE_GPU_POST_FX)
    out.glowRcasSharp = scratch.prepareResolve(
      sceneOut, march, upscaleMode, off, sceneRenderer.lastFroxelFogActive && deferredFroxelSkyWeight === null,
      canvas, exposureBuffer, taaSharpness,
    )
    const resolvedView = taaPass.resolve(
      encoder,
      scratch.taaInputScratch,
      timedBase || timedPace ? scratch.taaTimingScratch : undefined,
    )
    if (deferredFroxelSkyWeight !== null && froxelFog) {
      scratch.froxelApplyScratch.target = resolvedView
      scratch.froxelApplyScratch.format = 'rgba16float'
      scratch.froxelApplyScratch.depth = to.depth
      scratch.froxelApplyScratch.farDepth = farDepth
      scratch.froxelApplyScratch.viewportSize = scratch.canvasSizeScratch
      scratch.froxelApplyScratch.skyWeight = deferredFroxelSkyWeight
      scratch.froxelApplyScratch.view = v
      scratch.froxelApplyScratch.aspect = sceneOut.aspect
      froxelFog.apply(encoder, scratch.froxelApplyScratch)
    }
    const cap = taaPass.stats().capacity
    taaGlowSrc.texture = taaPass.texture
    taaGlowSrc.color = resolvedView
    taaGlowSrc.size[0] = canvas.width; taaGlowSrc.size[1] = canvas.height
    taaGlowSrc.allocSize[0] = cap[0]; taaGlowSrc.allocSize[1] = cap[1]
    taaGlowSrc.bloomSize[0] = to.size[0]; taaGlowSrc.bloomSize[1] = to.size[1]
    taaGlowSrc.bloomAllocSize[0] = to.allocSize[0]; taaGlowSrc.bloomAllocSize[1] = to.allocSize[1]
    out.blitSrc = pillars ? pillars.applyFrameInterp(encoder, taaGlowSrc, to.size, to.allocSize, scratch.canvasSizeScratch, sceneOut.taaReset) : taaGlowSrc
    out.taaRan = true
    if (sceneOut.taaActive) sceneRenderer.taaFrame++
    sceneRenderer.taaNeedsReset = false
  } else {
    clearTaaTiming()
  }
  return out
}

/** Captures 2D sRGB canvas samples for an active shader probe and kicks GPU readback. */
export function readbackActiveShaderProbe(
  canvas: HTMLCanvasElement,
  probeSrgbCanvas: OffscreenCanvas | null,
  activeProbe: ActiveShaderProbe,
  shaderProbeGpu: { readback(count: number, srgb: [number, number, number][]): Promise<Parameters<ActiveShaderProbe['resolve']>[0]> },
): OffscreenCanvas | null {
  let scratchCanvas = probeSrgbCanvas
  const srgbSamples: [number, number, number][] = []
  try {
    const cw = Math.max(1, canvas.width), ch = Math.max(1, canvas.height)
    if (!scratchCanvas || scratchCanvas.width !== cw || scratchCanvas.height !== ch) {
      scratchCanvas = new OffscreenCanvas(cw, ch)
    }
    const ctx2d = scratchCanvas.getContext('2d', { willReadFrequently: true })
    if (ctx2d) {
      ctx2d.drawImage(canvas, 0, 0)
      for (let i = 0; i < activeProbe.uvs.length; i++) {
        const [u, vv] = activeProbe.uvs[i]
        const sx = Math.max(0, Math.min(cw - 1, Math.floor(Math.max(0, Math.min(1, u)) * cw)))
        const sy = Math.max(0, Math.min(ch - 1, Math.floor(Math.max(0, Math.min(1, vv)) * ch)))
        const px = ctx2d.getImageData(sx, sy, 1, 1).data
        srgbSamples.push([px[0], px[1], px[2]])
      }
    }
  } catch { /* fallback zeros if canvas readback unavailable */ }
  void shaderProbeGpu.readback(activeProbe.uvs.length, srgbSamples).then(activeProbe.resolve, activeProbe.reject)
  return scratchCanvas
}
