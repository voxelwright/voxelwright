// Temporally filtered 3D froxel volumetric fog compute engine (#165).
//
// Builds a camera-aligned 3D frustum volume (default 160 x 90 x 64 rgba16float) with exponential
// depth slicing from `nearDist` (2 m) to `maxDist` (600 m) in Voxelwright world cells (1 cell = 0.1 m):
//   Pass 1 (`cs_inject`, @workgroup_size(8, 8, 1)):
//     Evaluates SF height-layered marine fog + animated 3D FBM wisps + ambient haze, directional
//     sun/moon in-scattering with Henyey-Greenstein phase (plus optional 2D shadow/visibility map),
//     and local point/spot volumetric light cones (headlights, street lamps, fires). Reprojects
//     each froxel's unjittered center into the previous frame's scatter-extinction volume via a
//     ping-pong pair with Halton/IGN Z-slice jitter and exponential moving average.
//   Pass 2 (`cs_integrate`, @workgroup_size(8, 8, 1)):
//     Front-to-back analytical Beer-Lambert integration per (x, y) froxel column, storing
//     accumulated `(inScatter.rgb, transmittance)` in `integratedVolume`.
//   Composite (`apply`) + reusable WGSL snippet (`FROXEL_FOG_WGSL`):
//     Blends volumetric fog cleanly in linear HDR: `color = color * transmittance + inScatter`.
import { FAR, NEAR, shader, type V3 } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { NOISE } from './march/wgsl-lib.ts'
import { dtBlendAlpha } from './taa-config.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createComputePipelineAsync, createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/** Default froxel grid dimensions (width x height x depth slices). */
export const DEFAULT_FROXEL_DIMS: readonly [number, number, number] = [160, 90, 64]
/** Default near slice depth in world cells (20 cells = 2 m). */
export const DEFAULT_NEAR_DIST = 20
/** Default far slice depth in world cells (6000 cells = 600 m). */
export const DEFAULT_MAX_DIST = 6000
/** Maximum simultaneous local volumetric lights evaluated per frame. */
export const MAX_FROXEL_LIGHTS = 64
/** Maximum simultaneous dynamic wake tunnels / explosion cavities evaluated per frame. */
export const MAX_FROXEL_WAKES = 32

const METERS_PER_CELL = 0.1
const INV_4PI = 1 / (4 * Math.PI)
const GOLDEN_RATIO_CONJ = 0.6180339887498949
const INJECT_UNIFORM_BYTES = 512
/** The history blend inside a vehicle or blast wake, as the share of the new frame taken each 60 Hz frame. */
export const WAKE_ALPHA_60HZ = 0.35
const SAMPLING_UNIFORM_BYTES = 32
const LIGHTS_BUFFER_BYTES = 16 + MAX_FROXEL_LIGHTS * 64
const WAKES_BUFFER_BYTES = 16 + MAX_FROXEL_WAKES * 64

/** Exponential depth slice -> linear view depth (cells). Matches WGSL `froxelSliceToDepth`. */
export function sliceToDepth(
  slice: number,
  slices: number,
  nearDist = DEFAULT_NEAR_DIST,
  maxDist = DEFAULT_MAX_DIST,
): number {
  const s = Math.max(0, Math.min(slices, slice))
  return nearDist * Math.pow(maxDist / nearDist, s / slices)
}

/** Linear view depth (cells) -> continuous slice index in `[0, slices]`. Matches WGSL `froxelDepthToSlice`. */
export function depthToSlice(
  depth: number,
  slices: number,
  nearDist = DEFAULT_NEAR_DIST,
  maxDist = DEFAULT_MAX_DIST,
): number {
  const d = Math.max(nearDist, Math.min(maxDist, depth))
  return (slices * Math.log(d / nearDist)) / Math.log(maxDist / nearDist)
}

/** Single-lobe Henyey-Greenstein phase function (energy-normalized over the sphere). */
export function henyeyGreenstein(cosTheta: number, g: number): number {
  const gc = Math.max(-0.95, Math.min(0.95, g))
  const g2 = gc * gc
  const denom = Math.max(1e-4, 1 + g2 - 2 * gc * cosTheta)
  return ((1 - g2) * INV_4PI) / (denom * Math.sqrt(denom))
}

/**
 * Reusable WGSL sampling snippet for `march-shade.ts` or any fullscreen linear-HDR pass.
 * Expects bindings `froxelFogVolume: texture_3d<f32>`, `froxelFogSampler: sampler`,
 * and `froxelFogParams: FroxelFogParams` in scope.
 */
export const FROXEL_FOG_WGSL = /* wgsl */ `
struct FroxelFogParams {
  // x: nearDist (cells), y: maxDist (cells), z: slices (f32), w: invLogRatio (1 / log(maxDist / nearDist))
  depth: vec4f,
  // x: enabled (> 0), y: march NEAR (cells), z: march FAR (cells), w: strength (1.0)
  flags: vec4f,
}

fn froxelDepthToSlice(linearDepth: f32, slices: f32, nearDist: f32, invLogRatio: f32) -> f32 {
  let d = max(linearDepth, nearDist);
  return clamp(slices * log(d / nearDist) * invLogRatio, 0.0, slices);
}

fn froxelSliceToDepth(sliceIdx: f32, invSlices: f32, nearDist: f32, maxDist: f32) -> f32 {
  return nearDist * pow(maxDist / nearDist, clamp(sliceIdx * invSlices, 0.0, 1.0));
}

// Samples accumulated (inScatter.rgb, transmittance) at screen UV [0, 1]^2 and linear view depth (cells).
fn sampleFroxelFog(uv: vec2f, linearDepth: f32) -> vec4f {
  if (froxelFogParams.flags.x <= 0.0 || linearDepth <= froxelFogParams.depth.x) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let slices = froxelFogParams.depth.z;
  let invSlices = 1.0 / slices;
  let s = froxelDepthToSlice(linearDepth, slices, froxelFogParams.depth.x, froxelFogParams.depth.w);
  let w = clamp((s - 0.5) * invSlices, 0.5 * invSlices, 1.0 - 0.5 * invSlices);
  var res = textureSampleLevel(froxelFogVolume, froxelFogSampler, vec3f(clamp(uv, vec2f(0.0), vec2f(1.0)), w), 0.0);
  if (s < 1.0) {
    res = mix(vec4f(0.0, 0.0, 0.0, 1.0), res, clamp(s, 0.0, 1.0));
  }
  let strength = froxelFogParams.flags.w;
  if (strength < 0.9999) {
    res = mix(vec4f(0.0, 0.0, 0.0, 1.0), res, clamp(strength, 0.0, 1.0));
  }
  return res;
}

// Applies volumetric fog in linear HDR: color = color * transmittance + inScatter.
fn applyFroxelFog(color: vec3f, uv: vec2f, linearDepth: f32) -> vec3f {
  let fog = sampleFroxelFog(uv, linearDepth);
  return color * fog.a + fog.rgb;
}
`

const COMPUTE_COMMON_WGSL = /* wgsl */ `
const INV_4PI: f32 = 0.07957747154594767;
const METERS_PER_CELL: f32 = ${METERS_PER_CELL};

struct InjectUniforms {
  // 0: eye.xyz (cells), tanHalf
  eyeTan: vec4f,
  // 1: right.xyz, aspect
  rightAspect: vec4f,
  // 2: up.xyz, time (s)
  upTime: vec4f,
  // 3: forward.xyz, extinctionScale
  fwdScale: vec4f,
  // 4: dims.xyz (f32), invSlices
  dimsInfo: vec4f,
  // 5: nearDist, maxDist, log2Ratio (log2(maxDist / nearDist)), baseDensity (m^-1)
  depthBase: vec4f,
  // 6: heightDensity (m^-1), heightBase (cells), heightTop (cells), invHeightFalloff (1 / cells)
  heightFog: vec4f,
  // 7: wind.xyz (cells/s), noiseScale (1 / cells)
  windScale: vec4f,
  // 8: albedo.rgb, noiseAmount (0..1)
  albedoNoise: vec4f,
  // 9: sunDir.xyz (unit), sunAnisotropy (g)
  sunDirG: vec4f,
  // 10: sunColor.rgb, sunVisibility (0..1)
  sunColVis: vec4f,
  // 11: ambientSky.rgb, sunShadowMode (0=none, 1=depth, 2=visibility, 3=toroidal SunMaps r32float)
  ambSkyMode: vec4f,
  // 12: ambientGround.rgb, shadowBias
  ambGroundBias: vec4f,
  // 13: temporalAlpha (dt-normalized), jitterPhase ([0, 1)), hasHistory (0/1), jitterEnabled (0/1)
  temporal: vec4f,
  // 14: prevNearDist, prevMaxDist, prevInvLog2Ratio, frameIndex
  prevDepth: vec4f,
  // 15: lightCount (f32), noise origin xyz ((eye - wind * time) * noiseScale, from f64)
  counts: vec4f,
  // 16..19: camera-relative world -> previous clip space
  prevRelViewProj: mat4x4f,
  // 20..23: camera-relative world -> optional sun shadow clip space
  sunShadowProj: mat4x4f,
  // 24: x=orographicStrength (0..1), y=coastalSlope (cells / 1000 cells), z=crestSpill (0..1), w=buildingWrap (0..1)
  oroParams0: vec4f,
  // 25: x=hasTerrainMap (0/1), y=terrainMinY (cells), z=terrainMaxY (cells), w=terrainInvSpanX (1 / cells)
  oroParams1: vec4f,
  // 26: x=relTerrainOriginX (cells), y=relTerrainOriginZ (cells), z=terrainInvSpanZ (1 / cells), w=ridgeScale (1 / cells)
  oroTerrain: vec4f,
  // 27: xyz=coastalAdvectOrigin ((eye - coastalWind * time) * ridgeScale, f64), w=windShear
  oroAdvect: vec4f,
  // 28: wake history alpha, bankBreakup, ambientNearDist, weather front X relative to eye (cells, 1e9 = fully in)
  timing: vec4f,
  // 29: x=rainCurtainStrength (0..1), y=nightUrbanDome (0..1, 0 in daylight), z=neonBleedGain (0..2), w=coastalDriftAmp (0..1) (#1568)
  coastalAtmo: vec4f,
  // 30: x=hasCloudShadow (0/1), y=invCloudShadowSpanCells (1 / 40000), z=cloudShadowStrength (0..1), w=dayLayer (0..1)
  cloudShadowMeta: vec4f,
  // 31: base and height extinction ahead of the front, noise Z origin, previous front X relative to today's eye
  weather: vec4f,
}
`

const INJECT_WGSL = /* wgsl */ `
${COMPUTE_COMMON_WGSL}
${NOISE}

struct FroxelLight {
  // xyz: camera-relative position (cells); w: 1 / (range * range)
  posRange: vec4f,
  // xyz: unit spotlight direction (out of emitter); w: cosOuter (< -1.5 for point light)
  dirCone: vec4f,
  // rgb: linear HDR colour/intensity; w: 1 / max(cosInner - cosOuter, 1e-4)
  colSpot: vec4f,
  // x: 1 / (halfDist * halfDist); y: anisotropy g; z: volumetricScale; w: pad
  params: vec4f,
}

struct FroxelLightBuffer {
  info: vec4u,
  items: array<FroxelLight, ${MAX_FROXEL_LIGHTS}>,
}

struct FroxelWake {
  // xyz: camera-relative tunnel/cavity center (cells); w: radius (cells)
  posRadius: vec4f,
  // xyz: unit axis / travel direction; w: segment half-length (cells, 0 for spherical blast)
  dirLen: vec4f,
  // x: carveStrength (0..1); y: swirlStrength (0..2); z: agePhase (rad); w: invRadius (1 / cells)
  params: vec4f,
  // x: kind (0=vehicle, 1=explosion, 2=eddy, 3=drift-smoke additive volume); y: rimScatterBoost; z: rimWidth (0.2..0.8); w: weight (0..1)
  extra: vec4f,
}

struct FroxelWakeBuffer {
  info: vec4u,
  items: array<FroxelWake, ${MAX_FROXEL_WAKES}>,
}

@group(0) @binding(0) var<uniform> u: InjectUniforms;
@group(0) @binding(1) var<storage, read> lights: FroxelLightBuffer;
@group(0) @binding(2) var prevScatter: texture_3d<f32>;
@group(0) @binding(3) var linearSamp: sampler;
@group(0) @binding(4) var sunShadowTex: texture_2d<f32>;
@group(0) @binding(5) var currScatter: texture_storage_3d<rgba16float, write>;
@group(0) @binding(6) var<storage, read> wakes: FroxelWakeBuffer;
@group(0) @binding(7) var terrainHeightTex: texture_2d<f32>;
@group(0) @binding(8) var sunMapTex: texture_2d<f32>;
@group(0) @binding(9) var cloudShadowTex: texture_2d<f32>;

fn sliceToDepthLocal(sliceIdx: f32, invSlices: f32, nearDist: f32, log2Ratio: f32) -> f32 {
  return nearDist * exp2(clamp(sliceIdx * invSlices, 0.0, 1.0) * log2Ratio);
}

fn depthToSliceLocal(linearDepth: f32, slices: f32, nearDist: f32, invLog2Ratio: f32) -> f32 {
  let d = max(linearDepth, nearDist);
  return clamp(slices * log2(d / nearDist) * invLog2Ratio, 0.0, slices);
}

fn hgPhase(cosTheta: f32, g: f32) -> f32 {
  let gc = clamp(g, -0.95, 0.95);
  let g2 = gc * gc;
  let denom = max(1e-4, 1.0 + g2 - 2.0 * gc * cosTheta);
  return (1.0 - g2) * INV_4PI / (denom * sqrt(denom));
}

// Dual-lobe Mie approximation: strong HG forward lobe + 15% isotropic multi-scatter floor
// so both oncoming/sun shafts peak sharply and player-forward beams stay rich in fog.
fn dualPhase(cosTheta: f32, g: f32) -> f32 {
  return 0.85 * hgPhase(cosTheta, g) + 0.15 * INV_4PI;
}

fn finishHash(h0: u32) -> f32 {
  var h = (h0 ^ (h0 >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) * (1.0 / 16777216.0);
}

fn valueNoise3(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let t = fract(p);
  let f = t * t * (3.0 - 2.0 * t);
  let x0 = u32(i.x) * 73856093u;
  let x1 = x0 + 73856093u;
  let y0 = u32(i.y) * 19349663u;
  let y1 = y0 + 19349663u;
  let z0 = u32(i.z) * 83492791u;
  let z1 = z0 + 83492791u;
  let y0z0 = y0 ^ z0;
  let y1z0 = y1 ^ z0;
  let y0z1 = y0 ^ z1;
  let y1z1 = y1 ^ z1;
  let nx00 = mix(finishHash(x0 ^ y0z0), finishHash(x1 ^ y0z0), f.x);
  let nx10 = mix(finishHash(x0 ^ y1z0), finishHash(x1 ^ y1z0), f.x);
  let nx01 = mix(finishHash(x0 ^ y0z1), finishHash(x1 ^ y0z1), f.x);
  let nx11 = mix(finishHash(x0 ^ y1z1), finishHash(x1 ^ y1z1), f.x);
  return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
}

fn fbm3(relPos: vec3f, nearDetail: bool) -> f32 {
  // The noise's own coordinates: where the eye is in them (counts.yzw, (eye - wind * time) * noiseScale, worked out in
  // f64 on the CPU) plus the eye-relative offset. Nothing wraps, so the wisps are a function of the world position
  // alone, with no seam anywhere (#407: wrapping the eye every 65,536 cells made a wall at x = 524,288).
  let q = u.counts.yzw + relPos * u.windScale.w;
  if (nearDetail) {
    var acc = valueNoise3(q) * 0.57;
    acc += valueNoise3(q * 2.07 + vec3f(13.7, 5.3, 9.1)) * 0.29;
    acc += valueNoise3(q * 4.19 + vec3f(3.1, 17.9, 21.4)) * 0.14;
    return acc;
  }
  return valueNoise3(q) * 0.66 + valueNoise3(q * 2.07 + vec3f(13.7, 5.3, 9.1)) * 0.34;
}

fn ign(xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(xy, vec2f(0.06711056, 0.00583715))));
}

// Orographic elevation + coastal wind advection + skyscraper canyon wrapping.
// Returns vec4f(ceilingShiftCells, densityMultiplier, warpX, warpZ).
fn evalOrographic(relPos: vec3f, worldY: f32) -> vec4f {
  let oroStr = u.oroParams0.x;
  if (oroStr <= 0.001) {
    return vec4f(0.0, 1.0, 0.0, 0.0);
  }
  let windXZ = u.windScale.xz;
  let windSpd = length(windXZ);
  let windDir = select(vec2f(0.96, 0.28), windXZ / max(windSpd, 1e-4), windSpd > 1e-3);
  let perpWind = vec2f(-windDir.y, windDir.x);

  var groundY = u.heightFog.y;
  var roofY = groundY;
  var slopeGrad = vec2f(0.0);
  var buildingMask = 0.0;

  if (u.oroParams1.x > 0.5) {
    let tuv = vec2f(
      (relPos.x - u.oroTerrain.x) * u.oroParams1.w,
      (relPos.z - u.oroTerrain.y) * u.oroTerrain.z,
    );
    if (all(tuv >= vec2f(0.0)) && all(tuv <= vec2f(1.0))) {
      let texDims = max(vec2f(textureDimensions(terrainHeightTex, 0)), vec2f(1.0));
      let texel = 1.0 / texDims;
      let hC = textureSampleLevel(terrainHeightTex, linearSamp, tuv, 0.0);
      let hR = textureSampleLevel(terrainHeightTex, linearSamp, clamp(tuv + vec2f(texel.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0);
      let hU = textureSampleLevel(terrainHeightTex, linearSamp, clamp(tuv + vec2f(0.0, texel.y), vec2f(0.0), vec2f(1.0)), 0.0);
      let ySpan = u.oroParams1.z - u.oroParams1.y;
      groundY = u.oroParams1.y + hC.r * ySpan;
      roofY = u.oroParams1.y + max(hC.r, hC.g) * ySpan;
      let gx = (hR.r - hC.r) * ySpan * texDims.x * u.oroParams1.w;
      let gz = (hU.r - hC.r) * ySpan * texDims.y * u.oroTerrain.z;
      slopeGrad = vec2f(gx, gz);
      let bldHeight = max(roofY - groundY, 0.0);
      buildingMask = smoothstep(80.0, 320.0, bldHeight) * (1.0 - smoothstep(roofY - 60.0, roofY + 140.0, worldY));
    }
  } else {
    // Analytical SF ridge + canyon model anchored in f64-shifted coordinates (no SF f32 swim).
    let q = u.oroAdvect.xyz + relPos * u.oroTerrain.w;
    let ridgeA = valueNoise3(vec3f(q.x * 0.7, 0.25, q.z * 0.7));
    let ridgeB = valueNoise3(vec3f(q.x * 1.45 + 7.3, 0.65, q.z * 1.45 + 3.1));
    let hillNorm = clamp(ridgeA * 0.68 + ridgeB * 0.32, 0.0, 1.0);
    groundY = u.heightFog.y + hillNorm * 420.0;
    let dEps = 0.08;
    let ridgeRx = valueNoise3(vec3f((q.x + dEps) * 0.7, 0.25, q.z * 0.7));
    let ridgeRz = valueNoise3(vec3f(q.x * 0.7, 0.25, (q.z + dEps) * 0.7));
    slopeGrad = vec2f(ridgeRx - ridgeA, ridgeRz - ridgeA) * (420.0 * u.oroTerrain.w / dEps);
    // Urban canyon eddy proxy below skyscraper rooflines.
    let towerNoise = valueNoise3(vec3f(q.x * 3.1 + 19.4, q.y * 0.35, q.z * 3.1 + 11.2));
    buildingMask = smoothstep(0.54, 0.84, towerNoise) * (1.0 - smoothstep(300.0, 950.0, worldY - u.heightFog.y));
  }

  // Windward slopes pile marine fog upward; leeward slopes spill mist down the crest.
  let slopeAlongWind = dot(slopeGrad, windDir);
  let hillAboveBase = max(groundY - u.heightFog.y, 0.0);
  let coastalTilt = dot(relPos.xz, windDir) * (u.oroParams0.y * 0.001);
  let crestLift = hillAboveBase * u.oroParams0.z * 0.62 + max(slopeAlongWind, 0.0) * 160.0;
  let leeSpill = max(-slopeAlongWind, 0.0) * 120.0 * u.oroParams0.z;
  let ceilingShift = (crestLift - leeSpill * 0.35 + coastalTilt) * oroStr;

  // Orographic condensation thickens windward ridges & leeward spilling curtains.
  let densMult = 1.0 + oroStr * (
    clamp(slopeAlongWind * 1.4, -0.25, 0.45)
    + smoothstep(80.0, 360.0, hillAboveBase) * u.oroParams0.z * 0.32
  );

  // Skyscraper canyon wrapping + vertical wind shear curling mist around tower facades.
  let wrapAmt = u.oroParams0.w * oroStr;
  let shearH = clamp((worldY - u.heightFog.y) * u.heightFog.w, 0.0, 2.5);
  let shearVec = windDir * (u.oroAdvect.w * shearH * 38.0 * oroStr);
  let eddySign = select(-1.0, 1.0, fract(dot(relPos.xz * 0.0031, perpWind)) > 0.5);
  let wrapVec = perpWind * (eddySign * buildingMask * wrapAmt * 110.0) - windDir * (buildingMask * wrapAmt * 55.0);
  let warpXZ = shearVec + wrapVec;

  return vec4f(ceilingShift, max(densMult, 0.2), warpXZ.x, warpXZ.y);
}

@compute @workgroup_size(8, 8, 1)
fn cs_inject(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(u32(u.dimsInfo.x), u32(u.dimsInfo.y), u32(u.dimsInfo.z));
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }

  let uv = (vec2f(f32(gid.x), f32(gid.y)) + 0.5) / u.dimsInfo.xy;
  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  let rayOffset = u.fwdScale.xyz
    + u.rightAspect.xyz * (ndcX * u.eyeTan.w * u.rightAspect.w)
    + u.upTime.xyz * (ndcY * u.eyeTan.w);
  let rd = normalize(rayOffset);

  let nearDist = u.depthBase.x;
  let log2Ratio = u.depthBase.z;
  let invSlices = u.dimsInfo.w;

  // Spatial IGN + temporal golden-ratio Z-slice jitter to eliminate Z-banding.
  let jitterZ = select(0.5, fract(ign(vec2f(f32(gid.x), f32(gid.y))) + u.temporal.y), u.temporal.w > 0.5);
  let dSample = sliceToDepthLocal(f32(gid.z) + jitterZ, invSlices, nearDist, log2Ratio);
  let relPos = rayOffset * dSample;
  let worldPos = u.eyeTan.xyz + relPos;

  // 0. Dynamic vehicle, explosion & volumetric drift-smoke wakes (hollowed core + helical rim, or additive smoke volume #1567).
  var wakeCarve = 1.0;
  var wakeRimBoost = 0.0;
  var wakeScatterBoost = 0.0;
  var driftSmokeSigmaT = 0.0;
  var driftSmokeMask = 0.0;
  var wispWarp = vec3f(0.0);
  let wakeCount = min(wakes.info.x, ${MAX_FROXEL_WAKES}u);
  for (var wi = 0u; wi < wakeCount; wi++) {
    let w = wakes.items[wi];
    let wt = w.extra.w;
    if (wt <= 0.001) {
      continue;
    }
    let toF = relPos - w.posRadius.xyz;
    let axis = w.dirLen.xyz;
    let segHalf = w.dirLen.w;
    let along = clamp(dot(toF, axis), -segHalf, segHalf);
    let radVec = toF - axis * along;
    let radLen = length(radVec);
    let uNorm = radLen * w.params.w;
    let rimOuter = 1.0 + max(w.extra.z, 0.25);
    if (uNorm >= rimOuter) {
      continue;
    }
    let coreMask = 1.0 - smoothstep(0.12, 0.92, uNorm);
    if (w.extra.x >= 2.5) {
      // Kind 3 ('smoke'): additive volumetric drift-smoke plume lit from inside by nearby taillights & streetlamps (#1567, #2095).
      let billow = 0.62 + 0.38 * sin(w.params.z + along * 0.14 + radLen * 0.22);
      let smokeW = coreMask * clamp(w.params.x, 0.0, 1.0) * billow * wt;
      driftSmokeSigmaT += smokeW * 0.036;
      driftSmokeMask = min(1.0, driftSmokeMask + smokeW * 1.45);
      wakeScatterBoost += coreMask * w.extra.y * wt;
      wakeRimBoost += coreMask * 0.25 * wt;
    } else {
      wakeCarve *= (1.0 - coreMask * clamp(w.params.x, 0.0, 0.98) * wt);

      let rimMask = smoothstep(0.45, 0.95, uNorm) * (1.0 - smoothstep(0.95, rimOuter, uNorm));
      let swirl = w.params.y * wt;
      if (rimMask > 0.001 && swirl > 0.001) {
        let cCross = cross(axis, radVec);
        let cLen = length(cCross);
        let tang = select(vec3f(0.0, 1.0, 0.0), cCross / max(cLen, 1e-4), cLen > 1e-4);
        let helical = sin(w.params.z + along * 0.12 + uNorm * 3.14159);
        wispWarp += tang * (rimMask * swirl * w.posRadius.w * 0.48) + vec3f(0.0, helical * rimMask * swirl * 8.0, 0.0);
        wakeRimBoost += rimMask * (0.30 * swirl + 0.20 * w.extra.y * wt);
        wakeScatterBoost += rimMask * w.extra.y * wt;
      }
    }
  }
  // Clamp overlapping donut/drift wake accumulations so repeated passes through residual smoke cannot
  // scale envWakeBoost/localWakeBoost or sigmaT unboundedly (#2096).
  wakeScatterBoost = min(wakeScatterBoost, 2.2);
  wakeRimBoost = min(wakeRimBoost, 2.0);
  driftSmokeSigmaT = min(driftSmokeSigmaT, 0.45);

  // 1. Procedural SF marine-layer height fog + orographic lift/wrap + animated 3D FBM wisps + ambient haze.
  var baseDens = u.depthBase.w;
  var hDens = u.heightFog.x;
  var dayLayer = u.cloudShadowMeta.w;
  if (u.timing.w != 1e9) {
    // West of the front is foggy, regardless of view direction. Share the
    // march's world-Z displacement, reserving 20 m of its 120 m bound for
    // each shoulder of the transition. Only sample noise near the front.
    let behind = u.timing.w - relPos.x;
    if (behind < 1200.0) {
      var cover = 0.0;
      if (behind > -1200.0) {
        var shift = 0.0;
        if (u.albedoNoise.w > 0.001) {
          let z = u.weather.z + relPos.z * 0.00035;
          shift = clamp((noise2(vec2f(z, u.upTime.w * 0.01)) - 0.5) * 2400.0, -1000.0, 1000.0);
        }
        cover = smoothstep(-200.0, 200.0, behind + shift);
      }
      baseDens = mix(u.weather.x, baseDens, cover);
      hDens = mix(u.weather.y, hDens, cover);
      dayLayer *= cover;
    }
  }
  var sigmaT = max(baseDens, 0.0);
  if (dayLayer > 0.0) {
    let h = (worldPos.y - u.heightFog.y) * METERS_PER_CELL;
    // Keep a thin mist below the stratus. The top rises farther than the base in columns of dense fog.
    let fringe = 1.0 - smoothstep(120.0, 280.0, h);
    var extra = 0.00012 + 0.00056 * fringe;
    if (h > 20.0 && h < 174.0) {
      // Keep the marine wind origin unwrapped. Only noise2 wraps (period 2048),
      // after scaling to ~210 m intervals, or the crests jump as the eye moves.
      let q = u.counts.yw + relPos.xz * u.windScale.w;
      let n = 2.0 * smoothstep(0.2, 0.8, noise2(q * 0.86)) - 1.0;
      let mist = 0.0036 * (1.0 + 0.34 * n) * smoothstep(20.0, 86.0, h);
      let stratus = 0.033 * smoothstep(85.0 + 3.0 * n, 115.0 + 3.0 * n, h);
      let cap = 1.0 - smoothstep(123.0 + 15.0 * n, 159.0 + 15.0 * n, h);
      extra += (mist + stratus) * cap;
    }
    sigmaT += dayLayer * extra;
  }
  var crestFactor = 0.5;
  let oro = evalOrographic(relPos, worldPos.y);
  let advectedRelPos = relPos + vec3f(oro.z, 0.0, oro.w) + wispWarp;
  if (hDens > 0.0) {
    let y = worldPos.y;
    let yBase = u.heightFog.y;
    let yTop = u.heightFog.z + oro.x;
    let noiseAmt = u.albedoNoise.w;
    // Skip 3D FBM completely for sky froxels strictly above the maximum wavy ceiling (plus Style C billow headroom when active).
    if (y < yTop + noiseAmt * 140.0 + 40.0 + u.timing.y * 850.0) {
      let invFalloff = u.heightFog.w;
      var wisp = 0.5;
      if (noiseAmt > 0.001) {
        wisp = fbm3(advectedRelPos, gid.z < 28u);
      }
      // Wavy marine-layer ceiling modulated by Pacific-drifted FBM + orographic ridge contour.
      var topMod = yTop + (wisp - 0.5) * noiseAmt * 260.0;
      let span = max(1.0 / max(invFalloff, 1e-6), 1.0);
      // Broken billowing banks (Style C dawn, #1160): multi-scale world noise carves irregular openings with open water
      // between them AND swells bank cores vertically into rounded billows instead of a flat-topped horizontal sheet.
      // Zero (the default) leaves the bank whole.
      var bankMod = 1.0;
      let breakup = u.timing.y;
      let p0 = u.counts.yzw + advectedRelPos * u.windScale.w;
      if (breakup > 0.0) {
        // Domain-warped coastal drift tongues: alternating billowing fog banks and clear water openings across near, mid, and far bay.
        let warp = vec2f(
          valueNoise3(p0 * vec3f(0.65, 0.12, 0.65) + vec3f(3.7, 0.0, 11.3)) - 0.5,
          valueNoise3(p0 * vec3f(0.65, 0.12, 0.65) + vec3f(19.1, 0.0, 5.9)) - 0.5,
        ) * 1.15;
        let rx = (p0.x + warp.x) * 0.76 + (p0.z + warp.y) * 0.65;
        let rz = -(p0.x + warp.x) * 0.65 + (p0.z + warp.y) * 0.76;
        let qb = vec3f(rx * 1.45, p0.y * 0.14, rz * 0.85);
        let nb = valueNoise3(qb) * 0.56
          + valueNoise3(qb * 2.2 + vec3f(7.1, 3.3, 1.9)) * 0.28
          + valueNoise3(qb * 4.5 + vec3f(13.7, 5.1, 9.3)) * 0.16;
        let ragged = nb + (wisp - 0.5) * 0.34;
        let mask = smoothstep(0.54, 0.80, ragged);
        bankMod = mix(1.0, mask, breakup);
        // Uneven billowing crests: thin edges hug the water while dense bank cores swell organically upward.
        topMod = mix(topMod, 160.0 + pow(mask, 1.0) * 1050.0 + (wisp - 0.5) * 320.0, breakup);
      }
      let belowCeiling = 1.0 - smoothstep(topMod - span, topMod, y);
      let expDecay = exp(-max(y - yBase, 0.0) * invFalloff * 0.45);
      // Advected coastal marine-layer drift (#1568): low onshore curls rolling faster near crest and shearing over streets.
      var coastalMod = 1.0;
      if (u.coastalAtmo.w > 0.01) {
        let shearPos = p0 + vec3f(u.windScale.x * 0.0022 * max(y - yBase, 0.0), 0.0, u.windScale.z * 0.0022 * max(y - yBase, 0.0));
        let curlRoll = valueNoise3(vec3f(shearPos.x * 1.15, shearPos.y * 0.35 + 1.7, shearPos.z * 1.15));
        coastalMod = mix(1.0, 0.62 + 0.78 * curlRoll, u.coastalAtmo.w * clamp(belowCeiling, 0.0, 1.0));
      }
      let wispMod = mix(1.0, 0.35 + 1.3 * wisp, noiseAmt);
      sigmaT += hDens * belowCeiling * expDecay * wispMod * oro.y * bankMod * coastalMod;
      crestFactor = smoothstep(topMod - span * 1.4, topMod, y);
    } else {
      crestFactor = 1.0;
    }
  }
  // Distant volumetric rain curtains (22 m .. 600 m, #1568): wind-slanted rain-shaft sheets naturally occluded by buildings.
  var rainCurtainSigma = 0.0;
  if (u.coastalAtmo.x > 0.01 && dSample > 220.0) {
    let rainStr = u.coastalAtmo.x;
    let distRamp = smoothstep(220.0, 900.0, dSample) * (1.0 - smoothstep(4200.0, 6200.0, dSample));
    if (distRamp > 0.005) {
      let slant = vec2f(u.windScale.x, u.windScale.z) * 0.012;
      let rCoord = vec3f(
        u.counts.y * 1.6 + (relPos.x + relPos.y * slant.x) * 0.0018,
        relPos.y * 0.00028 + u.upTime.w * 0.14,
        u.counts.w * 1.6 + (relPos.z + relPos.y * slant.y) * 0.0018,
      );
      let sheet0 = valueNoise3(rCoord);
      let sheet1 = valueNoise3(rCoord * vec3f(2.4, 0.65, 2.4) + vec3f(5.3, 1.1, 8.7));
      let shaft = smoothstep(0.42, 0.84, sheet0 * 0.62 + sheet1 * 0.38);
      let altFade = 1.0 - smoothstep(900.0, 2600.0, worldPos.y);
      rainCurtainSigma = rainStr * distRamp * shaft * altFade * 0.0038;
    }
  }
  if (sigmaT > 0.0) {
    sigmaT = sigmaT * wakeCarve + (hDens + baseDens) * wakeRimBoost * 0.45;
  }
  let ambNear = u.timing.z;
  if (ambNear > nearDist + 1.0 && sigmaT > 0.0) {
    // Keep foreground hero vehicle razor-crisp in atmospheric fog while allowing near-field
    // drift-smoke & night-rain scattering inside the chase-camera range (#2095).
    let nearRainMist = clamp(u.coastalAtmo.x, 0.0, 1.0) * clamp(max(u.coastalAtmo.z, u.coastalAtmo.y), 0.0, 1.0);
    let ambFade = smoothstep(ambNear - 20.0, ambNear + 25.0, dSample);
    sigmaT *= max(ambFade, nearRainMist * 0.22);
  }
  sigmaT = sigmaT * max(u.fwdScale.w, 0.0) + driftSmokeSigmaT + rainCurtainSigma;

  // 2. In-scattering from directional sun/moon, ambient sky/city glow, and local volumetric lights.
  var inScatter = vec3f(0.0);
  if (sigmaT > 1e-6) {
    let albedo = u.albedoNoise.xyz;
    var envLightAccum = vec3f(0.0);
    var localLightAccum = vec3f(0.0);
    var crimsonLightAccum = vec3f(0.0);

    // Directional sun/moon with Henyey-Greenstein phase and optional shadow/visibility map.
    let sunBaseVis = u.sunColVis.w;
    if (sunBaseVis > 0.0 && any(u.sunColVis.xyz > vec3f(0.0))) {
      var sunVis = sunBaseVis;
      // Analytical vertical self-shadowing inside the marine layer bank (brighter near crest).
      if (hDens > 0.0) {
        let depthIntoBank = max(u.heightFog.z - worldPos.y, 0.0) * METERS_PER_CELL;
        let bankAtten = exp(-depthIntoBank * hDens * 0.18);
        sunVis *= mix(0.45, 1.0, bankAtten);
      }
      if (u.ambSkyMode.w > 2.5) {
        // Toroidal voxel SunMaps lookup (r32float, f64-wrapped eyeU/eyeV/eyeS packed in sunShadowProj).
        let sunU = u.sunShadowProj[0].xyz;
        let invTexel = u.sunShadowProj[0].w;
        let sunV = u.sunShadowProj[1].xyz;
        let sunSide = i32(u.sunShadowProj[1].w);
        let sunDirMap = u.sunShadowProj[2].xyz;
        let eyeS = u.sunShadowProj[2].w;
        let eyeU = u.sunShadowProj[3].x;
        let eyeV = u.sunShadowProj[3].y;
        let around = u.sunShadowProj[3].z;
        let minVis = u.sunShadowProj[3].w;
        let du = dot(relPos, sunU) * invTexel;
        let dv = dot(relPos, sunV) * invTexel;
        let edgeDist = max(abs(du), abs(dv));
        if (edgeDist < around && sunSide > 0) {
          let wrap = sunSide - 1;
          let at = (vec2i(floor(vec2f(eyeU + du, eyeV + dv))) + sunSide) & vec2i(wrap);
          let blocker = textureLoad(sunMapTex, at, 0).r;
          let dVal = eyeS + dot(relPos, sunDirMap) + 0.5 / max(invTexel, 1e-6);
          let rawLit = select(minVis, 1.0, dVal >= blocker);
          let fade = smoothstep(around * 0.85, around, edgeDist);
          sunVis *= mix(rawLit, 1.0, fade);
        }
      } else if (u.ambSkyMode.w > 0.5) {
        let sc = u.sunShadowProj * vec4f(relPos, 1.0);
        if (sc.w > 1e-4) {
          let sndc = sc.xyz / sc.w;
          let suv = vec2f(sndc.x * 0.5 + 0.5, 0.5 - sndc.y * 0.5);
          if (all(suv >= vec2f(0.0)) && all(suv <= vec2f(1.0)) && sndc.z >= 0.0 && sndc.z <= 1.0) {
            let mapVal = textureSampleLevel(sunShadowTex, linearSamp, suv, 0.0).r;
            if (u.ambSkyMode.w < 1.5) {
              sunVis *= select(0.0, 1.0, sndc.z - u.ambGroundBias.w <= mapVal);
            } else {
              sunVis *= clamp(mapVal, 0.0, 1.0);
            }
          }
        }
      }
      // Rolling volumetric cloud ground-shadow transmittance (#1568) carving moving light shafts through marine fog.
      if (u.cloudShadowMeta.x > 0.5 && sunVis > 0.005) {
        let csUv = relPos.xz * u.cloudShadowMeta.y + vec2f(0.5);
        if (all(csUv >= vec2f(0.01)) && all(csUv <= vec2f(0.99))) {
          let csTrans = textureSampleLevel(cloudShadowTex, linearSamp, csUv, 0.0).r;
          sunVis *= mix(1.0, clamp(csTrans, 0.25, 1.0), u.cloudShadowMeta.z);
        }
      }
      let cosSun = dot(rd, u.sunDirG.xyz);
      let sunPhase = dualPhase(cosSun, u.sunDirG.w);
      envLightAccum += u.sunColVis.xyz * (sunVis * sunPhase);
    }

    // Ambient sky overhead + warm city/ground under-glow + night urban light-pollution dome (#1568).
    let amb = mix(u.ambGroundBias.xyz, u.ambSkyMode.xyz, clamp(crestFactor, 0.0, 1.0));
    envLightAccum += amb * INV_4PI;
    if (u.coastalAtmo.y > 0.001) {
      let elev = clamp(rd.y, -0.05, 1.0);
      let horizonBand = exp(-max(elev, 0.0) * 5.2) * smoothstep(-0.08, 0.06, elev);
      let distWeight = smoothstep(140.0, 1800.0, dSample);
      let warmDome = vec3f(0.36, 0.21, 0.11);
      let civicCyan = vec3f(0.09, 0.17, 0.26);
      let domeRgb = mix(warmDome, civicCyan, smoothstep(0.06, 0.34, elev));
      envLightAccum += domeRgb * (u.coastalAtmo.y * horizonBand * distWeight * 0.52);
    }

    // Local point & spot lights (car headlights, SF street lamps, neon signs, taillights, fires).
    let neonGain = u.coastalAtmo.z;
    let nightVolWeight = clamp(max(neonGain, u.coastalAtmo.y), 0.0, 1.5);
    let rainStr = clamp(u.coastalAtmo.x, 0.0, 1.0);
    let rainCurtainHit = clamp(rainCurtainSigma * 260.0, 0.0, 1.0);
    // Rain-mist & rain-curtain scattering factor (zero when rainCurtains == 0 so daytime/clear fog is unchanged, #2095).
    let rainMist = max(rainCurtainHit, rainStr * (0.45 + 0.55 * (1.0 - smoothstep(180.0, 900.0, dSample))));
    let lightCount = min(lights.info.x, ${MAX_FROXEL_LIGHTS}u);
    for (var i = 0u; i < lightCount; i++) {
      let l = lights.items[i];
      let toFroxel = relPos - l.posRange.xyz;
      let distSq = dot(toFroxel, toFroxel);
      let rNorm = distSq * l.posRange.w;
      if (rNorm >= 1.0) {
        continue;
      }
      let win = 1.0 - rNorm * rNorm;
      let falloff = (win * win) / (1.0 + distSq * l.params.x);
      let invDist = inverseSqrt(max(distSq, 1e-6));
      let lightToFroxel = toFroxel * invDist;

      var cone = 1.0;
      if (l.dirCone.w > -1.5) {
        let cosAng = dot(lightToFroxel, l.dirCone.xyz);
        cone = clamp((cosAng - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
        cone = cone * cone * (3.0 - 2.0 * cone);
        if (cone <= 0.0) {
          continue;
        }
      }

      // Coloured neon, crimson taillight/brake & crisp twin headlight volumetric scattering (#1568, #2095).
      let cMax = max(l.colSpot.r, max(l.colSpot.g, l.colSpot.b));
      let cMin = min(l.colSpot.r, min(l.colSpot.g, l.colSpot.b));
      let sat = select(0.0, (cMax - cMin) / max(cMax, 1e-4), cMax > 1e-4);
      let gbMax = max(l.colSpot.g, l.colSpot.b);
      let isCrimson = smoothstep(0.55, 0.88, sat) * smoothstep(2.6, 5.0, l.colSpot.r / max(gbMax, 1e-4));
      let isHeadlight = select(0.0, 1.0, l.dirCone.w > 0.25 && l.params.y >= 0.62) * (1.0 - smoothstep(0.30, 0.55, sat));
      let bleedBoost = 1.0 + sat * sat * neonGain * (0.45 + 0.55 * (1.0 - rNorm));

      // Incoming photon direction is lightToFroxel; scattered direction to eye is -rd.
      let cosLight = dot(lightToFroxel, -rd);
      var lPhase = dualPhase(cosLight, l.params.y);
      if (driftSmokeMask > 0.001) {
        // Multiple-scattering isotropic fill inside dense kind==3 tire smoke so plumes glow from within at any view angle;
        // keep bright headlights gentler (0.14) than crimson taillights/streetlamps (0.32) so nose-in-smoke reads volumetric (#2096).
        let smokeIso = mix(0.32, 0.14, isHeadlight);
        lPhase = mix(lPhase, max(lPhase, smokeIso), driftSmokeMask * 0.85);
      }
      if (isHeadlight > 0.01 && rainMist > 0.001) {
        // Falling raindrops backscatter player-forward twin headlight cones so beams cut crisply through rain curtains.
        lPhase += isHeadlight * rainMist * (0.045 + 0.075 * nightVolWeight);
      }

      // Boost saturated crimson taillights/brakes & twin headlights inside night rain curtains and kind==3 drift-smoke wakes (#2095, #2096).
      // Gate amplification and chroma lock by darkness (nightScale) so daylight scattering stays un-tinted.
      let nightScale = clamp(nightVolWeight, 0.0, 1.0);
      let crimsonMedium = isCrimson * nightScale * (driftSmokeMask * (0.70 + 1.00 * nightVolWeight) + rainMist * (0.95 + 1.55 * nightVolWeight));
      let headMedium = isHeadlight * nightScale * (rainMist * (0.65 + 1.45 * nightVolWeight) + driftSmokeMask * (0.15 + 0.25 * nightVolWeight));
      let mediumBoost = 1.0 + crimsonMedium + headMedium;

      var emitCol = l.colSpot.xyz;
      if (isCrimson > 0.01 && nightScale > 0.001 && (driftSmokeMask > 0.001 || rainMist > 0.001)) {
        // Preserve deep saturated crimson chromaticity inside night smoke/rain (suppress G/B lift so tonemapping never washes to pink/white).
        let chromaLock = isCrimson * nightScale * clamp(max(driftSmokeMask, rainMist * 0.95), 0.0, 1.0);
        emitCol = vec3f(emitCol.r, emitCol.g * mix(1.0, 0.25, chromaLock), emitCol.b * mix(1.0, 0.18, chromaLock));
      }

      let lightContrib = emitCol * (falloff * cone * lPhase * l.params.z * bleedBoost * mediumBoost);
      if (isCrimson > 0.01) {
        crimsonLightAccum += lightContrib;
      } else {
        localLightAccum += lightContrib;
      }
    }

    // Inside kind==3 drift smoke, do not artificially amplify ambient sky/ground scatter beyond 1.0
    // so dense plumes never glow like a lantern when headlights are off (#2096).
    let dm = clamp(driftSmokeMask, 0.0, 1.0);
    let envWakeBoost = mix(1.0 + wakeScatterBoost * 0.65, 1.0, dm);
    let localWakeBoost = mix(1.0 + wakeScatterBoost * 0.65, 1.0 + wakeScatterBoost * 0.90, dm);
    let crimsonWakeBoost = mix(localWakeBoost, 1.0 + wakeScatterBoost * 0.95, clamp(nightVolWeight, 0.0, 1.0));
    let rawCrimsonScatter = albedo * crimsonLightAccum * sigmaT * crimsonWakeBoost;
    // Inside brake-lit night drift smoke or rain mist, suppress pale ambient/streetlamp green-blue lift so rear brake scatter reads deep crimson instead of milky pink (#2096).
    let nightScaleFinal = clamp(nightVolWeight, 0.0, 1.0);
    let crimsonMistMask = max(driftSmokeMask, rainMist * 0.65);
    var envSuppr = 1.0;
    var nonCrimsonTint = vec3f(1.0);
    if (crimsonMistMask > 0.001 && crimsonLightAccum.r > 0.05 && nightScaleFinal > 0.001) {
      let crDom = clamp(crimsonMistMask * smoothstep(0.05, 0.35, crimsonLightAccum.r) * nightScaleFinal, 0.0, 1.0);
      envSuppr = mix(1.0, 0.38, crDom);
      nonCrimsonTint = vec3f(mix(1.0, 0.78, crDom), mix(1.0, 0.28, crDom), mix(1.0, 0.22, crDom));
    }
    // Uniform-RGB C1 soft-shoulder on crimson per-meter radiance:
    //   rain curtains / clear (dm == 0): knee 0.20 -> ceiling 0.46 m^-1 (rain crimson visibility untouched)
    //   dense drift smoke (dm == 1): knee 0.16 -> ceiling 0.35 m^-1 (L_inf = 0.35/0.45 = 0.78 linear -> vivid textured crimson folds without flat R>=250 clipping, #2096).
    let crKnee = mix(0.20, 0.16, dm);
    let crHead = mix(0.26, 0.19, dm);
    let crPeak = max(rawCrimsonScatter.r, max(rawCrimsonScatter.g, rawCrimsonScatter.b));
    var crScale = 1.0;
    if (crPeak > crKnee) {
      crScale = (crKnee + crHead * (1.0 - exp(-(crPeak - crKnee) / max(crHead, 1e-4)))) / max(crPeak, 1e-4);
    }
    let rawEnvScatter = albedo * envLightAccum * envWakeBoost * envSuppr * nonCrimsonTint * sigmaT;
    let rawLocalScatter = albedo * localLightAccum * localWakeBoost * nonCrimsonTint * sigmaT;
    // Uniform-RGB C1 soft-shoulder on non-crimson per-meter radiance:
    //   normal rain curtains (dm == 0): knee 0.22 -> ceiling 0.48 m^-1, envScatter untouched (twin headlight cones stay crisp)
    //   dense drift smoke (dm == 1): fold the drift-smoke share of ambient envScatter into the cap and couple its ceiling
    //   to Beer-Lambert equilibrium radiance (L_inf <= 0.40 linear -> 0.081 + 0.099 = 0.18 m^-1 at sigmaT = 0.45) so paired
    //   headlights, overhead streetlamps, and ambient sky/dome stay well below bloom threshold at any smoke density (#2096).
    let driftSigmaEff = clamp(sigmaT, 0.01, 0.45);
    let locKnee = mix(0.22, 0.18 * driftSigmaEff, dm);
    let locHead = mix(0.26, 0.22 * driftSigmaEff, dm);
    let rawNonCrimson = rawLocalScatter + rawEnvScatter * dm;
    let locPeak = max(rawNonCrimson.r, max(rawNonCrimson.g, rawNonCrimson.b));
    var locScale = 1.0;
    if (locPeak > locKnee) {
      locScale = (locKnee + locHead * (1.0 - exp(-(locPeak - locKnee) / max(locHead, 1e-4)))) / max(locPeak, 1e-4);
    }
    let cappedLocalScatter = rawNonCrimson * locScale;
    let cappedCrimsonScatter = rawCrimsonScatter * crScale;
    // Bound combined non-crimson + crimson per-meter radiance:
    //   rain curtains (dm == 0): knee 0.48 -> ceiling 0.62 m^-1 (untouched)
    //   dense drift smoke (dm == 1): knee 0.35 -> ceiling 0.44 m^-1 (L_inf <= 0.98 linear -> overlapping headlights + streetlamps + crimson brakes stay below whiteout, #2096).
    let combKnee = mix(0.48, 0.35, dm);
    let combHead = mix(0.14, 0.09, dm);
    var combLocalCrimson = cappedLocalScatter + cappedCrimsonScatter;
    let combPeak = max(combLocalCrimson.r, max(combLocalCrimson.g, combLocalCrimson.b));
    if (combPeak > combKnee) {
      let combScale = (combKnee + combHead * (1.0 - exp(-(combPeak - combKnee) / max(combHead, 1e-4)))) / max(combPeak, 1e-4);
      combLocalCrimson *= combScale;
    }
    inScatter = rawEnvScatter * (1.0 - dm) + combLocalCrimson;
  }

  var result = vec4f(inScatter, sigmaT);

  // 3. Temporal reprojection against previous frame's unjittered froxel volume.
  // Reject history only in the band swept since the last injection. Both
  // positions use the current eye, so walking does not move a stationary bank.
  let swept = u.timing.w != u.weather.w
    && relPos.x >= min(u.timing.w, u.weather.w) - 1200.0
    && relPos.x <= max(u.timing.w, u.weather.w) + 1200.0;
  if (u.temporal.z > 0.5 && !swept) {
    let dCenter = sliceToDepthLocal(f32(gid.z) + 0.5, invSlices, nearDist, log2Ratio);
    let relCenter = rayOffset * dCenter;
    let prevClip = u.prevRelViewProj * vec4f(relCenter, 1.0);
    let prevNear = u.prevDepth.x;
    let prevMax = u.prevDepth.y;
    if (prevClip.w > prevNear && prevClip.w < prevMax) {
      let prevNdc = prevClip.xy / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
        let prevW = depthToSliceLocal(prevClip.w, u.dimsInfo.z, prevNear, u.prevDepth.z) * invSlices;
        let prevVal = textureSampleLevel(prevScatter, linearSamp, vec3f(prevUv, prevW), 0.0);
        // Clamp to non-negative finite values before EMA blending; respond faster inside dynamic wake tunnels.
        let safePrev = max(prevVal, vec4f(0.0));
        let wakeAlphaBoost = select(0.0, u.timing.x, wakeCarve < 0.96 || wakeRimBoost > 0.04 || driftSmokeMask > 0.02);
        let effAlpha = clamp(max(u.temporal.x, wakeAlphaBoost), 0.01, 1.0);
        result = mix(safePrev, result, effAlpha);
      }
    }
  }

  textureStore(currScatter, vec3i(gid), result);
}
`

export const FROXEL_INJECT_WGSL = INJECT_WGSL

const INTEGRATE_WGSL = /* wgsl */ `
${COMPUTE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> iu: InjectUniforms;
@group(0) @binding(1) var scatterIn: texture_3d<f32>;
@group(0) @binding(2) var integratedOut: texture_storage_3d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_integrate(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(u32(iu.dimsInfo.x), u32(iu.dimsInfo.y), u32(iu.dimsInfo.z));
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }

  let uv = (vec2f(f32(gid.x), f32(gid.y)) + 0.5) / iu.dimsInfo.xy;
  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  let rayOffset = iu.fwdScale.xyz
    + iu.rightAspect.xyz * (ndcX * iu.eyeTan.w * iu.rightAspect.w)
    + iu.upTime.xyz * (ndcY * iu.eyeTan.w);
  let rayLen = length(rayOffset);

  let nearDist = iu.depthBase.x;
  let invSlices = iu.dimsInfo.w;
  let sliceRatio = exp2(iu.depthBase.z * invSlices);

  var accScatter = vec3f(0.0);
  var accTrans = 1.0;
  var d0 = nearDist;

  for (var z = 0u; z < dims.z; z++) {
    let d1 = d0 * sliceRatio;
    let dsMeters = (d1 - d0) * rayLen * METERS_PER_CELL;
    d0 = d1;

    let cell = textureLoad(scatterIn, vec3i(i32(gid.x), i32(gid.y), i32(z)), 0);
    let inScatter = max(cell.rgb, vec3f(0.0));
    let sigmaT = max(cell.a, 0.0);
    let tau = sigmaT * dsMeters;
    let sliceTrans = exp(-tau);

    // Analytical constant-medium Beer-Lambert integration with Taylor guard for small optical depth.
    var integFactor: f32;
    if (tau > 1e-3) {
      integFactor = (1.0 - sliceTrans) / max(sigmaT, 1e-6);
    } else {
      integFactor = dsMeters * (1.0 - 0.5 * tau + 0.16666667 * tau * tau);
    }

    accScatter += accTrans * (inScatter * integFactor);
    accTrans *= sliceTrans;
    textureStore(integratedOut, vec3i(i32(gid.x), i32(gid.y), i32(z)), vec4f(accScatter, accTrans));
  }
}
`

const COMPOSITE_WGSL = /* wgsl */ `
struct FroxelCompositeView {
  // xy: active viewport size (0 => fall back to sceneDepth dimensions), z: hasFarDepth (0/1), w: skyWeight (0..1)
  viewport: vec4f,
  // x: forward.y, y: right.y * tanHalf * aspect, z: up.y * tanHalf, w: eyeAboveSea (cells; > 0 clamps distant ocean rays to sea plane)
  seaRay: vec4f,
  // xy: how much of \`veil\` the picture takes, z: whether there is one
  veil: vec4f,
}

@group(0) @binding(0) var froxelFogVolume: texture_3d<f32>;
@group(0) @binding(1) var froxelFogSampler: sampler;
@group(0) @binding(2) var<uniform> froxelFogParams: FroxelFogParams;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;
// What hangs in the air before all that wrote no depth (span-fog.ts); red: how much is seen through it.
@group(0) @binding(4) var veil: texture_2d<f32>;
@group(0) @binding(5) var<uniform> compView: FroxelCompositeView;

${FROXEL_FOG_WGSL}
@group(0) @binding(8) var<storage, read> lightInfo: vec4u;
@group(0) @binding(6) var<storage, read> edgeBits: array<u32>;
@group(0) @binding(7) var<storage, read_write> discontinuityMask: array<atomic<u32>>;

fn sceneSurface(px: vec2i, uv: vec2f) -> vec2f {
  let z = textureLoad(sceneDepth, px, 0);
  let nearD = froxelFogParams.flags.y;
  var linearDepth = froxelFogParams.depth.y;
  var isSky = z <= 0.0;
  if (!isSky) {
    linearDepth = nearD / z;
  }
  // Distant bay water past the marched voxel boxes writes sky depth (z = 0.0); intersect downward rays with the sea plane
  // so fog depth is continuous across the voxel-box boundary instead of jumping straight to maxDist (#1160).
  if (isSky && compView.seaRay.w > 0.0) {
    let ndcX = uv.x * 2.0 - 1.0;
    let ndcY = 1.0 - uv.y * 2.0;
    let rayOffY = compView.seaRay.x + compView.seaRay.y * ndcX + compView.seaRay.z * ndcY;
    if (rayOffY < -1e-4) {
      let seaLinearDepth = compView.seaRay.w / (-rayOffY);
      linearDepth = min(linearDepth, seaLinearDepth);
      isSky = false;
    }
  }

  return vec2f(linearDepth, f32(isSky));
}

fn maskIndex(col: vec2u, layer: u32, dims: vec3u) -> u32 {
  return (col.x + col.y * dims.x) * ((dims.z + 31u) / 32u) + layer / 32u;
}

@compute @workgroup_size(8, 8, 1)
fn cs_discontinuity(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(froxelFogVolume);
  if (any(gid.xy >= dims.xy)) { return; }
  let screen = vec2i(select(vec2f(textureDimensions(sceneDepth)), compView.viewport.xy, compView.viewport.x > 0.5));
  let tile = vec2f(screen) / vec2f(dims.xy);
  // Cover the full bilinear footprint, including sub-froxel-width geometry.
  let lo = max(vec2i(floor((vec2f(gid.xy) - 0.5) * tile)), vec2i(0));
  let hi = min(vec2i(ceil((vec2f(gid.xy) + 1.5) * tile)), screen);
  let invScreen = 1.0 / max(vec2f(screen), vec2f(1.0));
  var silhouette = false;
  if (compView.seaRay.w > 0.0) {
    // Under long-range coastal banks, smooth grazing sea foreshortening spans >10% across a 14-row froxel tile without
    // any real silhouette; detect actual per-pixel depth jumps (>10% between neighbours) so open water keeps smooth trilinear fog.
    for (var y = lo.y; y < hi.y && !silhouette; y++) {
      var prevD = -1.0;
      for (var x = lo.x; x < hi.x; x++) {
        let d = sceneSurface(vec2i(x, y), (vec2f(f32(x), f32(y)) + 0.5) * invScreen).x;
        if (prevD > 0.0 && max(d, prevD) > min(d, prevD) * 1.12) { silhouette = true; break; }
        if (y > lo.y) {
          let upD = sceneSurface(vec2i(x, y - 1), (vec2f(f32(x), f32(y - 1)) + 0.5) * invScreen).x;
          if (max(d, upD) > min(d, upD) * 1.12) { silhouette = true; break; }
        }
        prevD = d;
      }
    }
  } else {
    var dMin = 1e30;
    var dMax = 0.0;
    for (var y = lo.y; y < hi.y; y++) {
      for (var x = lo.x; x < hi.x; x++) {
        let d = sceneSurface(vec2i(x, y), (vec2f(f32(x), f32(y)) + 0.5) * invScreen).x;
        dMin = min(dMin, d);
        dMax = max(dMax, d);
      }
    }
    silhouette = dMax > dMin * 1.10;
  }
  if (silhouette) {
    for (var z = 0u; z < dims.z; z += 32u) {
      atomicOr(&discontinuityMask[maskIndex(gid.xy, z, dims)], 0xffffffffu);
    }
    return;
  }
  if (lightInfo.x == 0u) { return; }
  let pt = vec2i(gid.xy);
  let last = vec2i(dims.xy) - 1;
  let right = min(pt + vec2i(1,0), last);
  let below = min(pt + vec2i(0,1), last);
  for (var z = 0u; z < dims.z; z++) {
    let rgb = textureLoad(froxelFogVolume, vec3i(pt,i32(z)), 0).rgb;
    let rx = textureLoad(froxelFogVolume, vec3i(right,i32(z)), 0).rgb;
    let ry = textureLoad(froxelFogVolume, vec3i(below,i32(z)), 0).rgb;
    let bit = 1u << (z & 31u);
    let xEdge = length(rgb-rx) > 0.05 + 0.25 * min(length(rgb), length(rx));
    let yEdge = length(rgb-ry) > 0.05 + 0.25 * min(length(rgb), length(ry));
    if (xEdge || yEdge) { atomicOr(&discontinuityMask[maskIndex(gid.xy, z, dims)], bit); }
    if (xEdge) { atomicOr(&discontinuityMask[maskIndex(vec2u(right), z, dims)], bit); }
    if (yEdge) { atomicOr(&discontinuityMask[maskIndex(vec2u(below), z, dims)], bit); }
  }
}

@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

fn evalCompositeFog(pos: vec4f) -> vec4f {
  let depthDims = vec2f(textureDimensions(sceneDepth));
  let activeDims = select(depthDims, compView.viewport.xy, compView.viewport.x > 0.5 && compView.viewport.y > 0.5);
  let uv = pos.xy / max(activeDims, vec2f(1.0));
  let px = clamp(vec2i(pos.xy), vec2i(0), vec2i(depthDims) - vec2i(1));
  let surface = sceneSurface(px, uv);
  let linearDepth = surface.x;
  let isSky = surface.y > 0.5;
  var fog = sampleFroxelFog(uv, linearDepth);
  let dims = textureDimensions(froxelFogVolume);
  let col = min(vec2u(uv * vec2f(dims.xy)), dims.xy - 1u);
  let slice = froxelDepthToSlice(linearDepth, f32(dims.z), froxelFogParams.depth.x, froxelFogParams.depth.w);
  let layer = min(u32(max(slice - 0.5, 0.0)), dims.z - 1u);
  let word = maskIndex(col, layer, dims);
  if ((edgeBits[word] & (1u << (layer & 31u))) != 0u) {
    let grid = uv * vec2f(dims.xy) - 0.5;
    let base = vec2i(floor(grid));
    let f = fract(grid);
    let centreUv = (vec2f(col) + 0.5) / vec2f(dims.xy);
    let refDepth = sceneSurface(min(vec2i(centreUv * activeDims), vec2i(activeDims)-1), centreUv).x;
    let sameSurface = abs(refDepth - linearDepth) <= 0.10 * min(refDepth, linearDepth);
    let refFog = sampleFroxelFog(centreUv, linearDepth);
    var sum = vec4f(0.0);
    var weight = 0.0;
    for (var j = 0; j < 4; j++) {
      let offset = vec2i(j & 1, j >> 1);
      let tap = clamp(base + offset, vec2i(0), vec2i(dims.xy)-1);
      let tapUv = (vec2f(tap) + 0.5) / vec2f(dims.xy);
      let d = sceneSurface(min(vec2i(tapUv * activeDims), vec2i(activeDims)-1), tapUv).x;
      let delta = abs(d - linearDepth) / max(min(d, linearDepth), 0.001);
      let value = sampleFroxelFog(tapUv, linearDepth);
      let spatial = select(1.0 - f, f, offset != vec2i(0));
      let lightDelta = select(0.0, length(value.rgb - refFog.rgb) / (0.1 + length(refFog.rgb)), sameSurface);
      let w = spatial.x * spatial.y * exp2(-16.0 * delta - 2.0 * lightDelta);
      sum += value * w;
      weight += w;
    }
    if (weight > 0.00001) { fog = sum / weight; }
  }
  if (isSky) {
    var sw = clamp(compView.viewport.w, 0.0, 1.0);
    // The haze lies before a fog bank as it does before the land beside it, whatever the sky behind it takes (#2325).
    if (compView.veil.z > 0.5) { sw = mix(1.0, sw, clamp(textureSampleLevel(veil, froxelFogSampler, uv * compView.veil.xy, 0.0).r, 0.0, 1.0)); }
    if (sw <= 0.001) {
      return vec4f(0.0, 0.0, 0.0, 1.0);
    }
    fog = vec4f(fog.rgb * sw, mix(1.0, fog.a, sw));
  }
  // Blended with srcFactor: 'one', dstFactor: 'src-alpha' -> dst = dst * fog.a + fog.rgb.
  return vec4f(fog.rgb, fog.a);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return evalCompositeFog(pos);
}

struct FroxelReactOut {
  @location(0) colour: vec4f,
  @location(1) reactive: vec4f,
}

@fragment fn fs_react(@builtin(position) pos: vec4f) -> FroxelReactOut {
  let fog = evalCompositeFog(pos);
  let fogOpac = clamp(1.0 - fog.a, 0.0, 1.0);
  let scatterL = dot(max(fog.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let beamReact = clamp(scatterL / (0.45 + scatterL), 0.0, 0.85);
  let fogReact = clamp(max(fogOpac * fogOpac * 0.55, beamReact * 0.75), 0.0, 0.85);
  return FroxelReactOut(fog, vec4f(fogReact, 0.0, 0.0, 1.0));
}
`

export interface FroxelLightInput {
  kind: 'point' | 'spot'
  /** World-space position in cells (1 cell = 0.1 m). */
  position: V3
  /** Linear HDR colour / luminous intensity. */
  color: V3
  /** Effective maximum reach in cells. */
  range: number
  /** Distance (cells) where attenuation reaches 0.5 (default `range * 0.25`). */
  halfDist?: number
  /** Unit direction for spotlights (pointing out of the lamp). */
  direction?: V3
  /** Cosine of outer cone half-angle (spotlights only). */
  cosOuter?: number
  /** Cosine of inner cone half-angle (spotlights only). */
  cosInner?: number
  /** Henyey-Greenstein anisotropy g in `[-0.95, 0.95]` (default `0.62`). */
  anisotropy?: number
  /** Volumetric scattering multiplier (default `1.0`). */
  volumetricScale?: number
}

export type FroxelWakeKind = 'vehicle' | 'explosion' | 'eddy' | 'smoke'

export interface FroxelWakeInput {
  kind: FroxelWakeKind
  /** World-space center in cells (stored in f64 on CPU for SF precision). */
  position: V3
  /** Unit axis / travel direction (for capsule wakes; ignored/vertical for spherical blasts). */
  direction?: V3
  /** Wake radius in cells (default `28` = 2.8 m). */
  radius?: number
  /** Tunnel segment half-length in cells (0 = spherical cavity). */
  halfLength?: number
  /** How strongly fog density is hollowed inside the core in `[0, 1]` (default `0.82`). */
  carveStrength?: number
  /** Helical vortex swirl amplitude around the rim in `[0, 2]` (default `0.9`). */
  swirlStrength?: number
  /** Rim compression & scatter boost in `[0, 2]` (default `0.35`). */
  rimScatterBoost?: number
  /** Relative rim thickness beyond radius in `[0.2, 0.8]` (default `0.55`). */
  rimWidth?: number
  /** Radial expansion speed in cells/s while ageing (default `4` for vehicle, `32` for explosion). */
  expandRate?: number
  /** Angular vortex spin speed in rad/s (default `3.5`). */
  spinRate?: number
  /** Lifetime in seconds before wake fades out (default `4.5`). */
  ttl?: number
  /** Current normalized weight `[0, 1]` (used when passing explicit `wakes` array). */
  weight?: number
  /** Optional explicit helical phase in radians. */
  phase?: number
}

export interface FroxelOrographicParams {
  /** Overall topographic elevation & coastal advection modulation strength in `[0, 1]` (default `0` when omitted, `1` when object passed). */
  strength?: number
  /** Windward/coastal ceiling tilt in cells per 1,000 cells along wind direction (default `45`). */
  coastalSlope?: number
  /** How strongly marine mist climbs ridges and spills down leeward hills in `[0, 1]` (default `0.75`). */
  crestSpill?: number
  /** Skyscraper canyon deflection & eddy wrap strength in `[0, 1]` (default `0.65`). */
  buildingWrap?: number
  /** Vertical wind shear tilting upper fog crests forward in `[0, 2]` (default `0.55`). */
  windShear?: number
  /** Spatial frequency of analytical SF hill/canyon modulation in `1 / cells` (default `1 / 4200`). */
  ridgeScale?: number
  /** Optional coastal wind override in cells/s (defaults to main `wind`). */
  coastalWind?: V3
  /** Optional 2D heightmap texture (`r` = terrain height, optional `g` = building roof height, normalized `[0, 1]`). */
  terrainHeightMap?: GPUTextureView | null
  /** World-space bounds of `terrainHeightMap` in cells (f64 subtracted on CPU). */
  terrainBounds?: {
    originX: number
    originZ: number
    spanX: number
    spanZ: number
    minY: number
    maxY: number
  }
}

export interface FroxelSunMapParams {
  /** Single 2D `r32float` layer view from `SunMaps.layers[level]`. */
  view: GPUTextureView
  /** Sun-map basis vectors (`SunMaps.u`, `SunMaps.v`, `SunMaps.s`). */
  u: V3
  v: V3
  dir: V3
  /** World cells per sun-map texel (`1 << level`). */
  texel: number
  /** Width/height of the toroidal sun map in texels (`SUN_SIDE`). */
  sunSide: number
  /** Active half-span in texels around the camera (`SUN_AROUND * SUN_TILE - 2`). */
  sunAroundTexels: number
  /** Camera wrapped U texel coordinate `mod(dot(eye, u) / texel, sunSide)`, computed in f64. */
  eyeU: number
  /** Camera wrapped V texel coordinate `mod(dot(eye, v) / texel, sunSide)`, computed in f64. */
  eyeV: number
  /** Camera sun-axis offset `dot(eye - anchor, dir) + sunFar`, computed in f64. */
  eyeS: number
  /** Shadowed floor visibility in `[0, 1]` so shadowed canyons retain soft ambient bounce (default `0.14`). */
  minVisibility?: number
}

export interface FroxelFogUpdateParams {
  /** Scene depth for discontinuity detection, retained for this frame’s composite. */
  depthTex?: GPUTextureView | GPUTexture
  view: View
  aspect: number
  time?: number
  nearDist?: number
  /** Distance (cells) where ambient base/height fog fades in (`0` = start at `nearDist`); lets near-field drift smoke sit inside the volume while keeping the hero car haze-free (#2095). */
  ambientNearDist?: number
  maxDist?: number
  /** Uniform ambient haze extinction in m^-1 (default `0.0004`). */
  baseDensity?: number
  /** Marine-layer height fog extinction in m^-1 (default `0.012`). */
  heightDensity?: number
  /** Eastern limit of weather fog, world X in cells. Omitted or 1e9 means fully in. */
  weatherFrontX?: number
  /** Strength of the wind-shaped daylight mist and stratus behind the front (0..1, default off). */
  dayLayer?: number
  /** Independent base and height extinction east of the weather front (m^-1, default zero). */
  aheadBaseDensity?: number
  aheadHeightDensity?: number
  /** Altitude of peak marine fog in cells (default `0`). */
  heightBase?: number
  /** Marine-layer ceiling altitude in cells (default `1100` = 110 m). */
  heightTop?: number
  /** Height falloff span in cells (default `300` = 30 m). */
  heightFalloff?: number
  /** 3D FBM wisp modulation amount in `[0, 1]` (default `0.65`). */
  noiseAmount?: number
  /** Spatial frequency of 3D wisps in `1 / cells` (default `1 / 1800`). */
  noiseScale?: number
  /** Wind drift velocity in cells/s (default `[18, 0, 5]`). */
  wind?: V3
  /** Single-scattering fog albedo RGB (default `[0.92, 0.94, 0.97]`). */
  albedo?: V3
  /** Global extinction multiplier (default `1.0`; `0` = clear air). */
  extinctionScale?: number
  /** Unit direction toward sun/moon (default `[0.5088, 0.7632, 0.3976]`). */
  sunDir?: V3
  /** Linear HDR sun/moon radiance (default `[1.4, 1.32, 1.18]`). */
  sunColor?: V3
  /** Sun Henyey-Greenstein forward anisotropy g (default `0.65`). */
  sunAnisotropy?: number
  /** Analytical sun visibility multiplier `[0, 1]` (default `1.0`). */
  sunVisibility?: number
  /** Optional 2D sun shadow or visibility map (`rgba8unorm` / `rgba16float`). */
  sunShadowMap?: GPUTextureView | null
  /** Optional 4x4 column-major matrix mapping camera-relative world position to shadow clip space. */
  sunShadowProj?: Float32Array | readonly number[] | null
  /** How to interpret `sunShadowMap`: `'depth'` compares `z <= r`, `'visibility'` uses `r` directly. */
  sunShadowMode?: 'none' | 'depth' | 'visibility' | 'sunmap'
  /** Optional toroidal voxel `SunMaps` layer for city-wide volumetric sun shafts (f64-wrapped). */
  sunMap?: FroxelSunMapParams | null
  /** Depth bias when `sunShadowMode === 'depth'` (default `0.002`). */
  sunShadowBias?: number
  /** Ambient overhead sky radiance (default `[0.22, 0.27, 0.36]`). */
  ambientSky?: V3
  /** Ambient city/ground under-glow radiance (default `[0.12, 0.11, 0.10]`). */
  ambientGround?: V3
  /** Local point & spot lights. If omitted, uses lights staged via `beginLights()` / `addPoint()` / `addSpot()`. */
  localLights?: readonly FroxelLightInput[]
  /** Optional orographic SF elevation modulation, coastal wind advection, and skyscraper wrapping parameters. */
  orographic?: FroxelOrographicParams
  /** Optional explicit wake list. If omitted, uploads wakes maintained by the bounded ring buffer (`pushWake` / `pushVehicleWake` / `pushExplosionWake` / `stepWakes`). */
  wakes?: readonly FroxelWakeInput[]
  /** 0..1: how far the height fog splits into separate banks with clear air between them (default `0` = one whole bank). Style C dawn (#1160). */
  bankBreakup?: number
  /** 0..1: distant wind-slanted volumetric rain curtain strength (`0` when dry, #1568). */
  rainCurtains?: number
  /** 0..1: night urban light-pollution dome skyglow (`0` in daylight, #1568). */
  nightUrbanDome?: number
  /** 0..2: chromatic fog bleed halo multiplier for saturated neon signs & car taillights (default `0.75`, #1568). */
  neonBleedGain?: number
  /** 0..1: advected coastal marine-layer shear/curl roll amplitude (default `0.55` when heightDensity > 0, #1568). */
  coastalDrift?: number
  /** Optional 2D rolling volumetric cloud ground-shadow map (`volumetricClouds.cloudShadowView`, #1568). */
  cloudShadowMap?: GPUTextureView | null
  /** World span in cells of `cloudShadowMap` (default `40000` = 4.0 km). */
  cloudShadowSpanCells?: number
  /** Cloud shadow modulation strength in `[0, 1]` (default `1.0` when `cloudShadowMap` is bound). */
  cloudShadowStrength?: number
  /** Temporal EMA blend factor at 60 Hz (default `0.10`); each frame takes `1 - exp(-dt / tau)` for the matching `tau`. */
  temporalAlpha?: number
  /** Seconds since the last rendered frame (not scaled by slow motion); a 60 Hz frame when left out. */
  dt?: number
  /** Enable per-frame Z-slice jitter (default `true`). */
  temporalJitter?: boolean
  /** Discard temporal history immediately for this frame (default `false`). */
  reset?: boolean
  /** Optional GPU timestamp writes for `cs_inject`. */
  injectTimestampWrites?: GPUComputePassTimestampWrites
  /** Optional GPU timestamp writes for `cs_integrate`. */
  integrateTimestampWrites?: GPUComputePassTimestampWrites
}

export interface FroxelFogApplyParams {
  target: GPUTextureView
  format: GPUTextureFormat
  depth: GPUTextureView
  depthTex?: GPUTextureView | GPUTexture
  /** Optional far-model reciprocal-depth texture (`farModel.depth`, `depth32float`). */
  farDepth?: GPUTextureView | null
  /** Optional active dynamic-resolution viewport `[width, height]` inside a larger grow-only target. */
  viewportSize?: readonly [number, number]
  /** Scene depth NEAR in cells (default `NEAR = 1`). */
  near?: number
  /** Scene depth FAR in cells (default `FAR = 100000`). */
  far?: number
  /** Composite strength multiplier `[0, 1]` (default `1.0`). */
  strength?: number
  /** Open-sky composite weight `[0, 1]` for pixels with `z >= 0.999999` and no far geometry (default `1.0`). */
  skyWeight?: number
  /** Optional current-frame camera view so carried frames (`fogHalfRate`) keep sea-plane sky ray depth aligned with `depth`. */
  view?: View
  /** Optional current-frame viewport aspect ratio paired with `view`. */
  aspect?: number
  /** When true, prepares the 2-target composite pipeline outputting continuous TAA reactive weight at `@location(1)` (`r8unorm`, max-blended). */
  withReactive?: boolean
  timestampWrites?: GPURenderPassTimestampWrites
}

export interface FroxelFogStats {
  dims: readonly [number, number, number]
  froxels: number
  frame: number
  activeLights: number
  activeWakes: number
  nearDist: number
  maxDist: number
  historyValid: boolean
  vramBytes: number
}

export interface FroxelFogPass {
  readonly dims: readonly [number, number, number]
  /** Per-column slice flags from the last depth-aware update or composite, low slice first. */
  readonly discontinuityMask: GPUBuffer
  readonly integratedTexture: GPUTexture
  readonly integratedView: GPUTextureView
  readonly sampler: GPUSampler
  readonly samplingUniforms: GPUBuffer
  /** Active dynamic wakes currently alive in the ring buffer. */
  readonly wakeCount: number
  /** Clears staged zero-GC local lights before adding points/spots for the current frame. */
  beginLights(): void
  /** Zero-GC point light registration (world-space coordinates in cells). */
  addPoint(
    px: number, py: number, pz: number,
    cr: number, cg: number, cb: number,
    range: number, halfDist?: number, anisotropy?: number, volumetricScale?: number,
  ): void
  /** Zero-GC spotlight cone registration (world-space coordinates in cells). */
  addSpot(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, cosOuter: number, cosInner: number,
    halfDist?: number, anisotropy?: number, volumetricScale?: number,
  ): void
  /** Inserts a wake tunnel or blast cavity into the bounded GPU ring buffer (evicting oldest if full). */
  pushWake(wake: FroxelWakeInput): number
  /** Convenience helper: carves a swirling trailing capsule tunnel behind a moving vehicle (positions & vel in cells). */
  pushVehicleWake(
    pos: V3,
    vel: V3,
    radius?: number,
    length?: number,
    strength?: number,
    ttl?: number,
  ): number
  /** Convenience helper: carves an expanding shockwave cavity from an explosion blast (cells). */
  pushExplosionWake(
    pos: V3,
    radius: number,
    strength?: number,
    ttl?: number,
  ): number
  /** Convenience helper: injects a volumetric drift-smoke plume lit from inside by red taillights & streetlamps (#1567). */
  pushDriftSmokeWake(
    pos: V3,
    vel: V3,
    radius?: number,
    strength?: number,
    ttl?: number,
  ): number
  /** Advances wake ring buffer ages, downwind drift, radial expansion, and smooth fade-out (world clock `dt` in s). */
  stepWakes(dt: number, wind?: V3): void
  /** Clears all active wakes in the ring buffer (e.g. on realm reset). */
  clearWakes(): void
  /** Runs `cs_inject` + `cs_integrate` and returns the integrated 3D volume view. */
  update(encoder: GPUCommandEncoder, params: FroxelFogUpdateParams): GPUTextureView
  /**
   * What hangs in the air before the sky (span-fog.ts), from now on: red is how much is seen through it, and `x` and `y` how much of the
   * texture the picture takes. Open sky takes `skyWeight` of the haze; where this covers it, it takes all, as land does. `null`: nothing.
   */
  veil(view: GPUTextureView | null, x?: number, y?: number): void
  /** Prepares froxel composite uniforms + edge-detect compute pass; returns true if `recordApply(pass)` is ready for a shared colour-only pass (#1182). */
  prepareApply(encoder: GPUCommandEncoder, params: FroxelFogApplyParams | Omit<FroxelFogApplyParams, 'depth'>): boolean
  /** Records the fullscreen froxel composite draw into an already-open colour-only render pass (no depth attachment). */
  recordApply(pass: GPURenderPassEncoder): void
  /** Fullscreen linear-HDR composite pass: `color = color * transmittance + inScatter`. */
  apply(encoder: GPUCommandEncoder, params: FroxelFogApplyParams | Omit<FroxelFogApplyParams, 'depth'>): void
  /** Marks temporal history invalid so the next `update()` starts cleanly with zero lag. */
  reset(): void
  /** Current volume dimensions, counters, and VRAM footprint. */
  stats(): FroxelFogStats
  /** Destroys all owned GPU textures and buffers. */
  destroy(): void
}

/** Writes camera-relative previous view-projection matrix (column-major) into `out` at `offset` in float64 precision. */
function writePrevRelViewProj(
  out: Float32Array<ArrayBuffer>,
  offset: number,
  currEye: V3,
  prevEye: V3,
  prevRight: V3,
  prevUp: V3,
  prevForward: V3,
  prevTanHalf: number,
  prevAspect: number,
  prevNear: number,
  prevMax: number,
): void {
  const dx = currEye[0] - prevEye[0]
  const dy = currEye[1] - prevEye[1]
  const dz = currEye[2] - prevEye[2]
  const f = 1 / prevTanHalf
  const fx = f / prevAspect
  const bx = -prevForward[0], by = -prevForward[1], bz = -prevForward[2]
  const a = prevMax / (prevNear - prevMax)
  const b = (prevMax * prevNear) / (prevNear - prevMax)

  // Translation of currEye in previous camera view space: dot(axis, currEye - prevEye).
  const tx = prevRight[0] * dx + prevRight[1] * dy + prevRight[2] * dz
  const ty = prevUp[0] * dx + prevUp[1] * dy + prevUp[2] * dz
  const tz = bx * dx + by * dy + bz * dz

  // Column 0
  out[offset + 0] = fx * prevRight[0]
  out[offset + 1] = f * prevUp[0]
  out[offset + 2] = a * bx
  out[offset + 3] = -bx
  // Column 1
  out[offset + 4] = fx * prevRight[1]
  out[offset + 5] = f * prevUp[1]
  out[offset + 6] = a * by
  out[offset + 7] = -by
  // Column 2
  out[offset + 8] = fx * prevRight[2]
  out[offset + 9] = f * prevUp[2]
  out[offset + 10] = a * bz
  out[offset + 11] = -bz
  // Column 3
  out[offset + 12] = fx * tx
  out[offset + 13] = f * ty
  out[offset + 14] = a * tz + b
  out[offset + 15] = -tz
}

/** Creates a standalone, zero-GC WebGPU 3D froxel volumetric fog engine. */
export async function createFroxelFog(
  device: GPUDevice,
  dims: readonly [number, number, number] = DEFAULT_FROXEL_DIMS,
): Promise<FroxelFogPass> {
  const width = Math.max(1, Math.floor(dims[0]))
  const height = Math.max(1, Math.floor(dims[1]))
  const slices = Math.max(2, Math.floor(dims[2]))
  const resolvedDims: readonly [number, number, number] = [width, height, slices]
  const froxels = width * height * slices
  const maskBytes = width * height * Math.ceil(slices / 32) * 4
  const vramBytes = maskBytes + froxels * 8 * 3 // 2 ping-pong scatter + 1 integrated rgba16float 3D textures

  const [injectModule, integrateModule, compositeModule] = await Promise.all([
    shader(device, 'froxel-fog-inject', INJECT_WGSL),
    shader(device, 'froxel-fog-integrate', INTEGRATE_WGSL),
    shader(device, 'froxel-fog-composite', COMPOSITE_WGSL),
  ])

  const edgeLayout = device.createBindGroupLayout({
    label: 'froxel-discontinuity-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })
  const edgePipeline = await createComputePipelineAsync(device, {
    label: 'froxel-discontinuity',
    layout: device.createPipelineLayout({ label: 'froxel-discontinuity-pl', bindGroupLayouts: [edgeLayout] }),
    compute: { module: compositeModule, entryPoint: 'cs_discontinuity' },
  }, { warmPhase: 'first5m', minTier: 'med' })
  const edgeMask = device.createBuffer({
    label: 'froxel-discontinuity', size: maskBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const injectLayout = device.createBindGroupLayout({
    label: 'froxel-inject-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
    ],
  })

  const integrateLayout = device.createBindGroupLayout({
    label: 'froxel-integrate-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
    ],
  })

  const compositeLayout = device.createBindGroupLayout({
    label: 'froxel-composite-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ],
  })

  const compositePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [compositeLayout] })
  const compositePipelines = new Map<string, GPURenderPipeline>()
  const reactiveBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }
  const compositeDesc = (format: GPUTextureFormat, withReactive = false): GPURenderPipelineDescriptor => ({
    label: `froxel-composite-${format}${withReactive ? '-react' : ''}`,
    layout: compositePipelineLayout,
    vertex: { module: compositeModule, entryPoint: 'vs' },
    fragment: {
      module: compositeModule,
      entryPoint: withReactive ? 'fs_react' : 'fs',
      targets: withReactive
        ? [
            {
              format,
              blend: {
                // Linear HDR blend: dst = dst * transmittance + inScatter (preserving dst alpha).
                color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
              },
            },
            { format: REACTIVE_FORMAT, blend: { color: reactiveBlend, alpha: reactiveBlend } },
          ]
        : [{
            format,
            blend: {
              // Linear HDR blend: dst = dst * transmittance + inScatter (preserving dst alpha).
              color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
    },
  })

  const [injectPipeline, integratePipeline, defaultComposite, rg11Composite, defaultCompositeReact, rg11CompositeReact] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'froxel-inject',
      layout: device.createPipelineLayout({ bindGroupLayouts: [injectLayout] }),
      compute: { module: injectModule, entryPoint: 'cs_inject' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'froxel-integrate',
      layout: device.createPipelineLayout({ bindGroupLayouts: [integrateLayout] }),
      compute: { module: integrateModule, entryPoint: 'cs_integrate' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createRenderPipelineAsync(device, compositeDesc('rgba16float', false), { warmPhase: 'first5m', minTier: 'med' }).catch(() => null),
    device.features?.has('rg11b10ufloat-renderable')
      ? createRenderPipelineAsync(device, compositeDesc('rg11b10ufloat', false), { warmPhase: 'first5m', minTier: 'med' }).catch(() => null)
      : Promise.resolve(null),
    createRenderPipelineAsync(device, compositeDesc('rgba16float', true), { warmPhase: 'first5m', minTier: 'med' }).catch(() => null),
    device.features?.has('rg11b10ufloat-renderable')
      ? createRenderPipelineAsync(device, compositeDesc('rg11b10ufloat', true), { warmPhase: 'first5m', minTier: 'med' }).catch(() => null)
      : Promise.resolve(null),
  ])
  if (defaultComposite) compositePipelines.set('rgba16float', defaultComposite)
  if (rg11Composite) compositePipelines.set('rg11b10ufloat', rg11Composite)
  if (defaultCompositeReact) compositePipelines.set('rgba16float:react', defaultCompositeReact)
  if (rg11CompositeReact) compositePipelines.set('rg11b10ufloat:react', rg11CompositeReact)

  const getCompositePipeline = (format: GPUTextureFormat, withReactive = false): GPURenderPipeline => {
    const key = withReactive ? `${format}:react` : format
    let pipe = compositePipelines.get(key)
    if (!pipe) {
      pipe = createRenderPipeline(device, compositeDesc(format, withReactive), { warmPhase: 'first5m', minTier: 'med', allowSync: true })
      compositePipelines.set(key, pipe)
    }
    return pipe
  }

  const volumeUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
  const makeVolume = (label: string) => device.createTexture({
    label,
    size: [width, height, slices],
    dimension: '3d',
    format: 'rgba16float',
    usage: volumeUsage,
  })
  const scatterTex0 = makeVolume('froxel-scatter-0')
  const scatterTex1 = makeVolume('froxel-scatter-1')
  const integratedTexture = makeVolume('froxel-integrated')
  const scatterViews: readonly [GPUTextureView, GPUTextureView] = [scatterTex0.createView(), scatterTex1.createView()]
  const integratedView = integratedTexture.createView()

  // Default 1x1 white 2D texture when no external sun shadow/visibility map is bound.
  const dummyShadowTex = device.createTexture({
    label: 'froxel-shadow-dummy',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummyShadowTex },
    new Uint8Array([255, 255, 255, 255]),
    { bytesPerRow: 4 },
    [1, 1],
  )
  const dummyShadowView = dummyShadowTex.createView()

  // Default 1x1 unfilterable r32float texture (-1e30 = always lit) when no SunMaps layer is bound.
  const dummySunMapTex = device.createTexture({
    label: 'froxel-sunmap-dummy',
    size: [1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummySunMapTex },
    new Float32Array([-1e30]),
    { bytesPerRow: 4 },
    [1, 1],
  )
  const dummySunMapView = dummySunMapTex.createView()

  // Default 1x1 flat 2D heightmap when no external terrain/building elevation map is bound.
  const dummyTerrainTex = device.createTexture({
    label: 'froxel-terrain-dummy',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummyTerrainTex },
    new Uint8Array([0, 0, 0, 255]),
    { bytesPerRow: 4 },
    [1, 1],
  )
  const dummyTerrainView = dummyTerrainTex.createView()

  // Default 1x1 white cloud shadow map (transmittance = 1.0) when volumetric cloud shadows are inactive.
  const dummyCloudShadowTex = device.createTexture({
    label: 'froxel-cloud-shadow-dummy',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummyCloudShadowTex },
    new Uint8Array([255, 0, 0, 255]),
    { bytesPerRow: 4 },
    [1, 1],
  )
  const dummyCloudShadowView = dummyCloudShadowTex.createView()

  const compViewUniforms = device.createBuffer({
    label: 'froxel-composite-view-u',
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const compViewF32 = new Float32Array(new ArrayBuffer(48))
  let veilView: GPUTextureView | null = null, veilX = 1, veilY = 1
  let lastBankBreakup = 0, lastHeightBase = 0
  let lastSeaFwdY = 0, lastSeaRightY = 0, lastSeaUpY = 0, lastEyeAboveSea = 0

  const sampler = device.createSampler({
    label: 'froxel-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  const injectUniforms = device.createBuffer({
    label: 'froxel-inject-u',
    size: INJECT_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const lightsBuffer = device.createBuffer({
    label: 'froxel-lights',
    size: LIGHTS_BUFFER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const wakesBuffer = device.createBuffer({
    label: 'froxel-wakes',
    size: WAKES_BUFFER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const samplingUniforms = device.createBuffer({
    label: 'froxel-sampling-u',
    size: SAMPLING_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  // Pre-allocated zero-GC CPU staging buffers.
  const injectBuf = new ArrayBuffer(INJECT_UNIFORM_BYTES)
  const injectF32 = new Float32Array(injectBuf)
  const samplingBuf = new ArrayBuffer(SAMPLING_UNIFORM_BYTES)
  const samplingF32 = new Float32Array(samplingBuf)
  const lightsBuf = new ArrayBuffer(LIGHTS_BUFFER_BYTES)
  const lightsU32 = new Uint32Array(lightsBuf)
  const lightsF32 = new Float32Array(lightsBuf)
  const wakesBuf = new ArrayBuffer(WAKES_BUFFER_BYTES)
  const wakesU32 = new Uint32Array(wakesBuf)
  const wakesF32 = new Float32Array(wakesBuf)

  // Pre-allocated bounded ring buffer for dynamic vehicle/explosion wakes (f64 world coords).
  interface WakeSlot {
    active: boolean
    kind: number // 0=vehicle, 1=explosion, 2=eddy
    x: number; y: number; z: number
    dx: number; dy: number; dz: number
    radius: number
    halfLen: number
    carve: number
    swirl: number
    rimBoost: number
    rimWidth: number
    expandRate: number
    spinRate: number
    phase: number
    age: number
    ttl: number
  }
  const wakeRing: WakeSlot[] = Array.from({ length: MAX_FROXEL_WAKES }, () => ({
    active: false, kind: 0,
    x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 1,
    radius: 28, halfLen: 0, carve: 0.8, swirl: 0.9,
    rimBoost: 0.35, rimWidth: 0.55, expandRate: 4, spinRate: 3.5,
    phase: 0, age: 0, ttl: 4,
  }))
  let wakeCursor = 0
  let liveWakes = 0

  // Staged world-space local lights (float64 for lossless eye-relative subtraction anywhere in SF).
  // Stride 16 doubles per light: pos(3), range(1), dir(3), cosOuter(1), col(3), cosInner(1), halfDist(1), g(1), scale(1), pad(1)
  const stagedLights = new Float64Array(MAX_FROXEL_LIGHTS * 16)
  let stagedCount = 0

  const makeInjectBinds = (
    shadowView: GPUTextureView,
    terrainView: GPUTextureView,
    sunMapView: GPUTextureView,
    cloudShadowView: GPUTextureView,
  ): readonly [GPUBindGroup, GPUBindGroup] => [
    device.createBindGroup({
      label: 'froxel-inject-bg-0',
      layout: injectLayout,
      entries: [
        { binding: 0, resource: { buffer: injectUniforms } },
        { binding: 1, resource: { buffer: lightsBuffer } },
        { binding: 2, resource: scatterViews[1] },
        { binding: 3, resource: sampler },
        { binding: 4, resource: shadowView },
        { binding: 5, resource: scatterViews[0] },
        { binding: 6, resource: { buffer: wakesBuffer } },
        { binding: 7, resource: terrainView },
        { binding: 8, resource: sunMapView },
        { binding: 9, resource: cloudShadowView },
      ],
    }),
    device.createBindGroup({
      label: 'froxel-inject-bg-1',
      layout: injectLayout,
      entries: [
        { binding: 0, resource: { buffer: injectUniforms } },
        { binding: 1, resource: { buffer: lightsBuffer } },
        { binding: 2, resource: scatterViews[0] },
        { binding: 3, resource: sampler },
        { binding: 4, resource: shadowView },
        { binding: 5, resource: scatterViews[1] },
        { binding: 6, resource: { buffer: wakesBuffer } },
        { binding: 7, resource: terrainView },
        { binding: 8, resource: sunMapView },
        { binding: 9, resource: cloudShadowView },
      ],
    }),
  ]

  let cachedShadowView: GPUTextureView = dummyShadowView
  let cachedTerrainView: GPUTextureView = dummyTerrainView
  let cachedSunMapView: GPUTextureView = dummySunMapView
  let cachedCloudShadowView: GPUTextureView = dummyCloudShadowView
  let injectBinds: readonly [GPUBindGroup, GPUBindGroup] = makeInjectBinds(
    dummyShadowView,
    dummyTerrainView,
    dummySunMapView,
    dummyCloudShadowView,
  )

  const integrateBinds: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'froxel-integrate-bg-0',
      layout: integrateLayout,
      entries: [
        { binding: 0, resource: { buffer: injectUniforms } },
        { binding: 1, resource: scatterViews[0] },
        { binding: 2, resource: integratedView },
      ],
    }),
    device.createBindGroup({
      label: 'froxel-integrate-bg-1',
      layout: integrateLayout,
      entries: [
        { binding: 0, resource: { buffer: injectUniforms } },
        { binding: 1, resource: scatterViews[1] },
        { binding: 2, resource: integratedView },
      ],
    }),
  ]

  let cachedDepthView: GPUTextureView | null = null
  let cachedCompositeBind: GPUBindGroup | null = null
  let preparedCompositePipe: GPURenderPipeline | null = null

  const textureViews = new WeakMap<GPUTexture, GPUTextureView>()
  function depthView(source?: GPUTextureView | GPUTexture) {
    if (!source || !('createView' in source)) return source
    let view = textureViews.get(source)
    if (!view) {
      view = source.createView()
      textureViews.set(source, view)
    }
    return view
  }
  let updateDepth: GPUTextureView | undefined
  let edgeBind: GPUBindGroup
  let edgeDepth: GPUTextureView | undefined
  const fullViewport = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM })
  let edgeViewport: GPUBuffer | undefined
  const detectEdges = (encoder: GPUCommandEncoder, depth: GPUTextureView, viewport = compViewUniforms) => {
    if (edgeDepth !== depth || edgeViewport !== viewport) {
      edgeViewport = viewport
      edgeDepth = depth
      edgeBind = device.createBindGroup({
        layout: edgeLayout,
        entries: [
          { binding: 0, resource: integratedView },
          { binding: 2, resource: { buffer: samplingUniforms } },
          { binding: 3, resource: depth },
          { binding: 5, resource: { buffer: viewport } },
          { binding: 7, resource: { buffer: edgeMask } },
          { binding: 8, resource: { buffer: lightsBuffer } },
        ],
      })
    }
    encoder.clearBuffer(edgeMask)
    const pass = encoder.beginComputePass({ label: 'froxel-discontinuity' })
    pass.setPipeline(edgePipeline)
    pass.setBindGroup(0, edgeBind)
    pass.dispatchWorkgroups(wgX, wgY)
    pass.end()
  }

  // Mutable previous-frame camera state (pre-allocated arrays, zero GC).
  const prevEye: [number, number, number] = [0, 0, 0]
  const prevRight: [number, number, number] = [1, 0, 0]
  const prevUp: [number, number, number] = [0, 1, 0]
  const prevForward: [number, number, number] = [0, 0, 1]
  let prevTanHalf = 0.577350269
  let prevAspect = 16 / 9
  let prevNearDist = DEFAULT_NEAR_DIST
  let prevMaxDist = DEFAULT_MAX_DIST
  let prevWeatherFrontX = 1e9
  let curNearDist = DEFAULT_NEAR_DIST
  let curMaxDist = DEFAULT_MAX_DIST
  let historyValid = false
  let ping = 0
  let frame = 0
  let activeLights = 0
  let activeWakes = 0
  let destroyed = false

  const wgX = Math.ceil(width / 8)
  const wgY = Math.ceil(height / 8)

  const wakeKindNum = (kind: FroxelWakeKind): number =>
    kind === 'explosion' ? 1 : kind === 'eddy' ? 2 : kind === 'smoke' ? 3 : 0

  const packOneWake = (
    slot: number,
    eyeX: number, eyeY: number, eyeZ: number,
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    radius: number, halfLen: number,
    carve: number, swirl: number, phase: number,
    kindNum: number, rimBoost: number, rimWidth: number, weight: number,
  ): void => {
    const o = 4 + slot * 16
    const safeR = Math.max(radius, 1)
    wakesF32[o + 0] = px - eyeX
    wakesF32[o + 1] = py - eyeY
    wakesF32[o + 2] = pz - eyeZ
    wakesF32[o + 3] = safeR
    wakesF32[o + 4] = dx
    wakesF32[o + 5] = dy
    wakesF32[o + 6] = dz
    wakesF32[o + 7] = Math.max(0, halfLen)
    wakesF32[o + 8] = Math.max(0, Math.min(1, carve))
    wakesF32[o + 9] = Math.max(0, Math.min(2, swirl))
    wakesF32[o + 10] = phase
    wakesF32[o + 11] = 1 / safeR
    wakesF32[o + 12] = kindNum
    wakesF32[o + 13] = Math.max(0, Math.min(2, rimBoost))
    wakesF32[o + 14] = Math.max(0.2, Math.min(0.8, rimWidth))
    wakesF32[o + 15] = Math.max(0, Math.min(1, weight))
  }

  const allocateWakeSlot = (): number => {
    for (let i = 0; i < MAX_FROXEL_WAKES; i++) {
      const idx = (wakeCursor + i) % MAX_FROXEL_WAKES
      if (!wakeRing[idx].active) {
        wakeCursor = (idx + 1) % MAX_FROXEL_WAKES
        liveWakes++
        return idx
      }
    }
    const idx = wakeCursor
    wakeCursor = (wakeCursor + 1) % MAX_FROXEL_WAKES
    return idx
  }

  const packOneLight = (
    slot: number,
    eyeX: number, eyeY: number, eyeZ: number,
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, cosOuter: number, cosInner: number,
    halfDist: number, anisotropy: number, volumetricScale: number,
  ): void => {
    const o = 4 + slot * 16
    const safeRange = Math.max(range, 1)
    const safeHalf = Math.max(halfDist, 0.5)
    lightsF32[o + 0] = px - eyeX
    lightsF32[o + 1] = py - eyeY
    lightsF32[o + 2] = pz - eyeZ
    lightsF32[o + 3] = 1 / (safeRange * safeRange)
    lightsF32[o + 4] = dx
    lightsF32[o + 5] = dy
    lightsF32[o + 6] = dz
    lightsF32[o + 7] = cosOuter
    lightsF32[o + 8] = cr
    lightsF32[o + 9] = cg
    lightsF32[o + 10] = cb
    lightsF32[o + 11] = cosOuter > -1.5 ? 1 / Math.max(cosInner - cosOuter, 1e-4) : 0
    lightsF32[o + 12] = 1 / (safeHalf * safeHalf)
    lightsF32[o + 13] = Math.max(-0.95, Math.min(0.95, anisotropy))
    lightsF32[o + 14] = volumetricScale
    lightsF32[o + 15] = 0
  }

  const self: FroxelFogPass = {
    dims: resolvedDims,
    discontinuityMask: edgeMask,
    integratedTexture,
    integratedView,
    sampler,
    samplingUniforms,
    get wakeCount() { return liveWakes },

    beginLights() {
      stagedCount = 0
    },

    addPoint(px, py, pz, cr, cg, cb, range, halfDist, anisotropy = 0.62, volumetricScale = 1) {
      if (stagedCount >= MAX_FROXEL_LIGHTS || range <= 0) return
      const o = stagedCount * 16
      stagedLights[o + 0] = px
      stagedLights[o + 1] = py
      stagedLights[o + 2] = pz
      stagedLights[o + 3] = range
      stagedLights[o + 4] = 0
      stagedLights[o + 5] = -1
      stagedLights[o + 6] = 0
      stagedLights[o + 7] = -2 // < -1.5 marks omnidirectional point light
      stagedLights[o + 8] = cr
      stagedLights[o + 9] = cg
      stagedLights[o + 10] = cb
      stagedLights[o + 11] = -2
      stagedLights[o + 12] = halfDist ?? range * 0.25
      stagedLights[o + 13] = anisotropy
      stagedLights[o + 14] = volumetricScale
      stagedLights[o + 15] = 0
      stagedCount++
    },

    addSpot(px, py, pz, dx, dy, dz, cr, cg, cb, range, cosOuter, cosInner, halfDist, anisotropy = 0.62, volumetricScale = 1) {
      if (stagedCount >= MAX_FROXEL_LIGHTS || range <= 0) return
      const dl = Math.hypot(dx, dy, dz) || 1
      const o = stagedCount * 16
      stagedLights[o + 0] = px
      stagedLights[o + 1] = py
      stagedLights[o + 2] = pz
      stagedLights[o + 3] = range
      stagedLights[o + 4] = dx / dl
      stagedLights[o + 5] = dy / dl
      stagedLights[o + 6] = dz / dl
      stagedLights[o + 7] = cosOuter
      stagedLights[o + 8] = cr
      stagedLights[o + 9] = cg
      stagedLights[o + 10] = cb
      stagedLights[o + 11] = cosInner
      stagedLights[o + 12] = halfDist ?? range * 0.25
      stagedLights[o + 13] = anisotropy
      stagedLights[o + 14] = volumetricScale
      stagedLights[o + 15] = 0
      stagedCount++
    },

    pushWake(wake) {
      const idx = allocateWakeSlot()
      const s = wakeRing[idx]
      const dir = wake.direction ?? [0, 1, 0]
      const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1
      s.active = true
      s.kind = wakeKindNum(wake.kind)
      s.x = wake.position[0]
      s.y = wake.position[1]
      s.z = wake.position[2]
      s.dx = dir[0] / dl
      s.dy = dir[1] / dl
      s.dz = dir[2] / dl
      s.radius = Math.max(1, wake.radius ?? (wake.kind === 'explosion' ? 60 : 28))
      s.halfLen = Math.max(0, wake.halfLength ?? (wake.kind === 'vehicle' ? 35 : 0))
      s.carve = Math.max(0, Math.min(1, wake.carveStrength ?? (wake.kind === 'explosion' ? 0.94 : 0.82)))
      s.swirl = Math.max(0, Math.min(2, wake.swirlStrength ?? (wake.kind === 'explosion' ? 1.35 : 0.95)))
      s.rimBoost = Math.max(0, Math.min(2, wake.rimScatterBoost ?? (wake.kind === 'explosion' ? 0.85 : 0.35)))
      s.rimWidth = Math.max(0.2, Math.min(0.8, wake.rimWidth ?? 0.55))
      s.expandRate = wake.expandRate ?? (wake.kind === 'explosion' ? 32 : 4)
      s.spinRate = wake.spinRate ?? (wake.kind === 'explosion' ? 5.0 : 3.5)
      s.phase = wake.phase ?? (idx * 1.6180339)
      s.age = 0
      s.ttl = Math.max(0.1, wake.ttl ?? (wake.kind === 'explosion' ? 3.2 : 4.5))
      return idx
    },

    pushVehicleWake(pos, vel, radius = 26, length = 70, strength = 0.85, ttl = 4.2) {
      const spd = Math.hypot(vel[0], vel[1], vel[2])
      const dir: V3 = spd > 1e-3 ? [vel[0] / spd, vel[1] / spd, vel[2] / spd] : [0, 0, 1]
      const speedFactor = Math.min(1.5, Math.max(0.25, spd / 160))
      const halfLen = Math.max(4, length * 0.5)
      // Trail center slightly behind the vehicle rear bumper along -dir.
      const cx = pos[0] - dir[0] * halfLen * 0.65
      const cy = pos[1] - dir[1] * halfLen * 0.65
      const cz = pos[2] - dir[2] * halfLen * 0.65
      return self.pushWake({
        kind: 'vehicle',
        position: [cx, cy, cz],
        direction: dir,
        radius: radius * (0.85 + 0.25 * speedFactor),
        halfLength: halfLen,
        carveStrength: Math.min(0.95, strength * (0.7 + 0.3 * speedFactor)),
        swirlStrength: Math.min(1.8, 0.75 * speedFactor * strength + 0.25),
        rimScatterBoost: 0.32 * speedFactor,
        expandRate: 3.5 + 3.0 * speedFactor,
        spinRate: 2.5 + 3.0 * speedFactor,
        ttl,
      })
    },

    pushExplosionWake(pos, radius, strength = 0.95, ttl = 3.5) {
      return self.pushWake({
        kind: 'explosion',
        position: [pos[0], pos[1], pos[2]],
        direction: [0, 1, 0],
        radius: Math.max(12, radius),
        halfLength: 0,
        carveStrength: Math.min(0.98, strength),
        swirlStrength: 1.45 * strength,
        rimScatterBoost: 0.95 * strength,
        rimWidth: 0.65,
        expandRate: Math.max(16, radius * 0.45),
        spinRate: 5.5,
        ttl,
      })
    },

    pushDriftSmokeWake(pos, vel, radius = 22, strength = 0.75, ttl = 1.9) {
      const spd = Math.hypot(vel[0], vel[1], vel[2])
      const dir: V3 = spd > 1e-3 ? [vel[0] / spd, vel[1] / spd, vel[2] / spd] : [0, 1, 0]
      return self.pushWake({
        kind: 'smoke',
        position: [pos[0], pos[1], pos[2]],
        direction: dir,
        radius: Math.max(10, radius),
        halfLength: Math.min(28, 8 + spd * 0.12),
        carveStrength: Math.max(0.05, Math.min(1, strength)),
        swirlStrength: 0.85,
        rimScatterBoost: Math.min(2, 1.35 * strength),
        rimWidth: 0.45,
        expandRate: 9.5,
        spinRate: 3.2,
        ttl,
      })
    },

    stepWakes(dt, wind) {
      if (!(dt > 0) || liveWakes === 0) return
      const h = Math.min(dt, 0.1)
      const wx = wind ? wind[0] * 0.35 * h : 0
      const wy = wind ? wind[1] * 0.35 * h : 0
      const wz = wind ? wind[2] * 0.35 * h : 0
      let count = 0
      for (let i = 0; i < MAX_FROXEL_WAKES; i++) {
        const s = wakeRing[i]
        if (!s.active) continue
        s.age += h
        if (s.age >= s.ttl) {
          s.active = false
          continue
        }
        s.x += wx
        s.y += wy
        s.z += wz
        s.radius += s.expandRate * h
        s.phase += s.spinRate * h
        count++
      }
      liveWakes = count
    },

    clearWakes() {
      for (let i = 0; i < MAX_FROXEL_WAKES; i++) wakeRing[i].active = false
      wakeCursor = 0
      liveWakes = 0
      activeWakes = 0
    },

    update(encoder, params) {
      if (destroyed) throw new Error('froxel-fog: cannot update after destroy()')
      const { view } = params
      const aspect = Math.max(params.aspect, 1e-3)
      const time = params.time ?? 0
      const nearDist = Math.max(params.nearDist ?? DEFAULT_NEAR_DIST, 0.5)
      const maxDist = Math.max(params.maxDist ?? DEFAULT_MAX_DIST, nearDist + 1)
      const invLogRatio = 1 / Math.log(maxDist / nearDist)
      const log2Ratio = Math.log2(maxDist / nearDist)
      const prevInvLog2Ratio = 1 / Math.log2(prevMaxDist / prevNearDist)
      curNearDist = nearDist
      curMaxDist = maxDist

      const baseDensity = params.baseDensity ?? 0.0004
      const heightDensity = params.heightDensity ?? 0.012
      const heightBase = params.heightBase ?? 0
      const heightTop = params.heightTop ?? 1100
      const heightFalloff = Math.max(params.heightFalloff ?? 300, 1)
      const noiseAmount = Math.max(0, Math.min(1, params.noiseAmount ?? 0.65))
      const noiseScale = params.noiseScale ?? 1 / 1800
      const wind = params.wind ?? [18, 0, 5]
      const albedo = params.albedo ?? [0.92, 0.94, 0.97]
      const extinctionScale = params.extinctionScale ?? 1.0

      const sDir = params.sunDir ?? [0.5088, 0.7632, 0.3976]
      const sLen = Math.hypot(sDir[0], sDir[1], sDir[2]) || 1
      const sunCol = params.sunColor ?? [1.4, 1.32, 1.18]
      const sunAniso = params.sunAnisotropy ?? 0.65
      const sunVis = Math.max(0, Math.min(1, params.sunVisibility ?? 1.0))

      const shadowView = params.sunShadowMap ?? dummyShadowView
      const oro = params.orographic
      const terrainView = oro?.terrainHeightMap ?? dummyTerrainView
      const sunMap = params.sunMap ?? null
      const sunMapView = sunMap?.view ?? dummySunMapView
      const cloudShadowView = params.cloudShadowMap ?? dummyCloudShadowView
      if (
        shadowView !== cachedShadowView ||
        terrainView !== cachedTerrainView ||
        sunMapView !== cachedSunMapView ||
        cloudShadowView !== cachedCloudShadowView
      ) {
        cachedShadowView = shadowView
        cachedTerrainView = terrainView
        cachedSunMapView = sunMapView
        cachedCloudShadowView = cloudShadowView
        injectBinds = makeInjectBinds(shadowView, terrainView, sunMapView, cloudShadowView)
      }
      let shadowModeNum = 0
      if (sunMap && params.sunShadowMode !== 'none') {
        shadowModeNum = 3
      } else if (params.sunShadowMap && params.sunShadowProj) {
        shadowModeNum = params.sunShadowMode === 'visibility' ? 2 : params.sunShadowMode === 'none' ? 0 : 1
      }

      const ambSky = params.ambientSky ?? [0.22, 0.27, 0.36]
      const ambGround = params.ambientGround ?? [0.12, 0.11, 0.10]
      const dt = params.dt ?? 0
      const temporalAlpha = Math.max(0.01, Math.min(1, dtBlendAlpha(params.temporalAlpha ?? 0.1, dt)))
      const temporalJitter = params.temporalJitter ?? true
      const useHistory = historyValid && !params.reset

      // Pack local lights relative to current eye (in float64) for full precision anywhere in SF.
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      let count = 0
      if (params.localLights !== undefined) {
        const list = params.localLights
        const n = Math.min(list.length, MAX_FROXEL_LIGHTS)
        for (let i = 0; i < n; i++) {
          const l = list[i]
          if (l.range <= 0) continue
          if (l.kind === 'spot') {
            const d = l.direction ?? [0, -1, 0]
            const dl = Math.hypot(d[0], d[1], d[2]) || 1
            const cosOuter = l.cosOuter ?? 0.85
            const cosInner = l.cosInner ?? Math.min(0.999, cosOuter + 0.08)
            packOneLight(
              count++, ex, ey, ez,
              l.position[0], l.position[1], l.position[2],
              d[0] / dl, d[1] / dl, d[2] / dl,
              l.color[0], l.color[1], l.color[2],
              l.range, cosOuter, cosInner,
              l.halfDist ?? l.range * 0.25, l.anisotropy ?? 0.62, l.volumetricScale ?? 1,
            )
          } else {
            packOneLight(
              count++, ex, ey, ez,
              l.position[0], l.position[1], l.position[2],
              0, -1, 0,
              l.color[0], l.color[1], l.color[2],
              l.range, -2, -2,
              l.halfDist ?? l.range * 0.25, l.anisotropy ?? 0.62, l.volumetricScale ?? 1,
            )
          }
        }
      } else {
        for (let i = 0; i < stagedCount; i++) {
          const o = i * 16
          packOneLight(
            count++, ex, ey, ez,
            stagedLights[o + 0], stagedLights[o + 1], stagedLights[o + 2],
            stagedLights[o + 4], stagedLights[o + 5], stagedLights[o + 6],
            stagedLights[o + 8], stagedLights[o + 9], stagedLights[o + 10],
            stagedLights[o + 3], stagedLights[o + 7], stagedLights[o + 11],
            stagedLights[o + 12], stagedLights[o + 13], stagedLights[o + 14],
          )
        }
      }
      activeLights = count
      lightsU32[0] = count
      lightsU32[1] = 0
      lightsU32[2] = 0
      lightsU32[3] = 0
      device.queue.writeBuffer(lightsBuffer, 0, lightsBuf, 0, 16 + count * 64)

      // Pack dynamic vehicle & explosion wakes relative to current eye (in f64).
      let wCount = 0
      if (params.wakes !== undefined) {
        const list = params.wakes
        const wn = Math.min(list.length, MAX_FROXEL_WAKES)
        for (let i = 0; i < wn; i++) {
          const w = list[i]
          const dir = w.direction ?? [0, 1, 0]
          const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1
          packOneWake(
            wCount++, ex, ey, ez,
            w.position[0], w.position[1], w.position[2],
            dir[0] / dl, dir[1] / dl, dir[2] / dl,
            w.radius ?? (w.kind === 'explosion' ? 60 : 28),
            w.halfLength ?? (w.kind === 'vehicle' ? 35 : 0),
            w.carveStrength ?? (w.kind === 'explosion' ? 0.94 : 0.82),
            w.swirlStrength ?? (w.kind === 'explosion' ? 1.35 : 0.95),
            w.phase ?? (time * (w.spinRate ?? 3.5)),
            wakeKindNum(w.kind),
            w.rimScatterBoost ?? (w.kind === 'explosion' ? 0.85 : 0.35),
            w.rimWidth ?? 0.55,
            w.weight ?? 1.0,
          )
        }
      } else if (liveWakes > 0) {
        for (let i = 0; i < MAX_FROXEL_WAKES; i++) {
          const s = wakeRing[i]
          if (!s.active) continue
          const lifeFrac = Math.max(0, Math.min(1, s.age / s.ttl))
          const fadeOut = 1 - lifeFrac * lifeFrac
          const weight = fadeOut
          if (weight <= 0.002) continue
          packOneWake(
            wCount++, ex, ey, ez,
            s.x, s.y, s.z,
            s.dx, s.dy, s.dz,
            s.radius, s.halfLen,
            s.carve, s.swirl, s.phase,
            s.kind, s.rimBoost, s.rimWidth, weight,
          )
        }
      }
      activeWakes = wCount
      wakesU32[0] = wCount
      wakesU32[1] = 0
      wakesU32[2] = 0
      wakesU32[3] = 0
      device.queue.writeBuffer(wakesBuffer, 0, wakesBuf, 0, 16 + wCount * 64)

      // Pack compute uniform block.
      const jitterPhase = (frame * GOLDEN_RATIO_CONJ) % 1
      injectF32[0] = ex; injectF32[1] = ey; injectF32[2] = ez; injectF32[3] = view.tanHalf
      injectF32[4] = view.right[0]; injectF32[5] = view.right[1]; injectF32[6] = view.right[2]; injectF32[7] = aspect
      injectF32[8] = view.up[0]; injectF32[9] = view.up[1]; injectF32[10] = view.up[2]; injectF32[11] = time
      injectF32[12] = view.forward[0]; injectF32[13] = view.forward[1]; injectF32[14] = view.forward[2]; injectF32[15] = extinctionScale
      injectF32[16] = width; injectF32[17] = height; injectF32[18] = slices; injectF32[19] = 1 / slices
      injectF32[20] = nearDist; injectF32[21] = maxDist; injectF32[22] = log2Ratio; injectF32[23] = baseDensity
      injectF32[24] = heightDensity; injectF32[25] = heightBase; injectF32[26] = heightTop; injectF32[27] = 1 / heightFalloff
      injectF32[28] = wind[0]; injectF32[29] = wind[1]; injectF32[30] = wind[2]; injectF32[31] = noiseScale
      injectF32[32] = albedo[0]; injectF32[33] = albedo[1]; injectF32[34] = albedo[2]; injectF32[35] = noiseAmount
      injectF32[36] = sDir[0] / sLen; injectF32[37] = sDir[1] / sLen; injectF32[38] = sDir[2] / sLen; injectF32[39] = sunAniso
      injectF32[40] = sunCol[0]; injectF32[41] = sunCol[1]; injectF32[42] = sunCol[2]; injectF32[43] = sunVis
      injectF32[44] = ambSky[0]; injectF32[45] = ambSky[1]; injectF32[46] = ambSky[2]; injectF32[47] = shadowModeNum
      injectF32[48] = ambGround[0]; injectF32[49] = ambGround[1]; injectF32[50] = ambGround[2]; injectF32[51] = params.sunShadowBias ?? 0.002
      injectF32[52] = temporalAlpha; injectF32[53] = jitterPhase; injectF32[54] = useHistory ? 1 : 0; injectF32[55] = temporalJitter ? 1 : 0
      injectF32[56] = prevNearDist; injectF32[57] = prevMaxDist; injectF32[58] = prevInvLog2Ratio; injectF32[59] = frame
      // Where the eye is in the noise's coordinates, in f64: the eye can be 664,000 cells out and the drift grows with
      // time, so neither is left to the shader's f32.
      injectF32[60] = count
      injectF32[61] = (ex - wind[0] * time) * noiseScale
      injectF32[62] = (ey - wind[1] * time) * noiseScale
      injectF32[63] = (ez - wind[2] * time) * noiseScale

      if (useHistory) {
        writePrevRelViewProj(
          injectF32, 64,
          view.eye, prevEye, prevRight, prevUp, prevForward,
          prevTanHalf, prevAspect, prevNearDist, prevMaxDist,
        )
      } else {
        injectF32.fill(0, 64, 80)
      }

      if (shadowModeNum === 3 && sunMap) {
        injectF32[80] = sunMap.u[0]; injectF32[81] = sunMap.u[1]; injectF32[82] = sunMap.u[2]; injectF32[83] = 1 / Math.max(sunMap.texel, 1e-6)
        injectF32[84] = sunMap.v[0]; injectF32[85] = sunMap.v[1]; injectF32[86] = sunMap.v[2]; injectF32[87] = sunMap.sunSide
        injectF32[88] = sunMap.dir[0]; injectF32[89] = sunMap.dir[1]; injectF32[90] = sunMap.dir[2]; injectF32[91] = sunMap.eyeS
        injectF32[92] = sunMap.eyeU; injectF32[93] = sunMap.eyeV; injectF32[94] = sunMap.sunAroundTexels; injectF32[95] = Math.max(0, Math.min(1, sunMap.minVisibility ?? 0.14))
      } else if (shadowModeNum > 0 && params.sunShadowProj) {
        for (let i = 0; i < 16; i++) injectF32[80 + i] = params.sunShadowProj[i] ?? 0
      } else {
        injectF32.fill(0, 80, 96)
      }

      // Orographic elevation + coastal wind advection + skyscraper wrap uniforms (floats 96..111).
      const oroStrength = oro ? Math.max(0, Math.min(1, oro.strength ?? 1)) : 0
      const coastalSlope = oro?.coastalSlope ?? 45
      const crestSpill = Math.max(0, Math.min(1, oro?.crestSpill ?? 0.75))
      const buildingWrap = Math.max(0, Math.min(1, oro?.buildingWrap ?? 0.65))
      const windShear = Math.max(0, Math.min(2, oro?.windShear ?? 0.55))
      const ridgeScale = oro?.ridgeScale ?? (1 / 4200)
      const cWind = oro?.coastalWind ?? wind
      const tb = oro?.terrainBounds
      const hasTerrain = Boolean(oro?.terrainHeightMap && tb && tb.spanX > 0 && tb.spanZ > 0)
      injectF32[96] = oroStrength
      injectF32[97] = coastalSlope
      injectF32[98] = crestSpill
      injectF32[99] = buildingWrap
      injectF32[100] = hasTerrain ? 1 : 0
      injectF32[101] = tb ? tb.minY : 0
      injectF32[102] = tb ? tb.maxY : 1000
      injectF32[103] = hasTerrain && tb ? 1 / tb.spanX : 0
      injectF32[104] = hasTerrain && tb ? tb.originX - ex : 0
      injectF32[105] = hasTerrain && tb ? tb.originZ - ez : 0
      injectF32[106] = hasTerrain && tb ? 1 / tb.spanZ : 0
      injectF32[107] = ridgeScale
      injectF32[108] = (ex - cWind[0] * time) * ridgeScale
      injectF32[109] = (ey - cWind[1] * time) * ridgeScale
      injectF32[110] = (ez - cWind[2] * time) * ridgeScale
      injectF32[111] = windShear
      const bankBreakup = Math.max(0, Math.min(1, params.bankBreakup ?? 0))
      const ambientNearDist = Math.max(0, params.ambientNearDist ?? 0)
      const weatherFrontX = params.weatherFrontX ?? 1e9
      injectF32[112] = dtBlendAlpha(WAKE_ALPHA_60HZ, dt); injectF32[113] = bankBreakup; injectF32[114] = ambientNearDist
      injectF32[115] = weatherFrontX === 1e9 ? 1e9 : weatherFrontX - ex
      // Coastal atmosphere polish (#1568): rain curtains, night urban dome, neon/taillight fog bleed, coastal drift, cloud shadows.
      injectF32[116] = Math.max(0, Math.min(1, params.rainCurtains ?? 0))
      injectF32[117] = Math.max(0, Math.min(1, params.nightUrbanDome ?? 0))
      injectF32[118] = Math.max(0, Math.min(2, params.neonBleedGain ?? 0.75))
      injectF32[119] = Math.max(0, Math.min(1, params.coastalDrift ?? (heightDensity > 0 ? 0.55 : 0)))
      const hasCloudShadow = Boolean(params.cloudShadowMap)
      const csSpan = Math.max(1000, params.cloudShadowSpanCells ?? 40000)
      injectF32[120] = hasCloudShadow ? 1 : 0
      injectF32[121] = 1 / csSpan
      injectF32[122] = hasCloudShadow ? Math.max(0, Math.min(1, params.cloudShadowStrength ?? 1.0)) : 0
      injectF32[123] = Math.max(0, Math.min(1, params.dayLayer ?? 0))
      injectF32[124] = params.aheadBaseDensity ?? 0
      injectF32[125] = params.aheadHeightDensity ?? 0
      injectF32[126] = (ez * 0.00035) % 2048
      injectF32[127] = prevWeatherFrontX === 1e9 ? 1e9 : prevWeatherFrontX - ex
      device.queue.writeBuffer(injectUniforms, 0, injectBuf)
      lastBankBreakup = bankBreakup
      lastHeightBase = heightBase
      if (bankBreakup > 0 && ey > heightBase) {
        lastSeaFwdY = view.forward[1]
        lastSeaRightY = view.right[1] * view.tanHalf * aspect
        lastSeaUpY = view.up[1] * view.tanHalf
        lastEyeAboveSea = ey - heightBase
      } else {
        lastSeaFwdY = 0; lastSeaRightY = 0; lastSeaUpY = 0; lastEyeAboveSea = 0
      }

      // Keep sampling uniform block in sync for `FROXEL_FOG_WGSL` consumers.
      samplingF32[0] = nearDist
      samplingF32[1] = maxDist
      samplingF32[2] = slices
      samplingF32[3] = invLogRatio
      samplingF32[4] = 1
      samplingF32[5] = NEAR
      samplingF32[6] = FAR
      samplingF32[7] = 1
      device.queue.writeBuffer(samplingUniforms, 0, samplingBuf)

      const writeIdx = ping
      const injectPass = encoder.beginComputePass({
        label: 'froxel-inject',
        ...(params.injectTimestampWrites ? { timestampWrites: params.injectTimestampWrites } : {}),
      })
      injectPass.setPipeline(injectPipeline)
      injectPass.setBindGroup(0, injectBinds[writeIdx])
      injectPass.dispatchWorkgroups(wgX, wgY, slices)
      injectPass.end()

      const integratePass = encoder.beginComputePass({
        label: 'froxel-integrate',
        ...(params.integrateTimestampWrites ? { timestampWrites: params.integrateTimestampWrites } : {}),
      })
      integratePass.setPipeline(integratePipeline)
      integratePass.setBindGroup(0, integrateBinds[writeIdx])
      integratePass.dispatchWorkgroups(wgX, wgY, 1)
      integratePass.end()

      updateDepth = depthView(params.depthTex)
      if (updateDepth) detectEdges(encoder, updateDepth, fullViewport)
      // Save camera state for next frame's reprojection.
      prevEye[0] = ex; prevEye[1] = ey; prevEye[2] = ez
      prevRight[0] = view.right[0]; prevRight[1] = view.right[1]; prevRight[2] = view.right[2]
      prevUp[0] = view.up[0]; prevUp[1] = view.up[1]; prevUp[2] = view.up[2]
      prevForward[0] = view.forward[0]; prevForward[1] = view.forward[1]; prevForward[2] = view.forward[2]
      prevTanHalf = view.tanHalf
      prevAspect = aspect
      prevNearDist = nearDist
      prevMaxDist = maxDist
      prevWeatherFrontX = weatherFrontX
      historyValid = true
      ping = 1 - writeIdx
      frame++

      return integratedView
    },

    veil(view, x = 1, y = 1) {
      if (view !== veilView) cachedCompositeBind = null
      veilView = view
      veilX = view ? x : 1; veilY = view ? y : 1
    },

    prepareApply(encoder, params) {
      if (destroyed) throw new Error('froxel-fog: cannot apply after destroy()')
      const depth = depthView(params.depthTex) ?? ('depth' in params ? params.depth : updateDepth)
      if (!depth) { preparedCompositePipe = null; return false }
      const near = params.near ?? NEAR
      const far = params.far ?? FAR
      const strength = params.strength ?? 1
      if (near !== samplingF32[5] || far !== samplingF32[6] || strength !== samplingF32[7]) {
        samplingF32[5] = near
        samplingF32[6] = far
        samplingF32[7] = strength
        device.queue.writeBuffer(samplingUniforms, 0, samplingBuf)
      }
      const vw = params.viewportSize ? Math.max(1, params.viewportSize[0]) : 0
      const vh = params.viewportSize ? Math.max(1, params.viewportSize[1]) : 0
      const hasFar = 0
      const skyWeight = Math.max(0, Math.min(1, params.skyWeight ?? 1))
      let seaFwdY = lastSeaFwdY
      let seaRightY = lastSeaRightY
      let seaUpY = lastSeaUpY
      let eyeAboveSea = lastEyeAboveSea
      if (params.view) {
        const av = params.view
        const aey = av.eye[1]
        if (lastBankBreakup > 0 && aey > lastHeightBase) {
          const aAspect = params.aspect ?? prevAspect
          seaFwdY = av.forward[1]
          seaRightY = av.right[1] * av.tanHalf * aAspect
          seaUpY = av.up[1] * av.tanHalf
          eyeAboveSea = aey - lastHeightBase
        } else {
          seaFwdY = 0; seaRightY = 0; seaUpY = 0; eyeAboveSea = 0
        }
      }
      if (
        vw !== compViewF32[0] || vh !== compViewF32[1] || hasFar !== compViewF32[2] || skyWeight !== compViewF32[3]
        || seaFwdY !== compViewF32[4] || seaRightY !== compViewF32[5] || seaUpY !== compViewF32[6] || eyeAboveSea !== compViewF32[7]
        || veilX !== compViewF32[8] || veilY !== compViewF32[9] || (veilView ? 1 : 0) !== compViewF32[10]
      ) {
        compViewF32[0] = vw
        compViewF32[1] = vh
        compViewF32[2] = hasFar
        compViewF32[3] = skyWeight
        compViewF32[4] = seaFwdY
        compViewF32[5] = seaRightY
        compViewF32[6] = seaUpY
        compViewF32[7] = eyeAboveSea
        compViewF32[8] = veilX
        compViewF32[9] = veilY
        compViewF32[10] = veilView ? 1 : 0
        device.queue.writeBuffer(compViewUniforms, 0, compViewF32)
      }
      detectEdges(encoder, depth)
      if (cachedDepthView !== depth || !cachedCompositeBind) {
        cachedDepthView = depth
        cachedCompositeBind = device.createBindGroup({
          label: 'froxel-composite-bg',
          layout: compositeLayout,
          entries: [
            { binding: 0, resource: integratedView },
            { binding: 1, resource: sampler },
            { binding: 2, resource: { buffer: samplingUniforms } },
            { binding: 3, resource: depth },
            { binding: 4, resource: veilView ?? dummyCloudShadowView },
            { binding: 5, resource: { buffer: compViewUniforms } },
            { binding: 6, resource: { buffer: edgeMask } },
          ],
        })
      }
      preparedCompositePipe = getCompositePipeline(params.format, Boolean(params.withReactive))
      return true
    },

    recordApply(pass) {
      if (!preparedCompositePipe || !cachedCompositeBind) return
      pass.setPipeline(preparedCompositePipe)
      pass.setBindGroup(0, cachedCompositeBind)
      pass.draw(3)
    },

    apply(encoder, params) {
      // Standalone `apply` opens a single color attachment pass; force color-only pipeline even if `withReactive` was set.
      const colorOnlyParams = params.withReactive ? { ...params, withReactive: false } : params
      if (!self.prepareApply(encoder, colorOnlyParams)) return
      const vw = params.viewportSize ? Math.max(1, params.viewportSize[0]) : 0
      const vh = params.viewportSize ? Math.max(1, params.viewportSize[1]) : 0
      const renderPass = encoder.beginRenderPass({
        label: 'froxel-composite',
        colorAttachments: [{ view: params.target, loadOp: 'load', storeOp: 'store' }],
        ...(params.timestampWrites ? { timestampWrites: params.timestampWrites } : {}),
      })
      if (vw > 0 && vh > 0) {
        renderPass.setViewport?.(0, 0, vw, vh, 0, 1)
        renderPass.setScissorRect?.(0, 0, vw, vh)
      }
      self.recordApply(renderPass)
      renderPass.end()
    },

    reset() {
      historyValid = false
    },

    stats() {
      return {
        dims: resolvedDims,
        froxels,
        frame,
        activeLights,
        activeWakes,
        nearDist: curNearDist,
        maxDist: curMaxDist,
        historyValid,
        vramBytes,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      scatterTex0.destroy()
      scatterTex1.destroy()
      integratedTexture.destroy()
      dummyShadowTex.destroy()
      dummySunMapTex.destroy()
      dummyTerrainTex.destroy()
      dummyCloudShadowTex.destroy()
      injectUniforms.destroy()
      lightsBuffer.destroy()
      wakesBuffer.destroy()
      samplingUniforms.destroy()
      compViewUniforms.destroy()
      fullViewport.destroy()
      edgeMask.destroy()
      compositePipelines.clear()
      cachedCompositeBind = null
      preparedCompositePipe = null
      cachedDepthView = null
    },
  }

  return self
}
