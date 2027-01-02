// The effects the overlay renderer records after its shared pass, which only read scene depth: froxel fog, contact
// grounding, puffs, ambient air, the racing ribbon, driving optics, the GPU world simulations and combat effects.
// Their CPU prep and compute run first; the render passes then merge into as few TBDR passes as the graph allows.
import { ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import { FAR, NEAR, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { AmbientAirFrameParams } from '../../../../../engine/page/ambient-air.ts'
import { AERO_VORTEX_MIN_KMH, type DrivingVfxExhaust, type DrivingVfxInput } from '../../../../../engine/page/driving-vfx.ts'
import type { ShardSunLighting, VoxelCollisionWorld } from '../../../../../engine/page/gpu-particles.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../../../../../engine/page/sun.ts'
import { SELF_LIT_FLOATS } from '../../../../../engine/page/character-renderer.ts'
import { CONTACT_BODIES, createContactShadowPass } from '../../../../../engine/page/gtao.ts'
import { CAR_REFL_CULL, CAR_REFL_PEOPLE, carReflPeopleOf, createCarReflections, type CarReflBody, type CarReflectionsInput, type CarReflectionsStats } from '../../../../../engine/page/car-reflections.ts'
import { huskStreet } from '../../../../../engine/page/husk-car.ts'
import { isReducedMotion } from '../../../../../engine/page/hud-shell.ts'
import { MIRRORS, type View } from '../../../../../engine/page/march.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import type { RacingRibbonInput } from '../../../../../engine/page/racing/racing-line.ts'
import type { RenderGraph } from '../../../../../engine/page/render-graph.ts'
import { createFroxelFogStage } from './frame-froxel.ts'
import type { OverlayDrawResult, OverlayFrameInput, OverlayRendererDeps } from './frame-overlays-types.ts'
import { smokeRunner } from './smoke-runner.ts'

const ZERO_V3: readonly [number, number, number] = [0, 0, 0]
const NDC_ZERO: readonly [number, number] = [0, 0]

/** Builds the zero-allocation post-overlay stage, recording its passes into the overlay renderer's `overlayGraph`. */
export function createPostOverlayFx(
  deps: OverlayRendererDeps,
  overlayGraph: RenderGraph,
  accumOverlayFrameStats: (stats: ReturnType<RenderGraph['stats']>) => void,
) {
  const {
    device, sceneFormat, phone, query, off, march, billowsAsked, getFalling, getSmoke, getAmbientAir, getDrivingVfx,
    ensureDrivingVfx, getJetPlumes, getRacingRibbon, ensureRacingRibbon, getRoosterParticles, getShallowWaterWakes,
    ensureShallowWaterWakes, getDebrisParticles, getGpuSmokeGrid, getGpuSdfSculpt, getWorld, groundAtM, getCombat,
    getFroxelFog, getWindField, getRacing, getPlayHooks, getTaaPass,
  } = deps
  const froxel = createFroxelFogStage(deps)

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
    paged: false,
  }
  const v4SunBaseScratch: [number, number] = [0, 0]
  const v4DebrisSunScratch: {
    sunMap: GPUTextureView
    sunU: readonly [number, number, number]
    sunV: readonly [number, number, number]
    sunFar: number
    sunBase: readonly [number, number]
    sunScale: number
    sunSide: number
    sunAroundTexels: number
    sunLayer: number
    drawn: Uint32Array | null
  } = {
    sunMap: null as unknown as GPUTextureView,
    sunU: ZERO_V3,
    sunV: ZERO_V3,
    sunFar: 0,
    sunBase: v4SunBaseScratch,
    sunScale: 1,
    sunSide: SUN_SIDE,
    sunAroundTexels: SUN_AROUND * SUN_TILE - 2,
    sunLayer: 0,
    drawn: null,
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

  const contactShadows = createContactShadowPass(device, sceneFormat)
  const carReflections = createCarReflections(device, sceneFormat)
  if (deps.initialCarReflections && deps.initialCarReflections !== 'off') {
    void carReflections.warm(deps.initialCarReflections)
  }
  const carReflBodiesScratch: CarReflBody[] = []
  const carReflPeopleScratch = new Float32Array(CAR_REFL_PEOPLE * SELF_LIT_FLOATS)
  type MutableCarReflBody = {
    pos: readonly [number, number, number]
    rot: readonly [number, number, number, number]
    off: [number, number, number]
    size: [number, number, number]
    paint: readonly [number, number, number]
    cabinFrac: number
    headLamp: number
    brakeLamp: number
    revLamp: number
    strobeRed: number
    strobeBlue: number
    isPlayer: boolean
  }
  const extraCarBodyPool: MutableCarReflBody[] = []
  const DEFAULT_EXTRA_PAINT: readonly [number, number, number] = [0.42, 0.44, 0.48]
  const DEFAULT_REFL_DIMS: readonly [number, number] = [1, 1]
  const carReflInputScratch: { -readonly [K in keyof CarReflectionsInput]: CarReflectionsInput[K] } = {
    encoder: null as unknown as GPUCommandEncoder,
    quality: 'off',
    view: null as unknown as View,
    size: [1, 1],
    allocSize: [1, 1],
    sceneColorView: null as unknown as GPUTextureView,
    sceneDepthView: null as unknown as GPUTextureView,
    vis0View: null as unknown as GPUTextureView,
    vis1View: null as unknown as GPUTextureView,
    staticReflView: null,
    staticReflDims: DEFAULT_REFL_DIMS,
    bodies: carReflBodiesScratch,
    rain: 0,
    wetness: 0,
    nightDark: 0,
    day: 1,
    rainMode: 0,
    time: 0,
    sunDir: ZERO_V3,
    shownDirect: 1,
    sunColor: [1, 1, 1],
    ambientColor: [0.3, 0.35, 0.45],
    ndcJitter: NDC_ZERO,
    cameraCut: false,
    writeReactive: false,
    cull: true,
  }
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
    globals: null as GPUBuffer | null,
    sunMap: null as GPUTextureView | null,
    renderSize: ZERO_V3 as unknown as readonly [number, number],
    projParams: contactProjScratch,
    sunDir: ZERO_V3 as readonly [number, number, number],
    strength: 1,
    jitter: ZERO_V3 as unknown as readonly [number, number],
    bodies: new Float32Array(CONTACT_BODIES * SELF_LIT_FLOATS),
    bodyCount: 0,
  }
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
    sunLighting: null as ShardSunLighting | null,
    nightFill: null as readonly number[] | null,
    minShardPixelSize: 1.0,
  }
  const v4DebrisDrawScratch = {
    depth: null as unknown as GPUTextureView,
    withReactive: false,
    sunMap: null as GPUTextureView | null,
    skySh: null as GPUBuffer | null,
    localLights: null as GPUBuffer | null,
  }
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
    runner: 0,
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

  type MutableExhaust = { pos: readonly [number, number, number]; dir: readonly [number, number, number]; boost: boolean; strength: number; phase: number; length?: number; radius?: number }
  const drivingExhaustPool: MutableExhaust[] = Array.from({ length: 4 }, () => ({ pos: ZERO_V3, dir: ZERO_V3, boost: true, strength: 0, phase: 0 }))
  const drivingExhaustScratch: DrivingVfxExhaust[] = []
  const drivingVfxInputScratch: {
    view: View | null; target: Offscreen | null; dt: number; worldRate: number; time: number
    day: number; rain: number; fog: number; speedKmh: number
    aeroAnchors: readonly (readonly [number, number, number])[] | null
    carForward: readonly [number, number, number] | null
    cornerLoad: number; vapour: { readonly strength: number; readonly wide: number } | null; exhausts: DrivingVfxExhaust[]
    lowTier: boolean; reducedMotion: boolean; ndcJitter: readonly [number, number]
  } = {
    view: null, target: null, dt: 0, worldRate: 1, time: 0,
    day: 1, rain: 0, fog: 0, speedKmh: 0,
    aeroAnchors: null, carForward: null, cornerLoad: 0, vapour: null, exhausts: drivingExhaustScratch,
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

  return {
    record(frameInput: OverlayFrameInput, result: OverlayDrawResult): void {
      const {
        encoder, to, view: v, overlayTemporal, seconds, dt, worldRate = 1, qualityTier = 'high', groundY,
        groundSlope = 0, aspect, flags, podiumActive, studioDarkBackdrop, isDebugOrPlain, cameraCut, taaActive,
        taaReset, jitter, fogLvl, overcast, shownDirect,
      } = frameInput
      const falling = getFalling()
      const smoke = getSmoke()
      const combat = getCombat()
      const froxelFog = getFroxelFog()
      const windField = getWindField?.() ?? null
      const racing = getRacing()
      const ph = getPlayHooks()
      const taaPass = getTaaPass()

      // Before the fog: smoke's solid flames write depth, and the fog's composite finds its depth edges in `prepareApply`.
      const reactiveView = taaActive && taaPass ? taaPass.reactiveTarget(to.allocSize ?? to.size) : null
      let reactiveWritten = Boolean(result.glassWroteReactive && reactiveView)
      let drawPuffs = false
      // The driven car's boost flame is the Mach-diamond pass's whenever it can draw it; the puffs' jet is the
      // fallback for when it cannot: off on this tier, or not loaded yet (#2095).
      const dv = ph?.alive.drivingVisuals ?? null
      const activeSpec = frameInput.qualitySpec ?? qualitySpecFor(qualityTier, phone)
      const carReflQuality = activeSpec.carReflections
      let drawCarRefl = false
      const wantCarRefl = Boolean(
        carReflQuality !== 'off'
        && !podiumActive && !studioDarkBackdrop && !isDebugOrPlain && !march.under
        && !off.has('carRefl') && (flags & MIRRORS) !== 0
        && (falling?.debugView ?? 'beauty') === 'beauty'
        && march.vis0View && march.vis1View && to.color && to.depth,
      )
      if (wantCarRefl) {
        carReflBodiesScratch.length = 0
        const riddenAt = ph?.alive.riding !== null && ph?.alive.riding !== undefined ? ph.alive.where(ph.alive.riding)?.at : null
        const husk = !off.has('husk') ? huskStreet() : null
        husk?.collectReflectionBodies?.(carReflBodiesScratch, riddenAt)
        let extraIdx = 0
        const pushExtra = (
          pos: readonly [number, number, number],
          rot: readonly [number, number, number, number],
          com: readonly [number, number, number],
          bornSize: readonly [number, number, number],
          cell: number,
          lamps: readonly [number, number, number, number] | undefined,
          strobesOn: boolean,
          paint: readonly [number, number, number] = DEFAULT_EXTRA_PAINT,
        ) => {
          // Guard against duplicating a car already collected by `huskStreet` at the same world position.
          for (let j = 0; j < carReflBodiesScratch.length; j++) {
            const existing = carReflBodiesScratch[j]
            const ex = existing.pos[0] - pos[0], ey = existing.pos[1] - pos[1], ez = existing.pos[2] - pos[2]
            if (ex * ex + ey * ey + ez * ez < 16) return
          }
          let isPlayer = false
          if (riddenAt) {
            const dx = pos[0] - riddenAt[0], dy = pos[1] - riddenAt[1], dz = pos[2] - riddenAt[2]
            if (dx * dx + dy * dy + dz * dz < 900) isPlayer = true
          }
          let rec = extraCarBodyPool[extraIdx]
          if (!rec) {
            rec = {
              pos,
              rot,
              off: [com[0] * cell, com[1] * cell, com[2] * cell],
              size: [bornSize[0] * cell, bornSize[1] * cell, bornSize[2] * cell],
              paint,
              cabinFrac: 0.42,
              headLamp: 0,
              brakeLamp: 0,
              revLamp: 0,
              strobeRed: 0,
              strobeBlue: 0,
              isPlayer: false,
            }
            extraCarBodyPool[extraIdx] = rec
          } else {
            rec.pos = pos
            rec.rot = rot
            rec.off[0] = com[0] * cell; rec.off[1] = com[1] * cell; rec.off[2] = com[2] * cell
            rec.size[0] = bornSize[0] * cell; rec.size[1] = bornSize[1] * cell; rec.size[2] = bornSize[2] * cell
            rec.paint = paint
          }
          rec.headLamp = lamps ? Math.max(0, lamps[2]) : 0
          rec.brakeLamp = lamps ? Math.max(0, lamps[0]) : 0
          rec.revLamp = lamps ? lamps[1] : 0
          if (strobesOn) {
            const phase = Math.sin(seconds * 16) >= 0
            rec.strobeRed = phase ? 1 : 0
            rec.strobeBlue = phase ? 0 : 1
          } else {
            rec.strobeRed = 0
            rec.strobeBlue = 0
          }
          rec.isPlayer = isPlayer
          carReflBodiesScratch.push(rec)
          extraIdx++
        }
        const fallingList = falling ? falling.list() : null
        if (fallingList && !off.has('pieces')) {
          for (let i = 0; i < fallingList.length; i++) {
            const p = fallingList[i]
            if (!p.cell || !p.lamps || p.meshDrawn) continue
            const c = p.cell
            pushExtra(p.pos, p.rot, p.born.com, p.born.size, c, p.lamps, Boolean(p.strobes))
          }
        }
        // In a frame that draws no people the renderer still holds those of the last one that did.
        const reflPeople = frameInput.drawPeople
          ? carReflPeopleOf(deps.getFolk()?.characters, carReflQuality, march.wetness ?? march.rain, carReflBodiesScratch.length > 0, v.eye, carReflPeopleScratch) : 0
        if (carReflBodiesScratch.length > 0 || reflPeople > 0) {
          carReflInputScratch.people = carReflPeopleScratch
          carReflInputScratch.peopleCount = reflPeople
          carReflInputScratch.encoder = encoder
          carReflInputScratch.quality = carReflQuality
          carReflInputScratch.view = v
          carReflInputScratch.size = to.size
          carReflInputScratch.allocSize = to.allocSize ?? to.size
          carReflInputScratch.sceneColorView = to.color
          carReflInputScratch.sceneDepthView = to.depth
          carReflInputScratch.vis0View = march.vis0View!
          carReflInputScratch.vis1View = march.vis1View!
          carReflInputScratch.staticReflView = march.reflView ?? null
          carReflInputScratch.staticReflDims = march.reflDims ?? DEFAULT_REFL_DIMS
          carReflInputScratch.bodies = carReflBodiesScratch
          carReflInputScratch.rain = march.rain
          carReflInputScratch.wetness = march.wetness ?? march.rain
          carReflInputScratch.nightDark = march.lights
          carReflInputScratch.day = march.day
          carReflInputScratch.rainMode = march.rainMode ?? 0
          carReflInputScratch.time = seconds
          carReflInputScratch.sunDir = march.sun.s
          carReflInputScratch.shownDirect = shownDirect
          carReflInputScratch.sunColor = march.overlaySun
          carReflInputScratch.ambientColor = march.overlayAmbient
          carReflInputScratch.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO
          carReflInputScratch.cameraCut = cameraCut || taaReset
          carReflInputScratch.writeReactive = reactiveView !== null
          carReflInputScratch.cull = !off.has(CAR_REFL_CULL)
          drawCarRefl = carReflections.prepare(carReflInputScratch)
        } else {
          carReflections.markInactive(carReflQuality)
        }
      } else {
        carReflections.markInactive(off.has('carRefl') ? 'off' : carReflQuality)
      }
      const drivingVfx = getDrivingVfx?.() ?? null
      const drivingOpticsMode = activeSpec.drivingOptics
      const drivingVfxShown = drivingOpticsMode !== 'off' && !podiumActive && !march.under && !off.has('drivingVfx')
      if (smoke) {
        smoke.coverBoostJets(drivingVfx && drivingVfxShown && dv?.boosting ? dv.exhaustTips : null)
        smoke.billowsEnabled = billowsAsked && !off.has('billows')
        // Smoke, steam and flames are effects, not surfaces: debug views leave them out (#584).
        if (!off.has('puffs') && (falling?.debugView ?? 'beauty') === 'beauty') {
          drawPuffs = smoke.prepare(encoder, to, v, taaActive ? march.velocityView : null, overlayTemporal, reactiveView, !reactiveWritten)
          if (smoke.billowsWroteReactive) reactiveWritten = true
        }
      }

      // Merge adjacent colour-only depth-reading passes (puffs, combat-tools, froxel-fog) into ONE render pass (#1182):
      // hoist `march.updateFroxelFog` + `froxelFog.prepareApply` compute work before opening the shared pass.
      const drawFroxel = froxel.prepare(frameInput, froxelFog, taaPass, reactiveView, result)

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
      if (wantContactShadows && !podiumActive && !off.has('contact') && contactShadows.ready && to.depth && contactDayWeight > 0.01 && shownDirect > 0.05) {
        contactProjScratch.tanHalfFovY = v.tanHalf
        contactProjScratch.aspect = aspect
        contactProjScratch.right = v.right
        contactProjScratch.up = v.up
        contactProjScratch.forward = v.forward
        contactPrepScratch.depth = to.depth
        // Single unified contact-shadow pass over exact refined scene + overlay depth (`to.depth`, #1557):
        // grounds curbs, tires, character shoes, and props without unrefined-vis1 stair-step self-occlusion,
        // while gating on `march.globals` + `march.sun.all` so indoor rooms & shadowed corners stay untouched (#2648).
        contactPrepScratch.vis1 = null
        contactPrepScratch.globals = march.globals
        contactPrepScratch.sunMap = march.sun.all
        contactPrepScratch.renderSize = to.size
        contactPrepScratch.sunDir = march.sun.s
        contactPrepScratch.strength = Math.max(0, Math.min(1, shownDirect * contactDayWeight * (1 - overcast * 0.75)))
        contactPrepScratch.jitter = jitter
        // In a frame that draws no people the renderer still holds those of the last one that did.
        contactPrepScratch.bodyCount = frameInput.drawPeople ? deps.getFolk()?.characters?.selfLit?.(v.eye, contactPrepScratch.bodies) ?? 0 : 0
        drawContact = contactShadows.prepare(contactPrepScratch)
      }
      const lowTier = phone || qualityTier === 'min'
      const ambientAir = getAmbientAir?.() ?? null
      let drawAmbientAir = false
      if (ambientAir && ambientAir.ready && (!lowTier || query.get('ambient_air') === '1') && (activeSpec.ambientAir || query.get('ambient_air') === '1') && !podiumActive && !studioDarkBackdrop && !isDebugOrPlain && !march.under && !off.has('ambientAir') && (falling?.debugView ?? 'beauty') === 'beauty') {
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
      let drawRacingRibbon = false
      const racingRibbon = getRacingRibbon?.() ?? null
      const raceLine = (racing?.state === 'racing' || racing?.state === 'countdown') && !podiumActive && !off.has('racingRibbon')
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
      // (Nobody flies and drives at once: the car's own come first. A flight's few trails and its spray are drawn on High
      // too, where a street's worth of cars' are not: over open water they are all there is to see of its speed.)
      const jet = dv ? null : getJetPlumes?.() ?? null
      const drivingVfxLowTier = lowTier || (jet ? drivingOpticsMode === 'off' : drivingOpticsMode !== 'full')
      if (drivingVfxShown) {
        const wantVfxBoot = Boolean(jet || (dv && ((!drivingVfxLowTier && !reducedMotionNow && dv.kmh > AERO_VORTEX_MIN_KMH) || dv.boosting)))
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
              slot.length = slot.radius = undefined
              drivingExhaustScratch.push(slot)
            }
          } else if (jet) {
            for (let k = 0; k < 2; k++) {
              const slot = drivingExhaustPool[k]
              slot.pos = jet.mouths[k]
              slot.dir = jet.along
              slot.boost = jet.boosting
              slot.strength = jet.strength
              slot.phase = seconds + k * 0.43
              slot.length = jet.length
              slot.radius = jet.wide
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
          drivingVfxInputScratch.speedKmh = dv?.kmh ?? jet?.kmh ?? 0
          drivingVfxInputScratch.aeroAnchors = dv?.aeroAnchors ?? jet?.tips ?? null
          drivingVfxInputScratch.carForward = dv?.forward ?? jet?.ahead ?? null
          drivingVfxInputScratch.cornerLoad = dv?.slip ?? jet?.bank ?? 0
          drivingVfxInputScratch.vapour = jet?.vapour ?? null
          drivingVfxInputScratch.lowTier = drivingVfxLowTier
          drivingVfxInputScratch.reducedMotion = reducedMotionNow
          drivingVfxInputScratch.ndcJitter = overlayTemporal?.ndcJitter ?? NDC_ZERO
          drawDrivingVfx = drivingVfx.prepare(drivingVfxInputScratch as DrivingVfxInput)
        }
      }

      // Velocity-scaled GPU rain tire rooster-tails (0 compute dispatches & 0 draws when dry/idle or off, #1567, #1600).
      const roosterParticles = getRoosterParticles?.() ?? null
      let drawRooster = false
      if ((drivingOpticsMode === 'full' || (jet && !drivingVfxLowTier)) && roosterParticles && roosterParticles.active && !podiumActive && !march.under && !off.has('roosterTails')) {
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
        v4VoxelWorldScratch.paged = Boolean(worldRef.options.pagedCore)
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
      if (!shallowWater && !lowTierV4 && !podiumActive && !off.has('wakes') && nearWaterfront) {
        ensureShallowWaterWakes?.()
      }
      let drawShallowWater = false
      if (shallowWater && !podiumActive && !march.under && !off.has('wakes')) {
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
        v4DebrisStepScratch.nightFill = march.overlayAmbient
        if (march.sun.s[1] > 0.04) {
          const sunTold = march.sun.tell(0, v4AnchorScratch)
          v4SunBaseScratch[0] = sunTold.base[0]
          v4SunBaseScratch[1] = sunTold.base[1]
          v4DebrisSunScratch.sunMap = march.sun.all
          v4DebrisSunScratch.sunU = march.sun.u
          v4DebrisSunScratch.sunV = march.sun.v
          v4DebrisSunScratch.sunFar = march.sun.s[0] * v4AnchorScratch[0] + march.sun.s[1] * v4AnchorScratch[1] + march.sun.s[2] * v4AnchorScratch[2]
          v4DebrisSunScratch.sunScale = 1
          v4DebrisSunScratch.sunSide = march.sun.side
          v4DebrisSunScratch.sunAroundTexels = march.sun.around * SUN_TILE - 2
          v4DebrisSunScratch.sunLayer = 0
          v4DebrisSunScratch.drawn = sunTold.drawn
          v4DebrisStepScratch.sunLighting = v4DebrisSunScratch
        } else {
          v4DebrisStepScratch.sunLighting = null
        }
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

      if (drawContact || drawCarRefl || drawRacingRibbon || drawShallowWater || drawPuffs || drawDebrisGpu || drawGpuSmoke || drawRooster || drawDrivingVfx || drawAmbientAir || drawCombat || drawGpuSdf || drawFroxel) {
        // Declarative Render Graph preserves car-reflections -> contact -> racing-line -> shallow-water -> puffs -> debris-shards -> gpu-smoke -> rooster-tails -> driving-vfx -> ambient-air -> combat -> sdf-preview -> froxel
        // Running car-reflections BEFORE multiplicative contact shadows ensures Ultra's exact-replacement composite reads the exact pre-contact `to.color` and contact shadows ground both the wet road and car reflections under tires.
        overlayGraph.beginFrame()
        // Store scene colour for presentation and the optional reactive mask for TAA. History updates run in prepare.
        const depthReads = [overlayGraph.importTexture('scene-depth', null, to.depth)]
        const colH = overlayGraph.importOutput('scene-color', null, to.color)
        const reactH = reactiveView ? overlayGraph.importOutput('taa-reactive', null, reactiveView) : null
        const useReact = reactH !== null
        if (drawCarRefl) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          overlayGraph.addPass({
            name: 'post-car-reflections',
            kind: 'render',
            colorAttachments: useReact
              ? [
                  { texture: colH, loadOp: 'load', storeOp: 'store' },
                  { texture: reactH!, loadOp: loadReact, storeOp: 'store', clearValue: [0, 0, 0, 0] },
                ]
              : [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            reads: depthReads,
            execute: ({ pass }) => carReflections.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawContact) {
          overlayGraph.addPass({
            name: 'post-contact-shadows',
            kind: 'render',
            colorAttachments: [{ texture: colH, loadOp: 'load', storeOp: 'store' }],
            viewport: to.size,
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
            execute: ({ pass }) => smoke.record(pass, useReact),
          })
          if (useReact) reactiveWritten = true
        }
        if (drawDebrisGpu && debrisGpu) {
          const loadReact: GPULoadOp = reactiveWritten ? 'load' : 'clear'
          v4DebrisDrawScratch.depth = to.depth
          v4DebrisDrawScratch.withReactive = useReact
          v4DebrisDrawScratch.sunMap = march.sun.all
          v4DebrisDrawScratch.skySh = march.skySh
          v4DebrisDrawScratch.localLights = march.localLights.buffer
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
            reads: depthReads,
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
          v4SmokeDrawScratch.runner = smokeRunner(ph, v.eye, frameInput.drawPeople && !deps.getShot() ? deps.getFolk() : null)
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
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
            reads: depthReads,
            execute: ({ pass }) => froxelFog.recordApply(pass),
          })
          if (useReact) reactiveWritten = true
        }
        accumOverlayFrameStats(overlayGraph.execute(encoder))
      }
      taaPass?.setFrameReactive(reactiveWritten)
    },
    carReflectionsStats(): CarReflectionsStats {
      return carReflections.stats
    },
    releaseScreenTargets() {
      carReflections.releaseTargets()
    },
    destroy() {
      contactShadows.destroy()
      carReflections.destroy()
    },
  }
}
