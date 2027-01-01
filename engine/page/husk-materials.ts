// Calibrated automotive PBR materials, city envProbeTex IBL, sky SH irradiance, chassis/specular AO,
// retro-reflection, and per-instance paint recolouring for uncut & multi-part HSK1 mesh cars (#961).
//
// Single owner of:
//   - Optional per-part RGBA8 linear material map layout (`@group(0) @binding(8)`):
//     R = paintMask, G = roughness, B = metallic, A = clearcoatWeight.
//   - Default 1x1 fallback material texel (`HUSK_MATERIAL_FALLBACK_RGBA`) so packs without a material map stay glossy
//     clearcoated paint unchanged.
//   - `HuskEnv` uniform block (envProbe cubemap weight/maxMip/exposure/softboxGain + sky SH exposure/blend).
//   - Per-instance `CarRec` paint colour, reference luminance, & finish encoding (`writeCarPaintRec`).
//   - Shared WGSL PBR helpers (`HUSK_PBR_WGSL`) matching `hero-mesh.ts` automotive optics.

import { VEHICLE_FINISHES } from './vehicle-finishes.ts'
import { VEHICLE_DETAIL } from './vehicle-surface.ts'

// Coordinated sRGB leather and cloth trims. Pads carry the main colour, with
// deeper side bolsters and matching door/console inserts. Roughness controls
// the width of the highlights, independently of the exterior paint finish.
export const UPHOLSTERY = [
  { name: 'graphite cloth', rgb: [79, 83, 89], rough: 0.92 },
  { name: 'slate cloth', rgb: [72, 88, 105], rough: 0.89 },
  { name: 'oat cloth', rgb: [169, 158, 136], rough: 0.94 },
  { name: 'graphite leather', rgb: [79, 83, 89], rough: 0.43 },
  { name: 'saddle leather', rgb: [161, 94, 57], rough: 0.48 },
  { name: 'oxblood leather', rgb: [112, 47, 46], rough: 0.46 },
  { name: 'sand leather', rgb: [194, 169, 134], rough: 0.51 },
] as const

/** One-based so zero keeps the authored cabin in the workbench. */
export function upholsteryFor(car: { readonly key: number; readonly cabinSeed?: number }): number {
  const seed = car.cabinSeed ?? car.key
  const h = Math.imul(seed ^ (seed >>> 16), 0x7feb352d)
  return 1 + ((h ^ (h >>> 15)) >>> 0) % UPHOLSTERY.length
}

const upholsteryCases = UPHOLSTERY.map(({ rgb, rough }, i) => {
  const linear = rgb.map(c => (((c / 255 + 0.055) / 1.055) ** 2.4).toFixed(6))
  return `case ${i + 1}u: { return vec4f(${linear.join(', ')}, ${rough}); }`
}).join('\n    ')

/** Linear RGBA8 fallback texel when a part has no material map: paintMask=1, rough=0.35 (89/255), metal=0, coat=1. */
export const HUSK_MATERIAL_FALLBACK_RGBA = new Uint8Array([255, 89, 0, 255])

/** Float32 words in `HuskEnv` uniform (`probe: vec4f`, `sky: vec4f`, `sceneColor: vec4f`). */
export const HUSK_ENV_WORDS = 12

/** Float32 offset of reference paint luminance (`strobe.w`) inside `CarRec` (frees `lamps.z` at 34 for reverse lamps, #2096). */
export const CAR_REC_REF_LUM_OFFSET = 83

/** Float32 offset of `paint: vec4f` inside `CarRec` (after `world`, `prevWorld`, `lamps`). */
export const CAR_REC_PAINT_OFFSET = 36

/** Float32 offset of `finish: vec4f` inside `CarRec` (after `paint`). */
export const CAR_REC_FINISH_OFFSET = 40

/** Minimum GGX roughness (matches `hero-mesh.ts:2906` and pre-upgrade `oracle-glb.ts` clearcoat sharpness). */
export const HUSK_MIN_ROUGHNESS = 0.03

/** Default linear reference paint luminance when a pack has not measured its mean albedo luminance. */
export const HUSK_DEFAULT_REF_LUM = 0.35

/**
 * Camera-near blue-noise dither fade distances in 10 cm world cells (#1557).
 * Characters fade across 85 cm -> 20 cm (well before the 10 cm near clip plane) for tight wall-backed third-person views.
 * Vehicles use a tighter 45 cm -> 15 cm band so cockpit/hood cameras and Asset Workbench macro inspection stay solid.
 */
export const CHAR_NEAR_FADE_END = 2.0
export const CHAR_NEAR_FADE_START = 8.5
/** The way over which the player's own figure fades, out from the corner of the picture's near plane: near-eye.ts hides it before it is cut, so farther out it is solid (#3165). */
export const OWN_NEAR_FADE = 0.75
export const VEHICLE_NEAR_FADE_END = 1.5
export const VEHICLE_NEAR_FADE_START = 4.5

/**
 * Shared temporally stable screen-space camera-near dither fade (#1557).
 * Uses Interleaved Gradient Noise (Jimenez 2014 — blue-noise-like high-frequency spectrum) keyed strictly on
 * integer pixel coordinates `floor(pix)` for crisp stippling without temporal boiling or texture bindings.
 */
export const CAMERA_NEAR_DITHER_WGSL = /* wgsl */ `
fn blueNoiseDither(pix: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(floor(pix), vec2f(0.06711056, 0.00583715))));
}

fn cameraNearDitherFade(camDist: f32, fadeEnd: f32, fadeStart: f32) -> f32 {
  return smoothstep(fadeEnd, fadeStart, camDist);
}

fn cameraNearDitherDiscard(pix: vec2f, camDist: f32, fadeEnd: f32, fadeStart: f32) -> bool {
  if (camDist >= fadeStart) { return false; }
  let alpha = cameraNearDitherFade(camDist, fadeEnd, fadeStart);
  return alpha <= blueNoiseDither(pix);
}
`

/** City environment cubemap input supplied to `HuskWorld` (mirrors `hero-mesh.ts` `HeroView.envProbe`). */
export interface HuskEnvProbe {
  readonly texture: GPUTextureView
  readonly sampler: GPUSampler
  readonly weight?: number
  readonly maxMip: number
  readonly exposureScale?: number
  readonly softboxGain?: number
  /** Smoothed voxel sky/horizon cover `[0, 0.99]` at the active envProbe origin so cars near the probe are never double-darkened. */
  readonly skyCover?: number
}

/** Diffuse L2 Spherical Harmonics sky irradiance input supplied to `HuskWorld` (mirrors `hero-mesh.ts` `HeroView.sky`). */
export interface HuskSkySh {
  readonly shBuffer: GPUBuffer
  readonly exposure: number
  readonly blend: number
}

/**
 * Per-instance paint tint & optional finish override written into `CarRec` (`strobe.w`, `paint`, and `finish`).
 * Applied only where `paintMask > 0.5` so trim, chrome, glass, lamps, reflectors, and decals stay untouched.
 * When omitted or `weight === 0`, the override is a strict no-op (preserving baked liveries such as Patrol).
 */
export interface HuskPaintOverride {
  /** Linear RGB target paint colour (in `[0, 1]`). */
  readonly color: readonly [number, number, number]
  /** Blend weight in `[0, 1]` (default `1`; `0` disables recolouring). */
  readonly weight?: number
  /** Mean linear luminance of the pack's baked paint (preserves baked AO/shading across light and dark base paints). */
  readonly refLuminance?: number
  /** Optional finish override for painted regions (`roughness`, `metallic`, `clearcoat`, `flake`). */
  readonly finish?: {
    readonly roughness: number
    readonly metallic: number
    readonly clearcoat: number
    /** Metallic flake & view-angle flop intensity in `[0, 1]` (default `0`). */
    readonly flake?: number
    readonly pearl?: boolean
  }
}

/** Calibrated automotive paint finish presets aligned with `hero-mesh.ts` `OEM_MATERIALS`. */
export const HUSK_PAINT_FINISHES = {
  solidGloss: { roughness: 0.16, metallic: 0.0, clearcoat: 1.0, flake: 0.0 },
  metallicFlake: { roughness: 0.28, metallic: 0.65, clearcoat: 1.0, flake: 0.75 },
  pearlFlake: { roughness: 0.34, metallic: 0.55, clearcoat: 1.0, flake: 0.90, pearl: true },
  satinWrap: { roughness: 0.48, metallic: 0.15, clearcoat: 0.20, flake: 0.15 },
  matteWrap: { roughness: 0.82, metallic: 0.0, clearcoat: 0.0, flake: 0.0 },
} as const satisfies Record<string, NonNullable<HuskPaintOverride['finish']>>

/** Use the same finish IDs on the workbench and on a purchased or gifted car. */
export const huskFinishById = (id: unknown): HuskPaintOverride['finish'] | null => {
  if (id === 0) return HUSK_PAINT_FINISHES.metallicFlake
  if (id === 1) return HUSK_PAINT_FINISHES.pearlFlake
  if (id === 2) return HUSK_PAINT_FINISHES.satinWrap
  if (id === 3) return { roughness: 0.30, metallic: 0.92, clearcoat: 0.15, flake: 0.30 }
  if (id === 4) return HUSK_PAINT_FINISHES.solidGloss
  if (id === 10) return HUSK_PAINT_FINISHES.matteWrap
  return null
}


const srgbByteToLinear = (b: number): number => {
  const c = b / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/**
 * Estimates a pack's mean linear albedo luminance from a small decoded mip bitmap (e.g. 16x16 or 8x8),
 * ignoring fully transparent / near-black gutter texels. Runs once off the hot frame loop at texture decode time.
 */
export function estimateBitmapRefLuminance(bitmap: ImageBitmap): number {
  const w = Math.min(32, Math.max(1, bitmap.width))
  const h = Math.min(32, Math.max(1, bitmap.height))
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })
  } else if (typeof document !== 'undefined') {
    const c = document.createElement('canvas')
    c.width = w; c.height = h
    ctx = c.getContext('2d', { willReadFrequently: true })
  }
  if (!ctx) return HUSK_DEFAULT_REF_LUM
  ctx.drawImage(bitmap, 0, 0, w, h)
  const data = ctx.getImageData(0, 0, w, h).data
  let sum = 0
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue
    const l = 0.2126 * srgbByteToLinear(data[i]) + 0.7152 * srgbByteToLinear(data[i + 1]) + 0.0722 * srgbByteToLinear(data[i + 2])
    if (l < 0.004) continue
    sum += l
    count++
  }
  return count > 0 ? Math.max(0.015, Math.min(1.0, sum / count)) : HUSK_DEFAULT_REF_LUM
}

/** Writes per-instance `refLum` (`strobe.w`), `paint` (+36..+39), and `finish` (+40..+43) into a `CarRec` Float32Array. */
export function writeCarPaintRec(
  out: Float32Array,
  offset: number,
  paint?: HuskPaintOverride | null,
  defaultRefLum = 0,
): void {
  const p = offset + CAR_REC_PAINT_OFFSET
  const f = offset + CAR_REC_FINISH_OFFSET
  if (!paint) {
    out[offset + CAR_REC_REF_LUM_OFFSET] = 0
    out[p] = 0; out[p + 1] = 0; out[p + 2] = 0; out[p + 3] = 0
    out[f] = 0; out[f + 1] = 0; out[f + 2] = 0; out[f + 3] = 0
    return
  }
  const refLum = paint.refLuminance ?? defaultRefLum
  out[offset + CAR_REC_REF_LUM_OFFSET] = refLum > 0 ? Math.max(0.015, Math.min(1.0, refLum)) : 0
  const w = Math.max(0, Math.min(1, paint.weight ?? 1))
  out[p] = Math.max(0, paint.color[0])
  out[p + 1] = Math.max(0, paint.color[1])
  out[p + 2] = Math.max(0, paint.color[2])
  out[p + 3] = w
  if (paint.finish && w > 0) {
    const fl = Math.max(0, Math.min(1, paint.finish.flake ?? 0))
    out[f] = Math.max(HUSK_MIN_ROUGHNESS, Math.min(0.98, paint.finish.roughness))
    out[f + 1] = Math.max(0, Math.min(1, paint.finish.metallic))
    out[f + 2] = Math.max(0, Math.min(1, paint.finish.clearcoat))
    // Zero keeps the stock finish. 1..2 selects flake, 3..4 selects pearl with the same flake range.
    out[f + 3] = (paint.finish.pearl ? 3 : 1) + fl
  } else {
    out[f] = 0; out[f + 1] = 0; out[f + 2] = 0; out[f + 3] = 0
  }
}

/** WGSL uniform struct for city environment probe + sky SH + scene-color refraction flags (`@group(1) @binding(6)`). */
export const HUSK_ENV_STRUCT_WGSL = /* wgsl */ `
struct HuskEnv {
  // x: probe weight (0..1, >0.01 enables envProbeTex sampling), y: maxMip, z: exposureScale, w: softboxGain
  probe: vec4f,
  // x: sky SH exposure (hero-mesh scale), y: sky SH blend (0..1), z: sceneColorEnabled (1.0 when opaque snapshot is valid, 0.0 on fallback), w: probeSkyCover (0..0.99 at active envProbe origin)
  sky: vec4f,
  // xy: active viewport UV scale (size / allocSize), zw: half-texel-inset max UV ((size - 0.5) / allocSize) for dynamic-res linear sampling (#2181)
  sceneColor: vec4f,
}
`

/**
 * Shared WGSL PBR material, AO, paint tinting, metallic flop/flake, and env-probe result struct embedded in `litWgsl`.
 * Mirrors `hero-mesh.ts` automotive optics (Lagarde specular occlusion, chassis height AO, dual-layer metallic paint
 * with view-angle flop and distance-antialiased micro-flake).
 */
export const HUSK_PBR_WGSL = /* wgsl */ `
${VEHICLE_FINISHES}
${VEHICLE_DETAIL}
${CAMERA_NEAR_DITHER_WGSL}
// Indexed once per upholstered vertex. No extra draws or material textures.
fn upholstery(trim: u32) -> vec4f {
  switch trim {
    ${upholsteryCases}
    default: { return vec4f(0.0); }
  }
}
struct LitEnvResult {
  fill: vec3f,
  skyBase: vec3f,
  skyCoat: vec3f,
  specAO: f32,
  coatAO: f32,
}

// Lagarde & de Rousiers specular occlusion (matches hero-mesh.ts specularOcclusion).
fn huskSpecularOcclusion(nv: f32, aoEff: f32, rough: f32) -> f32 {
  return clamp(pow(nv + aoEff, exp2(-16.0 * rough - 1.0)) - 1.0 + aoEff, 0.0, 1.0);
}

// Chassis-height ambient visibility (matches hero-mesh.ts:2951-2955): pack localY is fine cells (2.5 cm) above tyre floor,
// so ~60 fine cells = 1.5 m roof height. Grounds lower sills and bumpers without crushing upper panels.
fn huskChassisVisibility(localY: f32, hasProbe: bool) -> f32 {
  let h = clamp(localY / 60.0, 0.0, 1.0);
  let lo = select(0.40, 0.62, hasProbe);
  let e0 = select(0.12, 0.04, hasProbe);
  let e1 = select(0.68, 0.32, hasProbe);
  return mix(lo, 1.0, smoothstep(e0, e1, h));
}

// Per-instance paint recolouring: a hard-texel paint mask applies it strictly where paintMask > 0.5 (preserving trim, chrome, glass, lamps, decals).
// Preserves baked AO, panel gradients, and creases via srcLum / refLum (normalised against the pack's mean paint
// luminance so both light white bases and dark black bases recolour cleanly without flattening or muddying).
fn huskApplyPaintTint(albedo: vec3f, paintMask: f32, tint: vec4f, refLumIn: f32) -> vec3f {
  return huskPaintTintAt(albedo, smoothstep(0.5, 0.65, paintMask), tint, refLumIn);
}
// The same recolouring at a coverage of the pixel: what a distance map gives at its edge (#2004).
fn huskPaintTintAt(albedo: vec3f, coverage: f32, tint: vec4f, refLumIn: f32) -> vec3f {
  if (tint.a <= 0.001 || coverage <= 0.001) { return albedo; }
  let w = clamp(tint.a, 0.0, 1.0) * clamp(coverage, 0.0, 1.0);
  let srcLum = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
  let refLum = max(select(refLumIn, ${HUSK_DEFAULT_REF_LUM}, refLumIn <= 0.001), 0.015);
  let detail = clamp(srcLum / refLum, 0.25, 1.35);
  return mix(albedo, tint.rgb * detail, w);
}

// View-angle metallic flop darkens the base colour at grazing angles.
fn huskMetallicFlop(baseCol: vec3f, nv: f32, metal: f32, paintMask: f32, flakeGain: f32) -> vec3f {
  let strength = clamp(max(metal * 0.70, flakeGain), 0.0, 1.0) * step(0.5, paintMask);
  if (strength <= 0.001) { return baseCol; }
  let flop = pow(clamp(1.0 - nv, 0.0, 1.0), 1.65);
  let grazingCol = baseCol * vec3f(0.52, 0.54, 0.62);
  return mix(baseCol, grazingCol, flop * strength * 0.65);
}

`

export interface HuskMaterialDefaults {
  readonly defaultMatView: GPUTextureView
  readonly dummyEnvProbeView: GPUTextureView
  readonly dummyEnvSampler: GPUSampler
  readonly dummySkySh: GPUBuffer
  readonly dummySceneColorView: GPUTextureView
  readonly dummySceneColorSampler: GPUSampler
  readonly envUniform: GPUBuffer
  writeEnv(
    probe?: HuskEnvProbe | null,
    skySh?: HuskSkySh | null,
    sceneColorEnabled?: boolean,
    sceneColorUvScale?: readonly [number, number] | null,
    sceneColorUvClamp?: readonly [number, number] | null,
  ): void
  destroy(): void
}

/**
 * Allocates fallback GPU textures and buffers for mesh-car PBR & world bindings (default per-part material map,
 * dummy envProbe cubemap, dummy sky SH irradiance buffer, and `HuskEnv` uniform). Zero per-frame allocs on `writeEnv`.
 */
export function createHuskMaterialDefaults(device: GPUDevice): HuskMaterialDefaults {
  const defaultMatTex = device.createTexture({
    label: 'husk-default-material',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: defaultMatTex }, HUSK_MATERIAL_FALLBACK_RGBA, { bytesPerRow: 4 }, [1, 1])
  const defaultMatView = defaultMatTex.createView()

  const dummyEnvProbeTex = device.createTexture({
    label: 'husk-dummy-env-probe',
    size: [1, 1, 6],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const dummyEnvProbeView = dummyEnvProbeTex.createView({ dimension: 'cube' })
  const dummyEnvSampler = device.createSampler({
    label: 'husk-dummy-env-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
  })

  // 9 x vec4f = 144 bytes of zeros (zero sky SH irradiance when absent).
  const dummySkySh = device.createBuffer({
    label: 'husk-dummy-sky-sh',
    size: 9 * 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  // 1x1 fallback scene-color snapshot + linear clamp sampler when vehicle glass refraction is disabled (#2181).
  const dummySceneColorTex = device.createTexture({
    label: 'husk-dummy-scene-color',
    size: [1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const dummySceneColorView = dummySceneColorTex.createView({ label: 'husk-dummy-scene-color-view' })
  const dummySceneColorSampler = device.createSampler({
    label: 'husk-dummy-scene-color-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const envUniform = device.createBuffer({
    label: 'husk-env-u',
    size: HUSK_ENV_WORDS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const envWords = new Float32Array(HUSK_ENV_WORDS)
  const lastWords = new Float32Array(HUSK_ENV_WORDS)
  lastWords.fill(NaN)

  function writeEnv(
    probe?: HuskEnvProbe | null,
    skySh?: HuskSkySh | null,
    sceneColorEnabled = false,
    sceneColorUvScale?: readonly [number, number] | null,
    sceneColorUvClamp?: readonly [number, number] | null,
  ): void {
    if (probe) {
      envWords[0] = Math.max(0, Math.min(1, probe.weight ?? 1))
      envWords[1] = Math.max(0, probe.maxMip)
      envWords[2] = probe.exposureScale ?? 1
      envWords[3] = probe.softboxGain ?? 1
    } else {
      envWords[0] = 0; envWords[1] = 4; envWords[2] = 1; envWords[3] = 1
    }
    if (skySh) {
      envWords[4] = skySh.exposure
      envWords[5] = Math.max(0, Math.min(1, skySh.blend))
    } else {
      envWords[4] = 0; envWords[5] = 0
    }
    envWords[6] = sceneColorEnabled ? 1 : 0
    const probeW = probe ? Math.max(0, Math.min(1, probe.weight ?? 1)) : 0
    envWords[7] = probe && probeW > 0.01 ? Math.max(0, Math.min(0.99, probe.skyCover ?? 0)) : 0
    if (sceneColorEnabled && sceneColorUvScale) {
      envWords[8] = Math.max(0, Math.min(1, sceneColorUvScale[0]))
      envWords[9] = Math.max(0, Math.min(1, sceneColorUvScale[1]))
    } else {
      envWords[8] = 1
      envWords[9] = 1
    }
    if (sceneColorEnabled && sceneColorUvClamp) {
      envWords[10] = Math.max(0, Math.min(1, sceneColorUvClamp[0]))
      envWords[11] = Math.max(0, Math.min(1, sceneColorUvClamp[1]))
    } else {
      envWords[10] = envWords[8]
      envWords[11] = envWords[9]
    }
    let dirty = false
    for (let i = 0; i < HUSK_ENV_WORDS; i++) {
      if (envWords[i] !== lastWords[i]) { dirty = true; break }
    }
    if (!dirty) return
    lastWords.set(envWords)
    device.queue.writeBuffer(envUniform, 0, envWords)
  }

  return {
    defaultMatView,
    dummyEnvProbeView,
    dummyEnvSampler,
    dummySkySh,
    dummySceneColorView,
    dummySceneColorSampler,
    envUniform,
    writeEnv,
    destroy() {
      defaultMatTex.destroy()
      dummyEnvProbeTex.destroy()
      dummySkySh.destroy()
      dummySceneColorTex.destroy()
      envUniform.destroy()
    },
  }
}
