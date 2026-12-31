// ReSTIR-DI shared WGSL structs, bitflags, initial RIS pass, and temporal reuse pass (#165, #1883).
import { NIGHT_SURFACE_WGSL, localPbrGgxWgsl } from './march-shade-wgsl.ts'

export const FLAG_HAS_HISTORY = 1 << 0
export const FLAG_ENABLE_TEMPORAL = 1 << 1
export const FLAG_ENABLE_SPATIAL = 1 << 2
export const FLAG_USE_ALIAS = 1 << 3
export const FLAG_USE_CLUSTERS = 1 << 4
export const FLAG_VIEW_NORMALS = 1 << 5
export const FLAG_SCENE_EVAL = 1 << 6
export const FLAG_LOD_DISOCC_AWARE = 1 << 7

/**
 * Reusable WGSL structs & PBR direct-illumination math matching the 64-byte `ClusterLight`
 * layout (`posRange`, `colorType`, `dirInner`, `extra`), 16-byte `Reservoir`, and energy-conserving
 * GGX + Schlick Fresnel target PDF.
 */
export const RESTIR_STRUCTS_WGSL = /* wgsl */ `
${NIGHT_SURFACE_WGSL}
${localPbrGgxWgsl('')}
const RESTIR_PI: f32 = 3.14159265359;
const RESTIR_INV_PI: f32 = 0.31830988618;
const RESTIR_INVALID_LIGHT: u32 = 0xffffffffu;
const RESTIR_PHAT_EPS: f32 = 1e-7;

struct ClusterLight {
  // xyz: anchor-relative world position (cells), w: range / radius (cells)
  posRange: vec4f,
  // rgb: linear HDR radiance, w: spotCosOuter (< -1.5 for omnidirectional point light)
  colorType: vec4f,
  // xyz: unit spot direction (world space), w: spotCosInner
  dirInner: vec4f,
  // x: sourceRadius (cells) for soft area-light penumbras, y: shadowId, z: kind, w: flags
  extra: vec4f,
}

struct ClusterCell {
  offset: u32,
  count: u32,
}

struct LightAlias {
  // Probability threshold in [0, 1] for selecting this bucket vs aliasIdx.
  prob: f32,
  // Alternate light index when uniform draw >= prob.
  aliasIdx: u32,
  // Exact discrete source sampling PDF P_i / sum(P) for light i.
  pdf: f32,
  pad: u32,
}

// Compact 16-byte (vec4<u32>) ReSTIR-DI reservoir stored per pixel in persistent storage buffers.
struct Reservoir {
  // Selected light index in [0, lightCount), or RESTIR_INVALID_LIGHT if empty.
  y: u32,
  // Bitcast f32: running RIS weight sum during resampling; finalized unbiased weight W in storage.
  wSum: u32,
  // Confidence / sample count M (clamped to M_max for temporal stability and moving lights).
  M: u32,
  // Packed flags: bit 0 = shadow visibility verified, bits [1..7] = frame tag, bits [8..31] = 24-bit light hash.
  ageFlags: u32,
}

fn restirLuma(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}

fn restirCleanWeight(w: f32) -> f32 {
  return select(0.0, w, w > 0.0 && w < 1e6);
}

fn restirCleanRgb(c: vec3f) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(65000.0), nonNeg, nonNeg <= vec3f(65000.0));
}

fn decodeSurfTagNorm(val: f32) -> u32 {
  return u32(floor(clamp(val, 0.0, 1.0) * 255.0 + 0.5));
}

// Decodes 1-based cascade LOD level (1..16 -> 0..15; 0 or >16 -> 255u untagged for backward compatibility).
fn decodeLodLevelNorm(val: f32) -> u32 {
  let raw = u32(floor(clamp(val, 0.0, 1.0) * 255.0 + 0.5));
  return select(255u, raw - 1u, raw >= 1u && raw <= 16u);
}

fn restirPackAgeFlags(visible: bool, frameTag: u32, lightHash24: u32) -> u32 {
  return select(0u, 1u, visible) | ((frameTag & 0x7fu) << 1u) | ((lightHash24 & 0x00ffffffu) << 8u);
}

fn restirUnpackVisible(ageFlags: u32) -> bool {
  return (ageFlags & 1u) != 0u;
}

fn restirUnpackFrameTag(ageFlags: u32) -> u32 {
  return (ageFlags >> 1u) & 0x7fu;
}

fn restirUnpackLightHash24(ageFlags: u32) -> u32 {
  return (ageFlags >> 8u) & 0x00ffffffu;
}

// 24-bit quantized spatial/radiometric light state hash to detect moving or modified lights. The position is hashed
// where it is in the world, not relative to the anchor (#407): anchor2 is the anchor doubled, so the half-cell
// grid is the world's and a 64-cell anchor hop changes no light's hash. Integer sums wrap the same way on every hop.
fn restirLightHash24(l: ClusterLight, anchor2: vec3u) -> u32 {
  let qPos = vec3u(vec3i(round(l.posRange.xyz * 2.0))) + anchor2;
  let qRng = i32(round(l.posRange.w));
  let qDir = vec3i(round(l.dirInner.xyz * 20.0));
  let qLum = i32(round(restirLuma(l.colorType.rgb) * 20.0));
  var h: u32 = (qPos.x * 73856093u) ^ (qPos.y * 19349663u) ^ (qPos.z * 83492791u);
  h ^= (u32(qRng) * 2654435761u) ^ (u32(qDir.x) * 2246822519u) ^ (u32(qDir.y) * 3266489917u) ^ (u32(qDir.z) * 668265263u);
  h ^= (u32(qLum) * 374761393u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  return h & 0x00ffffffu;
}

// Energy-conserving GGX + Schlick Fresnel + smooth windowed inverse-square direct illumination.
// Matches lights-cluster.ts evalClusterLightGGX identically.
fn evalRestirLightGGX(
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
  let D = a2 / max(RESTIR_PI * denomD * denomD, 1e-12);

  // Height-correlated Smith-GGX visibility (G / (4 * NdotV * NdotL))
  let visV = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
  let visL = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
  let Vis = 0.5 / max(visV + visL, 1e-7);

  // Schlick Fresnel with dielectric F0 = 0.04 + analytic multiscattering compensation
  let m = clamp(metallic, 0.0, 1.0);
  let f0 = mix(vec3f(0.04), albedo, m);
  let oneMinusVH = 1.0 - VdotH;
  let f2 = oneMinusVH * oneMinusVH;
  let F = f0 + (vec3f(1.0) - f0) * (f2 * f2 * oneMinusVH);
  let msComp = ggxMultiScatterComp(NdotV, r, f0);

  let kD = (vec3f(1.0) - F) * (1.0 - m);
  let diffuse = kD * albedo * RESTIR_INV_PI;
  let specular = (D * Vis) * F * msComp;

  let radiance = light.colorType.rgb * (att * spot);
  return (diffuse + specular) * radiance * NdotL;
}

// Scalar target PDF p_hat(x, y) = luminance(BRDF_GGX(x, y) * Li(x, y)).
fn restirTargetPdf(
  light: ClusterLight,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
) -> f32 {
  return restirLuma(evalRestirLightGGX(light, worldPos, N, V, albedo, roughness, metallic));
}

struct RestirSceneEval {
  diffuse: vec3f,
  specular: vec3f,
}

// Scene-calibrated local-light evaluator matching lights.ts / march-shade.ts evalClusteredLocalLights:
//   - lights.ts scales colorType.rgb by dHalf^2 and packs dHalf in extra.x, kind in extra.z, beam focus in extra.w.
//   - Shares evalLocalGgxBrdf + localLightAttenuation + localLightSpot + wetLightSheen with clustered lights (#1492).
//   - Returns albedo-demodulated diffuse irradiance (.diffuse) and full RGB specular+wet streak (.specular) so
//     colored taillight, emergency-light, and neon reflections keep full chromaticity on dark wet asphalt.
fn evalRestirLightScene(
  light: ClusterLight,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  wetSurface: f32,
  wetness: f32,
) -> RestirSceneEval {
  let toL = light.posRange.xyz - worldPos;
  let d2 = dot(toL, toL);
  let radius = max(light.posRange.w, 1e-4);
  let r2 = radius * radius;
  if (d2 <= 1e-6 || d2 >= r2) { return RestirSceneEval(vec3f(0.0), vec3f(0.0)); }

  let invD = inverseSqrt(d2);
  let L = toL * invD;
  let spot = localLightSpot(L, light.dirInner.xyz, light.colorType.w, light.dirInner.w, light.extra.w);
  if (spot <= 0.0) { return RestirSceneEval(vec3f(0.0), vec3f(0.0)); }

  let att = localLightAttenuation(d2, r2, light.extra.x);
  if (att <= 0.0) { return RestirSceneEval(vec3f(0.0), vec3f(0.0)); }

  let brdf = evalLocalGgxBrdf(N, V, L, albedo, roughness, metallic, 0.0);
  if (dot(brdf.diffFactor + brdf.specFactor, vec3f(1.0)) <= 0.0) {
    return RestirSceneEval(vec3f(0.0), vec3f(0.0));
  }

  let rad = light.colorType.rgb * (att * spot);
  let diffuseIrr = rad * brdf.diffFactor;

  let specBoost = localLightSpecBoost(light.extra.w);
  var specRgb = rad * (brdf.specFactor * specBoost);
  let wet = wetness * wetSurface;
  if (wet > 0.02 && dot(N, L) > 0.0) {
    let rd = -V;
    let back = reflect(rd, vec3f(0.0, 1.0, 0.0));
    let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
    specRgb += rad * (wetLightSheen(back, side, L, brdf.ndh, wet) * wetLightSpecScale(light.extra.w));
  }
  return RestirSceneEval(diffuseIrr, specRgb);
}

fn restirTargetPdfMode(
  light: ClusterLight,
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  wetSurface: f32,
  wetness: f32,
  isScene: bool,
) -> f32 {
  if (isScene) {
    let ev = evalRestirLightScene(light, worldPos, N, V, albedo, roughness, metallic, wetSurface, wetness);
    return restirLuma(ev.diffuse * albedo) * 0.55 + restirLuma(ev.specular);
  }
  return restirTargetPdf(light, worldPos, N, V, albedo, roughness, metallic);
}

fn restirSourceRadius(light: ClusterLight, isScene: bool) -> f32 {
  if (!isScene) { return max(light.extra.x, 0.0); }
  // Scene mode stores dHalf in extra.x and light kind in extra.z (0=car, 1=street, 2=extra).
  if (light.extra.z < 0.5) { return 0.6; }
  if (light.extra.z < 1.5) { return 2.0; }
  return 1.2;
}
`

export const DEFAULT_OCCLUSION_WGSL = /* wgsl */ `
fn traceShadowRay(origin: vec3f, dir: vec3f, maxDist: f32) -> f32 {
  let _unused = origin.x + dir.x + maxDist;
  return select(1.0, 1.0, _unused >= -1e30);
}
`

export const COMMON_COMPUTE_WGSL = /* wgsl */ `
${RESTIR_STRUCTS_WGSL}

struct RestirParams {
  // 0: current anchor-relative eye.xyz (cells), w: tanHalf
  eyeTanHalf: vec4f,
  // 1: current unit forward.xyz, w: aspect
  fwdAspect: vec4f,
  // 2: current unit right.xyz, w: perspective near (cells)
  rightNear: vec4f,
  // 3: current unit up.xyz, w: perspective far (cells)
  upFar: vec4f,
  // 4: previous anchor-relative eye.xyz (cells), w: prevTanHalf
  prevEyeTanHalf: vec4f,
  // 5: previous unit forward.xyz, w: prevAspect
  prevFwdAspect: vec4f,
  // 6: previous unit right.xyz, w: prevNear
  prevRightNear: vec4f,
  // 7: previous unit up.xyz, w: prevFar
  prevUpFar: vec4f,
  // 8: xy = renderSize (f32), zw = 1 / renderSize
  renderInfo: vec4f,
  // 9: xy = prevRenderSize (f32), zw = 1 / prevRenderSize
  prevRenderInfo: vec4f,
  // 10: xy = current jitter (render px), zw = previous jitter (render px)
  jitterInfo: vec4f,
  // 11: x = shadowBias (cells), y = spatialRadius (px), z = clusterZNear, w = clusterZFar
  tuning: vec4f,
  // 12: x = clusterZScale, y = wetness, z = scene denoise history alpha (dt-normalized), w = pad
  clusterFloat: vec4f,
  // 13: x = capW, y = capH, z = renderW, w = renderH
  sizeU: vec4u,
  // 14: x = prevRenderW, y = prevRenderH, z = lightCount, w = frameIndex
  frameU: vec4u,
  // 15: x = initialCandidates, y = maxTemporalM, z = spatialNeighbors, w = flags
  configU: vec4u,
  // 16: x = clusterX, y = clusterY, z = clusterZ, w = clusterIndexPoolCap
  clusterU: vec4u,
  // 17: xyz = the anchor doubled (whole cells, wrapped to u32), for light hashes in world space; w = active editRegionCount (0..4)
  anchor2: vec4u,
  // 18..21: active destruction / world-edit spheres (anchor-relative xyz, w = radius in cells) for Frame-0 history invalidation (#1768)
  editRegions: array<vec4f, 4>,
}

fn restirPointInEdit(p: vec3f) -> bool {
  let n = min(params.anchor2.w, 4u);
  for (var i = 0u; i < n; i++) {
    let eb = params.editRegions[i];
    let d = p - eb.xyz;
    let r = eb.w + 8.0;
    if (dot(d, d) <= r * r) { return true; }
  }
  return false;
}

fn restirSegmentHitsEdit(p0: vec3f, p1: vec3f) -> bool {
  let n = min(params.anchor2.w, 4u);
  if (n == 0u) { return false; }
  let seg = p1 - p0;
  let segLen2 = max(dot(seg, seg), 1e-6);
  for (var i = 0u; i < n; i++) {
    let eb = params.editRegions[i];
    let t = clamp(dot(eb.xyz - p0, seg) / segLen2, 0.0, 1.0);
    let closest = p0 + seg * t;
    let d = closest - eb.xyz;
    let r = eb.w + 4.0;
    if (dot(d, d) <= r * r) { return true; }
  }
  return false;
}

// LOD-consistent depth tolerance (Wang et al. SIGGRAPH 2026): relaxes by coarse voxel size only across adjacent |dLOD| == 1 transitions.
fn restirSameDepthLod(prevZ: f32, expectedPrevZ: f32, maxLod: u32, isLodTransition: bool) -> bool {
  if (prevZ <= 0.0 || expectedPrevZ <= 0.0) { return false; }
  let baseTol = 0.05 * expectedPrevZ;
  if (!isLodTransition) { return abs(expectedPrevZ - prevZ) < baseTol; }
  let lodCells = f32(1u << min(maxLod, 6u));
  let lodTol = max(baseTol, lodCells * 1.5);
  return abs(expectedPrevZ - prevZ) < lodTol;
}

fn pcgInit(px: vec2u, frameIdx: u32, stageTag: u32) -> u32 {
  var s = px.x * 1664525u + px.y * 1013904223u + frameIdx * 374761393u + stageTag * 668265263u;
  s = (s ^ (s >> 15u)) * 2246822519u;
  s = (s ^ (s >> 13u)) * 3266489917u;
  return s ^ (s >> 16u);
}

fn pcgNext(state: ptr<function, u32>) -> u32 {
  let prev = *state;
  *state = prev * 747796405u + 2891336453u;
  let word = ((prev >> ((prev >> 28u) + 4u)) ^ prev) * 277803737u;
  return (word >> 22u) ^ word;
}

fn randF32(state: ptr<function, u32>) -> f32 {
  return f32(pcgNext(state) >> 8u) * (1.0 / 16777216.0);
}

fn ignBlueNoise(coord: vec2f, frameIdx: u32) -> f32 {
  let jittered = coord + vec2f(f32(frameIdx & 63u) * 5.588238, f32(frameIdx & 63u) * 3.178234);
  return fract(52.9829189 * fract(dot(jittered, vec2f(0.06711056, 0.00583715))));
}

fn linearizeDepth(d: f32, zNear: f32, zFar: f32) -> f32 {
  if (d <= 0.0) { return zFar; }
  return min(zNear / d, zFar);
}

fn reconstructWorldPos(
  uv: vec2f,
  linearZ: f32,
  eye: vec3f,
  fwd: vec3f,
  right: vec3f,
  up: vec3f,
  tanHalf: f32,
  aspect: f32,
) -> vec3f {
  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  return eye
    + fwd * linearZ
    + right * (ndcX * linearZ * tanHalf * aspect)
    + up * (ndcY * linearZ * tanHalf);
}

// The depth this pixel's surface had in the previous camera (#1681), against which a history sample's own depth is
// checked by both the reservoirs' temporal reuse and the scene denoiser. A still surface keeps its world position, so
// its depth last frame is its distance along last frame's forward axis: a wall 11 m away last frame that is 10 m away
// now. A pixel whose motion (prevUV, from its jittered UV) disagrees with that reprojection by more than a
// pixel is a moving body, a car or a figure: where it was is not known here, so its current depth stands in for it.
// 0 when the surface was behind the previous camera.
fn restirExpectedPrevZ(curWorldPos: vec3f, curZ: f32, prevUV: vec2f) -> f32 {
  let rel = curWorldPos - params.prevEyeTanHalf.xyz;
  let z = dot(rel, params.prevFwdAspect.xyz);
  if (z <= 1e-4) { return 0.0; }
  let ndcX = dot(rel, params.prevRightNear.xyz) / (z * params.prevEyeTanHalf.w * params.prevFwdAspect.w);
  let ndcY = dot(rel, params.prevUpFar.xyz) / (z * params.prevEyeTanHalf.w);
  let apart = abs(vec2f(ndcX * 0.5 + 0.5, 0.5 - ndcY * 0.5) - prevUV) * params.prevRenderInfo.xy;
  return select(curZ, z, max(apart.x, apart.y) <= 1.0);
}

// Whether a history sample at linear depth prevZ is the surface expected there (5 % of its distance).
fn restirSameDepth(prevZ: f32, expectedPrevZ: f32) -> bool {
  return prevZ > 0.0 && expectedPrevZ > 0.0 && abs(expectedPrevZ - prevZ) < 0.05 * expectedPrevZ;
}

// Traces 1 shadow visibility ray from worldPos + N * bias toward light. When light.extra.x
// (sourceRadius) > 0, jitters the target point over a 128-point golden-angle Vogel disk keyed by
// the 7-bit sampleId stored in Reservoir.ageFlags so spatial reuse validates the exact same
// area-light point (unbiased soft penumbras with zero p^2 darkening and zero wall bleed).
fn traceLightVisibility(
  worldPos: vec3f,
  N: vec3f,
  light: ClusterLight,
  shadowBias: f32,
  sampleId: u32,
  isScene: bool,
) -> f32 {
  if (isScene && light.extra.y < -0.5) {
    // Honor explicitly unshadowed scene lights (shadow = 0.0 -> shadowId = -1: car headlights & taillights)
    // so low-mounted beams glide smoothly across SF's 10 cm sloped street voxel steps, while preserving default
    // shadowId = 0 shadow casting for street lamps and standalone ReSTIR tests (#262).
    return 1.0;
  }
  let origin = worldPos + N * shadowBias;
  let toCenter = light.posRange.xyz - origin;
  let centerDist = length(toCenter);
  if (centerDist <= shadowBias * 0.5) {
    return 1.0;
  }
  var targetPos = light.posRange.xyz;
  let sourceRadius = restirSourceRadius(light, isScene);
  if (sourceRadius > 1e-4 && centerDist > sourceRadius * 1.05) {
    let dirC = toCenter / centerDist;
    let refUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(dirC.y) > 0.9);
    let tang = normalize(cross(refUp, dirC));
    let bitang = cross(dirC, tang);
    let sid = f32(sampleId & 0x7fu);
    let rDisk = sourceRadius * sqrt((sid + 0.5) * (1.0 / 128.0));
    let phi = sid * 2.399963229728653;
    let diskOff = (tang * cos(phi) + bitang * sin(phi)) * rDisk;
    let candTarget = light.posRange.xyz + diskOff;
    if (dot(candTarget - origin, N) > 0.0) {
      targetPos = candTarget;
    } else if (dot(light.posRange.xyz - diskOff - origin, N) > 0.0) {
      targetPos = light.posRange.xyz - diskOff;
    }
  }
  let toTarget = targetPos - origin;
  let dist = length(toTarget);
  let startNudge = select(0.0, 1.4, isScene);
  let endPullback = select(max(shadowBias * 0.5, 0.02), max(shadowBias * 0.5, 6.5), isScene);
  let maxDist = dist - endPullback - startNudge;
  if (maxDist <= 1e-4) {
    return 1.0;
  }
  let dir = toTarget / dist;
  return clamp(traceShadowRay(origin + dir * startNudge, dir, maxDist), 0.0, 1.0);
}
`

export function buildRisInitialWgsl(occlusionWgsl: string): string {
  return /* wgsl */ `
${COMMON_COMPUTE_WGSL}
${occlusionWgsl}

@group(0) @binding(0) var<uniform> params: RestirParams;
@group(0) @binding(1) var<storage, read> lights: array<ClusterLight>;
@group(0) @binding(2) var<storage, read> clusterGrid: array<ClusterCell>;
@group(0) @binding(3) var<storage, read> clusterIndices: array<u32>;
@group(0) @binding(4) var<storage, read> lightAlias: array<LightAlias>;
@group(0) @binding(5) var depthTex: texture_2d<f32>;
@group(0) @binding(6) var normalTex: texture_2d<f32>;
@group(0) @binding(7) var albedoTex: texture_2d<f32>;
@group(0) @binding(8) var materialTex: texture_2d<f32>;
@group(0) @binding(9) var<storage, read_write> reservoirOut: array<Reservoir>;
@group(0) @binding(10) var geomOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(11) var surfTagOut: texture_storage_2d<rgba8unorm, write>;

fn depthToClusterZ(linearZ: f32) -> u32 {
  let zNear = params.tuning.z;
  let zFar = params.tuning.w;
  if (linearZ <= zNear) { return 0u; }
  if (linearZ >= zFar) { return params.clusterU.z - 1u; }
  let slice = floor(log(linearZ / zNear) * params.clusterFloat.x);
  return u32(clamp(slice, 0.0, f32(params.clusterU.z - 1u)));
}

@compute @workgroup_size(8, 8, 1)
fn cs_ris_initial(@builtin(global_invocation_id) gid: vec3u) {
  let renderW = params.sizeU.z;
  let renderH = params.sizeU.w;
  if (gid.x >= renderW || gid.y >= renderH) { return; }

  let px = vec2i(i32(gid.x), i32(gid.y));
  let idx = gid.y * params.sizeU.x + gid.x;

  let rawDepth = textureLoad(depthTex, px, 0).x;
  if (rawDepth <= 1e-7) {
    textureStore(geomOut, px, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(surfTagOut, px, vec4f(0.0));
    reservoirOut[idx] = Reservoir(RESTIR_INVALID_LIGHT, bitcast<u32>(0.0), 0u, 0u);
    return;
  }

  let zNear = params.rightNear.w;
  let zFar = params.upFar.w;
  let linearZ = linearizeDepth(rawDepth, zNear, zFar);
  let uv = (vec2f(f32(gid.x) + 0.5, f32(gid.y) + 0.5) + params.jitterInfo.xy) * params.renderInfo.zw;

  let worldPos = reconstructWorldPos(
    uv,
    linearZ,
    params.eyeTanHalf.xyz,
    params.fwdAspect.xyz,
    params.rightNear.xyz,
    params.upFar.xyz,
    params.eyeTanHalf.w,
    params.fwdAspect.w,
  );

  let rawN = textureLoad(normalTex, px, 0).xyz;
  let nLen = length(rawN);
  if (nLen <= 1e-4) {
    textureStore(geomOut, px, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(surfTagOut, px, vec4f(0.0));
    reservoirOut[idx] = Reservoir(RESTIR_INVALID_LIGHT, bitcast<u32>(0.0), 0u, 0u);
    return;
  }
  var N = rawN / nLen;
  if ((params.configU.w & ${FLAG_VIEW_NORMALS}u) != 0u) {
    // View space (+X right, +Y up, +Z forward) -> world space.
    N = normalize(
      params.rightNear.xyz * N.x
      + params.upFar.xyz * N.y
      + params.fwdAspect.xyz * N.z
    );
  }

  // Persist reconstructed (worldNormal, linearDepth) and (planeTag, lodCode) for Pass 2 & Pass 3 validation.
  textureStore(geomOut, px, vec4f(N, linearZ));
  let matLim = max(vec2i(textureDimensions(materialTex, 0)) - vec2i(1), vec2i(0));
  let mat = textureLoad(materialTex, min(px, matLim), 0);
  let albLimInit = max(vec2i(textureDimensions(albedoTex, 0)) - vec2i(1), vec2i(0));
  let albRawInit = textureLoad(albedoTex, min(px, albLimInit), 0);
  textureStore(surfTagOut, px, vec4f(mat.a, albRawInit.a, 0.0, 1.0));

  let lightCount = params.frameU.z;
  if (lightCount == 0u) {
    reservoirOut[idx] = Reservoir(RESTIR_INVALID_LIGHT, bitcast<u32>(0.0), 1u, 0u);
    return;
  }

  let isScene = (params.configU.w & ${FLAG_SCENE_EVAL}u) != 0u;
  let wetness = params.clusterFloat.y;
  let V = normalize(params.eyeTanHalf.xyz - worldPos);
  let albLim = max(vec2i(textureDimensions(albedoTex, 0)) - vec2i(1), vec2i(0));
  let sampledAlb = textureLoad(albedoTex, min(px, albLim), 0).rgb;
  let albedo = select(max(sampledAlb, vec3f(0.0)), max(sampledAlb, vec3f(0.04)), isScene);
  let roughness = clamp(mat.r, 0.045, 1.0);
  let metallic = clamp(mat.g, 0.0, 1.0);
  let wetSurface = clamp(mat.b, 0.0, 1.0);

  let frameIdx = params.frameU.w;
  var rng = pcgInit(gid.xy, frameIdx, 1u);

  let mCandidates = max(params.configU.x, 1u);
  let useClusters = (params.configU.w & ${FLAG_USE_CLUSTERS}u) != 0u;
  let useAlias = (params.configU.w & ${FLAG_USE_ALIAS}u) != 0u;

  var selectedY: u32 = RESTIR_INVALID_LIGHT;
  var selectedPHat: f32 = 0.0;
  var wSum: f32 = 0.0;
  var normDivisor: f32 = f32(mCandidates);

  if (useClusters) {
    let cx = u32(clamp(floor(uv.x * f32(params.clusterU.x)), 0.0, f32(params.clusterU.x - 1u)));
    let cy = u32(clamp(floor(uv.y * f32(params.clusterU.y)), 0.0, f32(params.clusterU.y - 1u)));
    let cz = depthToClusterZ(linearZ);
    let cIdx = (cz * params.clusterU.y + cy) * params.clusterU.x + cx;
    let cell = clusterGrid[cIdx];
    let safeCount = min(cell.count, params.clusterU.w - min(cell.offset, params.clusterU.w));
    if (safeCount > 0u) {
      if (safeCount <= mCandidates) {
        // Exhaustive cluster RIS: evaluate every overlapping light once with exact weight.
        normDivisor = 1.0;
        for (var i = 0u; i < safeCount; i++) {
          let candIdx = clusterIndices[cell.offset + i];
          if (candIdx >= lightCount) { continue; }
          let pHat = restirTargetPdfMode(lights[candIdx], worldPos, N, V, albedo, roughness, metallic, wetSurface, wetness, isScene);
          if (pHat > RESTIR_PHAT_EPS) {
            wSum += pHat;
            if (randF32(&rng) * wSum < pHat) {
              selectedY = candIdx;
              selectedPHat = pHat;
            }
          }
        }
      } else {
        let invClusterPdf = f32(safeCount);
        for (var k = 0u; k < mCandidates; k++) {
          let slot = min(u32(randF32(&rng) * f32(safeCount)), safeCount - 1u);
          let candIdx = clusterIndices[cell.offset + slot];
          if (candIdx >= lightCount) { continue; }
          let pHat = restirTargetPdfMode(lights[candIdx], worldPos, N, V, albedo, roughness, metallic, wetSurface, wetness, isScene);
          let w = pHat * invClusterPdf;
          if (w > 0.0) {
            wSum += w;
            if (randF32(&rng) * wSum < w) {
              selectedY = candIdx;
              selectedPHat = pHat;
            }
          }
        }
      }
    }
  } else {
    let fCount = f32(lightCount);
    for (var k = 0u; k < mCandidates; k++) {
      var candIdx: u32 = 0u;
      var srcPdf: f32 = 1.0 / fCount;
      if (useAlias) {
        let uScaled = randF32(&rng) * fCount;
        let bucket = min(u32(uScaled), lightCount - 1u);
        let frac = uScaled - f32(bucket);
        let entry = lightAlias[bucket];
        candIdx = select(entry.aliasIdx, bucket, frac < entry.prob);
        candIdx = min(candIdx, lightCount - 1u);
        srcPdf = lightAlias[candIdx].pdf;
      } else {
        candIdx = min(u32(randF32(&rng) * fCount), lightCount - 1u);
      }
      if (srcPdf <= 1e-12) { continue; }
      let pHat = restirTargetPdfMode(lights[candIdx], worldPos, N, V, albedo, roughness, metallic, wetSurface, wetness, isScene);
      let w = pHat / srcPdf;
      if (w > 0.0) {
        wSum += w;
        if (randF32(&rng) * wSum < w) {
          selectedY = candIdx;
          selectedPHat = pHat;
        }
      }
    }
  }

  var W: f32 = 0.0;
  var visOk: bool = false;
  var lightHash: u32 = 0u;
  // Blue-noise + frame stratified 7-bit Vogel disk sample ID packed into ageFlags bits [1..7].
  let sampleId = (frameIdx + u32(ignBlueNoise(vec2f(f32(gid.x), f32(gid.y)), frameIdx) * 128.0)) & 0x7fu;
  if (selectedY != RESTIR_INVALID_LIGHT && selectedPHat > RESTIR_PHAT_EPS) {
    let winLight = lights[selectedY];
    lightHash = restirLightHash24(winLight, params.anchor2.xyz);
    W = restirCleanWeight(wSum / (normDivisor * selectedPHat));
    if (W > 0.0) {
      // Trace 1 shadow visibility ray toward the winning light (supporting soft penumbra disk jitter).
      let vis = traceLightVisibility(worldPos, N, winLight, params.tuning.x, sampleId, isScene);
      if (vis <= 0.001) {
        W = 0.0;
        visOk = false;
      } else {
        W = restirCleanWeight(W * vis);
        visOk = true;
      }
    }
  }

  // Keep M = 1u even when occluded (W = 0) so temporal/spatial MIS remains strictly unbiased!
  let ageFlags = restirPackAgeFlags(visOk, sampleId, lightHash);
  reservoirOut[idx] = Reservoir(selectedY, bitcast<u32>(W), 1u, ageFlags);
}
`
}

export function buildTemporalReuseWgsl(occlusionWgsl: string): string {
  return /* wgsl */ `
${COMMON_COMPUTE_WGSL}
${occlusionWgsl}

@group(0) @binding(0) var<uniform> params: RestirParams;
@group(0) @binding(1) var<storage, read> lights: array<ClusterLight>;
@group(0) @binding(2) var<storage, read> reservoirInitial: array<Reservoir>;
@group(0) @binding(3) var<storage, read> reservoirPrev: array<Reservoir>;
@group(0) @binding(4) var<storage, read_write> reservoirOut: array<Reservoir>;
@group(0) @binding(5) var geomCurrTex: texture_2d<f32>;
@group(0) @binding(6) var geomPrevTex: texture_2d<f32>;
@group(0) @binding(7) var velTex: texture_2d<f32>;
@group(0) @binding(8) var albedoTex: texture_2d<f32>;
@group(0) @binding(9) var materialTex: texture_2d<f32>;
@group(0) @binding(10) var tagCurrTex: texture_2d<f32>;
@group(0) @binding(11) var tagPrevTex: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_temporal_reuse(@builtin(global_invocation_id) gid: vec3u) {
  let renderW = params.sizeU.z;
  let renderH = params.sizeU.w;
  if (gid.x >= renderW || gid.y >= renderH) { return; }

  let px = vec2i(i32(gid.x), i32(gid.y));
  let idx = gid.y * params.sizeU.x + gid.x;
  let rCur = reservoirInitial[idx];

  let flags = params.configU.w;
  let hasHistory = (flags & ${FLAG_HAS_HISTORY}u) != 0u;
  let enableTemporal = (flags & ${FLAG_ENABLE_TEMPORAL}u) != 0u;
  let lodAware = (flags & ${FLAG_LOD_DISOCC_AWARE}u) != 0u;
  let lightCount = params.frameU.z;
  let disoccFlag = select(0u, 0x40000000u, lodAware);

  if (!hasHistory || !enableTemporal || lightCount == 0u || rCur.M == 0u) {
    reservoirOut[idx] = rCur;
    return;
  }

  let geomCur = textureLoad(geomCurrTex, px, 0);
  let curZ = geomCur.w;
  if (curZ <= 0.0) {
    reservoirOut[idx] = rCur;
    return;
  }
  let curN = geomCur.xyz;

  // Motion vector sign convention (matching taa.ts): prevUV = curUV + vel.
  let curUV = (vec2f(f32(gid.x) + 0.5, f32(gid.y) + 0.5)) * params.renderInfo.zw;
  let vel = textureLoad(velTex, px, 0).rg;
  if (abs(vel.x) >= 1.99 && abs(vel.y) >= 1.99) {
    // Explicit disocclusion sentinel (moving dynamic overlay / falling slab edge): reject history cleanly.
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag | 0x80000000u, rCur.ageFlags);
    return;
  }
  let prevUV = curUV + vel;
  if (prevUV.x < 0.0 || prevUV.x >= 1.0 || prevUV.y < 0.0 || prevUV.y >= 1.0) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
    return;
  }

  let prevRenderW = params.frameU.x;
  let prevRenderH = params.frameU.y;
  let prevPx = clamp(
    vec2i(floor(prevUV * params.prevRenderInfo.xy)),
    vec2i(0, 0),
    vec2i(i32(prevRenderW) - 1, i32(prevRenderH) - 1),
  );
  let geomPrev = textureLoad(geomPrevTex, prevPx, 0);
  let prevZ = geomPrev.w;
  let prevN = geomPrev.xyz;
  let tagCurRaw = textureLoad(tagCurrTex, px, 0);
  let tagPrevRaw = textureLoad(tagPrevTex, prevPx, 0);
  let curTag = decodeSurfTagNorm(tagCurRaw.r);
  let prevTag = decodeSurfTagNorm(tagPrevRaw.r);
  let curLod = decodeLodLevelNorm(tagCurRaw.g);
  let prevLod = decodeLodLevelNorm(tagPrevRaw.g);
  let lodTagged = curLod < 16u && prevLod < 16u;
  let lodDiff = select(0u, u32(abs(i32(curLod) - i32(prevLod))), lodTagged);
  let isAdjLodTransition = lodAware && lodTagged && lodDiff == 1u;

  if (lodAware && lodTagged && lodDiff >= 2u) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
    return;
  }
  if (!isAdjLodTransition && curTag > 0u && prevTag > 0u && curTag != prevTag) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
    return;
  }

  let curJitterUV = (vec2f(f32(gid.x) + 0.5, f32(gid.y) + 0.5) + params.jitterInfo.xy) * params.renderInfo.zw;
  let curWorldPos = reconstructWorldPos(
    curJitterUV,
    curZ,
    params.eyeTanHalf.xyz,
    params.fwdAspect.xyz,
    params.rightNear.xyz,
    params.upFar.xyz,
    params.eyeTanHalf.w,
    params.fwdAspect.w,
  );

  // Destruction / world-edit spatial disocclusion guard (#1768): under a still camera (vel == 0),
  // a freshly breached or stamped surface must immediately drop stale temporal history on Frame 0.
  if (lodAware && restirPointInEdit(curWorldPos)) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag | 0x80000000u, rCur.ageFlags);
    return;
  }

  // Compare previous buffer depth against the current surface point projected into the previous camera,
  // with LOD-consistent depth/normal relaxation only across verified |dLOD| == 1 cascade boundaries.
  let expectedPrevZ = restirExpectedPrevZ(curWorldPos, curZ, curJitterUV + vel);
  let minNdot = select(0.90, 0.96, isAdjLodTransition);
  let maxLod = max(curLod, prevLod);
  if (!restirSameDepthLod(prevZ, expectedPrevZ, maxLod, isAdjLodTransition) || dot(curN, prevN) <= minNdot) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
    return;
  }

  let prevIdx = u32(prevPx.y) * params.sizeU.x + u32(prevPx.x);
  let rPrev = reservoirPrev[prevIdx];
  if (rPrev.M == 0u) {
    reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
    return;
  }

  let curV = normalize(params.eyeTanHalf.xyz - curWorldPos);
  let prevJitterUV = (vec2f(f32(prevPx.x) + 0.5, f32(prevPx.y) + 0.5) + params.jitterInfo.zw) * params.prevRenderInfo.zw;
  let prevWorldPos = reconstructWorldPos(
    prevJitterUV,
    prevZ,
    params.prevEyeTanHalf.xyz,
    params.prevFwdAspect.xyz,
    params.prevRightNear.xyz,
    params.prevUpFar.xyz,
    params.prevEyeTanHalf.w,
    params.prevFwdAspect.w,
  );
  let prevV = normalize(params.prevEyeTanHalf.xyz - prevWorldPos);

  let isScene = (flags & ${FLAG_SCENE_EVAL}u) != 0u;
  let wetness = params.clusterFloat.y;
  let albLim = max(vec2i(textureDimensions(albedoTex, 0)) - vec2i(1), vec2i(0));
  let sampledAlb = textureLoad(albedoTex, min(px, albLim), 0).rgb;
  let albedo = select(max(sampledAlb, vec3f(0.0)), max(sampledAlb, vec3f(0.04)), isScene);
  let matLim = max(vec2i(textureDimensions(materialTex, 0)) - vec2i(1), vec2i(0));
  let mat = textureLoad(materialTex, min(px, matLim), 0);
  let roughness = clamp(mat.r, 0.045, 1.0);
  let metallic = clamp(mat.g, 0.0, 1.0);
  let wetSurface = clamp(mat.b, 0.0, 1.0);

  let maxM = max(params.configU.y, 1u);
  let frameIdx = params.frameU.w;
  var rng = pcgInit(gid.xy, frameIdx, 2u);

  var prevY = rPrev.y;
  var prevW = restirCleanWeight(bitcast<f32>(rPrev.wSum));
  let lodMMax = select(maxM, max(2u, maxM >> 2u), isAdjLodTransition);
  var prevM = min(rPrev.M & 0x3fffffffu, lodMMax);
  var prevVis = restirUnpackVisible(rPrev.ageFlags);
  var prevSampleId = restirUnpackFrameTag(rPrev.ageFlags);
  var prevLightHash = restirUnpackLightHash24(rPrev.ageFlags);
  var visInvalidated: bool = false;

  // Detect moving or altered lights via the 24-bit light hash packed into ageFlags,
  // OR a destruction/edit region intersecting the shadow ray from curWorldPos to prevY (#1768).
  if (prevY != RESTIR_INVALID_LIGHT) {
    if (prevY >= lightCount) {
      reservoirOut[idx] = Reservoir(rCur.y, rCur.wSum, (rCur.M & 0x3fffffffu) | disoccFlag, rCur.ageFlags);
      return;
    }
    let curHash = restirLightHash24(lights[prevY], params.anchor2.xyz);
    if (curHash != prevLightHash) {
      prevLightHash = curHash;
      prevW = 0.0;
      prevM = 0u;
      prevVis = false;
    } else if (lodAware && restirSegmentHitsEdit(curWorldPos, lights[prevY].posRange.xyz)) {
      // Sightline to previous light crossed a freshly breached/collapsed wall: drop stale occluded/lit confidence on Frame 0!
      prevW = 0.0;
      prevM = 0u;
      prevVis = false;
      visInvalidated = true;
    }
  }

  let curY = rCur.y;
  let curW = restirCleanWeight(bitcast<f32>(rCur.wSum));
  let curM = max(rCur.M & 0x3fffffffu, 1u);
  // Confirmed visibility recovery: the same light was occluded last frame (!prevVis, prevW == 0)
  // and is now directly visible in rCur (curW > 0). Drop stale occluded confidence prevM so the
  // reopened light recovers immediately instead of taking 1/(1 + prevM) on the first frame (#1492).
  if (curY != RESTIR_INVALID_LIGHT && curY == prevY && curW > 0.0 && !prevVis && prevW <= 0.0) {
    prevM = 0u;
    visInvalidated = true;
  }

  // Temporal visibility re-validation ahead of MIS merge (#1492): verify the previous-frame candidate
  // at the current world position before adding its weight/confidence into the 2-domain MIS sum so a
  // newly occluded light A never inflates or zeroes a verified current-frame light B.
  if (prevY != RESTIR_INVALID_LIGHT && prevY < lightCount && prevW > 0.0) {
    let lPrevVis = lights[prevY];
    let hasArea = restirSourceRadius(lPrevVis, isScene) > 1e-4;
    let curVerifiedSame = restirUnpackVisible(rCur.ageFlags)
      && prevY == curY
      && (!hasArea || prevSampleId == restirUnpackFrameTag(rCur.ageFlags));
    if (!curVerifiedSame) {
      let vis = traceLightVisibility(curWorldPos, curN, lPrevVis, params.tuning.x, prevSampleId, isScene);
      if (vis <= 0.001) {
        prevW = 0.0;
        prevM = 0u;
        prevVis = false;
        visInvalidated = true;
      } else {
        prevW = restirCleanWeight(prevW * vis);
        prevVis = true;
      }
    }
  }

  let cCur = f32(curM);
  let cPrev = f32(prevM);

  // Exact unbiased 2-domain Talbot / Pairwise MIS combination:
  //   m_cur(y)  = (c_cur * p_cur(y))  / (c_cur * p_cur(y)  + c_prev * p_prev(y))
  //   m_prev(y) = (c_prev * p_prev(y)) / (c_cur * p_cur(y) + c_prev * p_prev(y))
  var wSum: f32 = 0.0;
  var outY: u32 = RESTIR_INVALID_LIGHT;
  var outPHat: f32 = 0.0;
  var outVis: bool = false;
  var outSampleId: u32 = restirUnpackFrameTag(rCur.ageFlags);
  var outHash: u32 = 0u;

  if (curY != RESTIR_INVALID_LIGHT && curY < lightCount && curW > 0.0) {
    let lCur = lights[curY];
    let pCurAtCur = restirTargetPdfMode(lCur, curWorldPos, curN, curV, albedo, roughness, metallic, wetSurface, wetness, isScene);
    let pCurAtPrev = restirTargetPdfMode(lCur, prevWorldPos, prevN, prevV, albedo, roughness, metallic, wetSurface, wetness, isScene);
    let denom = cCur * pCurAtCur + cPrev * pCurAtPrev;
    if (pCurAtCur > RESTIR_PHAT_EPS && denom > 1e-12) {
      let misCur = (cCur * pCurAtCur) / denom;
      let wCur = misCur * pCurAtCur * curW;
      if (wCur > 0.0) {
        wSum += wCur;
        outY = curY;
        outPHat = pCurAtCur;
        outVis = restirUnpackVisible(rCur.ageFlags);
        outSampleId = restirUnpackFrameTag(rCur.ageFlags);
        outHash = restirUnpackLightHash24(rCur.ageFlags);
      }
    }
  } else if (curY != RESTIR_INVALID_LIGHT && curY < lightCount) {
    // Preserve light index & hash even when occluded so future frames can detect light motion.
    outY = curY;
    outSampleId = restirUnpackFrameTag(rCur.ageFlags);
    outHash = restirUnpackLightHash24(rCur.ageFlags);
  }

  if (prevY != RESTIR_INVALID_LIGHT && prevY < lightCount && prevW > 0.0) {
    let lPrev = lights[prevY];
    let pPrevAtCur = restirTargetPdfMode(lPrev, curWorldPos, curN, curV, albedo, roughness, metallic, wetSurface, wetness, isScene);
    let pPrevAtPrev = restirTargetPdfMode(lPrev, prevWorldPos, prevN, prevV, albedo, roughness, metallic, wetSurface, wetness, isScene);
    let denom = cCur * pPrevAtCur + cPrev * pPrevAtPrev;
    if (pPrevAtCur > RESTIR_PHAT_EPS && denom > 1e-12) {
      let misPrev = (cPrev * pPrevAtPrev) / denom;
      let wPrev = misPrev * pPrevAtCur * prevW;
      if (wPrev > 0.0) {
        wSum += wPrev;
        if (randF32(&rng) * wSum < wPrev) {
          outY = prevY;
          outPHat = pPrevAtCur;
          outVis = prevVis;
          outSampleId = prevSampleId;
          outHash = prevLightHash;
        }
      }
    }
  } else if (outY == RESTIR_INVALID_LIGHT && prevY != RESTIR_INVALID_LIGHT && prevY < lightCount) {
    outY = prevY;
    outSampleId = prevSampleId;
    outHash = prevLightHash;
  }

  var outW: f32 = 0.0;
  if (outY != RESTIR_INVALID_LIGHT && outPHat > RESTIR_PHAT_EPS && wSum > 0.0) {
    outW = restirCleanWeight(wSum / outPHat);
  }

  let outM = min(curM + prevM, maxM);
  let packedM = outM | select(0u, 0x80000000u, visInvalidated);
  let outFlags = restirPackAgeFlags(outVis && outW > 0.0, outSampleId, outHash);
  reservoirOut[idx] = Reservoir(outY, bitcast<u32>(outW), packedM, outFlags);
}
`
}
