// Vehicle-agnostic sculpted-car wheels, tires & brakes WGSL hooks (#2163, #2183).
// Wave 2.2: tire rubber Oren-Nayar micro-roughness & sidewall sheen, wheel-well ambient/IBL lift,
// radial lathe-turned brake rotor & diamond-cut spoke anisotropy, caliper clearcoat enamel,
// blackbody thermal rotor glow, and geometric specular AA for thin spokes, lugs, badges & grilles.
// Evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// Called in uniform control flow so `dpdx`/`dpdy` are always legal before wheel-bone checks.
// Supports both 28-bone split hub rotors (bones 16..19) and legacy *_Roll rotor fallback (bones 4, 6, 8, 10).

export const VEHICLE_PBR_WHEELS_WGSL = /* wgsl */ `
// Returns true when boneIdx belongs to a wheel fixed/roll bone (3..10) or split hub rotor (16..19).
fn vehiclePbrIsWheelBone(boneIdx: u32) -> bool {
  return (boneIdx >= 3u && boneIdx < 11u) || (boneIdx >= 16u && boneIdx < 20u);
}

// Resolves wheel corner index (0=FL, 1=FR, 2=RL, 3=RR) for wheel fixed/roll bones (3..10)
// and split hub-mounted rotor bones (16..19).
fn vehiclePbrWheelCorner(boneIdx: u32) -> u32 {
  var corner = 0u;
  if (boneIdx >= 16u && boneIdx < 20u) {
    corner = boneIdx - 16u;
  } else if (boneIdx >= 3u && boneIdx < 11u) {
    corner = min((boneIdx - 3u) / 2u, 3u);
  }
  return corner;
}

// Kaplanyan-Hill geometric specular anti-aliasing in roughness^4 space (matching vehicle-pbr-compose.ts
// slope 0.12 with a raised cap for trim, wheel spokes, lugs, badges & grilles) plus thin-feature
// subpixel footprint AA. Pure helpers so CPU/GPU tests and fragment evaluation share exact invariants.
fn vehiclePbrSpecularAaCurv4(dn2: f32, aaWeight: f32) -> f32 {
  return min(0.045 * clamp(aaWeight, 0.0, 1.0), max(dn2, 0.0) * 0.12);
}

fn vehiclePbrSpecularAaSubpixel(fw: f32, isThinFeature: bool) -> f32 {
  return smoothstep(0.14, 0.95, max(fw, 0.0)) * 0.032 * select(0.0, 1.0, isThinFeature);
}

// Single-exit wheel, tire, rotor, caliper & geometric specular-AA evaluator (all derivatives computed
// by caller in uniform control flow).
fn vehiclePbrWheelSurfaceEval(
  in: SculptedV,
  m: SculptedMaterial,
  surfIn: SculptedSurface,
  fw: f32,
  motion: vec4f,
  rotorHeat: vec4f,
  tireDamage: vec4f,
  dn2: f32,
) -> SculptedSurface {
  var out = surfIn;
  let isWheel = vehiclePbrIsWheelBone(in.ids.x);
  let isRotor = isWheel && (in.ids.z == 4u);
  let isCaliper = isWheel && (in.ids.z == 5u);
  let hasExplicitWheelPart = (in.ids.w >= 28u && in.ids.w < 36u);
  let isExplicitTirePart = (in.ids.w >= 24u && in.ids.w < 28u);
  let isTirePart = isWheel && !isRotor && !isCaliper &&
    (isExplicitTirePart || (!hasExplicitWheelPart && out.metal < 0.10 && out.rough > 0.55 && out.coat < 0.05));
  let isNonRubberWheel = isWheel && !isTirePart;
  let isCabin = m.flags.y > 0.5;
  let isPaint = m.flags.x > 0.0;
  let isGlass = m.optics.y > 0.0;
  let isGrilleOrBadge = (in.ids.x == 24u) || (in.ids.w == 23u);
  let isExteriorTrim = !isCabin && !isPaint && !isGlass;

  // Geometric Specular AA: keep compose's single rough^4 curvature estimator (slope 0.12) while
  // extending its cap for curved trim, wheel spokes, lugs, badges & grilles (never double-counting
  // surfIn.variance) and adding thin-feature subpixel footprint AA. Wide painted body panels,
  // glass & cabin stay untouched.
  let aaWeight = select(select(0.0, 0.85, isExteriorTrim), 1.0, isNonRubberWheel || isGrilleOrBadge);
  let curvVar4 = vehiclePbrSpecularAaCurv4(dn2, aaWeight);
  let extraCurv4 = max(curvVar4 - surfIn.variance, 0.0);
  let subpixelVar = vehiclePbrSpecularAaSubpixel(fw, isNonRubberWheel || isGrilleOrBadge);
  let totalCurv4 = max(surfIn.variance, curvVar4);
  let curvFloor = pow(0.055 * 0.055 * 0.055 * 0.055 + totalCurv4, 0.25);
  let aaFloorRough = clamp(sqrt(curvFloor * curvFloor + subpixelVar), 0.055, 1.0);
  if (extraCurv4 > 0.0 || subpixelVar > 0.0) {
    let rCurv = pow(pow(out.rough, 4.0) + extraCurv4, 0.25);
    let cCurv = pow(pow(out.coatR, 4.0) + extraCurv4 * 0.75, 0.25);
    out.rough = clamp(sqrt(rCurv * rCurv + subpixelVar), 0.055, 1.0);
    out.coatR = clamp(sqrt(cCurv * cCurv + subpixelVar * 0.75), 0.065, 1.0);
    out.variance = max(out.variance, totalCurv4);
  }

  if (isWheel) {
    let cornerIdx = vehiclePbrWheelCorner(in.ids.x);
    let pose = sculptedPose[in.car].bone[in.ids.x];
    let axleRaw = pose[2].xyz;
    let axleLen2 = dot(axleRaw, axleRaw);
    if (axleLen2 > 1e-8) {
      let axleW = axleRaw * inverseSqrt(axleLen2);
      let isRightSide = (cornerIdx == 1u) || (cornerIdx == 3u);
      let outwardAxleW = axleW * select(-1.0, 1.0, isRightSide);
      let toEye = u.eye.xyz - in.p;
      let v = toEye * inverseSqrt(max(dot(toEye, toEye), 1e-8));
      let nLen2 = dot(in.n, in.n);
      let geomN = select(axleW, in.n * inverseSqrt(nLen2), nLen2 > 1e-8);
      let axialness = abs(dot(geomN, axleW));
      let outwardFacing = dot(geomN, outwardAxleW);
      let outward = smoothstep(-0.18, 0.48, outwardFacing);

      // Car-chassis wheel-arch occlusion frame (bone[0] never rolls or steers with the wheel):
      // darkening follows the overhanging fender lip and recessed inner wheel well in car space,
      // normalized by the vehicle's wheel hub height / radius (modelParams.scale.w, fallback 0.35 m)
      // so canopy scaling stays consistent from scooters to buses. When detached (bone[0] zeroed),
      // hasBody is false: no fender canopy applies and outward facing falls back to the wheel's axle.
      let bodyPose = sculptedPose[in.car].bone[0u];
      let bodyScale2Raw = dot(bodyPose[0].xyz, bodyPose[0].xyz);
      let hasBody = bodyScale2Raw > 1e-6;
      let invBodyScale = inverseSqrt(max(bodyScale2Raw, 1e-8));
      let bodyUpW = bodyPose[1].xyz * invBodyScale;
      let bodySideW = bodyPose[2].xyz * invBodyScale;
      let carOutwardW = bodySideW * select(-1.0, 1.0, isRightSide);
      let relBodyW = in.p - bodyPose[3].xyz;
      let carY = dot(relBodyW, bodyUpW) * invBodyScale;
      let carOutNormal = dot(geomN, carOutwardW);
      let carUpNormal = dot(geomN, bodyUpW);
      let wheelHubY = select(0.35, modelParams.scale.w, modelParams.scale.w > 0.05);
      let archNormY = (carY - wheelHubY) / max(wheelHubY, 0.08);
      let carOutward = select(outward, smoothstep(-0.22, 0.50, carOutNormal), hasBody);
      let topCanopy = select(0.0, smoothstep(-0.10, 1.0, archNormY), hasBody);
      let upIntoFender = select(0.0, smoothstep(-0.10, 0.75, carUpNormal), hasBody);

      // Normalize local geometric normal after inverse-pose transform so bone scale never skews tilt tests.
      let localGeomRaw = (vec4f(geomN, 0.0) * pose).xyz;
      let localGeomLen2 = dot(localGeomRaw, localGeomRaw);
      let localGeomN = select(vec3f(0.0, 0.0, 1.0), localGeomRaw * inverseSqrt(localGeomLen2), localGeomLen2 > 1e-8);
      let lgnXYLen2 = dot(localGeomN.xy, localGeomN.xy);
      let hasRadialNormal = lgnXYLen2 > 0.014;
      let radialNormL = select(vec2f(1.0, 0.0), localGeomN.xy * inverseSqrt(lgnXYLen2), hasRadialNormal);
      let localP = in.rest * modelParams.scale.y;

      // Compare against matching fixed knuckle bone (3 + 2*corner) so steering & suspension cancel identically.
      let fixedPose = sculptedPose[in.car].bone[3u + 2u * cornerIdx];
      let fixedScale = max(length(fixedPose[0].xyz), 1e-5);
      let invFixedScale = 1.0 / fixedScale;
      let rFx = fixedPose[0].xyz * invFixedScale;
      let rFy = fixedPose[1].xyz * invFixedScale;
      let rWx = pose[0].xyz * invFixedScale;
      let rWy = pose[1].xyz * invFixedScale;
      let m00 = 1.0 - dot(rFx, rWx);
      let m01 = -dot(rFx, rWy);
      let m10 = -dot(rFy, rWx);
      let m11 = 1.0 - dot(rFy, rWy);
      let det2 = m00 * m11 - m01 * m10;

      var radDirL = radialNormL;
      var radialDist = abs(dot(localP.xy, radialNormL));
      var hasHubCenter = hasRadialNormal;
      if (det2 > 0.0006) {
        let dWorld = (pose[3].xyz - fixedPose[3].xyz) * invFixedScale;
        let dtx = dot(rFx, dWorld);
        let dty = dot(rFy, dWorld);
        let px = (m11 * dtx - m01 * dty) / det2;
        let py = (-m10 * dtx + m00 * dty) / det2;
        let relXY = localP.xy - vec2f(px, py);
        let relLen2 = dot(relXY, relXY);
        if (relLen2 > 1e-4) {
          let invRel = inverseSqrt(relLen2);
          radDirL = relXY * invRel;
          radialDist = relLen2 * invRel;
          hasHubCenter = true;
        }
      } else if (!hasRadialNormal && abs(in.tangent.w) > 0.5) {
        let localTan = (vec4f(in.tangent.xyz, 0.0) * pose).xyz;
        let lt2 = dot(localTan.xy, localTan.xy);
        if (lt2 > 1e-6) {
          radDirL = localTan.xy * inverseSqrt(lt2);
          hasHubCenter = true;
        }
      }
      let grooveVis = clamp(max(smoothstep(0.0006, 0.004, det2), select(0.0, 1.0, hasHubCenter)), 0.0, 1.0);

      let radWorldRaw = pose[0].xyz * radDirL.x + pose[1].xyz * radDirL.y;
      let radW = radWorldRaw * inverseSqrt(max(dot(radWorldRaw, radWorldRaw), 1e-8));
      let tanWorldRaw = cross(axleW, radW);
      let tanW = tanWorldRaw * inverseSqrt(max(dot(tanWorldRaw, tanWorldRaw), 1e-8));

      if (isTirePart) {
        // ── Tire rubber: scale-preserving dark lift, matte tread vs satin sidewall, close-up embossed lettering ──
        let treadW = 1.0 - smoothstep(0.28, 0.68, axialness);
        let sidewallW = smoothstep(0.50, 0.85, axialness);
        let shoulderW = clamp(1.0 - treadW - sidewallW, 0.0, 1.0);
        let baseLum = dot(out.base.rgb, vec3f(0.2126, 0.7152, 0.0722));
        let dmg = clamp(tireDamage[cornerIdx], 0.0, 1.0);
        let gr = clamp(motion.z, 0.0, 1.0);

        // Close-up embossed bevel relief fades cleanly before subpixel distances so far sidewalls never brighten.
        let closeRelief = 1.0 - smoothstep(0.08, 0.28, fw);
        let bevelLetter = smoothstep(0.45, 0.80, axialness) * smoothstep(0.015, 0.10, dn2) *
          smoothstep(0.15, 0.50, outwardFacing) * closeRelief;
        let authoredBrightLetter = sidewallW * smoothstep(0.035, 0.14, baseLum);
        let letterContrast = clamp(max(bevelLetter, authoredBrightLetter * 0.5), 0.0, 1.0);

        let treadFloor = mix(vec3f(0.050, 0.048, 0.046), vec3f(0.072, 0.066, 0.058), gr * 0.75 + dmg * 0.45);
        let sidewallFloor = mix(vec3f(0.028, 0.029, 0.032), vec3f(0.044, 0.043, 0.042), gr * 0.40);
        let tw = treadW + shoulderW * 0.35;
        let rubberFloor = mix(sidewallFloor, treadFloor, tw);

        // Scale dark rubber while preserving authored luminance ratios between sidewall & molded lettering.
        let darkLiftMask = 1.0 - smoothstep(0.028, 0.16, baseLum);
        var tireCol = mix(out.base.rgb, max(out.base.rgb * 2.15, rubberFloor), darkLiftMask);
        tireCol *= 1.0 + 0.35 * bevelLetter;

        // Nyquist-aligned fades for 1.4 mm micro-grain and 5.5 cm tread ribs.
        let grainDetail = 1.0 - smoothstep(0.015, 0.055, fw);
        let ribDetail = 1.0 - smoothstep(0.15, 0.55, fw);
        let microGrain = (finishHash(floor(in.rest.xy * 18.0 + vec2f(in.rest.z * 7.0, 0.0))).x - 0.5) * 0.08 * grainDetail;
        let treadRib = sin(localP.z * 115.0) * 0.055 * treadW * ribDetail;
        tireCol *= 1.0 + (microGrain - treadRib) * (1.0 - letterContrast * 0.6);

        var tireRough = mix(0.67, 0.91, treadW + shoulderW * 0.45);
        tireRough = mix(tireRough, 0.52, bevelLetter * 0.85);
        tireRough = clamp(mix(tireRough, 0.94, dmg * 0.35 + gr * 0.15 * treadW), 0.44, 0.97);

        out.base = vec4f(clamp(tireCol, vec3f(0.0), vec3f(1.0)), out.base.a);
        out.rough = tireRough;
        out.metal = 0.0;
        out.coat = 0.0;
        out.spec = mix(0.032, 0.044, max(sidewallW * 0.6, letterContrast));
        out.f0 = vec3f(out.spec);
        out.pile = max(out.pile, vec3f(0.095, 0.100, 0.112) * (0.25 + 0.65 * max(sidewallW, shoulderW * 0.75) + 0.30 * letterContrast));
        let tireBaseAo = mix(0.46, 0.94, max(carOutward, (1.0 - axialness) * 0.45));
        let tireArch = 1.0 - topCanopy * mix(0.28, 0.56, max(upIntoFender, (1.0 - carOutward) * 0.65));
        out.ao = clamp(tireBaseAo * tireArch, 0.30, 1.0);
      } else if (isRotor) {
        // ── Brake rotor: radial lathe-turned disc grooves + energy-conserving anisotropic GGX ──
        let latheDetail = (1.0 - smoothstep(0.06, 0.25, fw)) * grooveVis;
        let baseLum = dot(out.base.rgb, vec3f(0.2126, 0.7152, 0.0722));
        let isFrictionRing = out.metal > 0.60 && baseLum > 0.12;
        if (isFrictionRing) {
          let latheWave = sin(radialDist * 380.0);
          let latheHash = finishHash(vec2f(floor(radialDist * 260.0), 7.0)).x - 0.5;
          let grooveMod = (latheWave * 0.055 + latheHash * 0.075) * latheDetail;
          out.base = vec4f(clamp(out.base.rgb * (1.0 + grooveMod), vec3f(0.0), vec3f(1.0)), out.base.a);
          out.metal = max(out.metal, 0.86);
          out.coat = min(out.coat, 0.08);

          out.n = normalize(out.n + radW * (latheWave * 0.05 * latheDetail));
          let anisoTan = cross(tanW, v);
          let anisoTanLen2 = dot(anisoTan, anisoTan);
          if (anisoTanLen2 > 1e-6 && grooveVis > 0.01) {
            var anisoNorm = cross(anisoTan, tanW) * inverseSqrt(anisoTanLen2);
            if (dot(anisoNorm, out.n) < 0.0) { anisoNorm = -anisoNorm; }
            out.n = normalize(mix(out.n, anisoNorm, 0.24 * grooveVis * (0.35 + 0.65 * latheDetail)));
          }

          let l = u.sun.xyz;
          let sunDirW = smoothstep(0.02, 0.18, max(dot(geomN, l), 0.0)) * smoothstep(0.01, 0.12, u.sun.w);
          let hvRaw = l + v;
          let hv = hvRaw * inverseSqrt(max(dot(hvRaw, hvRaw), 1e-8));
          let radSurfRaw = cross(out.n, tanW);
          let radSurfLen2 = dot(radSurfRaw, radSurfRaw);
          let baseR = clamp(max(out.rough, 0.25), 0.22, 0.58);
          let a0 = baseR * baseR;
          var anisoR = baseR;
          if (radSurfLen2 > 1e-6 && sunDirW > 0.001 && grooveVis > 0.01) {
            let radSurf = radSurfRaw * inverseSqrt(radSurfLen2);
            let ht = dot(hv, tanW);
            let hr = dot(hv, radSurf);
            let hPerp2 = ht * ht + hr * hr;
            if (hPerp2 > 1e-5) {
              let cos2Phi = (ht * ht) / hPerp2;
              let sin2Phi = 1.0 - cos2Phi;
              let alphaT = clamp(a0 * 0.52, 0.012, 0.45);
              let alphaR = clamp(a0 * 1.92, 0.04, 0.96);
              let invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR);
              let alphaEff = clamp(inverseSqrt(max(invA2, 1e-5)), 0.012, 0.96);
              let isoMean = sqrt(alphaT * alphaR);
              let tailBlend = hPerp2 / max(hPerp2 + alphaT * alphaR, 1e-6);
              let alphaAniso = mix(isoMean, alphaEff, tailBlend);
              let alphaOut = mix(a0, alphaAniso, sunDirW * grooveVis);
              anisoR = clamp(sqrt(alphaOut), max(0.11, baseR * 0.65), 0.95);
            }
          }
          out.rough = max(anisoR, aaFloorRough);
          out.aniso = 0.78 * grooveVis;
          out.f0 = clamp(mix(vec3f(out.spec), out.base.rgb, out.metal), vec3f(0.0), vec3f(1.0));
        }
        let rotorArch = 1.0 - topCanopy * mix(0.24, 0.46, max(upIntoFender, 1.0 - carOutward));
        out.ao = clamp(mix(0.38, 0.88, carOutward) * rotorArch, 0.30, 1.0);
      } else if (isCaliper) {
        // ── Brake caliper (role == 5u): crisp glossy clearcoat enamel + readable wheel-well contrast ──
        if (out.metal < 0.55) {
          let enamelCoatR = clamp(min(surfIn.coatR, 0.082), 0.065, 0.12);
          out.coat = max(out.coat, 0.90);
          let enamelCoatCurv = pow(pow(enamelCoatR, 4.0) + totalCurv4 * 0.75, 0.25);
          out.coatR = clamp(sqrt(enamelCoatCurv * enamelCoatCurv + subpixelVar * 0.75), 0.065, 0.42);
          out.rough = clamp(out.rough, 0.14, 0.55);
        } else {
          out.coat = max(out.coat, 0.55);
          out.coatR = clamp(max(out.coatR, 0.095), 0.065, 0.48);
        }
        let caliperArch = 1.0 - topCanopy * mix(0.20, 0.42, max(upIntoFender, 1.0 - carOutward));
        out.ao = clamp(mix(0.44, 0.94, carOutward) * caliperArch, 0.34, 1.0);
        out.pile = max(out.pile, vec3f(0.032, 0.034, 0.038) * outward);
      } else {
        // ── Machined / diamond-cut alloy spokes, lugs, center caps & painted rims ──
        if (out.metal > 0.70) {
          let spokeDetail = (1.0 - smoothstep(0.06, 0.28, fw)) * grooveVis;
          let anisoTan = cross(tanW, v);
          let anisoTanLen2 = dot(anisoTan, anisoTan);
          if (anisoTanLen2 > 1e-6 && grooveVis > 0.01) {
            var anisoNorm = cross(anisoTan, tanW) * inverseSqrt(anisoTanLen2);
            if (dot(anisoNorm, out.n) < 0.0) { anisoNorm = -anisoNorm; }
            out.n = normalize(mix(out.n, anisoNorm, 0.14 * grooveVis * (0.35 + 0.65 * spokeDetail)));
          }
          let l = u.sun.xyz;
          let sunDirW = smoothstep(0.02, 0.18, max(dot(geomN, l), 0.0)) * smoothstep(0.01, 0.12, u.sun.w);
          let hvRaw = l + v;
          let hv = hvRaw * inverseSqrt(max(dot(hvRaw, hvRaw), 1e-8));
          let radSurfRaw = cross(out.n, tanW);
          let radSurfLen2 = dot(radSurfRaw, radSurfRaw);
          if (radSurfLen2 > 1e-6 && sunDirW > 0.001 && grooveVis > 0.01) {
            let radSurf = radSurfRaw * inverseSqrt(radSurfLen2);
            let ht = dot(hv, tanW);
            let hr = dot(hv, radSurf);
            let hPerp2 = ht * ht + hr * hr;
            if (hPerp2 > 1e-5) {
              let cos2Phi = (ht * ht) / hPerp2;
              let sin2Phi = 1.0 - cos2Phi;
              let a0 = out.rough * out.rough;
              let alphaT = clamp(a0 * 0.72, 0.010, 0.55);
              let alphaR = clamp(a0 * 1.39, 0.020, 0.92);
              let invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR);
              let alphaEff = clamp(inverseSqrt(max(invA2, 1e-5)), 0.010, 0.95);
              let isoMean = sqrt(alphaT * alphaR);
              let tailBlend = hPerp2 / max(hPerp2 + alphaT * alphaR, 1e-6);
              let alphaAniso = mix(isoMean, alphaEff, tailBlend);
              let alphaOut = mix(a0, alphaAniso, sunDirW * grooveVis);
              let anisoR = clamp(sqrt(alphaOut), max(0.08, out.rough * 0.80), 0.95);
              out.rough = max(anisoR, aaFloorRough);
            }
          }
          // Physically valid dark-gunmetal reflectance floor keeps outward spokes readable day & night with AO <= 1.0.
          let metalFloor = vec3f(0.088, 0.093, 0.100) * outward;
          out.base = vec4f(clamp(max(out.base.rgb, metalFloor), vec3f(0.0), vec3f(1.0)), out.base.a);
          out.coat = max(out.coat, 0.70);
          out.coatR = clamp(max(out.coatR, 0.075), 0.065, 0.45);
          out.aniso = 0.52 * grooveVis;
          out.f0 = clamp(mix(vec3f(out.spec), out.base.rgb, out.metal), vec3f(0.0), vec3f(1.0));
        } else {
          out.coat = max(out.coat, select(0.28, 0.68, out.rough < 0.36));
          out.coatR = clamp(max(out.coatR, 0.085), 0.065, 0.48);
        }
        let rimArch = 1.0 - topCanopy * mix(0.22, 0.48, max(upIntoFender, 1.0 - carOutward));
        out.ao = clamp(mix(0.38, 0.98, carOutward) * rimArch, 0.30, 1.0);
        out.pile = max(out.pile, vec3f(0.036, 0.039, 0.045) * outward * mix(0.45, 1.0, out.metal));
      }
    }
  }

  return out;
}

// Per-fragment wheel/tire/brake surface hook (Wave 2.2: rubber, radial anisotropy, specular AA).
// Called in uniform control flow (safe for dpdx/dpdy/textureSample); derivatives computed before branching.
fn vehiclePbrWheelSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surfIn: SculptedSurface,
  fw: f32,
  motion: vec4f,
  rotorHeat: vec4f,
  tireDamage: vec4f,
) -> SculptedSurface {
  let dnDx = dpdx(surfIn.n);
  let dnDy = dpdy(surfIn.n);
  let dn2 = dot(dnDx, dnDx) + dot(dnDy, dnDy);
  let surf = vehiclePbrWheelSurfaceEval(in, m, surfIn, fw, motion, rotorHeat, tireDamage, dn2);
  return surf;
}

// Physically-based blackbody thermal brake rotor incandescence (role == 4u) keyed by wheel corner index:
// cold (<=0.18) -> dull cherry (~850K) -> vivid cherry-red (~1100K) -> bright orange-amber (~1350K).
fn vehiclePbrRotorEmissive(in: SculptedV, rotorHeat: vec4f) -> vec3f {
  var em = vec3f(0.0);
  if (in.ids.z == 4u) {
    let cornerIdx = vehiclePbrWheelCorner(in.ids.x);
    let rawHeat = rotorHeat[cornerIdx];
    let heat = clamp(select(0.0, rawHeat, rawHeat == rawHeat), 0.0, 1.0);
    let t = smoothstep(0.18, 1.0, heat);
    let cherry = vec3f(0.42, 0.014, 0.002);
    let orangeRed = vec3f(1.35, 0.165, 0.009);
    let brightOrange = vec3f(2.55, 0.56, 0.038);
    let mid = mix(cherry, orangeRed, smoothstep(0.0, 0.55, t));
    let blackbody = mix(mid, brightOrange, smoothstep(0.48, 1.0, t));
    let intensity = t * t * (0.55 + 0.45 * t);
    em = blackbody * intensity;
  }
  return em;
}
`
