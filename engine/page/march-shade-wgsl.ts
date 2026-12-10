// Shared WGSL receiver/sampling snippets and layout constants consumed by march-shade.ts and march.ts.
// Keeping these pure string/binding definitions separate from their full WebGPU pass constructors
// prevents esbuild from pulling restir.ts, taa.ts, gtao.ts, sky-lut.ts, dynamic-shadows.ts,
// catenary-wires.ts, wand.ts, and shader-probe.ts into the initial boot bundle.

export const SHADER_PROBE_MAX_SAMPLES = 64
/** ProbeQuery uniform: 16-byte header + 64 * vec4i = 1040 bytes. */
export const SHADER_PROBE_QUERY_BYTES = 16 + SHADER_PROBE_MAX_SAMPLES * 16
/** ProbeSample storage: 8 * vec4f = 128 bytes per sample. */
export const SHADER_PROBE_SAMPLE_FLOATS = 32
export const SHADER_PROBE_SAMPLE_BYTES = SHADER_PROBE_SAMPLE_FLOATS * 4
export const SHADER_PROBE_OUT_BYTES = SHADER_PROBE_MAX_SAMPLES * SHADER_PROBE_SAMPLE_BYTES

export const SHADER_PROBE_STRUCTS_WGSL = /* wgsl */ `
struct ProbeQuery {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  coords: array<vec4i, ${SHADER_PROBE_MAX_SAMPLES}>,
}
struct ProbeSample {
  // xyz = albedo (linear RGB), w = roughness
  albedoRough: vec4f,
  // xyz = diffuse (linear RGB), w = source (0=none, 1=world, 2=sky, 3=piece-solid, 4=piece-glass, 5=hero-solid, 6=hero-glass)
  diffuseSource: vec4f,
  // xyz = clearcoat (linear RGB), w = clearcoat factor
  clearcoat: vec4f,
  // xyz = env/reflection (linear RGB), w = contactShadow (1.0 = unshadowed)
  envContact: vec4f,
  // xyz = glass transmission RGB, w = opacity (1.0 = opaque)
  transOpacity: vec4f,
  // xyz = preTonemapHdr (linear RGB), w = voidFade
  hdrVoid: vec4f,
  // x = hitFlag (>0 written), y = pieceKind, z = hero layer, w = hero subrole
  info: vec4f,
  reserved: vec4f,
}
`

export const SHADER_PROBE_FIND_WGSL = /* wgsl */ `
fn findProbeSlot(fragPos: vec2f) -> i32 {
  let px = vec2i(fragPos);
  let n = min(probeQuery.count, ${SHADER_PROBE_MAX_SAMPLES}u);
  for (var i = 0u; i < n; i++) {
    if (all(probeQuery.coords[i].xy == px)) { return i32(i); }
  }
  return -1;
}
`

export const NIGHT_SURFACE_WGSL = /* wgsl */ `
fn wetLightSheen(back: vec3f, side: vec2f, L: vec3f, ndh: f32, wet: f32) -> f32 {
  let off = back - L;
  let across = dot(off.xz, side);
  let streak = exp(-across * across * 420.0 - max(dot(off, off) - across * across, 0.0) * mix(6.5, 2.6, wet));
  return (pow(ndh, 24.0) * 0.22 + streak * (0.52 + 0.55 * wet)) * wet * 0.65;
}
fn retroReturn(L: vec3f, rd: vec3f, n: vec3f) -> f32 {
  let facing = dot(n, L);
  let entrance = select(step(0.0, facing), smoothstep(0.04, 0.4, facing), abs(n.y) < 0.5);
  return exp((dot(L, -rd) - 1.0) * 140.0) * entrance;
}
`

export const GTAO_WGSL = /* wgsl */ `
fn gtaoMultiBounce(visibility: f32, albedo: vec3f) -> vec3f {
  let a = 2.0404 * albedo - vec3f(0.3324);
  let b = -4.7951 * albedo + vec3f(0.6417);
  let c = 2.7552 * albedo + vec3f(0.6903);
  let x = clamp(visibility, 0.0, 1.0);
  return max(vec3f(x), ((x * a + b) * x + c) * x);
}
`

export const HOVER_HIGHLIGHT_WGSL = /* wgsl */ `
fn hoverHighlight(rgb: vec3f, pixel: vec4u, hover: vec4u) -> vec3f {
  let face = (hover.w >> 20u) & 7u;
  if (face == 0u || face > 6u || ((pixel.w ^ hover.w) & 0xff0000u) != 0u ||
      visSurfTag(pixel, true) != visSurfTag(hover, true)) { return rgb; }
  let axis = (face - 1u) / 2u;
  if (pixel[axis] != hover[axis]) { return rgb; }
  return mix(rgb, vec3f(0.45, 1.05, 1.35), 0.35);
}
`

export function skyLutBindings(group = 1, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var skyViewTex: texture_2d<f32>;
@group(${group}) @binding(${baseBinding + 1}) var skyViewSampler: sampler;
@group(${group}) @binding(${baseBinding + 2}) var skyAerialTex: texture_3d<f32>;
@group(${group}) @binding(${baseBinding + 3}) var skyClampSampler: sampler;
@group(${group}) @binding(${baseBinding + 4}) var<storage, read> skySh: array<vec4f, 9>;
`
}

export const SKY_VIEW_SAMPLE_WGSL = /* wgsl */ `
const SKY_LUT_PI: f32 = 3.14159265359;
const SKY_LUT_INV_2PI: f32 = 0.15915494309;
const SKY_LUT_HALF_PI: f32 = 1.57079632679;

// Non-linear horizon-concentrated Sky-View LUT UV parameterization (Hillaire EGSR 2020):
//   u in [0, 1]: azimuth relative to sun (0.5 = toward sun, 0/1 = anti-solar)
//   v in [0, 1]: 0.5 + 0.5 * sign(lat) * sqrt(|lat| / (pi / 2))
fn skyViewUv(rd: vec3f, sunDir: vec3f) -> vec2f {
  let d = normalize(rd);
  let sunXZ = vec2f(sunDir.x, sunDir.z);
  let sunXZLen = length(sunXZ);
  let sunFwd = select(vec2f(1.0, 0.0), sunXZ / sunXZLen, sunXZLen > 1e-5);
  let sunRight = vec2f(-sunFwd.y, sunFwd.x);
  let dXZ = vec2f(d.x, d.z);
  let dXZLen = length(dXZ);
  let az = select(0.0, atan2(dot(dXZ, sunRight), dot(dXZ, sunFwd)), dXZLen > 1e-6);
  let u = az * SKY_LUT_INV_2PI + 0.5;
  let lat = asin(clamp(d.y, -1.0, 1.0));
  let v = 0.5 + 0.5 * sign(lat) * sqrt(abs(lat) / SKY_LUT_HALF_PI);
  return vec2f(u, clamp(v, 0.0, 1.0));
}

// Samples physically scattered sky radiance from the 192 x 108 Sky-View LUT.
fn sampleSkyView(rd: vec3f, sunDir: vec3f) -> vec3f {
  let uv = skyViewUv(rd, sunDir);
  return textureSampleLevel(skyViewTex, skyViewSampler, uv, 0.0).rgb;
}

`

export const SKY_IRRADIANCE_WGSL = /* wgsl */ `
// Evaluates cosine-convolved L2 Spherical Harmonics sky irradiance E(normal) from skySh[0..8].
// Multiply by albedo / PI for physically consistent Lambertian ambient diffuse lighting.
fn evalSkyIrradianceSH(normal: vec3f) -> vec3f {
  let n = normalize(normal);
  let x = n.x;
  let y = n.y;
  let z = n.z;
  var irr = skySh[0].rgb * 0.28209479;
  irr += skySh[1].rgb * (0.48860251 * y);
  irr += skySh[2].rgb * (0.48860251 * z);
  irr += skySh[3].rgb * (0.48860251 * x);
  irr += skySh[4].rgb * (1.09254843 * x * y);
  irr += skySh[5].rgb * (1.09254843 * y * z);
  irr += skySh[6].rgb * (0.31539157 * (3.0 * z * z - 1.0));
  irr += skySh[7].rgb * (1.09254843 * x * z);
  irr += skySh[8].rgb * (0.54627422 * (x * x - y * y));
  return max(irr, vec3f(0.0));
}
`

export const SKY_LUT_WGSL = /* wgsl */ `
${SKY_VIEW_SAMPLE_WGSL}
${SKY_IRRADIANCE_WGSL}
const SKY_AERIAL_SLICES: f32 = 32.0;
const SKY_AERIAL_MAX_KM: f32 = 32.0;

// Samples frustum-aligned Aerial Perspective (RGB = in-scattering, A = average transmittance)
// for a custom far range maxDistKm. Smoothly interpolates from (0, 0, 0, 1) within slice 0.
fn sampleAerialPerspectiveRange(uv: vec2f, distKm: f32, maxDistKm: f32) -> vec4f {
  let rangeKm = max(maxDistKm, 1e-4);
  let sliceKm = rangeKm / SKY_AERIAL_SLICES;
  let clampedDist = max(distKm, 0.0);
  if (clampedDist < sliceKm) {
    let s0 = textureSampleLevel(skyAerialTex, skyClampSampler, vec3f(uv, 0.5 / SKY_AERIAL_SLICES), 0.0);
    let w = clampedDist / sliceKm;
    return vec4f(s0.rgb * w, mix(1.0, s0.a, w));
  }
  let sliceCoord = clamp(clampedDist / rangeKm - 0.5 / SKY_AERIAL_SLICES, 0.5 / SKY_AERIAL_SLICES, 1.0 - 0.5 / SKY_AERIAL_SLICES);
  return textureSampleLevel(skyAerialTex, skyClampSampler, vec3f(uv, sliceCoord), 0.0);
}

// Samples frustum-aligned Aerial Perspective over the default 32 km range.
fn sampleAerialPerspective(uv: vec2f, distKm: f32) -> vec4f {
  return sampleAerialPerspectiveRange(uv, distKm, SKY_AERIAL_MAX_KM);
}

`

export function dynamicShadowBindings(group: number, startBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${startBinding}) var<uniform> dynShadow: DynShadowUniforms;
@group(${group}) @binding(${startBinding + 1}) var dynShadowTex: texture_depth_2d_array;
@group(${group}) @binding(${startBinding + 2}) var dynShadowCmp: sampler_comparison;
`
}

export const DYN_SHADOW_STRUCTS_WGSL = /* wgsl */ `
struct DynShadowCascade {
  // xyz: texel-snapped world origin (cells), w: 1.0 / radius
  originInvR: vec4f,
  // xyz: light-space right axis U, w: texelSize (cells)
  axisUTexel: vec4f,
  // xyz: light-space up axis V, w: 1.0 / (2.0 * depthHalf)
  axisVInvDepth: vec4f,
  // xyz: light-space toward-sun axis S, w: depthHalf (cells)
  axisSDepthHalf: vec4f,
}

struct DynShadowUniforms {
  // x: active (1.0 active, 0.0 empty), y: resolution, z: invResolution, w: cascadeBlendFraction
  params: vec4f,
  // xyz: unit sun direction (toward sun), w: pcfRadiusTexels
  sunPcf: vec4f,
  // x: normalBiasBase (texels), y: normalBiasSlope (texels), z: depthBiasTexels, w: outerFadeFraction
  biasParams: vec4f,
  cascades: array<DynShadowCascade, 2>,
}
`

export const DYNAMIC_SHADOW_WGSL = /* wgsl */ `
${DYN_SHADOW_STRUCTS_WGSL}

// Deterministic 4-tap rotated-grid PCF offsets (N-Queens pattern; world-stable across camera moves).
const DYN_SHADOW_PCF = array<vec2f, 4>(
  vec2f(-0.375, -0.875),
  vec2f( 0.875, -0.375),
  vec2f(-0.875,  0.375),
  vec2f( 0.375,  0.875),
);

fn dynShadowProject(c: DynShadowCascade, worldPos: vec3f) -> vec3f {
  let rel = worldPos - c.originInvR.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = (c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w;
  return vec3f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5, depth);
}

fn dynShadowSampleCascade(layer: i32, worldPos: vec3f, worldNormal: vec3f) -> f32 {
  let c = dynShadow.cascades[layer];
  let ndotl = clamp(dot(worldNormal, dynShadow.sunPcf.xyz), 0.0, 1.0);
  let sinTheta = sqrt(max(1.0 - ndotl * ndotl, 0.0));
  let texelSize = c.axisUTexel.w;
  let nOffset = texelSize * (dynShadow.biasParams.x + dynShadow.biasParams.y * sinTheta);
  let biasedPos = worldPos + worldNormal * nOffset;
  let proj = dynShadowProject(c, biasedPos);
  let depthBias = texelSize * dynShadow.biasParams.z * c.axisVInvDepth.w;
  let refDepth = proj.z - depthBias;
  if (refDepth <= 0.0 || refDepth >= 1.0) {
    return 1.0;
  }
  let invRes = dynShadow.params.z;
  let pcfStep = dynShadow.sunPcf.w * invRes;
  let uvMin = vec2f(invRes * 0.5);
  let uvMax = vec2f(1.0 - invRes * 0.5);
  var sum = 0.0;
  for (var i = 0u; i < 4u; i = i + 1u) {
    let uv = clamp(proj.xy + DYN_SHADOW_PCF[i] * pcfStep, uvMin, uvMax);
    sum += textureSampleCompareLevel(dynShadowTex, dynShadowCmp, uv, layer, refDepth);
  }
  return sum * 0.25;
}

fn sampleDynamicSunShadow(worldPos: vec3f, worldNormal: vec3f) -> f32 {
  if (dynShadow.params.x < 0.5 || dynShadow.sunPcf.y <= 0.005) {
    return 1.0;
  }
  let c0 = dynShadow.cascades[0];
  let rel0 = worldPos - c0.originInvR.xyz;
  let ext0 = max(abs(dot(rel0, c0.axisUTexel.xyz)), abs(dot(rel0, c0.axisVInvDepth.xyz))) * c0.originInvR.w;

  let c1 = dynShadow.cascades[1];
  let rel1 = worldPos - c1.originInvR.xyz;
  let ext1 = max(abs(dot(rel1, c1.axisUTexel.xyz)), abs(dot(rel1, c1.axisVInvDepth.xyz))) * c1.originInvR.w;

  let margin = max(dynShadow.sunPcf.w + 1.0, 2.0) * dynShadow.params.z;
  let edge1 = 1.0 - margin;
  if (ext1 >= edge1) {
    return 1.0;
  }

  let edge0 = 1.0 - margin;
  let blendStart = max(0.0, edge0 - dynShadow.params.w);

  var vis = 1.0;
  if (ext0 <= blendStart) {
    vis = dynShadowSampleCascade(0, worldPos, worldNormal);
  } else if (ext0 < edge0) {
    let s0 = dynShadowSampleCascade(0, worldPos, worldNormal);
    let s1 = dynShadowSampleCascade(1, worldPos, worldNormal);
    let blend = smoothstep(blendStart, edge0, ext0);
    vis = mix(s0, s1, blend);
  } else {
    vis = dynShadowSampleCascade(1, worldPos, worldNormal);
  }

  let fadeStart = max(0.0, edge1 - dynShadow.biasParams.w);
  if (ext1 > fadeStart) {
    let fade = smoothstep(fadeStart, edge1, ext1);
    vis = mix(vis, 1.0, fade);
  }
  return vis;
}
`

const WIRE_SHADOW_UNIFORM_FLOATS = 44 // 176 bytes (3 header vec4 + 2 cascades * 4 vec4, 16-byte aligned)
export const WIRE_SHADOW_UNIFORM_BYTES = WIRE_SHADOW_UNIFORM_FLOATS * 4

export function wireShadowBindings(group: number, startBinding = 9): string {
  return /* wgsl */ `
@group(${group}) @binding(${startBinding}) var<uniform> wireShadow: WireShadowUniforms;
@group(${group}) @binding(${startBinding + 1}) var wireShadowTex: texture_2d_array<f32>;
@group(${group}) @binding(${startBinding + 2}) var wireShadowSamp: sampler;
`
}

export const WIRE_SHADOW_STRUCTS_WGSL = /* wgsl */ `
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

export const CLUSTER_X = 16
export const CLUSTER_Y = 9
export const CLUSTER_Z = 24
export const CLUSTER_COUNT = CLUSTER_X * CLUSTER_Y * CLUSTER_Z
export const MAX_CLUSTER_LIGHTS = 512
export const GOBO_ATLAS_LAYERS = 8
export const DEFAULT_CLUSTER_Z_NEAR = 5.0
export const DEFAULT_CLUSTER_Z_FAR = 4000.0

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

export function clusterZToDepth(
  slice: number,
  zNear = DEFAULT_CLUSTER_Z_NEAR,
  zFar = DEFAULT_CLUSTER_Z_FAR,
): number {
  return zNear * Math.pow(zFar / zNear, slice / CLUSTER_Z)
}

export function clusterLightsBindings(group = 1, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<uniform> clusterParams: ClusterParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read> clusterLights: array<ClusterLight>;
@group(${group}) @binding(${baseBinding + 2}) var<storage, read> clusterGrid: array<ClusterCell>;
@group(${group}) @binding(${baseBinding + 3}) var<storage, read> clusterLightIndices: array<u32>;
`
}

export function clusterGoboBindings(group = 2, baseBinding = 4): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<storage, read> clusterGobos: array<ClusterGobo>;
@group(${group}) @binding(${baseBinding + 1}) var clusterGoboAtlas: texture_2d_array<f32>;
@group(${group}) @binding(${baseBinding + 2}) var clusterGoboSampler: sampler;
`
}

export const CLUSTER_SHARED_STRUCTS_WGSL = /* wgsl */ `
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

export const CLUSTER_LIGHTS_WGSL = /* wgsl */ `
${CLUSTER_SHARED_STRUCTS_WGSL}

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

// Shared Style C Bay water normal, crest height, and footprint-filtered sparkle ribbon helper (#1159).
// Interpolated into both march-shade.ts (shading + inline reflections) and march-trace.ts (split reflections)
// so both paths trace the exact same perturbed water surface.
export const STYLE_C_WATER_NORMAL_WGSL = /* wgsl */ `
struct StyleCWaterSurface {
  normal: vec3f,
  crest: f32,
  spark: f32,
}

// One sharp-crested directional wave of the Style C Bay spectrum (#1159). phase is in [0, 1) cycles, anchor-continuous
// across 64-cell camera rebases; k is the wave vector in world xz (cycles per cell). warp (in cycles) bends the crests
// and env breaks them into short groups. Footprint filtering uses max(anisoFoot, 0.55 * pxDepth) so no wave aliases
// along grazing depth and perpendicular waves never outlive forward waves to form radial streaks or diamond lattices.
fn styleCWavePhase(phase: f32, k: vec2f, slope: f32, sharp: f32, warp: f32, env: f32, fwd: vec2f, pxSide: f32, pxDepth: f32) -> vec4f {
  let kLen = length(k);
  let kd = k / kLen;
  let anisoFoot = length(vec2f(pxSide * dot(kd, vec2f(-fwd.y, fwd.x)), pxDepth * dot(kd, fwd)));
  let foot = max(anisoFoot, pxDepth * 0.55);
  let filt = 1.0 - smoothstep(0.10, 0.34, foot * kLen);
  let th = 6.2831853 * (phase + warp);
  let w = exp(sharp * (sin(th) - 1.0));
  let s2 = sharp * sharp;
  let mean = exp(-sharp) * (1.0 + s2 * (0.25 + s2 * (0.015625 + s2 * 0.000434)));
  let grad = kd * (slope * cos(th) * w * filt * env);
  return vec4f(grad, (w - mean) * filt * env, filt);
}

fn styleCWave(q: vec2f, ab: vec2f, k: vec2f, slope: f32, sharp: f32, warp: f32, env: f32, fwd: vec2f, pxSide: f32, pxDepth: f32) -> vec4f {
  let phase = fract(ab.x * fract(q.x) + ab.y * fract(q.y));
  return styleCWavePhase(phase, k, slope, sharp, warp, env, fwd, pxSide, pxDepth);
}

// Analytic value + gradient of the anchor-wrapped 2D value noise (one 4-corner hash instead of 3 finite-diff taps).
fn styleCNoiseGrad(p: vec2f) -> vec3f {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let a = hash2i(i0);
  let b = hash2i(vec2i(i1.x, i0.y));
  let c = hash2i(vec2i(i0.x, i1.y));
  let d = hash2i(i1);
  let val = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  let gx = mix(b - a, d - c, u.y) * du.x;
  let gy = mix(c - a, d - b, u.x) * du.y;
  return vec3f(val, gx, gy);
}

fn evalStyleCWater(p: vec3f, baseN: vec3f, dist: f32) -> StyleCWaterSurface {
  // Style C (#1159): 8 multi-scale directional wave components (0.41 m chop to 24 m Bay swells, zero axis/45-deg
  // directions) blended with 4 integer-rotated analytic noise octaves. Phase warps stay gentle (<= 0.24 cycles so
  // crests never curl into concentric fingerprint loops) and envelopes modulate smoothly (0.50..1.38) so there are
  // zero bald puddles, zero lattices, and zero contour ribbons.
  let toP = p - g.eye;
  let fwd = normalize(toP.xz + vec2f(0.0001, 0.0));
  let pxSide = max(dist, 1.0) * g.pixel;
  let grazing = clamp(abs(toP.y) / max(dist, 1.0), 0.045, 1.0);
  let pxDepth = pxSide / grazing;
  let wPos = p.xz + shadeExtra.anchorInfo.xz;

  // Four anchor-continuous analytic noise octaves using integer-rotated coordinates ([[1,1],[1,-1]] -> 45 deg,
  // [[2,1],[-1,2]] -> +26.6 deg, [[1,-2],[2,1]] -> -63.4 deg, [[2,-1],[1,2]] -> -26.6 deg; preserves mod-2048 wrap
  // across 64-cell anchor hops while eliminating axis-aligned bilinear pillows). Each filter uses the octave's actual
  // rotated spatial frequency (sqrt(2)*0.006, sqrt(5)*0.023, sqrt(5)*0.045, sqrt(5)*0.11).
  let midF = 1.0 - smoothstep(0.10, 0.34, pxDepth * 0.0085);
  let fineF = 1.0 - smoothstep(0.10, 0.34, pxDepth * 0.051);
  let chopF = 1.0 - smoothstep(0.10, 0.34, pxDepth * 0.101);
  let microF = 1.0 - smoothstep(0.10, 0.34, pxDepth * 0.246);

  let qMid = p.xz * 0.006 + shadeExtra.patDeep4.xy;
  let qFine = p.xz * 0.023 + shadeExtra.patDeep3.xy;
  let qChop = p.xz * 0.045 + shadeExtra.patDeep3.zw;
  let qMicro = p.xz * 0.11 + shadeExtra.patWater0.xy;

  let nMid = styleCNoiseGrad(vec2f(qMid.x + qMid.y, qMid.x - qMid.y) + vec2f(1.3, 4.7));
  let nFine = styleCNoiseGrad(vec2f(qFine.x * 2.0 + qFine.y, -qFine.x + qFine.y * 2.0) + vec2f(3.2, 7.8));
  let nChop = styleCNoiseGrad(vec2f(qChop.x - qChop.y * 2.0, qChop.x * 2.0 + qChop.y) + vec2f(1.9, 5.4));
  let nMicro = styleCNoiseGrad(vec2f(qMicro.x * 2.0 - qMicro.y, qMicro.x + qMicro.y * 2.0) + vec2f(4.1, 2.3));

  let warpMid = (nMid.x - 0.5) * midF;
  let warpFine = (nFine.x - 0.5) * fineF;
  let eMidA = mix(0.52, 1.34, smoothstep(0.20, 0.80, mix(0.5, nMid.x, midF)));
  let eMidB = mix(0.52, 1.34, smoothstep(0.20, 0.80, mix(0.5, 1.0 - nMid.x, midF)));
  let eFineA = mix(0.50, 1.38, smoothstep(0.20, 0.80, mix(0.5, nFine.x, fineF)));
  let eFineB = mix(0.50, 1.38, smoothstep(0.20, 0.80, mix(0.5, 1.0 - nFine.x, fineF)));

  // 8-wave multi-scale spectrum: macro swell (24 m) + mid-Bay waves (7.45 m, 5.27 m, 3.27 m) + near chop (1.94 m, 1.32 m, 0.89 m, 0.41 m).
  let k1 = vec2f(0.0036, -0.0021);
  let w1 = styleCWavePhase(fract(dot(wPos, k1) + g.time * 0.045), k1, 0.048, 0.70, warpMid * 0.20, eMidA, fwd, pxSide, pxDepth);
  let w2 = styleCWave(qMid, vec2f(1.0, 2.0), vec2f(0.006, 0.012), 0.095, 0.92, warpMid * 0.22, eMidA, fwd, pxSide, pxDepth);
  let w3 = styleCWave(qMid, vec2f(3.0, -1.0), vec2f(0.018, -0.006), 0.092, 0.96, -warpMid * 0.24, eMidB, fwd, pxSide, pxDepth);
  let w4 = styleCWave(qMid, vec2f(5.0, 1.0), vec2f(0.030, 0.006), 0.088, 1.02, warpMid * 0.18 + warpFine * 0.16, eMidA * 0.5 + eFineA * 0.5, fwd, pxSide, pxDepth);
  let w5 = styleCWave(qFine, vec2f(2.0, 1.0), vec2f(0.046, 0.023), 0.090, 1.12, -warpMid * 0.20 + warpFine * 0.20, eFineA, fwd, pxSide, pxDepth);
  let w6 = styleCWave(p.xz * 0.034 + shadeExtra.patDeep0.xy, vec2f(1.0, 2.0), vec2f(0.034, 0.068), 0.086, 1.18, warpMid * 0.18 - warpFine * 0.22, eFineB, fwd, pxSide, pxDepth);
  let w7 = styleCWave(p.xz * 0.05 + shadeExtra.patGlint.xy, vec2f(2.0, -1.0), vec2f(0.10, -0.05), 0.080, 1.24, -warpMid * 0.20 + warpFine * 0.22, eFineA * 0.5 + eFineB * 0.5, fwd, pxSide, pxDepth);
  let w8 = styleCWave(qMicro, vec2f(1.0, -2.0), vec2f(0.11, -0.22), 0.068, 1.32, warpMid * 0.18 - warpFine * 0.22, eFineB, fwd, pxSide, pxDepth);

  // Subtle rotated organic perturbation (un-rotated back to world xz) breaks any residual wave regularity without pillows.
  let gFine = vec2f(2.0 * nFine.y - nFine.z, nFine.y + 2.0 * nFine.z) * (0.045 * fineF);
  let gChop = vec2f(nChop.y + 2.0 * nChop.z, -2.0 * nChop.y + nChop.z) * (0.040 * chopF);
  let orgGrad = gFine + gChop;

  // Calm crests gently across the far Bay under the bridge while keeping mid-Bay (120-260 m) richly textured.
  let farCalm = 1.0 - 0.68 * smoothstep(2000.0, 8500.0, dist);
  let grad = (w1.xy + w2.xy + w3.xy + w4.xy + w5.xy + w6.xy + w7.xy + w8.xy + orgGrad) * farCalm;

  // Broad wind patches (~118 m, ~20 m, ~10 m) carry organic mid-Bay tone variation without creating horizontal seams.
  let wind = ((nMid.x - 0.5) * 1.15 * midF + (nFine.x - 0.5) * 0.72 * fineF + (nChop.x - 0.5) * 0.30 * chopF)
           * (1.0 - 0.55 * smoothstep(2200.0, 9000.0, dist));
  let crestRaw = wind + w1.z * 0.48 + w2.z * 0.94 + w3.z * 0.96 + w4.z * 0.92 + w5.z * 0.86 + w6.z * 0.80 + w7.z * 0.72 + w8.z * 0.58;

  // Separated crisp glints on sunlit upper wave crests: each rotated noise octave is footprint-filtered individually
  // before combining and thresholding so mid/far water never shimmers with subpixel noise.
  let chopSlope = length(w5.xy + w6.xy + w7.xy + w8.xy + orgGrad);
  let fFine = mix(0.5, nFine.x, fineF);
  let fChop = mix(0.5, nChop.x, chopF);
  let fMicro = mix(0.5, nMicro.x, microF);
  let glintFine = smoothstep(0.54, 0.72, fFine * 0.60 + fChop * 0.40) * fineF;
  let glintNear = smoothstep(0.52, 0.70, fChop * 0.55 + fMicro * 0.45) * chopF;
  let crestTip = smoothstep(0.02, 0.42, w4.z * 0.35 + w5.z * 0.50 + w6.z * 0.60 + w7.z * 0.65 + w8.z * 0.55);
  let sparkRaw = max(glintNear, glintFine * 0.90) * (0.45 + 0.55 * smoothstep(0.04, 0.22, chopSlope)) * (0.30 + 0.70 * crestTip);

  var out: StyleCWaterSurface;
  out.normal = normalize(baseN + vec3f(-grad.x, 0.0, -grad.y));
  out.crest = clamp(crestRaw * 0.72 * farCalm, -1.0, 1.0);
  out.spark = smoothstep(0.14, 0.52, sparkRaw);
  return out;
}
`
