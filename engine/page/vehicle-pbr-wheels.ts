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

// Toksvig / Kaplanyan-Hill geometric specular anti-aliasing variance in roughness-squared space.
// Pure helper so CPU/GPU tests and fragment evaluation share exact broadening invariants.
fn vehiclePbrSpecularAaVariance(dn2: f32, fw: f32, aaWeight: f32, isThinFeature: bool) -> f32 {
  let normalVar = min(0.18, max(dn2, 0.0) * 0.22) * clamp(aaWeight, 0.0, 1.0);
  let subpixelVar = smoothstep(0.14, 0.95, max(fw, 0.0)) * 0.032 * select(0.0, 1.0, isThinFeature);
  return normalVar + subpixelVar;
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
  let isTirePart = isWheel && !isRotor && !isCaliper &&
    (out.metal < 0.15 && (out.rough > 0.42 || (in.ids.w >= 24u && in.ids.w < 28u)));
  let isNonRubberWheel = isWheel && !isTirePart;
  let isCabin = m.flags.y > 0.5;
  let isPaint = m.flags.x > 0.0;
  let isGlass = m.optics.y > 0.0;
  let isGrilleOrBadge = (in.ids.x == 24u) || (in.ids.w == 23u);
  let isExteriorTrim = !isCabin && !isPaint && !isGlass;

  // Geometric Specular AA: broaden roughness on curved/subpixel wheel spokes, lugs, badges & grilles
  // while keeping wide flat painted body panels, glass & cabin crisp.
  let aaWeight = select(select(0.0, 0.85, isExteriorTrim), 1.0, isNonRubberWheel || isGrilleOrBadge);
  let totalAa = vehiclePbrSpecularAaVariance(dn2, fw, aaWeight, isNonRubberWheel || isGrilleOrBadge);
  let aaFloorRough = clamp(sqrt(0.055 * 0.055 + totalAa), 0.055, 1.0);
  if (totalAa > 0.0) {
    out.rough = clamp(sqrt(out.rough * out.rough + totalAa), 0.055, 1.0);
    out.coatR = clamp(sqrt(out.coatR * out.coatR + totalAa * 0.75), 0.065, 1.0);
    out.variance = max(out.variance, totalAa);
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

      // Local un-rotated normal & rest position in meters for radial/circumferential orientation.
      let localGeomN = (vec4f(geomN, 0.0) * pose).xyz;
      let lgnXYLen2 = dot(localGeomN.xy, localGeomN.xy);
      let hasRadialNormal = lgnXYLen2 > 0.014;
      let radialNormL = select(vec2f(1.0, 0.0), localGeomN.xy * inverseSqrt(lgnXYLen2), hasRadialNormal);
      let localP = in.rest * modelParams.scale.y;

      // Recover exact hub pivot when wheel roll is significant; otherwise blend cleanly from curved normal / tangent.
      let bodyPose = sculptedPose[in.car].bone[0u];
      let invBodyScale = 1.0 / max(length(bodyPose[0].xyz), 1e-5);
      let rBx = bodyPose[0].xyz * invBodyScale;
      let rBy = bodyPose[1].xyz * invBodyScale;
      let rWx = pose[0].xyz * invBodyScale;
      let rWy = pose[1].xyz * invBodyScale;
      let m00 = 1.0 - dot(rBx, rWx);
      let m01 = -dot(rBx, rWy);
      let m10 = -dot(rBy, rWx);
      let m11 = 1.0 - dot(rBy, rWy);
      let det2 = m00 * m11 - m01 * m10;

      var radDirL = radialNormL;
      var radialDist = abs(dot(localP.xy, radialNormL));
      if (det2 > 0.12) {
        let dWorld = (pose[3].xyz - bodyPose[3].xyz) * invBodyScale;
        let dtx = dot(rBx, dWorld);
        let dty = dot(rBy, dWorld);
        let px = (m11 * dtx - m01 * dty) / det2;
        let py = (-m10 * dtx + m00 * dty) / det2;
        let relXY = localP.xy - vec2f(px, py);
        let relLen2 = dot(relXY, relXY);
        if (relLen2 > 1e-4) {
          let invRel = inverseSqrt(relLen2);
          radDirL = relXY * invRel;
          radialDist = relLen2 * invRel;
        }
      } else if (!hasRadialNormal && abs(in.tangent.w) > 0.5) {
        let localTan = (vec4f(in.tangent.xyz, 0.0) * pose).xyz;
        let lt2 = dot(localTan.xy, localTan.xy);
        if (lt2 > 1e-6) {
          radDirL = localTan.xy * inverseSqrt(lt2);
        }
      }

      let radWorldRaw = pose[0].xyz * radDirL.x + pose[1].xyz * radDirL.y;
      let radW = radWorldRaw * inverseSqrt(max(dot(radWorldRaw, radWorldRaw), 1e-8));
      let tanWorldRaw = cross(axleW, radW);
      let tanW = tanWorldRaw * inverseSqrt(max(dot(tanWorldRaw, tanWorldRaw), 1e-8));

      if (isTirePart) {
        // ── Tire rubber: Oren-Nayar micro-roughness, matte dusty tread vs satin sidewall, legible lettering ──
        let treadW = 1.0 - smoothstep(0.28, 0.68, axialness);
        let sidewallW = smoothstep(0.50, 0.85, axialness);
        let shoulderW = clamp(1.0 - treadW - sidewallW, 0.0, 1.0);
        let baseLum = dot(out.base.rgb, vec3f(0.2126, 0.7152, 0.0722));
        let dmg = clamp(tireDamage[cornerIdx], 0.0, 1.0);
        let grime = clamp(motion.z, 0.0, 1.0);

        let authoredLetter = sidewallW * smoothstep(0.013, 0.022, baseLum) * (1.0 - smoothstep(0.12, 0.30, baseLum));
        let roughContrastLetter = smoothstep(0.52, 0.84, axialness) * smoothstep(0.58, 0.52, surfIn.rough);
        let bevelLetter = smoothstep(0.45, 0.80, axialness) * smoothstep(0.018, 0.11, dn2) * smoothstep(0.15, 0.50, outwardFacing);
        let letterMask = clamp(max(authoredLetter, max(roughContrastLetter, bevelLetter * 0.85)), 0.0, 1.0);

        let treadFloor = mix(vec3f(0.058, 0.056, 0.053), vec3f(0.080, 0.074, 0.065), grime * 0.75 + dmg * 0.45);
        let sidewallFloor = mix(vec3f(0.034, 0.035, 0.038), vec3f(0.050, 0.049, 0.048), grime * 0.40);
        let letterFloor = vec3f(0.086, 0.090, 0.098);
        var rubberBase = mix(sidewallFloor, treadFloor, treadW + shoulderW * 0.35);
        rubberBase = mix(rubberBase, letterFloor, letterMask);

        let darkLiftMask = 1.0 - smoothstep(0.025, 0.14, baseLum);
        var tireCol = mix(out.base.rgb, max(out.base.rgb, rubberBase), darkLiftMask);

        let fineDetail = 1.0 - smoothstep(0.08, 0.42, fw);
        let microGrain = (finishHash(floor(in.rest.xy * 18.0 + vec2f(in.rest.z * 7.0, 0.0))).x - 0.5) * 0.08;
        let treadRib = sin(localP.z * 115.0) * 0.055 * treadW;
        tireCol *= 1.0 + (microGrain - treadRib) * fineDetail * (1.0 - letterMask * 0.6);

        var tireRough = mix(0.67, 0.91, treadW + shoulderW * 0.45);
        tireRough = mix(tireRough, 0.50, letterMask);
        tireRough = clamp(mix(tireRough, 0.94, dmg * 0.35 + grime * 0.15 * treadW), 0.44, 0.97);

        // Fujii Oren-Nayar micro-rough diffuse retro-reflection (normalized to preserve hemispherical albedo).
        let l = u.sun.xyz;
        let nl = max(dot(geomN, l), 0.0);
        let nv = max(dot(geomN, v), 0.001);
        let sigma2 = tireRough * tireRough;
        let onA = 1.0 - 0.5 * (sigma2 / (sigma2 + 0.33));
        let onB = 0.45 * (sigma2 / (sigma2 + 0.09));
        let sOn = dot(l, v) - nl * nv;
        let tOn = select(1.0, max(nl, nv), sOn > 0.0);
        let orenNayar = clamp((onA + onB * max(0.0, sOn) / max(tOn, 1e-4)) / max(onA, 0.60), 0.85, 1.32);
        tireCol *= mix(1.0, orenNayar, 0.65);

        out.base = vec4f(clamp(tireCol, vec3f(0.0), vec3f(1.0)), out.base.a);
        out.rough = tireRough;
        out.metal = 0.0;
        out.coat = 0.0;
        out.spec = mix(0.032, 0.044, max(sidewallW * 0.6, letterMask));
        out.f0 = vec3f(out.spec);
        out.pile = max(out.pile, vec3f(0.095, 0.100, 0.112) * (0.25 + 0.65 * max(sidewallW, shoulderW * 0.75) + 0.30 * letterMask));
        out.ao = mix(0.82, 1.18, max(outward, 1.0 - axialness));
      } else if (isRotor) {
        // ── Brake rotor: radial lathe-turned cast-iron/steel disc grooves + anisotropic GGX ──
        let fineDetail = 1.0 - smoothstep(0.08, 0.45, fw);
        let isFrictionRing = out.metal > 0.40 || dot(out.base.rgb, vec3f(0.2126, 0.7152, 0.0722)) > 0.07;
        if (isFrictionRing) {
          let latheWave = sin(radialDist * 380.0);
          let latheHash = finishHash(vec2f(floor(radialDist * 260.0), 7.0)).x - 0.5;
          let grooveMod = (latheWave * 0.055 + latheHash * 0.075) * fineDetail;
          out.base = vec4f(clamp(max(out.base.rgb, vec3f(0.21, 0.215, 0.225)) * (1.0 + grooveMod), vec3f(0.0), vec3f(1.0)), out.base.a);
          out.metal = max(out.metal, 0.86);
          out.coat = min(out.coat, 0.08);

          out.n = normalize(out.n + radW * (latheWave * 0.05 * fineDetail));
          let anisoTan = cross(tanW, v);
          let anisoTanLen2 = dot(anisoTan, anisoTan);
          if (anisoTanLen2 > 1e-6) {
            var anisoNorm = cross(anisoTan, tanW) * inverseSqrt(anisoTanLen2);
            if (dot(anisoNorm, out.n) < 0.0) { anisoNorm = -anisoNorm; }
            out.n = normalize(mix(out.n, anisoNorm, 0.34 * (0.45 + 0.55 * fineDetail)));
          }

          let l = u.sun.xyz;
          let hvRaw = l + v;
          let hv = hvRaw * inverseSqrt(max(dot(hvRaw, hvRaw), 1e-8));
          let radSurfRaw = cross(out.n, tanW);
          let radSurfLen2 = dot(radSurfRaw, radSurfRaw);
          let baseR = clamp(max(out.rough, 0.25), 0.22, 0.58);
          var anisoR = baseR;
          if (radSurfLen2 > 1e-6) {
            let radSurf = radSurfRaw * inverseSqrt(radSurfLen2);
            let ht = dot(hv, tanW);
            let hr = dot(hv, radSurf);
            let hPerp2 = ht * ht + hr * hr;
            if (hPerp2 > 1e-5) {
              let cos2Phi = (ht * ht) / hPerp2;
              let sin2Phi = 1.0 - cos2Phi;
              let alphaT = clamp(baseR * baseR * 0.48, 0.018, 0.42);
              let alphaR = clamp(baseR * baseR * 1.75, 0.09, 0.92);
              let invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR);
              anisoR = clamp(sqrt(inverseSqrt(max(invA2, 1e-5))), max(0.11, baseR * 0.62), 0.85);
            }
          }
          out.rough = max(max(anisoR, out.rough * 0.68), aaFloorRough);
          out.aniso = 0.78;
          out.f0 = clamp(mix(vec3f(out.spec), out.base.rgb, out.metal), vec3f(0.0), vec3f(1.0));
        }
        out.ao = mix(0.88, 1.44, outward);
      } else if (isCaliper) {
        // ── Brake caliper (role == 5u): crisp glossy clearcoat enamel + readable wheel-well contrast ──
        if (out.metal < 0.55) {
          out.coat = max(out.coat, 0.90);
          out.coatR = clamp(max(out.coatR, 0.070), 0.065, 0.42);
          out.rough = clamp(out.rough, 0.14, 0.55);
        } else {
          out.coat = max(out.coat, 0.55);
          out.coatR = clamp(max(out.coatR, 0.095), 0.065, 0.48);
        }
        out.ao = mix(0.92, 1.48, outward);
        out.pile = max(out.pile, vec3f(0.032, 0.034, 0.038) * outward);
      } else {
        // ── Machined / diamond-cut alloy spokes, lugs, center caps & painted rims ──
        if (out.metal > 0.70) {
          let fineDetail = 1.0 - smoothstep(0.08, 0.45, fw);
          let anisoTan = cross(tanW, v);
          let anisoTanLen2 = dot(anisoTan, anisoTan);
          if (anisoTanLen2 > 1e-6) {
            var anisoNorm = cross(anisoTan, tanW) * inverseSqrt(anisoTanLen2);
            if (dot(anisoNorm, out.n) < 0.0) { anisoNorm = -anisoNorm; }
            out.n = normalize(mix(out.n, anisoNorm, 0.18 * (0.4 + 0.6 * fineDetail)));
          }
          let l = u.sun.xyz;
          let hvRaw = l + v;
          let hv = hvRaw * inverseSqrt(max(dot(hvRaw, hvRaw), 1e-8));
          let radSurfRaw = cross(out.n, tanW);
          let radSurfLen2 = dot(radSurfRaw, radSurfRaw);
          if (radSurfLen2 > 1e-6) {
            let radSurf = radSurfRaw * inverseSqrt(radSurfLen2);
            let ht = dot(hv, tanW);
            let hr = dot(hv, radSurf);
            let hPerp2 = ht * ht + hr * hr;
            if (hPerp2 > 1e-5) {
              let cos2Phi = (ht * ht) / hPerp2;
              let sin2Phi = 1.0 - cos2Phi;
              let a0 = out.rough * out.rough;
              let alphaT = clamp(a0 * 0.68, 0.012, 0.55);
              let alphaR = clamp(a0 * 1.38, 0.024, 0.90);
              let invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR);
              let anisoR = clamp(sqrt(inverseSqrt(max(invA2, 1e-5))), max(0.08, out.rough * 0.78), 0.95);
              out.rough = max(max(anisoR, out.rough * 0.80), aaFloorRough);
            }
          }
          let metalFloor = vec3f(0.068, 0.072, 0.078) * outward;
          out.base = vec4f(clamp(max(out.base.rgb, metalFloor), vec3f(0.0), vec3f(1.0)), out.base.a);
          out.coat = max(out.coat, 0.70);
          out.coatR = clamp(max(out.coatR, 0.075), 0.065, 0.45);
          out.aniso = 0.52;
          out.f0 = clamp(mix(vec3f(out.spec), out.base.rgb, out.metal), vec3f(0.0), vec3f(1.0));
        } else {
          out.coat = max(out.coat, select(0.28, 0.68, out.rough < 0.36));
          out.coatR = clamp(max(out.coatR, 0.085), 0.065, 0.48);
        }
        out.ao = mix(0.88, 1.46, outward);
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
