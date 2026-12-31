// One frame's 3D froxel volumetric fog: the volume's weather, light and Style C terms, its half-rate refresh, and
// whether the composite is recorded with the post-overlay passes or deferred past TSR.
import type { FroxelFogApplyParams, FroxelFogPass, FroxelFogUpdateParams, FroxelOrographicParams } from '../../../../../engine/page/froxel-fog.ts'
import { createHeldView, frameTurns } from '../../../../../engine/page/turns.ts'
import { MOON_DIRECT_SHARE, type View } from '../../../../../engine/page/march.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { FROXEL_NIGHT_GROUND, FROXEL_NIGHT_SKY, fogBank, fogBankDayAmount, fogBankWarmAmount, getSkyControls, skyDayFade, nightWeight } from '../../../../../engine/page/style.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import { usesNativeDemod } from '../../../../../engine/page/taa-config.ts'
import type { OverlayDrawResult, OverlayFrameInput, OverlayRendererDeps } from './frame-overlays-types.ts'

interface MutableFroxelUpdateParams {
  view: View
  aspect: number
  time: number
  nearDist: number
  ambientNearDist: number
  maxDist: number
  baseDensity: number
  heightDensity: number
  dayLayer: number
  weatherFrontX: number
  aheadBaseDensity: number
  aheadHeightDensity: number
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

const fogBase = (level: number, low: number, lowDay: number): number =>
  level * (0.00095 + 0.00145 * level) * (1 - 0.9 * low - 0.1 * lowDay)
const fogHeight = (level: number): number => level * (0.0049 + 0.0048 * level)

const froxelGeoLerp = (night: number, dayLevel: number, fogDayT: number): number =>
  night * Math.pow(Math.max(dayLevel, 1e-6) / night, fogDayT)

/** Builds the zero-allocation per-frame froxel fog stage of the overlay renderer. */
export function createFroxelFogStage(deps: OverlayRendererDeps) {
  const { sceneFormat, canvas, phone, march, farModel, getVolClouds, getFroxelFogNeedsReset, setFroxelFogNeedsReset, getClock, shedding } = deps
  let fogCarried = 0
  let fogCarriedDt = 0
  // The volume lies along the view it was made for: over a turned one its fog would go round with the screen.
  const fogView = createHeldView()

  const fSunColScratch: [number, number, number] = [0, 0, 0]
  const fAmbSkyScratch: [number, number, number] = [0, 0, 0]
  const fAmbGndScratch: [number, number, number] = [0, 0, 0]
  const fAlbedoScratch: [number, number, number] = [0, 0, 0]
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
    nearDist: 24,
    ambientNearDist: 110,
    maxDist: 6000,
    baseDensity: 0,
    heightDensity: 0,
    dayLayer: 0,
    weatherFrontX: 1e9,
    aheadBaseDensity: 0,
    aheadHeightDensity: 0,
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

  return {
    /**
     * Updates the froxel volume and prepares its composite, setting `result.froxelFogRan` and
     * `result.deferredFroxelSkyWeight`. True when the caller records `froxelFog.recordApply` this frame.
     */
    prepare(frameInput: OverlayFrameInput, froxelFog: FroxelFogPass | null, taaPass: TaaPass | null, reactiveView: GPUTextureView | null, result: OverlayDrawResult): boolean {
      const {
        encoder, to, view: v, seconds, airSeconds = seconds, dt, qualityTier = 'high', aspect, studioDarkBackdrop, taaReset, upscaleActive,
        upscaleMode, jitter, fogLvl, goldenHaze, twilight, shownDirect, shownLow, froxelFogActive, timedBase, timedPace,
        activeProbe,
      } = frameInput
      const clock = getClock()
      let froxelFogRan = false, carried = false
      let deferredFroxelSkyWeight: number | null = null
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
        const ambientBase = march.rain * 0.00075 + cloudMist * 0.00025 + clearGolden * 0.000032
        const ambientHeight = march.rain * 0.0014 + cloudMist * 0.00045 + clearGolden * 0.00014
        const baseDens = fogBase(fogLvl, fogLow, fogLowDay) + ambientBase
        const heightDens = fogHeight(fogLvl) + ambientHeight
        // frame-scene takes max(weather, marine). Ahead of the front only the
        // independent marine bank remains alongside rain, cloud and haze.
        const marine = deps.getMarineStrength?.() ?? 0
        const weatherFrontX = march.fog > marine ? march.front : 1e9
        // Keep ambient atmospheric fog past the immediate foreground (13 m in dense coastal fog, 19 m in light mist, 16 m in golden haze)
        // via `ambientNearDist`, while starting the froxel volume at 24 cells (2.4 m) so chase-cam drift smoke (4-6 m behind rear bumper)
        // and night rain mist sit inside the volume (#2095).
        const ambientNearDist = fogLvl > 0.45 ? Math.round(190 - 65 * Math.min(1, (fogLvl - 0.45) / 0.45)) : (fogLvl > 0.05 ? 190 : (clearGolden > 0.04 ? 160 : 110))
        const nearDist = 24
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
        const froxelNight = nightWeight(march.day)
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
        // Drawn faster than 72 times a second, it takes turns with the bounce light (engine/page/turns.ts).
        // A restarted bank or a jump in shared weather must not carry the old volume.
        const frontJump = Math.abs(weatherFrontX - froxelUpdateParamsScratch.weatherFrontX) > 1200
        const fogRefresh = froxelFogNeedsReset || taaReset || frontJump || (frameTurns.fog ? !shedding('fogHalfRate') || fogCarried >= 1 : !fogView.holds(v, aspect, froxelFog.dims))
        if (!fogRefresh) { fogCarried++; fogCarriedDt += dt }
        if (fogRefresh) {
          froxelUpdateParamsScratch.view = v; froxelUpdateParamsScratch.aspect = aspect
          froxelUpdateParamsScratch.time = airSeconds; froxelUpdateParamsScratch.nearDist = nearDist
          froxelUpdateParamsScratch.ambientNearDist = ambientNearDist
          // Style C (#1160): a daytime/dawn low bank reaches out past the usual 600 m (`fogBankReach`) and breaks into banks (`fogBankBreakup`), leaving night fog (#1117) untouched.
          froxelUpdateParamsScratch.maxDist = skyC.fogBankReach > 600 ? 6000 + (skyC.fogBankReach * 10 - 6000) * fogLowDay : 6000
          froxelUpdateParamsScratch.bankBreakup = skyC.fogBankBreakup * fogLowDay
          froxelUpdateParamsScratch.baseDensity = baseDens; froxelUpdateParamsScratch.heightDensity = heightDens
          froxelUpdateParamsScratch.weatherFrontX = weatherFrontX
          // Only commanded fog adds a daylight layer. Marine-only fog keeps its low profile.
          froxelUpdateParamsScratch.dayLayer = Math.max(0, march.fog - marine) * fogLowDay * skyDayFade(march.sun.s[1])
          froxelUpdateParamsScratch.aheadBaseDensity = fogBase(marine, skyC.fogLowLying * fogBank(marine), fogBankDayAmount(skyC, marine, fogDayBlend)) + ambientBase
          froxelUpdateParamsScratch.aheadHeightDensity = fogHeight(marine) + ambientHeight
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
          fogView.keep(v)
          fogCarried = 0
          fogCarriedDt = 0
        }
        // Defer froxel fog after TSR only when 1:1 irradiance demodulation is active (`usesNativeDemod`, #1129);
        // jittered TSR Native resolves through the standard prepared path with froxel fog composited pre-TAA.
        // Ribbons and occupied glass both need the fogged background before TSR, even if only one draws.
        const deferFroxelAfterTaa = !result.lastCatenaryActive && !result.deferCockpit && upscaleActive && !!taaPass && !activeProbe && usesNativeDemod({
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
        carried = !fogRefresh
      }
      result.froxelFogRan = froxelFogRan
      result.fogCarried = carried
      result.deferredFroxelSkyWeight = deferredFroxelSkyWeight
      return drawFroxel
    },
  }
}
