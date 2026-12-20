// Vehicle-agnostic sculpted-car interior PBR WGSL hooks (#2163, #2178).
// Implements Wave 1.2:
//   - Energy-conserving Charlie / Estevez-Kulla sheen BRDF consuming m.pile.rgb + m.pile.w
//   - Object-space (rest) micro-grain leather & opt-in perforated hide (pbrExtra0.y) with fw AA & stitch preservation
//   - Car-local guarded-tangent brushed metal (anisotropy + stable rest-space hairlines) & AA'd piano-black / crystal clearcoat
//   - Spatially-aware cabin cavity / roof / footwell / window-aperture AO & smooth local-light shelter
// All hooks execute in uniform control flow and remain single-exit for fast Metal AGX compilation.

/**
 * Angular radius (rad) of what each env-probe mip holds, from the 4 px mip up (#2212). The first six are env-probe.ts
 * `PREFILTER_SPREAD_BY_SIZE` for 4, 8, 16, 32, 64 and 128 px faces; the last is mip 0 of the 256 px probe, which is
 * traced and not filtered, so its width is its own texel's. `engine/test/env-probe-calibration.mjs` holds the two together.
 */
export const ENV_PROBE_RUNGS = [0.46, 0.24, 0.11, 0.045, 0.02, 0.009, 0.0045] as const

const RUNG_LOG = ENV_PROBE_RUNGS.map((r) => Math.log2(r).toFixed(4))
const RUNG_INV = ENV_PROBE_RUNGS.slice(1).map((r, i) => (1 / Math.log2(ENV_PROBE_RUNGS[i]! / r)).toFixed(4))

/**
 * GGX roughness to env-probe mip, shared by `litEnv` (husk-view.ts) and the hero shader (#2212). It lives in this file
 * because this file imports nothing: neither of those lazily loaded shaders should pull the other in for a few lines.
 *
 * Half of a GGX lobe's normals lie within atan(alpha) of the middle one, so half of what it reflects lies within about
 * 2 * alpha of the mirror direction. The mip is the one whose filter is that wide, counted up from the 4 px mip that
 * every probe size ends at: the same roughness blurs by the same angle on 64, 128 and 256 px probes. A probe with no
 * mip that sharp gives its mip 0. `rough * maxMip` read metallic paint (0.26) at under a degree: a mirror.
 */
export const ENV_PROBE_LOBE_WGSL = /* wgsl */ `
fn envProbeLobe(rough: f32) -> f32 {
  return 2.0 * rough * rough;
}
fn envProbeMip(rough: f32, maxMip: f32) -> f32 {
  let lobe = log2(max(envProbeLobe(rough), 0.0001));
  let wide = clamp((vec4f(${RUNG_LOG.slice(0, 4).join(', ')}) - vec4f(lobe)) * vec4f(${RUNG_INV.slice(0, 4).join(', ')}), vec4f(0.0), vec4f(1.0));
  let tight = clamp((vec2f(${RUNG_LOG.slice(4, 6).join(', ')}) - vec2f(lobe)) * vec2f(${RUNG_INV.slice(4, 6).join(', ')}), vec2f(0.0), vec2f(1.0));
  return max(maxMip - dot(wide, vec4f(1.0)) - dot(tight, vec2f(1.0)), 0.0);
}
// The same lobe as a share of the widest mip: how far a reflection with no probe has gone from the sky it points at
// to the light from all about.
fn envProbeBlur(rough: f32) -> f32 {
  return clamp(envProbeLobe(rough) / ${ENV_PROBE_RUNGS[0].toFixed(2)}, 0.0, 1.0);
}
`

export const VEHICLE_PBR_INTERIOR_WGSL = /* wgsl */ `
struct InteriorBasis {
  t: vec3f,
  b: vec3f,
}

// Guarded car-local-stable tangent frame: uses vertex TANGENT when valid & non-collinear,
// otherwise builds an orthonormal basis from car-local axes so brushed streaks never swim under yaw.
fn interiorTangentBasis(n: vec3f, localN: vec3f, tangent: vec4f, pose: mat4x4f, poseScale: f32) -> InteriorBasis {
  let tProj = tangent.xyz - n * dot(n, tangent.xyz);
  let tLen2 = dot(tProj, tProj);
  let validT = abs(tangent.w) > 0.5 && tLen2 > 1e-6;
  let localRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(localN.y) > 0.92);
  let localCross = cross(localRef, localN);
  let localT = localCross * inverseSqrt(max(dot(localCross, localCross), 1e-6));
  let worldFallbackRaw = (pose * vec4f(localT, 0.0)).xyz / max(poseScale, 1e-4);
  let worldFallbackProj = worldFallbackRaw - n * dot(n, worldFallbackRaw);
  let worldFallback = worldFallbackProj * inverseSqrt(max(dot(worldFallbackProj, worldFallbackProj), 1e-6));
  let t = select(worldFallback, tProj * inverseSqrt(max(tLen2, 1e-6)), validT);
  let bRaw = cross(n, t);
  let b = bRaw * inverseSqrt(max(dot(bRaw, bRaw), 1e-6)) * select(1.0, sign(tangent.w), validT);
  return InteriorBasis(t, b);
}

// Gentle Filament-style anisotropic bent normal aligned with T (positive aniso bends in N-T plane).
fn interiorAnisoBentNormal(n: vec3f, v: vec3f, t: vec3f, b: vec3f, aniso: f32, rough: f32) -> vec3f {
  let anisoDir = select(t, b, aniso >= 0.0);
  let anisoTan = cross(anisoDir, v);
  let anisoNrmRaw = cross(anisoTan, anisoDir);
  let len2 = dot(anisoNrmRaw, anisoNrmRaw);
  let anisoNrm = select(n, anisoNrmRaw * inverseSqrt(max(len2, 1e-6)), len2 > 1e-6);
  let bend = abs(aniso) * clamp(0.24 * (1.0 - smoothstep(0.18, 0.70, rough)), 0.05, 0.24);
  let blended = mix(n, anisoNrm, bend);
  return blended * inverseSqrt(max(dot(blended, blended), 1e-6));
}

// Charlie / Estevez-Kulla (2017) microfiber sheen NDF: D(h) = (2 + 1/a) * sin(theta_h)^(1/a) / (2 * PI).
fn interiorCharlieD(nh: f32, alpha: f32) -> f32 {
  let a = clamp(alpha, 0.0049, 1.0);
  let invA = 1.0 / a;
  let sin2h = max(1.0 - nh * nh, 1e-6);
  return (2.0 + invA) * pow(sin2h, 0.5 * invA) / (2.0 * PI);
}

// Estevez-Kulla (2017) fitted shadowing/masking exponent L(x, alpha).
fn interiorCharlieLambdaHelper(x: f32, alpha: f32) -> f32 {
  let xc = clamp(x, 1e-5, 1.0);
  let w = (1.0 - alpha) * (1.0 - alpha);
  let a = mix(21.5473, 25.3245, w);
  let b = mix(3.82987, 3.32435, w);
  let c = mix(0.19823, 0.16801, w);
  let d = mix(-1.97760, -1.27393, w);
  let e = mix(-4.32054, -4.85967, w);
  return a / (1.0 + b * pow(xc, c)) + d * xc + e;
}

fn interiorCharlieLambda(cosTheta: f32, alpha: f32) -> f32 {
  let c = clamp(cosTheta, 0.0, 1.0);
  let lo = exp(clamp(interiorCharlieLambdaHelper(c, alpha), -20.0, 20.0));
  let hi = exp(clamp(2.0 * interiorCharlieLambdaHelper(0.5, alpha) - interiorCharlieLambdaHelper(1.0 - c, alpha), -20.0, 20.0));
  return select(hi, lo, c < 0.5);
}

// Estevez-Kulla Charlie visibility term with softened grazing light terminator.
fn interiorCharlieV(nv: f32, nl: f32, alpha: f32) -> f32 {
  let a = clamp(alpha, 0.0049, 1.0);
  let cnv = max(nv, 1e-4);
  let cnl = max(nl, 0.0);
  let lv = interiorCharlieLambda(cnv, a);
  let llRaw = interiorCharlieLambda(cnl, a);
  let soften = 1.0 + 2.0 * pow(max(1.0 - cnl, 1e-5), 8.0);
  let ll = pow(max(llRaw, 1e-6), soften);
  let raw = 1.0 / max(4.0 * cnv * max(cnl, 1e-4) * (1.0 + lv + ll), 1e-5);
  return select(0.0, min(raw, 16.0), cnl > 1e-5);
}

// Smooth analytical Charlie directional albedo E(nv, alpha) in [0, 0.96] for energy conservation.
fn interiorCharlieAlbedo(nv: f32, alpha: f32) -> f32 {
  let a = clamp(alpha, 0.0049, 1.0);
  let c = max(1.0 - clamp(nv, 0.0, 1.0), 1e-5);
  let floorVal = 0.16 * pow(a, 1.15);
  let edgeVal = 0.72 + 0.17 * a + 0.15 * exp(-a * 16.0);
  let p = 1.60 + 21.0 * exp(-a * 52.0) + 4.4 * exp(-a * 7.5);
  return clamp(floorVal + (edgeVal - floorVal) * pow(c, p), 0.0, 0.96);
}

// Per-fragment interior material hook (leather grain, opt-in perforated hide, brushed metal anisotropy,
// piano-black / instrument crystal clearcoat, and Charlie sheen diffuse energy conservation).
// Called in uniform control flow (safe for fwidth/textureSample); gates cabin-only detail on m.flags.y > 0.5.
fn vehiclePbrInteriorSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surfIn: SculptedSurface,
  fw: f32,
) -> SculptedSurface {
  var surf = surfIn;
  let cabin = m.flags.y > 0.5;
  let isGlass = m.optics.y > 0.05;
  let nearestTrim = m.flags.z > 0.5;
  let maxSheen = max(surf.pile.r, max(surf.pile.g, surf.pile.b));
  let maxEm = max(surf.emissive.r, max(surf.emissive.g, surf.emissive.b));
  let albedoLum = dot(surf.base.rgb, vec3f(0.2126, 0.7152, 0.0722));
  let toEye = u.eye.xyz - in.p;
  let v = toEye * inverseSqrt(max(dot(toEye, toEye), 1e-8));
  let pose = sculptedPose[in.car].bone[in.ids.x];
  let poseScale = max(length(pose[0].xyz), 1e-4);
  let localNRaw = (vec4f(surf.n, 0.0) * pose).xyz;
  let localN = localNRaw * inverseSqrt(max(dot(localNRaw, localNRaw), 1e-6));
  let basis = interiorTangentBasis(surf.n, localN, in.tangent, pose, poseScale);

  // 1. Matte/satin leather micro-grain & opt-in perforated hide (pbrExtra0.y).
  // Strictly excludes fabrics (sheen > 0.002), palette trim (nearestMeta), emissives, glass, metals & clearcoats.
  let optLeather = m.extra0.w > 0.5;
  let leatherRoughBand = select(
    smoothstep(0.30, 0.38, surf.rough) * (1.0 - smoothstep(0.50, 0.535, surf.rough)),
    smoothstep(0.20, 0.28, surf.rough) * (1.0 - smoothstep(0.70, 0.84, surf.rough)),
    optLeather,
  );
  let leatherMask = select(
    0.0,
    (1.0 - smoothstep(0.05, 0.15, surf.metal)) *
      (1.0 - smoothstep(0.08, 0.25, surf.coat)) *
      (1.0 - smoothstep(0.001, 0.008, maxSheen)) *
      (1.0 - smoothstep(0.01, 0.04, maxEm)) *
      leatherRoughBand,
    cabin && !isGlass && (!nearestTrim || optLeather),
  );
  let stitchPreserve = 1.0 - smoothstep(0.00018, 0.0010, surf.variance);
  let leatherDetail = leatherMask * stitchPreserve;
  if (leatherDetail > 0.005) {
    let q = in.rest * 11.5;
    let nC = deformNoise(q);
    let nX = deformNoise(q + vec3f(0.18, 0.0, 0.0));
    let nY = deformNoise(q + vec3f(0.0, 0.18, 0.0));
    let nZ = deformNoise(q + vec3f(0.0, 0.0, 0.18));
    let gradLocal = vec3f(nX - nC, nY - nC, nZ - nC) / 0.18;
    let gradWorld = (pose * vec4f(gradLocal, 0.0)).xyz / poseScale;
    let gradTan = gradWorld - surf.n * dot(surf.n, gradWorld);
    let pebbleAA = 1.0 - smoothstep(0.025, 0.080, fw);
    let mesoAA = 1.0 - smoothstep(0.12, 0.36, fw);
    let meso = deformNoise(in.rest * 2.6 + vec3f(3.7, 1.9, 6.1)) - 0.5;
    let nPerturbed = surf.n - gradTan * (0.070 * leatherDetail * pebbleAA);
    surf.n = nPerturbed * inverseSqrt(max(dot(nPerturbed, nPerturbed), 1e-6));
    surf.rough = clamp(
      surf.rough + (nC - 0.5) * 0.055 * leatherDetail * pebbleAA + meso * 0.035 * leatherDetail * mesoAA,
      0.055,
      0.98,
    );
    surf.ao *= 1.0 - max(0.5 - nC, 0.0) * 0.10 * leatherDetail * pebbleAA;

    // Opt-in perforated seat/bolster hide via pbrExtra0.y (AA'd staggered pore lattice).
    let perfWeight = clamp(m.extra0.y, 0.0, 1.0) * leatherDetail * (1.0 - smoothstep(0.035, 0.11, fw));
    if (perfWeight > 0.005) {
      let puv = panelUV(in.rest, localN) * 6.0;
      let row = floor(puv.y);
      let cell = vec2f(puv.x + 0.5 * (row - 2.0 * floor(row * 0.5)), puv.y);
      let d = fract(cell) - vec2f(0.5);
      let pore = (1.0 - smoothstep(0.16, 0.25, length(d))) * perfWeight;
      surf.base = vec4f(surf.base.rgb * mix(1.0, 0.45, pore), surf.base.a);
      surf.rough = clamp(mix(surf.rough, 0.88, pore), 0.055, 0.98);
      surf.ao *= mix(1.0, 0.68, pore);
    }
  }

  // 2. Brushed aluminum / stainless trim (metal > 0.7, moderate roughness):
  // Car-local tangent anisotropy & Nyquist-faded rest-space hairline grooves aligned across T.
  let brushedBand = smoothstep(0.10, 0.20, surf.rough) * (1.0 - smoothstep(0.58, 0.78, surf.rough));
  let customAniso = clamp(m.extra0.z, -1.0, 1.0);
  let hasCustomAniso = abs(m.extra0.z) > 0.01;
  let autoAniso = smoothstep(0.70, 0.85, surf.metal) * brushedBand * 0.74;
  let anisoVal = select(0.0, select(autoAniso, customAniso, hasCustomAniso), cabin && !isGlass && surf.metal > 0.7);
  if (abs(anisoVal) > 0.01) {
    surf.aniso = anisoVal;
    let bentN = interiorAnisoBentNormal(surf.n, v, basis.t, basis.b, anisoVal, surf.rough);
    let tRestRaw = (vec4f(basis.t, 0.0) * pose).xyz;
    let bRestRaw = (vec4f(basis.b, 0.0) * pose).xyz;
    let tRest = tRestRaw * inverseSqrt(max(dot(tRestRaw, tRestRaw), 1e-6));
    let bRest = bRestRaw * inverseSqrt(max(dot(bRestRaw, bRestRaw), 1e-6));
    // Positive aniso elongates highlight along T, corresponding to micro-grooves running along B (slope along T).
    let grooveAxis = select(bRest, tRest, anisoVal >= 0.0);
    let alongAxis = select(tRest, bRest, anisoVal >= 0.0);
    let grooveWorld = select(basis.b, basis.t, anisoVal >= 0.0);
    let brushCoord = vec2f(dot(in.rest, alongAxis) * 1.2, dot(in.rest, grooveAxis) * 8.0);
    let brushAA = 1.0 - smoothstep(0.025, 0.065, fw);
    let streak = deformNoise(vec3f(brushCoord, 0.5)) - 0.5;
    let groovedN = bentN + grooveWorld * (streak * 0.035 * abs(anisoVal) * brushAA);
    surf.n = groovedN * inverseSqrt(max(dot(groovedN, groovedN), 1e-6));
    surf.rough = clamp(surf.rough + streak * 0.042 * abs(anisoVal) * brushAA, 0.055, 0.98);
    surf.ao *= 1.0 - abs(streak) * 0.05 * abs(anisoVal) * brushAA;
  }

  // 3. Piano-black trim & instrument crystal bezels: variance-preserving AA'd clearcoat polish.
  let pianoMask = select(
    0.0,
    (1.0 - smoothstep(0.05, 0.15, surf.metal)) *
      (1.0 - smoothstep(0.002, 0.015, maxSheen)) *
      (1.0 - smoothstep(0.01, 0.04, maxEm)) *
      (1.0 - smoothstep(0.18, 0.28, surf.rough)) *
      (1.0 - smoothstep(0.035, 0.085, albedoLum)),
    cabin && !isGlass,
  );
  if (pianoMask > 0.005) {
    surf.coat = mix(surf.coat, max(surf.coat, 0.92), pianoMask);
    let pianoCoatR = clamp(pow(pow(min(surf.coatR, 0.075), 4.0) + surf.variance, 0.25), 0.065, 1.0);
    surf.coatR = mix(surf.coatR, pianoCoatR, pianoMask);
    surf.rough = mix(surf.rough, clamp(surf.rough, 0.055, 0.16), pianoMask);
    surf.spec = mix(surf.spec, max(surf.spec, 0.045), pianoMask);
    surf.f0 = mix(vec3f(surf.spec), surf.base.rgb, surf.metal);
  }
  let bezelMask = select(
    0.0,
    smoothstep(0.45, 0.75, surf.coat) * (1.0 - smoothstep(0.15, 0.26, surf.rough)),
    cabin && !isGlass,
  );
  if (bezelMask > 0.005) {
    let bezelCoatR = clamp(pow(pow(min(surf.coatR, 0.070), 4.0) + surf.variance, 0.25), 0.065, 1.0);
    surf.coat = mix(surf.coat, max(surf.coat, 0.94), bezelMask);
    surf.coatR = mix(surf.coatR, bezelCoatR, bezelMask);
  }

  // 4. Energy-conserving Charlie sheen diffuse attenuation: 1 - max(sheenColor) * E_sheen(nv, alpha).
  if (maxSheen > 1e-4) {
    let sheenRough = clamp(m.pile.w, 0.07, 1.0);
    let alphaSheen = sheenRough * sheenRough;
    let nvSurf = clamp(dot(surf.n, v), 0.001, 1.0);
    let eV = interiorCharlieAlbedo(nvSurf, alphaSheen);
    let albedoScale = clamp(1.0 - maxSheen * eV, 0.04, 1.0);
    surf.base = vec4f(surf.base.rgb * albedoScale, surf.base.a);
    if (surf.metal < 0.5) {
      surf.f0 *= albedoScale;
    }
  }

  return surf;
}

// Smooth luminance shoulder attenuating unoccluded local street/headlight bounce inside the cabin.
// Preserves color gradients on opaque cabin surfaces while keeping crystal/gauge glass glare conservative.
fn vehiclePbrCabinShelter(light: vec3f, exposure: f32, panel: bool, crystal: bool) -> vec3f {
  let peak = max(light.x, max(light.y, light.z)) * max(exposure, 0.0);
  let transmission = select(select(0.46, 0.22, panel), 0.085, crystal);
  let limit = select(select(0.32, 0.10, panel), 0.022, crystal);
  return light * (transmission / (1.0 + peak * (transmission / limit)));
}

// How far a cabin finish is from a polish, 0..1 (#2212): mirrors, piano black, display glass and bright trim (rough up
// to 0.24) keep the street probe; hide, cloth and moulded plastic (from 0.42) lose it. Brushed metal, which has no
// diffuse light to fall back on, loses half as much.
fn vehiclePbrCabinSoftness(rough: f32, metal: f32) -> f32 {
  return smoothstep(0.24, 0.42, rough) * (1.0 - 0.5 * clamp(metal, 0.0, 1.0));
}

// Light that has been round the cabin before it arrives: as bright, with a little of its colour left.
fn vehiclePbrCabinNeutral(light: vec3f) -> vec3f {
  return mix(vec3f(dot(light, vec3f(0.2126, 0.7152, 0.0722))), light, 0.18);
}

// The street probe stands outside the car: it has no roof, doors or tinted glass in it. A soft cabin surface's wide
// lobe mostly sees those, so it takes the light from all about, through the glazing (half) and nearly grey.
// vehiclePbrCabinOcclusion still darkens the result by where in the cabin it is.
fn vehiclePbrCabinProbe(probe: vec3f, fill: vec3f, soft: f32) -> vec3f {
  let bounce = vehiclePbrCabinNeutral(mix(probe, fill, 0.65)) * 0.5;
  return mix(probe, bounce, soft);
}

// Spatially-aware cabin cavity AO (1.0 outside cabin):
// Darker footwell & under-dash overhang, soft roof/headliner bounce (accounting for double-sided facing),
// directional windscreen & side-window light ingress, and side-matched open-door ambient boost.
fn vehiclePbrCabinOcclusion(in: SculptedV, m: SculptedMaterial) -> f32 {
  let cabin = m.flags.y > 0.5;
  let bodyPose = sculptedPose[in.car].bone[0u];
  let basisScale = max(length(bodyPose[0].xyz), 1e-4);
  let pose = sculptedPose[in.car].bone[in.ids.x];
  let faceSign = select(-1.0, 1.0, dot(in.n, u.eye.xyz - in.p) >= 0.0);
  let localNRaw = (vec4f(in.n * faceSign, 0.0) * pose).xyz;
  let localN = localNRaw * inverseSqrt(max(dot(localNRaw, localNRaw), 1e-6));

  let heightNorm = smoothstep(8.0, 52.0, in.rest.y);
  let aboveBelt = smoothstep(18.0, 34.0, in.rest.y);
  let latProx = smoothstep(10.0, 28.0, abs(in.rest.z));

  // Directional window-aperture skylight/street ingress (windscreen, side glass, rear glass).
  let windIngress = max(dot(localN, normalize(vec3f(0.52, 0.85, 0.0))), 0.0);
  let rearIngress = max(dot(localN, normalize(vec3f(-0.52, 0.85, 0.0))), 0.0);
  let sideIngress = clamp(abs(localN.z) * 0.68 + max(localN.y, 0.0) * 0.72, 0.0, 1.0) * latProx;
  let upSky = clamp(localN.y * 0.5 + 0.5, 0.0, 1.0);
  let aperture = max(max(windIngress * 0.92, rearIngress * 0.65), sideIngress * 0.88) * aboveBelt;

  // Separate roof headliner bounce (downward-facing high surfaces) from deep under-dash/footwell overhang.
  let roofZone = smoothstep(-0.15, -0.75, localN.y) * smoothstep(28.0, 44.0, in.rest.y);
  let underDash = smoothstep(-0.10, -0.70, localN.y) * (1.0 - smoothstep(18.0, 34.0, in.rest.y));
  let tunnelFootwell = (1.0 - heightNorm) * (1.0 - 0.35 * latProx);

  // Side-matched open door ingress: bone[1] = FL (-Z side), bone[2] = FR (+Z side).
  let dL = length(sculptedPose[in.car].bone[1u][0].xyz - bodyPose[0].xyz) / basisScale;
  let dR = length(sculptedPose[in.car].bone[2u][0].xyz - bodyPose[0].xyz) / basisScale;
  let sideOpen = clamp(select(dR, dL, in.rest.z < 0.0) * 1.1, 0.0, 1.0);
  let spillOpen = clamp(max(dL, dR) * 1.1, 0.0, 1.0);

  let baseCavity = mix(0.16, 0.44, heightNorm) + 0.14 * upSky * aboveBelt + 0.24 * aperture;
  let withHeadliner = mix(baseCavity, 0.38 + 0.08 * latProx, roofZone);
  let withUnderDash = mix(withHeadliner, 0.15 + 0.05 * latProx, underDash * 0.82);
  let cabinAo = withUnderDash * (1.0 - 0.18 * tunnelFootwell) +
    sideOpen * (0.06 + 0.16 * latProx) +
    spillOpen * 0.03;

  return select(1.0, clamp(cabinAo, 0.14, 0.94), cabin);
}

// Energy-conserving Charlie / Estevez-Kulla sheen lobe for velvet, Alcantara, headliner, webbing, and carpet.
// Note: litEnv.sunlight already carries nl (solar * nl * seen), so directBrdf omits a second nl factor.
fn vehiclePbrInteriorSheen(
  surf: SculptedSurface,
  litEnv: SculptedLighting,
  m: SculptedMaterial,
) -> vec3f {
  let maxSheen = max(surf.pile.r, max(surf.pile.g, surf.pile.b));
  var out = vec3f(0.0);
  if (maxSheen > 1e-4) {
    let sheenRough = clamp(m.pile.w, 0.07, 1.0);
    let alphaSheen = sheenRough * sheenRough;
    let D = interiorCharlieD(litEnv.nh, alphaSheen);
    let V = interiorCharlieV(litEnv.nv, litEnv.nl, alphaSheen);
    let directBrdf = min(D * V, 16.0);
    let cabinScale = select(1.0, 0.22, m.flags.y > 0.5);
    let directSheen = litEnv.sunlight * cabinScale * directBrdf;
    let envAlbedo = interiorCharlieAlbedo(litEnv.nv, alphaSheen);
    let envIrrad = mix(litEnv.fill, litEnv.sky, 0.35 * (1.0 - 0.5 * sheenRough));
    let envSheen = envIrrad * envAlbedo;
    out = surf.pile * (directSheen + envSheen);
  }
  return out;
}
`
