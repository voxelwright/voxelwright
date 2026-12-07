// Analytic overhead catenary wire renderer (#836).
// Replaces jagged, stair-stepped 10 cm voxel overhead trolley/utility wires with smooth, depth-tested,
// screen-space anti-aliased catenary ribbons drawn directly into the linear HDR scene buffer inside the
// shared `overlay-tbdr` pass (before froxel fog, TAA, and bloom), with anchor-relative f64->f32 precision,
// minimum pixel half-width floor (Phone Wire AA), sunlit golden-hour cylindrical rim, atmospheric haze
// attenuation, and exact camera motion vectors for ghost-free TSR/TAA accumulation.
import { FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'

/** Subdivisions along each pole-to-pole / hanger-to-hanger catenary span (`2 * (N + 1)` strip verts/span). */
export const CATENARY_SEGMENTS = 12
export const CATENARY_STRIP_VERTS = 2 * (CATENARY_SEGMENTS + 1)
/** Maximum instanced wire spans rendered in one frame (32 bytes/span -> 128 KB GPU buffer). */
export const MAX_CATENARY_SPANS = 4096
/** Default light-space wire shadow map resolution (texels per cascade side; 512 on constrained/phone). */
export const DEFAULT_WIRE_SHADOW_RESOLUTION = 1024
export const WIRE_SHADOW_CASCADE_COUNT = 2 as const
/** Half-width/height of Cascade 0 (28 m, 5.5 cm texels @ 1024) and Cascade 1 (102.4 m, 20 cm texels @ 1024) in 10 cm cells. */
export const WIRE_SHADOW_CASCADE_RADII: readonly [number, number] = [280, 1024]
/** Half-depth span along the sun ray for each wire shadow cascade in 10 cm cells. */
export const WIRE_SHADOW_DEPTH_HALVES: readonly [number, number] = [2400, 3600]
const INSTANCE_FLOATS = 8 // 2 x vec4f (32 bytes)
const UNIFORM_FLOATS = 56 // 224 bytes (16-byte aligned)
const WIRE_SHADOW_UNIFORM_FLOATS = 44 // 176 bytes (3 header vec4 + 2 cascades * 4 vec4, 16-byte aligned)
export const WIRE_SHADOW_UNIFORM_BYTES = WIRE_SHADOW_UNIFORM_FLOATS * 4

/** Default visual tuning constants (pixels / cells) exposed for tests and calibration. */
export const CATENARY_DEFAULTS = {
  /** Minimum core half-width in render pixels so thin wires stay crisp without bloating in the far corridor. */
  minHalfPx: 0.58,
  /** Soft anti-aliasing fringe added outside `coreHalfPx` in render pixels. */
  aaPadPx: 0.50,
  /** Distance (cells, 10 cm) where far overhead wires begin tapering smoothly into skyline haze (150 m). */
  fadeStart: 1500,
  /** Distance (cells, 10 cm) where far overhead wires finish fading out inside the loaded L0 tile boundary (275 m). */
  maxDist: 2750,
  /** Maximum atmospheric fog blend applied to distant wires (`froxelFog` also runs after `overlay-tbdr`, so cap low to keep dark silhouettes crisp in golden-hour/morning light). */
  fogMax: 0.18,
} as const

/** Default analytic wire shadow tuning constants (exposed for tests and calibration). */
export const WIRE_SHADOW_DEFAULTS = {
  /** Beer-Lambert optical strength for a single full-coverage cable shadow at nominal street height (~52% direct sun attenuation at midday). */
  opticalStrength: 0.78,
  /** Minimum direct-sun visibility floor inside overlapping wire penumbras (real 3 cm cables never cast a 0.0 pitch-black umbra on the street). */
  minVisFloor: 0.24,
  /** Solar angular-diameter penumbra softening slope per 10 cm cell of ray distance beyond 5 m. */
  rayPenumbraSlope: 0.0032,
  /** Outer cascade blend fraction between Cascade 0 and Cascade 1. */
  cascadeBlendFraction: 0.15,
  /** Outer fade fraction at the edge of Cascade 1 so shadows dissolve invisibly to 1.0. */
  outerFadeFraction: 0.15,
} as const

export interface CatenaryWiresOptions {
  /** Resolution per cascade side of the 2-cascade light-space `rg16float` wire shadow map (default `1024`). */
  readonly shadowResolution?: number
}

/** Pure CPU evaluation of a catenary span at parameter `t` in `[0, 1]` (matches WGSL vertex shader exactly). */
export function evalCatenaryPoint(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  sagCells: number,
  t: number,
): [number, number, number] {
  const s = Math.max(0, Math.min(1, t))
  const drop = 4 * s * (1 - s) * sagCells
  return [
    ax + (bx - ax) * s,
    ay + (by - ay) * s - drop,
    az + (bz - az) * s,
  ]
}

/** Default parabolic catenary sag (cells) for a horizontal span of `lengthCells` (10 cm cells). */
export function catenarySagForLength(lengthCells: number): number {
  return Math.max(0.12, Math.min(3.2, lengthCells * lengthCells * 0.000025))
}

export interface CatenaryLighting {
  /** Unit direction toward the sun (or moon at night). */
  readonly sunDir: readonly [number, number, number]
  /** Linear HDR direct sun colour (from `march.overlaySun`). */
  readonly sunColor: readonly [number, number, number]
  /** Linear HDR ambient sky colour (from `march.overlayAmbient`). */
  readonly ambientColor: readonly [number, number, number]
  /** Linear HDR horizon / fog in-scatter colour matching the scene's sky & froxel haze. */
  readonly hazeColor: readonly [number, number, number]
  /** Atmospheric extinction coefficient per cell (10 cm). */
  readonly hazeDensity: number
  /** Fog/haze onset distance in cells (10 cm), matching `froxelFog` `nearDist`. */
  readonly hazeNear: number
  /** Daylight factor `0..1`. */
  readonly day: number
  /** Golden-hour low-sun factor `0..1`. */
  readonly goldenLow: number
  /** Optional override for minimum screen-space half-width in pixels (default `0.78`). */
  readonly minHalfPx?: number
  /** Optional override for far fade start/end distances in cells. */
  readonly fadeStart?: number
  readonly maxDist?: number
}

export interface CatenaryWiresStats {
  readonly spans: number
  readonly segments: number
  readonly active: boolean
  readonly uploads: number
  readonly shadowActive: boolean
  readonly shadowResolution: number
  readonly shadowRenders: number
}

export interface CatenaryWires {
  /**
   * Updates the anchored GPU instance buffer from a flat stride-8 span array
   * `[ax, ay, az, bx, by, bz, sagCells, radiusCells, ...]` in world cells (10 cm).
   * Subtracts `anchor` in f64 before writing f32 GPU instances so SF coordinates never jitter.
   */
  setSpans(spans: readonly number[], anchor: readonly [number, number, number]): number
  /**
   * Updates and renders the 2-cascade texel-snapped light-space analytic wire shadow map (`rg16float`)
   * storing coverage (`R`) and coverage-weighted signed sun-axis offset (`G`) for `march-shade.ts`.
   * Re-rasterizes only cascades whose snapped origin, sun direction, or span upload changed.
   */
  renderShadows(
    encoder: GPUCommandEncoder,
    eye: readonly [number, number, number],
    sunDir: readonly [number, number, number],
    marchAnchor: readonly [number, number, number],
    strength: number,
  ): boolean
  /** Uploads camera, lighting, and temporal uniforms before `overlay-tbdr` begins; returns true when spans will draw. */
  prepare(
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): boolean
  /** Records the single instanced triangle-strip draw call into an active `(to.color, to.depth[, velocity])` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Standalone draw helper for unit tests and isolated GPU harnesses. */
  draw(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    velocityView?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): void
  /** Uniform buffer (`WireShadowUniforms`, anchored to `marchAnchor`) for `@group(3)` in `march-shade.ts`. */
  readonly shadowUniformBuffer: GPUBuffer
  /** 2-cascade `rg16float` `2d-array` view (`R = coverage`, `G = coverage * wireSunOffsetCells`) for `march-shade.ts`. */
  readonly shadowTextureView: GPUTextureView
  /** Linear clamp-to-edge sampler for `sampleCatenaryWireShadow`. */
  readonly shadowSampler: GPUSampler
  readonly shadowActive: boolean
  readonly count: number
  stats(): CatenaryWiresStats
  clear(): void
  destroy(): void
}

/**
 * Generates WGSL bindings for `WIRE_SHADOW_WGSL`:
 *   - `@binding(start + 0)` `wireShadow`: `var<uniform> WireShadowUniforms`
 *   - `@binding(start + 1)` `wireShadowTex`: `texture_2d_array<f32>`
 *   - `@binding(start + 2)` `wireShadowSamp`: `sampler`
 */
export function wireShadowBindings(group: number, startBinding = 9): string {
  return /* wgsl */ `
@group(${group}) @binding(${startBinding}) var<uniform> wireShadow: WireShadowUniforms;
@group(${group}) @binding(${startBinding + 1}) var wireShadowTex: texture_2d_array<f32>;
@group(${group}) @binding(${startBinding + 2}) var wireShadowSamp: sampler;
`
}

const WIRE_SHADOW_STRUCTS_WGSL = /* wgsl */ `
struct WireShadowCascade {
  // xyz: texel-snapped cascade origin relative to active anchor (cells), w: 1.0 / radius
  originInvR: vec4f,
  // xyz: light-space right axis U, w: texelSize (cells)
  axisUTexel: vec4f,
  // xyz: light-space up axis V, w: 1.0 / (2.0 * depthHalf)
  axisVInvDepth: vec4f,
  // xyz: light-space toward-sun axis S, w: depthHalf (cells)
  axisSDepthHalf: vec4f,
}

struct WireShadowUniforms {
  // x: activeStrength (0..1, 0 = disabled), y: resolution, z: invResolution, w: cascadeBlendFraction
  params: vec4f,
  // xyz: unit sun direction (toward sun), w: opticalStrength
  sunInfo: vec4f,
  // x: pcfRadiusTexels, y: outerFadeFraction, z: minVisFloor, w: rayPenumbraSlope
  filterParams: vec4f,
  cascades: array<WireShadowCascade, 2>,
}
`

/**
 * Reusable Safari/Metal-safe WGSL sampling library for analytic overhead catenary wire shadows.
 *
 * Requires `wireShadowBindings(group, startBinding)` in the host shader module (`march-shade.ts`).
 * Uses `textureSampleLevel(..., 0.0)` (safe inside non-uniform branches) with a 4-tap rotated-grid
 * bilinear filter on the coverage-weighted `(cov, cov * wireS)` map, ensuring exact depth recovery
 * across filter edges without empty-texel depth pollution, plus solar angular-diameter penumbra
 * softening by sun-ray distance (`wireS - surfS`).
 *
 * Exports:
 *   - `sampleCatenaryWireShadow(posRelMarch: vec3f, worldNormal: vec3f) -> f32`
 *     Returns direct-sun visibility in `[minVisFloor, 1.0]`; multiply into `sunVis` so shadowed
 *     surfaces, overcast skies, and night frames are never double-darkened.
 */
export const WIRE_SHADOW_WGSL = /* wgsl */ `
${WIRE_SHADOW_STRUCTS_WGSL}

fn wireShadowSampleCascade(layer: i32, posRel: vec3f, worldNormal: vec3f) -> f32 {
  let c = wireShadow.cascades[layer];
  let rel = (posRel + worldNormal * 0.15) - c.originInvR.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let surfS = dot(rel, c.axisSDepthHalf.xyz);
  let uvCenter = vec2f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5);
  let invRes = wireShadow.params.z;
  let pcfStep = wireShadow.filterParams.x * invRes * select(1.0, 0.65, layer > 0);
  let uvMin = vec2f(invRes * 0.5);
  let uvMax = vec2f(1.0 - invRes * 0.5);

  let t0 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f(-0.375, -0.875) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t1 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f( 0.875, -0.375) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t2 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f(-0.875,  0.375) * pcfStep, uvMin, uvMax), layer, 0.0);
  let t3 = textureSampleLevel(wireShadowTex, wireShadowSamp, clamp(uvCenter + vec2f( 0.375,  0.875) * pcfStep, uvMin, uvMax), layer, 0.0);
  let sumCov = t0.x + t1.x + t2.x + t3.x;
  let sumWS = t0.y + t1.y + t2.y + t3.y;

  var vis = 1.0;
  if (sumCov > 0.002) {
    let cov = sumCov * 0.25;
    let wireS = sumWS / sumCov;
    let rayDist = wireS - surfS;
    let downSun = smoothstep(1.0, 6.0, rayDist);
    let distAtten = 1.0 / (1.0 + max(rayDist - 50.0, 0.0) * wireShadow.filterParams.w);
    let farRayFade = 1.0 - smoothstep(550.0, 950.0, rayDist);
    let tau = cov * downSun * distAtten * farRayFade * wireShadow.params.x * wireShadow.sunInfo.w;
    vis = clamp(exp(-tau), wireShadow.filterParams.z, 1.0);
  }
  return vis;
}

fn sampleCatenaryWireShadow(posRel: vec3f, worldNormal: vec3f) -> f32 {
  var vis = 1.0;
  if (wireShadow.params.x > 0.001 && wireShadow.sunInfo.y > 0.03) {
    let c0 = wireShadow.cascades[0];
    let rel0 = posRel - c0.originInvR.xyz;
    let ext0 = max(abs(dot(rel0, c0.axisUTexel.xyz)), abs(dot(rel0, c0.axisVInvDepth.xyz))) * c0.originInvR.w;

    let c1 = wireShadow.cascades[1];
    let rel1 = posRel - c1.originInvR.xyz;
    let ext1 = max(abs(dot(rel1, c1.axisUTexel.xyz)), abs(dot(rel1, c1.axisVInvDepth.xyz))) * c1.originInvR.w;

    let margin = max(wireShadow.filterParams.x + 1.0, 2.5) * wireShadow.params.z;
    let edge = 1.0 - margin;
    if (ext1 < edge) {
      let blendStart = max(0.0, edge - wireShadow.params.w);
      if (ext0 <= blendStart) {
        vis = wireShadowSampleCascade(0, posRel, worldNormal);
      } else if (ext0 < edge) {
        let s0 = wireShadowSampleCascade(0, posRel, worldNormal);
        let s1 = wireShadowSampleCascade(1, posRel, worldNormal);
        vis = mix(s0, s1, smoothstep(blendStart, edge, ext0));
      } else {
        vis = wireShadowSampleCascade(1, posRel, worldNormal);
      }
      let fadeStart = max(0.0, edge - wireShadow.filterParams.y);
      if (ext1 > fadeStart) {
        vis = mix(vis, 1.0, smoothstep(fadeStart, edge, ext1));
      }
    }
  }
  return vis;
}
`

/** Light-space orthographic analytic catenary wire shadow caster shader (`rg16float`, additive coverage + weighted sun-offset). */
export const CATENARY_WIRE_SHADOW_CASTER_WGSL = /* wgsl */ `
${WIRE_SHADOW_STRUCTS_WGSL}

struct WireCascadeSelect {
  index: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> wireShadow: WireShadowUniforms;
@group(0) @binding(1) var<uniform> wireCascadeSel: WireCascadeSelect;

struct ShadowOut {
  @builtin(position) pos: vec4f,
  @location(0) edgeCells: f32,
  @location(1) coreHalf: f32,
  @location(2) aaPad: f32,
  @location(3) energyScale: f32,
  @location(4) sPos: f32,
}

const SHADOW_SEGMENTS = ${CATENARY_SEGMENTS}u;

@vertex fn vs_shadow(
  @builtin(vertex_index) vid: u32,
  @location(0) aSag: vec4f,
  @location(1) bRad: vec4f,
) -> ShadowOut {
  let c = wireShadow.cascades[wireCascadeSel.index];
  let segIdx = vid >> 1u;
  let side = select(-1.0, 1.0, (vid & 1u) != 0u);
  let t = f32(segIdx) / f32(SHADOW_SEGMENTS);

  let sag = aSag.w;
  let p = mix(aSag.xyz, bRad.xyz, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
  let tanRaw = (bRad.xyz - aSag.xyz) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
  let tanLen = length(tanRaw);
  let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

  let rel = p - c.originInvR.xyz;
  let uPos = dot(rel, c.axisUTexel.xyz);
  let vPos = dot(rel, c.axisVInvDepth.xyz);
  let sPos = clamp(dot(rel, c.axisSDepthHalf.xyz), -c.axisSDepthHalf.w, c.axisSDepthHalf.w);

  let tanUV = vec2f(dot(tanW, c.axisUTexel.xyz), dot(tanW, c.axisVInvDepth.xyz));
  let tanUVLen = length(tanUV);
  let perpUV = select(vec2f(1.0, 0.0), vec2f(-tanUV.y, tanUV.x) / max(tanUVLen, 1e-5), tanUVLen > 1e-4);

  // Energy-conserving light-space AA: keep every cable at least ~1 texel wide so diagonal shadows
  // never break into dashes or shimmer, while scaling peak optical density inversely with widening
  // so Cascade 1 stays soft and subtle instead of bloating into thick dark bars.
  let texelSize = c.axisUTexel.w;
  let physHalf = max(bRad.w, 0.15) + 0.35;
  let minCoreHalf = texelSize * 0.90;
  let aaPad = texelSize * 0.95;
  let coreHalf = max(physHalf, minCoreHalf);
  let drawHalf = coreHalf + aaPad;
  let energyScale = clamp(physHalf / coreHalf, 0.24, 1.0);

  let uvCorner = vec2f(uPos, vPos) + perpUV * (side * drawHalf);
  var out: ShadowOut;
  out.pos = vec4f(uvCorner.x * c.originInvR.w, uvCorner.y * c.originInvR.w, 0.5, 1.0);
  out.edgeCells = side * drawHalf;
  out.coreHalf = coreHalf;
  out.aaPad = aaPad;
  out.energyScale = energyScale;
  out.sPos = sPos;
  return out;
}

@fragment fn fs_shadow(in: ShadowOut) -> @location(0) vec4f {
  let d = abs(in.edgeCells);
  let profile = 1.0 - smoothstep(in.coreHalf * 0.12, in.coreHalf + in.aaPad, d);
  let cov = profile * in.energyScale;
  return vec4f(cov, cov * in.sPos, 0.0, 0.0);
}
`

export const CATENARY_WIRES_WGSL = /* wgsl */ `
struct CatenaryU {
  eyeRel: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, goldenLow: f32,
  sunDir: vec3f, hasPrevCam: f32,
  sunColor: vec3f, hazeNear: f32,
  ambientColor: vec3f, hazeDensity: f32,
  hazeColor: vec3f, maxDist: f32,
  viewport: vec2f, jitter: vec2f,
  minHalfPx: f32, aaPadPx: f32, fadeStart: f32, fogMax: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: CatenaryU;
@group(0) @binding(1) var faced: texture_depth_2d;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) edgePx: f32,
  @location(1) coreHalfPx: f32,
  @location(2) coverage: f32,
  @location(3) dist: f32,
  @location(4) tanW: vec3f,
  @location(5) sideDir: vec3f,
  @location(6) viewDir: vec3f,
  @location(7) curClip: vec4f,
  @location(8) prevClip: vec4f,
}

const NEAR_Z = ${NEAR}.0;
const FAR_Z = ${FAR}.0;
const SEGMENTS = ${CATENARY_SEGMENTS}u;

@vertex fn vs(
  @builtin(vertex_index) vid: u32,
  @location(0) aSag: vec4f,
  @location(1) bRad: vec4f,
) -> Out {
  let segIdx = vid >> 1u;
  let side = select(-1.0, 1.0, (vid & 1u) != 0u);
  let t = f32(segIdx) / f32(SEGMENTS);

  let sag = aSag.w;
  let p = mix(aSag.xyz, bRad.xyz, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
  let tanRaw = (bRad.xyz - aSag.xyz) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
  let tanLen = length(tanRaw);
  let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

  let rel = p - u.eyeRel;
  let dist = max(length(rel), 1.0);
  let viewDir = rel / dist;
  let dCenter = dot(rel, u.forward);

  let perpRaw = cross(tanW, viewDir);
  let perpLen = length(perpRaw);
  let fbRaw = cross(tanW, u.up);
  let fbLen = length(fbRaw);
  let sideDir = select(
    select(u.right, fbRaw / max(fbLen, 1e-5), fbLen > 1e-4),
    perpRaw / max(perpLen, 1e-5),
    perpLen > 1e-4,
  );

  // Phone-wire AA: enforce a solid opaque core in the foreground/midground so bright HDR sunlit
  // parapets (4-6 linear) cannot bleed through, while progressively thinning screen-space width
  // with distance so parallel pairs stay delicate hairlines instead of merging into a heavy band.
  let safeD = max(dCenter, NEAR_Z);
  let pixelWorld = (2.0 * safeD * u.tanHalf) / max(u.viewport.y, 1.0);
  let physHalfPx = bRad.w / max(pixelWorld, 1e-5);
  let distFade = 1.0 - smoothstep(u.fadeStart, u.maxDist, dist);
  let distThin = smoothstep(450.0, 2200.0, dist);
  let effMinHalfPx = mix(u.minHalfPx, u.minHalfPx * 0.62, distThin);
  let coreHalfPx = max(physHalfPx, effMinHalfPx);
  let drawHalfPx = coreHalfPx + mix(u.aaPadPx, u.aaPadPx * 0.76, distThin);
  let worldHalf = drawHalfPx * pixelWorld;
  let coverage = distFade;

  let pCorner = p + sideDir * (side * worldHalf);
  let relCorner = pCorner - u.eyeRel;
  let d = dot(relCorner, u.forward);
  let clip = vec4f(
    dot(relCorner, u.right) / (u.tanHalf * u.aspect),
    dot(relCorner, u.up) / u.tanHalf,
    FAR_Z / (FAR_Z - NEAR_Z) * (d - NEAR_Z),
    d,
  );

  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitter.x * clip.w, clip.y - u.jitter.y * clip.w, clip.z, clip.w);
  out.prevClip = u.prevViewProj * vec4f(pCorner, 1.0);
  out.edgePx = side * drawHalfPx;
  out.coreHalfPx = coreHalfPx;
  out.coverage = coverage;
  out.dist = dist;
  out.tanW = tanW;
  out.sideDir = sideDir;
  out.viewDir = viewDir;
  return out;
}

fn evalWireFs(in: Out) -> vec4f {
  // Respect reversed-Z farModel depth when a distant skyline tower occludes the wire.
  let fsize = textureDimensions(faced);
  if (fsize.x > 1u) {
    let behind = textureLoad(faced, min(vec2u(in.pos.xy), fsize - 1u), 0);
    if (behind > in.pos.w * 1.004) { discard; }
  }
  let distPx = abs(in.edgePx);
  // Crisp hairline AA: keep centerline fully opaque while tapering cleanly to zero across the fringe.
  let aaEdge = 1.0 - smoothstep(max(0.0, in.coreHalfPx - 0.10), in.coreHalfPx + 0.50, distPx);
  let alpha = clamp(aaEdge * in.coverage, 0.0, 1.0);
  if (alpha < 0.008) { discard; }

  let vDir = normalize(in.viewDir);
  let tDir = normalize(in.tanW);
  let sDir = normalize(in.sideDir);
  let uCross = clamp(in.edgePx / max(in.coreHalfPx, 0.5), -1.0, 1.0);
  let zCyl = sqrt(max(0.0, 1.0 - uCross * uCross));
  let nCyl = normalize(sDir * uCross - vDir * zCyl);
  let ndl = max(dot(nCyl, u.sunDir), 0.0);

  // Dark weathered steel/oxidized copper overhead cable shaded in linear HDR on the scene's shared
  // light scale. Keep the core dark so backlit morning & golden-hour wires stay crisp graphic
  // silhouettes against bright facades and haze, with only a delicate sunlit edge rim.
  let upFace = clamp(nCyl.y * 0.5 + 0.5, 0.0, 1.0);
  let baseAlbedo = vec3f(0.014, 0.015, 0.018);
  var col = baseAlbedo * (u.ambientColor * (0.45 + 0.55 * upFace) + u.sunColor * (0.15 + 0.85 * ndl) * 0.42);

  // Delicate grazing specular + edge-only golden-hour rim (zero washout on the cable core).
  let halfVec = normalize(u.sunDir - vDir);
  let th = dot(tDir, halfVec);
  let sinTH = sqrt(max(0.0, 1.0 - th * th));
  let edgeMask = pow(abs(uCross), 2.0);
  let specCyl = pow(sinTH, 36.0) * (0.045 + 0.055 * u.goldenLow);
  let sunAlign = pow(max(dot(vDir, u.sunDir), 0.0), 5.0);
  let rim = edgeMask * (specCyl + 0.032 * sunAlign * u.goldenLow);
  col += u.sunColor * rim + u.ambientColor * (0.012 * upFace * edgeMask);

  // Restrained aerial perspective lift (froxelFog also runs after overlay-tbdr, so avoid washing
  // backlit morning/golden-hour mid-distance wires out to pale tan).
  let hazeDist = max(0.0, in.dist - u.hazeNear);
  let fogT = clamp(1.0 - exp(-hazeDist * u.hazeDensity), 0.0, u.fogMax);
  col = mix(col, u.hazeColor, fogT);

  // Premultiplied alpha for smooth coverage AA over linear HDR sky and buildings.
  return vec4f(col * alpha, alpha);
}

struct WireVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalWireFs(in);
}

@fragment fn fs_vel(in: Out) -> WireVelOut {
  let col = evalWireFs(in);
  if (u.hasPrevCam < 0.5) { return WireVelOut(col, vec2f(0.0)); }
  if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) { return WireVelOut(col, vec2f(2.0, 2.0)); }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return WireVelOut(col, prevUV - curUV);
}
`

export async function createCatenaryWires(
  device: GPUDevice,
  format: GPUTextureFormat,
  options: CatenaryWiresOptions = {},
): Promise<CatenaryWires> {
  const shadowRes = Math.max(64, Math.floor(options.shadowResolution ?? DEFAULT_WIRE_SHADOW_RESOLUTION))
  const [module, shadowModule] = await Promise.all([
    shader(device, 'catenary-wires', CATENARY_WIRES_WGSL),
    shader(device, 'catenary-wire-shadows', CATENARY_WIRE_SHADOW_CASTER_WGSL),
  ])
  const bgl = device.createBindGroupLayout({
    label: 'catenary-wires-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ label: 'catenary-wires-layout', bindGroupLayouts: [bgl] })
  const instanceBufferLayout: GPUVertexBufferLayout = {
    arrayStride: INSTANCE_FLOATS * 4,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' },
      { shaderLocation: 1, offset: 16, format: 'float32x4' },
    ],
  }
  const vertexState: GPUVertexState = {
    module,
    entryPoint: 'vs',
    buffers: [instanceBufferLayout],
  }
  const colorTarget: GPUColorTargetState = {
    format,
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    },
  }
  const depthStencil: GPUDepthStencilState = {
    format: 'depth24plus',
    depthWriteEnabled: false,
    depthCompare: 'less',
  }

  const shadowBgl = device.createBindGroupLayout({
    label: 'catenary-wire-shadows-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ],
  })
  const shadowPipelineLayout = device.createPipelineLayout({
    label: 'catenary-wire-shadows-layout',
    bindGroupLayouts: [shadowBgl],
  })
  const shadowColorTarget: GPUColorTargetState = {
    format: 'rg16float',
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    },
  }

  const [pipeline, pipelineVel, shadowPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      label: 'catenary-wires',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs', targets: [colorTarget] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil,
    }),
    device.createRenderPipelineAsync({
      label: 'catenary-wires-vel',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs_vel', targets: [colorTarget, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil,
    }),
    device.createRenderPipelineAsync({
      label: 'catenary-wire-shadows',
      layout: shadowPipelineLayout,
      vertex: { module: shadowModule, entryPoint: 'vs_shadow', buffers: [instanceBufferLayout] },
      fragment: { module: shadowModule, entryPoint: 'fs_shadow', targets: [shadowColorTarget] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    }),
  ])

  const uniformBuf = device.createBuffer({
    label: 'catenary-wires-u',
    size: UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const instanceBuf = device.createBuffer({
    label: 'catenary-wires-inst',
    size: MAX_CATENARY_SPANS * INSTANCE_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const dummyDepthTex = device.createTexture({
    label: 'catenary-wires-dummy-depth',
    size: [1, 1],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const dummyDepthView = dummyDepthTex.createView()

  // 2-cascade light-space analytic wire shadow map (`rg16float`: R = cov, G = cov * wireSunOffsetCells).
  const shadowTex = device.createTexture({
    label: 'catenary-wire-shadows-tex',
    size: [shadowRes, shadowRes, WIRE_SHADOW_CASCADE_COUNT],
    format: 'rg16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const shadowTextureView = shadowTex.createView({
    label: 'catenary-wire-shadows-array-view',
    dimension: '2d-array',
    baseArrayLayer: 0,
    arrayLayerCount: WIRE_SHADOW_CASCADE_COUNT,
  })
  const shadowCascadeViews: readonly [GPUTextureView, GPUTextureView] = [
    shadowTex.createView({ label: 'catenary-wire-shadows-c0', dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }),
    shadowTex.createView({ label: 'catenary-wire-shadows-c1', dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 }),
  ]
  const shadowSampler = device.createSampler({
    label: 'catenary-wire-shadows-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })
  const shadowCasterUniformBuf = device.createBuffer({
    label: 'catenary-wire-shadows-caster-u',
    size: WIRE_SHADOW_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shadowRecvUniformBuf = device.createBuffer({
    label: 'catenary-wire-shadows-recv-u',
    size: WIRE_SHADOW_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shadowCascadeSelBufs: readonly [GPUBuffer, GPUBuffer] = [
    device.createBuffer({ label: 'catenary-wire-shadows-sel-0', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    device.createBuffer({ label: 'catenary-wire-shadows-sel-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
  ]
  device.queue.writeBuffer(shadowCascadeSelBufs[0], 0, new Uint32Array([0, 0, 0, 0]))
  device.queue.writeBuffer(shadowCascadeSelBufs[1], 0, new Uint32Array([1, 0, 0, 0]))
  const shadowBindGroups: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'catenary-wire-shadows-bg-0',
      layout: shadowBgl,
      entries: [
        { binding: 0, resource: { buffer: shadowCasterUniformBuf } },
        { binding: 1, resource: { buffer: shadowCascadeSelBufs[0] } },
      ],
    }),
    device.createBindGroup({
      label: 'catenary-wire-shadows-bg-1',
      layout: shadowBgl,
      entries: [
        { binding: 0, resource: { buffer: shadowCasterUniformBuf } },
        { binding: 1, resource: { buffer: shadowCascadeSelBufs[1] } },
      ],
    }),
  ]
  const shadowPassDescs: readonly [GPURenderPassDescriptor, GPURenderPassDescriptor] = [
    {
      label: 'catenary-wire-shadows-c0',
      colorAttachments: [{ view: shadowCascadeViews[0], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    },
    {
      label: 'catenary-wire-shadows-c1',
      colorAttachments: [{ view: shadowCascadeViews[1], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    },
  ]

  const uData = new Float32Array(UNIFORM_FLOATS)
  const instData = new Float32Array(MAX_CATENARY_SPANS * INSTANCE_FLOATS)
  const shadowCasterData = new Float32Array(new ArrayBuffer(WIRE_SHADOW_UNIFORM_BYTES))
  const shadowRecvData = new Float32Array(new ArrayBuffer(WIRE_SHADOW_UNIFORM_BYTES))
  const shadowTexelSizes: readonly [number, number] = [
    (2 * WIRE_SHADOW_CASCADE_RADII[0]) / shadowRes,
    (2 * WIRE_SHADOW_CASCADE_RADII[1]) / shadowRes,
  ]
  // Static shadow uniform header constants (shared by caster & receiver buffers).
  for (const buf of [shadowCasterData, shadowRecvData]) {
    buf[0] = 0 // activeStrength
    buf[1] = shadowRes
    buf[2] = 1 / shadowRes
    buf[3] = WIRE_SHADOW_DEFAULTS.cascadeBlendFraction
    buf[7] = WIRE_SHADOW_DEFAULTS.opticalStrength
    buf[8] = 0.75 // pcfRadiusTexels (updated per sun elevation)
    buf[9] = WIRE_SHADOW_DEFAULTS.outerFadeFraction
    buf[10] = WIRE_SHADOW_DEFAULTS.minVisFloor
    buf[11] = WIRE_SHADOW_DEFAULTS.rayPenumbraSlope
  }
  device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData)

  const bindCache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const getBindGroup = (depthView: GPUTextureView): GPUBindGroup => {
    let bg = bindCache.get(depthView)
    if (!bg) {
      bg = device.createBindGroup({
        label: 'catenary-wires-bg',
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: depthView },
        ],
      })
      bindCache.set(depthView, bg)
    }
    return bg
  }

  let spanAnchor: [number, number, number] = [0, 0, 0]
  let spanCount = 0
  let uploads = 0
  let prepared = false
  let preparedWriteVel = false
  let preparedBg: GPUBindGroup | null = null
  let shadowActive = false
  let shadowRenders = 0
  let shadowRecvDirty = true
  const renderedGen: [number, number] = [-1, -1]
  const renderedOrigins: [[number, number, number], [number, number, number]] = [
    [NaN, NaN, NaN],
    [NaN, NaN, NaN],
  ]
  const renderedSun: [number, number, number] = [NaN, NaN, NaN]
  const lastRecvAnchor: [number, number, number] = [NaN, NaN, NaN]
  let lastRecvStrength = -1

  const renderShadows: CatenaryWires['renderShadows'] = (encoder, eye, sunDir, marchAnchor, strength) => {
    const slen = Math.hypot(sunDir[0], sunDir[1], sunDir[2])
    const sx = slen > 1e-6 ? sunDir[0] / slen : 0
    const sy = slen > 1e-6 ? sunDir[1] / slen : 1
    const sz = slen > 1e-6 ? sunDir[2] / slen : 0
    const clampedStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0
    if (spanCount <= 0 || clampedStrength <= 0.005 || sy <= 0.03) {
      if (shadowActive || lastRecvStrength !== 0) {
        shadowRecvData[0] = 0
        device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData, 0, 4)
        shadowActive = false
        lastRecvStrength = 0
      }
      return false
    }

    // Orthonormal right-handed light basis (u, v, s) with u x v = s, matching sun.ts & dynamic-shadows.ts.
    const across = Math.hypot(sz, sx)
    let ux: number, uy: number, uz: number
    if (across > 1e-4) {
      ux = sz / across
      uy = 0
      uz = -sx / across
    } else {
      ux = 1
      uy = 0
      uz = 0
    }
    const vx = sy * uz - sz * uy
    const vy = sz * ux - sx * uz
    const vz = sx * uy - sy * ux

    const lowSun = Math.max(0, Math.min(1, 1 - (sy - 0.12) / 0.55))
    const pcfRadiusTexels = 0.65 + 1.05 * lowSun
    const sunChanged =
      !Number.isFinite(renderedSun[0]) ||
      Math.hypot(sx - renderedSun[0], sy - renderedSun[1], sz - renderedSun[2]) > 1e-4

    const ex = eye[0], ey = eye[1], ez = eye[2]
    const eyeU = ex * ux + ey * uy + ez * uz
    const eyeV = ex * vx + ey * vy + ez * vz
    const eyeS = ex * sx + ey * sy + ez * sz

    let dirtyMask = 0
    for (let c = 0; c < WIRE_SHADOW_CASCADE_COUNT; c++) {
      const radius = WIRE_SHADOW_CASCADE_RADII[c]
      const depthHalf = WIRE_SHADOW_DEPTH_HALVES[c]
      const texelSize = shadowTexelSizes[c]
      const depthSnap = texelSize * 16

      // Texel-snap cascade origin in light space (f64) so wire shadows never crawl or shimmer while driving.
      const cu = Math.floor(eyeU / texelSize) * texelSize
      const cv = Math.floor(eyeV / texelSize) * texelSize
      const cs = Math.floor(eyeS / depthSnap) * depthSnap

      const ox = ux * cu + vx * cv + sx * cs
      const oy = uy * cu + vy * cv + sy * cs
      const oz = uz * cu + vz * cv + sz * cs

      const ro = renderedOrigins[c]
      const originChanged =
        sunChanged ||
        renderedGen[c] !== uploads ||
        Math.abs(ox - ro[0]) > 1e-4 ||
        Math.abs(oy - ro[1]) > 1e-4 ||
        Math.abs(oz - ro[2]) > 1e-4
      if (originChanged) {
        dirtyMask |= 1 << c
        ro[0] = ox; ro[1] = oy; ro[2] = oz
        renderedGen[c] = uploads
      }

      const base = 12 + c * 16
      // Anchor-relative origins subtracted in f64 (Rendering Rule 3: zero absolute f32 SF coords on GPU).
      shadowCasterData[base + 0] = ox - spanAnchor[0]
      shadowCasterData[base + 1] = oy - spanAnchor[1]
      shadowCasterData[base + 2] = oz - spanAnchor[2]
      shadowCasterData[base + 3] = 1 / radius
      shadowRecvData[base + 0] = ox - marchAnchor[0]
      shadowRecvData[base + 1] = oy - marchAnchor[1]
      shadowRecvData[base + 2] = oz - marchAnchor[2]
      shadowRecvData[base + 3] = 1 / radius

      shadowCasterData[base + 4] = ux; shadowCasterData[base + 5] = uy; shadowCasterData[base + 6] = uz; shadowCasterData[base + 7] = texelSize
      shadowRecvData[base + 4] = ux; shadowRecvData[base + 5] = uy; shadowRecvData[base + 6] = uz; shadowRecvData[base + 7] = texelSize

      const invDepth = 1 / (2 * depthHalf)
      shadowCasterData[base + 8] = vx; shadowCasterData[base + 9] = vy; shadowCasterData[base + 10] = vz; shadowCasterData[base + 11] = invDepth
      shadowRecvData[base + 8] = vx; shadowRecvData[base + 9] = vy; shadowRecvData[base + 10] = vz; shadowRecvData[base + 11] = invDepth

      shadowCasterData[base + 12] = sx; shadowCasterData[base + 13] = sy; shadowCasterData[base + 14] = sz; shadowCasterData[base + 15] = depthHalf
      shadowRecvData[base + 12] = sx; shadowRecvData[base + 13] = sy; shadowRecvData[base + 14] = sz; shadowRecvData[base + 15] = depthHalf
    }

    if (dirtyMask !== 0) {
      renderedSun[0] = sx; renderedSun[1] = sy; renderedSun[2] = sz
      shadowCasterData[0] = clampedStrength
      shadowCasterData[4] = sx; shadowCasterData[5] = sy; shadowCasterData[6] = sz
      shadowCasterData[8] = pcfRadiusTexels
      device.queue.writeBuffer(shadowCasterUniformBuf, 0, shadowCasterData)
      for (let c = 0; c < WIRE_SHADOW_CASCADE_COUNT; c++) {
        if ((dirtyMask & (1 << c)) === 0) continue
        const pass = encoder.beginRenderPass(shadowPassDescs[c])
        pass.setViewport(0, 0, shadowRes, shadowRes, 0, 1)
        pass.setScissorRect(0, 0, shadowRes, shadowRes)
        pass.setPipeline(shadowPipeline)
        pass.setBindGroup(0, shadowBindGroups[c])
        pass.setVertexBuffer(0, instanceBuf, 0, spanCount * INSTANCE_FLOATS * 4)
        pass.draw(CATENARY_STRIP_VERTS, spanCount)
        pass.end()
        shadowRenders++
      }
    }

    const anchorChanged =
      marchAnchor[0] !== lastRecvAnchor[0] ||
      marchAnchor[1] !== lastRecvAnchor[1] ||
      marchAnchor[2] !== lastRecvAnchor[2]
    const strengthChanged = Math.abs(clampedStrength - lastRecvStrength) > 1e-4
    if (dirtyMask !== 0 || anchorChanged || strengthChanged || shadowRecvDirty || !shadowActive) {
      shadowRecvData[0] = clampedStrength
      shadowRecvData[4] = sx; shadowRecvData[5] = sy; shadowRecvData[6] = sz
      shadowRecvData[8] = pcfRadiusTexels
      device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData)
      lastRecvAnchor[0] = marchAnchor[0]; lastRecvAnchor[1] = marchAnchor[1]; lastRecvAnchor[2] = marchAnchor[2]
      lastRecvStrength = clampedStrength
      shadowRecvDirty = false
    }

    shadowActive = true
    return true
  }

  const prepare: CatenaryWires['prepare'] = (to, view, lighting, faced = null, temporal) => {
    if (spanCount <= 0) {
      prepared = false
      return false
    }
    const aspect = to.size[0] / Math.max(1, to.size[1])
    // Subtract spanAnchor in f64 so San Francisco coordinates stay sub-millimetre accurate in f32.
    const ex = view.eye[0] - spanAnchor[0]
    const ey = view.eye[1] - spanAnchor[1]
    const ez = view.eye[2] - spanAnchor[2]
    const slen = Math.hypot(lighting.sunDir[0], lighting.sunDir[1], lighting.sunDir[2]) || 1

    uData[0] = ex; uData[1] = ey; uData[2] = ez; uData[3] = view.tanHalf
    uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = aspect
    uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = lighting.day
    uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = lighting.goldenLow
    uData[16] = lighting.sunDir[0] / slen; uData[17] = lighting.sunDir[1] / slen; uData[18] = lighting.sunDir[2] / slen
    uData[19] = temporal?.prevView ? 1 : 0
    uData[20] = lighting.sunColor[0]; uData[21] = lighting.sunColor[1]; uData[22] = lighting.sunColor[2]; uData[23] = lighting.hazeNear
    uData[24] = lighting.ambientColor[0]; uData[25] = lighting.ambientColor[1]; uData[26] = lighting.ambientColor[2]; uData[27] = lighting.hazeDensity
    uData[28] = lighting.hazeColor[0]; uData[29] = lighting.hazeColor[1]; uData[30] = lighting.hazeColor[2]; uData[31] = lighting.maxDist ?? CATENARY_DEFAULTS.maxDist
    uData[32] = to.size[0]; uData[33] = to.size[1]
    uData[34] = temporal?.ndcJitter[0] ?? 0; uData[35] = temporal?.ndcJitter[1] ?? 0
    uData[36] = lighting.minHalfPx ?? CATENARY_DEFAULTS.minHalfPx
    uData[37] = CATENARY_DEFAULTS.aaPadPx
    uData[38] = lighting.fadeStart ?? CATENARY_DEFAULTS.fadeStart
    uData[39] = CATENARY_DEFAULTS.fogMax

    if (temporal?.prevView) {
      const pv = temporal.prevView
      const prevLocal: View = {
        ...pv,
        eye: [pv.eye[0] - spanAnchor[0], pv.eye[1] - spanAnchor[1], pv.eye[2] - spanAnchor[2]],
      }
      uData.set(viewProjection(prevLocal, temporal.prevAspect, NEAR, FAR), 40)
    } else {
      uData.fill(0, 40, 56)
    }

    device.queue.writeBuffer(uniformBuf, 0, uData)
    preparedWriteVel = Boolean(temporal?.writeVelocity)
    preparedBg = getBindGroup(faced ?? dummyDepthView)
    prepared = true
    return true
  }

  const record: CatenaryWires['record'] = (pass) => {
    if (!prepared || spanCount <= 0 || !preparedBg) return
    pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
    pass.setBindGroup(0, preparedBg)
    pass.setVertexBuffer(0, instanceBuf, 0, spanCount * INSTANCE_FLOATS * 4)
    pass.draw(CATENARY_STRIP_VERTS, spanCount)
  }

  return {
    setSpans(spans, anchor) {
      const ax0 = anchor[0], ay0 = anchor[1], az0 = anchor[2]
      spanAnchor = [ax0, ay0, az0]
      const n = Math.min(MAX_CATENARY_SPANS, Math.floor(spans.length / INSTANCE_FLOATS))
      for (let i = 0; i < n; i++) {
        const s = i * INSTANCE_FLOATS
        instData[s] = spans[s] - ax0
        instData[s + 1] = spans[s + 1] - ay0
        instData[s + 2] = spans[s + 2] - az0
        instData[s + 3] = spans[s + 6] // sagCells
        instData[s + 4] = spans[s + 3] - ax0
        instData[s + 5] = spans[s + 4] - ay0
        instData[s + 6] = spans[s + 5] - az0
        instData[s + 7] = spans[s + 7] // radiusCells
      }
      spanCount = n
      if (n > 0) {
        device.queue.writeBuffer(instanceBuf, 0, instData.subarray(0, n * INSTANCE_FLOATS))
        uploads++
      } else {
        renderedGen[0] = -1
        renderedGen[1] = -1
        shadowRecvDirty = true
      }
      return n
    },
    renderShadows,
    prepare,
    record,
    draw(encoder, to, view, lighting, faced = null, velocityView = null, temporal) {
      const effTemporal = velocityView && temporal ? temporal : temporal ? { ...temporal, writeVelocity: false } : undefined
      if (!prepare(to, view, lighting, faced, effTemporal)) return
      const colorAttachments: GPURenderPassColorAttachment[] = [{ view: to.color, loadOp: 'load', storeOp: 'store' }]
      if (velocityView && effTemporal?.writeVelocity) {
        colorAttachments.push({ view: velocityView, loadOp: 'load', storeOp: 'store' })
      }
      const pass = encoder.beginRenderPass({
        label: 'catenary-wires-pass',
        colorAttachments,
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      record(pass)
      pass.end()
    },
    shadowUniformBuffer: shadowRecvUniformBuf,
    shadowTextureView,
    shadowSampler,
    get shadowActive() { return shadowActive },
    get count() { return spanCount },
    stats() {
      return {
        spans: spanCount,
        segments: spanCount * CATENARY_SEGMENTS,
        active: prepared && spanCount > 0,
        uploads,
        shadowActive,
        shadowResolution: shadowRes,
        shadowRenders,
      }
    },
    clear() {
      spanCount = 0
      prepared = false
      renderedGen[0] = -1
      renderedGen[1] = -1
      shadowRecvDirty = true
      if (shadowActive || lastRecvStrength !== 0) {
        shadowRecvData[0] = 0
        device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData, 0, 4)
        shadowActive = false
        lastRecvStrength = 0
      }
    },
    destroy() {
      uniformBuf.destroy()
      instanceBuf.destroy()
      dummyDepthTex.destroy()
      shadowTex.destroy()
      shadowCasterUniformBuf.destroy()
      shadowRecvUniformBuf.destroy()
      shadowCascadeSelBufs[0].destroy()
      shadowCascadeSelBufs[1].destroy()
    },
  }
}
