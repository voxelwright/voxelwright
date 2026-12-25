// Vehicle-agnostic sculpted-car automotive paint PBR WGSL hooks (#2163, #2177).
// Wave 1.1: dual-layer metallic micro-flakes in 3D object space (`rest` coords, zero UV seams,
// bone-space normal perturbation locked to the car under yaw/pitch/roll), clearcoat orange peel,
// micro-swirl roughness modulation, Snell-refracted Beer-Lambert clearcoat absorption depth,
// deep envProbe/sky/studio-tube reflections, and per-instance `HuskPaintOverride` repaint masking.
// All hooks execute in uniform control flow (safe for `fwidth`/`dpdx`/`textureSample`), use single
// exits for predictable WebKit Metal AGX compile times, and gate every modification strictly on
// exterior paint materials (`m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001`).

/** Frozen physical/AA tuning constants mirroring the literals inside `VEHICLE_PBR_PAINT_WGSL`. */
export const VEHICLE_PBR_PAINT_SPEC = Object.freeze({
  flakeFreqFineCells: 10.0,
  flakeAaStartCellFw: 0.28,
  flakeAaEndCellFw: 0.95,
  flakeAaStartFw: 0.028,
  flakeAaEndFw: 0.095,
  stockFlakeMetalLo: 0.05,
  stockFlakeMetalHi: 0.20,
  peelLongAaStartFw: 0.06,
  peelLongAaEndFw: 0.28,
  peelFineAaStartFw: 0.025,
  peelFineAaEndFw: 0.13,
  swirlAaStartFw: 0.04,
  swirlAaEndFw: 0.22,
  minPaintRoughness: 0.045,
  maxFlakeNdf: 12.0,
  clearcoatBaseF0: 0.04,
  clearcoatPolishF0: 0.046,
})

export const VEHICLE_PBR_PAINT_WGSL = /* wgsl */ `
// 3D lattice hash in object-space rest coordinates (zero UV seams, deterministic across GPUs).
fn paintHash3(cell: vec3f) -> vec3f {
  var p = fract(cell * vec3f(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

// Smooth C2 quintic value-noise gradient for zero-mean clearcoat urethane orange peel.
fn paintPeelGrad(uv: vec2f) -> vec2f {
  let cell = floor(uv);
  let f = fract(uv);
  let w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let dw = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  let h00 = finishHash(cell).x;
  let h10 = finishHash(cell + vec2f(1.0, 0.0)).x;
  let h01 = finishHash(cell + vec2f(0.0, 1.0)).x;
  let h11 = finishHash(cell + vec2f(1.0, 1.0)).x;
  let gx = mix(h10 - h00, h11 - h01, w.y) * dw.x;
  let gy = mix(h01 - h00, h11 - h10, w.x) * dw.y;
  return vec2f(gx, gy);
}

struct PaintFlakeCell {
  dist: f32,
  seed: f32,
  tilt: vec2f,
}

// 3D object-space 2x2x2 Voronoi micro-flake kernel in 2.5 cm fine-cell rest coordinates.
// Sites jitter by at most +/-0.22 so any cell outside the 2x2x2 cube lies >= 0.78 away,
// strictly beyond the flake disc radius (<= 0.52), guaranteeing seam-free transitions.
fn paintFlake3D(restPos: vec3f, freq: f32) -> PaintFlakeCell {
  let q = restPos * freq;
  let base = floor(q - vec3f(0.5));
  let rel = q - base;
  var bestD2 = 4.0;
  var bestH = vec3f(0.5);
  var bestCell = base;
  for (var i = 0u; i < 8u; i++) {
    let o = vec3f(f32(i & 1u), f32((i >> 1u) & 1u), f32((i >> 2u) & 1u));
    let cell = base + o;
    let h = paintHash3(cell);
    let site = o + vec3f(0.5) + (h - vec3f(0.5)) * 0.44;
    let d = rel - site;
    let d2 = dot(d, d);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestH = h;
      bestCell = cell;
    }
  }
  let h2 = paintHash3(bestCell + vec3f(19.7, 43.1, 71.3));
  let angle = bestH.x * 6.2831853;
  // Radially concentrated tilt distribution: most flakes lie close to panel normal, rare ones flash.
  let mag = bestH.y * bestH.y;
  let tilt = vec2f(cos(angle), sin(angle)) * mag;
  return PaintFlakeCell(sqrt(bestD2), h2.x, tilt);
}

// Duff et al. (2017) branchless orthonormal basis in bone/object space for car-locked micro-flake tilt.
fn paintFlakeNormal(localN: vec3f, tilt: vec2f, spread: f32) -> vec3f {
  let s = select(-1.0, 1.0, localN.z >= 0.0);
  let a = -1.0 / (s + localN.z);
  let b = localN.x * localN.y * a;
  let t1 = vec3f(1.0 + s * localN.x * localN.x * a, s * b, -s * localN.x);
  let t2 = vec3f(b, s + localN.y * localN.y * a, -localN.y);
  let perturbed = localN + (t1 * tilt.x + t2 * tilt.y) * spread;
  return perturbed * inverseSqrt(max(dot(perturbed, perturbed), 1e-8));
}

// Subtle 3D object-space clearcoat micro-swirl & resin-mottle roughness modulation (distance-AA faded).
fn paintMicroSwirl(restPos: vec3f, fw: f32) -> f32 {
  let fSafe = max(fw, 0.0);
  let aa = 1.0 - smoothstep(0.04, 0.22, fSafe);
  var modVal = 0.0;
  if (aa > 0.001) {
    // Polish arc patches (~16 cm cells); fade reaches 0 before every cell face (rad >= 0.38 > 0.36).
    let p = restPos * 0.16;
    let c = floor(p);
    let f = fract(p) - vec3f(0.5);
    let h = paintHash3(c);
    let center = (h - vec3f(0.5)) * 0.24;
    let rad = length(f - center);
    let ring = 0.5 + 0.5 * sin(rad * 38.0 + h.z * 6.2831853);
    let cellFade = 1.0 - smoothstep(0.12, 0.36, rad);
    // Smooth 3D trilinear resin-thickness micro-mottling.
    let p2 = restPos * 0.55;
    let c2 = floor(p2);
    let f2 = fract(p2);
    let w2 = f2 * f2 * (3.0 - 2.0 * f2);
    let n000 = paintHash3(c2).x;
    let n100 = paintHash3(c2 + vec3f(1.0, 0.0, 0.0)).x;
    let n010 = paintHash3(c2 + vec3f(0.0, 1.0, 0.0)).x;
    let n110 = paintHash3(c2 + vec3f(1.0, 1.0, 0.0)).x;
    let n001 = paintHash3(c2 + vec3f(0.0, 0.0, 1.0)).x;
    let n101 = paintHash3(c2 + vec3f(1.0, 0.0, 1.0)).x;
    let n011 = paintHash3(c2 + vec3f(0.0, 1.0, 1.0)).x;
    let n111 = paintHash3(c2 + vec3f(1.0, 1.0, 1.0)).x;
    let nx00 = mix(n000, n100, w2.x);
    let nx10 = mix(n010, n110, w2.x);
    let nx01 = mix(n001, n101, w2.x);
    let nx11 = mix(n011, n111, w2.x);
    let mottle = mix(mix(nx00, nx10, w2.y), mix(nx01, nx11, w2.y), w2.z);
    modVal = (ring * cellFade * 0.014 + (mottle - 0.5) * 0.008) * aa;
  }
  return modVal;
}

// How much metal flake a grey, silver or white coat carries (#2574). A coloured coat reads as paint by its colour; a grey one
// has only what it mirrors, and without flake it was the same matt grey whichever way the panel turned, like clay in the sun.
// White carries half as much: more, and a white car turns the colour of the road beside it.
fn paintSilver(rgb: vec3f, coat: f32) -> f32 {
  let top = max(rgb.r, max(rgb.g, rgb.b));
  let sat = (top - min(rgb.r, min(rgb.g, rgb.b))) / max(top, 0.04);
  return smoothstep(0.6, 0.95, coat) * (1.0 - smoothstep(0.12, 0.26, sat)) * smoothstep(0.10, 0.24, top) * mix(0.62, 0.30, smoothstep(0.58, 0.82, top));
}

struct PaintFinishParams {
  finishOn: bool,
  pearl: bool,
  flake: f32,
  rough: f32,
  metal: f32,
  coat: f32,
}

// Shared finish decoder for surface & radiance stages so stock metallic paint and HuskPaintOverride
// presets stay strictly consistent and obey paintColor.a (repaintW == 0 => exact stock no-op).
fn paintDecodeFinish(
  m: SculptedMaterial,
  surf: SculptedSurface,
  paintFinish: vec4f,
  repaintW: f32,
) -> PaintFinishParams {
  let finishOn = paintFinish.w > 0.5 && repaintW > 0.001;
  let pearl = finishOn && paintFinish.w >= 3.0;
  let overrideFlake = clamp(paintFinish.w - select(1.0, 3.0, pearl), 0.0, 1.0);
  // Skip stock metallic flakes on solid enamel/urethane paints with tiny residual metal (<= 0.05).
  let metalGate = smoothstep(0.05, 0.20, surf.metal);
  let stockFlake = select(
    clamp(surf.metal * 0.85, 0.0, 1.0) * metalGate * smoothstep(0.05, 0.35, surf.coat),
    clamp(m.extra0.x, 0.0, 1.0),
    m.extra0.x > 0.001,
  );
  let flake = select(stockFlake, mix(stockFlake, overrideFlake, repaintW), finishOn);
  let rough = select(surf.rough, clamp(paintFinish.x, 0.045, 0.98), finishOn);
  let metal = select(surf.metal, clamp(paintFinish.y, 0.0, 1.0), finishOn);
  let coat = select(surf.coat, clamp(paintFinish.z, 0.0, 1.0), finishOn);
  return PaintFinishParams(finishOn, pearl, flake, rough, metal, coat);
}

// Paint surface micro-detail normal slope in panel space (dual-octave clearcoat orange peel).
// Called in uniform control flow; gates output internally on exterior paint material flags.
fn vehiclePbrPaintNormalSlope(
  panel: vec2f,
  fw: f32,
  m: SculptedMaterial,
  motion: vec4f,
) -> vec2f {
  var slope = vec2f(0.0);
  let fSafe = max(fw, 0.0);
  if (m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001 && fSafe < 0.5) {
    let coatWeight = clamp(mix(0.30, 1.0, clamp(m.mr.z, 0.0, 1.0)) * knobs.paint0.z, 0.0, 1.5);
    // Subtle factory-buffed clearcoat peel: long-wave (~10 mm) + 37-deg rotated fine peel (~4.5 mm).
    let longAA = 1.0 - smoothstep(0.06, 0.28, fSafe);
    let fineAA = 1.0 - smoothstep(0.025, 0.13, fSafe);
    let gLong = paintPeelGrad(panel * 2.5) * (0.0045 * longAA);
    let rotPanel = vec2f(panel.x * 0.8 - panel.y * 0.6, panel.x * 0.6 + panel.y * 0.8);
    let gFineRaw = paintPeelGrad(rotPanel * 5.6 + vec2f(17.3, 9.1)) * (0.0022 * fineAA);
    let gFine = vec2f(gFineRaw.x * 0.8 + gFineRaw.y * 0.6, -gFineRaw.x * 0.6 + gFineRaw.y * 0.8);
    slope = (gLong + gFine) * coatWeight;
  }
  return slope;
}

// Per-fragment paint material hook: HuskPaintOverride repaint with luminance-ratio AO preservation,
// finish presets, clearcoat micro-swirl roughness, metallic basecoat flop, and Beer-Lambert depth.
// Called in uniform control flow (safe for fwidth/textureSample); gates writes on paint flag.
fn vehiclePbrPaintSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
  paintColor: vec4f,
  paintFinish: vec4f,
) -> SculptedSurface {
  // Sample coarse albedo mip and coat roughness texture in uniform control flow.
  let avgTexRgb = textureSampleLevel(albedoTex, albedoSampler, vec2f(0.5), 12.0).rgb;
  let coatRmap = textureSampleLevel(coatRoughTex, paletteSampler, in.uv, 0.0).g;

  var outSurf = surf;
  let isPaint = m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001;
  if (isPaint) {
    let lumaW = vec3f(0.2126, 0.7152, 0.0722);
    let fSafe = max(fw, 0.0);

    // 1. Per-instance HuskPaintOverride repaint (strict no-op when paintColor.a <= 0).
    // Honors authored/measured paint reference luminance in m.extra0.y for texture-atlas cars,
    // falling back to coarse albedo mip * m.albedo for dedicated paint textures/factors.
    let repaintW = clamp(paintColor.a, 0.0, 1.0);
    if (repaintW > 0.001) {
      let srcLum = dot(max(outSurf.base.rgb, vec3f(0.0)), lumaW);
      let texRef = dot(max(avgTexRgb * m.albedo.rgb, vec3f(0.0)), lumaW);
      let rawRef = select(texRef, m.extra0.y, m.extra0.y > 0.002);
      let uvRatio = select(1.0, clamp(srcLum / max(rawRef, 0.002), 0.18, 1.35), rawRef > 0.002);
      let paletteRatio = clamp(dot(max(in.color.rgb, vec3f(0.0)), lumaW), 0.18, 1.35);
      let shadeRatio = select(uvRatio, paletteRatio, m.flags.z > 0.5);
      let targetRgb = max(paintColor.rgb, vec3f(0.0)) * shadeRatio;
      outSurf.base = vec4f(mix(outSurf.base.rgb, targetRgb, repaintW), outSurf.base.a);
    }

    // 2. Decode finish override (gated & blended strictly by repaintW) + workbench paint knobs.
    let fin = paintDecodeFinish(m, outSurf, paintFinish, repaintW);
    let finishBlend = repaintW;
    let rawRough = select(outSurf.rough, mix(outSurf.rough, fin.rough, finishBlend), fin.finishOn);
    let knobRough = clamp(rawRough * knobs.paint0.x + knobs.paint0.y, 0.045, 1.0);
    let r2 = knobRough * knobRough;
    // Apply curvature variance AA to overridden finish roughness without double-counting stock variance.
    outSurf.rough = clamp(select(knobRough, sqrt(sqrt(r2 * r2 + outSurf.variance)), fin.finishOn), 0.045, 1.0);
    outSurf.metal = clamp(select(outSurf.metal, mix(outSurf.metal, fin.metal, finishBlend), fin.finishOn) * knobs.paint1.x, 0.0, 1.0);
    outSurf.coat = clamp(select(outSurf.coat, mix(outSurf.coat, fin.coat, finishBlend), fin.finishOn) * knobs.paint0.z, 0.0, 1.0);
    let silver = paintSilver(outSurf.base.rgb, outSurf.coat);
    outSurf.metal = max(outSurf.metal, silver);
    outSurf.rough = mix(outSurf.rough, clamp(outSurf.rough, 0.26, 0.38), min(silver * 2.0, 1.0));

    // 3. Clearcoat roughness refinement + subtle 3D micro-swirl roughness modulation.
    let authoredCoatR = clamp(m.mr.w * coatRmap, 0.025, 1.0);
    let overrideCoatR = mix(0.16, 0.048, outSurf.coat);
    var baseCoatR = select(authoredCoatR, mix(authoredCoatR, overrideCoatR, finishBlend), fin.finishOn);
    if (knobs.paint0.w >= 0.0) {
      baseCoatR = clamp(knobs.paint0.w, 0.045, 1.0);
    }
    let swirlDelta = paintMicroSwirl(in.rest, fSafe) * outSurf.coat;
    let c2 = baseCoatR * baseCoatR;
    outSurf.coatR = clamp(sqrt(sqrt(c2 * c2 + outSurf.variance)) + swirlDelta, 0.045, 1.0);

    // 4. Dual-layer metallic basecoat flop, pearlescent shift, and Beer-Lambert clearcoat absorption.
    let toEye = u.eye.xyz - in.p;
    let v = toEye * inverseSqrt(max(dot(toEye, toEye), 1e-8));
    let nv = clamp(dot(outSurf.n, v), 0.001, 1.0);
    let oneMinusNv = 1.0 - nv;
    var baseRgb = max(outSurf.base.rgb, vec3f(0.0));

    // Metallic basecoat view-angle flop: deeper chromatic grazing shift beneath clearcoat (energy-conserving).
    let flopStrength = clamp(max(outSurf.metal * 0.72, fin.flake * 0.85), 0.0, 1.0);
    if (flopStrength > 0.001) {
      let flopCurve = pow(max(oneMinusNv, 1e-5), 1.85);
      let grazingMul = clamp(vec3f(0.46, 0.48, 0.55) + 0.30 * min(baseRgb, vec3f(1.0)), vec3f(0.0), vec3f(0.88));
      baseRgb = mix(baseRgb, baseRgb * grazingMul, flopCurve * flopStrength * 0.68);
    }

    // Pearlescent interference shift when pearl finish is enabled.
    if (fin.pearl && outSurf.coat > 0.001) {
      baseRgb = max(fn_pearl(baseRgb, nv, outSurf.coat * finishBlend), vec3f(0.0));
    }

    // Snell-refracted Beer-Lambert clearcoat absorption tinting at grazing angles (IOR 1.5 -> F0 0.04).
    // Strictly in (0, 1]: neutral face-on (nv = 1), richer translucent lacquer depth at grazing angles.
    if (outSurf.coat > 0.001) {
      let maxC = max(baseRgb.r, max(baseRgb.g, baseRgb.b));
      let minC = min(baseRgb.r, min(baseRgb.g, baseRgb.b));
      let sat = (maxC - minC) / max(maxC, 0.04);
      let normHue = clamp(baseRgb / max(maxC, 0.02), vec3f(0.18), vec3f(1.0));
      let clearTint = mix(vec3f(0.94, 0.96, 0.99), mix(vec3f(1.0), normHue, 0.55), sat);
      let beerPath = max(1.5 * inverseSqrt(1.25 + nv * nv) - 1.0, 0.0) * 3.0 * outSurf.coat;
      let coatAbsorb = pow(clamp(clearTint, vec3f(0.20), vec3f(1.0)), vec3f(beerPath));
      baseRgb *= coatAbsorb;
    }

    outSurf.base = vec4f(baseRgb, outSurf.base.a);
    // Recompute basecoat F0 so metallic specular reflections match repainted/flopped basecoat.
    outSurf.f0 = mix(vec3f(outSurf.spec), baseRgb, outSurf.metal);
  }

  {
    let surf = outSurf;
    return surf;
  }
}

// Post-combine paint radiance hook: 3D object-space distance-AA metallic micro-flake sparkle
// (with bone-space car-locked micro-normals), curvature-antialiased studio LED tube clearcoat
// ribbons, and deep clearcoat reflection contrast.
// Called in uniform control flow (safe for fwidth/textureSample); gates writes on paint flag.
fn vehiclePbrPaintRadiance(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  litEnv: SculptedLighting,
  baseLit: vec3f,
  paintFinish: vec4f,
) -> vec3f {
  // Compute object-space pixel footprint in uniform control flow before per-material branch.
  let fw = max(length(dpdx(in.rest)), length(dpdy(in.rest)));

  var outLit = baseLit;
  let isPaint = m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001;
  if (isPaint) {
    let repaintW = clamp(sculptedPose[in.car].paintColor.a, 0.0, 1.0);
    let fin = paintDecodeFinish(m, surf, paintFinish, repaintW);
    let clearF = schlickRoughF(litEnv.nv, vec3f(0.04), surf.coatR).r * surf.coat;
    let trans = 1.0 - clearF;
    let directTrans = trans * (1.0 - surf.coat * schlickF(litEnv.nl, vec3f(0.04)).r);

    // 1. 3D object-space metallic micro-flake sparkle & car-locked bone-space normal perturbation.
    // Smooth Nyquist-aligned AA fade (0.28..0.95 flake cells/pixel) prevents TAA shimmer at 1-4 m.
    let flakeFreq = 10.0;
    let cellFw = max(fw, 0.0) * flakeFreq;
    let flakeAA = 1.0 - smoothstep(0.28, 0.95, cellFw);
    let wearKeep = 1.0 - clamp(surf.wear, 0.0, 1.0);
    let flakeWeight = fin.flake * flakeAA * wearKeep * smoothstep(0.02, 0.25, max(surf.coat, surf.metal));
    if (flakeWeight > 0.001) {
      let flake = paintFlake3D(in.rest, flakeFreq);
      let disc = 1.0 - smoothstep(0.14, 0.52, flake.dist);
      let densityGate = smoothstep(0.28, 0.86, flake.seed);
      let flakeVis = disc * densityGate * flakeWeight;
      if (flakeVis > 0.0005) {
        // Transform surface normal to bone space, apply flake tilt there, then transform back to world
        // so flake orientation stays strictly locked to the car under yaw/pitch/roll (no world-Z flip).
        let pose = sculptedPose[in.car].bone[in.ids.x];
        let localNRaw = (vec4f(surf.n, 0.0) * pose).xyz;
        let localN = localNRaw * inverseSqrt(max(dot(localNRaw, localNRaw), 1e-8));
        let flakeLocalN = paintFlakeNormal(localN, flake.tilt, 0.22);
        let flakeNRaw = (pose * vec4f(flakeLocalN, 0.0)).xyz;
        let flakeN = flakeNRaw * inverseSqrt(max(dot(flakeNRaw, flakeNRaw), 1e-8));

        let nhF = clamp(dot(flakeN, litEnv.h), 0.0, 1.0);
        let flakeAlpha = mix(0.075, 0.24, smoothstep(0.15, 0.95, cellFw));
        let a2 = flakeAlpha * flakeAlpha;
        let denom = (1.0 - nhF * nhF) + a2 * nhF * nhF;
        let ndf = min(a2 / max(PI * denom * denom, 1e-5), 12.0);
        let flakeTint = mix(surf.base.rgb, vec3f(0.96, 0.98, 1.0), 0.42);
        let sunFlake = flakeTint * litEnv.sunlight * (ndf * flakeVis * directTrans * litEnv.reflGain * 0.24);

        // View-dependent subtle env/studio sparkle as flakes align with upper-hemisphere reflection.
        let hSkyRaw = litEnv.v + vec3f(0.0, 1.0, 0.0);
        let hSky = hSkyRaw * inverseSqrt(max(dot(hSkyRaw, hSkyRaw), 1e-8));
        let nhSky = clamp(dot(flakeN, hSky), 0.0, 1.0);
        let denomSky = (1.0 - nhSky * nhSky) + a2 * nhSky * nhSky;
        let skyLobe = min(a2 / max(PI * denomSky * denomSky, 1e-5), 4.0);
        let envSource = max(litEnv.sky, litEnv.lacquer * 0.65);
        let envFlake = flakeTint * envSource * (skyLobe * flakeVis * trans * trans * litEnv.reflGain * 0.08);
        outLit += sunFlake + envFlake;
      }
    }

    // 2. Deep clearcoat reflections: studio LED tube ribbons + soft-knee IOR 1.52 lacquer polish.
    if (surf.coat > 0.001) {
      if (tubeLights.header.x > 0.5) {
        let ribbonWidth = sqrt(0.013 * 0.013 + surf.variance + 0.00021);
        let energyNorm = sqrt(0.013 / ribbonWidth);
        let studioCoat = evalTubeReflection(in.p, surf.n, -litEnv.v, clearF * energyNorm, ribbonWidth) * knobs.lighting0.w;
        outLit += studioCoat * litEnv.reflGain;
      }
      // Polyurethane IOR ~1.52 reflection contrast delta (F0 0.04 -> 0.046; total Fresnel stays <= 1.0).
      let deltaCoatF = max(schlickRoughF(litEnv.nv, vec3f(0.046), surf.coatR).r - schlickRoughF(litEnv.nv, vec3f(0.04), surf.coatR).r, 0.0) * surf.coat;
      let rawPolish = litEnv.lacquer * (deltaCoatF * litEnv.reflGain);
      let polishKnee = rawPolish / (vec3f(1.0) + rawPolish * 0.35);
      outLit += polishKnee;
    }

    // 3. Outdoor night dark-core lacquer contrast (matches HSK1 #2096; daytime strictly untouched).
    let nightW = litNightWeight();
    if (litEnv.studio > 0.11 && nightW > 0.001 && surf.coat > 0.001) {
      let diffuseWash = litEnv.fill * surf.base.rgb * (1.0 - surf.metal) * (0.18 * nightW * surf.coat);
      outLit = max(outLit - min(diffuseWash, outLit * 0.25), vec3f(0.0));
    }
  }

  outLit = max(outLit, vec3f(0.0));
  {
    let baseLit = outLit;
    return baseLit;
  }
}
`
