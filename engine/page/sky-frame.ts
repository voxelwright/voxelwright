// The sky and its clouds for one frame: what the Sky & Atmosphere LUTs (sky-lut.ts) and the volumetric clouds
// (volumetric-clouds.ts) are told, from the light, the weather and the style's sky controls (style.ts). One place, so
// that the game's frame (frame-scene.ts) and the front page's view (places/sf/landing/view.ts, #2288) show one sky.
// Every value is a scratch kept between frames: a frame allocates nothing.
import { DEFAULT_SKY_EXPOSURE, type Marcher, type View } from './march.ts'
import type { VolumetricClouds, VolumetricCloudsParams } from './volumetric-clouds.ts'
import { DEFAULT_ATMOSPHERE, type SkyLut } from './sky-lut.ts'
import {
  BAY_DAWN_SKY, DEFAULT_ATMO_HAZE_FLOOR, STYLE_C_SKY_CONTROLS, fadeSkyControls, fogBank, getSkyControls, goldenWarmAmount,
  horizonWhitenAmount, makeSkyControlsScratch, resolveSkyExposures, skyDayFade, type ResolvedSkyExposures, type SkyControls,
} from './style.ts'

/** The light the picture is shown in (main/atmosphere.ts `shown`). */
export interface SkyLight { readonly rawSun: readonly [number, number, number]; readonly low: number }

/** What a frame knows that the sky depends on. The caller keeps one and writes it each frame. */
export interface SkyInput {
  v: View
  aspect: number
  /** The picture's size, px. */
  size: readonly [number, number]
  /** Where the eye is, metres. */
  at: { readonly x: number; readonly z: number }
  camAltKm: number
  seconds: number
  /** The fog's strength, and how much of it the sky above a low bank still shows. */
  fogLvl: number
  fogSky: number
  overcast: number
  /** How much of the day is left through twilight, 0 to 1. */
  dayFade: number
  /** The golden hour's haze where the froxel fog draws it, else 0. */
  goldenHaze: number
  /** The Bay's dawn (a mood): its own sky controls. */
  bayDawn: boolean
}

export type SkyMarch = Pick<Marcher, 'air' | 'rain' | 'cloud'>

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

export interface SkyFrame {
  /** The exposures the march is given, as the last `sky` set them. */
  readonly resolved: ResolvedSkyExposures
  /** Works out the frame's sky, and brings the LUTs up to it where there are any. */
  sky(encoder: GPUCommandEncoder, skyLut: SkyLut | null, march: SkyMarch, i: SkyInput): { readonly controls: SkyControls; readonly exposure: number; readonly aerialStrength: number }
  /** Marches the clouds for the frame `sky` was last asked for. `reset`: nothing of the last picture is kept. */
  clouds(encoder: GPUCommandEncoder, volClouds: VolumetricClouds, march: SkyMarch, i: SkyInput, reset: boolean, timestampWrites?: VolumetricCloudsParams['timestampWrites']): void
}

export function skyFrame(shown: SkyLight): SkyFrame {
  const posKm: [number, number, number] = [0, 0, 0], sunDir: [number, number, number] = [0, 0, 0], sunCol: [number, number, number] = [0, 0, 0]
  const ambSky: [number, number, number] = [0, 0, 0], ambGnd: [number, number, number] = [0, 0, 0]
  const lut: MutableSkyLutParams = {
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
  const cloud: MutableVolCloudsParams = {
    renderSize: [1, 1],
    cameraPosKm: posKm,
    cameraForward: [0, 0, -1],
    cameraRight: [1, 0, 0],
    cameraUp: [0, 1, 0],
    tanHalfFovY: 1,
    aspect: 1,
    sunDir: sunDir,
    sunColor: sunCol,
    applySunTransmittance: true,
    ambientSky: ambSky,
    ambientGround: ambGnd,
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
  const faded = makeSkyControlsScratch()
  const resolved: ResolvedSkyExposures = {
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
  const made: { controls: SkyControls; exposure: number; aerialStrength: number } = { controls: faded, exposure: DEFAULT_SKY_EXPOSURE, aerialStrength: 0 }
  return {
    resolved,
    // Dirty-tracked LUTs: about 0.03 ms where nothing changed.
    sky(encoder, skyLut, march, i) {
      const { v, aspect, camAltKm, fogLvl, fogSky, overcast, dayFade, goldenHaze } = i, physSun = shown.rawSun
      // Style C's clear-day sky fades out as the sun nears the horizon (golden hour keeps today's warm sky), unless a fog bank lies on the scene (dawn keeps its clear warm sky).
      const styleFade = Math.max(skyDayFade(physSun[1]), Math.min(1, fogLvl * 2))
      const skyControls = i.bayDawn ? BAY_DAWN_SKY : fadeSkyControls(getSkyControls(), styleFade, faded)
      let skyExposure = DEFAULT_SKY_EXPOSURE
      let aerialStrength = 0
      if (skyLut) {
        const altQuantKm = Math.round(Math.max(0.01, camAltKm) * 100) / 100
        // Cap warm Mie haze during fog so foreground glass reflects cool misty coastal slate-blue sky.
        const atmoHaze = Math.max(skyControls.atmoHazeFloor, Math.min(2.6, (march.air.haze ?? 1.0) * (1.0 + Math.min(0.35, fogLvl * 0.35) + march.rain * 0.55 + march.cloud * 0.30)))
        lut.sunDir = physSun
        lut.haze = atmoHaze
        lut.horizonWhiten = horizonWhitenAmount(skyControls, styleFade, physSun[1])
        lut.horizonWarm = goldenWarmAmount(skyControls, physSun[1], fogLvl)
        for (let k = 0; k < 3; k++) lut.rayleighScattering[k] = DEFAULT_ATMOSPHERE.rayleighScattering[k] * skyControls.rayleighScale[k]
        lut.cameraAltitudeKm = altQuantKm
        lut.cameraForward = v.forward
        lut.cameraRight = v.right
        lut.cameraUp = v.up
        lut.cameraTanHalfFovY = v.tanHalf
        lut.cameraAspect = aspect
        skyLut.update(encoder, lut)
        // Calibrate physical Hillaire radiance to vibrant California clear-day blue (~1.12) and a gentle
        // golden-hour boost (~1.26 max) so sunset stays rich amber without clipping or bleaching downtown.
        skyExposure = (DEFAULT_SKY_EXPOSURE + 0.14 * shown.low) * (1.0 - 0.18 * overcast)
        aerialStrength = Math.exp(-Math.max(camAltKm - 1.0, 0) * 0.65) * dayFade * (1.0 - Math.min(1, fogSky * 0.85)) * (1.0 - 0.38 * shown.low) * (1.0 - 0.35 * goldenHaze)
      }
      resolveSkyExposures(skyExposure, skyControls, resolved)
      made.controls = skyControls; made.exposure = skyExposure; made.aerialStrength = aerialStrength
      return made
    },
    // Quarter-res, 4x4 temporally amortized clouds, faded cleanly off at night.
    clouds(encoder, volClouds, march, i, reset, timestampWrites) {
      const { v, aspect, size, at, camAltKm, seconds, fogLvl, fogSky, dayFade } = i, physSun = shown.rawSun, skyControls = made.controls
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
      posKm[0] = at.x * 0.001; posKm[1] = camAltKm; posKm[2] = at.z * 0.001
      sunDir[0] = physSun[0]; sunDir[1] = physSun[1]; sunDir[2] = physSun[2]
      sunCol[0] = 3.55 * sunAtten * (1 + 1.05 * goldenCloud)
      sunCol[1] = 3.40 * sunAtten * (1 + 0.65 * goldenCloud)
      sunCol[2] = 3.22 * sunAtten * (1 + 0.04 * goldenCloud)
      const cloudSilverG = (0.72 - 0.18 * shown.low) * (1.0 - 0.35 * fogSky)
      const fogAmbBoost = fogSky > 0.05 || march.cloud > 0.1 ? Math.max(fogSky, march.cloud) : 0
      if (fogAmbBoost > 0) {
        ambSky[0] = 0.34 + 0.20 * fogAmbBoost
        ambSky[1] = 0.42 + 0.18 * fogAmbBoost
        ambSky[2] = 0.54 + 0.14 * fogAmbBoost
        ambGnd[0] = 0.22 + 0.14 * fogAmbBoost
        ambGnd[1] = 0.25 + 0.15 * fogAmbBoost
        ambGnd[2] = 0.30 + 0.16 * fogAmbBoost
      } else {
        ambSky[0] = 0.30 + 0.08 * shown.low + 0.14 * goldenCloud
        ambSky[1] = 0.44 - 0.12 * shown.low - 0.09 * goldenCloud
        ambSky[2] = 0.68 - 0.26 * shown.low + 0.09 * goldenCloud
        ambGnd[0] = 0.15 + 0.08 * shown.low + 0.08 * goldenCloud
        ambGnd[1] = 0.17 - 0.02 * shown.low - 0.03 * goldenCloud
        ambGnd[2] = 0.22 - 0.06 * shown.low + 0.11 * goldenCloud
      }
      cloud.renderSize = size
      cloud.cameraPosKm = posKm
      cloud.cameraForward = v.forward
      cloud.cameraRight = v.right
      cloud.cameraUp = v.up
      cloud.tanHalfFovY = v.tanHalf
      cloud.aspect = aspect
      cloud.sunDir = sunDir
      cloud.sunColor = sunCol
      cloud.applySunTransmittance = true
      cloud.ambientSky = ambSky
      cloud.ambientGround = ambGnd
      cloud.silverLiningG = cloudSilverG
      cloud.coverage = cov
      cloud.densityScale = dens
      cloud.cloudType = cType
      cloud.detailErosion = erosion
      cloud.time = seconds
      cloud.strength = cloudStrength
      cloud.reset = reset
      cloud.timestampWrites = timestampWrites
      volClouds.update(encoder, cloud)
    },
  }
}

/**
 * How much of the day is left for the physical sky, clouds and far haze (0 to 1): they stay lit through civil twilight
 * (the sun's height within a tenth of the horizon either way) after the sun's own light has gone (#407).
 */
export function dayLeft(day: number, sunY: number): number {
  const t = Math.max(0, Math.min(1, (sunY + 0.1) / 0.2)), twilight = Math.max(day, t * t * (3 - 2 * t))
  const d = Math.max(0, Math.min(1, twilight / 0.22))
  return d * d * (3 - 2 * d)
}
