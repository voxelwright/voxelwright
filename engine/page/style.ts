// Visual style switch (`?style=c`) and decoupled sky/IBL/haze exposure controls (#1042, tracker #1039).
// Single owner for `?style=c` query parsing and the decoupled sky/IBL/haze control defaults:
//   - visibleSkyGain:   gain on visible sky radiance (`skyBasePhys` + analytic `skyBase` -> water.ts, far.ts)
//   - reflectedSkyGain: gain on reflected sky radiance (`reflSkyBasePhys` -> split reflections & hero env probe, plus PBR `envSky`)
//   - skyShGain:        gain on diffuse sky SH irradiance exposure (`evalSkyIrradianceSH`, hero car IBL `skyExposure`)
//   - aerialGain:       gain on aerial-perspective in-scatter exposure (`sampleAerialPerspective`) and analytic `hazeColour`
//   - atmoHazeFloor:    lower bound on `atmoHaze` fed into Hillaire `skyLut.update` (day horizon haze floor)

export type VisualStyle = 'default' | 'c'

/** Parse `?style=c` from a URL search string. Default off (`'default'`). */
export function readVisualStyle(search: string): VisualStyle {
  return new URLSearchParams(search).get('style') === 'c' ? 'c' : 'default'
}

/** Active visual style for this page or worker, read once at load (`?style=c`). */
export const STYLE: VisualStyle = readVisualStyle(globalThis.location?.search ?? '')

/** True when `?style=c` is active. */
export const STYLE_C: boolean = STYLE === 'c'

/** Default linear exposure multiplier applied to Sky-View & Aerial Perspective LUT radiance (#407). */
export const DEFAULT_SKY_EXPOSURE = 1.12

/** Default lower clamp on `atmoHaze` passed to `skyLut.update` in `main/frame-scene.ts` (#1042). */
export const DEFAULT_ATMO_HAZE_FLOOR = 0.65

/** Decoupled visible-sky, reflected-sky, diffuse SH IBL, aerial-perspective, and horizon haze-floor controls (#1042). */
export interface SkyControls {
  /** Multiplier on visible sky radiance (`skyBasePhys` and analytic `skyBase`, feeding `water.ts` and `far.ts`). Default `1.0`. */
  readonly visibleSkyGain: number
  /** Multiplier on reflected sky radiance (`reflSkyBasePhys` feeding split reflections & `cs_env_probe` hero cubemap, plus PBR `envSky`). Default `1.0`. */
  readonly reflectedSkyGain: number
  /** Multiplier on diffuse sky SH irradiance exposure (`evalSkyIrradianceSH` and hero car IBL `skyExposure`). Default `1.0`. */
  readonly skyShGain: number
  /** Multiplier on aerial-perspective in-scatter exposure (`sampleAerialPerspective`) and analytic `hazeColour`. Default `1.0`. */
  readonly aerialGain: number
  /** Lower bound on `atmoHaze` fed to `skyLut.update`. Default `0.65`. */
  readonly atmoHazeFloor: number
}

/** Baseline defaults matching pre-#1042 behaviour identically. */
export const DEFAULT_SKY_CONTROLS: SkyControls = Object.freeze({
  visibleSkyGain: 1.0,
  reflectedSkyGain: 1.0,
  skyShGain: 1.0,
  aerialGain: 1.0,
  atmoHazeFloor: DEFAULT_ATMO_HAZE_FLOOR,
})

/** Default sky controls for a visual style. Under #1042, `'c'` keeps today's exact values (no hue tuning yet). */
export function defaultSkyControls(style: VisualStyle = STYLE): SkyControls {
  return style === 'c' ? DEFAULT_SKY_CONTROLS : DEFAULT_SKY_CONTROLS
}

/** Resolved per-frame exposure and gain values derived from base `skyExposure` and `SkyControls`. */
export interface ResolvedSkyExposures {
  visibleSkyGain: number
  reflectedSkyGain: number
  skyShGain: number
  aerialGain: number
  visibleSkyExposure: number
  reflectedSkyExposure: number
  skyShExposure: number
  aerialExposure: number
  atmoHazeFloor: number
}

/** Zero-allocation helper: resolves decoupled exposures from base `skyExposure` and `SkyControls` into `out`. */
export function resolveSkyExposures(
  baseSkyExposure: number,
  controls: SkyControls,
  out: ResolvedSkyExposures,
): ResolvedSkyExposures {
  out.visibleSkyGain = controls.visibleSkyGain
  out.reflectedSkyGain = controls.reflectedSkyGain
  out.skyShGain = controls.skyShGain
  out.aerialGain = controls.aerialGain
  out.visibleSkyExposure = baseSkyExposure * controls.visibleSkyGain
  out.reflectedSkyExposure = baseSkyExposure * controls.reflectedSkyGain
  out.skyShExposure = baseSkyExposure * controls.skyShGain
  out.aerialExposure = baseSkyExposure * controls.aerialGain
  out.atmoHazeFloor = controls.atmoHazeFloor
  return out
}

const finiteNonNeg = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

let activeSkyControls: SkyControls = defaultSkyControls(STYLE)

/** Current active sky/IBL/haze controls (style defaults plus any live debug overrides). */
export function getSkyControls(): SkyControls {
  return activeSkyControls
}

/** Override one or more sky/IBL/haze controls live in this session (used by `engine.style.setSky` and A/B checks). */
export function setSkyControls(patch: Partial<SkyControls>): SkyControls {
  activeSkyControls = Object.freeze({
    visibleSkyGain: finiteNonNeg(patch.visibleSkyGain, activeSkyControls.visibleSkyGain),
    reflectedSkyGain: finiteNonNeg(patch.reflectedSkyGain, activeSkyControls.reflectedSkyGain),
    skyShGain: finiteNonNeg(patch.skyShGain, activeSkyControls.skyShGain),
    aerialGain: finiteNonNeg(patch.aerialGain, activeSkyControls.aerialGain),
    atmoHazeFloor: finiteNonNeg(patch.atmoHazeFloor, activeSkyControls.atmoHazeFloor),
  })
  return activeSkyControls
}

/** Restore sky/IBL/haze controls to the active style's defaults. */
export function resetSkyControls(): SkyControls {
  activeSkyControls = defaultSkyControls(STYLE)
  return activeSkyControls
}
