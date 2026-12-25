// Vehicle-agnostic sculpted-car glass, optical lens, ceramic-frit & electrochromic mirror WGSL (#2163, #2182).
// Wave 2.1b:
//   - Screen-space thin-slab Snell refraction sampling `@group(1) @binding(7..8)` (`sceneColorTex`/`sceneColorSampler`)
//     when `huskEnv.sky.z > 0.5` (`med`/`high`/`ultra`), bounded smoothly inside `huskEnv.sceneColor` UV scale/clamp,
//     with non-negative premultiplied blending (`rg11b10ufloat`-safe) that preserves overlapping panes' reflections
//     and clean Beer-Lambert alpha-blended fallback when `huskEnv.sky.z <= 0.5` (`min`/`low`).
//   - Beer-Lambert thickness-tinted optical absorption (`pathLen = 1 / max(nv, 0.22)`) deepening solar blue-smoke
//     automotive glass at grazing angles while preserving straight-on cabin visibility.
//   - Energy-conserving dual-surface Fresnel (`F_outer + R_inner`, separating exterior glazing from anti-reflective
//     interior gauge/cluster crystal without double-brightening).
//   - Ceramic-frit opaque/semi-opaque dark screen borders and crystal-clear refractive projector/headlamp lenses.
//   - Electrochromic exterior & interior mirrors (`metal >= 0.9` / mirror optical role `6.0`) sampling crisp envProbe
//     + sky + studio tubes with night blue-green glare dimming (`litNightWeight()`).
// Single-exit entry (`return vec4f(rad, alpha);`) preserves Metal AGX compile times and Dawn uniform-CF probe anchors.

/** Frozen physical & optical tuning constants single-sourced into `VEHICLE_PBR_GLASS_WGSL`. */
export const VEHICLE_PBR_GLASS_SPEC = Object.freeze({
  minPathNv: 0.22,
  minIor: 1.325,
  maxIor: 2.226,
  defaultGlassF0: 0.04,
  crystalMaxF0: 0.025,
  windowSlabThicknessCells: 0.14,
  lensSlabThicknessCells: 0.32,
  lampSlabThicknessCells: 0.20,
  crystalSlabThicknessCells: 0.05,
  maxWindowRefractUv: 0.028,
  maxLensRefractUv: 0.048,
  edgeFadeWidthUv: 0.06,
  refractMixWindow: 0.55,
  refractMixLens: 0.65,
  solarSigma: [0.38, 0.27, 0.22] as const,
  lensSigma: [0.06, 0.05, 0.04] as const,
  crystalSigma: [0.09, 0.08, 0.07] as const,
  genericSigma: [0.16, 0.14, 0.12] as const,
  mirrorMetalThreshold: 0.9,
  mirrorOpticalRole: 6.0,
  fritOpticalRole: 7.0,
  electroNightBaseDim: 0.22,
  electroGlareMaxDim: 0.58,
  electroMaxDim: 0.80,
  electroGlareLo: 0.18,
  electroGlareHi: 1.35,
  electroDayTint: [0.94, 0.96, 0.97] as const,
  electroNightTint: [0.24, 0.44, 0.48] as const,
})

const S = VEHICLE_PBR_GLASS_SPEC
const v3 = (rgb: readonly [number, number, number]): string =>
  `vec3f(${rgb[0].toFixed(2)}, ${rgb[1].toFixed(2)}, ${rgb[2].toFixed(2)})`

export const VEHICLE_PBR_GLASS_WGSL = /* wgsl */ `
struct GlassDualOptics {
  reflInner: vec3f,
  transmit: vec3f,
}

// Recover physical dielectric IOR from F0 = ((n - 1) / (n + 1))^2, clamped safely to [1.325, 2.226].
fn glassIorFromF0(f0: f32) -> f32 {
  let s = clamp(sqrt(max(f0, 0.02)), 0.14, 0.38);
  return (1.0 + s) / (1.0 - s);
}

// Beer-Lambert optical transmittance through a glass sheet whose path thickens at grazing angles.
fn glassBeerLambert(sigma: vec3f, nv: f32) -> vec3f {
  let pathLen = 1.0 / max(nv, ${S.minPathNv.toFixed(2)});
  return exp(-max(sigma, vec3f(0.0)) * pathLen);
}

// Energy-conserving two-interface dielectric slab reflectance (inner bounce) and transmittance.
// Satisfies fOuter + reflInner + transmit <= 1.0 identically for all fOuter in [0, 0.999] and beerT in [0, 1].
fn glassDualSurface(fOuter: f32, beerT: vec3f) -> GlassDualOptics {
  let f = clamp(fOuter, 0.0, 0.999);
  let t = clamp(beerT, vec3f(0.0), vec3f(1.0));
  let oneMinusF = 1.0 - f;
  let trans2 = oneMinusF * oneMinusF;
  let t2 = t * t;
  let denom = max(vec3f(1.0) - (f * f) * t2, vec3f(1e-4));
  let reflInner = (trans2 * f * t2) / denom;
  let transmit = (trans2 * t) / denom;
  return GlassDualOptics(reflInner, transmit);
}

// Thin-slab 3D Snell refraction projected into screen UV, smoothly bounded inside huskEnv.sceneColor.
fn glassRefractUv(
  inPos: vec2f,
  curClip: vec4f,
  worldPos: vec3f,
  v: vec3f,
  n: vec3f,
  ior: f32,
  thickness: f32,
  maxDelta: f32,
) -> vec2f {
  let texDim = vec2f(max(textureDimensions(sceneColorTex), vec2u(1u)));
  let invTexDim = vec2f(1.0) / texDim;
  let uvScale = clamp(huskEnv.sceneColor.xy, vec2f(1e-4), vec2f(1.0));
  let maxUv = clamp(huskEnv.sceneColor.zw, vec2f(0.0), uvScale);
  let minUv = min(invTexDim * 0.5, maxUv);
  let baseUv = clamp(inPos * invTexDim, minUv, maxUv);
  let baseUv01 = clamp(baseUv / uvScale, vec2f(0.0), vec2f(1.0));

  let eta = 1.0 / max(ior, 1.01);
  let refrDir = refract(-v, n, eta);
  let cosT = max(-dot(refrDir, n), 0.25);
  let refrOffset = (refrDir + v) * (thickness / cosT);
  let refrClip = u.vp * vec4f(worldPos + refrOffset, 1.0);
  var rawDelta = vec2f(0.0);
  if (min(curClip.w, refrClip.w) > 0.001) {
    let curNdc = curClip.xy / curClip.w;
    let refrNdc = refrClip.xy / refrClip.w;
    rawDelta = (refrNdc - curNdc) * vec2f(0.5, -0.5);
  }
  let deltaLen = length(rawDelta);
  let boundedDelta = rawDelta * (maxDelta / max(deltaLen + maxDelta, 1e-5));
  let edgeDist = min(min(baseUv01.x, 1.0 - baseUv01.x), min(baseUv01.y, 1.0 - baseUv01.y));
  let edgeFade = smoothstep(0.0, ${S.edgeFadeWidthUv.toFixed(2)}, edgeDist);
  return clamp(baseUv + boundedDelta * edgeFade * uvScale, minUv, maxUv);
}

// Single-exit automotive glass, optical lens, ceramic-frit border & electrochromic mirror shading hook.
fn vehiclePbrGlassShade(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  litEnv: SculptedLighting,
  fw: f32,
  envF: vec3f,
  directSpec: vec3f,
  directCoat: vec3f,
  skySpec: vec3f,
  coatSpec: vec3f,
  bulbs: vec4f,
  crack: VehicleGlassCrackMod,
  bulletHole: VehicleGlassBulletHoleMod,
  lampDamage: vec4f,
) -> vec4f {
  let cabin = m.flags.y > 0.5;
  let window = m.flags.w == 1.0;
  let projector = m.flags.w == 2.0;
  let isLampLens = m.flags.w >= 3.0 && m.flags.w <= 5.0;
  let isMirror = (surf.metal >= ${S.mirrorMetalThreshold.toFixed(1)}) || (m.flags.w == ${S.mirrorOpticalRole.toFixed(1)});
  let isFritRole = m.flags.w == ${S.fritOpticalRole.toFixed(1)};

  // Ceramic-frit border opacity mask (optical role 7, extra0.z, aperture alpha when not specular, or low transmission).
  let apertureFrit = select(
    0.0,
    1.0 - clamp(surf.base.a, 0.0, 1.0),
    !isMirror && !projector && !isLampLens && m.optics.z < 0.5,
  );
  let lowTrFrit = select(
    0.0,
    1.0 - smoothstep(0.08, 0.45, m.optics.y),
    !isMirror && !projector && !isLampLens,
  );
  let fritMask = select(
    clamp(max(max(apertureFrit, lowTrFrit), clamp(m.extra0.z, 0.0, 1.0)), 0.0, 1.0),
    1.0,
    isFritRole,
  );

  let nv = clamp(litEnv.nv, 0.001, 1.0);
  let rawF0 = clamp(select(${S.defaultGlassF0.toFixed(2)}, m.optics.x, m.optics.x > 0.001), 0.02, 0.14);
  let ior = glassIorFromF0(rawF0);

  // Extract chromatic glass tint while keeping dark authored stock factors well-behaved.
  let baseCol = clamp(surf.base.rgb, vec3f(0.02), vec3f(1.0));
  let baseMax = max(baseCol.r, max(baseCol.g, baseCol.b));
  let tintChroma = clamp(baseCol / max(baseMax, 0.04), vec3f(0.45), vec3f(1.0));

  // Beer-Lambert optical absorption spectrum by glazing role.
  let solarSigma = ${v3(S.solarSigma)} + (vec3f(1.0) - tintChroma) * 0.28;
  let lensSigma = ${v3(S.lensSigma)} + (vec3f(1.0) - tintChroma) * 0.16;
  let lampSigma = vec3f(0.14) + (vec3f(1.0) - tintChroma) * 1.15;
  let crystalSigma = ${v3(S.crystalSigma)} + (vec3f(1.0) - tintChroma) * 0.12;
  let genericSigma = ${v3(S.genericSigma)} + (vec3f(1.0) - tintChroma) * 0.22;
  var sigma = genericSigma;
  if (window) {
    sigma = solarSigma;
  } else if (projector) {
    sigma = lensSigma;
  } else if (isLampLens) {
    sigma = lampSigma;
  } else if (cabin) {
    sigma = crystalSigma;
  }
  let beerT = glassBeerLambert(sigma, nv);

  // Separate exterior dual-surface Fresnel vs anti-reflective interior crystal Fresnel (no double-brightening).
  let interiorCrystal = cabin && !isMirror && !window && !projector;
  let effF0 = select(rawF0, min(rawF0, ${S.crystalMaxF0.toFixed(3)}), interiorCrystal);
  let fOuter = schlickRoughF(nv, vec3f(effF0), surf.rough).g;
  let dual = glassDualSurface(fOuter, beerT);
  let reflInner = select(dual.reflInner * (1.0 - fritMask), vec3f(0.0), interiorCrystal);
  let clearTransmit = select(dual.transmit, (1.0 - fOuter) * beerT, interiorCrystal);

  // Effective optical transmittance through the slab (0 for opaque frit borders, mirrors, and bullet bore).
  let holeCore = bulletHole.holeCore;
  let holeFrost = clamp(bulletHole.holeRim * 0.94 + bulletHole.webVein * 0.86, 0.0, 1.0);
  let holeOpac = clamp(holeCore * 0.97 + bulletHole.holeRim * 0.84 + bulletHole.webVein * 0.64, 0.0, 0.97);
  let crackOpac = clamp(max(crack.alphaBoost + crack.frost * 0.55, holeOpac), 0.0, 0.97);
  let trFactor = clamp(m.optics.y, 0.0, 1.0);
  let transRgb = select(
    clearTransmit * (trFactor * (1.0 - fritMask) * (1.0 - crackOpac)),
    vec3f(0.0),
    isMirror,
  );
  let transLuma = clamp(dot(transRgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 0.975);

  // Energy-conserving outer lacquer + Beer-Lambert-attenuated inner-surface dielectric reflection.
  let tubeOuter = evalTubeGlass(in.p, surf.n, -litEnv.v, fOuter) * knobs.lighting0.w;
  let outerEnv = litEnv.lacquer * fOuter;
  let innerEnv = litEnv.sky * reflInner;
  let sunGgx = ggxSpec(surf.rough, nv, litEnv.nl, litEnv.nh);
  let sunOuter = litEnv.sunlight * schlickF(litEnv.vh, vec3f(effF0)) * sunGgx;
  let sunInner = litEnv.sunlight * reflInner * sunGgx;
  let cabinGlassOcc = select(1.0, vehiclePbrCabinOcclusion(in, m), interiorCrystal);
  let holeReflKeep = 1.0 - holeCore * 0.94;
  let glassRefl = (outerEnv + innerEnv + sunOuter + sunInner + tubeOuter) * (litEnv.reflGain * cabinGlassOcc * holeReflKeep);

  // Tinted glass substrate, baked dark ceramic-frit border, crisp bullet bore, and frosted fracture scatter.
  let glassTint = mix(vec3f(0.017, 0.025, 0.031), surf.base.rgb * 0.08, select(0.28, 1.0, projector));
  let fritColor = vec3f(0.014, 0.016, 0.019);
  let boreColor = vec3f(0.006, 0.007, 0.009);
  let bodyColor = mix(mix(glassTint, fritColor, fritMask), boreColor, holeCore);
  let bodyWeight = clamp(1.0 - transLuma, 0.04, 1.0);
  let lightIrrad = litEnv.ambient + litEnv.sunlight / PI;
  let crackScatter = vec3f(0.76, 0.81, 0.86) * (crack.frost * lightIrrad * 0.55);
  let bulletScatter = vec3f(0.90, 0.94, 0.98) * (holeFrost * lightIrrad * 0.78);
  let frostScatter = max(crackScatter, bulletScatter) * (1.0 - holeCore * 0.96);
  let glassBody = bodyColor * lightIrrad * bodyWeight * (1.0 - fOuter * holeReflKeep) + frostScatter;

  // Refractive headlamp / projector optical lens beam (attenuated by matching front-corner lamp damage).
  let headDmg = clamp(select(lampDamage.y, lampDamage.x, in.rest.z < 0.0), 0.0, 1.0);
  let beam = select(
    vec3f(0.0),
    vec3f(0.9, 0.965, 1.0) * bulbs.x * 4.6 * (1.0 - headDmg),
    projector && in.ids.z == 1u,
  );
  var glassLocal = litLocal(in.p, surf.n, -litEnv.v, bodyColor * 0.12, surf.rough, 0.45);
  if (cabin) {
    glassLocal = vehiclePbrCabinShelter(glassLocal, litEnv.exposure, false, true);
  }
  let surfRad = (glassBody + glassRefl + glassLocal * 0.6 + beam) * litEnv.exposure;

  // Screen-space refraction via opaque sceneColorTex on med/high/ultra (huskEnv.sky.z > 0.5),
  // falling back seamlessly to Beer-Lambert premultiplied alpha blending on min/low (sky.z <= 0.5).
  let refractOn = (huskEnv.sky.z > 0.5) && !isMirror && (transLuma > 0.002);
  var rad = surfRad;
  var alpha = clamp(1.0 - transLuma, 0.025, 0.99);
  if (refractOn) {
    let slabThick = select(
      select(select(${S.windowSlabThicknessCells.toFixed(2)}, ${S.crystalSlabThicknessCells.toFixed(2)}, interiorCrystal), ${S.lampSlabThicknessCells.toFixed(2)}, isLampLens),
      ${S.lensSlabThicknessCells.toFixed(2)},
      projector,
    );
    let maxDelta = select(${S.maxWindowRefractUv.toFixed(3)}, ${S.maxLensRefractUv.toFixed(3)}, projector);
    let refrUv = glassRefractUv(in.position.xy, in.cur, in.p, litEnv.v, surf.n, ior, slabThick, maxDelta);
    let rawBg = textureSampleLevel(sceneColorTex, sceneColorSampler, refrUv, 0.0).rgb;
    let safeBg = select(vec3f(0.0), min(rawBg, vec3f(64.0)), rawBg >= vec3f(0.0));
    // Non-negative decomposition under premultiplied one / one-minus-src-alpha (safe on unsigned rg11b10ufloat):
    // preserve kDst = (1 - refrMix) * min(transRgb) of the framebuffer so overlapping glass panes keep earlier
    // panes' reflections & tint, while refrWeight = transRgb - kDst >= 0 delivers refracted RGB Beer-Lambert tint.
    let refrMix = select(${S.refractMixWindow.toFixed(2)}, ${S.refractMixLens.toFixed(2)}, projector);
    let minTrans = min(transRgb.r, min(transRgb.g, transRgb.b));
    let kDst = (1.0 - refrMix) * minTrans;
    let refrWeight = max(transRgb - vec3f(kDst), vec3f(0.0));
    rad = surfRad + safeBg * refrWeight;
    alpha = clamp(1.0 - kDst, 0.025, 0.99);
  }

  // Electrochromic exterior & interior mirrors: crisp envProbe + sky + studio tubes + night blue-green glare dimming.
  if (isMirror) {
    let mirrorRough = clamp(min(surf.rough, 0.08), 0.03, 0.20);
    let ibl = knobs.lamps0.w * litEnv.studio;
    var mirrorEnv = litEnv.lacquer;
    if (huskEnv.probe.x > 0.01 && tubeLights.header.y <= 0.15) {
      let probeW = clamp(huskEnv.probe.x, 0.0, 1.0);
      let mirrorMip = clamp(mirrorRough * huskEnv.probe.y * 0.5, 0.0, huskEnv.probe.y);
      let mirrorCover = select(0.0, fract(max(sculptedPose[in.car].lodDither.w, 0.0)), !cabin);
      let sharpProbe = textureSampleLevel(envProbeTex, envProbeSampler, litEnv.r, mirrorMip).rgb * huskEnv.probe.z * ibl * vehiclePbrRelativeSkyCoverVis(mirrorCover, huskEnv.sky.w, 1.0, litEnv.r.y);
      mirrorEnv = mix(mirrorEnv, sharpProbe, probeW);
    }
    let mirrorTube = evalTubeReflection(in.p, surf.n, -litEnv.v, 0.92, max(mirrorRough, 0.02)) * knobs.lighting0.w;
    let mirrorDirect = litEnv.sunlight * ggxSpec(mirrorRough, nv, litEnv.nl, litEnv.nh);
    var mirrorLocal = litLocal(in.p, surf.n, -litEnv.v, vec3f(0.04), mirrorRough, 0.0);
    if (cabin) {
      mirrorLocal = vehiclePbrCabinShelter(mirrorLocal, litEnv.exposure, false, false);
    }
    let incomingMirror = mirrorEnv + mirrorTube + mirrorDirect + mirrorLocal;
    let glareLuma = max(dot(incomingMirror, vec3f(0.2126, 0.7152, 0.0722)), 0.0);
    let nightW = litNightWeight();
    let glareDrive = smoothstep(${S.electroGlareLo.toFixed(2)}, ${S.electroGlareHi.toFixed(2)}, glareLuma);
    let dimAmount = clamp(nightW * (${S.electroNightBaseDim.toFixed(2)} + ${S.electroGlareMaxDim.toFixed(2)} * glareDrive), 0.0, ${S.electroMaxDim.toFixed(2)});
    let electroTint = mix(${v3(S.electroDayTint)}, ${v3(S.electroNightTint)}, dimAmount);
    let coverF = schlickF(nv, vec3f(0.04)).r;
    let mirrorSurface = incomingMirror * (electroTint * (1.0 - coverF) + vec3f(coverF));
    rad = max(mirrorSurface * litEnv.reflGain * litEnv.exposure, vec3f(0.0));
    alpha = 0.99;
  }

  rad = max(rad, vec3f(0.0));
  return vec4f(rad, alpha);
}
`
