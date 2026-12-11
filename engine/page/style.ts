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
  /** Per-channel multiplier on the sky LUT's sea-level Rayleigh scattering (the sky's hue). Default `[1, 1, 1]`. */
  readonly rayleighScale: readonly [number, number, number]
  /** Horizon band desaturation baked into the Sky-View LUT (0 = physical, 1 = band fully at its channel mean). Default `0`. */
  readonly horizonWhiten: number
  /** Minimum volumetric cloud coverage on a clear day with some cloud (0 = leave the weather's own coverage). Default `0`. */
  readonly clearCloudCover: number
  /** 0..1: how far fog keeps to a low bank (1 = clear sky, clouds and air above it, bank ceiling ~45 m). Default `0`. */
  readonly fogLowLying: number
  /** 0..1: how far reflections (split reflections, hero env probe) see the sky with its channels lifted toward the brightest, so a cobalt sky does not tint paint. Default `0`. */
  readonly reflectedSkyWhiten: number
  /** 0..1: golden-hour-only warm (rose to amber) grade of the Sky-View LUT's low sky, strongest toward a low sun and gone once the day sky fades in. Default `0`. */
  readonly goldenHorizonWarm: number
  /** 0..1: how far a low sun with the full Style C hue (a dawn fog bank) pulls the horizon band to its channel mean, so the cobalt scattering leaves no mint band there. Default `0`. */
  readonly dawnHorizonWhiten: number
  /** Linear RGB of the analytic sky's zenith at full night (`day` = 0), before `visibleSkyGain` (#1117). Default `[0.006, 0.01, 0.03]`. */
  readonly nightZenith: readonly [number, number, number]
  /** Linear RGB of the analytic sky's horizon at full night (#1117). Default `[0.03, 0.045, 0.085]`. */
  readonly nightHorizon: readonly [number, number, number]
  /** Multiplier on the sky fill (ambient) light at full night, fading to 1 by day (#1117). Default `1`. */
  readonly nightFill: number
  /** Linear RGB the night sky and fill are pulled toward under rain or cloud (before the night dimming), in place of today's neutral grey (#1117). Default `[0.4, 0.43, 0.48]`. */
  readonly nightOvercast: readonly [number, number, number]
  /** 0..1: how far a low fog bank splits into separate banks with open water between them (froxel fog). Default `0`. */
  readonly fogBankBreakup: number
  /** Metres the froxel fog reaches under a low fog bank, so banks lie out by the far shore too (0 = the usual 600 m). Default `0`. */
  readonly fogBankReach: number
  /** 0..1: warm (cream) sun and sky light in a low fog bank while the sun is low (dawn), not the cool grey of a midday fog. Default `0`. */
  readonly fogBankWarm: number
  /** Volumetric cloud coverage over a low fog bank (the sky above the bank stays mostly clear; 0 = the fog's own overcast). Default `0`. */
  readonly fogBankCloudCover: number
  /** 0..1: Style C Bay water (saturated turquoise-to-cobalt depth gradient, multi-scale swells, unwhitened sky reflection, and crisp wave-crest sparkle, #1159). Default `0`. */
  readonly bayWaterStyle: number
  /** 0..1: Style C clean saturated lawn variation without dry yellow-straw mottling (#1159). Default `0`. */
  readonly foliageClean: number
}

/** Baseline defaults matching pre-#1042 behaviour identically. */
export const DEFAULT_SKY_CONTROLS: SkyControls = Object.freeze({
  visibleSkyGain: 1.0,
  reflectedSkyGain: 1.0,
  skyShGain: 1.0,
  aerialGain: 1.0,
  atmoHazeFloor: DEFAULT_ATMO_HAZE_FLOOR,
  rayleighScale: Object.freeze([1, 1, 1]) as readonly [number, number, number],
  horizonWhiten: 0,
  clearCloudCover: 0,
  fogLowLying: 0,
  reflectedSkyWhiten: 0,
  goldenHorizonWarm: 0,
  dawnHorizonWhiten: 0,
  nightZenith: Object.freeze([0.006, 0.01, 0.03]) as readonly [number, number, number],
  nightHorizon: Object.freeze([0.03, 0.045, 0.085]) as readonly [number, number, number],
  nightFill: 1,
  nightOvercast: Object.freeze([0.4, 0.43, 0.48]) as readonly [number, number, number],
  fogBankBreakup: 0,
  fogBankReach: 0,
  fogBankWarm: 0,
  fogBankCloudCover: 0,
  bayWaterStyle: 0,
  foliageClean: 0,
})

/** Style C day sky (#1051): deep cobalt zenith, lighter horizon band that stays off white. Values tuned against artbook W-01/C-02. */
export const STYLE_C_SKY_CONTROLS: SkyControls = Object.freeze({
  visibleSkyGain: 0.8,
  reflectedSkyGain: 0.8,
  skyShGain: 1.0,
  aerialGain: 1.0,
  atmoHazeFloor: 0.15,
  rayleighScale: Object.freeze([0.1, 0.45, 1.4]) as readonly [number, number, number],
  horizonWhiten: 0.4,
  clearCloudCover: 0.56,
  fogLowLying: 1,
  reflectedSkyWhiten: 0.4,
  goldenHorizonWarm: 1,
  dawnHorizonWhiten: 1,
  // Night (#1117): cobalt-indigo, never black (W-02, NR-01, NR-02, NR-04); the fill lifts shadowed streets out of crushed black.
  // The fill is the voxel GI's sky, so it lights pale walls as much as the road: at 3.5 the rain night's pale block and canopy
  // read as a lavender daylight wash (round 3). The road and dark paint keep their floor from the night lift instead.
  nightZenith: Object.freeze([0.008, 0.018, 0.120]) as readonly [number, number, number],
  nightHorizon: Object.freeze([0.060, 0.050, 0.160]) as readonly [number, number, number],
  nightFill: 2.4,
  // A rain night is slate-indigo (CB-03 sky 25, 52, 89), not neutral grey.
  nightOvercast: Object.freeze([0.16, 0.26, 0.62]) as readonly [number, number, number],
  fogBankBreakup: 1,
  fogBankReach: 2200,
  fogBankWarm: 1,
  fogBankCloudCover: 0.26,
  bayWaterStyle: 1,
  foliageClean: 1,
})

/** Default sky controls for a visual style: `'c'` takes the Style C day sky, anything else today's values. */
export function defaultSkyControls(style: VisualStyle = STYLE): SkyControls {
  return style === 'c' ? STYLE_C_SKY_CONTROLS : DEFAULT_SKY_CONTROLS
}

/** Sun heights (`rawSun.y`) between which Style C's day sky fades in: none at `lo` (golden hour, C-04's sun is 0.106 high), all of it from `hi` (16:00 is 0.45). Live for sweeps through `engine.style.fadeRange`. */
export const skyFadeRange = { lo: 0.1, hi: 0.35 }

/** How much of the Style C day sky a sun this high (`rawSun.y`) keeps: 0 at or below `lo`, 1 at or above `hi`, smooth between. */
export function skyDayFade(sunY: number): number {
  const t = Math.max(0, Math.min(1, (sunY - skyFadeRange.lo) / Math.max(1e-6, skyFadeRange.hi - skyFadeRange.lo)))
  return t * t * (3 - 2 * t)
}

/** How much of the fog is a real bank (0 below 0.1, 1 from 0.4): only a bank is kept low (`fogLowLying`); golden hour's thin haze stays haze (#1051). */
export function fogBank(fogLvl: number): number {
  const t = Math.max(0, Math.min(1, (fogLvl - 0.1) / 0.3))
  return t * t * (3 - 2 * t)
}

/**
 * Golden-hour horizon warm (C-04) handed to the Sky-View LUT: the control, scaled by how far the day sky has faded out
 * (`skyDayFade`), and gone under fog (a dawn bank keeps its own warm cream). 0 with the switch off.
 */
export function goldenWarmAmount(controls: SkyControls, sunY: number, fogLvl: number): number {
  return controls.goldenHorizonWarm * (1 - skyDayFade(sunY)) * (1 - Math.min(1, fogLvl * 2))
}

/**
 * Daytime low fog-bank factor (C-03, #1160) for fog-bank density, reach and breakup: zero with the switch off,
 * zero without a real bank (`fogBank`), and zero at night (`day <= 0`) so night fog (#1117) is unchanged.
 */
export function fogBankDayAmount(controls: SkyControls, fogLvl: number, day: number): number {
  return controls.fogLowLying * fogBank(fogLvl) * Math.max(0, Math.min(1, day))
}

/**
 * Dawn fog-bank warmth (C-03, #1160) handed to the froxel fog's light: the control, scaled by the bank (`fogBank`, `fogLowLying`),
 * by how low the sun is (`1 - skyDayFade`) and by daylight (`day`, 0 at night), so night fog (#1117) and midday fog keep their light.
 * 0 with the switch off.
 */
export function fogBankWarmAmount(controls: SkyControls, sunY: number, fogLvl: number, day: number): number {
  return controls.fogBankWarm * fogBankDayAmount(controls, fogLvl, day) * (1 - skyDayFade(sunY))
}

/**
 * Horizon-band whitening handed to the Sky-View LUT. `controls` are the faded controls and `k` the style's fade (1 = the full
 * Style C sky). A low sun under the full cobalt hue (dawn fog) lifts it toward `dawnHorizonWhiten`: the blue-poor scattering
 * peaks in green there and read as a mint stripe above the far shore. No extra at a high sun or at `k` = 0; golden hour's thin haze
 * (fog 0.04, `k` about 0.08) takes only that small fraction of it.
 */
export function horizonWhitenAmount(controls: SkyControls, k: number, sunY: number): number {
  const low = (1 - skyDayFade(sunY)) * Math.max(0, Math.min(1, k))
  return controls.horizonWhiten + (Math.max(controls.horizonWhiten, controls.dawnHorizonWhiten) - controls.horizonWhiten) * low
}

/** Mutable twin of `SkyControls` for the per-frame day fade (zero allocation). */
export type MutableSkyControls = { -readonly [K in keyof SkyControls]: SkyControls[K] extends readonly [number, number, number] ? [number, number, number] : SkyControls[K] }

/** Scratch for `fadeSkyControls`. */
export function makeSkyControlsScratch(): MutableSkyControls {
  return { ...DEFAULT_SKY_CONTROLS, rayleighScale: [1, 1, 1], nightZenith: [...DEFAULT_SKY_CONTROLS.nightZenith], nightHorizon: [...DEFAULT_SKY_CONTROLS.nightHorizon], nightOvercast: [...DEFAULT_SKY_CONTROLS.nightOvercast] }
}

/**
 * Style C's sky is a clear-day sky. Fades the hue and haze controls from today's values (`k` = 0) to `controls` (`k` = 1),
 * so a low sun (golden hour, C-04) keeps its warm lavender sky instead of the cobalt one. `fogLowLying` and the gains the
 * style does not change stay as set: the low fog bank must hold at dawn. At `k` = 1, or with default controls, the result
 * equals `controls` bit for bit.
 */
export function fadeSkyControls(controls: SkyControls, k: number, out: MutableSkyControls): MutableSkyControls {
  const d = DEFAULT_SKY_CONTROLS
  const f = k >= 1 ? 1 : k <= 0 ? 0 : k
  const mix = (a: number, b: number): number => (f === 1 ? b : a + (b - a) * f)
  out.visibleSkyGain = mix(d.visibleSkyGain, controls.visibleSkyGain)
  out.reflectedSkyGain = mix(d.reflectedSkyGain, controls.reflectedSkyGain)
  out.skyShGain = controls.skyShGain
  out.aerialGain = controls.aerialGain
  out.atmoHazeFloor = mix(d.atmoHazeFloor, controls.atmoHazeFloor)
  for (let i = 0; i < 3; i++) out.rayleighScale[i] = mix(d.rayleighScale[i], controls.rayleighScale[i])
  out.horizonWhiten = mix(d.horizonWhiten, controls.horizonWhiten)
  out.clearCloudCover = mix(d.clearCloudCover, controls.clearCloudCover)
  out.fogLowLying = controls.fogLowLying
  out.reflectedSkyWhiten = mix(d.reflectedSkyWhiten, controls.reflectedSkyWhiten)
  out.goldenHorizonWarm = controls.goldenHorizonWarm
  out.dawnHorizonWhiten = controls.dawnHorizonWhiten
  // Night keys apply only at night (march.ts `colours`), so the day fade leaves them as set.
  for (let i = 0; i < 3; i++) { out.nightZenith[i] = controls.nightZenith[i]; out.nightHorizon[i] = controls.nightHorizon[i]; out.nightOvercast[i] = controls.nightOvercast[i] }
  out.nightFill = controls.nightFill
  out.fogBankBreakup = controls.fogBankBreakup
  out.fogBankReach = controls.fogBankReach
  out.fogBankWarm = controls.fogBankWarm
  out.fogBankCloudCover = controls.fogBankCloudCover
  out.bayWaterStyle = controls.bayWaterStyle
  out.foliageClean = controls.foliageClean
  return out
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
    fogLowLying: Math.min(1, finiteNonNeg(patch.fogLowLying, activeSkyControls.fogLowLying)),
    clearCloudCover: Math.min(1, finiteNonNeg(patch.clearCloudCover, activeSkyControls.clearCloudCover)),
    horizonWhiten: Math.min(1, finiteNonNeg(patch.horizonWhiten, activeSkyControls.horizonWhiten)),
    reflectedSkyWhiten: Math.min(1, finiteNonNeg(patch.reflectedSkyWhiten, activeSkyControls.reflectedSkyWhiten)),
    goldenHorizonWarm: Math.min(1, finiteNonNeg(patch.goldenHorizonWarm, activeSkyControls.goldenHorizonWarm)),
    dawnHorizonWhiten: Math.min(1, finiteNonNeg(patch.dawnHorizonWhiten, activeSkyControls.dawnHorizonWhiten)),
    fogBankBreakup: Math.min(1, finiteNonNeg(patch.fogBankBreakup, activeSkyControls.fogBankBreakup)),
    fogBankReach: Math.min(6000, finiteNonNeg(patch.fogBankReach, activeSkyControls.fogBankReach)),
    fogBankWarm: Math.min(1, finiteNonNeg(patch.fogBankWarm, activeSkyControls.fogBankWarm)),
    fogBankCloudCover: Math.min(1, finiteNonNeg(patch.fogBankCloudCover, activeSkyControls.fogBankCloudCover)),
    bayWaterStyle: Math.min(1, finiteNonNeg(patch.bayWaterStyle, activeSkyControls.bayWaterStyle)),
    foliageClean: Math.min(1, finiteNonNeg(patch.foliageClean, activeSkyControls.foliageClean)),
    rayleighScale: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.rayleighScale?.[i], activeSkyControls.rayleighScale[i]))) as unknown as readonly [number, number, number],
    nightZenith: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.nightZenith?.[i], activeSkyControls.nightZenith[i]))) as unknown as readonly [number, number, number],
    nightHorizon: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.nightHorizon?.[i], activeSkyControls.nightHorizon[i]))) as unknown as readonly [number, number, number],
    nightFill: finiteNonNeg(patch.nightFill, activeSkyControls.nightFill),
    nightOvercast: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.nightOvercast?.[i], activeSkyControls.nightOvercast[i]))) as unknown as readonly [number, number, number],
  })
  return activeSkyControls
}

/** Restore sky/IBL/haze controls to the active style's defaults. */
export function resetSkyControls(): SkyControls {
  activeSkyControls = defaultSkyControls(STYLE)
  return activeSkyControls
}

/** Style C lit windows at full night (#1117): warm panes are deepened to amber and a little brighter; cool (blue-led) panes keep their own. */
export const WINDOW_AMBER = [1.0, 0.7, 0.38] as const
export const WINDOW_GAIN = 1.4
/** How much of the night a frame is, from its daylight: 1 at full night (`day` = 0), 0 from `day` 0.35 on. */
export function nightWeight(day: number): number {
  const t = Math.min(1, Math.max(0, 1 - day / 0.35))
  return t * t
}
/** Style C street lamps at full night, against today's power. */
export const STREET_LAMP_GAIN = 1.85
/**
 * Style C street lamp colour at full night (sodium amber), in place of today's (1, 0.78, 0.48). Under the indigo night lift
 * today's colour left the lamp pool on the crossing a cool grey (R/B 0.98); the plates' lamp pools are warm (NR-01 1.21, NR-02 1.37).
 */
export const STREET_LAMP_TINT = [1.0, 0.68, 0.34] as const
/** The share of its own surface shading (reflected sky, night fill, street lamps) a lit pane keeps at full night. */
export const LIT_PANE_SURFACE = 0.12
/**
 * WGSL that wraps a window-glow function in the Style C amber (#1117), for the march and its reflections: emits `fn <name>`
 * and ends with `fn <name>Raw`, so the caller's own body becomes the raw one. The weight is the night sky's (1 at day 0,
 * 0 from day 0.35), so golden hour keeps today's windows.
 */
export const warmWindowWgsl = (name: string, type: string): string => `fn ${name}(ci: u32, fine: vec3i) -> ${type} {
  let wg = ${name}Raw(ci, fine);
  if (wg.tint.r < wg.tint.b) { return wg; }
  let t = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
  return ${type}(wg.power * mix(1.0, ${WINDOW_GAIN.toFixed(2)}, t * t), wg.tint * mix(vec3f(1.0), vec3f(${WINDOW_AMBER.map((v) => v.toFixed(2)).join(', ')}), t * t));
}
fn ${name}Raw`
