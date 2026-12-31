// Surface-locked stylised Look Themes, McGuire velocity-tile motion blur, and halo-free DoF / anamorphic bokeh
// shared types, uniform packers, and WGSL shader modules (#601).
//
// Operates over Voxelwright's separated deferred/visibility G-buffer:
//   - `surfaceAux.rgb`: linear matte demodulation albedo (clamped safely on read)
//   - `surfaceAux.a`:   property reactive / bright-lamp weight (lamps/emitters >= 0.40)
//   - `vis0` / `vis1`:  voxel cell coordinates, level, face index, hit validity, and `visSurfTag` plane boundaries
//   - `velocity`:       screen-space motion vectors (`prevUV - curUV`, sentinel `(2, 2)` for untracked)
//   - `depth`:          unified reversed-Z `depth32float` (`NEAR = 1`, `FAR = 100000`, 1 = near, 0 = sky)
//
// All WGSL helpers stay single-exit with zero dynamically-indexed local arrays for fast WebKit/Metal compilation.
import { NEAR, FAR, BLOOM_DAY_KNEE, BLOOM_DAY_MATTE_OVER, BLOOM_DAY_OVER, BLOOM_MATTE_KNEE, BLOOM_NIGHT_OVER } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { VIS_SURF_TAG_WGSL } from './march-trace.ts'
import { save } from './save.ts'

export type LookThemeId = 'natural' | 'spiderverse' | 'ghibli' | 'noir' | 'blueprint' | 'retro16' | 'retrowave'

export const LOOK_THEME_IDS: readonly LookThemeId[] = [
  'natural',
  'spiderverse',
  'ghibli',
  'noir',
  'blueprint',
  'retro16',
  'retrowave',
] as const

export interface LookThemeSpec {
  readonly id: LookThemeId
  readonly mode: number
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  /** Quantized lighting bands (`0` = continuous natural lighting). */
  readonly celSteps: number
  /** Width of the smooth transition between cel lighting bands. */
  readonly celSoftness: number
  /** 1-px architectural ink outline strength on `visSurfTag` plane discontinuities. */
  readonly inkStrength: number
  /** Linear/display ink outline colour `[r, g, b]` (`inkBright = true` draws bright technical lines). */
  readonly inkColor: readonly [number, number, number]
  readonly inkBright: boolean
  /** World/velocity-locked comic halftone dot strength (`0..1`). */
  readonly halftoneStrength: number
  /** World-locked watercolor paper grain / blueprint grid strength (`0..1`). */
  readonly paperGrain: number
  /** Velocity-aligned anime/comic speed-lines strength (`0..1`, suppressed by `reducedMotion`). */
  readonly speedLines: number
  /** Retro virtual pixel block size (`0` = native pixels, `2` = 2x2 pixel snap + Bayer dither). */
  readonly pixelGrid: number
  /** Shadow tint applied to demodulated lighting in dark bands. */
  readonly shadowTint: readonly [number, number, number]
  /** Highlight tint applied to demodulated lighting in sunlit bands. */
  readonly highlightTint: readonly [number, number, number]
  /** Display-space saturation multiplier. */
  readonly saturation: number
  /** Display-space contrast boost (`0..1`). */
  readonly contrast: number
}

export const LOOK_THEMES: readonly LookThemeSpec[] = [
  {
    id: 'natural',
    mode: 0,
    label: 'Natural',
    shortLabel: 'Natural',
    description: 'Physically based linear HDR with the selected tone mapping and albedo-preserving bloom.',
    celSteps: 0,
    celSoftness: 0.1,
    inkStrength: 0,
    inkColor: [0.04, 0.04, 0.06],
    inkBright: false,
    halftoneStrength: 0,
    paperGrain: 0,
    speedLines: 0,
    pixelGrid: 0,
    shadowTint: [1.0, 1.0, 1.0],
    highlightTint: [1.0, 1.0, 1.0],
    saturation: 1.0,
    contrast: 0.0,
  },
  {
    id: 'spiderverse',
    mode: 1,
    label: 'Spider-Verse',
    shortLabel: 'Comic',
    description: 'Graphic-novel cel lighting with crisp brick albedo, 1-px plane ink, world-locked halftone dots, and motion speed-lines.',
    celSteps: 3,
    celSoftness: 0.07,
    inkStrength: 0.92,
    inkColor: [0.035, 0.025, 0.065],
    inkBright: false,
    halftoneStrength: 0.55,
    paperGrain: 0.14,
    speedLines: 0.58,
    pixelGrid: 0,
    shadowTint: [0.74, 0.60, 1.12],
    highlightTint: [1.16, 1.04, 0.90],
    saturation: 1.24,
    contrast: 0.22,
  },
  {
    id: 'ghibli',
    mode: 2,
    label: 'Ghibli Painterly',
    shortLabel: 'Ghibli',
    description: 'Soft painterly cel washes, warm sunlit cream highlights, sepia plane ink, and 3D building-locked watercolor paper grain.',
    celSteps: 4,
    celSoftness: 0.22,
    inkStrength: 0.66,
    inkColor: [0.14, 0.10, 0.09],
    inkBright: false,
    halftoneStrength: 0,
    paperGrain: 0.52,
    speedLines: 0.34,
    pixelGrid: 0,
    shadowTint: [0.68, 0.84, 1.12],
    highlightTint: [1.14, 1.08, 0.92],
    saturation: 1.16,
    contrast: 0.08,
  },
  {
    id: 'noir',
    mode: 3,
    label: 'Film Noir',
    shortLabel: 'Noir',
    description: 'Chiaroscuro monochrome with selective warm crimson/amber accents, crisp plane ink, and world-locked mezzotint grain.',
    celSteps: 3,
    celSoftness: 0.09,
    inkStrength: 0.94,
    inkColor: [0.015, 0.015, 0.02],
    inkBright: false,
    halftoneStrength: 0.34,
    paperGrain: 0.28,
    speedLines: 0.20,
    pixelGrid: 0,
    shadowTint: [0.58, 0.64, 0.74],
    highlightTint: [1.18, 1.16, 1.12],
    saturation: 0.08,
    contrast: 0.42,
  },
  {
    id: 'blueprint',
    mode: 4,
    label: 'Blueprint',
    shortLabel: 'Blueprint',
    description: 'Architectural cyanotype drafting view with bright 1-px plane linework and world-locked 1 m / 20 cm surface grids.',
    celSteps: 2,
    celSoftness: 0.12,
    inkStrength: 1.0,
    inkColor: [0.86, 0.97, 1.0],
    inkBright: true,
    halftoneStrength: 0,
    paperGrain: 0.68,
    speedLines: 0,
    pixelGrid: 0,
    shadowTint: [0.06, 0.20, 0.52],
    highlightTint: [0.42, 0.80, 1.0],
    saturation: 1.05,
    contrast: 0.16,
  },
  {
    id: 'retro16',
    mode: 5,
    label: 'Retro 16-Bit',
    shortLabel: '16-Bit',
    description: 'Crisp pixel-grid snap, demodulated stepped lighting, 4x4 Bayer ordered dithering, and pixel-locked architectural ink.',
    celSteps: 5,
    celSoftness: 0.05,
    inkStrength: 0.78,
    inkColor: [0.06, 0.045, 0.10],
    inkBright: false,
    halftoneStrength: 0,
    paperGrain: 0,
    speedLines: 0.24,
    pixelGrid: 2.0,
    shadowTint: [0.82, 0.78, 1.08],
    highlightTint: [1.10, 1.05, 0.94],
    saturation: 1.18,
    contrast: 0.18,
  },
  {
    id: 'retrowave',
    mode: 6,
    label: 'Retrowave',
    shortLabel: 'Retrowave',
    description: 'A striped sunset and ringed planet over violet hills, two-tone neon architecture and dark, gridded streets.',
    celSteps: 0,
    celSoftness: 0,
    inkStrength: 0.9,
    inkColor: [0.12, 0.88, 1.0],
    inkBright: true,
    halftoneStrength: 0,
    paperGrain: 0,
    speedLines: 0,
    pixelGrid: 0,
    shadowTint: [1, 1, 1],
    highlightTint: [1, 1, 1],
    saturation: 1,
    contrast: 0,
  },
] as const

const LOOK_BY_ID = new Map<LookThemeId, LookThemeSpec>(LOOK_THEMES.map((t) => [t.id, t]))

export function getLookTheme(id: LookThemeId | string | null | undefined): LookThemeSpec {
  if (id && LOOK_BY_ID.has(id as LookThemeId)) return LOOK_BY_ID.get(id as LookThemeId)!
  return LOOK_THEMES[0]
}

export function isLookThemeId(value: string): value is LookThemeId {
  return LOOK_BY_ID.has(value as LookThemeId)
}

const LOOK_STORAGE_KEY = 'voxelwright.look.theme'

/** Reads the kept look theme from the save (`save.prefs`). */
export function loadSavedLookTheme(): LookThemeId {
  try {
    const raw = save.prefs.getItem(LOOK_STORAGE_KEY)
    if (raw && isLookThemeId(raw)) return raw
  } catch {
    // Storage blocked or unavailable (private browsing / sandbox).
  }
  return 'natural'
}

/** Keeps the player's look theme in the save (`save.prefs`). */
export function saveLookTheme(theme: LookThemeId): void {
  try {
    save.prefs.setItem(LOOK_STORAGE_KEY, theme)
  } catch {
    // Best-effort persistence.
  }
}

/** Safe `prefers-reduced-motion` query that works in browsers, workers, and Node. */
export function prefersReducedMotion(): boolean {
  try {
    return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

/** Optional G-buffer, visibility, and velocity textures feeding surface-locked themes, motion blur, and DoF. */
export interface LookBuffers {
  /** Primary visibility buffer 0 (`rgba32uint`: cell xyz + packed kind/level/face/hitValid). */
  readonly vis0?: GPUTextureView | null
  /** Primary visibility buffer 1 (`rgba32float`: primary t, pane t, paneMeta, depth). */
  readonly vis1?: GPUTextureView | null
  /** Surface auxiliary (`rgba16float`: matte linear demodulation albedo in `.rgb`, reactive/lamp weight in `.a`). */
  readonly surfaceAux?: GPUTextureView | null
  /** Screen-space motion vectors (`rg16float`: `prevUV - curUV`, sentinel `(2, 2)` for untracked). */
  readonly velocity?: GPUTextureView | null
  /** Scene depth buffer (reversed-Z `depth32float`, 1 = near, 0 = sky/infinity). */
  readonly depth?: GPUTextureView | null
  /** Active rendered pixels `[width, height]` inside the aux buffers (defaults to `from.size`). */
  readonly renderSize?: readonly [number, number]
  /** Allocated dimensions `[width, height]` of the aux buffers (defaults to `from.allocSize ?? from.size`). */
  readonly allocSize?: readonly [number, number]
}

/** Halo-free Depth of Field + bright-lamp anamorphic bokeh settings (used by Cinema Photo Mode & optional live DoF). */
export interface DofSettings {
  readonly enabled: boolean
  /** Focus distance along the camera forward axis in 10 cm cells (e.g. `120` = 12 m). */
  readonly focusDepth: number
  /** Aperture blur scale (max Circle of Confusion in pixels at infinity, e.g. `0..18`). */
  readonly aperture: number
  /** Sharp depth deadzone half-width in cells around `focusDepth` (default `focusDepth * 0.08`). */
  readonly focusRange?: number
  /** Anamorphic bokeh ratio (`1.0` = circular, `1.8..2.4` = cinema oval bokeh + horizontal lamp streaks). */
  readonly anamorphicRatio?: number
  /** Extra luminous bokeh highlight multiplier on bright lamps (`surfaceAux.a >= 0.4` or HDR peaks, default `1.6`). */
  readonly bokehBoost?: number
}

/**
 * World-space OBB + spinning-wheel exclusions for the tracked player vehicle chassis (#1567).
 * Used by `MOTION_BLUR_WGSL` so the tracked player car stays razor-crisp while spinning wheels,
 * guardrails, road surface, and buildings streak along their screen-space velocity vectors.
 */
export interface HeroChassisMask {
  /** Chassis center in world cells (10 cm). Subtracted from `view.eye` in f64 on CPU. */
  readonly center: readonly [number, number, number]
  /** Unit right axis of the vehicle in world space. */
  readonly right: readonly [number, number, number]
  /** Unit up axis of the vehicle in world space. */
  readonly up: readonly [number, number, number]
  /** Unit forward axis of the vehicle in world space. */
  readonly forward: readonly [number, number, number]
  /** Chassis half-extents `[halfW, halfH, halfL]` in cells (10 cm). */
  readonly halfExtents: readonly [number, number, number]
  /** Optional silhouette protection margin in cells (default `1.2`). */
  readonly margin?: number
  /** Optional up to 4 wheel spheres `[wx, wy, wz, radiusCells]` excluded from the chassis mask so spinning wheels still streak. */
  readonly wheels?: readonly (readonly [number, number, number, number])[]
}

/** Optional per-frame Look Themes, McGuire motion blur, and halo-free DoF parameters accepted by `glow.ts`. */
export interface GlowLookInput {
  /** Active stylised theme (default `'natural'`). */
  readonly theme?: LookThemeId
  /** Optional G-buffer / visibility / velocity textures for surface-locked looks, motion blur, and DoF. */
  readonly buffers?: LookBuffers | null
  /** Optional camera view for sub-voxel world coordinates and anamorphic lens projection. */
  readonly view?: View | null
  /** Optional viewport aspect (`width / height`, defaults to `srcW / srcH`). */
  readonly aspect?: number
  /** Wrapped world anchor phase `[x, y, z]` (mod 2048) so 3D grain/halftone never jumps across 64-cell shifts. */
  readonly worldAnchor?: readonly [number, number, number]
  /** McGuire velocity-tile motion blur: frames of travel the shutter is open for, `0..6` (`0` disables; forced to `0` on `reducedMotion` or `cameraCut`). */
  readonly motionBlur?: number
  /** Max motion blur radius in pixels (default `24`, clamped `[4, 48]`). */
  readonly motionBlurMaxPx?: number
  /** Optional tracked hero vehicle chassis OBB so velocity blur masks out the player car while wheels & world streak (#1567). */
  readonly heroMask?: HeroChassisMask | null
  /** Honours `prefers-reduced-motion`: forces motion blur and anime speed-lines to `0`. */
  readonly reducedMotion?: boolean
  /** Camera cut guard: forces motion blur to `0` on cut frames so camera cuts never smear. */
  readonly cameraCut?: boolean
  /** Optional halo-free Depth of Field + bright-lamp anamorphic bokeh settings. */
  readonly dof?: DofSettings | null
  /** Multiplier on theme ink outline opacity (`0..2`, default `1`). */
  readonly inkScale?: number
  /** Exposure offset in EV stops (`-3..+3`, default `0`). */
  readonly exposureEv?: number
  /** Albedo-preserving bloom extraction when `surfaceAux` is available (default `true`). */
  readonly albedoPreserveBloom?: boolean
  /** Optional cinema widescreen letterbox aspect ratio (`0` = off, e.g. `2.39`). */
  readonly letterbox?: number
  /** Optional time in seconds for subtle speed-line animation (stays deterministic when frozen). */
  readonly time?: number
  /** Whether the world's street lamps stand on the procedural city's lamp lattice (Retrowave lights the road under them). */
  readonly cityLamps?: boolean
}

/** Returns whether any McGuire motion-blur pass should run for this `look` input. */
export function isMotionBlurActive(look: GlowLookInput | null | undefined): boolean {
  if (!look) return false
  if (look.reducedMotion || look.cameraCut) return false
  if ((look.motionBlur ?? 0) <= 0.001) return false
  return Boolean(look.buffers?.velocity && look.buffers?.depth)
}

/** Returns whether the halo-free DoF + anamorphic bokeh pass should run for this `look` input. */
export function isDofActive(look: GlowLookInput | null | undefined): boolean {
  if (!look?.dof?.enabled) return false
  if (look.dof.aperture <= 0.01) return false
  return Boolean(look.buffers?.depth)
}

/** Returns whether `glow.ts` should use the stylised `lastLook` composite pass instead of plain `last`. */
export function isLookCompositeActive(look: GlowLookInput | null | undefined): boolean {
  if (!look) return false
  const theme = getLookTheme(look.theme)
  if (theme.mode !== 0) return true
  if (Math.abs(look.exposureEv ?? 0) > 1e-4) return true
  if ((look.letterbox ?? 0) > 0.1) return true
  return false
}

// ── Uniform packing constants & helpers ──────────────────────────────────────────────────────────────────────────────

/** Tile width/height K in pixels for McGuire 2012 velocity-tile motion blur (`16x16` workgroup reduction). */
export const MOTION_TILE_K = 16
export const LOOK_UNIFORM_FLOATS = 56 // 14 vec4f = 224 bytes
export const LOOK_UNIFORM_BYTES = LOOK_UNIFORM_FLOATS * 4
export const MOTION_UNIFORM_FLOATS = 60 // 15 vec4f = 240 bytes (includes tracked hero chassis mask + 4 wheel exclusions, #1567)
export const MOTION_UNIFORM_BYTES = MOTION_UNIFORM_FLOATS * 4
export const DOF_UNIFORM_FLOATS = 20 // 5 vec4f = 80 bytes
export const DOF_UNIFORM_BYTES = DOF_UNIFORM_FLOATS * 4

/** Packs `MotionU` (15 `vec4f`, zero allocations) with camera-relative f64->f32 tracked hero chassis OBB & wheel exclusions (#1567). */
export function packMotionUniforms(
  out: Float32Array,
  srcW: number,
  srcH: number,
  auxW: number,
  auxH: number,
  activeTileW: number,
  activeTileH: number,
  strength: number,
  maxPx: number,
  srcUvMaxX: number,
  srcUvMaxY: number,
  time: number,
  view: View | null | undefined,
  aspect: number,
  heroMask: HeroChassisMask | null | undefined,
): void {
  out[0] = srcW; out[1] = srcH; out[2] = auxW; out[3] = auxH
  out[4] = activeTileW; out[5] = activeTileH; out[6] = strength; out[7] = maxPx
  out[8] = srcUvMaxX; out[9] = srcUvMaxY; out[10] = 1 / Math.max(1, srcW); out[11] = 1 / Math.max(1, srcH)
  out[12] = 6.0; out[13] = time; out[14] = 0; out[15] = 0
  if (view && heroMask) {
    const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : srcW / Math.max(1, srcH)
    const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
    out[16] = view.right[0]; out[17] = view.right[1]; out[18] = view.right[2]; out[19] = view.tanHalf * safeAspect
    out[20] = view.up[0]; out[21] = view.up[1]; out[22] = view.up[2]; out[23] = view.tanHalf
    out[24] = view.forward[0]; out[25] = view.forward[1]; out[26] = view.forward[2]; out[27] = 1.0
    out[28] = heroMask.center[0] - ex
    out[29] = heroMask.center[1] - ey
    out[30] = heroMask.center[2] - ez
    out[31] = heroMask.margin ?? 1.2
    out[32] = heroMask.right[0]; out[33] = heroMask.right[1]; out[34] = heroMask.right[2]; out[35] = Math.max(0.5, heroMask.halfExtents[0])
    out[36] = heroMask.up[0]; out[37] = heroMask.up[1]; out[38] = heroMask.up[2]; out[39] = Math.max(0.5, heroMask.halfExtents[1])
    out[40] = heroMask.forward[0]; out[41] = heroMask.forward[1]; out[42] = heroMask.forward[2]; out[43] = Math.max(0.5, heroMask.halfExtents[2])
    const wheels = heroMask.wheels
    for (let i = 0; i < 4; i++) {
      const base = 44 + i * 4
      const w = wheels && i < wheels.length ? wheels[i] : null
      if (w && w[3] > 0) {
        out[base] = w[0] - ex
        out[base + 1] = w[1] - ey
        out[base + 2] = w[2] - ez
        out[base + 3] = w[3] * w[3]
      } else {
        out[base] = 0; out[base + 1] = 0; out[base + 2] = 0; out[base + 3] = 0
      }
    }
  } else {
    for (let i = 16; i < MOTION_UNIFORM_FLOATS; i++) out[i] = 0
  }
}

/** Packs the `LookU` uniform buffer (14 `vec4f`, zero allocations). */
export function packLookUniforms(
  out: Float32Array,
  look: GlowLookInput,
  srcW: number,
  srcH: number,
  auxW: number,
  auxH: number,
  hasVis: boolean,
  hasSurfAux: boolean,
  hasVel: boolean,
  hasDepth: boolean,
  time: number,
): void {
  const spec = getLookTheme(look.theme)
  const inkScale = Math.max(0, Math.min(2, look.inkScale ?? 1))
  const reduced = Boolean(look.reducedMotion)
  const speedLines = reduced ? 0 : spec.speedLines
  const exposureMul = Math.pow(2, Math.max(-3, Math.min(3, look.exposureEv ?? 0)))
  const aspect = (look.aspect && look.aspect > 0 ? look.aspect : srcW / Math.max(1, srcH))
  const view = look.view ?? null
  const anchor = look.worldAnchor ?? [0, 0, 0]

  // 0: srcSize.xy, auxSize.xy
  out[0] = srcW
  out[1] = srcH
  out[2] = auxW
  out[3] = auxH
  // 1: mode, celSteps, celSoftness, inkStrength
  out[4] = spec.mode
  out[5] = spec.celSteps
  out[6] = spec.celSoftness
  out[7] = spec.inkStrength * inkScale
  // 2: inkColor.rgb, inkBright (1 = bright technical ink, 0 = dark ink)
  out[8] = spec.inkColor[0]
  out[9] = spec.inkColor[1]
  out[10] = spec.inkColor[2]
  out[11] = spec.inkBright ? 1 : 0
  // 3: halftoneStrength, paperGrain, speedLines, pixelGrid
  out[12] = spec.halftoneStrength
  out[13] = spec.paperGrain
  out[14] = speedLines
  out[15] = spec.pixelGrid
  // 4: shadowTint.rgb, saturation
  out[16] = spec.shadowTint[0]
  out[17] = spec.shadowTint[1]
  out[18] = spec.shadowTint[2]
  out[19] = spec.saturation
  // 5: highlightTint.rgb, contrast
  out[20] = spec.highlightTint[0]
  out[21] = spec.highlightTint[1]
  out[22] = spec.highlightTint[2]
  out[23] = spec.contrast
  // 6: flags: hasVis, hasSurfAux, hasVel, hasDepth
  out[24] = hasVis ? 1 : 0
  out[25] = hasSurfAux ? 1 : 0
  out[26] = hasVel ? 1 : 0
  out[27] = hasDepth ? 1 : 0
  // 7: time, exposureMul, letterbox, hasView
  out[28] = time
  out[29] = exposureMul
  out[30] = Math.max(0, look.letterbox ?? 0)
  out[31] = view ? 1 : 0
  // 8: camF.xyz, tanHalf
  if (view) {
    out[32] = view.forward[0]
    out[33] = view.forward[1]
    out[34] = view.forward[2]
    out[35] = view.tanHalf
    // 9: camR.xyz, aspect
    out[36] = view.right[0]
    out[37] = view.right[1]
    out[38] = view.right[2]
    out[39] = aspect
    // 10: camU.xyz, 0
    out[40] = view.up[0]
    out[41] = view.up[1]
    out[42] = view.up[2]
    out[43] = 0
    // 11: wrapped world eye (mod 2048 in f64 on CPU so SF coordinates keep crisp f32 phase)
    const wrap2048 = (v: number) => {
      const m = ((v % 2048) + 2048) % 2048
      return m >= 1024 ? m - 2048 : m
    }
    out[44] = wrap2048(view.eye[0] + anchor[0])
    out[45] = wrap2048(view.eye[1] + anchor[1])
    out[46] = wrap2048(view.eye[2] + anchor[2])
    out[47] = 0
  } else {
    out[32] = 0; out[33] = 0; out[34] = -1; out[35] = 0.7
    out[36] = 1; out[37] = 0; out[38] = 0; out[39] = aspect
    out[40] = 0; out[41] = 1; out[42] = 0; out[43] = 0
    out[44] = anchor[0]; out[45] = anchor[1]; out[46] = anchor[2]; out[47] = 0
  }
  // 12..13: reserved (albedoPreserveBloom flag in [48])
  out[48] = look.albedoPreserveBloom === false ? 0 : 1
  out[49] = reduced ? 1 : 0
  out[50] = 0
  out[51] = 0
  // 13: the eye's phase in the city's 1280 x 800 lamp lattice (f64 on CPU), and whether that lattice holds
  out[52] = view ? ((view.eye[0] % 1280) + 1280) % 1280 : 0
  out[53] = view ? ((view.eye[2] % 800) + 800) % 800 : 0
  out[54] = view && look.cityLamps ? 1 : 0
  out[55] = 0
}

// ── Shared Depth + Surface Helpers for Look, Motion Blur & DoF WGSL ──────────────────────────────────────────────────

const DEPTH_HELPERS_WGSL = /* wgsl */ `
const LOOK_NEAR = ${NEAR.toFixed(1)};
const LOOK_FAR = ${FAR.toFixed(1)};

fn lookLinearDepth(d: f32) -> f32 {
  if (d <= 1e-7) { return LOOK_FAR; }
  return min(LOOK_NEAR / d, LOOK_FAR);
}

fn lookCleanRgb(c: vec3f) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(65000.0), nonNeg, nonNeg <= vec3f(65000.0));
}

fn lookIsMarched(dScene: f32, dMarch: f32, hasDepth: bool) -> bool {
  var ok = dMarch > 1e-7;
  if (ok && hasDepth) {
    ok = abs(dScene - dMarch) <= max(2e-5, dMarch * 1e-3);
  }
  return ok;
}
`

// ── 1. Surface-Locked Stylised Look Fragment Shader (extends glow.ts HEAD + TONE) ────────────────────────────────────

export const LOOK_FRAG_WGSL = /* wgsl */ `
${DEPTH_HELPERS_WGSL}
${VIS_SURF_TAG_WGSL}

struct LookU {
  // xy: srcSize (output pixels), zw: auxSize (active renderSize inside aux buffers)
  sizes: vec4f,
  // x: mode (0..6), y: celSteps, z: celSoftness, w: inkStrength
  style0: vec4f,
  // rgb: inkColor, a: inkBright (1 = bright technical ink, 0 = dark ink)
  inkCol: vec4f,
  // x: halftoneStrength, y: paperGrain, z: speedLines, w: pixelGrid
  style1: vec4f,
  // rgb: shadowTint, a: saturation
  shadowSat: vec4f,
  // rgb: highlightTint, a: contrast
  hiCon: vec4f,
  // x: hasVis, y: hasSurfAux, z: hasVel, w: hasDepth
  flags: vec4f,
  // x: time, y: exposureMul, z: letterbox, w: hasView
  misc: vec4f,
  camF: vec4f,
  camR: vec4f,
  camU: vec4f,
  eyeWrap: vec4f,
  extra0: vec4f,
  extra1: vec4f,
}

@group(1) @binding(0) var<uniform> lk: LookU;
@group(1) @binding(1) var vis0Tex: texture_2d<u32>;
@group(1) @binding(2) var vis1Tex: texture_2d<f32>;
@group(1) @binding(3) var surfAuxTex: texture_2d<f32>;
@group(1) @binding(4) var velTex: texture_2d<f32>;
@group(1) @binding(5) var depthTex: texture_depth_2d;

fn lkHash2(p: vec2f) -> f32 {
  let q = fract(p * vec2f(123.34, 456.21));
  let d = dot(q, q + 45.32);
  return fract((q.x + q.y) * d);
}

fn lkNoise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u2 = f * f * (3.0 - 2.0 * f);
  let a = lkHash2(i);
  let b = lkHash2(i + vec2f(1.0, 0.0));
  let c = lkHash2(i + vec2f(0.0, 1.0));
  let d = lkHash2(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u2.x), mix(c, d, u2.x), u2.y);
}

// 4x4 Bayer ordered dithering threshold in [-0.5, 0.5] (branch-free, zero local var arrays for Metal).
fn bayer4x4(p: vec2i) -> f32 {
  let x = u32(p.x) & 3u;
  let y = u32(p.y) & 3u;
  let b0 = (((x & 1u) ^ (y & 1u)) << 1u) | (y & 1u);
  let b1 = ((((x >> 1u) & 1u) ^ ((y >> 1u) & 1u)) << 1u) | ((y >> 1u) & 1u);
  let v = (b0 << 2u) | b1;
  return (f32(v) + 0.5) / 16.0 - 0.5;
}

// Smooth cel quantization operating strictly on scalar illumination (never albedo).
fn celQuantizeLuma(lum: f32, steps: f32, softness: f32) -> f32 {
  var outLum = lum;
  if (steps >= 1.5) {
    // Compress HDR lighting into perceptual [0, 1) before stepping so sunlit & shadow bands both read cleanly.
    let comp = lum / (1.0 + lum);
    let scaled = comp * steps;
    let band = floor(scaled);
    let frac = scaled - band;
    let s = clamp(softness, 0.01, 0.45);
    let smoothFrac = smoothstep(0.5 - s, 0.5 + s, frac);
    let qComp = clamp((band + smoothFrac + 0.15) / (steps + 0.15), 0.01, 0.985);
    outLum = qComp / max(1.0 - qComp, 0.015);
  }
  return outLum;
}

fn lookRay(uv: vec2f) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0);
  return normalize(
    lk.camF.xyz +
    lk.camR.xyz * (ndc.x * lk.camF.w * lk.camR.w) +
    lk.camU.xyz * (ndc.y * lk.camF.w)
  );
}

// Retrowave's smooth road: a voxel street climbs in 10 cm risers, and a line painted on the steps jogs sideways at
// each one. Fit y = a + b x + c z by least squares through asphalt hits on two world-locked rings around this hit,
// then move along the eye ray onto that plane. xyz: the plane's normal, w: eye distance to it along the ray.
fn retroRoadFit(uv: vec2f, hitT: f32, auxSize: vec2f, auxMax: vec2i) -> vec4f {
  let rd = lookRay(uv);
  let c = rd * hitT;
  // Weighted sums for the normal equations: s.x = 1, s.y = x, s.z = z; m = xx, zz, xz; r = y, xy, zy.
  // The hit itself is left out: it sits on one step, and weighing it would pull the plane back onto that step.
  var s = vec3f(0.0);
  var m = vec3f(0.0);
  var r = vec3f(0.0);
  for (var k = 0; k < 24; k++) {
    // A golden-angle spiral, 1.6 to 9 m out, so samples fall at every phase of the treads they cross.
    let ang = f32(k) * 2.3999632;
    let q = c + vec3f(cos(ang), 0.0, sin(ang)) * (16.0 + 74.0 * sqrt((f32(k) + 0.5) / 24.0));
    let f = dot(q, lk.camF.xyz);
    if (f <= 2.0) { continue; }
    let quv = 0.5 + vec2f(dot(q, lk.camR.xyz) / lk.camR.w, -dot(q, lk.camU.xyz)) / (2.0 * lk.camF.w * f);
    // Off the frame's edge, take the nearest edge pixel's hit instead: still a true road point, and it keeps
    // the samples from all lying on one side of a hit near the bottom of the frame.
    let px = clamp(vec2i(floor(quv * auxSize)), vec2i(0), auxMax);
    let t = textureLoad(vis1Tex, px, 0).x;
    if ((textureLoad(vis0Tex, px, 0).w & 15u) != 6u || t <= 0.0 || t >= 50000.0) { continue; }
    let h = lookRay((vec2f(px) + 0.5) / auxSize) * t - c;
    if (abs(h.y) > 30.0 || dot(h.xz, h.xz) > 90.0 * 90.0) { continue; }
    // Taper with distance so a sample crossing a riser nudges the plane rather than jolting it.
    let w = 1.0 - dot(h.xz, h.xz) / (90.0 * 90.0);
    s += w * vec3f(1.0, h.x, h.z);
    m += w * vec3f(h.x * h.x, h.z * h.z, h.x * h.z);
    r += w * h.y * vec3f(1.0, h.x, h.z);
  }
  // Solve [s.x s.y s.z; s.y m.x m.z; s.z m.z m.y] (a b c) = r by Cramer; a flat plane through the mean if degenerate.
  let det = s.x * (m.x * m.y - m.z * m.z) - s.y * (s.y * m.y - m.z * s.z) + s.z * (s.y * m.z - m.x * s.z);
  var a = r.x / max(s.x, 1.0e-3);
  var slope = vec2f(0.0);
  if (s.x > 4.0 && abs(det) > 1.0e-3 * s.x * s.x * s.x * 400.0) {
    a = (r.x * (m.x * m.y - m.z * m.z) - s.y * (r.y * m.y - m.z * r.z) + s.z * (r.y * m.z - m.x * r.z)) / det;
    slope = vec2f(
      s.x * (r.y * m.y - m.z * r.z) - r.x * (s.y * m.y - m.z * s.z) + s.z * (s.y * r.z - r.y * s.z),
      s.x * (m.x * r.z - r.y * m.z) - s.y * (s.y * r.z - r.y * s.z) + r.x * (s.y * m.z - m.x * s.z)) / det;
    slope = clamp(slope, vec2f(-0.35), vec2f(0.35));
  }
  a = clamp(a, -8.0, 8.0);
  let denom = rd.y - slope.x * rd.x - slope.y * rd.z;
  let dt = select(0.0, clamp(a / denom, -300.0, 300.0), abs(denom) > 0.004 && s.x > 2.0);
  return vec4f(normalize(vec3f(-slope.x, 1.0, -slope.y)), max(hitT + dt, 1.0));
}

// The procedural city's lamp heads in each 1280 x 800 block, fine cells (core city.rs stamp_lamp; the march's
// own pools read the same nine places). Each head hangs about 69 cells over the kerb it stands on.
fn retroCityLamp(k: i32) -> vec2f {
  return array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
}

// Light from the city's street lamps on wet asphalt at eye-relative point p with normal n: a diffuse pool under
// each head (downward luminaire, inverse square from its real height) and the head's mirror image stretched along
// the view into a streak by rough water. x: pool, y: streak, both in units of the pool straight under a lamp.
fn retroLampLight(p: vec3f, n: vec3f, rd: vec3f) -> vec2f {
  let at = lk.extra1.xy + p.xz;
  let back = reflect(rd, n);
  let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
  var pool = 0.0;
  var streak = 0.0;
  for (var k = 0; k < 9; k++) {
    var to = retroCityLamp(k) - at;
    to -= round(to / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
    let d2 = dot(to, to);
    if (d2 > 520.0 * 520.0) { continue; }
    // Height over this point of the smooth road: the head's 69 cells plus the climb of the road toward it.
    let rise = 69.0 - (n.x * to.x + n.z * to.y) / max(n.y, 0.5);
    let L = vec3f(to.x, rise, to.y);
    let dist = length(L);
    let l = L / dist;
    let ndl = max(dot(n, l), 0.0);
    // A shaded head throws most of its light down: cos^2 from straight below, inverse square, unit right under it.
    let down = rise / dist;
    pool += ndl * down * down * (69.0 * 69.0) / (dist * dist);
    // Mirror direction off by \`off\`: tight across the view, long along it, as rain-dark asphalt draws a lamp.
    let off = back - l;
    let across = dot(off.xz, side);
    let along2 = max(dot(off, off) - across * across, 0.0);
    streak += exp(-across * across * 900.0 - along2 * 5.0) / (1.0 + d2 / (260.0 * 260.0));
  }
  return vec2f(pool, streak);
}

// The ring plane intersects the sphere. Its nearer arc crosses the lit face and
// its farther arc disappears behind the planet. Coordinates are angular, so
// both remain at the same bearing through camera turns and photo captures.
fn retroPlanet(sky: vec3f, ray: vec3f, pixelAngle: f32) -> vec3f {
  let bearing = normalize(vec3f(-0.32, 0.51, 1.0));
  let east = normalize(cross(vec3f(0.0, 1.0, 0.0), bearing));
  let north = cross(bearing, east);
  var col = sky;
  if (dot(ray, bearing) > 0.70) {
    let p = vec2f(dot(ray, east), dot(ray, north)) / 0.27;
    let radius = length(p);
    let aa = max(pixelAngle / 0.27, 0.002);
    let normal = vec3f(p, sqrt(max(0.0, 1.0 - dot(p, p))));
    let light = smoothstep(-0.18, 0.82, dot(normal, normalize(vec3f(-0.86, 0.4, 0.12))));
    let latitude = p.y + 0.22 * p.x + 0.08 * normal.z;
    let bands = 0.5 + 0.5 * sin(18.0 * latitude + 2.4 * sin(4.0 * p.x + latitude));
    let wisps = lkNoise2(vec2f(p.x * 12.0, latitude * 54.0));
    let surface = mix(vec3f(0.045, 0.028, 0.095), mix(vec3f(0.25, 0.13, 0.39), vec3f(0.54, 0.36, 0.68), bands * 0.8 + wisps * 0.2), light);
    let limb = exp(-18.0 * abs(radius - 1.0)) * light;
    col = mix(col, surface, 1.0 - smoothstep(1.0 - aa, 1.0 + aa, radius));
    col += vec3f(0.44, 0.28, 0.55) * limb;
    let ringPlane = vec2f(0.96 * p.x + 0.28 * p.y, -0.28 * p.x + 0.96 * p.y);
    let ringR = length(vec2f(ringPlane.x, ringPlane.y / 0.22));
    let ringAA = aa / 0.22;
    let ring = smoothstep(1.24 - ringAA, 1.29 + ringAA, ringR) * (1.0 - smoothstep(1.72 - ringAA, 1.75 + ringAA, ringR));
    let visible = select(smoothstep(1.0 - aa, 1.0 + aa, radius), 1.0, ringPlane.y < 0.0);
    let division = smoothstep(0.015, 0.04 + ringAA, abs(ringR - 1.53));
    col = mix(col, vec3f(0.52, 0.38, 0.68), ring * visible * (0.12 + 0.50 * division));
  }
  return col;
}

// Angular coordinates keep the sunset at a fixed bearing as the player looks around.
fn retrowaveSky(ray: vec3f, pixelAngle: f32) -> vec3f {
  let sun = normalize(vec3f(0.27, 0.18, -1.0));
  let radius = 0.105;
  let r = length(ray - sun) / radius;
  let h = (ray.y - sun.y) / radius;
  let aa = clamp(pixelAngle / radius, 0.002, 0.16);
  let disc = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  let slot = abs(fract(h * 4.6 + 0.5) - 0.5);
  let cut = (1.0 - smoothstep(0.02, 0.15, h)) *
    (1.0 - smoothstep(0.05 - aa, 0.05 + aa + 0.14 * max(-h, 0.0), slot));
  let horizon = exp(-7.0 * abs(ray.y));
  let dusk = smoothstep(-0.25, 0.98, dot(ray, sun));
  let horizonColor = mix(vec3f(0.22, 0.115, 0.37), vec3f(0.94, 0.28, 0.43), dusk);
  let skyUv = ray.xz / max(1.0 + ray.y, 0.5);
  let stars = skyUv * 78.0;
  let seed = lkHash2(floor(stars));
  let offset = vec2f(fract(seed * 73.0), fract(seed * 139.0)) * 0.6 + 0.2;
  let dist = length(fract(stars) - offset);
  let width = clamp(pixelAngle * 45.0, 0.07, 0.17);
  let star = exp(-2.0 * dist * dist / (width * width)) * min(1.0, 0.012 / (width * width)) *
    smoothstep(0.84, 0.99, seed) * smoothstep(0.035, 0.28, ray.y);
  var sky = mix(vec3f(0.028, 0.023, 0.098), horizonColor, horizon);
  sky += vec3f(0.63, 0.25, 0.10) * exp(-0.58 * r * r) + star * vec3f(0.64, 0.76, 1.0);
  sky = retroPlanet(sky, ray, pixelAngle);
  let ember = mix(vec3f(1.0, 0.19, 0.34), vec3f(1.0, 0.90, 0.52), smoothstep(-0.9, 0.75, h));
  sky = mix(sky, ember, disc * (1.0 - cut));

  // Two distant ridge lines share a continuous profile across the yaw seam.
  let farY = 0.03 + 0.055 * lkNoise2(ray.xz * 7.0) + 0.019 * lkNoise2(ray.xz * 28.0);
  let nearY = 0.004 + 0.042 * lkNoise2(ray.xz * 12.0 + 19.0);
  sky = mix(mix(vec3f(0.15, 0.085, 0.23), vec3f(0.39, 0.15, 0.29), dusk), sky, smoothstep(farY - pixelAngle, farY + pixelAngle, ray.y));
  return mix(vec3f(0.072, 0.049, 0.14), sky, smoothstep(nearY - pixelAngle, nearY + pixelAngle, ray.y));
}

// Computes 3D surface-locked 2D tangent coordinates from vis0 voxel coordinates (and optional ray-hit point)
// so halftone dots, watercolor paper grain, and blueprint grids stick rigidly to 3D buildings.
fn surfaceTangentCoord(v0: vec4u, hitT: f32, uv: vec2f, hasView: bool) -> vec2f {
  let face = (v0.w >> 20u) & 7u;
  let level = min((v0.w >> 16u) & 15u, 6u);
  let cellScale = f32(1u << level);
  let cell = vec3f(bitcast<vec3i>(v0.xyz)) * cellScale;
  var p3 = cell;
  if (hasView && hitT > 0.0 && hitT < 50000.0) {
    let rd = lookRay(uv);
    p3 = lk.eyeWrap.xyz + rd * hitT;
  }
  // Wrap modulo 2048 so f32 lattice precision never degrades in San Francisco coordinates.
  let pw = p3 - floor(p3 / 2048.0) * 2048.0;
  var st = pw.xy;
  if (face == 1u || face == 2u) {
    st = pw.zy;
  } else if (face == 3u || face == 4u) {
    st = pw.xz;
  }
  return st;
}

// Reads visSurfTag and linear depth at an aux texel (single-exit).
struct SurfSample {
  tag: u32,
  marched: bool,
  z: f32,
}

fn loadSurfSample(px: vec2i, auxMax: vec2i, hasVis: bool, hasDepth: bool) -> SurfSample {
  let q = clamp(px, vec2i(0), auxMax);
  var res = SurfSample(0u, false, 1.0e6);
  if (hasVis) {
    let v0 = textureLoad(vis0Tex, q, 0);
    let v1 = textureLoad(vis1Tex, q, 0);
    let dScene = select(v1.w, textureLoad(depthTex, q, 0), hasDepth);
    let marched = lookIsMarched(dScene, v1.w, hasDepth);
    res.marched = marched;
    res.tag = visSurfTag(v0, marched);
    res.z = select(1.0e6, lookLinearDepth(dScene), marched);
  } else if (hasDepth) {
    let dScene = textureLoad(depthTex, q, 0);
    res.marched = dScene > 1e-7;
    res.z = lookLinearDepth(dScene);
  }
  return res;
}

// Strict 1-px architectural ink edge detector on visSurfTag plane/face discontinuities.
// Draws strictly on the foreground/solid side (with R/D tie-breaker on equal-depth 90-degree corners)
// so flat brick/signage interiors produce 0.0 ink and every plane edge is exactly 1 px wide.
fn planeInkEdge(auxPx: vec2i, auxMax: vec2i, center: SurfSample, hasVis: bool, hasDepth: bool) -> f32 {
  var edge = 0.0;
  if (hasVis && center.marched && center.tag != 0u) {
    let sL = loadSurfSample(auxPx + vec2i(-1, 0), auxMax, hasVis, hasDepth);
    let sR = loadSurfSample(auxPx + vec2i( 1, 0), auxMax, hasVis, hasDepth);
    let sU = loadSurfSample(auxPx + vec2i( 0,-1), auxMax, hasVis, hasDepth);
    let sD = loadSurfSample(auxPx + vec2i( 0, 1), auxMax, hasVis, hasDepth);

    let zC = center.z;
    let zNearTol = zC * 0.992;
    let zEqTol = zC * 0.008 + 0.05;

    // Silhouette against sky/overlay OR closer foreground plane triggers strictly on this nearer solid pixel.
    let silL = (sL.tag != center.tag) && (!sL.marched || zNearTol < sL.z);
    let silR = (sR.tag != center.tag) && (!sR.marched || zNearTol < sR.z);
    let silU = (sU.tag != center.tag) && (!sU.marched || zNearTol < sU.z);
    let silD = (sD.tag != center.tag) && (!sD.marched || zNearTol < sD.z);

    // Same-depth 90-degree architectural corner: R/D forward tie-breaker keeps the stroke strictly 1 px wide.
    let corR = (sR.tag != center.tag) && sR.marched && (abs(zC - sR.z) <= zEqTol);
    let corD = (sD.tag != center.tag) && sD.marched && (abs(zC - sD.z) <= zEqTol);

    if (silL || silR || silU || silD || corR || corD) {
      // Gentle distance attenuation far out so distant skyline blocks don't clog into solid ink.
      let distFade = 1.0 - smoothstep(2200.0, 7500.0, zC);
      edge = max(distFade, 0.25);
    }
  }
  return edge;
}

@fragment fn lastLook(in: Out) -> @location(0) vec4f {
  let srcSize = max(lk.sizes.xy, vec2f(1.0));
  let auxSize = max(lk.sizes.zw, vec2f(1.0));
  let auxMaxI = vec2i(auxSize) - vec2i(1, 1);

  let mode = u32(lk.style0.x + 0.5);
  let celSteps = lk.style0.y;
  let celSoft = lk.style0.z;
  let inkStrength = lk.style0.w;
  let halftoneStr = lk.style1.x;
  let paperGrain = lk.style1.y;
  let speedLinesStr = lk.style1.z;
  let pixelGrid = lk.style1.w;

  let hasVis = lk.flags.x > 0.5;
  let hasSurfAux = lk.flags.y > 0.5;
  let hasVel = lk.flags.z > 0.5;
  let hasDepth = lk.flags.w > 0.5;
  let hasView = lk.misc.w > 0.5;

  // Optional cinema letterbox matte (e.g. 2.39 anamorphic widescreen in Photo Mode).
  let letterbox = lk.misc.z;
  var outUv = in.uv;
  var inBars = false;
  if (letterbox > 0.5) {
    let curAspect = srcSize.x / srcSize.y;
    if (letterbox > curAspect) {
      let activeFrac = curAspect / letterbox;
      let margin = (1.0 - activeFrac) * 0.5;
      if (outUv.y < margin || outUv.y > 1.0 - margin) {
        inBars = true;
      }
    }
  }

  // Retro 16-bit virtual pixel snapping (snaps both color and aux coords together so ink aligns to pixel blocks).
  var sampleUv = lensUv(outUv);
  if (pixelGrid > 1.0) {
    let gridPx = floor(sampleUv * srcSize / pixelGrid) * pixelGrid + pixelGrid * 0.5;
    sampleUv = clamp(gridPx / srcSize, vec2f(0.0005), vec2f(0.9995));
  }

  let srcLo = max(vec2f(0.0005), u.srcStep.zw * 0.5);
  let srcHi = max(srcLo, u.uvClamp);
  // The bloom picture keeps its own lower bound: the scene's half texel is too far in when the source shrinks.
  let sprLo = vec2f(0.0005);
  let sprHi = max(sprLo, u.spreadMax - vec2f(0.001));
  let picUv = clamp(sampleUv * u.uvMax, srcLo, srcHi);
  let focused = lensFocus(sampleUv, sampleScene(picUv, srcLo, srcHi));
  let rawC = lookCleanRgb(focused.rgb);

  let auxPx = clamp(vec2i(floor(sampleUv * auxSize)), vec2i(0), auxMaxI);
  let surfC = loadSurfSample(auxPx, auxMaxI, hasVis, hasDepth);

  var v0 = vec4u(0u);
  var v1 = vec4f(-1.0, -1.0, 0.0, 1.0);
  if (hasVis) {
    v0 = textureLoad(vis0Tex, auxPx, 0);
    v1 = textureLoad(vis1Tex, auxPx, 0);
  }
  var surfAux = vec4f(1.0, 1.0, 1.0, 0.0);
  if (hasSurfAux) {
    surfAux = textureLoad(surfAuxTex, auxPx, 0);
  }
  var vel = vec2f(0.0);
  if (hasVel) {
    let vRaw = textureLoad(velTex, auxPx, 0).xy;
    if (abs(vRaw.x) < 1.45 && abs(vRaw.y) < 1.45) {
      vel = vRaw;
    }
  }

  // Expose into working linear HDR space (applying optional Photo Mode EV offset).
  let exposure = u.extra.y * lk.misc.y;
  var exposed = rawC * exposure;

  // Compute world-locked 2D surface coordinate on marched geometry (falls back smoothly to sky UV).
  var surfCoord = sampleUv * 120.0;
  if (hasVis && surfC.marched) {
    // Project asphalt onto XZ on both the treads and the short risers of voxel hills.
    let asphalt = mode == 6u && (v0.w & 15u) == 6u;
    let plane = select(v0.w, (v0.w & ~(7u << 20u)) | (3u << 20u), asphalt);
    surfCoord = surfaceTangentCoord(vec4u(v0.xyz, plane), v1.x, sampleUv, hasView);
  }

  // Separated Albedo + Demodulated Lighting Stylisation:
  // Cel-quantize and tint ONLY the lighting channel (color / albedo) so brick, stucco, and signage albedo stays crisp!
  let useDemod = hasSurfAux && (!hasVis || surfC.marched);
  let albedo = select(vec3f(1.0), clamp(surfAux.rgb, vec3f(0.08), vec3f(1.0)), useDemod);
  let isLamp = surfAux.a >= 0.40;

  if (mode != 0u && celSteps >= 1.5 && (!hasVis || surfC.marched) && !isLamp) {
    let lighting = exposed / albedo;
    let lumL = max(luma(lighting), 1.0e-5);
    let lightHue = lighting / lumL;
    var qLum = celQuantizeLuma(lumL, celSteps, celSoft);

    // Band tone weight in [0, 1] for shadow/highlight artistic tinting.
    let bandT = clamp(qLum / (1.0 + qLum), 0.0, 1.0);
    let themeTint = mix(lk.shadowSat.rgb, lk.hiCon.rgb, smoothstep(0.18, 0.82, bandT));

    // World/velocity-locked comic halftone (Spider-Verse / Noir): dots locked to 3D surface tangent coordinates!
    if (halftoneStr > 0.001) {
      // 45-degree rotated Ben-Day dot lattice in 3D surface space (scale ~1.8 cells per dot, subtle velocity shear).
      let velShift = clamp(vel * auxSize * 0.04, vec2f(-0.35), vec2f(0.35));
      let st = (surfCoord * 0.42 + velShift);
      let rot = vec2f(st.x * 0.7071 - st.y * 0.7071, st.x * 0.7071 + st.y * 0.7071);
      let gv = fract(rot) - 0.5;
      let dotDist = length(gv);
      // Darker shadows get larger Ben-Day dots; sunlit surfaces stay clean.
      let shadowWeight = 1.0 - smoothstep(0.15, 0.62, bandT);
      let dotRadius = 0.44 * shadowWeight;
      let dotMask = 1.0 - smoothstep(dotRadius - 0.08, dotRadius + 0.08, dotDist);
      qLum *= mix(1.0, 0.56, dotMask * halftoneStr * shadowWeight);
    }

    // World-locked watercolor paper grain (Ghibli) or architectural measurement grid (Blueprint).
    if (paperGrain > 0.001) {
      if (mode == 4u) {
        // Blueprint: 3D world-locked 1 m (10-cell) major + 20 cm (2-cell) minor drafting grid on every surface.
        let maj = abs(fract(surfCoord * 0.1 + 0.5) - 0.5);
        let minG = abs(fract(surfCoord * 0.5 + 0.5) - 0.5);
        let majLine = 1.0 - smoothstep(0.025, 0.055, min(maj.x, maj.y));
        let minLine = 1.0 - smoothstep(0.045, 0.09, min(minG.x, minG.y));
        qLum += (majLine * 0.42 + minLine * 0.14) * paperGrain;
      } else {
        // Watercolor cold-press paper tooth anchored to 3D building coordinates (zero 2D screen slide!).
        let g0 = lkNoise2(surfCoord * 0.85);
        let g1 = lkNoise2(surfCoord * 2.35 + vec2f(17.3, 9.1));
        let tooth = (g0 * 0.65 + g1 * 0.35) - 0.5;
        qLum *= 1.0 + tooth * paperGrain * 0.36;
      }
    }

    if (mode == 4u) {
      // Blueprint cyanotype: map demodulated lighting + subtle albedo luminance into Prussian-to-cyan drafting tones.
      let albLum = clamp(luma(albedo), 0.2, 1.0);
      let bpVal = clamp((qLum * (0.65 + 0.35 * albLum)) / (1.0 + qLum * 0.7), 0.0, 1.0);
      exposed = mix(vec3f(0.03, 0.11, 0.32), vec3f(0.24, 0.64, 0.96), bpVal);
    } else {
      let styledLighting = lightHue * qLum * themeTint;
      exposed = styledLighting * albedo;
    }
  } else if (mode == 4u && hasVis && !surfC.marched) {
    // Blueprint sky: deep technical cyanotype backing with subtle drafting grid.
    let skyGrid = abs(fract(sampleUv * vec2f(24.0, 14.0) + 0.5) - 0.5);
    let gLine = 1.0 - smoothstep(0.015, 0.035, min(skyGrid.x, skyGrid.y));
    exposed = mix(vec3f(0.025, 0.085, 0.25), vec3f(0.10, 0.28, 0.56), gLine * 0.45);
  } else if (mode == 2u && hasVis && !surfC.marched && paperGrain > 0.001) {
    // Ghibli sky wash: gentle painterly warm lift + subtle sky paper texture.
    let skyTooth = lkNoise2(sampleUv * 42.0) - 0.5;
    exposed = exposed * vec3f(1.04, 1.03, 1.08) * (1.0 + skyTooth * paperGrain * 0.08);
  }

  // Add linear HDR bloom (albedo-preserving bloom buffer when surfaceAux was supplied).
  let bloom = lookCleanRgb(textureSampleLevel(spread, smooth_, clamp(sampleUv * u.spreadMax, sprLo, sprHi), 0.0).rgb);
  let bloomScale = select(u.strength, u.strength * 0.45, mode == 4u);
  exposed += bloom * bloomScale;

  // Lens vignette in linear space (gentle across themes so night corners never crush).
  let d = outUv - 0.5;
  let vigAmt = select(0.26, 0.14, mode == 4u);
  exposed *= max(0.0, 1.0 - dot(d, d) * vigAmt);

  // Tonemap linear HDR -> sRGB display space.
  var outCol = displayColor(exposed);

  let frontPane = mode == 6u && (v0.w & (1u << 24u)) != 0u && v1.y > 0.0 &&
    (!hasDepth || v1.y * dot(lookRay(sampleUv), lk.camF.xyz) <= lookLinearDepth(textureLoad(depthTex, auxPx, 0)) * 1.015);
  if (mode == 6u) {
    let value = clamp(luma(outCol), 0.0, 1.0);
    let warmth = smoothstep(-0.10, 0.18, outCol.r - outCol.b);
    let mid = mix(vec3f(0.12, 0.18, 0.38), vec3f(0.40, 0.18, 0.34), warmth);
    let high = mix(vec3f(0.47, 0.81, 0.94), vec3f(1.0, 0.66, 0.48), warmth);
    let shade = mix(vec3f(0.028, 0.023, 0.075), mid, smoothstep(0.015, 0.60, value));
    outCol = mix(shade, high, smoothstep(0.52, 1.0, value));
    let material = v0.w & 15u;
    let peak = max(rawC.r, max(rawC.g, rawC.b)) * exposure;
    let hot = smoothstep(0.85, 3.2, peak);
    // Keep brake lights red and headlights pale; diffuse facades keep their colour.
    let sourceHue = rawC / max(max(rawC.r, rawC.g), max(rawC.b, 0.001));
    outCol = mix(outCol, mix(sourceHue, vec3f(1.0), 0.13), hot * 0.90);
    if (surfC.tag != 0u && material == 13u) {
      outCol = mix(vec3f(0.048, 0.03, 0.11), vec3f(0.71, 0.18, 0.57), smoothstep(0.08, 0.91, value));
    }
    // A narrow filament and softer shoulder on a 64-cell street lattice.
    // Both axes fade independently before the lines crowd into a solid band.
    // On asphalt the lattice lives on the smooth road through the voxel steps, so a line keeps straight over risers.
    var grid = surfCoord / 64.0;
    var road = vec4f(0.0, 1.0, 0.0, -1.0);
    if (hasView && hasVis && surfC.marched && material == 6u && v1.x > 0.0 && v1.x < 50000.0) {
      road = retroRoadFit(sampleUv, v1.x, auxSize, auxMaxI);
      let rp = lk.eyeWrap.xyz + lookRay(sampleUv) * road.w;
      grid = (rp.xz - floor(rp.xz / 2048.0) * 2048.0) / 64.0;
    }
    let footprint = max(fwidth(grid), vec2f(0.001));

    let dist = abs(fract(grid + 0.5) - 0.5);
    let fade = 1.0 - smoothstep(vec2f(0.045), vec2f(0.18), footprint);
    let core = (1.0 - smoothstep(vec2f(0.002), vec2f(0.007) + footprint * 0.55, dist)) * fade;
    let spill = (1.0 - smoothstep(vec2f(0.005), vec2f(0.045) + footprint, dist)) * fade;
    if (hasVis && surfC.marched && material == 6u && !frontPane) {
      outCol *= vec3f(0.57, 0.50, 0.74);
      // Broken inlays leave asphalt visible between each pair of lights.
      let mark = 1.0 - smoothstep(vec2f(0.055), vec2f(0.12) + footprint.yx, abs(fract(grid.yx + 0.25) - 0.5));
      outCol += vec3f(0.09, 0.50, 0.59) * (core.x + spill.x * 0.48) * mark.x +
                vec3f(0.46, 0.07, 0.38) * (core.y + spill.y * 0.34) * mark.y;
      if (hasView) {
        // A grazing wet-road sheen samples the blurred incident light above
        // the horizon. Fade out at the screen boundaries before clamping UV.
        let ray = lookRay(sampleUv);
        let reflected = reflect(ray, vec3f(0.0, 1.0, 0.0));
        let forward = dot(reflected, lk.camF.xyz);
        let uv = 0.5 + vec2f(dot(reflected, lk.camR.xyz) / lk.camR.w, -dot(reflected, lk.camU.xyz)) /
          (2.0 * lk.camF.w * max(forward, 0.01));
        let edge = min(uv, 1.0 - uv);
        let weight = smoothstep(0.0, 0.09, min(edge.x, edge.y)) * smoothstep(0.05, 0.3, forward);
        let light = textureSampleLevel(spread, smooth_, clamp(uv * u.spreadMax, sprLo, sprHi), 0.0).rgb;
        let sheen = 0.22 * (1.0 - smoothstep(0.0, 0.7, abs(ray.y)));
        outCol += sheen * (vec3f(0.16, 0.11, 0.30) + weight * light / (1.0 + light));
      }
      // Match the procedural city boundary used when stamping and shading lamp heads.
      let cell = vec3f(bitcast<vec3i>(v0.xyz)) * f32(1u << ((v0.w >> 16u) & 15u));
      let blockCenter = (floor(cell.xz / vec2f(1280.0, 800.0)) + 0.5) * vec2f(1280.0, 800.0);
      if (lk.extra1.z > 0.5 && road.w > 0.0 && cell.y >= 0.0 && distance(blockCenter, vec2f(700.0, 4070.0)) < 35000.0) {
        // The city's lamps read lit in this look at any hour, so their pools and wet streaks are always drawn.
        let ray = lookRay(sampleUv);
        let lamp = retroLampLight(ray * road.w, road.xyz, ray);
        let pool = lamp.x / (1.0 + lamp.x);
        let streak = lamp.y / (1.0 + 0.6 * lamp.y);
        // The heads' warm sodium (march.ts pools) washed toward this look's rose, with a white-hot streak core.
        outCol += vec3f(0.62, 0.36, 0.42) * pool * 0.55 +
                  mix(vec3f(1.0, 0.50, 0.62), vec3f(1.0, 0.90, 0.80), smoothstep(0.4, 1.2, streak)) * streak * 0.85;
      }
    }
    if (frontPane || (surfC.marched && material == 11u)) {
      let face = select((v0.w >> 20u) & 7u, (u32(v1.z) >> 12u) & 7u, frontPane);
      let ray = lookRay(sampleUv);
      let facing = select(abs(ray.z), abs(ray.x), face == 1u || face == 2u);
      let sheen = mix(vec3f(0.075, 0.10, 0.19), vec3f(0.27, 0.17, 0.34), 1.0 - facing);
      outCol = mix(outCol, sheen, 0.42 * (1.0 - hot));
    }
    if (hasView && hasDepth && textureLoad(depthTex, auxPx, 0) <= 0.0 && !surfC.marched && v1.y <= 0.0) {
      outCol = retrowaveSky(lookRay(sampleUv), 2.0 * lk.camF.w / srcSize.y);
    }
  }

  // Film Noir: selective warm crimson/amber accent preservation over high-contrast monochrome.
  if (mode == 3u) {
    let mono = dot(outCol, vec3f(0.299, 0.587, 0.114));
    let redExcess = (outCol.r - max(outCol.g, outCol.b)) / max(outCol.r, 0.02);
    let warmKeep = smoothstep(0.28, 0.58, redExcess) * smoothstep(0.12, 0.35, outCol.r);
    let noirBase = vec3f(mono * 0.96, mono * 0.99, mono * 1.04);
    outCol = mix(noirBase, outCol * vec3f(1.18, 0.85, 0.80), warmKeep * 0.85);
  }

  // Theme saturation & contrast + hour grade.
  let sat = u.step.x * lk.shadowSat.w;
  outCol = mix(vec3f(dot(outCol, vec3f(0.3, 0.59, 0.11))), outCol, sat);
  let con = clamp(u.step.y + lk.hiCon.w, 0.0, 1.0);
  outCol = mix(outCol, outCol * outCol * (3.0 - 2.0 * outCol), con);

  // Retro 16-bit 4x4 Bayer ordered dithering + 5-bit-style palette quantization.
  if (mode == 5u && pixelGrid > 0.5) {
    let bPx = vec2i(floor(in.pos.xy / max(pixelGrid, 1.0)));
    let dith = bayer4x4(bPx) / 20.0;
    outCol = clamp(floor(clamp(outCol + dith, vec3f(0.0), vec3f(1.0)) * 20.0 + 0.5) / 20.0, vec3f(0.0), vec3f(1.0));
  }

  // Anime / Comic speed-lines aligned to velocityView (automatically 0 when reducedMotion is active).
  if (speedLinesStr > 0.001 && hasVel) {
    let velPx = vel * auxSize;
    let speed = length(velPx);
    if (speed > 1.5) {
      let dir = velPx / speed;
      let perp = vec2f(-dir.y, dir.x);
      let screenPx = in.pos.xy;
      let along = dot(screenPx, dir);
      let across = dot(screenPx, perp);
      let lane = floor(across * 0.28);
      let h = lkHash2(vec2f(lane, floor(lk.misc.x * 12.0) * 0.0 + 7.13));
      let laneWidth = abs(fract(across * 0.28) - 0.5);
      let dash = smoothstep(0.15, 0.45, fract(along * 0.018 + h * 9.0));
      let lineHit = step(0.68, h) * (1.0 - smoothstep(0.08, 0.22, laneWidth)) * dash;
      let speedGain = smoothstep(1.5, 10.0, speed) * speedLinesStr * 0.48;
      let edgeBoost = mix(0.45, 1.0, smoothstep(0.15, 0.65, length(d)));
      let lineColor = select(vec3f(0.96, 0.94, 0.98), vec3f(0.10, 0.08, 0.16), dot(outCol, vec3f(0.3, 0.59, 0.11)) > 0.65);
      outCol = mix(outCol, lineColor, clamp(lineHit * speedGain * edgeBoost, 0.0, 0.72));
    }
  }

  // Sample across the nearest horizontal and vertical texel boundaries. The tube
  // core is sized in output pixels, even when dynamic resolution coarsens visibility.
  if (mode == 6u && hasVis && surfC.tag != 0u && inkStrength > 0.0) {
    let material = v0.w & 15u;
    if (material >= 8u && material != 11u && material != 13u && !frontPane) {
      let sub = fract(sampleUv * auxSize) - 0.5;
      let x = loadSurfSample(auxPx + vec2i(select(-1, 1, sub.x > 0.0), 0), auxMaxI, true, hasDepth);
      let y = loadSurfSample(auxPx + vec2i(0, select(-1, 1, sub.y > 0.0)), auxMaxI, true, hasDepth);
      let gap = (0.5 - abs(sub)) * srcSize / auxSize;
      let rim = min(select(5.0, gap.x, x.tag != surfC.tag && x.z >= surfC.z * 0.992),
                    select(5.0, gap.y, y.tag != surfC.tag && y.z >= surfC.z * 0.992));
      let near = 1.0 - smoothstep(135.0, 850.0, surfC.z);
      let core = 1.0 - smoothstep(0.1, 0.85, rim);
      let glow = exp(-1.8 * rim * rim);
      let face = (v0.w >> 20u) & 7u;
      let tube = mix(lk.inkCol.rgb, vec3f(0.95, 0.25, 0.59), select(0.0, 0.82, face == 1u || face == 2u));
      let stroke = (glow * 0.25 + core * 0.50) * near * inkStrength;
      outCol = mix(outCol, tube, stroke);
    }
  }

  // 1-px architectural ink outlines strictly on visSurfTag plane/face discontinuities.
  if (mode != 6u && inkStrength > 0.001 && hasVis) {
    let edge = planeInkEdge(auxPx, auxMaxI, surfC, hasVis, hasDepth);
    if (edge > 0.001) {
      let k = clamp(edge * inkStrength, 0.0, 1.0);
      if (lk.inkCol.w > 0.5) {
        // Bright technical ink (Blueprint): crisp luminous drafting stroke.
        outCol = mix(outCol, lk.inkCol.rgb, k);
      } else {
        outCol = mix(outCol, lk.inkCol.rgb, k);
      }
    }
  }

  if (SCOPE) {
    // Generated skies and ink exist only here. Approximate their subpixel
    // channel shift from the final color gradient, without shading them twice.
    let edge = lensEdge(sampleUv);
    let offset = clamp((sampleUv - 0.5) * srcSize * (0.004 * edge), vec2f(-0.65), vec2f(0.65));
    let change = (dpdx(outCol.rb) * offset.x + dpdy(outCol.rb) * offset.y) * edge * (1.0 - 0.65 * focused.a);
    outCol = max(vec3f(0.0), outCol + vec3f(change.r, 0.0, -change.g)) * lensFalloff(edge);
  }

  // Realm tint, 8-bit triangular dither (skipped on Retro 16-bit palette quantization), folded rain, and cinema letterbox bars.
  let dither = select(dither8Bit(in.pos.xy), 0.0, mode == 5u && pixelGrid > 0.5);
  var finalRgb = clamp(outCol * u.tint.rgb + vec3f(dither) + rainStreak(in.uv), vec3f(0.0), vec3f(1.0));
  if (inBars) {
    finalRgb = vec3f(0.0);
  }
  return vec4f(finalRgb, 1.0);
}
`

// ── 2. Albedo-Preserving Bloom Extraction Fragment Shader (extends glow.ts HEAD) ─────────────────────────────────────

export const BRIGHT_ALBEDO_WGSL = /* wgsl */ `
${DEPTH_HELPERS_WGSL}

struct BrightAuxU {
  // xy: auxSize (active renderSize inside surfaceAux/vis), z: flags (bit 0 = hasVis, bit 1 = hasDepth), w: albedoPreserve
  info: vec4f,
}
@group(1) @binding(0) var<uniform> ba: BrightAuxU;
@group(1) @binding(1) var surfAuxTex: texture_2d<f32>;
@group(1) @binding(2) var vis1Tex: texture_2d<f32>;
@group(1) @binding(3) var depthTex: texture_depth_2d;

fn softBloomAlbedo(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  let soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  let rq = (soft * soft) / max(4.0 * knee, 1e-5);
  let contrib = max(rq, br - threshold) / max(br, 1e-5);
  return c * contrib;
}

// Albedo-preserving Karis-averaged 4-tap bloom extraction:
// Separates diffuse irradiance from matte surface albedo so brick/signage retains chroma without white-out glare,
// while bright lamps/emitters (surfaceAux.a >= 0.35 or sky) bloom with preserved hue saturation.
@fragment fn brightAlbedo(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = u.step * 0.5;
  let hi = max(lo, u.uvClamp);
  let exposure = u.extra.y;
  let nightMask = min(u.strength * 1.45, 1.0);
  // Lamps, emissives, glossy paint and sky bloom from a lower day threshold with a wider knee; matte surfaces keep the
  // old ones, judged by their light (#810, probe/gpu.ts). Night is unchanged for both.
  let threshold = mix(${BLOOM_DAY_OVER.toFixed(3)}, ${BLOOM_NIGHT_OVER.toFixed(3)}, nightMask);
  let knee = mix(${BLOOM_DAY_KNEE.toFixed(3)}, ${BLOOM_MATTE_KNEE.toFixed(3)}, nightMask);
  let matteThreshold = mix(${BLOOM_DAY_MATTE_OVER.toFixed(3)}, ${BLOOM_NIGHT_OVER.toFixed(3)}, nightMask);
  let matteKnee = ${BLOOM_MATTE_KNEE.toFixed(3)};
  let auxSize = max(ba.info.xy, vec2f(1.0));
  let auxMax = vec2i(auxSize) - vec2i(1, 1);
  let flags = u32(ba.info.z + 0.5);
  let hasVis = (flags & 1u) != 0u;
  let hasDepth = (flags & 2u) != 0u;
  let preserve = ba.info.w > 0.5;

  var sum = vec3f(0.0);
  var wSum = 0.0;
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * u.step * 2.0, lo, hi);
    let raw = lookCleanRgb(textureSampleLevel(picture, smooth_, suv, 0.0).rgb);
    let exposed = min(raw * exposure, vec3f(20.0));

    // Without the surface's albedo a lamp cannot be told from a wall: then the matte threshold holds for all.
    let peak = max(exposed.r, max(exposed.g, exposed.b));
    var rawBloom = softBloomAlbedo(exposed, select(matteThreshold, threshold, preserve), select(matteKnee, knee, preserve));
    // Most of a picture is too dark to bloom whatever it is made of (the paint's own colour is taken as 0.25 or more).
    if (preserve && peak > min(0.25 * (matteThreshold - matteKnee), threshold - knee)) {
      let normUv = clamp(suv / max(u.uvMax, vec2f(1e-5)), vec2f(0.0), vec2f(0.9995));
      let apx = clamp(vec2i(floor(normUv * auxSize)), vec2i(0), auxMax);
      let aux = textureLoad(surfAuxTex, apx, 0);
      let alb = clamp(aux.rgb, vec3f(0.25), vec3f(1.0));
      // Extract excess light from demodulated irradiance and re-tint with surface albedo.
      let matte = softBloomAlbedo(exposed / alb, matteThreshold, matteKnee) * alb;
      var isMatte = aux.a < 0.35;
      if (hasVis && isMatte && max(peak - threshold + knee, matte.r + matte.g + matte.b) > 0.0) {
        let dMarch = textureLoad(vis1Tex, apx, 0).w;
        let dScene = select(dMarch, textureLoad(depthTex, apx, 0), hasDepth);
        isMatte = lookIsMarched(dScene, dMarch, hasDepth);
      }
      if (isMatte) {
        rawBloom = matte;
      } else {
        // Hue-preserving chromatic bloom for bright emissives/lamps.
        let chroma = exposed / max(peak, 1e-5);
        let bPeak = max(rawBloom.r, max(rawBloom.g, rawBloom.b));
        rawBloom = mix(rawBloom, chroma * bPeak, 0.55);
      }
    }

    let b = rawBloom / (1.0 + luma(rawBloom) * 0.05);
    let w = 1.0 / (1.0 + luma(b) * 0.08);
    sum += b * w;
    wSum += w;
  }
  return vec4f(sum / max(wSum, 1e-5), 1.0);
}
`

// ── 3. True McGuire (2012) 2-Stage Velocity-Tile Per-Object Motion Blur Compute Shaders ──────────────────────────────

export const MOTION_BLUR_WGSL = /* wgsl */ `
${DEPTH_HELPERS_WGSL}

struct MotionU {
  // xy: srcSize (output pixels), zw: auxSize (velocity/depth active renderSize)
  sizes: vec4f,
  // xy: tileDims (ceil(srcSize / 16)), z: strength (0..1), w: maxBlurPx
  tileInfo: vec4f,
  // xy: srcUvMax (srcSize / srcAllocSize), zw: invSrcSize
  uvInfo: vec4f,
  // x: softZExtent (cells), y: time/frameSeed, z: pad, w: pad
  extra: vec4f,
  // Tracked hero vehicle chassis OBB & spinning-wheel exclusion spheres (#1567)
  // xyz: camRight, w: tanHalf * aspect
  camRight: vec4f,
  // xyz: camUp, w: tanHalf
  camUp: vec4f,
  // xyz: camFwd, w: heroMaskActive (0 or 1)
  camFwd: vec4f,
  // xyz: heroCenter - camEye (cells), w: margin (cells)
  heroCenterCam: vec4f,
  // xyz: heroRight, w: halfW
  heroRight: vec4f,
  // xyz: heroUp, w: halfH
  heroUp: vec4f,
  // xyz: heroFwd, w: halfL
  heroFwd: vec4f,
  // xyz: wheelCenter - camEye (cells), w: wheelRadiusSq (0 = unused)
  wheel0: vec4f,
  wheel1: vec4f,
  wheel2: vec4f,
  wheel3: vec4f,
}

@group(0) @binding(0) var<uniform> mu: MotionU;
@group(0) @binding(1) var velTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var tileMaxTex: texture_2d<f32>;
@group(0) @binding(4) var neighborMaxTex: texture_2d<f32>;
@group(0) @binding(5) var srcColorTex: texture_2d<f32>;
@group(0) @binding(6) var outStorage: texture_storage_2d<rgba16float, write>;

var<workgroup> sharedTileVel: array<vec2f, 64>;

fn loadLinearZ(srcPx: vec2i) -> f32 {
  let srcSize = max(mu.sizes.xy, vec2f(1.0));
  let auxSize = max(mu.sizes.zw, vec2f(1.0));
  let auxMax = vec2i(auxSize) - vec2i(1, 1);
  let uv = (vec2f(srcPx) + 0.5) / srcSize;
  let apx = clamp(vec2i(floor(uv * auxSize)), vec2i(0), auxMax);
  return lookLinearDepth(textureLoad(depthTex, apx, 0));
}

// Single-exit wheel-sphere check matching the 4 spinning wheels excluded from the hero chassis OBB (#1567).
fn isHeroWheel(pCam: vec3f) -> bool {
  let d0 = pCam - mu.wheel0.xyz;
  let d1 = pCam - mu.wheel1.xyz;
  let d2 = pCam - mu.wheel2.xyz;
  let d3 = pCam - mu.wheel3.xyz;
  return (mu.wheel0.w > 0.0 && dot(d0, d0) <= mu.wheel0.w)
    || (mu.wheel1.w > 0.0 && dot(d1, d1) <= mu.wheel1.w)
    || (mu.wheel2.w > 0.0 && dot(d2, d2) <= mu.wheel2.w)
    || (mu.wheel3.w > 0.0 && dot(d3, d3) <= mu.wheel3.w);
}

fn reconstructCamPos(srcPx: vec2i, linearZ: f32) -> vec3f {
  let srcSize = max(mu.sizes.xy, vec2f(1.0));
  let uv = (vec2f(srcPx) + 0.5) / srcSize;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let ray = mu.camFwd.xyz + mu.camRight.xyz * (ndc.x * mu.camRight.w) + mu.camUp.xyz * (ndc.y * mu.camUp.w);
  return ray * linearZ;
}

// Whether a depth can be the hero car's at all: most of a street is not, and pays one compare here.
fn nearHero(linearZ: f32) -> bool {
  let reach = mu.heroRight.w + mu.heroUp.w + mu.heroFwd.w + mu.heroCenterCam.w;
  return mu.camFwd.w > 0.5 && linearZ > 0.5 && abs(linearZ - dot(mu.heroCenterCam.xyz, mu.camFwd.xyz)) < reach;
}

// Single-exit OBB + 4-wheel exclusion check keeping the tracked hero car chassis crisp while wheels & world streak (#1567).
fn isHeroChassis(srcPx: vec2i, linearZ: f32) -> bool {
  var masked = false;
  if (nearHero(linearZ)) {
    let pCam = reconstructCamPos(srcPx, linearZ);
    let d = pCam - mu.heroCenterCam.xyz;
    let margin = mu.heroCenterCam.w;
    if (abs(dot(d, mu.heroRight.xyz)) <= mu.heroRight.w + margin
      && abs(dot(d, mu.heroUp.xyz)) <= mu.heroUp.w + margin
      && abs(dot(d, mu.heroFwd.xyz)) <= mu.heroFwd.w + margin) {
      masked = !isHeroWheel(pCam);
    }
  }
  return masked;
}

fn isHeroWheelPx(srcPx: vec2i, linearZ: f32) -> bool {
  var hit = false;
  if (nearHero(linearZ)) {
    hit = isHeroWheel(reconstructCamPos(srcPx, linearZ));
  }
  return hit;
}

fn loadVelPx(srcPx: vec2i) -> vec2f {
  let srcSize = max(mu.sizes.xy, vec2f(1.0));
  let auxSize = max(mu.sizes.zw, vec2f(1.0));
  let auxMax = vec2i(auxSize) - vec2i(1, 1);
  let uv = (vec2f(srcPx) + 0.5) / srcSize;
  let apx = clamp(vec2i(floor(uv * auxSize)), vec2i(0), auxMax);
  let raw = textureLoad(velTex, apx, 0).xy;
  var vPx = vec2f(0.0);
  // Reject sentinel (2, 2) and non-finite (NaN/Inf) velocity values so overlays/cuts never smear or poison tiles.
  if (abs(raw.x) < 1.45 && abs(raw.y) < 1.45) {
    let scaled = raw * srcSize * mu.tileInfo.z;
    let len = length(scaled);
    let maxR = max(mu.tileInfo.w, 1.0);
    if (len > 1e-4 && len < 1e6) {
      vPx = scaled * (min(len, maxR) / len);
    }
  }
  return vPx;
}

// Stage 1 (McGuire TileMax): the dominant velocity of a 16x16 tile, read at every second pixel both ways. Nothing that
// smears is one pixel wide, and stage 2 widens each tile by its neighbours anyway.
@compute @workgroup_size(8, 8)
fn cs_tile_max(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_index) lid: u32,
) {
  let srcMax = vec2i(mu.sizes.xy) - vec2i(1, 1);
  let px = vec2i(gid.xy) * 2 + vec2i(i32(gid.y & 1u), 0);
  var v = vec2f(0.0);
  if (px.x <= srcMax.x && px.y <= srcMax.y) {
    let z = loadLinearZ(px);
    if (!isHeroChassis(px, z)) {
      v = loadVelPx(px);
      // Cap spinning wheel tile velocity so dark tire rubber blurs inside the wheel arch without smearing halos onto surrounding road/sky.
      if (isHeroWheelPx(px, z)) {
        let vl = length(v);
        if (vl > 8.0) { v = v * (8.0 / vl); }
      }
    }
  }
  sharedTileVel[lid] = v;
  workgroupBarrier();

  var stride = 32u;
  loop {
    if (stride == 0u) { break; }
    if (lid < stride) {
      let a = sharedTileVel[lid];
      let b = sharedTileVel[lid + stride];
      if (dot(b, b) > dot(a, a)) {
        sharedTileVel[lid] = b;
      }
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  if (lid == 0u) {
    let tileMaxI = vec2i(mu.tileInfo.xy);
    let tpx = vec2i(wid.xy);
    if (tpx.x < tileMaxI.x && tpx.y < tileMaxI.y) {
      let best = sharedTileVel[0];
      textureStore(outStorage, tpx, vec4f(best.x, best.y, length(best), 1.0));
    }
  }
}

// Stage 2 (McGuire NeighborMax): 3x3 tile neighborhood dilation so moving silhouettes smear cleanly across tile borders.
@compute @workgroup_size(8, 8)
fn cs_neighbor_max(@builtin(global_invocation_id) gid: vec3u) {
  let tileDims = vec2i(mu.tileInfo.xy);
  let tpx = vec2i(gid.xy);
  if (tpx.x >= tileDims.x || tpx.y >= tileDims.y) { return; }

  let maxTile = tileDims - vec2i(1, 1);
  var best = vec2f(0.0);
  var bestLen2 = -1.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(tpx + vec2i(dx, dy), vec2i(0), maxTile);
      let v = textureLoad(tileMaxTex, q, 0).xy;
      let l2 = dot(v, v);
      if (l2 > bestLen2) {
        bestLen2 = l2;
        best = v;
      }
    }
  }
  textureStore(outStorage, tpx, vec4f(best.x, best.y, sqrt(max(bestLen2, 0.0)), 1.0));
}

fn softDepthCompare(za: f32, zb: f32, softExtent: f32) -> f32 {
  return clamp(1.0 - (za - zb) / max(softExtent, 0.1), 0.0, 1.0);
}

fn cone(dist: f32, speed: f32) -> f32 {
  return clamp(1.0 - dist / max(speed, 0.5), 0.0, 1.0);
}

fn cylinder(dist: f32, speed: f32) -> f32 {
  return 1.0 - smoothstep(0.95 * speed, 1.05 * speed + 0.5, dist);
}

fn igNoise(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

// Stage 3 (McGuire Soft Depth-Aware Directional Gather):
// Moving regions smear smoothly along velocityView; static pixels & static foregrounds stay bit-crisp.
@compute @workgroup_size(8, 8)
fn cs_motion_blur(@builtin(global_invocation_id) gid: vec3u) {
  let srcSizeI = vec2i(mu.sizes.xy);
  let px = vec2i(gid.xy);
  if (px.x >= srcSizeI.x || px.y >= srcSizeI.y) { return; }

  let srcMax = srcSizeI - vec2i(1, 1);
  let cX = lookCleanRgb(textureLoad(srcColorTex, px, 0).rgb);

  let zX = loadLinearZ(px);
  // Tracked hero car chassis stays 100% crisp: zero self-blur and zero background-tile bleed (#1567).
  if (isHeroChassis(px, zX)) {
    textureStore(outStorage, px, vec4f(cX, 1.0));
    return;
  }

  let tileDims = vec2i(mu.tileInfo.xy);
  let tpx = clamp(px / vec2i(${MOTION_TILE_K}, ${MOTION_TILE_K}), vec2i(0), tileDims - vec2i(1, 1));
  let vn = textureLoad(neighborMaxTex, tpx, 0).xy;
  let vnLen = length(vn);

  // Fast-path: zero blur in static tiles (leaves static pixels 100% untouched).
  if (vnLen < 0.5) {
    textureStore(outStorage, px, vec4f(cX, 1.0));
    return;
  }

  let xIsWheel = isHeroWheelPx(px, zX);
  var vX = loadVelPx(px);
  if (xIsWheel) {
    let xl = length(vX);
    if (xl > 8.0) { vX = vX * (8.0 / xl); }
  }
  let speedX = length(vX);
  let softExtent = max(mu.extra.x, zX * 0.06);

  // Center sample weight (McGuire 2012): large weight when static so static pixels stay sharp unless covered by foreground mover.
  let wCenter = 1.0 / max(speedX, 0.5);
  // Each sample is weighed down by its own brightness, so one chrome glint does not outvote the paint around it.
  let calmX = wCenter / (1.0 + max(cX.r, max(cX.g, cX.b)));
  var sum = cX * calmX;
  var wSum = calmX;

  // Taps stand under two pixels apart at any length, or a glint is drawn as a row of dots along its own streak (#2591).
  // That close they need only a slight shift from pixel to pixel: a whole step's worth drew a hatch on every hard edge.
  // A pixel moving with its tile needs one direction; only an edge between two movers spends every other tap on its own.
  let halfTaps = clamp(i32(ceil(max(vnLen, speedX) * 0.3)), 3, 9);
  let jitter = (igNoise(vec2f(px)) - 0.5) * 0.3;
  let invHalf = 1.0 / f32(halfTaps);
  let ownWay = speedX > 0.75 && dot(vn, vX) < 0.85 * vnLen * speedX;

  for (var i = -halfTaps; i <= halfTaps; i++) {
    if (i == 0) { continue; }
    let t = (f32(i) + jitter) * invHalf;
    // Sample along dominant tile velocity vn (or center velocity vX on alternating taps; wheels strictly self-blur along vX).
    let dirVec = select(vn, vX, xIsWheel || (ownWay && (i & 1) != 0));
    let yF = vec2f(px) + dirVec * (t * 0.5);
    let yPx = clamp(vec2i(round(yF)), vec2i(0), srcMax);
    let dist = length(vec2f(yPx - px));

    let zY = loadLinearZ(yPx);
    // Never bleed tracked hero car chassis paint onto fast-moving background asphalt/guardrails behind it.
    if (isHeroChassis(yPx, zY)) { continue; }
    let yIsWheel = isHeroWheelPx(yPx, zY);
    // Keep spinning wheel blur strictly inside the wheel silhouette so dark tire rubber never creates halos outside the car outline.
    if (xIsWheel != yIsWheel) { continue; }
    var vY = loadVelPx(yPx);
    if (yIsWheel) {
      let yl = length(vY);
      if (yl > 8.0) { vY = vY * (8.0 / yl); }
    }
    let speedY = length(vY);

    // f = 1 when Y is in front of X; b = 1 when X is in front of Y.
    let f = softDepthCompare(zY, zX, softExtent);
    let b = softDepthCompare(zX, zY, softExtent);

    // The streak reaches half a frame's exposure either way, and so does what each pixel may give to it.
    let aY = cone(dist, speedY * 0.5);
    let aX = cone(dist, speedX * 0.5);
    let cyl = cylinder(dist, speedY * 0.5) * cylinder(dist, speedX * 0.5) * 2.0;

    // Strictly zero weight if both X and Y are static, or if Y is moving behind static foreground X.
    let w = f * aY + b * aX + cyl;
    if (w > 1e-4) {
      let cY = lookCleanRgb(textureLoad(srcColorTex, yPx, 0).rgb);
      let calm = w / (1.0 + max(cY.r, max(cY.g, cY.b)));
      sum += cY * calm;
      wSum += calm;
    }
  }

  let finalCol = lookCleanRgb(sum / max(wSum, 1e-5));
  textureStore(outStorage, px, vec4f(finalCol, 1.0));
}
`

// ── 4. Halo-Free Depth of Field & Bright-Lamp Anamorphic Bokeh Compute Shaders ───────────────────────────────────────

export const DOF_BOKEH_WGSL = /* wgsl */ `
${DEPTH_HELPERS_WGSL}

struct DofU {
  // xy: srcSize (output pixels), zw: auxSize (depth/surfaceAux active renderSize)
  sizes: vec4f,
  // x: focusDepth (cells), y: aperture (max CoC px), z: focusRange (cells), w: maxCocPx
  lens: vec4f,
  // x: anamorphicRatio (>= 1.0), y: bokehBoost, z: hasSurfAux (0/1), w: pad
  bokeh: vec4f,
  // reserved
  extra0: vec4f,
  extra1: vec4f,
}

@group(0) @binding(0) var<uniform> du: DofU;
@group(0) @binding(1) var srcColorTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var surfAuxTex: texture_2d<f32>;
@group(0) @binding(4) var cocInTex: texture_2d<f32>;
@group(0) @binding(5) var outStorage: texture_storage_2d<rgba16float, write>;

fn dofLuma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn dofAuxPx(srcPx: vec2i) -> vec2i {
  let srcSize = max(du.sizes.xy, vec2f(1.0));
  let auxSize = max(du.sizes.zw, vec2f(1.0));
  let auxMax = vec2i(auxSize) - vec2i(1, 1);
  let uv = (vec2f(srcPx) + 0.5) / srcSize;
  return clamp(vec2i(floor(uv * auxSize)), vec2i(0), auxMax);
}

// Pass 1: Signed Circle of Confusion (negative = near foreground, positive = far background, 0 = in focus)
// + linear depth + bright-lamp mask packed into rgba16float (r = signedCoc, g = linearZ, b = lampMask, a = 1).
@compute @workgroup_size(8, 8)
fn cs_dof_coc(@builtin(global_invocation_id) gid: vec3u) {
  let srcSizeI = vec2i(du.sizes.xy);
  let px = vec2i(gid.xy);
  if (px.x >= srcSizeI.x || px.y >= srcSizeI.y) { return; }

  let apx = dofAuxPx(px);
  let dRaw = textureLoad(depthTex, apx, 0);
  let z = lookLinearDepth(dRaw);

  let focusZ = max(du.lens.x, 1.0);
  let aperture = max(du.lens.y, 0.0);
  let deadzone = max(du.lens.z, 0.0);
  let maxCoc = clamp(du.lens.w, 1.0, 24.0);

  let dz = z - focusZ;
  let effDz = sign(dz) * max(abs(dz) - deadzone, 0.0);
  let signedCoc = clamp((effDz / max(z, 1.0)) * aperture * 2.0, -maxCoc, maxCoc);

  let c = lookCleanRgb(textureLoad(srcColorTex, px, 0).rgb);
  let lum = dofLuma(c);
  var lampMask = smoothstep(2.2, 5.5, lum);
  if (du.bokeh.z > 0.5) {
    let auxA = textureLoad(surfAuxTex, apx, 0).a;
    // march-shade.ts tags lamps/emitters at surfaceAux.a >= 0.45.
    let auxLamp = smoothstep(0.35, 0.45, auxA) * smoothstep(0.6, 1.8, lum);
    lampMask = max(lampMask, auxLamp);
  }

  textureStore(outStorage, px, vec4f(signedCoc, min(z, 60000.0), lampMask, 1.0));
}

// Pass 2: Halo-Free Depth-Separated Vogel Bokeh Gather + Bright-Lamp Anamorphic Ovals & Streaks.
// Strictly prevents sharp foreground colours from bleeding into blurred background pixels,
// and prevents blurred background from bleeding onto in-focus subjects.
@compute @workgroup_size(8, 8)
fn cs_dof_gather(@builtin(global_invocation_id) gid: vec3u) {
  let srcSizeI = vec2i(du.sizes.xy);
  let px = vec2i(gid.xy);
  if (px.x >= srcSizeI.x || px.y >= srcSizeI.y) { return; }

  let srcMax = srcSizeI - vec2i(1, 1);
  let centerCol = lookCleanRgb(textureLoad(srcColorTex, px, 0).rgb);
  let centerMeta = textureLoad(cocInTex, px, 0);
  let cocC = centerMeta.x;
  let zC = centerMeta.y;
  let absCocC = abs(cocC);
  let maxCoc = clamp(du.lens.w, 1.0, 24.0);
  let aniso = clamp(du.bokeh.x, 1.0, 3.0);
  let bokehBoost = max(du.bokeh.y, 0.0);

  // Anamorphic lens squeeze: oval bokeh discs (taller vertically) + horizontal bright-lamp streaks.
  let invSqrtAniso = inverseSqrt(aniso);
  let sqrtAniso = sqrt(aniso);
  let discScale = vec2f(invSqrtAniso, sqrtAniso);

  // Sample radius covers maxCoc when checking for near-foreground bleed, or absCocC for background blur.
  let gatherR = max(absCocC, min(maxCoc, du.lens.y));
  if (gatherR < 0.35) {
    textureStore(outStorage, px, vec4f(centerCol, 1.0));
    return;
  }

  // Depth separation tolerance (relative to center depth).
  let zEps = max(zC * 0.04, 1.5);

  var bgCol = vec3f(0.0);
  var bgW = 0.0;
  var fgCol = vec3f(0.0);
  var fgW = 0.0;

  // Seed background accumulator with center pixel when center is in-focus or background.
  if (cocC >= -0.5) {
    let w0 = 1.0 + centerMeta.z * bokehBoost;
    bgCol = centerCol * w0;
    bgW = w0;
  }

  const TAPS = 28;
  const GOLDEN_ANGLE = 2.39996323;
  // Tiny per-pixel angle hash reduces concentric ring artifacts while staying deterministic.
  let rot0 = fract(sin(dot(vec2f(px), vec2f(12.9898, 78.233))) * 43758.5453) * 6.2831853;

  for (var i = 0; i < TAPS; i++) {
    let fi = (f32(i) + 0.5) / f32(TAPS);
    let rNorm = sqrt(fi);
    let ang = f32(i) * GOLDEN_ANGLE + rot0;
    let unitOff = vec2f(cos(ang), sin(ang)) * rNorm;
    let offPx = unitOff * gatherR * discScale;
    let rPx = rNorm * gatherR;

    let tapPx = clamp(px + vec2i(round(offPx)), vec2i(0), srcMax);
    let tapMeta = textureLoad(cocInTex, tapPx, 0);
    let cocY = tapMeta.x;
    let zY = tapMeta.y;
    let lampY = tapMeta.z;

    // 1. Background bokeh accumulation (STRICTLY HALO-FREE):
    //    Reject any tap closer than center (zY < zC - zEps) or sharp foreground (cocY <= 0.5).
    //    Clamp effective CoC by min(cocY, cocC) so sharp center pixels NEVER absorb background blur!
    if (cocC > 0.5 && cocY > 0.5 && zY >= zC - zEps) {
      let effCoc = min(cocY, cocC);
      if (rPx <= effCoc + 0.5) {
        let tapCol = lookCleanRgb(textureLoad(srcColorTex, tapPx, 0).rgb);
        let discW = smoothstep(effCoc + 0.5, max(effCoc - 0.5, 0.0), rPx);
        let boost = 1.0 + lampY * bokehBoost;
        let w = discW * boost;
        bgCol += tapCol * w;
        bgW += w;
      }
    }

    // 2. Near-foreground bokeh feathering (only when tap Y is genuinely out-of-focus foreground: cocY < -0.5).
    if (cocY < -0.5 && zY <= zC + zEps) {
      let fgCoc = -cocY;
      if (rPx <= fgCoc + 0.5) {
        let tapCol = lookCleanRgb(textureLoad(srcColorTex, tapPx, 0).rgb);
        let discW = smoothstep(fgCoc + 0.5, max(fgCoc - 0.5, 0.0), rPx);
        let boost = 1.0 + lampY * bokehBoost;
        let w = discW * boost;
        fgCol += tapCol * w;
        fgW += w;
      }
    }
  }

  var result = select(centerCol, bgCol / max(bgW, 1e-5), bgW > 1e-4);
  if (fgW > 1e-4) {
    let fgAlpha = clamp(fgW / (f32(TAPS) * 0.35), 0.0, 1.0);
    let fgMean = fgCol / fgW;
    // If center itself is blurred foreground, blend smoothly; if center is behind blurred foreground, feather foreground over it.
    result = mix(result, fgMean, select(fgAlpha, max(fgAlpha, smoothstep(0.5, 2.5, -cocC)), cocC < -0.5));
  }

  // Optional horizontal anamorphic bright-lamp streak highlight when anamorphicRatio > 1.05.
  if (aniso > 1.05 && bokehBoost > 0.01) {
    let streakLen = min(maxCoc * aniso * 1.4, 32.0);
    var streak = vec3f(0.0);
    const STAPS = 6;
    for (var s = -STAPS; s <= STAPS; s++) {
      if (s == 0) { continue; }
      let frac = f32(s) / f32(STAPS);
      let spx = clamp(px + vec2i(i32(round(frac * streakLen)), 0), vec2i(0), srcMax);
      let sMeta = textureLoad(cocInTex, spx, 0);
      // Only bright lamps (lampMask > 0.15) that are not occluded behind a closer sharp wall cast streaks.
      if (sMeta.z > 0.15 && sMeta.y <= zC + zEps * 4.0) {
        let sCol = lookCleanRgb(textureLoad(srcColorTex, spx, 0).rgb);
        let falloff = exp(-abs(frac) * 3.2) * sMeta.z;
        // Subtle cinema cool-blue anamorphic tint mixed with lamp's own colour.
        let tinted = mix(sCol, sCol * vec3f(0.65, 0.88, 1.35), 0.38);
        streak += tinted * falloff;
      }
    }
    result += streak * (0.045 * (aniso - 1.0) * bokehBoost);
  }

  textureStore(outStorage, px, vec4f(lookCleanRgb(result), 1.0));
}
`
