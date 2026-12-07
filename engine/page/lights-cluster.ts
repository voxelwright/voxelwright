// Standalone GPU Compute 3D Frustum Light Clustering with Textured Gobo Projection (#165, #601).
//
// Bins up to 512+ dynamic point, spot, neon, skyline-video, headlight, searchlight, and blast
// lights on the GPU into a 16 x 9 x 24 (3,456 clusters) 3D view-frustum grid with logarithmic
// Z-slices, zero CPU binning overhead, and zero per-frame JS heap allocations:
//   Pass 1 (cs_cluster_bounds): builds view-space AABBs for all 3,456 frustum clusters (dirty-cached
//          on projection changes: tanHalf, aspect, zNear, zFar).
//   Pass 2 (cs_cluster_cull): cooperatively batches lights into workgroup shared memory, transforms
//          into positive-forward view space (+X right, +Y up, +Z forward), performs exact
//          sphere-vs-AABB + tight spherical-sector spot culling, and compacts matching light indices
//          into a global atomic index pool with strict overflow guards.
//   Gobo Atlas (`goboAtlasTexture`, 128x128x8 `rgba8unorm-srgb`) + sidecar `goboBuffer` (32 B/light):
//          projects textured beam patterns (asymmetric ECE automotive low/high-beam headlights,
//          Fresnel searchlights, 16:9 cinema washes, storefront neon slats, street lanterns, and
//          live 2x2 skyline video quadrant washes) via `CLUSTER_GOBO_WGSL` + `clusterGoboBindings()`.
//
// Units: 1 cell = 0.1 m (10 cells = 1 m), matching engine/page/lights.ts, march.ts, and probe/gpu.ts.
// Screen UV: (0, 0) top-left -> (1, 1) bottom-right, matching march.ts, fog.ts, and sky-lut.ts.
import { shader } from '../probe/gpu.ts'
import { lightBudget } from './light-budget.ts'
import {
  projectSkylineQuadrantLights,
  type SkylineAreaLight,
  type SkylineQuadrantRadiance,
  type SkylineScreenPlacement,
} from './youtube-skyline.ts'

export type ClusterVec3 = readonly [number, number, number]

export const CLUSTER_X = 16
export const CLUSTER_Y = 9
export const CLUSTER_Z = 24
export const CLUSTER_COUNT = CLUSTER_X * CLUSTER_Y * CLUSTER_Z

export const MAX_CLUSTER_LIGHTS = 512
export const MAX_SUPPORTED_CLUSTER_LIGHTS = 1024
export const MAX_LIGHTS_PER_CLUSTER = 64
export const CLUSTER_INDEX_POOL_SIZE = CLUSTER_COUNT * 32
export const CLUSTER_LIGHT_BYTES = 64
export const CLUSTER_GOBO_BYTES = 32
export const GOBO_ATLAS_SIZE = 128
export const GOBO_ATLAS_LAYERS = 8

/** Default clustered depth bounds in cells (5 cells = 0.5 m, 4000 cells = 400 m). */
export const DEFAULT_CLUSTER_Z_NEAR = 5.0
export const DEFAULT_CLUSTER_Z_FAR = 4000.0

/** Light category codes matching engine/page/lights.ts + city-scale emissive categories (#601). */
export const CLUSTER_LIGHT_CAR = 0
export const CLUSTER_LIGHT_STREET = 1
export const CLUSTER_LIGHT_EXTRA = 2
export const CLUSTER_LIGHT_NEON = 3
export const CLUSTER_LIGHT_VIDEO = 4
export const CLUSTER_LIGHT_BLAST = 5
export type ClusterLightKind =
  | typeof CLUSTER_LIGHT_CAR
  | typeof CLUSTER_LIGHT_STREET
  | typeof CLUSTER_LIGHT_EXTRA
  | typeof CLUSTER_LIGHT_NEON
  | typeof CLUSTER_LIGHT_VIDEO
  | typeof CLUSTER_LIGHT_BLAST

/** Textured gobo atlas layer indices (`goboAtlasTexture`, 128x128x8 `rgba8unorm-srgb`). */
export const GOBO_NONE = 0
export const GOBO_HEADLIGHT_LOW = 1
export const GOBO_HEADLIGHT_HIGH = 2
export const GOBO_SEARCHLIGHT = 3
export const GOBO_CINEMA_WASH = 4
export const GOBO_NEON_SIGN = 5
export const GOBO_STREET_LANTERN = 6
export const GOBO_LIVE_VIDEO = 7
export type ClusterGoboPattern =
  | typeof GOBO_NONE
  | typeof GOBO_HEADLIGHT_LOW
  | typeof GOBO_HEADLIGHT_HIGH
  | typeof GOBO_SEARCHLIGHT
  | typeof GOBO_CINEMA_WASH
  | typeof GOBO_NEON_SIGN
  | typeof GOBO_STREET_LANTERN
  | typeof GOBO_LIVE_VIDEO

export interface ClusterGoboConfig {
  /** Gobo atlas layer index (`GOBO_HEADLIGHT_LOW`, `GOBO_SEARCHLIGHT`, `GOBO_CINEMA_WASH`, `GOBO_LIVE_VIDEO`, etc.). */
  readonly pattern: ClusterGoboPattern
  /** World-space projector "up" axis used to orient the gobo horizon/roll (default `[0, 1, 0]`). */
  readonly up?: ClusterVec3
  /** Tangent of half vertical projection cone angle (defaults to `tan(acos(cosOuter))` of the light). */
  readonly tanHalfSpread?: number
  /** Width / height aspect ratio of the projected gobo (defaults by pattern: 1.85 headlight, 16/9 cinema, 1.0 searchlight). */
  readonly aspect?: number
  /** Pattern blend strength in `[0, 1]` (default `1.0`). */
  readonly strength?: number
  /** Optional pattern rotation angle in radians (e.g. slowly spinning searchlight iris, default `0`). */
  readonly phase?: number
}

/** Sentinel `spotCosOuter` value for omnidirectional point lights (matches lights.ts `< -1.5`). */
const POINT_COS_OUTER = -2.0
const POINT_COS_INNER = -1.0

const PARAMS_BYTES = 28 * 4 // 7 x vec4 (112 bytes)
const LIGHT_FLOATS = 16 // 4 x vec4f (64 bytes)
const GOBO_FLOATS = 8 // 2 x vec4f (32 bytes)
const AABB_BYTES = 32 // 2 x vec4f (minPoint, maxPoint)
const CELL_BYTES = 8 // 2 x u32 (offset, count)
const COUNTER_BYTES = 16 // 4 x atomic<u32> (globalOffset, overflows, maxPerCluster, activeClusters)

const WG_X = 4
const WG_Y = 4
const WG_Z = 4
const DISPATCH_X = Math.ceil(CLUSTER_X / WG_X)
const DISPATCH_Y = Math.ceil(CLUSTER_Y / WG_Y)
const DISPATCH_Z = Math.ceil(CLUSTER_Z / WG_Z)

/**
 * Exact logarithmic depth-to-Z-slice mapping (matching WGSL `depthToClusterZ`).
 * `linearDepth` is positive forward distance along the camera view axis in cells.
 */
export function depthToClusterZ(
  linearDepth: number,
  zNear = DEFAULT_CLUSTER_Z_NEAR,
  zFar = DEFAULT_CLUSTER_Z_FAR,
): number {
  if (linearDepth <= zNear) return 0
  if (linearDepth >= zFar) return CLUSTER_Z - 1
  const scale = CLUSTER_Z / Math.log(zFar / zNear)
  const slice = Math.floor(Math.log(linearDepth / zNear) * scale)
  return Math.max(0, Math.min(CLUSTER_Z - 1, slice))
}

/**
 * Exact inverse of `depthToClusterZ`: returns the near-plane depth (cells) of slice boundary `slice`
 * in `[0, CLUSTER_Z]`, matching WGSL `clusterZToDepth`.
 */
export function clusterZToDepth(
  slice: number,
  zNear = DEFAULT_CLUSTER_Z_NEAR,
  zFar = DEFAULT_CLUSTER_Z_FAR,
): number {
  return zNear * Math.pow(zFar / zNear, slice / CLUSTER_Z)
}

export interface ClusterCameraParams {
  /** Camera eye position in world space (cells). Anchor passed to `beginFrame()` is subtracted automatically. */
  readonly eye: ClusterVec3
  /** Unit camera forward direction (Y-up world space). */
  readonly forward: ClusterVec3
  /** Unit camera right direction (Y-up world space). */
  readonly right: ClusterVec3
  /** Unit camera up direction (Y-up world space). */
  readonly up: ClusterVec3
  /** Tangent of half vertical field of view (`Math.tan(fovY / 2)`). */
  readonly tanHalf: number
  /** Viewport aspect ratio (`width / height`). */
  readonly aspect: number
  /** Near depth of cluster slice 0 in cells (default: 5.0 = 0.5 m). */
  readonly zNear?: number
  /** Far depth of cluster slice CLUSTER_Z in cells (default: 4000.0 = 400 m). */
  readonly zFar?: number
}

export interface ClusterTimingWrites {
  readonly bounds?: GPUComputePassTimestampWrites
  readonly cull?: GPUComputePassTimestampWrites
}

export interface ClusteredLightsStats {
  readonly lightCount: number
  readonly pointCount: number
  readonly spotCount: number
  readonly goboCount: number
  readonly maxLights: number
  readonly clusterCount: number
  readonly indexPoolCapacity: number
  readonly boundsDispatches: number
  readonly cullDispatches: number
}

export interface ClusteredLights {
  readonly maxLights: number
  readonly indexPoolCapacity: number
  readonly paramsBuffer: GPUBuffer
  readonly lightsBuffer: GPUBuffer
  readonly clusterBoundsBuffer: GPUBuffer
  readonly clusterGridBuffer: GPUBuffer
  readonly lightIndexBuffer: GPUBuffer
  readonly counterBuffer: GPUBuffer
  /** Sidecar per-light gobo projection metadata buffer (`maxLights * 32` bytes). */
  readonly goboBuffer: GPUBuffer
  /** 128x128x8 `rgba8unorm-srgb` textured gobo atlas (headlights, searchlights, cinema washes, live video). */
  readonly goboAtlasTexture: GPUTexture
  /** 2D-array view of `goboAtlasTexture` for binding with `clusterGoboBindings()`. */
  readonly goboAtlasView: GPUTextureView
  /** Linear clamp-to-edge sampler for `goboAtlasView`. */
  readonly goboSampler: GPUSampler
  /** Begins a zero-GC frame of light staging. Optional `anchor` matches march.ts chunk anchoring. */
  beginFrame(anchorX?: number, anchorY?: number, anchorZ?: number): void
  /** Stages an omnidirectional point light. Returns its slot index, or -1 if full. */
  addPoint(
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    sourceRadius?: number,
    shadowId?: number,
    kind?: ClusterLightKind,
    flags?: number,
  ): number
  /** Stages a directional spot light (with optional textured gobo projector). Returns its slot index, or -1 if full. */
  addSpot(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    r: number, g: number, b: number,
    radius: number,
    cosOuter: number,
    cosInner: number,
    sourceRadius?: number,
    shadowId?: number,
    kind?: ClusterLightKind,
    flags?: number,
    gobo?: ClusterGoboConfig,
  ): number
  /** Attaches or updates a textured gobo projector on an already-staged light slot (zero-GC). */
  setGobo(lightIndex: number, gobo: ClusterGoboConfig): void
  /** Stages an automotive headlight beam with ECE low-beam cutoff or high-beam gobo projection. */
  addHeadlight(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    upX: number, upY: number, upZ: number,
    r: number, g: number, b: number,
    radius: number,
    highBeam?: boolean,
    sourceRadius?: number,
    shadowId?: number,
  ): number
  /** Stages a theatrical / aviation searchlight with Fresnel lens gobo & optional rotation phase (rad). */
  addSearchlight(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    upX: number, upY: number, upZ: number,
    r: number, g: number, b: number,
    radius: number,
    halfAngleRad: number,
    phaseRad?: number,
    shadowId?: number,
  ): number
  /** Stages a directional storefront neon sign wash with `GOBO_NEON_SIGN` projection. */
  addNeonArea(
    px: number, py: number, pz: number,
    nx: number, ny: number, nz: number,
    upX: number, upY: number, upZ: number,
    r: number, g: number, b: number,
    radius: number,
    aspect?: number,
    sourceRadius?: number,
  ): number
  /** Stages a high-energy HDR explosion / blast flash point light (`CLUSTER_LIGHT_BLAST`). */
  addBlastFlash(
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    sourceRadius?: number,
  ): number
  /**
   * Projects live 2x2 skyscraper video quadrant radiance into up to 4 clustered cinema-wash area lights
   * and updates the live video gobo atlas layer (`GOBO_LIVE_VIDEO`) with zero per-frame allocations.
   */
  addSkylineVideoLights(
    radiance: SkylineQuadrantRadiance,
    placement: SkylineScreenPlacement,
    gain?: number,
  ): number
  /** Updates the dynamic `GOBO_LIVE_VIDEO` atlas layer (layer 7) from extracted 2x2 quadrant radiance. */
  updateVideoGobo(radiance: SkylineQuadrantRadiance): void
  /** Uploads staged lights & gobo metadata to GPU buffers (called automatically by `dispatch()` if dirty). */
  upload(queue?: GPUQueue): void
  /** Runs dirty-cached `cs_cluster_bounds` (if projection changed) and `cs_cluster_cull` on `encoder`. */
  dispatch(encoder: GPUCommandEncoder, cameraParams: ClusterCameraParams, timing?: ClusterTimingWrites): void
  /** Forces `cs_cluster_bounds` to recompute on the next `dispatch()`. */
  invalidateBounds(): void
  /** Returns current frame light counts and cumulative compute dispatch counts. */
  stats(): ClusteredLightsStats
  /** Releases all GPU buffers & textures owned by this clustering module. */
  destroy(): void
}

/**
 * Generates standard WGSL resource bindings for `CLUSTER_LIGHTS_WGSL` in the chosen bind group.
 * Consumers (`march-shade.ts`, etc.) may call this or declare the four identifiers
 * (`clusterParams`, `clusterLights`, `clusterGrid`, `clusterLightIndices`) at custom slots.
 */
export function clusterLightsBindings(group = 1, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<uniform> clusterParams: ClusterParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read> clusterLights: array<ClusterLight>;
@group(${group}) @binding(${baseBinding + 2}) var<storage, read> clusterGrid: array<ClusterCell>;
@group(${group}) @binding(${baseBinding + 3}) var<storage, read> clusterLightIndices: array<u32>;
`
}

/**
 * Generates opt-in WGSL resource bindings for textured gobo beam projection (`CLUSTER_GOBO_WGSL`),
 * layered beside `clusterLightsBindings()` without altering existing 4-binding consumers.
 */
export function clusterGoboBindings(group = 2, baseBinding = 4): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<storage, read> clusterGobos: array<ClusterGobo>;
@group(${group}) @binding(${baseBinding + 1}) var clusterGoboAtlas: texture_2d_array<f32>;
@group(${group}) @binding(${baseBinding + 2}) var clusterGoboSampler: sampler;
`
}

const SHARED_STRUCTS_WGSL = /* wgsl */ `
struct ClusterParams {
  // xyz: anchor-relative camera eye (cells), w: tanHalf
  eyeTanHalf: vec4f,
  // xyz: unit camera forward, w: aspect
  fwdAspect: vec4f,
  // xyz: unit camera right, w: zNear (cells)
  rightNear: vec4f,
  // xyz: unit camera up, w: zFar (cells)
  upFar: vec4f,
  // x: zScale = CLUSTER_Z / log(zFar / zNear), y: 1 / CLUSTER_X, z: 1 / CLUSTER_Y, w: f32(CLUSTER_Z)
  sliceParams: vec4f,
  // x: active lightCount, y: maxLightsPerCluster, z: indexPoolCapacity, w: clusterCount
  counts: vec4u,
  // x: CLUSTER_X, y: CLUSTER_Y, z: CLUSTER_Z, w: pad
  dims: vec4u,
}

struct ClusterLight {
  // xyz: anchor-relative world position (cells), w: radius (cells)
  posRange: vec4f,
  // rgb: linear HDR radiance, w: spotCosOuter (< -1.5 for omnidirectional point light)
  colorType: vec4f,
  // xyz: unit spot direction (world space), w: spotCosInner
  dirInner: vec4f,
  // x: sourceRadius (cells), y: shadowId / occludeFlag, z: kind, w: flags / pad
  extra: vec4f,
}

struct ClusterCell {
  offset: u32,
  count: u32,
}
`

/**
 * Reusable WGSL 3D clustered light lookup & energy-conserving GGX PBR evaluation library
 * ready for drop-in integration into `march-shade.ts` (Wave 2C).
 *
 * Expects bindings `clusterParams`, `clusterLights`, `clusterGrid`, and `clusterLightIndices`
 * (see `clusterLightsBindings()`).
 */
export const CLUSTER_LIGHTS_WGSL = /* wgsl */ `
${SHARED_STRUCTS_WGSL}

const CLUSTER_PI: f32 = 3.14159265359;
const CLUSTER_INV_PI: f32 = 0.31830988618;

// Logarithmic depth -> Z-slice index in [0, CLUSTER_Z - 1]. Exact match with TS depthToClusterZ.
fn depthToClusterZ(linearDepth: f32) -> u32 {
  let zNear = clusterParams.rightNear.w;
  let zFar = clusterParams.upFar.w;
  if (linearDepth <= zNear) { return 0u; }
  if (linearDepth >= zFar) { return clusterParams.dims.z - 1u; }
  let slice = floor(log(linearDepth / zNear) * clusterParams.sliceParams.x);
  return u32(clamp(slice, 0.0, f32(clusterParams.dims.z - 1u)));
}

// Exact inverse of depthToClusterZ: depth (cells) of slice boundary in [0, CLUSTER_Z].
fn clusterZToDepth(slice: f32) -> f32 {
  let zNear = clusterParams.rightNear.w;
  let zFar = clusterParams.upFar.w;
  return zNear * pow(zFar / zNear, slice / clusterParams.sliceParams.w);
}

// Screen UV in [0, 1]^2 (top-left origin) and positive linear depth -> (cx, cy, cz).
fn clusterCoordFor(uv: vec2f, linearDepth: f32) -> vec3u {
  let cx = u32(clamp(floor(uv.x * f32(clusterParams.dims.x)), 0.0, f32(clusterParams.dims.x - 1u)));
  let cy = u32(clamp(floor(uv.y * f32(clusterParams.dims.y)), 0.0, f32(clusterParams.dims.y - 1u)));
  let cz = depthToClusterZ(linearDepth);
  return vec3u(cx, cy, cz);
}

// Flat 3D cluster index for screen UV in [0, 1]^2 and positive linear depth (cells).
fn clusterIndexFor(uv: vec2f, linearDepth: f32) -> u32 {
  let c = clusterCoordFor(uv, linearDepth);
  return (c.z * clusterParams.dims.y + c.y) * clusterParams.dims.x + c.x;
}

// Single-light energy-conserving GGX + Schlick Fresnel + smooth distance windowing:
//   att = pow(saturate(1 - (d/r)^4), 2) / (d^2 + 1)
fn evalClusterLightGGX(
  light: ClusterLight,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
) -> vec3f {
  let toL = light.posRange.xyz - worldPos;
  let d2 = dot(toL, toL);
  let radius = max(light.posRange.w, 1e-4);
  let r2 = radius * radius;
  if (d2 <= 1e-8 || d2 >= r2) { return vec3f(0.0); }

  let invD = inverseSqrt(d2);
  let L = toL * invD;
  let NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) { return vec3f(0.0); }

  var spot = 1.0;
  let cosOuter = light.colorType.w;
  if (cosOuter > -1.5) {
    let cosAngle = dot(-L, light.dirInner.xyz);
    if (cosAngle <= cosOuter) { return vec3f(0.0); }
    let cosInner = max(light.dirInner.w, cosOuter + 1e-4);
    let t = clamp((cosAngle - cosOuter) / (cosInner - cosOuter), 0.0, 1.0);
    spot = t * t * (3.0 - 2.0 * t);
  }

  // Smooth windowed inverse-square falloff: pow(saturate(1 - (d/r)^4), 2) / (d^2 + 1)
  let norm2 = d2 / r2;
  let win = clamp(1.0 - norm2 * norm2, 0.0, 1.0);
  let att = (win * win) / (d2 + 1.0);

  let NdotV = max(dot(N, V), 1e-4);
  let hRaw = L + V;
  let hLen = length(hRaw);
  let H = select(N, hRaw / hLen, hLen > 1e-5);
  let NdotH = max(dot(N, H), 0.0);
  let VdotH = max(dot(V, H), 0.0);

  let r = clamp(roughness, 0.045, 1.0);
  let alpha = r * r;
  let a2 = alpha * alpha;

  // Trowbridge-Reitz GGX normal distribution
  let denomD = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / max(CLUSTER_PI * denomD * denomD, 1e-7);

  // Height-correlated Smith-GGX visibility (G / (4 * NdotV * NdotL))
  let visV = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
  let visL = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
  let Vis = 0.5 / max(visV + visL, 1e-5);

  // Schlick Fresnel with dielectric F0 = 0.04
  let m = clamp(metallic, 0.0, 1.0);
  let f0 = mix(vec3f(0.04), albedo, m);
  let oneMinusVH = 1.0 - VdotH;
  let f2 = oneMinusVH * oneMinusVH;
  let F = f0 + (vec3f(1.0) - f0) * (f2 * f2 * oneMinusVH);

  // Energy-conserving Lambertian diffuse + microfacet specular
  let kD = (vec3f(1.0) - F) * (1.0 - m);
  let diffuse = kD * albedo * CLUSTER_INV_PI;
  let specular = (D * Vis) * F;

  let radiance = light.colorType.rgb * (att * spot);
  return (diffuse + specular) * radiance * NdotL;
}

// Evaluates all clustered lights affecting the 3D frustum cluster at (uv, linearDepth).
fn evalClusteredLightsGGX(
  worldPos: vec3f,
  normal: vec3f,
  viewDir: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  uv: vec2f,
  linearDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linearDepth <= 0.0 || linearDepth > clusterParams.upFar.w) {
    return vec3f(0.0);
  }
  let idx = clusterIndexFor(uv, linearDepth);
  let cell = clusterGrid[idx];
  if (cell.count == 0u) {
    return vec3f(0.0);
  }
  let N = normalize(normal);
  let V = normalize(viewDir);
  var sum = vec3f(0.0);
  let endIdx = min(cell.offset + cell.count, clusterParams.counts.z);
  for (var i = cell.offset; i < endIdx; i++) {
    let lightIdx = clusterLightIndices[i];
    sum += evalClusterLightGGX(clusterLights[lightIdx], worldPos, N, V, albedo, roughness, metallic);
  }
  return sum;
}
`

/**
 * Reusable WGSL Textured Gobo Projection extension layered on top of `CLUSTER_LIGHTS_WGSL` (#601).
 *
 * Expects `clusterGobos`, `clusterGoboAtlas`, and `clusterGoboSampler` (see `clusterGoboBindings()`),
 * plus `CLUSTER_LIGHTS_WGSL` and `clusterLightsBindings()` already declared in the module.
 * Uses `textureSampleLevel` exclusively so it is 100% valid inside branches, loops, and compute shaders.
 */
export const CLUSTER_GOBO_WGSL = /* wgsl */ `
struct ClusterGobo {
  // xyz: world-space projector up axis (orienting headlight cutoff / cinema horizon), w: tanHalfSpread (0 = no gobo)
  upSpread: vec4f,
  // x: gobo atlas layer (1..7, 0 = none), y: aspect (width / height), z: strength (0..1), w: phase rotation (rad)
  projection: vec4f,
}

// Projects worldPos into the light's oriented gobo plane and returns linear RGB transmittance from clusterGoboAtlas.
fn sampleClusterGobo(light: ClusterLight, gobo: ClusterGobo, worldPos: vec3f) -> vec3f {
  var tint = vec3f(1.0);
  let layerF = gobo.projection.x;
  let tanHalf = gobo.upSpread.w;
  let strength = clamp(gobo.projection.z, 0.0, 1.0);
  if (layerF >= 0.5 && tanHalf > 1e-4 && strength > 1e-3) {
    let fromL = worldPos - light.posRange.xyz;
    let d2 = dot(fromL, fromL);
    if (d2 > 1e-6) {
      let dir = fromL * inverseSqrt(d2);
      let fwd = normalize(light.dirInner.xyz);
      let zProj = dot(dir, fwd);
      if (zProj <= 1e-4) {
        tint = mix(vec3f(1.0), vec3f(0.0), strength);
      } else {
        let refUp = gobo.upSpread.xyz;
        let altUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(fwd.y) > 0.95);
        let rawR = cross(fwd, refUp);
        let right = normalize(select(cross(fwd, altUp), rawR, dot(rawR, rawR) > 1e-6));
        let up = cross(right, fwd);

        let aspect = max(gobo.projection.y, 0.1);
        var px = dot(dir, right) / (zProj * tanHalf * aspect);
        var py = dot(dir, up) / (zProj * tanHalf);

        let angle = gobo.projection.w;
        if (abs(angle) > 1e-4) {
          let ca = cos(angle);
          let sa = sin(angle);
          let rx = px * ca - py * sa;
          let ry = px * sa + py * ca;
          px = rx;
          py = ry;
        }

        let gUv = vec2f(px * 0.5 + 0.5, 0.5 - py * 0.5);
        let inX = smoothstep(0.0, 0.04, gUv.x) * (1.0 - smoothstep(0.96, 1.0, gUv.x));
        let inY = smoothstep(0.0, 0.04, gUv.y) * (1.0 - smoothstep(0.96, 1.0, gUv.y));
        let edgeMask = inX * inY;
        let layer = clamp(i32(round(layerF)), 0, ${GOBO_ATLAS_LAYERS - 1});
        let texRgb = textureSampleLevel(
          clusterGoboAtlas,
          clusterGoboSampler,
          clamp(gUv, vec2f(0.0), vec2f(1.0)),
          layer,
          0.0,
        ).rgb;
        tint = mix(vec3f(1.0), texRgb * edgeMask, strength);
      }
    }
  }
  return tint;
}

// Single-light GGX PBR direct illumination modulated by its projected textured gobo pattern.
fn evalClusterLightGoboGGX(
  light: ClusterLight,
  gobo: ClusterGobo,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
) -> vec3f {
  let base = evalClusterLightGGX(light, worldPos, N, V, albedo, roughness, metallic);
  if (dot(base, vec3f(1.0)) <= 1e-6 || gobo.projection.x < 0.5) {
    return base;
  }
  return base * sampleClusterGobo(light, gobo, worldPos);
}

// Evaluates all clustered lights in the pixel's 3D frustum cluster with textured gobo projection.
fn evalClusteredLightsGoboGGX(
  worldPos: vec3f,
  normal: vec3f,
  viewDir: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  uv: vec2f,
  linearDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linearDepth <= 0.0 || linearDepth > clusterParams.upFar.w) {
    return vec3f(0.0);
  }
  let idx = clusterIndexFor(uv, linearDepth);
  let cell = clusterGrid[idx];
  if (cell.count == 0u) {
    return vec3f(0.0);
  }
  let N = normalize(normal);
  let V = normalize(viewDir);
  var sum = vec3f(0.0);
  let endIdx = min(cell.offset + cell.count, clusterParams.counts.z);
  for (var i = cell.offset; i < endIdx; i++) {
    let lightIdx = clusterLightIndices[i];
    sum += evalClusterLightGoboGGX(
      clusterLights[lightIdx],
      clusterGobos[lightIdx],
      worldPos,
      N,
      V,
      albedo,
      roughness,
      metallic,
    );
  }
  return sum;
}
`

const CLUSTER_BOUNDS_WGSL = /* wgsl */ `
${SHARED_STRUCTS_WGSL}

struct ClusterAabb {
  minPoint: vec4f,
  maxPoint: vec4f,
}

@group(0) @binding(0) var<uniform> clusterParams: ClusterParams;
@group(0) @binding(1) var<storage, read_write> clusterBounds: array<ClusterAabb>;

@compute @workgroup_size(${WG_X}, ${WG_Y}, ${WG_Z})
fn cs_cluster_bounds(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= clusterParams.dims.x || gid.y >= clusterParams.dims.y || gid.z >= clusterParams.dims.z) {
    return;
  }

  let tanHalf = clusterParams.eyeTanHalf.w;
  let aspect = clusterParams.fwdAspect.w;
  let zNear = clusterParams.rightNear.w;
  let zFar = clusterParams.upFar.w;
  let invX = clusterParams.sliceParams.y;
  let invY = clusterParams.sliceParams.z;
  let slices = clusterParams.sliceParams.w;

  // Screen UV bounds (top-left origin): u in [0, 1] -> ndcX in [-1, 1], v in [0, 1] -> ndcY in [1, -1].
  let u0 = f32(gid.x) * invX;
  let u1 = f32(gid.x + 1u) * invX;
  let v0 = f32(gid.y) * invY;
  let v1 = f32(gid.y + 1u) * invY;

  let ndcX0 = u0 * 2.0 - 1.0;
  let ndcX1 = u1 * 2.0 - 1.0;
  let ndcYTop = 1.0 - v0 * 2.0;
  let ndcYBot = 1.0 - v1 * 2.0;

  let ratio = zFar / zNear;
  let z0 = zNear * pow(ratio, f32(gid.z) / slices);
  let z1 = zNear * pow(ratio, f32(gid.z + 1u) / slices);

  let scaleX = tanHalf * aspect;
  let minX = min(ndcX0 * z0, ndcX0 * z1) * scaleX;
  let maxX = max(ndcX1 * z0, ndcX1 * z1) * scaleX;
  let minY = min(ndcYBot * z0, ndcYBot * z1) * tanHalf;
  let maxY = max(ndcYTop * z0, ndcYTop * z1) * tanHalf;

  let idx = (gid.z * clusterParams.dims.y + gid.y) * clusterParams.dims.x + gid.x;
  clusterBounds[idx] = ClusterAabb(
    vec4f(minX, minY, z0, 0.0),
    vec4f(maxX, maxY, z1, 0.0),
  );
}
`

const CLUSTER_CULL_WGSL = /* wgsl */ `
${SHARED_STRUCTS_WGSL}

struct ClusterAabb {
  minPoint: vec4f,
  maxPoint: vec4f,
}

@group(0) @binding(0) var<uniform> clusterParams: ClusterParams;
@group(0) @binding(1) var<storage, read> clusterBounds: array<ClusterAabb>;
@group(0) @binding(2) var<storage, read> clusterLights: array<ClusterLight>;
@group(0) @binding(3) var<storage, read_write> clusterGrid: array<ClusterCell>;
@group(0) @binding(4) var<storage, read_write> clusterLightIndices: array<u32>;
// [0] globalAllocatedIndices, [1] overflowClusters, [2] maxLightsPerClusterSeen, [3] nonEmptyClusters
@group(0) @binding(5) var<storage, read_write> clusterCounters: array<atomic<u32>, 4>;

const BATCH_SIZE: u32 = 64u;
const MAX_LOCAL: u32 = ${MAX_LIGHTS_PER_CLUSTER}u;
const BOUND_EPS: f32 = 1e-3;

// 3 * 64 * 16 B = 3,072 B workgroup storage (well below 16 KB guaranteed WebGPU limit).
var<workgroup> sharedSphere: array<vec4f, 64>;
var<workgroup> sharedApex: array<vec4f, 64>;
var<workgroup> sharedDir: array<vec4f, 64>;

@compute @workgroup_size(${WG_X}, ${WG_Y}, ${WG_Z})
fn cs_cluster_cull(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32,
) {
  let inBounds = gid.x < clusterParams.dims.x
    && gid.y < clusterParams.dims.y
    && gid.z < clusterParams.dims.z;
  let clusterIdx = (gid.z * clusterParams.dims.y + gid.y) * clusterParams.dims.x + gid.x;

  var aabbMin = vec3f(0.0);
  var aabbMax = vec3f(0.0);
  var boxCenter = vec3f(0.0);
  var boxRadius = 0.0;
  if (inBounds) {
    let b = clusterBounds[clusterIdx];
    aabbMin = b.minPoint.xyz;
    aabbMax = b.maxPoint.xyz;
    boxCenter = (aabbMin + aabbMax) * 0.5;
    boxRadius = length(aabbMax - boxCenter);
  }

  let lightCount = clusterParams.counts.x;
  let maxPerCluster = min(clusterParams.counts.y, MAX_LOCAL);

  var localIndices: array<u32, ${MAX_LIGHTS_PER_CLUSTER}>;
  var count: u32 = 0u;
  var overflowed: bool = false;

  let eye = clusterParams.eyeTanHalf.xyz;
  let fwd = clusterParams.fwdAspect.xyz;
  let right = clusterParams.rightNear.xyz;
  let up = clusterParams.upFar.xyz;

  // Uniform batch loop: every invocation in the workgroup participates in loads and barriers.
  for (var batchStart = 0u; batchStart < lightCount; batchStart += BATCH_SIZE) {
    let batchCount = min(BATCH_SIZE, lightCount - batchStart);
    if (lid < batchCount) {
      let l = clusterLights[batchStart + lid];
      let rel = l.posRange.xyz - eye;
      let apexView = vec3f(dot(rel, right), dot(rel, up), dot(rel, fwd));
      let radius = max(l.posRange.w, 0.0);
      let cosOuter = l.colorType.w;

      var centerView = apexView;
      var boundR = radius;
      var dirView = vec3f(0.0, 0.0, 1.0);
      var sinOuter = 0.0;

      // Exact minimal bounding sphere of the spherical-sector spotlight volume (zero false negatives).
      if (cosOuter > 0.0) {
        let dWorld = l.dirInner.xyz;
        dirView = vec3f(dot(dWorld, right), dot(dWorld, up), dot(dWorld, fwd));
        sinOuter = sqrt(max(1.0 - cosOuter * cosOuter, 0.0));
        if (cosOuter >= 0.70710678) {
          let dist = radius / (2.0 * cosOuter);
          centerView = apexView + dirView * dist;
          boundR = dist;
        } else {
          centerView = apexView + dirView * (radius * cosOuter);
          boundR = radius * sinOuter;
        }
      }

      sharedSphere[lid] = vec4f(centerView, boundR + BOUND_EPS);
      sharedApex[lid] = vec4f(apexView, cosOuter);
      sharedDir[lid] = vec4f(dirView, sinOuter);
    }
    workgroupBarrier();

    if (inBounds) {
      for (var i = 0u; i < batchCount; i++) {
        let sph = sharedSphere[i];
        let center = sph.xyz;
        let r = sph.w;
        // Fast Z-slab rejection
        if (center.z + r < aabbMin.z || center.z - r > aabbMax.z) { continue; }
        // Exact sphere-vs-AABB squared distance test
        let closest = clamp(center, aabbMin, aabbMax);
        let diff = center - closest;
        if (dot(diff, diff) > r * r) { continue; }

        // Conservative cone-vs-cluster-circumsphere test for forward spotlights (cosOuter > 0)
        let apex = sharedApex[i];
        let cosOuter = apex.w;
        if (cosOuter > 0.0) {
          let dirSin = sharedDir[i];
          let v = boxCenter - apex.xyz;
          let vLenSq = dot(v, v);
          let v1 = dot(v, dirSin.xyz);
          if (v1 < -(boxRadius + BOUND_EPS)) { continue; }
          let perp = sqrt(max(vLenSq - v1 * v1, 0.0));
          let distToCone = cosOuter * perp - v1 * dirSin.w;
          if (distToCone > boxRadius + BOUND_EPS) { continue; }
        }

        if (count < maxPerCluster) {
          localIndices[count] = batchStart + i;
          count += 1u;
        } else {
          overflowed = true;
        }
      }
    }
    workgroupBarrier();
  }

  if (!inBounds) { return; }

  var offset: u32 = 0u;
  var writeCount: u32 = 0u;
  if (count > 0u) {
    let poolCap = clusterParams.counts.z;
    offset = atomicAdd(&clusterCounters[0], count);
    if (offset < poolCap) {
      writeCount = min(count, poolCap - offset);
      for (var j = 0u; j < writeCount; j++) {
        clusterLightIndices[offset + j] = localIndices[j];
      }
      if (writeCount < count) {
        overflowed = true;
      }
    } else {
      offset = poolCap;
      writeCount = 0u;
      overflowed = true;
    }
    atomicMax(&clusterCounters[2], writeCount);
    atomicAdd(&clusterCounters[3], 1u);
  }
  if (overflowed) {
    atomicAdd(&clusterCounters[1], 1u);
  }
  clusterGrid[clusterIdx] = ClusterCell(offset, writeCount);
}
`

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)
const smoothstep01 = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}
const linToSrgbByte = (v: number): number => Math.round(Math.pow(clamp01(v), 1 / 2.2) * 255)

function defaultGoboAspect(pattern: ClusterGoboPattern): number {
  if (pattern === GOBO_HEADLIGHT_LOW) return 1.85
  if (pattern === GOBO_HEADLIGHT_HIGH) return 1.55
  if (pattern === GOBO_CINEMA_WASH || pattern === GOBO_LIVE_VIDEO) return 16 / 9
  if (pattern === GOBO_NEON_SIGN) return 2.2
  if (pattern === GOBO_STREET_LANTERN) return 1.6
  return 1.0
}

/** Procedurally bakes layers 0..6 of the 128x128x8 `rgba8unorm-srgb` textured gobo atlas deterministically. */
function bakeStaticGoboLayers(device: GPUDevice, atlas: GPUTexture, layerPx: Uint8Array<ArrayBuffer>): void {
  const S = GOBO_ATLAS_SIZE
  for (let layer = 0; layer < GOBO_ATLAS_LAYERS; layer++) {
    for (let y = 0; y < S; y++) {
      // Normalized projector coords: nx in [-1, 1] left->right, ny in [-1, 1] bottom->top.
      const ny = 1 - ((y + 0.5) / S) * 2
      const row = y * S * 4
      for (let x = 0; x < S; x++) {
        const nx = ((x + 0.5) / S) * 2 - 1
        const r = Math.hypot(nx, ny)
        let cr = 1, cg = 1, cb = 1

        if (layer === GOBO_NONE) {
          cr = 1; cg = 1; cb = 1
        } else if (layer === GOBO_HEADLIGHT_LOW) {
          // Asymmetric ECE automotive low-beam: sharp glare cutoff above horizon, slight right-curb kick-up,
          // bright twin central hot spots, and smooth wide near-road apron.
          const curbLift = smoothstep01(-0.05, 0.35, nx) * 0.24
          const cutoff = 1 - smoothstep01(curbLift - 0.04, curbLift + 0.10, ny)
          const core = Math.exp(-((nx - 0.08) * (nx - 0.08) * 3.8 + (ny + 0.14) * (ny + 0.14) * 7.5))
          const leftFill = Math.exp(-((nx + 0.36) * (nx + 0.36) * 4.5 + (ny + 0.24) * (ny + 0.24) * 6.0)) * 0.65
          const apron = Math.exp(-(nx * nx * 1.45 + (ny + 0.42) * (ny + 0.42) * 3.0)) * 0.58
          const edge = 1 - smoothstep01(0.74, 0.99, Math.hypot(nx * 0.92, ny * 1.05))
          const v = clamp01((core * 1.15 + leftFill + apron) * cutoff * edge)
          // Subtle optical lens fringe at the sharp cutoff line (cool blue-white top edge, warm road center).
          const fringe = smoothstep01(curbLift - 0.07, curbLift + 0.01, ny) * cutoff * 0.16
          cr = clamp01(v * (1.0 - fringe * 0.45))
          cg = clamp01(v * (0.98 + fringe * 0.08))
          cb = clamp01(v * (0.94 + fringe * 0.65))
        } else if (layer === GOBO_HEADLIGHT_HIGH) {
          // Focused high-beam oval with strong center corridor and clean elliptical falloff.
          const center = Math.exp(-(nx * nx * 3.2 + ny * ny * 5.4))
          const twin = (Math.exp(-((nx - 0.24) * (nx - 0.24) * 7.0 + ny * ny * 7.0)) +
            Math.exp(-((nx + 0.24) * (nx + 0.24) * 7.0 + ny * ny * 7.0))) * 0.45
          const edge = 1 - smoothstep01(0.72, 0.99, Math.hypot(nx * 0.95, ny * 1.12))
          const v = clamp01((center * 0.92 + twin) * edge)
          cr = v; cg = v * 0.99; cb = v * 0.96
        } else if (layer === GOBO_SEARCHLIGHT) {
          // Fresnel lens searchlight: intense core, concentric optical rings, subtle spider-vane struts, crisp rim.
          const disc = 1 - smoothstep01(0.84, 0.98, r)
          const core = Math.exp(-r * r * 5.2) * 0.55 + 0.52
          const rings = 0.86 + 0.14 * Math.cos(r * Math.PI * 9.0)
          const vane = 1 - 0.22 * (Math.exp(-Math.abs(nx) * 28) + Math.exp(-Math.abs(ny) * 28)) * smoothstep01(0.14, 0.35, r)
          const v = clamp01(disc * core * rings * vane)
          cr = v; cg = v * 0.99; cb = v
        } else if (layer === GOBO_CINEMA_WASH) {
          // Widescreen cinema / skyscraper projection: soft rectangular frame with subtle architectural window ribs.
          const rx = 1 - smoothstep01(0.76, 0.98, Math.abs(nx))
          const ry = 1 - smoothstep01(0.74, 0.98, Math.abs(ny))
          const mullX = 0.88 + 0.12 * Math.sin((nx * 0.5 + 0.5) * Math.PI * 16)
          const mullY = 0.86 + 0.14 * Math.sin((ny * 0.5 + 0.5) * Math.PI * 10)
          const centerLift = 0.72 + 0.28 * Math.exp(-r * r * 1.1)
          const v = clamp01(rx * ry * mullX * mullY * centerLift)
          cr = v; cg = v; cb = v
        } else if (layer === GOBO_NEON_SIGN) {
          // Architectural neon sign wash: warm-edged horizontal tube glow bands with smooth end roll-off.
          const rx = 1 - smoothstep01(0.68, 0.98, Math.abs(nx))
          const ry = 1 - smoothstep01(0.60, 0.98, Math.abs(ny))
          const tubes = 0.68 + 0.32 * Math.pow(0.5 + 0.5 * Math.cos(ny * Math.PI * 5.0), 1.6)
          const v = clamp01(rx * ry * tubes)
          cr = v; cg = v; cb = v
        } else if (layer === GOBO_STREET_LANTERN) {
          // Cobra-head roadway batwing distribution: broad along street X, clean cutoff toward buildings/behind pole.
          const batwing = 0.65 + 0.45 * Math.exp(-Math.pow(Math.abs(nx) - 0.38, 2) * 7.0)
          const alongY = 1 - smoothstep01(0.58, 0.96, Math.abs(ny))
          const alongX = 1 - smoothstep01(0.75, 0.99, Math.abs(nx))
          const v = clamp01(batwing * alongX * alongY)
          cr = v; cg = v * 0.97; cb = v * 0.90
        } else {
          // GOBO_LIVE_VIDEO initial neutral white cinema frame until `updateVideoGobo()` pushes live quadrants.
          const rx = 1 - smoothstep01(0.78, 0.98, Math.abs(nx))
          const ry = 1 - smoothstep01(0.76, 0.98, Math.abs(ny))
          const v = clamp01(rx * ry)
          cr = v; cg = v; cb = v
        }

        const p = row + x * 4
        layerPx[p] = linToSrgbByte(cr)
        layerPx[p + 1] = linToSrgbByte(cg)
        layerPx[p + 2] = linToSrgbByte(cb)
        layerPx[p + 3] = 255
      }
    }
    device.queue.writeTexture(
      { texture: atlas, origin: [0, 0, layer] },
      layerPx,
      { bytesPerRow: S * 4, rowsPerImage: S },
      [S, S, 1],
    )
  }
}

export async function createClusteredLights(
  device: GPUDevice,
  maxLights = MAX_CLUSTER_LIGHTS,
): Promise<ClusteredLights> {
  const clampedMaxLights = Math.max(1, Math.min(MAX_SUPPORTED_CLUSTER_LIGHTS, Math.floor(maxLights)))
  const indexPoolCapacity = clampedMaxLights > MAX_CLUSTER_LIGHTS
    ? CLUSTER_COUNT * MAX_LIGHTS_PER_CLUSTER
    : CLUSTER_INDEX_POOL_SIZE

  const [boundsMod, cullMod] = await Promise.all([
    shader(device, 'lights-cluster-bounds', CLUSTER_BOUNDS_WGSL),
    shader(device, 'lights-cluster-cull', CLUSTER_CULL_WGSL),
  ])

  const boundsLayout = device.createBindGroupLayout({
    label: 'lights-cluster-bounds-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const cullLayout = device.createBindGroupLayout({
    label: 'lights-cluster-cull-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const [boundsPipe, cullPipe] = await Promise.all([
    device.createComputePipelineAsync({
      label: 'lights-cluster-bounds',
      layout: device.createPipelineLayout({ bindGroupLayouts: [boundsLayout] }),
      compute: { module: boundsMod, entryPoint: 'cs_cluster_bounds' },
    }),
    device.createComputePipelineAsync({
      label: 'lights-cluster-cull',
      layout: device.createPipelineLayout({ bindGroupLayouts: [cullLayout] }),
      compute: { module: cullMod, entryPoint: 'cs_cluster_cull' },
    }),
  ])

  const paramsBuffer = device.createBuffer({
    label: 'lights-cluster-params',
    size: PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const lightsBuffer = device.createBuffer({
    label: 'lights-cluster-lights',
    size: clampedMaxLights * CLUSTER_LIGHT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const clusterBoundsBuffer = device.createBuffer({
    label: 'lights-cluster-bounds-aabbs',
    size: CLUSTER_COUNT * AABB_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  const clusterGridBuffer = device.createBuffer({
    label: 'lights-cluster-grid',
    size: CLUSTER_COUNT * CELL_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  const lightIndexBuffer = device.createBuffer({
    label: 'lights-cluster-indices',
    size: indexPoolCapacity * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  const counterBuffer = device.createBuffer({
    label: 'lights-cluster-counters',
    size: COUNTER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const goboBuffer = device.createBuffer({
    label: 'lights-cluster-gobos',
    size: clampedMaxLights * CLUSTER_GOBO_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const goboAtlasTexture = device.createTexture({
    label: 'lights-cluster-gobo-atlas',
    size: [GOBO_ATLAS_SIZE, GOBO_ATLAS_SIZE, GOBO_ATLAS_LAYERS],
    format: 'rgba8unorm-srgb',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const goboAtlasView = goboAtlasTexture.createView({ dimension: '2d-array' })
  const goboSampler = device.createSampler({
    label: 'lights-cluster-gobo-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  // Bake static textured gobo patterns once into layers 0..6 (+ neutral layer 7) using a single reusable scratch.
  const goboLayerScratch = new Uint8Array(new ArrayBuffer(GOBO_ATLAS_SIZE * GOBO_ATLAS_SIZE * 4))
  bakeStaticGoboLayers(device, goboAtlasTexture, goboLayerScratch)

  const boundsBindGroup = device.createBindGroup({
    label: 'lights-cluster-bounds-bg',
    layout: boundsLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: { buffer: clusterBoundsBuffer } },
    ],
  })
  const cullBindGroup = device.createBindGroup({
    label: 'lights-cluster-cull-bg',
    layout: cullLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: { buffer: clusterBoundsBuffer } },
      { binding: 2, resource: { buffer: lightsBuffer } },
      { binding: 3, resource: { buffer: clusterGridBuffer } },
      { binding: 4, resource: { buffer: lightIndexBuffer } },
      { binding: 5, resource: { buffer: counterBuffer } },
    ],
  })

  // Zero-GC pre-allocated CPU staging buffers.
  const stagedRaw = new ArrayBuffer(clampedMaxLights * CLUSTER_LIGHT_BYTES)
  const stagedF32 = new Float32Array(stagedRaw)
  const goboRaw = new ArrayBuffer(clampedMaxLights * CLUSTER_GOBO_BYTES)
  const goboF32 = new Float32Array(goboRaw)
  const paramsRaw = new ArrayBuffer(PARAMS_BYTES)
  const paramsF32 = new Float32Array(paramsRaw)
  const paramsU32 = new Uint32Array(paramsRaw)
  const skylineScratch: SkylineAreaLight[] = []

  let stagedCount = 0
  let pointCount = 0
  let spotCount = 0
  let goboCount = 0
  let anchorX = 0
  let anchorY = 0
  let anchorZ = 0
  let lightsDirty = true
  let lastVideoGoboGen = -1

  let boundsDirty = true
  let cachedTanHalf = NaN
  let cachedAspect = NaN
  let cachedZNear = NaN
  let cachedZFar = NaN
  let boundsDispatches = 0
  let cullDispatches = 0
  let destroyed = false

  const clearGoboSlot = (idx: number): void => {
    const go = idx * GOBO_FLOATS
    goboF32[go + 0] = 0
    goboF32[go + 1] = 1
    goboF32[go + 2] = 0
    goboF32[go + 3] = 0
    goboF32[go + 4] = GOBO_NONE
    goboF32[go + 5] = 1
    goboF32[go + 6] = 0
    goboF32[go + 7] = 0
  }

  const writeGoboSlot = (idx: number, gobo: ClusterGoboConfig, cosOuterFallback = 0.5): void => {
    if (idx < 0 || idx >= clampedMaxLights) return
    const go = idx * GOBO_FLOATS
    const wasActive = goboF32[go + 4] >= 0.5
    const up = gobo.up
    const ux = up ? up[0] : 0
    const uy = up ? up[1] : 1
    const uz = up ? up[2] : 0
    const invU = 1 / (Math.hypot(ux, uy, uz) || 1)
    let tanHalf = gobo.tanHalfSpread
    if (tanHalf === undefined) {
      const c = Math.max(0.05, Math.min(0.999, cosOuterFallback))
      tanHalf = Math.sqrt(Math.max(1 - c * c, 0.001)) / c
    }
    const isActive = gobo.pattern !== GOBO_NONE && tanHalf > 1e-4 && (gobo.strength ?? 1) > 1e-3
    goboF32[go + 0] = ux * invU
    goboF32[go + 1] = uy * invU
    goboF32[go + 2] = uz * invU
    goboF32[go + 3] = isActive ? Math.max(0.02, Math.min(8.0, tanHalf)) : 0
    goboF32[go + 4] = isActive ? gobo.pattern : GOBO_NONE
    goboF32[go + 5] = Math.max(0.1, Math.min(8.0, gobo.aspect ?? defaultGoboAspect(gobo.pattern)))
    goboF32[go + 6] = isActive ? clamp01(gobo.strength ?? 1.0) : 0
    goboF32[go + 7] = gobo.phase ?? 0
    if (!wasActive && isActive) goboCount++
    else if (wasActive && !isActive) goboCount = Math.max(0, goboCount - 1)
    lightsDirty = true
  }

  const updateVideoGobo = (radiance: SkylineQuadrantRadiance): void => {
    if (destroyed) return
    if (radiance.generation === lastVideoGoboGen) return
    lastVideoGoboGen = radiance.generation
    const q = radiance.quadrants
    // Normalize chroma so gobo atlas stores relative color distribution in [0, 1] while light.colorType holds HDR intensity.
    let peak = 1e-4
    for (let i = 0; i < 12; i++) {
      if (q[i] > peak) peak = q[i]
    }
    const invPeak = 1 / peak
    const tlR = q[0] * invPeak, tlG = q[1] * invPeak, tlB = q[2] * invPeak
    const trR = q[3] * invPeak, trG = q[4] * invPeak, trB = q[5] * invPeak
    const blR = q[6] * invPeak, blG = q[7] * invPeak, blB = q[8] * invPeak
    const brR = q[9] * invPeak, brG = q[10] * invPeak, brB = q[11] * invPeak

    const S = GOBO_ATLAS_SIZE
    for (let y = 0; y < S; y++) {
      const v = (y + 0.5) / S
      const ny = 1 - v * 2
      const ty = smoothstep01(0.18, 0.82, v)
      const ry = 1 - smoothstep01(0.76, 0.98, Math.abs(ny))
      const mullY = 0.88 + 0.12 * Math.sin(v * Math.PI * 10)
      const row = y * S * 4
      for (let x = 0; x < S; x++) {
        const u = (x + 0.5) / S
        const nx = u * 2 - 1
        const tx = smoothstep01(0.18, 0.82, u)
        const rx = 1 - smoothstep01(0.76, 0.98, Math.abs(nx))
        const mullX = 0.90 + 0.10 * Math.sin(u * Math.PI * 16)
        const mask = rx * ry * mullX * mullY
        const topR = tlR + (trR - tlR) * tx
        const topG = tlG + (trG - tlG) * tx
        const topB = tlB + (trB - tlB) * tx
        const botR = blR + (brR - blR) * tx
        const botG = blG + (brG - blG) * tx
        const botB = blB + (brB - blB) * tx
        const p = row + x * 4
        goboLayerScratch[p] = linToSrgbByte((topR + (botR - topR) * ty) * mask)
        goboLayerScratch[p + 1] = linToSrgbByte((topG + (botG - topG) * ty) * mask)
        goboLayerScratch[p + 2] = linToSrgbByte((topB + (botB - topB) * ty) * mask)
        goboLayerScratch[p + 3] = 255
      }
    }
    device.queue.writeTexture(
      { texture: goboAtlasTexture, origin: [0, 0, GOBO_LIVE_VIDEO] },
      goboLayerScratch,
      { bytesPerRow: S * 4, rowsPerImage: S },
      [S, S, 1],
    )
  }

  const upload = (queue: GPUQueue = device.queue): void => {
    if (destroyed) return
    if (stagedCount > 0) {
      queue.writeBuffer(lightsBuffer, 0, stagedF32, 0, stagedCount * LIGHT_FLOATS)
      queue.writeBuffer(goboBuffer, 0, goboF32, 0, stagedCount * GOBO_FLOATS)
    }
    lightsDirty = false
  }

  const addSpotImpl = (
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    r: number, g: number, b: number,
    radius: number,
    cosOuter: number,
    cosInner: number,
    sourceRadius = 0,
    shadowId = 0,
    kind: ClusterLightKind = CLUSTER_LIGHT_EXTRA,
    flags = 0,
    gobo?: ClusterGoboConfig,
  ): number => {
    if (stagedCount >= clampedMaxLights || !(radius > 0)) return -1
    const invLen = 1 / (Math.hypot(dx, dy, dz) || 1)
    const cOut = Math.max(-1.0, Math.min(0.9999, cosOuter))
    const cIn = Math.max(cOut + 1e-4, Math.min(1.0, cosInner))
    const idx = stagedCount++
    spotCount++
    const o = idx * LIGHT_FLOATS
    stagedF32[o + 0] = px - anchorX
    stagedF32[o + 1] = py - anchorY
    stagedF32[o + 2] = pz - anchorZ
    stagedF32[o + 3] = radius
    stagedF32[o + 4] = r
    stagedF32[o + 5] = g
    stagedF32[o + 6] = b
    stagedF32[o + 7] = cOut
    stagedF32[o + 8] = dx * invLen
    stagedF32[o + 9] = dy * invLen
    stagedF32[o + 10] = dz * invLen
    stagedF32[o + 11] = cIn
    stagedF32[o + 12] = sourceRadius
    stagedF32[o + 13] = shadowId
    stagedF32[o + 14] = kind
    stagedF32[o + 15] = flags
    clearGoboSlot(idx)
    if (gobo) writeGoboSlot(idx, gobo, cOut)
    lightsDirty = true
    return idx
  }

  const addPointImpl = (
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    sourceRadius = 0,
    shadowId = 0,
    kind: ClusterLightKind = CLUSTER_LIGHT_EXTRA,
    flags = 0,
  ): number => {
    if (stagedCount >= clampedMaxLights || !(radius > 0)) return -1
    const idx = stagedCount++
    pointCount++
    const o = idx * LIGHT_FLOATS
    stagedF32[o + 0] = px - anchorX
    stagedF32[o + 1] = py - anchorY
    stagedF32[o + 2] = pz - anchorZ
    stagedF32[o + 3] = radius
    stagedF32[o + 4] = r
    stagedF32[o + 5] = g
    stagedF32[o + 6] = b
    stagedF32[o + 7] = POINT_COS_OUTER
    stagedF32[o + 8] = 0
    stagedF32[o + 9] = -1
    stagedF32[o + 10] = 0
    stagedF32[o + 11] = POINT_COS_INNER
    stagedF32[o + 12] = sourceRadius
    stagedF32[o + 13] = shadowId
    stagedF32[o + 14] = kind
    stagedF32[o + 15] = flags
    clearGoboSlot(idx)
    lightsDirty = true
    return idx
  }

  return {
    maxLights: clampedMaxLights,
    indexPoolCapacity,
    paramsBuffer,
    lightsBuffer,
    clusterBoundsBuffer,
    clusterGridBuffer,
    lightIndexBuffer,
    counterBuffer,
    goboBuffer,
    goboAtlasTexture,
    goboAtlasView,
    goboSampler,

    beginFrame(ax = 0, ay = 0, az = 0) {
      stagedCount = 0
      pointCount = 0
      spotCount = 0
      goboCount = 0
      anchorX = ax
      anchorY = ay
      anchorZ = az
      lightsDirty = true
    },

    addPoint: addPointImpl,
    addSpot: addSpotImpl,

    setGobo(lightIndex, gobo) {
      if (lightIndex < 0 || lightIndex >= stagedCount) return
      const cosOuter = stagedF32[lightIndex * LIGHT_FLOATS + 7]
      writeGoboSlot(lightIndex, gobo, cosOuter > 0 ? cosOuter : 0.5)
    },

    addHeadlight(
      px, py, pz,
      dx, dy, dz,
      upX, upY, upZ,
      r, g, b,
      radius,
      highBeam = false,
      sourceRadius = 1.6,
      shadowId = 1,
    ) {
      const cosOuter = highBeam ? 0.80 : 0.64
      const cosInner = highBeam ? 0.94 : 0.88
      const pattern = highBeam ? GOBO_HEADLIGHT_HIGH : GOBO_HEADLIGHT_LOW
      const slot = addSpotImpl(
        px, py, pz,
        dx, dy, dz,
        r, g, b,
        radius,
        cosOuter,
        cosInner,
        sourceRadius,
        shadowId,
        CLUSTER_LIGHT_CAR,
        1.0,
      )
      if (slot >= 0) {
        const invU = 1 / (Math.hypot(upX, upY, upZ) || 1)
        const go = slot * GOBO_FLOATS
        goboF32[go + 0] = upX * invU
        goboF32[go + 1] = upY * invU
        goboF32[go + 2] = upZ * invU
        goboF32[go + 3] = highBeam ? 0.62 : 0.95
        goboF32[go + 4] = pattern
        goboF32[go + 5] = highBeam ? 1.55 : 1.85
        goboF32[go + 6] = 0.92
        goboF32[go + 7] = 0
        goboCount++
      }
      return slot
    },

    addSearchlight(
      px, py, pz,
      dx, dy, dz,
      upX, upY, upZ,
      r, g, b,
      radius,
      halfAngleRad,
      phaseRad = 0,
      shadowId = 1,
    ) {
      const half = Math.max(0.03, Math.min(1.2, halfAngleRad))
      const cosOuter = Math.cos(half)
      const cosInner = Math.cos(half * 0.72)
      const slot = addSpotImpl(
        px, py, pz,
        dx, dy, dz,
        r, g, b,
        radius,
        cosOuter,
        cosInner,
        3.0,
        shadowId,
        CLUSTER_LIGHT_EXTRA,
        0.85,
      )
      if (slot >= 0) {
        const invU = 1 / (Math.hypot(upX, upY, upZ) || 1)
        const go = slot * GOBO_FLOATS
        goboF32[go + 0] = upX * invU
        goboF32[go + 1] = upY * invU
        goboF32[go + 2] = upZ * invU
        goboF32[go + 3] = Math.tan(half)
        goboF32[go + 4] = GOBO_SEARCHLIGHT
        goboF32[go + 5] = 1.0
        goboF32[go + 6] = 1.0
        goboF32[go + 7] = phaseRad
        goboCount++
      }
      return slot
    },

    addNeonArea(
      px, py, pz,
      nx, ny, nz,
      upX, upY, upZ,
      r, g, b,
      radius,
      aspect = 2.2,
      sourceRadius = 6.0,
    ) {
      const slot = addSpotImpl(
        px, py, pz,
        nx, ny, nz,
        r, g, b,
        radius,
        0.05,
        0.65,
        sourceRadius,
        0,
        CLUSTER_LIGHT_NEON,
        0.25,
      )
      if (slot >= 0) {
        const invU = 1 / (Math.hypot(upX, upY, upZ) || 1)
        const go = slot * GOBO_FLOATS
        goboF32[go + 0] = upX * invU
        goboF32[go + 1] = upY * invU
        goboF32[go + 2] = upZ * invU
        goboF32[go + 3] = 1.65
        goboF32[go + 4] = GOBO_NEON_SIGN
        goboF32[go + 5] = Math.max(0.25, Math.min(6.0, aspect))
        goboF32[go + 6] = 0.80
        goboF32[go + 7] = 0
        goboCount++
      }
      return slot
    },

    addBlastFlash(px, py, pz, r, g, b, radius, sourceRadius = 12.0) {
      return addPointImpl(px, py, pz, r, g, b, radius, sourceRadius, 0, CLUSTER_LIGHT_BLAST, 0)
    },

    addSkylineVideoLights(radiance, placement, gain = 1.0) {
      if (!radiance.active || gain <= 0) return 0
      updateVideoGobo(radiance)
      const n = projectSkylineQuadrantLights(radiance, placement, gain, skylineScratch)
      let added = 0
      for (let i = 0; i < n; i++) {
        const q = skylineScratch[i]
        const slot = addSpotImpl(
          q.px, q.py, q.pz,
          q.dx, q.dy, q.dz,
          q.r, q.g, q.b,
          q.radius,
          0.08,
          0.62,
          Math.max(12.0, Math.min(placement.halfWidth, placement.halfHeight) * 0.5),
          0,
          CLUSTER_LIGHT_VIDEO,
          0.15,
        )
        if (slot >= 0) {
          const invU = 1 / (Math.hypot(q.upX, q.upY, q.upZ) || 1)
          const go = slot * GOBO_FLOATS
          goboF32[go + 0] = q.upX * invU
          goboF32[go + 1] = q.upY * invU
          goboF32[go + 2] = q.upZ * invU
          goboF32[go + 3] = 1.45
          goboF32[go + 4] = GOBO_CINEMA_WASH
          goboF32[go + 5] = q.aspect
          goboF32[go + 6] = 0.72
          goboF32[go + 7] = 0
          goboCount++
          added++
        }
      }
      return added
    },

    updateVideoGobo,

    upload,

    dispatch(encoder, cameraParams, timing) {
      if (destroyed) return
      if (lightsDirty) upload(device.queue)

      const zNear = Math.max(1e-3, cameraParams.zNear ?? DEFAULT_CLUSTER_Z_NEAR)
      const zFar = Math.max(zNear + 1.0, cameraParams.zFar ?? DEFAULT_CLUSTER_Z_FAR)
      const tanHalf = cameraParams.tanHalf
      const aspect = cameraParams.aspect
      const zScale = CLUSTER_Z / Math.log(zFar / zNear)

      // Orthonormalize / normalize camera basis defensively.
      const fl = Math.hypot(cameraParams.forward[0], cameraParams.forward[1], cameraParams.forward[2]) || 1
      const rl = Math.hypot(cameraParams.right[0], cameraParams.right[1], cameraParams.right[2]) || 1
      const ul = Math.hypot(cameraParams.up[0], cameraParams.up[1], cameraParams.up[2]) || 1

      paramsF32[0] = cameraParams.eye[0] - anchorX
      paramsF32[1] = cameraParams.eye[1] - anchorY
      paramsF32[2] = cameraParams.eye[2] - anchorZ
      paramsF32[3] = tanHalf
      paramsF32[4] = cameraParams.forward[0] / fl
      paramsF32[5] = cameraParams.forward[1] / fl
      paramsF32[6] = cameraParams.forward[2] / fl
      paramsF32[7] = aspect
      paramsF32[8] = cameraParams.right[0] / rl
      paramsF32[9] = cameraParams.right[1] / rl
      paramsF32[10] = cameraParams.right[2] / rl
      paramsF32[11] = zNear
      paramsF32[12] = cameraParams.up[0] / ul
      paramsF32[13] = cameraParams.up[1] / ul
      paramsF32[14] = cameraParams.up[2] / ul
      paramsF32[15] = zFar
      paramsF32[16] = zScale
      paramsF32[17] = 1 / CLUSTER_X
      paramsF32[18] = 1 / CLUSTER_Y
      paramsF32[19] = CLUSTER_Z
      paramsU32[20] = stagedCount
      // Lights a cluster keeps (light-budget.ts, `lightsBudget`): the cull and every reader of the lists stop there.
      paramsU32[21] = Math.max(1, Math.min(MAX_LIGHTS_PER_CLUSTER, lightBudget().perCluster))
      paramsU32[22] = indexPoolCapacity
      paramsU32[23] = CLUSTER_COUNT
      paramsU32[24] = CLUSTER_X
      paramsU32[25] = CLUSTER_Y
      paramsU32[26] = CLUSTER_Z
      paramsU32[27] = 0

      device.queue.writeBuffer(paramsBuffer, 0, paramsRaw)

      const projChanged =
        boundsDirty
        || Math.abs(tanHalf - cachedTanHalf) > 1e-6
        || Math.abs(aspect - cachedAspect) > 1e-6
        || Math.abs(zNear - cachedZNear) > 1e-6
        || Math.abs(zFar - cachedZFar) > 1e-6

      if (projChanged) {
        const bPass = encoder.beginComputePass(
          timing?.bounds ? { label: 'lights-cluster-bounds', timestampWrites: timing.bounds } : { label: 'lights-cluster-bounds' },
        )
        bPass.setPipeline(boundsPipe)
        bPass.setBindGroup(0, boundsBindGroup)
        bPass.dispatchWorkgroups(DISPATCH_X, DISPATCH_Y, DISPATCH_Z)
        bPass.end()
        cachedTanHalf = tanHalf
        cachedAspect = aspect
        cachedZNear = zNear
        cachedZFar = zFar
        boundsDirty = false
        boundsDispatches++
      }

      // Reset atomic counters in-order on the GPU command stream right before culling.
      encoder.clearBuffer(counterBuffer, 0, COUNTER_BYTES)

      const cPass = encoder.beginComputePass(
        timing?.cull ? { label: 'lights-cluster-cull', timestampWrites: timing.cull } : { label: 'lights-cluster-cull' },
      )
      cPass.setPipeline(cullPipe)
      cPass.setBindGroup(0, cullBindGroup)
      cPass.dispatchWorkgroups(DISPATCH_X, DISPATCH_Y, DISPATCH_Z)
      cPass.end()
      cullDispatches++
    },

    invalidateBounds() {
      boundsDirty = true
    },

    stats() {
      return {
        lightCount: stagedCount,
        pointCount,
        spotCount,
        goboCount,
        maxLights: clampedMaxLights,
        clusterCount: CLUSTER_COUNT,
        indexPoolCapacity,
        boundsDispatches,
        cullDispatches,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      paramsBuffer.destroy()
      lightsBuffer.destroy()
      clusterBoundsBuffer.destroy()
      clusterGridBuffer.destroy()
      lightIndexBuffer.destroy()
      counterBuffer.destroy()
      goboBuffer.destroy()
      goboAtlasTexture.destroy()
    },
  }
}
