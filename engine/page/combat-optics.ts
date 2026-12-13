// Third-person combat optics & Render Graph post-process hooks (#1566):
//   - Two-pass half-res separable ADS depth-of-field bokeh using `#1543` Render Graph transients
//   - Swirling heat-refraction wakes (bullet trails + sustained-fire barrel shimmer)
//   - Subtle ambient character rim light in dark alleys (depth-silhouette + grazing capsule Fresnel)
//   - World-surface-conforming projected laser/reticle (bends naturally over 3D cover steps & targets)
//   - Non-obstructive directional hit / suppression edge pulse (WCAG 2.3.1 flash-safe & reduced-flash compliant)
//   - Thermal / breach-scanner post-process optic reading `HeroHeat` (`heatGrid`), warm engines/brakes, and character signatures
//
// Strict 0-ms idle guarantee: when `isCombatOpticsActive(input)` is false, `apply()` executes 0 Render Graph passes,
// allocates 0 transient textures, performs 0 GPU buffer uploads, and returns the input `GlowSource` unchanged.
// All WGSL helpers are single-exit with zero dynamically-indexed local arrays for fast Apple Metal/WebKit compilation.

import { NEAR } from '../probe/gpu.ts'
import type { GlowSource } from './glow.ts'
import type { HeroHeat } from './hero-mesh/heat.ts'
import type { View } from './march.ts'
import { createRenderGraph, RG_TRANSIENT_RGBA16F_USAGE, type RenderGraph } from './render-graph.ts'

export type CombatThermalMode = 'off' | 'thermal' | 'breach'

export const THERMAL_KIND_CHARACTER = 0
export const THERMAL_KIND_ENGINE = 1
export const THERMAL_KIND_BRAKE = 2
export const THERMAL_KIND_FIRE = 3

/** Maximum 3D thermal/character emitter capsules uploaded per active frame. */
export const MAX_THERMAL_EMITTERS = 64
/** Maximum 3D heat-refraction wake segments (tracer wakes + barrel shimmer plume) per active frame. */
export const MAX_HEAT_WAKES = 16
/** Minimum wall-clock seconds between peak directional hit-pulse flashes (WCAG 2.3.1 <= 3 flashes/s). */
export const HIT_PULSE_MIN_INTERVAL_SEC = 0.34
/** Maximum outer-edge hit-pulse amplitude allowed in normal / reduced-flash modes. */
export const HIT_PULSE_MAX_NORMAL = 0.72
export const HIT_PULSE_MAX_REDUCED = 0.28

export interface ThermalEmitter {
  /** Capsule start in world cell coordinates (10 cm cells). */
  ax: number
  ay: number
  az: number
  /** Capsule end in world cell coordinates (10 cm cells). */
  bx: number
  by: number
  bz: number
  /** Effective capsule radius in cells (10 cm). */
  radius: number
  /** Normalized thermal intensity in [0, 1.5] (0.55..0.75 human, 0.7..1.0 engine/brake, 1.0..1.4 fire/heatGrid). */
  heat: number
  /** Emitter class: 0 character, 1 engine, 2 brake, 3 fire/slag/heatGrid. */
  kind: number
}

export interface CombatOpticsWake {
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly bx: number
  readonly by: number
  readonly bz: number
  readonly radius: number
  readonly heat: number
}

export interface CombatProjectedReticle {
  readonly pos: readonly [number, number, number]
  readonly normal: readonly [number, number, number]
  readonly aimDir: readonly [number, number, number]
  readonly radius: number
  readonly color?: readonly [number, number, number]
}

export interface CombatOpticsInput {
  readonly view: View
  readonly time: number
  readonly depth: GPUTextureView | null
  readonly depthSize?: readonly [number, number]
  /** Night factor in [0, 1] (0 = bright noon, 1 = dark night). */
  readonly night?: number
  /** Half-res ADS depth-of-field bokeh strength in [0, 1]. `<= 0.01` skips both bokeh passes completely. */
  readonly adsBokeh?: number
  /** Optional explicit ADS focus distance in cells (10 cm); `<= 0` auto-focuses from screen center depth. */
  readonly adsFocusDepth?: number
  /** Thermal/breach scanner optic mode. */
  readonly thermalMode?: CombatThermalMode
  /** World-surface-conforming projected laser/reticle target, or null when inactive. */
  readonly reticle?: CombatProjectedReticle | null
  /** Subtle ambient character rim light strength in dark alleys (`0..1`). */
  readonly ambientRim?: number
  /** Non-obstructive directional hit edge pulse intensity (`0..1`), already rate-clamped via `clampHitPulseForSafety`. */
  readonly hitPulse?: number
  /** Incoming hit screen-space angle in radians (`0` = right, `pi/2` = down, `-pi/2` = up, `pi` = left). */
  readonly hitAngleRad?: number
  /** Non-obstructive peripheral suppression pulse intensity (`0..1`). */
  readonly suppression?: number
  /** Reduced-flash / `prefers-reduced-motion` accessibility flag. */
  readonly reducedFlash?: boolean
  /** Active world-space heat-refraction wake segments (tracer wakes + barrel shimmer plume). */
  readonly wakes?: readonly CombatOpticsWake[]
  readonly wakeCount?: number
  /** Active world-space 3D thermal emitters (characters, `HeroHeat` grids, warm engines, brakes, fires). */
  readonly emitters?: readonly ThermalEmitter[]
  readonly emitterCount?: number
}

export interface CombatOpticsStats {
  readonly active: boolean
  readonly lastPasses: number
  readonly lastBokehPasses: number
  readonly lastTransients: number
  readonly lastThermalMode: CombatThermalMode
  readonly lastEmitterCount: number
  readonly lastWakeCount: number
}

export interface CombatOpticsPass {
  apply(encoder: GPUCommandEncoder, src: GlowSource, input: CombatOpticsInput | null | undefined): GlowSource
  stats(): CombatOpticsStats
  destroy(): void
}

/**
 * Pure gate determining whether combat optics require ANY GPU work this frame.
 * Guarantees 0 ms / 0 Render Graph passes when all combat optics are inactive.
 */
export function isCombatOpticsActive(input: CombatOpticsInput | null | undefined): boolean {
  if (!input) return false
  if (input.thermalMode === 'thermal' || input.thermalMode === 'breach') return true
  if ((input.adsBokeh ?? 0) > 0.01 && input.depth !== null) return true
  if (input.reticle && input.depth !== null) return true
  if ((input.hitPulse ?? 0) > 0.004 || (input.suppression ?? 0) > 0.004) return true
  const wakes = input.wakeCount ?? (input.wakes?.length ?? 0)
  if (wakes > 0 && !input.reducedFlash) return true
  const emitters = input.emitterCount ?? (input.emitters?.length ?? 0)
  if ((input.ambientRim ?? 0) > 0.01 && emitters > 0 && input.depth !== null) {
    // Only spin up the pass for ambient rim if at least one character capsule is actually present.
    const list = input.emitters
    if (list) {
      const lim = Math.min(emitters, list.length, MAX_THERMAL_EMITTERS)
      for (let i = 0; i < lim; i++) {
        if (list[i].kind === THERMAL_KIND_CHARACTER) return true
      }
    }
  }
  return false
}

export interface SafeHitPulseResult {
  readonly hitPulse: number
  readonly suppression: number
  readonly nextLastFlashAt: number
}

/**
 * Pure WCAG 2.3.1 / motion-comfort safety gate for directional hit & suppression edge pulses (`game-ux` Rule 23).
 * Enforces <= 3 flashes/s peak cadence and degrades cleanly to a calm low-contrast directional edge cue under `reducedFlash`.
 */
export function clampHitPulseForSafety(
  rawPulse: number,
  rawSuppression: number,
  reducedFlash: boolean,
  nowSec: number,
  lastFlashAt: number,
): SafeHitPulseResult {
  const pulse = Number.isFinite(rawPulse) ? Math.max(0, Math.min(1, rawPulse)) : 0
  const supp = Number.isFinite(rawSuppression) ? Math.max(0, Math.min(1, rawSuppression)) : 0
  if (reducedFlash) {
    // Calm, non-flashing low-contrast peripheral cue under reduced-flash / prefers-reduced-motion.
    return {
      hitPulse: Math.min(HIT_PULSE_MAX_REDUCED, pulse * 0.4),
      suppression: Math.min(0.22, supp * 0.35),
      nextLastFlashAt: lastFlashAt,
    }
  }
  let safePulse = Math.min(HIT_PULSE_MAX_NORMAL, pulse)
  let nextAt = lastFlashAt
  if (safePulse > 0.36) {
    if (nowSec - lastFlashAt < HIT_PULSE_MIN_INTERVAL_SEC) {
      // Damp rapid consecutive hits below high-contrast flash threshold while keeping directional legibility.
      safePulse = Math.min(safePulse, 0.32)
    } else {
      nextAt = nowSec
    }
  }
  return {
    hitPulse: safePulse,
    suppression: Math.min(0.55, supp),
    nextLastFlashAt: nextAt,
  }
}

/**
 * Extracts world-space thermal hotspot emitters from a live `HeroHeat` 3D `heatGrid` (`engine/page/hero-mesh/heat.ts`).
 * Aggregates hot cells into up to `maxEmit` octant-clustered world-space capsules with zero heap allocations
 * (mutates/reuses entries in `out` starting at `offset`). Returns the new emitter count.
 */
export function extractHeroHeatEmitters(
  heat: Pick<HeroHeat, 'size' | 'restSize' | 'scale' | 'values'>,
  worldPos: readonly [number, number, number],
  worldRot: readonly [number, number, number, number],
  restOrigin: readonly [number, number, number],
  cellScale: number,
  out: ThermalEmitter[],
  offset: number,
  maxEmit = 4,
): number {
  const bytes = heat.values
  if (!bytes || bytes.length === 0 || maxEmit <= 0) return offset
  const sx = heat.size[0]
  const sy = heat.size[1]
  const sz = heat.size[2]
  if (sx <= 0 || sy <= 0 || sz <= 0) return offset

  // Accumulate weighted centroid & peak heat in 4 coarse longitudinal/lateral buckets (front-L, front-R, rear-L, rear-R)
  // so both localized engine fires and full charred wrecks map into tight thermal capsules without O(N) emitter bloat.
  const bSumW = [0, 0, 0, 0]
  const bSumX = [0, 0, 0, 0]
  const bSumY = [0, 0, 0, 0]
  const bSumZ = [0, 0, 0, 0]
  const bPeak = [0, 0, 0, 0]
  const halfX = sx * 0.5
  const halfZ = sz * 0.5
  const strideX = sx > 16 ? 2 : 1
  const strideY = sy > 12 ? 2 : 1
  const strideZ = sz > 16 ? 2 : 1
  const threshold = 28 // ~0.11 normalized heat

  for (let y = 0; y < sy; y += strideY) {
    const yOff = y * sz * sx
    for (let z = 0; z < sz; z += strideZ) {
      const zOff = yOff + z * sx
      const bz = z >= halfZ ? 2 : 0
      for (let x = 0; x < sx; x += strideX) {
        const v = bytes[zOff + x]
        if (v < threshold) continue
        const w = v / 255
        const bi = bz | (x >= halfX ? 1 : 0)
        bSumW[bi] += w
        bSumX[bi] += (x + 0.5) * w
        bSumY[bi] += (y + 0.5) * w
        bSumZ[bi] += (z + 0.5) * w
        if (w > bPeak[bi]) bPeak[bi] = w
      }
    }
  }

  const qx = worldRot[0], qy = worldRot[1], qz = worldRot[2], qw = worldRot[3]
  const scaleToWorld = heat.scale * cellScale
  let count = offset
  const limit = Math.min(MAX_THERMAL_EMITTERS, offset + maxEmit)
  for (let bi = 0; bi < 4 && count < limit; bi++) {
    const sw = bSumW[bi]
    if (sw <= 0.01) continue
    const gx = bSumX[bi] / sw
    const gy = bSumY[bi] / sw
    const gz = bSumZ[bi] / sw
    const lx = gx * scaleToWorld - restOrigin[0]
    const ly = gy * scaleToWorld - restOrigin[1]
    const lz = gz * scaleToWorld - restOrigin[2]
    // Rotate local offset by quaternion `worldRot`.
    const tx = 2 * (qy * lz - qz * ly)
    const ty = 2 * (qz * lx - qx * lz)
    const tz = 2 * (qx * ly - qy * lx)
    const wx = worldPos[0] + lx + qw * tx + (qy * tz - qz * ty)
    const wy = worldPos[1] + ly + qw * ty + (qz * tx - qx * tz)
    const wz = worldPos[2] + lz + qw * tz + (qx * ty - qy * tx)
    const radius = Math.max(4.5, Math.min(18.0, Math.cbrt(sw * strideX * strideY * strideZ) * scaleToWorld * 0.95))
    const heatVal = Math.min(1.4, 0.45 + bPeak[bi] * 0.95)
    let entry = out[count]
    if (!entry) {
      entry = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, heat: 0, kind: THERMAL_KIND_FIRE }
      out[count] = entry
    }
    entry.ax = wx
    entry.ay = wy - radius * 0.25
    entry.az = wz
    entry.bx = wx
    entry.by = wy + radius * 0.35
    entry.bz = wz
    entry.radius = radius
    entry.heat = heatVal
    entry.kind = THERMAL_KIND_FIRE
    count++
  }
  return count
}

// ── Two-Pass Half-Res Separable ADS Depth-of-Field Bokeh WGSL (#1543 / #1566) ──

const BOKEH_UNIFORM_FLOATS = 16
const BOKEH_UNIFORM_BYTES = BOKEH_UNIFORM_FLOATS * 4

export const COMBAT_BOKEH_WGSL = /* wgsl */ `
struct BokehU {
  // x: srcW, y: srcH, z: halfW, w: halfH
  dims: vec4f,
  // x: depthW, y: depthH, z: srcUvMaxX, w: srcUvMaxY
  uvInfo: vec4f,
  // x: adsBokeh (0..1), y: explicitFocusDepth (<=0 auto), z: aspect, w: bokehRadiusPx
  params: vec4f,
  // x: passDirX, y: passDirY, z: invAllocSrcX, w: invAllocSrcY
  stepInfo: vec4f,
}

@group(0) @binding(0) var<uniform> bu: BokehU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var linSamp: sampler;
@group(0) @binding(4) var dstTex: texture_storage_2d<rgba16float, write>;

const OPTICS_NEAR = ${NEAR.toFixed(6)};

fn bokehLinearDepth(uv: vec2f) -> f32 {
  let dDims = max(vec2i(bu.uvInfo.xy), vec2i(1));
  let p = clamp(vec2i(uv * bu.uvInfo.xy), vec2i(0), dDims - vec2i(1));
  let d = textureLoad(depthTex, p, 0);
  return select(1.0e6, OPTICS_NEAR / max(d, 1e-6), d > 0.0);
}

fn bokehComputeCoc(uv: vec2f, focusDepth: f32) -> f32 {
  let z = bokehLinearDepth(uv);
  // Reciprocal depth difference (1/m in cells = 10 cm): optical CoC scales smoothly with defocus.
  let invDiff = abs((1.0 / max(z, 2.0)) - (1.0 / max(focusDepth, 2.0))) * 10.0;
  let radial = length((uv - vec2f(0.5)) * vec2f(bu.params.z, 1.0));
  // Preserve a razor-sharp central ADS sight aperture around the reticle.
  let apertureMask = smoothstep(0.10, 0.34, radial);
  let rawCoc = smoothstep(0.008, 0.095, invDiff) * apertureMask;
  return clamp(rawCoc * bu.params.x, 0.0, 1.0);
}

fn bokehResolveFocus() -> f32 {
  var focus = bu.params.y;
  if (focus <= 0.0) {
    // 5-tap center cross median/min depth so thin targets lock focus cleanly.
    let c0 = bokehLinearDepth(vec2f(0.5, 0.5));
    let c1 = bokehLinearDepth(vec2f(0.492, 0.5));
    let c2 = bokehLinearDepth(vec2f(0.508, 0.5));
    let c3 = bokehLinearDepth(vec2f(0.5, 0.492));
    let c4 = bokehLinearDepth(vec2f(0.5, 0.508));
    focus = min(c0, min(min(c1, c2), min(c3, c4)));
  }
  return clamp(focus, 4.0, 4500.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_bokeh_x(@builtin(global_invocation_id) gid: vec3u) {
  let halfW = u32(bu.dims.z);
  let halfH = u32(bu.dims.w);
  if (gid.x >= halfW || gid.y >= halfH) { return; }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) / max(bu.dims.zw, vec2f(1.0));
  let focusDepth = bokehResolveFocus();
  let centerCoc = bokehComputeCoc(uv, focusDepth);
  let centerZ = bokehLinearDepth(uv);

  let lo = bu.stepInfo.zw * 0.5;
  let hi = max(lo, bu.uvInfo.zw - lo);
  let baseUv = clamp(uv * bu.uvInfo.zw, lo, hi);
  let centerCol = max(textureSampleLevel(srcTex, linSamp, baseUv, 0.0).rgb, vec3f(0.0));

  var outCol = centerCol;
  if (centerCoc > 0.015) {
    let radiusUv = (bu.params.w * centerCoc) / max(bu.dims.x, 1.0);
    var acc = vec3f(0.0);
    var wSum = 0.0;
    for (var k = -4; k <= 4; k++) {
      let fk = f32(k) * 0.25;
      let tapNorm = vec2f(clamp(uv.x + fk * radiusUv, 0.001, 0.999), uv.y);
      let tapCoc = bokehComputeCoc(tapNorm, focusDepth);
      let tapZ = bokehLinearDepth(tapNorm);
      // Halo-free depth gating: sharp foreground never bleeds onto blurred background,
      // while blurred foreground is allowed to feather naturally over sharp background.
      let depthGate = select(smoothstep(0.0, 0.22, tapCoc), 1.0, tapZ >= centerZ * 0.96 || tapCoc >= centerCoc * 0.85);
      let spatial = exp(-fk * fk * 1.45);
      let suv = clamp(tapNorm * bu.uvInfo.zw, lo, hi);
      let c = max(textureSampleLevel(srcTex, linSamp, suv, 0.0).rgb, vec3f(0.0));
      let lum = dot(c, vec3f(0.2126, 0.7152, 0.0722));
      // Subtle specular bokeh disc emphasis for lights/tracers out of focus.
      let bokehW = (1.0 + smoothstep(1.2, 4.0, lum) * 0.65 * centerCoc) * spatial * depthGate;
      acc += c * bokehW;
      wSum += bokehW;
    }
    outCol = acc / max(wSum, 1e-4);
  }
  textureStore(dstTex, vec2i(gid.xy), vec4f(min(outCol, vec3f(60000.0)), centerCoc));
}

@compute @workgroup_size(8, 8, 1)
fn cs_bokeh_y(@builtin(global_invocation_id) gid: vec3u) {
  let halfW = u32(bu.dims.z);
  let halfH = u32(bu.dims.w);
  if (gid.x >= halfW || gid.y >= halfH) { return; }

  let halfDim = max(bu.dims.zw, vec2f(1.0));
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / halfDim;
  let invHalf = vec2f(1.0) / halfDim;
  let lo = invHalf * 0.5;
  let hi = max(lo, vec2f(1.0) - lo);
  let center = textureSampleLevel(srcTex, linSamp, clamp(uv, lo, hi), 0.0);
  let centerCoc = center.a;

  var outCol = center.rgb;
  if (centerCoc > 0.015) {
    let radiusUv = (bu.params.w * centerCoc) / max(bu.dims.y, 1.0);
    var acc = vec3f(0.0);
    var wSum = 0.0;
    for (var k = -4; k <= 4; k++) {
      let fk = f32(k) * 0.25;
      let tapUv = clamp(vec2f(uv.x, uv.y + fk * radiusUv), lo, hi);
      let s = textureSampleLevel(srcTex, linSamp, tapUv, 0.0);
      let cocGate = smoothstep(0.0, 0.20, max(s.a, centerCoc * 0.35));
      let spatial = exp(-fk * fk * 1.45);
      let lum = dot(s.rgb, vec3f(0.2126, 0.7152, 0.0722));
      let w = (1.0 + smoothstep(1.2, 4.0, lum) * 0.45 * centerCoc) * spatial * cocGate;
      acc += s.rgb * w;
      wSum += w;
    }
    outCol = acc / max(wSum, 1e-4);
  }
  textureStore(dstTex, vec2i(gid.xy), vec4f(min(outCol, vec3f(60000.0)), centerCoc));
}
`

// ── Unified Combat Optics Composite WGSL (#1566) ─────────────────────────────

const OPTICS_UNIFORM_FLOATS = 52 // 13 vec4f = 208 bytes
const OPTICS_UNIFORM_BYTES = OPTICS_UNIFORM_FLOATS * 4
const EMITTER_FLOATS = 12 // 3 vec4f = 48 bytes per ThermalEmitter
const WAKE_FLOATS = 8 // 2 vec4f = 32 bytes per CombatOpticsWake

export const COMBAT_OPTICS_WGSL = /* wgsl */ `
struct OpticsU {
  // x: srcW, y: srcH, z: depthW, w: depthH
  dims: vec4f,
  // x: srcUvMaxX, y: srcUvMaxY, z: invAllocSrcX, w: invAllocSrcY
  uvInfo: vec4f,
  // xyz: camRight, w: aspect
  camR: vec4f,
  // xyz: camUp, w: tanHalf
  camU: vec4f,
  // xyz: camForward, w: time
  camF: vec4f,
  // x: adsBokeh (0..1), y: thermalMode (0 off, 1 thermal, 2 breach), z: ambientRim (0..1), w: night (0..1)
  modes: vec4f,
  // x: hitPulse (0..1), y: hitAngleRad, z: suppression (0..1), w: reducedFlash (0 or 1)
  combatFx: vec4f,
  // xyz: reticlePosRel (eye-relative cells), w: reticleRadius (cells, <=0 inactive)
  reticlePos: vec4f,
  // xyz: reticleAimDir, w: hasDepth (0 or 1)
  reticleDir: vec4f,
  // xyz: reticleAimRight, w: emitterCount (f32)
  reticleRight: vec4f,
  // xyz: reticleAimUp, w: wakeCount (f32)
  reticleUp: vec4f,
  // xyz: reticleColor, w: hasBokeh (0 or 1)
  reticleCol: vec4f,
  // xyz: reticleNormal, w: pad
  reticleNorm: vec4f,
}

struct ThermalGpuEmitter {
  // xyz: aRel (eye-relative cells), w: radius (cells)
  aRad: vec4f,
  // xyz: abRel = bRel - aRel (eye-relative cells), w: heat (0..1.5)
  bHeat: vec4f,
  // x: kind (0 char, 1 engine, 2 brake, 3 fire), y: invAbLen2, z: boundR (0.5*|ab| + 1.45*rad), w: abLen2
  kindInfo: vec4f,
}

struct HeatWakeGpu {
  // xyz: aRel, w: radius
  aRad: vec4f,
  // xyz: bRel, w: heat
  bHeat: vec4f,
}

@group(0) @binding(0) var<uniform> ou: OpticsU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var bokehTex: texture_2d<f32>;
@group(0) @binding(4) var linSamp: sampler;
@group(0) @binding(5) var<storage, read> emitters: array<ThermalGpuEmitter>;
@group(0) @binding(6) var<storage, read> wakes: array<HeatWakeGpu>;
@group(0) @binding(7) var dstTex: texture_storage_2d<rgba16float, write>;

const OPTICS_NEAR = ${NEAR.toFixed(6)};

fn optHash2(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

fn optNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec2f(3.0) - 2.0 * f);
  let a = optHash2(i);
  let b = optHash2(i + vec2f(1.0, 0.0));
  let c = optHash2(i + vec2f(0.0, 1.0));
  let d = optHash2(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn optDepthAt(uv: vec2f) -> f32 {
  var linZ = 1.0e6;
  if (ou.reticleDir.w > 0.5) {
    let dDims = max(vec2i(ou.dims.zw), vec2i(1));
    let p = clamp(vec2i(uv * ou.dims.zw), vec2i(0), dDims - vec2i(1));
    let d = textureLoad(depthTex, p, 0);
    if (d > 0.0) {
      linZ = OPTICS_NEAR / max(d, 1e-6);
    }
  }
  return linZ;
}

// Distance squared from 3D point p to capsule segment [a, a + ab], plus closest point on segment.
fn optPointToSegFast(p: vec3f, a: vec3f, ab: vec3f, invAbLen2: f32) -> vec4f {
  let s = clamp(dot(p - a, ab) * invAbLen2, 0.0, 1.0);
  let closest = a + ab * s;
  let diff = p - closest;
  return vec4f(closest, dot(diff, diff));
}

// Closest squared distance between ray R(t) = t * rd (t >= 0) and segment [a, a + ab].
// Returns vec2f(distSq, tRay).
fn optRayToSegFast(rd: vec3f, a: vec3f, ab: vec3f, abLen2: f32) -> vec2f {
  let w0 = -a;
  let bv = dot(rd, ab);
  let dv = dot(rd, w0);
  let ev = dot(ab, w0);
  let denom = max(abLen2 - bv * bv, 1e-5);
  let s = clamp((ev - bv * dv) / denom, 0.0, 1.0);
  let closestSeg = a + ab * s;
  let tRay = max(0.0, dot(closestSeg, rd));
  let diff = rd * tRay - closestSeg;
  return vec2f(dot(diff, diff), tRay);
}

// Legacy wake segment ray distance (wakes store endpoints a, b directly).
fn optRayToSegSq(rd: vec3f, a: vec3f, b: vec3f) -> vec2f {
  let v = b - a;
  return optRayToSegFast(rd, a, v, dot(v, v));
}

// High-contrast FLIR Ironbow tactical palette for thermal / breach-scanner mode.
fn optThermalPalette(tIn: f32) -> vec3f {
  let t = clamp(tIn, 0.0, 1.0);
  let c0 = vec3f(0.015, 0.025, 0.095); // cold deep indigo-navy concrete
  let c1 = vec3f(0.11, 0.055, 0.28);   // cool slate violet
  let c2 = vec3f(0.56, 0.09, 0.42);    // warm magenta-crimson
  let c3 = vec3f(0.98, 0.36, 0.05);    // hot orange engine / body core
  let c4 = vec3f(1.45, 0.96, 0.28);    // blazing yellow-gold
  let c5 = vec3f(2.20, 2.15, 2.00);    // incandescent white-hot HDR core
  var col = c0;
  if (t < 0.22) {
    col = mix(c0, c1, t / 0.22);
  } else if (t < 0.46) {
    col = mix(c1, c2, (t - 0.22) / 0.24);
  } else if (t < 0.70) {
    col = mix(c2, c3, (t - 0.46) / 0.24);
  } else if (t < 0.88) {
    col = mix(c3, c4, (t - 0.70) / 0.18);
  } else {
    col = mix(c4, c5, (t - 0.88) / 0.12);
  }
  return col;
}

@compute @workgroup_size(8, 8, 1)
fn cs_combat_optics(@builtin(global_invocation_id) gid: vec3u) {
  let srcW = u32(ou.dims.x);
  let srcH = u32(ou.dims.y);
  if (gid.x >= srcW || gid.y >= srcH) { return; }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) / max(ou.dims.xy, vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0);
  let rayRaw = ou.camF.xyz + ou.camR.xyz * (ndc.x * ou.camR.w * ou.camU.w) + ou.camU.xyz * (ndc.y * ou.camU.w);
  let rayLen = length(rayRaw);
  let rayDir = rayRaw / max(rayLen, 1e-6);

  let forwardZ = optDepthAt(uv);
  let hasHit = forwardZ < 9.0e5;
  let pixelDist = forwardZ * rayLen;
  let worldRel = rayDir * pixelDist;

  // ── 1. Swirling heat-refraction wakes (bullet wakes + hot barrel plume) ──
  var uvWarp = vec2f(0.0);
  let wakeCount = u32(ou.reticleUp.w);
  if (wakeCount > 0u && ou.combatFx.w < 0.5) {
    let t = ou.camF.w;
    for (var wi = 0u; wi < wakeCount; wi++) {
      let wk = wakes[wi];
      let rs = optRayToSegSq(rayDir, wk.aRad.xyz, wk.bHeat.xyz);
      let rMax = wk.aRad.w;
      let tRay = rs.y;
      if (tRay > 1.0 && tRay < pixelDist && rs.x < rMax * rMax) {
        let d = sqrt(rs.x);
        let radial = 1.0 - d / max(rMax, 0.01);
        let env = radial * radial * wk.bHeat.w;
        let swirlUv = uv * vec2f(54.0, 38.0) + vec2f(t * 2.4, -t * 7.8 + f32(wi) * 3.17);
        let nx = optNoise(swirlUv) - 0.5;
        let ny = optNoise(swirlUv + vec2f(13.7, 7.3)) - 0.5;
        let distScale = clamp(18.0 / max(tRay, 4.0), 0.15, 1.4);
        uvWarp += vec2f(nx, ny) * (0.0085 * env * distScale);
      }
    }
  }

  let lo = ou.uvInfo.zw * 0.5;
  let hi = max(lo, ou.uvInfo.xy - lo);
  let sampleUv = clamp((uv + uvWarp) * ou.uvInfo.xy, lo, hi);
  var col = max(textureSampleLevel(srcTex, linSamp, sampleUv, 0.0).rgb, vec3f(0.0));

  // ── 2. Half-res ADS depth-of-field bokeh blend (#1543 two-pass hook) ──
  let adsBokeh = ou.modes.x;
  if (adsBokeh > 0.01 && ou.reticleCol.w > 0.5) {
    let bok = textureSampleLevel(bokehTex, linSamp, clamp(uv + uvWarp * 0.5, vec2f(0.002), vec2f(0.998)), 0.0);
    let mixW = smoothstep(0.05, 0.48, bok.a) * adsBokeh;
    col = mix(col, max(bok.rgb, vec3f(0.0)), mixW);
    // Gentle optical eye-relief vignette at outer ADS frame edges (central target untouched).
    let adsEdge = smoothstep(0.54, 1.08, length(ndc));
    col *= 1.0 - 0.18 * adsEdge * adsBokeh;
  }

  // ── 3. Subtle ambient character rim light in dark alleys ──
  let emitterCount = u32(ou.reticleRight.w);
  let ambientRim = ou.modes.z;
  let thermalMode = u32(ou.modes.y + 0.5);
  if (thermalMode == 0u && ambientRim > 0.01 && hasHit && emitterCount > 0u) {
    let lum = dot(col, vec3f(0.2126, 0.7152, 0.0722));
    // Active only in genuinely shadowed/dark alleys so sunlit streets remain untouched.
    let darkAlley = smoothstep(0.36, 0.06, lum) * (0.55 + 0.45 * ou.modes.w);
    if (darkAlley > 0.01) {
      var bestRim = 0.0;
      for (var ei = 0u; ei < emitterCount; ei++) {
        let em = emitters[ei];
        if (em.kindInfo.x > 0.5) { continue; } // characters only (kind == 0)
        let mid = em.aRad.xyz + em.bHeat.xyz * 0.5;
        let toMid = worldRel - mid;
        let br = em.kindInfo.z;
        if (dot(toMid, toMid) > br * br) { continue; }
        let ps = optPointToSegFast(worldRel, em.aRad.xyz, em.bHeat.xyz, em.kindInfo.y);
        let maxR = em.aRad.w * 1.12;
        if (ps.w < maxR * maxR) {
          let capDist = sqrt(ps.w);
          // Reject flat ground plane beneath feet so rim sits strictly on the character body silhouette.
          let aboveFloor = smoothstep(em.aRad.y - 1.4, em.aRad.y + 0.4, worldRel.y);
          if (aboveFloor > 0.01) {
            let radial = clamp(capDist / max(em.aRad.w, 0.1), 0.0, 1.15);
            let outDir = normalize(worldRel - ps.xyz + vec3f(0.0, 0.001, 0.0));
            let fres = pow(1.0 - clamp(dot(outDir, -rayDir), 0.0, 1.0), 2.3);
            let rim = fres * smoothstep(0.42, 0.96, radial) * aboveFloor;
            bestRim = max(bestRim, rim);
          }
        }
      }
      if (bestRim > 0.01) {
        let du = vec2f(1.5 / max(ou.dims.x, 1.0), 0.0);
        let dv = vec2f(0.0, 1.5 / max(ou.dims.y, 1.0));
        let zR = optDepthAt(uv + du);
        let zL = optDepthAt(uv - du);
        let zU = optDepthAt(uv - dv);
        let bgJump = max(max(zR - forwardZ, zL - forwardZ), zU - forwardZ);
        let silEdge = smoothstep(forwardZ * 0.035, forwardZ * 0.16, bgJump);
        let combinedRim = min(1.0, bestRim * 0.72 + bestRim * silEdge * 0.65);
        let rimTint = vec3f(0.34, 0.48, 0.72);
        col += rimTint * min(0.28, combinedRim * darkAlley * ambientRim * 0.36);
      }
    }
  }

  // ── 4. Thermal / Breach-Scanner Post-Process Optic ──
  if (thermalMode > 0u) {
    let du = vec2f(1.25 / max(ou.dims.x, 1.0), 0.0);
    let dv = vec2f(0.0, 1.25 / max(ou.dims.y, 1.0));
    let zR = optDepthAt(uv + du);
    let zD = optDepthAt(uv + dv);
    let depthGrad = (abs(zR - forwardZ) + abs(zD - forwardZ)) / max(forwardZ, 6.0);
    let edgeContour = smoothstep(0.025, 0.14, depthGrad);

    let sceneLum = dot(col, vec3f(0.2126, 0.7152, 0.0722));
    // Cool ambient architecture base + genuine HDR emissive radiance (flames, tracers, hot slag, headlights).
    var temp = select(0.03, 0.07 + 0.10 * clamp(sceneLum * 0.28, 0.0, 1.0) + 0.06 * edgeContour, hasHit);
    let hdrHot = smoothstep(1.35, 5.5, max(col.r, max(col.g, col.b)));
    if (hdrHot > 0.001) {
      temp = max(temp, 0.48 + 0.52 * hdrHot);
    }

    var breachOccluded = 0.0;
    for (var ei = 0u; ei < emitterCount; ei++) {
      let em = emitters[ei];
      let mid = em.aRad.xyz + em.bHeat.xyz * 0.5;
      let boundR = em.kindInfo.z;
      let boundR2 = boundR * boundR;
      if (hasHit) {
        let toMid = worldRel - mid;
        if (dot(toMid, toMid) < boundR2) {
          let reach = em.aRad.w * 1.45;
          let ps = optPointToSegFast(worldRel, em.aRad.xyz, em.bHeat.xyz, em.kindInfo.y);
          if (ps.w < reach * reach) {
            let d = sqrt(ps.w);
            let fall = 1.0 - smoothstep(0.0, reach, d);
            let core = smoothstep(reach, 0.0, d);
            // Kind-specific thermal signature shaping: characters have crisp torso/head silhouette,
            // engines & brakes have intense localized heat cores, fires/heatGrid radiate wide hotspots.
            let sig = (0.35 * fall + 0.65 * core * core) * em.bHeat.w;
            temp = max(temp, clamp(0.22 + sig * 0.80, 0.0, 1.0));
          }
        }
      }
      // Breach-scanner mode (2): fast bounding-sphere ray cone reject before exact occluded capsule test.
      if (thermalMode == 2u) {
        let tMid = dot(mid, rayDir);
        if (tMid > pixelDist - boundR && tMid < 280.0 + boundR) {
          let miss = rayDir * tMid - mid;
          if (dot(miss, miss) < boundR2) {
            let br = em.aRad.w * 1.15;
            let rs = optRayToSegFast(rayDir, em.aRad.xyz, em.bHeat.xyz, em.kindInfo.w);
            let tRay = rs.y;
            if (tRay > 3.0 && tRay < 280.0 && tRay > pixelDist + 2.0 && rs.x < br * br) {
              let rDist = sqrt(rs.x);
              let distAtten = 1.0 - smoothstep(140.0, 280.0, tRay);
              let sil = 1.0 - smoothstep(em.aRad.w * 0.35, br, rDist);
              breachOccluded = max(breachOccluded, sil * distAtten * min(1.0, em.bHeat.w));
            }
          }
        }
      }
    }

    var thermCol = optThermalPalette(temp);
    if (thermalMode == 2u) {
      // Tactical breach-scanner contour grid + close-range occluded thermal target pulse.
      let pulse = select(0.75, 0.62 + 0.38 * sin(ou.camF.w * 4.2), ou.combatFx.w < 0.5);
      let scan = select(0.0, smoothstep(0.96, 1.0, sin(uv.y * 160.0 - ou.camF.w * 6.0)) * 0.06, ou.combatFx.w < 0.5);
      thermCol += vec3f(0.08, 0.42, 0.52) * edgeContour * 0.55;
      thermCol += vec3f(1.35, 0.42, 0.14) * breachOccluded * 0.85 * pulse;
      thermCol += vec3f(0.08, 0.30, 0.38) * scan;
    } else {
      // Subtle FLIR thermal edge sharpening and micro-bolometer sensor grain.
      let grain = (optHash2(floor(vec2f(gid.xy)) + vec2f(fract(ou.camF.w) * 19.0)) - 0.5) * 0.018;
      thermCol = max(thermCol + vec3f(edgeContour * 0.06 + grain), vec3f(0.0));
    }
    col = thermCol;
  }

  // ── 5. World-surface-conforming projected laser / tactical reticle ──
  let retRad = ou.reticlePos.w;
  if (retRad > 0.01 && hasHit) {
    let delta = worldRel - ou.reticlePos.xyz;
    let ru = dot(delta, ou.reticleRight.xyz);
    let rv = dot(delta, ou.reticleUp.xyz);
    let along = dot(delta, ou.reticleDir.xyz);
    let r = length(vec2f(ru, rv));
    // Soft longitudinal decay so the projected laser bends smoothly over 3D cover steps & corners
    // without lighting up distant buildings 50 m behind the step.
    let alongFall = exp(-abs(along) * 0.0085);
    if (r < retRad * 1.45 && alongFall > 0.04) {
      // Pixel footprint in cells at this depth for crisp anti-aliased projection at any range.
      let pxFoot = max(0.055, (pixelDist * ou.camU.w * 2.0) / max(ou.dims.y, 1.0) * 1.65);
      let ringDist = abs(r - retRad);
      let ringMask = 1.0 - smoothstep(pxFoot * 0.45, pxFoot * 1.45, ringDist);
      let dotMask = 1.0 - smoothstep(max(retRad * 0.07, pxFoot * 0.5), max(retRad * 0.14, pxFoot * 1.5), r);
      // 4 cardinal tactical tick marks segmented along the outer ring.
      let ax = abs(ru);
      let ay = abs(rv);
      let onCross = (ax < pxFoot * 1.25 && ay > retRad * 0.38 && ay < retRad * 1.22)
                 || (ay < pxFoot * 1.25 && ax > retRad * 0.38 && ax < retRad * 1.22);
      let crossMask = select(0.0, 0.85, onCross);
      let pattern = clamp(max(dotMask * 1.25, max(ringMask * 0.78, crossMask * 0.72)), 0.0, 1.25) * alongFall;
      if (pattern > 0.01) {
        let retCol = ou.reticleCol.xyz;
        col = col * (1.0 - min(0.35, pattern * 0.28)) + retCol * (pattern * 2.15);
      }
    }
  }

  // ── 6. Non-obstructive directional hit / suppression outer-edge pulse ──
  let hitPulse = ou.combatFx.x;
  let suppression = ou.combatFx.z;
  if (hitPulse > 0.004 || suppression > 0.004) {
    let rad = length(ndc);
    // Keep central ~70% of viewport completely unobstructed.
    let outerEdge = smoothstep(0.60, 1.08, rad);
    if (outerEdge > 0.001) {
      if (suppression > 0.004) {
        let suppFade = outerEdge * outerEdge * suppression * 0.46;
        col = mix(col, vec3f(0.02, 0.03, 0.055), suppFade);
      }
      if (hitPulse > 0.004) {
        // Screen-space angle (ndc.y is up; invert y so +angle matches clockwise screen angle).
        let pixAngle = atan2(-ndc.y, ndc.x);
        let dirLobe = pow(max(0.0, cos(pixAngle - ou.combatFx.y)), 3.6);
        let arcMask = outerEdge * (0.20 + 0.80 * dirLobe);
        let hitTint = vec3f(1.35, 0.16, 0.10);
        col += hitTint * (arcMask * hitPulse * 0.85);
      }
    }
  }

  textureStore(dstTex, vec2i(gid.xy), vec4f(min(max(col, vec3f(0.0)), vec3f(60000.0)), 1.0));
}
`

const dummyViewFromTex = (device: GPUDevice, format: GPUTextureFormat, label: string): { tex: GPUTexture; view: GPUTextureView } => {
  const tex = device.createTexture({
    label,
    size: [1, 1],
    format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  return { tex, view: tex.createView() }
}

/**
 * Builds the lazy-initialized Render Graph combat optics pass (`#1566`).
 * Uses `#1543` Render Graph transient pooling for two-pass half-res ADS bokeh + full-res optics composite.
 */
export function createCombatOptics(device: GPUDevice): CombatOpticsPass {
  const graph: RenderGraph = createRenderGraph(device)
  const sampler = device.createSampler({ label: 'combat-optics-linear', magFilter: 'linear', minFilter: 'linear' })

  const bokehMod = device.createShaderModule({ label: 'combat-bokeh', code: COMBAT_BOKEH_WGSL })
  const bokehLayout = device.createBindGroupLayout({
    label: 'combat-bokeh-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const bokehPipeLayout = device.createPipelineLayout({ label: 'combat-bokeh-pl', bindGroupLayouts: [bokehLayout] })
  const bokehXPipe = device.createComputePipeline({
    label: 'combat-ads-bokeh-x',
    layout: bokehPipeLayout,
    compute: { module: bokehMod, entryPoint: 'cs_bokeh_x' },
  })
  const bokehYPipe = device.createComputePipeline({
    label: 'combat-ads-bokeh-y',
    layout: bokehPipeLayout,
    compute: { module: bokehMod, entryPoint: 'cs_bokeh_y' },
  })

  const opticsMod = device.createShaderModule({ label: 'combat-optics', code: COMBAT_OPTICS_WGSL })
  const opticsLayout = device.createBindGroupLayout({
    label: 'combat-optics-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const opticsPipeLayout = device.createPipelineLayout({ label: 'combat-optics-pl', bindGroupLayouts: [opticsLayout] })
  const opticsPipe = device.createComputePipeline({
    label: 'combat-optics-composite',
    layout: opticsPipeLayout,
    compute: { module: opticsMod, entryPoint: 'cs_combat_optics' },
  })

  const bokehUbo = device.createBuffer({ label: 'combat-bokeh-ubo', size: BOKEH_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const opticsUbo = device.createBuffer({ label: 'combat-optics-ubo', size: OPTICS_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const emitterBuf = device.createBuffer({
    label: 'combat-optics-emitters',
    size: MAX_THERMAL_EMITTERS * EMITTER_FLOATS * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const wakeBuf = device.createBuffer({
    label: 'combat-optics-wakes',
    size: MAX_HEAT_WAKES * WAKE_FLOATS * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const dummyDepth = dummyViewFromTex(device, 'depth32float', 'combat-optics-dummy-depth')
  const dummyColor = dummyViewFromTex(device, 'rgba16float', 'combat-optics-dummy-color')

  const bokehData = new Float32Array(BOKEH_UNIFORM_FLOATS)
  const opticsData = new Float32Array(OPTICS_UNIFORM_FLOATS)
  const emitterData = new Float32Array(MAX_THERMAL_EMITTERS * EMITTER_FLOATS)
  const wakeData = new Float32Array(MAX_HEAT_WAKES * WAKE_FLOATS)

  // Grow-only full-res persistent output target so downstream `glow.ts` bind groups stay warm across frames.
  let outTex: GPUTexture | null = null
  let outView: GPUTextureView | null = null
  let outW = 0
  let outH = 0
  const outSizeScratch: [number, number] = [0, 0]
  const outAllocScratch: [number, number] = [0, 0]
  const outBloomSizeScratch: [number, number] = [0, 0]
  const outBloomAllocScratch: [number, number] = [0, 0]
  const outSource: GlowSource & {
    texture: GPUTexture
    color: GPUTextureView
    size: [number, number]
    allocSize: [number, number]
    bloomSize?: [number, number]
    bloomAllocSize?: [number, number]
  } = {
    texture: dummyColor.tex,
    color: dummyColor.view,
    size: outSizeScratch,
    allocSize: outAllocScratch,
  }

  // Single-entry bind-group caches (zero per-frame GPUBindGroup allocation in steady state).
  let cachedBxBg: GPUBindGroup | null = null
  let cachedBxSrc: GPUTextureView | null = null
  let cachedBxDepth: GPUTextureView | null = null
  let cachedBxDst: GPUTextureView | null = null

  let cachedByBg: GPUBindGroup | null = null
  let cachedBySrc: GPUTextureView | null = null
  let cachedByDepth: GPUTextureView | null = null
  let cachedByDst: GPUTextureView | null = null

  let cachedCompBg: GPUBindGroup | null = null
  let cachedCompSrc: GPUTextureView | null = null
  let cachedCompDepth: GPUTextureView | null = null
  let cachedCompBokeh: GPUTextureView | null = null
  let cachedCompOut: GPUTextureView | null = null

  let lastStats: CombatOpticsStats = {
    active: false,
    lastPasses: 0,
    lastBokehPasses: 0,
    lastTransients: 0,
    lastThermalMode: 'off',
    lastEmitterCount: 0,
    lastWakeCount: 0,
  }
  let dead = false

  const ensureOut = (w: number, h: number): { tex: GPUTexture; view: GPUTextureView } => {
    const rw = Math.max(1, w)
    const rh = Math.max(1, h)
    if (!outTex || rw > outW || rh > outH) {
      outTex?.destroy()
      outW = Math.max(outW, rw)
      outH = Math.max(outH, rh)
      outTex = device.createTexture({
        label: 'combat-optics-out',
        size: [outW, outH],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      outView = outTex.createView()
      cachedCompBg = null
    }
    return { tex: outTex, view: outView! }
  }

  const apply = (encoder: GPUCommandEncoder, src: GlowSource, input: CombatOpticsInput | null | undefined): GlowSource => {
    if (dead || !isCombatOpticsActive(input)) {
      lastStats = {
        active: false,
        lastPasses: 0,
        lastBokehPasses: 0,
        lastTransients: 0,
        lastThermalMode: 'off',
        lastEmitterCount: 0,
        lastWakeCount: 0,
      }
      return src
    }
    const inp = input!
    const srcW = Math.max(1, src.size[0])
    const srcH = Math.max(1, src.size[1])
    const alloc = src.allocSize ?? src.size
    const allocW = Math.max(srcW, alloc[0])
    const allocH = Math.max(srcH, alloc[1])
    const depthW = inp.depthSize?.[0] ?? srcW
    const depthH = inp.depthSize?.[1] ?? srcH
    const aspect = srcW / Math.max(1, srcH)

    const out = ensureOut(srcW, srcH)
    const depthView = inp.depth ?? dummyDepth.view
    const hasDepth = inp.depth !== null ? 1 : 0
    const adsBokeh = hasDepth ? Math.max(0, Math.min(1, inp.adsBokeh ?? 0)) : 0
    const runBokeh = adsBokeh > 0.01
    const thermalMode = inp.thermalMode ?? 'off'
    const thermalCode = thermalMode === 'breach' ? 2 : thermalMode === 'thermal' ? 1 : 0
    const reducedFlash = Boolean(inp.reducedFlash)

    // Pack eye-relative 3D thermal/character emitters (f64 subtraction on CPU for SF precision).
    const eye = inp.view.eye
    const rawEmitters = inp.emitters
    const rawEmitCount = rawEmitters ? Math.min(inp.emitterCount ?? rawEmitters.length, rawEmitters.length, MAX_THERMAL_EMITTERS) : 0
    let emitCount = 0
    if (rawEmitters && rawEmitCount > 0) {
      for (let i = 0; i < rawEmitCount; i++) {
        const e = rawEmitters[i]
        if (!e || e.radius <= 0) continue
        const o = emitCount * EMITTER_FLOATS
        const ax = e.ax - eye[0], ay = e.ay - eye[1], az = e.az - eye[2]
        const abx = e.bx - e.ax, aby = e.by - e.ay, abz = e.bz - e.az
        const abLen2 = abx * abx + aby * aby + abz * abz
        const invAbLen2 = 1 / Math.max(abLen2, 1e-5)
        const boundR = Math.sqrt(abLen2) * 0.5 + e.radius * 1.45
        emitterData[o] = ax
        emitterData[o + 1] = ay
        emitterData[o + 2] = az
        emitterData[o + 3] = e.radius
        emitterData[o + 4] = abx
        emitterData[o + 5] = aby
        emitterData[o + 6] = abz
        emitterData[o + 7] = e.heat
        emitterData[o + 8] = e.kind
        emitterData[o + 9] = invAbLen2
        emitterData[o + 10] = boundR
        emitterData[o + 11] = abLen2
        emitCount++
      }
      if (emitCount > 0) {
        device.queue.writeBuffer(emitterBuf, 0, emitterData, 0, emitCount * EMITTER_FLOATS)
      }
    }

    // Pack eye-relative 3D heat-refraction wake segments (disabled under reducedFlash).
    const rawWakes = !reducedFlash ? inp.wakes : undefined
    const rawWakeCount = rawWakes ? Math.min(inp.wakeCount ?? rawWakes.length, rawWakes.length, MAX_HEAT_WAKES) : 0
    let wakeCount = 0
    if (rawWakes && rawWakeCount > 0) {
      for (let i = 0; i < rawWakeCount; i++) {
        const w = rawWakes[i]
        if (!w || w.radius <= 0 || w.heat <= 0.01) continue
        const o = wakeCount * WAKE_FLOATS
        wakeData[o] = w.ax - eye[0]
        wakeData[o + 1] = w.ay - eye[1]
        wakeData[o + 2] = w.az - eye[2]
        wakeData[o + 3] = w.radius
        wakeData[o + 4] = w.bx - eye[0]
        wakeData[o + 5] = w.by - eye[1]
        wakeData[o + 6] = w.bz - eye[2]
        wakeData[o + 7] = w.heat
        wakeCount++
      }
      if (wakeCount > 0) {
        device.queue.writeBuffer(wakeBuf, 0, wakeData, 0, wakeCount * WAKE_FLOATS)
      }
    }

    // Build projected reticle orthonormal basis on CPU (zero per-pixel cross products).
    const ret = hasDepth ? inp.reticle : null
    let rPosX = 0, rPosY = 0, rPosZ = 0, rRad = 0
    let rDirX = 0, rDirY = 0, rDirZ = 1
    let rRightX = 1, rRightY = 0, rRightZ = 0
    let rUpX = 0, rUpY = 1, rUpZ = 0
    let rColR = 0.22, rColG = 1.05, rColB = 0.68
    let rNormX = 0, rNormY = 1, rNormZ = 0
    if (ret && ret.radius > 0.01) {
      rPosX = ret.pos[0] - eye[0]
      rPosY = ret.pos[1] - eye[1]
      rPosZ = ret.pos[2] - eye[2]
      rRad = ret.radius
      const dl = Math.hypot(ret.aimDir[0], ret.aimDir[1], ret.aimDir[2]) || 1
      rDirX = ret.aimDir[0] / dl
      rDirY = ret.aimDir[1] / dl
      rDirZ = ret.aimDir[2] / dl
      const refX = Math.abs(rDirY) < 0.92 ? 0 : 1
      const refY = Math.abs(rDirY) < 0.92 ? 1 : 0
      const refZ = 0
      const cx = refY * rDirZ - refZ * rDirY
      const cy = refZ * rDirX - refX * rDirZ
      const cz = refX * rDirY - refY * rDirX
      const cl = Math.hypot(cx, cy, cz) || 1
      rRightX = cx / cl; rRightY = cy / cl; rRightZ = cz / cl
      rUpX = rDirY * rRightZ - rDirZ * rRightY
      rUpY = rDirZ * rRightX - rDirX * rRightZ
      rUpZ = rDirX * rRightY - rDirY * rRightX
      if (ret.color) { rColR = ret.color[0]; rColG = ret.color[1]; rColB = ret.color[2] }
      rNormX = ret.normal[0]; rNormY = ret.normal[1]; rNormZ = ret.normal[2]
    }

    const srcUvMaxX = srcW / allocW
    const srcUvMaxY = srcH / allocH
    const invAllocX = 1 / allocW
    const invAllocY = 1 / allocH
    const halfW = Math.max(1, Math.ceil(srcW * 0.5))
    const halfH = Math.max(1, Math.ceil(srcH * 0.5))

    if (runBokeh) {
      bokehData[0] = srcW; bokehData[1] = srcH; bokehData[2] = halfW; bokehData[3] = halfH
      bokehData[4] = depthW; bokehData[5] = depthH; bokehData[6] = srcUvMaxX; bokehData[7] = srcUvMaxY
      bokehData[8] = adsBokeh; bokehData[9] = inp.adsFocusDepth ?? 0; bokehData[10] = aspect; bokehData[11] = 11.0
      bokehData[12] = 1; bokehData[13] = 0; bokehData[14] = invAllocX; bokehData[15] = invAllocY
      device.queue.writeBuffer(bokehUbo, 0, bokehData)
    }

    opticsData[0] = srcW; opticsData[1] = srcH; opticsData[2] = depthW; opticsData[3] = depthH
    opticsData[4] = srcUvMaxX; opticsData[5] = srcUvMaxY; opticsData[6] = invAllocX; opticsData[7] = invAllocY
    opticsData[8] = inp.view.right[0]; opticsData[9] = inp.view.right[1]; opticsData[10] = inp.view.right[2]; opticsData[11] = aspect
    opticsData[12] = inp.view.up[0]; opticsData[13] = inp.view.up[1]; opticsData[14] = inp.view.up[2]; opticsData[15] = inp.view.tanHalf
    opticsData[16] = inp.view.forward[0]; opticsData[17] = inp.view.forward[1]; opticsData[18] = inp.view.forward[2]; opticsData[19] = inp.time
    opticsData[20] = adsBokeh; opticsData[21] = thermalCode; opticsData[22] = Math.max(0, Math.min(1, inp.ambientRim ?? 0)); opticsData[23] = Math.max(0, Math.min(1, inp.night ?? 0))
    opticsData[24] = Math.max(0, Math.min(1, inp.hitPulse ?? 0)); opticsData[25] = inp.hitAngleRad ?? 0; opticsData[26] = Math.max(0, Math.min(1, inp.suppression ?? 0)); opticsData[27] = reducedFlash ? 1 : 0
    opticsData[28] = rPosX; opticsData[29] = rPosY; opticsData[30] = rPosZ; opticsData[31] = rRad
    opticsData[32] = rDirX; opticsData[33] = rDirY; opticsData[34] = rDirZ; opticsData[35] = hasDepth
    opticsData[36] = rRightX; opticsData[37] = rRightY; opticsData[38] = rRightZ; opticsData[39] = emitCount
    opticsData[40] = rUpX; opticsData[41] = rUpY; opticsData[42] = rUpZ; opticsData[43] = wakeCount
    opticsData[44] = rColR; opticsData[45] = rColG; opticsData[46] = rColB; opticsData[47] = runBokeh ? 1 : 0
    opticsData[48] = rNormX; opticsData[49] = rNormY; opticsData[50] = rNormZ; opticsData[51] = 0
    device.queue.writeBuffer(opticsUbo, 0, opticsData)

    // ── Declarative Render Graph execution (#1543 two-pass half-res bokeh + composite) ──
    graph.beginFrame()
    const srcHdl = graph.importTexture('combat-optics-src', src.texture, src.color, 'rgba16float')
    const depthHdl = graph.importTexture('combat-optics-depth', null, depthView, 'depth32float')
    const outHdl = graph.importTexture('combat-optics-out', out.tex, out.view, 'rgba16float')
    let bokehOutHdl: ReturnType<RenderGraph['createTransient']> | null = null

    if (runBokeh) {
      const bokehScratchHdl = graph.createTransient({
        label: 'combat-ads-bokeh-x',
        size: [halfW, halfH],
        format: 'rgba16float',
        usage: RG_TRANSIENT_RGBA16F_USAGE,
      })
      bokehOutHdl = graph.createTransient({
        label: 'combat-ads-bokeh-y',
        size: [halfW, halfH],
        format: 'rgba16float',
        usage: RG_TRANSIENT_RGBA16F_USAGE,
      })
      const wgHalfX = (halfW + 7) >>> 3
      const wgHalfY = (halfH + 7) >>> 3

      graph.addPass({
        name: 'combat-ads-bokeh-x',
        kind: 'compute',
        reads: [srcHdl, depthHdl],
        writes: [bokehScratchHdl],
        execute: (ctx) => {
          const dstView = ctx.resolveView(bokehScratchHdl)
          if (!cachedBxBg || cachedBxSrc !== src.color || cachedBxDepth !== depthView || cachedBxDst !== dstView) {
            cachedBxSrc = src.color
            cachedBxDepth = depthView
            cachedBxDst = dstView
            cachedBxBg = device.createBindGroup({
              label: 'combat-bokeh-x-bg',
              layout: bokehLayout,
              entries: [
                { binding: 0, resource: { buffer: bokehUbo } },
                { binding: 1, resource: src.color },
                { binding: 2, resource: depthView },
                { binding: 3, resource: sampler },
                { binding: 4, resource: dstView },
              ],
            })
          }
          const pass = ctx.encoder.beginComputePass({ label: 'combat-ads-bokeh-x' })
          pass.setPipeline(bokehXPipe)
          pass.setBindGroup(0, cachedBxBg)
          pass.dispatchWorkgroups(wgHalfX, wgHalfY, 1)
          pass.end()
        },
      })

      const outBokehRef = bokehOutHdl
      graph.addPass({
        name: 'combat-ads-bokeh-y',
        kind: 'compute',
        reads: [bokehScratchHdl, depthHdl],
        writes: [outBokehRef],
        execute: (ctx) => {
          const inView = ctx.resolveView(bokehScratchHdl)
          const dstView = ctx.resolveView(outBokehRef)
          if (!cachedByBg || cachedBySrc !== inView || cachedByDepth !== depthView || cachedByDst !== dstView) {
            cachedBySrc = inView
            cachedByDepth = depthView
            cachedByDst = dstView
            cachedByBg = device.createBindGroup({
              label: 'combat-bokeh-y-bg',
              layout: bokehLayout,
              entries: [
                { binding: 0, resource: { buffer: bokehUbo } },
                { binding: 1, resource: inView },
                { binding: 2, resource: depthView },
                { binding: 3, resource: sampler },
                { binding: 4, resource: dstView },
              ],
            })
          }
          const pass = ctx.encoder.beginComputePass({ label: 'combat-ads-bokeh-y' })
          pass.setPipeline(bokehYPipe)
          pass.setBindGroup(0, cachedByBg)
          pass.dispatchWorkgroups(wgHalfX, wgHalfY, 1)
          pass.end()
        },
      })
    }

    const compReads = bokehOutHdl !== null ? [srcHdl, depthHdl, bokehOutHdl] : [srcHdl, depthHdl]
    const wgFullX = (srcW + 7) >>> 3
    const wgFullY = (srcH + 7) >>> 3

    graph.addPass({
      name: 'combat-optics-composite',
      kind: 'compute',
      reads: compReads,
      writes: [outHdl],
      sideEffect: true,
      execute: (ctx) => {
        const bokView = bokehOutHdl !== null ? ctx.resolveView(bokehOutHdl) : dummyColor.view
        if (
          !cachedCompBg
          || cachedCompSrc !== src.color
          || cachedCompDepth !== depthView
          || cachedCompBokeh !== bokView
          || cachedCompOut !== out.view
        ) {
          cachedCompSrc = src.color
          cachedCompDepth = depthView
          cachedCompBokeh = bokView
          cachedCompOut = out.view
          cachedCompBg = device.createBindGroup({
            label: 'combat-optics-comp-bg',
            layout: opticsLayout,
            entries: [
              { binding: 0, resource: { buffer: opticsUbo } },
              { binding: 1, resource: src.color },
              { binding: 2, resource: depthView },
              { binding: 3, resource: bokView },
              { binding: 4, resource: sampler },
              { binding: 5, resource: { buffer: emitterBuf } },
              { binding: 6, resource: { buffer: wakeBuf } },
              { binding: 7, resource: out.view },
            ],
          })
        }
        const pass = ctx.encoder.beginComputePass({ label: 'combat-optics-composite' })
        pass.setPipeline(opticsPipe)
        pass.setBindGroup(0, cachedCompBg)
        pass.dispatchWorkgroups(wgFullX, wgFullY, 1)
        pass.end()
      },
    })

    const rgStats = graph.execute(encoder)
    lastStats = {
      active: true,
      lastPasses: rgStats.compiledPassCount,
      lastBokehPasses: runBokeh ? 2 : 0,
      lastTransients: rgStats.virtualCount,
      lastThermalMode: thermalMode,
      lastEmitterCount: emitCount,
      lastWakeCount: wakeCount,
    }

    outSource.texture = out.tex
    outSource.color = out.view
    outSizeScratch[0] = srcW; outSizeScratch[1] = srcH
    outAllocScratch[0] = outW; outAllocScratch[1] = outH
    if (src.bloomSize) {
      outBloomSizeScratch[0] = src.bloomSize[0]; outBloomSizeScratch[1] = src.bloomSize[1]
      outSource.bloomSize = outBloomSizeScratch
    } else {
      outSource.bloomSize = undefined
    }
    if (src.bloomAllocSize) {
      outBloomAllocScratch[0] = src.bloomAllocSize[0]; outBloomAllocScratch[1] = src.bloomAllocSize[1]
      outSource.bloomAllocSize = outBloomAllocScratch
    } else {
      outSource.bloomAllocSize = undefined
    }
    return outSource
  }

  return {
    apply,
    stats: () => lastStats,
    destroy: () => {
      if (dead) return
      dead = true
      graph.destroy()
      bokehUbo.destroy()
      opticsUbo.destroy()
      emitterBuf.destroy()
      wakeBuf.destroy()
      dummyDepth.tex.destroy()
      dummyColor.tex.destroy()
      outTex?.destroy()
      outTex = null
      outView = null
    },
  }
}
