// How other passes read the GI clipmap: bindings and the diffuse/specular sampling WGSL (#1603: split from gi.ts).
/**
 * Generates standard WGSL resource bindings for `GI_WGSL` in a consumer shading pass.
 */
export function giBindings(group = 1, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var giTex: texture_2d<f32>;
@group(${group}) @binding(${baseBinding + 1}) var giSampler: sampler;
`
}
/**
 * Reusable WGSL snippet for Wave 3 integration (`march-shade.ts` / deferred visibility lighting).
 * Expects `giTex` (`texture_2d<f32>`) and `giSampler` (`sampler`) — see `giBindings()`.
 */
export const GI_WGSL = /* wgsl */ `
// Clamps screen UV inside the active renderSize sub-rect of persistent maxSize GI textures so
// dynamic resolution steering never samples stale texels beyond the active viewport border.
fn sampleIndirectGI(uv: vec2f, uvScale: vec2f, invCapacity: vec2f) -> vec4f {
  let halfTexel = invCapacity * 0.5;
  let maxUv = max(uvScale - halfTexel, halfTexel);
  let clampedUv = clamp(uv * uvScale, halfTexel, maxUv);
  let raw = textureSampleLevel(giTex, giSampler, clampedUv, 0.0);
  let safeRgb = select(vec3f(0.0), raw.rgb, raw.rgb >= vec3f(0.0));
  return vec4f(min(safeRgb, vec3f(65000.0)), max(raw.a, 0.0));
}

// Energy-conserving diffuse multi-bounce combine: indirect irradiance (pre-divided by PI) * albedo.
fn combineIndirectGI(albedo: vec3f, indirectLight: vec3f, strength: f32) -> vec3f {
  let clampedAlb = clamp(albedo, vec3f(0.0), vec3f(0.95));
  return clampedAlb * max(indirectLight, vec3f(0.0)) * max(strength, 0.0);
}

// Full surface combine helper for standalone GI consumers. The live march (march.ts shadePbrAo) replaces
// ROOM_LIGHT and the outdoor ambient with GI directly, keeping only nightFill + GI_FLOOR as a sealed-room floor.
fn applyVoxelGI(
  directColor: vec3f,
  albedo: vec3f,
  emissive: vec3f,
  giSample: vec4f,
  indirectStrength: f32,
) -> vec3f {
  return max(directColor, vec3f(0.0)) + combineIndirectGI(albedo, giSample.rgb, indirectStrength) + max(emissive, vec3f(0.0));
}
`
/**
 * WGSL resource bindings for `GI_SPECULAR_WGSL`: the three cascade radiance pyramids
 * (`VoxelGIPass.cascadeViews`), their repeat sampler (`cascadeSampler`) and `specularParams`.
 * `cascadeViews` swaps between two sets on every `inject()`, so a consumer keeps one bind group
 * per set and picks by the views' identity.
 */
export function giSpecularBindings(group = 2, baseBinding = 0): string {
  return /* wgsl */ `
struct GiSpecularParams {
  // xyz: cascade origin (voxels), w: valid
  cascadeOrigins: array<vec4i, 3>,
  // x: vox0, y: vox1, z: vox2 (cells)
  cascadeVoxels: vec4f,
  // xyz: cascade dimensions
  cascadeDim: vec4f,
  // xyz: sky zenith, w: sunGlow
  skyZenithGlow: vec4f,
  skyHorizon: vec4f,
  skyGround: vec4f,
  sunDir: vec4f,
}
@group(${group}) @binding(${baseBinding}) var giSpecCas0: texture_3d<f32>;
@group(${group}) @binding(${baseBinding + 1}) var giSpecCas1: texture_3d<f32>;
@group(${group}) @binding(${baseBinding + 2}) var giSpecCas2: texture_3d<f32>;
@group(${group}) @binding(${baseBinding + 3}) var giSpecSampler: sampler;
@group(${group}) @binding(${baseBinding + 4}) var<uniform> giSpec: GiSpecularParams;
`
}
export const GI_ENV_BRDF_WGSL = /* wgsl */ `
// Environment BRDF for GGX (Karis 2014, the analytic fit): Fresnel and the lobe's energy for a
// pre-integrated reflection, so rough dielectrics reflect less than smooth ones.
fn giSpecEnvBrdf(f0: vec3f, roughness: f32, nDotV: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * nDotV)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return clamp(f0 * ab.x + ab.y, vec3f(0.0), vec3f(1.0));
}
`

// What the clipmap's light is made with, shared by the pass that fills it (march/draw-lighting.ts), the voxelizer
// (gi-world.ts) and whoever turns a cached radiance back into the shade's scale (march-trace/refl.ts).
/** The sun's and the zenith's gain in the clipmap, `base + day * day-part`, over `lightSun` and `lightFill`. */
export const GI_SUN_GAIN = { base: 7.2, day: 4.8 } as const
export const GI_SKY_GAIN = { base: 1.08, day: 0.92 } as const
/** The share of gathered light a clipmap voxel passes on. */
export const GI_BOUNCE_FEEDBACK = 0.85
/** The lift the voxelizer gives a paint before it enters the clipmap. */
export const GI_ALBEDO_LIFT_WGSL = /* wgsl */ `
fn giLiftAlbedo(albedo: vec3f) -> vec3f {
  return min(mix(albedo, sqrt(albedo), 0.50), vec3f(0.85));
}
`

/**
 * The world radiance cache, asked at one place: `radianceAt(p, n)`. This is the single seam: another cache (hashed cells,
 * radiance cascades) replaces this function and `giSpecularBindings()`, and no caller changes. Expects
 * `giSpecularBindings()`.
 */
export const RADIANCE_AT_WGSL = /* wgsl */ `
fn giSpecTap(c: u32, uvw: vec3f, lod: f32) -> vec4f {
  if (c == 0u) {
    return textureSampleLevel(giSpecCas0, giSpecSampler, uvw, lod);
  }
  if (c == 1u) {
    return textureSampleLevel(giSpecCas1, giSpecSampler, uvw, lod);
  }
  return textureSampleLevel(giSpecCas2, giSpecSampler, uvw, lod);
}

// The light leaving the surface at p (world cells) with unit normal n, from the finest cascade that holds one there.
// .rgb = radiance in the clipmap's scale (its own sun and sky gains, lifted paint), .a = 1, or all 0 where none does.
fn radianceAt(p: vec3f, n: vec3f) -> vec4f {
  let voxSizes = array<f32, 3>(giSpec.cascadeVoxels.x, giSpec.cascadeVoxels.y, giSpec.cascadeVoxels.z);
  let dimF = giSpec.cascadeDim.xyz;
  var res = vec4f(0.0);
  for (var c = 0u; c < 3u; c++) {
    let s = voxSizes[c];
    // A quarter voxel into the solid, so a wall is not read as the air before it.
    let v = p / s - n * 0.25;
    let rel = v - vec3f(giSpec.cascadeOrigins[c].xyz);
    // The origins may be one step (4 voxels) ahead of the texels, so the outer 5 are not trusted.
    if (giSpec.cascadeOrigins[c].w != 0 && all(rel >= vec3f(5.0)) && all(rel <= dimF - vec3f(5.0))) {
      let tap = giSpecTap(c, v / dimF, 0.0);
      // Written so that a NaN fails it.
      if (tap.a > 0.2 && all(tap.rgb >= vec3f(0.0))) {
        res = vec4f(min(tap.rgb / min(tap.a, 1.0), vec3f(65000.0)), 1.0);
        break;
      }
    }
  }
  return res;
}
`

/**
 * Glossy reflections from the same radiance cache the diffuse bounce uses. Expects
 * `giSpecularBindings()`. Reads only the cascade textures (no storage buffer), so a fragment
 * shader can use it. Mip 0 holds a voxel's radiance averaged over its exposed faces, so a wall one
 * voxel thick reflects the mean of its two sides.
 */
export const GI_SPECULAR_WGSL = /* wgsl */ `${RADIANCE_AT_WGSL}
fn giSpecSky(rd: vec3f) -> vec3f {
  let up = clamp(rd.y, 0.0, 1.0);
  let down = clamp(-rd.y, 0.0, 1.0);
  var col = mix(giSpec.skyHorizon.xyz, giSpec.skyZenithGlow.xyz, pow(up, 0.55));
  col = mix(col, giSpec.skyGround.xyz, smoothstep(0.0, 0.35, down));
  let glow = giSpec.skyZenithGlow.w;
  if (glow > 0.0) {
    col += vec3f(1.0, 0.92, 0.80) * (pow(max(dot(rd, giSpec.sunDir.xyz), 0.0), 48.0) * glow);
  }
  return max(col, vec3f(0.0));
}

// One cone through the cascades, front to back. The cone's width picks the cascade and its mip.
// Returns .rgb = radiance, .a = how much of the cone reached the sky.
fn giSpecCone(ro: vec3f, dir: vec3f, tanHalfAngle: f32, startJitter: f32) -> vec4f {
  let dimF = giSpec.cascadeDim.xyz;
  let voxSizes = array<f32, 3>(giSpec.cascadeVoxels.x, giSpec.cascadeVoxels.y, giSpec.cascadeVoxels.z);
  let s0 = voxSizes[0];
  var t = s0 * (0.35 + 0.5 * startJitter);
  var accRgb = vec3f(0.0);
  var accA = 0.0;

  for (var stepIdx = 0u; stepIdx < 28u; stepIdx++) {
    if (accA >= 0.97) {
      break;
    }
    let p = ro + dir * t;
    let diam = max(s0, 2.0 * t * tanHalfAngle);
    var chosen = 3u;
    for (var c = 0u; c < 3u; c++) {
      let orig = giSpec.cascadeOrigins[c];
      if (orig.w == 0) { continue; }
      let s = voxSizes[c];
      if (diam > s * 5.0 && c < 2u) { continue; }
      let rel = p / s - vec3f(orig.xyz);
      if (all(rel >= vec3f(1.5)) && all(rel <= dimF - vec3f(1.5))) {
        chosen = c;
        break;
      }
    }
    if (chosen >= 3u) {
      break;
    }
    let s = voxSizes[chosen];
    let lod = clamp(log2(max(1.0, diam / s)), 0.0, 2.0);
    let stepLen = max(diam * 0.5, s * 0.5);
    // World voxel -> texel is a plain wrap (the clipmap is toroidal), so no origin offset is needed.
    let tap = giSpecTap(chosen, p / (s * dimF), lod);
    let tapA = clamp(tap.a, 0.0, 1.0);
    if (tapA > 1e-4) {
      let tapRgb = min(max(tap.rgb, vec3f(0.0)), vec3f(65000.0));
      let weight = clamp(stepLen / max(diam, s), 0.35, 1.0);
      let corrA = 1.0 - pow(max(0.0, 1.0 - tapA), weight);
      accRgb += (1.0 - accA) * tapRgb * (corrA / tapA);
      accA += (1.0 - accA) * corrA;
    }
    t += stepLen;
  }

  let skyVis = clamp(1.0 - accA, 0.0, 1.0);
  if (skyVis > 1e-4) {
    accRgb += skyVis * giSpecSky(dir);
  }
  return vec4f(min(accRgb, vec3f(65000.0)), skyVis);
}

${GI_ENV_BRDF_WGSL}

// Reflected radiance at a surface point, already multiplied by Fresnel: add it to the lit colour.
//   worldPos, normal: the surface, in cells and world space; viewDir: unit, surface -> eye.
//   roughness: perceptual [0, 1]; f0: reflectance at normal incidence (0.04 for most dielectrics).
//   noise: two numbers in [0, 1) per pixel and frame (blue noise) that jitter the cone; (0.5, 0.5) for none.
// Returns .rgb = reflected light, .a = how much of the cone reached the sky.
fn sampleSpecularGI(worldPos: vec3f, normal: vec3f, viewDir: vec3f, roughness: f32, f0: vec3f, noise: vec2f) -> vec4f {
  let rough = clamp(roughness, 0.0, 1.0);
  let alpha = rough * rough;
  let nLen2 = dot(normal, normal);
  let n = select(vec3f(0.0, 1.0, 0.0), normal * inverseSqrt(max(nLen2, 1e-8)), nLen2 > 1e-8);
  let vLen2 = dot(viewDir, viewDir);
  let v = select(n, viewDir * inverseSqrt(max(vLen2, 1e-8)), vLen2 > 1e-8);
  let nDotV = clamp(dot(n, v), 1e-3, 1.0);

  // The mirror direction, bent toward the normal as the GGX lobe widens (its dominant direction).
  var refl = reflect(-v, n);
  refl = mix(n, refl, (1.0 - alpha) * (sqrt(1.0 - alpha) + alpha));
  // Half-angle of the cone that holds most of the lobe: tan = 3 alpha (Uludag 2014).
  let tanCone = clamp(3.0 * alpha, 0.01, 1.6);
  // Stochastic lookup: turn the axis inside the cone, so frames average to the full lobe.
  let phi = 6.28318530718 * noise.x;
  let spread = (noise.y - 0.5) * tanCone;
  let side = normalize(cross(select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(refl.y) > 0.9), refl));
  let side2 = cross(refl, side);
  var dir = refl + (side * cos(phi) + side2 * sin(phi)) * spread;
  // Never below the surface.
  dir -= n * min(dot(dir, n) - 0.04, 0.0);
  dir = normalize(dir);

  // Start half a fine voxel off the surface, so its own (linearly filtered) voxel is not the first hit.
  let ro = worldPos + n * (giSpec.cascadeVoxels.x * 0.6);
  let cone = giSpecCone(ro, dir, max(tanCone * 0.5, 0.01), noise.y);
  let rgb = cone.rgb * giSpecEnvBrdf(clamp(f0, vec3f(0.0), vec3f(1.0)), rough, nDotV);
  // NaN fails both comparisons, so it becomes 0; +Inf fails the second.
  let ok = (rgb >= vec3f(0.0)) & (rgb <= vec3f(65000.0));
  return vec4f(select(vec3f(0.0), rgb, ok), clamp(cone.a, 0.0, 1.0));
}
`
// ── Shared WGSL building blocks ──────────────────────────────────────────────

export const COMMON_GI_WGSL = /* wgsl */ `
const GI_PI: f32 = 3.14159265359;
const GI_F16_MAX: f32 = 65000.0;
const GI_FACE_WORDS: u32 = 9u;

// Six canonical voxel face outward normals: 0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z.
fn faceDir(f: u32) -> vec3i {
  switch (f) {
    case 0u: { return vec3i(1, 0, 0); }
    case 1u: { return vec3i(-1, 0, 0); }
    case 2u: { return vec3i(0, 1, 0); }
    case 3u: { return vec3i(0, -1, 0); }
    case 4u: { return vec3i(0, 0, 1); }
    default: { return vec3i(0, 0, -1); }
  }
}

fn faceNormalF(f: u32) -> vec3f {
  return vec3f(faceDir(f));
}

fn dominantFace(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (a.y >= a.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn cleanRgb(c: vec3f) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(GI_F16_MAX), nonNeg, nonNeg <= vec3f(GI_F16_MAX));
}

fn giLuma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn toroidalCoord(w: vec3i, dimU: vec3u) -> vec3u {
  return bitcast<vec3u>(w) & (dimU - vec3u(1u));
}

fn voxelLinearIndex(cascadeIdx: u32, tc: vec3u, dimU: vec3u) -> u32 {
  let perCascade = dimU.x * dimU.y * dimU.z;
  return cascadeIdx * perCascade + tc.x + dimU.x * (tc.z + dimU.z * tc.y);
}

// Branchless orthonormal tangent basis (Duff et al. 2017) with zero pole singularities.
fn makeBasis(n: vec3f) -> mat3x3<f32> {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3<f32>(t, bt, n);
}

fn evalSky(rd: vec3f, sunDir: vec3f, zenith: vec3f, horizon: vec3f, ground: vec3f, sunGlow: f32) -> vec3f {
  let d = normalize(rd);
  let up = clamp(d.y, 0.0, 1.0);
  let down = clamp(-d.y, 0.0, 1.0);
  var col = mix(horizon, zenith, pow(up, 0.55));
  col = mix(col, ground, smoothstep(0.0, 0.35, down));
  if (sunGlow > 0.0) {
    let g = pow(max(dot(d, sunDir), 0.0), 48.0) * sunGlow;
    col += vec3f(1.0, 0.92, 0.80) * g;
  }
  return max(col, vec3f(0.0));
}

fn linearDepth(d: f32, nearDist: f32, farDist: f32) -> f32 {
  if (d <= 0.0) { return farDist; }
  return min(nearDist / d, farDist);
}

fn hash31(p: vec3u) -> f32 {
  var h = (p.x * 73856093u) ^ (p.y * 19349663u) ^ (p.z * 83492791u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  return f32((h ^ (h >> 16u)) >> 8u) * (1.0 / 16777216.0);
}

// Interleaved Gradient Noise (Jimenez 2014): high-frequency blue-noise-like spatial spectrum.
fn ign(px: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(px, vec2f(0.06711056, 0.00583715))));
}

fn safeInvDir(rd: vec3f) -> vec3f {
  let eps = select(vec3f(-1e-6), vec3f(1e-6), rd >= vec3f(0.0));
  let safe = select(rd, eps, abs(rd) < vec3f(1e-6));
  return 1.0 / safe;
}
`
