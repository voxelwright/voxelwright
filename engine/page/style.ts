// Visual style switch (`?style=c`) and decoupled sky/IBL/haze exposure controls (#1042, tracker #1039).
// Single owner for `?style` query parsing and the decoupled sky/IBL/haze control defaults:
//   - visibleSkyGain:   gain on visible sky radiance (`skyBasePhys` + analytic `skyBase` -> water.ts, far.ts)
//   - reflectedSkyGain: gain on reflected sky radiance (`reflSkyBasePhys` -> split reflections & hero env probe, plus PBR `envSky`)
//   - skyShGain:        gain on diffuse sky SH irradiance exposure (`evalSkyIrradianceSH`, hero car IBL `skyExposure`)
//   - aerialGain:       gain on aerial-perspective in-scatter exposure (`sampleAerialPerspective`) and analytic `hazeColour`
//   - atmoHazeFloor:    lower bound on `atmoHaze` fed into Hillaire `skyLut.update` (day horizon haze floor)

export type VisualStyle = 'default' | 'c'

/** Style C is the launch look. Only `?style=default` selects the previous look (#1435). */
export function readVisualStyle(search: string): VisualStyle {
  return new URLSearchParams(search).get('style') === 'default' ? 'default' : 'c'
}

/** Active visual style for this page or worker, read once at load. */
export const STYLE: VisualStyle = readVisualStyle(globalThis.location?.search ?? '')

/** True for a normal launch and explicit `?style=c`. */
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
  /** Linear RGB multiplier on the sky fill at full night, fading to white by day (#1117 round 4). Default `[1, 1, 1]`. */
  readonly nightFillTint: readonly [number, number, number]
  /** 0..1: how much of its own colour the night fill keeps where surveyed walls grey today's fill by 55% (#1117 round 4). Default `0`. */
  readonly nightFillChroma: number
  /** Linear RGB of the distance fog at full night (#1117 round 4). Default `[0.07, 0.065, 0.075]`. */
  readonly nightFogTint: readonly [number, number, number]
  /**
   * How much of a city's own light (`CITY_GLOW`) stands in the night sky over its roofs: full at the horizon, gone some
   * twenty degrees up, and gone by day (#2288). Default `0`.
   */
  readonly cityGlow: number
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
  nightFillTint: Object.freeze([1, 1, 1]) as readonly [number, number, number],
  nightFillChroma: 0,
  nightFogTint: Object.freeze([0.07, 0.065, 0.075]) as readonly [number, number, number],
  cityGlow: 0,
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
  aerialGain: 2.2,
  atmoHazeFloor: 1.3,
  // Round 2 (#1440): [0.1, 0.45, 1.4] drew a 24,103,247 sky, the bluest end of the plates (W-01 8,98,240; C-02 35,131,234;
  // DR-02 56,129,229), and lit every shaded wall with it. This is their middle.
  rayleighScale: Object.freeze([0.42, 0.72, 1.12]) as readonly [number, number, number],
  horizonWhiten: 0.4,
  clearCloudCover: 0.56,
  fogLowLying: 1,
  reflectedSkyWhiten: 0.4,
  goldenHorizonWarm: 1,
  dawnHorizonWhiten: 1,
  // Night (#1117): cobalt-indigo, never black (W-02, NR-01, NR-02, NR-04); the fill lifts shadowed streets out of crushed black.
  // The fill is the voxel GI's sky, so it lights pale walls as much as the road: at 3.5 the rain night's pale block and canopy
  // read as a lavender daylight wash (round 3). The road and dark paint keep their floor from the night lift instead.
  nightZenith: Object.freeze([0.012, 0.030, 0.085]) as readonly [number, number, number],
  nightHorizon: Object.freeze([0.075, 0.115, 0.215]) as readonly [number, number, number],
  // Round 4 (Ally, Wave 6A): at 2.4 the fill still lit the unlit pale wall (70) above the lamp pool (66) and washed the pale
  // blocks lavender (0.265). The fill is now dimmer and cobalt (the tint, and no grey-out: the 55% grey the surveyed walls
  // put on the fill is what turned pale paint pale lavender and the rain night's mid-tones neutral). The road keeps its
  // floor from the up-facing night lift (march.ts NIGHT_LIFT_UP) and the facades their light from the street glow.
  nightFill: 1.7,
  // A rain night is slate-indigo (CB-03 sky 25, 52, 89), not neutral grey. Lower R keeps B/R >= 2.5 across Ultra, High and Medium.
  nightOvercast: Object.freeze([0.13, 0.25, 0.46]) as readonly [number, number, number],
  nightFillTint: Object.freeze([1.0, 0.95, 0.85]) as readonly [number, number, number],
  nightFillChroma: 1,
  // The night fog is indigo, not neutral grey (the rain night's mid-tones read grey: 0.428 neutral against the plates' <= 0.21).
  nightFogTint: Object.freeze([0.05, 0.075, 0.125]) as readonly [number, number, number],
  cityGlow: 0,
  fogBankBreakup: 1,
  fogBankReach: 2200,
  fogBankWarm: 1,
  fogBankCloudCover: 0.26,
  bayWaterStyle: 1,
  foliageClean: 1,
})

// On the westbound span the rising sun is behind the driver. Keep golden light
// on the towers and pearlescent paint against a cool dawn-blue western sky with
// a warm rose-amber horizon band (balanced Rayleigh R/G so the horizon never shifts green).
export const BAY_DAWN_SKY: SkyControls = Object.freeze({
  ...STYLE_C_SKY_CONTROLS,
  visibleSkyGain: 0.48,
  reflectedSkyGain: 0.62,
  skyShGain: 1.05,
  aerialGain: 0.55,
  horizonWhiten: 0.22,
  dawnHorizonWhiten: 0.25,
  goldenHorizonWarm: 0.65,
  rayleighScale: Object.freeze([0.75, 0.85, 1.15] as const),
})

/** Default sky controls for a visual style: `'c'` takes the Style C day sky, 'default' the previous sky. */
export function defaultSkyControls(style: VisualStyle = STYLE): SkyControls {
  return style === 'c' ? STYLE_C_SKY_CONTROLS : DEFAULT_SKY_CONTROLS
}

/** The colour a city's lamps and windows give the sky over it at night (linear RGB, at `cityGlow` 1): rose where it meets the indigo. */
export const CITY_GLOW = [0.34, 0.155, 0.145] as const
/** How fast a city's glow (`cityGlow`) falls off with height: by e for each 1/this of the look's rise. */
export const CITY_GLOW_FALL = 12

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
  return { ...DEFAULT_SKY_CONTROLS, rayleighScale: [1, 1, 1], nightZenith: [...DEFAULT_SKY_CONTROLS.nightZenith], nightHorizon: [...DEFAULT_SKY_CONTROLS.nightHorizon], nightOvercast: [...DEFAULT_SKY_CONTROLS.nightOvercast], nightFillTint: [...DEFAULT_SKY_CONTROLS.nightFillTint], nightFogTint: [...DEFAULT_SKY_CONTROLS.nightFogTint] }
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
  for (let i = 0; i < 3; i++) { out.nightZenith[i] = controls.nightZenith[i]; out.nightHorizon[i] = controls.nightHorizon[i]; out.nightOvercast[i] = controls.nightOvercast[i]; out.nightFillTint[i] = controls.nightFillTint[i]; out.nightFogTint[i] = controls.nightFogTint[i] }
  out.cityGlow = controls.cityGlow
  out.nightFill = controls.nightFill
  out.nightFillChroma = controls.nightFillChroma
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
    nightFillTint: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.nightFillTint?.[i], activeSkyControls.nightFillTint[i]))) as unknown as readonly [number, number, number],
    nightFillChroma: Math.min(1, finiteNonNeg(patch.nightFillChroma, activeSkyControls.nightFillChroma)),
    nightFogTint: Object.freeze([0, 1, 2].map((i) => finiteNonNeg(patch.nightFogTint?.[i], activeSkyControls.nightFogTint[i]))) as unknown as readonly [number, number, number],
    cityGlow: finiteNonNeg(patch.cityGlow, activeSkyControls.cityGlow),
  })
  return activeSkyControls
}

/** Restore sky/IBL/haze controls to the active style's defaults. */
export function resetSkyControls(): SkyControls {
  activeSkyControls = defaultSkyControls(STYLE)
  return activeSkyControls
}

/**
 * Style C walls (#1103): plaster at the mid tones 2 and 3 (what bay.rs gives coloured walls under Style C) is drawn by day
 * at the value of the pale tone 0, so a wall gains colour without losing light. The palette keeps those tones at 0.80
 * (kinds.rs, palette.ts) because every material shares them; tone 0 is 0.93, so in linear light the gain is
 * (0.93 / 0.80)^2.2. Lamps-on (`weather.z`) fades it out exactly as `farDay()` does, so #1117's night is untouched.
 */
export const STYLE_C_WALL_LIFT = (0.93 / 0.8) ** 2.2
/** WGSL: the factor a plaster colour `ci` is drawn at under Style C (1 for everything else). Near and far both use it. */
export const styleCWallWgsl = (stuff: string, ci: string): string =>
  `select(1.0, 1.0 + ${(STYLE_C_WALL_LIFT - 1).toFixed(5)} * (1.0 - clamp(g.weather.z * 3.0, 0.0, 1.0)), ${stuff} == 9u && ${ci} >= 16u && (${ci} - 16u) % 10u >= 2u && (${ci} - 16u) % 10u <= 3u)`

/** How far the strongest paint goes to grey by day (#2591). */
export const DAY_PAINT_GREY = 0.30

/** Style C lit windows at full night (#1117): warm panes are deepened to amber and a little brighter; cool (blue-led) panes keep their own. */
export const WINDOW_AMBER = [1.0, 0.7, 0.38] as const
export const WINDOW_GAIN = 1.4
/** How much of the night a frame is, from its daylight: 1 at full night (`day` = 0), 0 from `day` 0.35 on. */
export function nightWeight(day: number): number {
  const t = Math.min(1, Math.max(0, 1 - day / 0.35))
  return t * t
}
/**
 * Style C street lamps at full night, against today's power. Round 4: at 1.85 the pool on the crossing (Ally, Wave 6A) was
 * 66 against the unlit pale wall's 70 and a cool R/B 0.95, because the road's indigo lift under it outweighed the lamp.
 * #2591: 3.8 burnt the pools out orange on Clay St. The fill around them is dimmer and less blue now, so 1.7 reads as a lamp.
 */
export const STREET_LAMP_GAIN = 1.7
/**
 * Style C street lamp colour at full night (sodium amber), in place of today's (1, 0.78, 0.48). Under the indigo night lift
 * today's colour left the lamp pool on the crossing a cool grey (R/B 0.98); the plates' lamp pools are warm (NR-01 1.21, NR-02 1.37).
 * #2591: a paler amber than round 4's (1, 0.5, 0.15), which turned every lit wall and kerb the same orange.
 */
export const STREET_LAMP_TINT = [1.0, 0.66, 0.36] as const
/**
 * Style C street glow at full night (#1117 round 4): the light the lamps, shop fronts and lit windows throw up onto the
 * walls, warm amber (linear RGB, as irradiance beside the night lift), full up to NIGHT_GLOW_FROM_M above the street and
 * gone by NIGHT_GLOW_TO_M, so lower storeys read warm and lit and upper ones fall to the cobalt sky. The street is taken
 * as NIGHT_GLOW_EYE_M below the eye. Only vertical and downward faces of the world's cells take it (the road has its lamps).
 * The plates' red facades (NR-01, NR-02) are bright by the shop fronts and dark up high (p90/p10 2.2 to 3.4); an even
 * lift left ours at 1.15 to 1.5. Pale paint (albedo luminance NIGHT_GLOW_PALE[0] to [1]) loses it: amber on a pale wall
 * under the cobalt fill sums to the pale lavender-grey the look check fails. It fades out between NIGHT_GLOW_FADE_M[0] and
 * [1] from the eye, before the far model (which has no glow) takes over. The height is taken from the eye, so it slides
 * when the camera rises and is wrong across a hill (an uphill shop front gets none); the night anchors stand on level streets.
 * #2648: 35% of round 4's (0.70, 0.42, 0.20). It stood in for light nothing gave; lit shop fronts (shop-light.ts), lit panes
 * in the GI (gi-world.ts) and the lamps now give it where they stand, and the walls between them stay dark.
 */
export const NIGHT_GLOW = [0.245, 0.147, 0.070] as const
export const NIGHT_GLOW_FROM_M = 1.5
export const NIGHT_GLOW_TO_M = 10
export const NIGHT_GLOW_EYE_M = 2
export const NIGHT_GLOW_PALE = [0.3, 0.5] as const
export const NIGHT_GLOW_FADE_M = [240, 360] as const
/** What a storm's sky by night is multiplied by overhead and at the roofs (linear RGB), and how fast one turns into the other as the look rises. */
export const STORM_SKY_HIGH = [0.85, 1.25, 1.4] as const
export const STORM_SKY_LOW = [1.4, 2.4, 2.4] as const
export const STORM_SKY_FALL = 5
/**
 * Style C rain night on painted walls (#1117 round 5). On the Ally (Wave 6B-1) the rain night's tall red brick wall fell from
 * the lit shop fronts to one flat dark plane above the lamps (upper brick luma 25 against the floor of 32, red paint p90/p10
 * 1.49 at Ultra and 1.55 at Medium against 1.9): the cobalt lift and fill give red brick little (it reflects red), and the
 * lit rooms threw nothing onto the brick about their windows. In rain, by the rain amount (`g.weather.x`) and only at night,
 * on the same walls and paint the street glow reaches:
 *  - the street glow on the lower storeys is (1 + NIGHT_RAIN_GLOW x rain) of the clear night's: the wet street and the
 *    rain haze throw the shop fronts' light up the wall, so the lower storeys stand well clear of the upper ones;
 *  - every storey takes NIGHT_RAIN_FLOOR of the glow, warm, so the upper brick reads as brick rather than a black plane;
 *  - brick beside a lit room takes NIGHT_RAIN_SPILL more (the march's `litWindow` rooms, 1.6 m by one 3 m storey, strongest
 *    at the windows' height), so the upper storeys are lit and dark by room, not one even value.
 * Only red-dominant paint takes them (march.ts `nightRed`, (r - max(g, b)) / r from 0.35 to 0.6: brick and red paint, not
 * concrete, stone or steel): amber on a grey wall under the cobalt lift sums to near-white, which the rain night's neutral
 * and lavender checks fail. The clear night (rain 0) and every daytime frame take none of it.
 */
export const NIGHT_RAIN_GLOW = 1.2
export const NIGHT_RAIN_FLOOR = 0.15
export const NIGHT_RAIN_SPILL = 2.8
/**
 * WGSL expression: the street glow's weights (`nightGlowW`) at point `p` of the march, whose cells are `cellsPerM` to the
 * metre: x, the clear night's band (full on the lower storeys, gone up high), y, the rain night's floor and lit-room spill at
 * every height (`spill`, a WGSL expression in 0..1 for the room behind the brick, or '0.0' where rooms are not known). Both
 * fade out with distance before the far model.
 */
export const nightGlowAtWgsl = (p: string, cellsPerM: number, spill = '0.0'): string =>
  `vec2f(1.0 - smoothstep(${NIGHT_GLOW_FROM_M.toFixed(1)}, ${NIGHT_GLOW_TO_M.toFixed(1)}, (${p}.y - g.eye.y) / ${cellsPerM.toFixed(1)} + ${NIGHT_GLOW_EYE_M.toFixed(1)}), ${NIGHT_RAIN_FLOOR.toFixed(2)} + ${NIGHT_RAIN_SPILL.toFixed(2)} * (${spill})) * (1.0 - smoothstep(${(NIGHT_GLOW_FADE_M[0] * cellsPerM).toFixed(1)}, ${(NIGHT_GLOW_FADE_M[1] * cellsPerM).toFixed(1)}, length(${p} - g.eye)))`
/**
 * Style C night lift (#1117): ambient added after the GI mix, at full night only (the same weight as colours(): 1 at day 0,
 * 0 from day 0.35). Where GI is on, the ambient is max(GI, floor), so the sky fill alone left the road between the lamps near
 * black. It falls off as the paint gets lighter (1 / (1 + NIGHT_LIFT_FALLOFF x albedo luminance squared)): dark paint (the
 * road, a dark car) keeps most of it and pale walls almost none, so an even lift cannot turn white walls to daylight. A surface that never sets nightAlbedo (the street's mesh car) takes the whole lift.
 * It is indigo, not grey (green holds the luminance the street floors read, blue carries the tint): an even grey lift made a
 * clear night read as overcast dusk, with pale walls brighter than the lamp pools.
 * Round 3: the lift also follows how open the face is to the sky and the street (`giOpenness`, 1 where GI is off), down to
 * NIGHT_LIFT_SHELTERED of it under an awning, in a bay or a sealed room. An even lift lit the red corner building as
 * brightly under its awning as on its upper floors, so its bays read flat.
 * Round 4 (Ally, Wave 6A): the lift is cobalt (less red: on pale paint the red in it read lavender) and follows the face:
 * NIGHT_LIFT_UP on faces that look up (the road between the lamps keeps its floor while the fill is dimmed), NIGHT_LIFT_WALL
 * on walls, so the facades' light comes from the street glow (style.ts NIGHT_GLOW, `nightGlowW` set by the march for its
 * own cells; 0, none, for every other surface) rather than one even wash.
 * Without the GI (gi=0, the Medium preset) the open sky's fill reached every wall unoccluded: walls 79 and lavender 0.36 on
 * the Ally. At full night the no-GI ambient keeps NIGHT_NO_GI_SKY of the sky fill, about what the GI gathers on a street; the
 * cut is in the ambient the GI fades back to, so there is no step where the GI's range ends.
 * Round 5 (Ally, Wave 6B-1): in rain the glow is stronger on the lower storeys and reaches every storey with a floor and the
 * lit rooms' spill (`nightGlowW.y`, style.ts NIGHT_RAIN_*), all by the rain amount, so the clear night keeps round 4's values,
 * and only on red-dominant paint (`nightRed`: brick, red paint; none on concrete, stone or steel), because the amber on a grey
 * wall under the cobalt lift sums to the near-white the rain night's neutral and lavender checks fail.
 * Without ?style=c the shader text is unchanged.
 * Round 6 (#2591): the lift is near neutral and half as strong on a wall. As cobalt it painted every white casing blue and
 * lit whole streets as evenly as day; the lamps are what draws a wall now.
 */
export const NIGHT_LIFT = [0.50, 0.62, 0.86] as const
/** How fast the lift falls off as the paint gets lighter. */
export const NIGHT_LIFT_FALLOFF = 40
/** Its share under an awning, in a bay or in a sealed room. */
export const NIGHT_LIFT_SHELTERED = 0.3
/** Its share on a face that looks up, and on a wall. */
export const NIGHT_LIFT_UP = 0.7
export const NIGHT_LIFT_WALL = 0.5
/**
 * The same light on a wall of strong colour (#2591): near white, and falling off by this share as fast. A painted house
 * takes the street's light in its own colour; under the pale walls' rule an ochre one kept a sixth of it and went to mud.
 */
export const NIGHT_LIFT_PAINT = [0.98, 0.84, 0.76] as const
export const NIGHT_LIFT_PAINT_FALLOFF = 0.12
/** What red paint is spared of it: it has the lamps' amber and the rain's glow already. */
export const NIGHT_LIFT_RED_LESS = 0.45
/**
 * Style C night fill on a voxel car piece (#1117 round 4): its ambient is the sky fill alone (no GI and no night lift), so
 * dimming the fill for the walls would darken its flank. It takes this share of the march's night lift.
 */
export const HERO_NIGHT_LIFT = 0.35
/**
 * Style C froxel fog ambient at night (#1117 round 4), in place of today's sky (0.09, 0.12, 0.21) and ground (0.08, 0.09,
 * 0.13): cobalt, so the rain night's haze over the wet road (where nearly all of its neutral mid-tones were, 0.43 of the
 * frame's mid-tones against the plates' 0.21 at most) does not sum with the amber lamps to grey. About the same luminance.
 */
export const FROXEL_NIGHT_SKY = [0.06, 0.11, 0.26] as const
export const FROXEL_NIGHT_GROUND = [0.05, 0.075, 0.17] as const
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
