// Vehicle-agnostic sculpted-car physical destruction & wear WGSL hooks (#2163, #2180).
// Wave 1.3b implements:
//   - Crash-grid vertex crumple guarded by `SCULPTED_CRASH_DEFORM` (zero texture reads when intact)
//   - Finite-difference cofactor normals (reusing `carCrashBend` math) + forward-gradient tangents
//     `J * t` re-orthogonalized against the bent normal with pole-safe fallback on tangent-free meshes
//   - Vehicle-agnostic hood V-fold (`partId == 3u`) & front bumper/grille nose-collapse (`partId == 1u`)
//     weighting with strict cabin (`partId == 10u`, bones `11..15`) & wheel/rotor (`bones 3..10, 16..19`,
//     `partId 24..35`) non-deformation guards
//   - COLOR-only `vehicleDamagePrevPosition` sampling `prevCrashGrid` for accurate impact-frame TAA velocity
//   - Metallic-clearcoat paint wear (`vehicleDamagePaintWear`) adapting `CRASH_SHADING_WGSL`'s
//     `deformPaintSeen` for clearcoat stripping, crazing, dark primer & anisotropic bare-steel scrapes
// Wave 3.2 (spiderweb glass cracking) and Wave 3.5 (deflated tire contact-patch squash) evolve
// the remaining hooks in this file without altering the frozen pipeline layout.
// Zero vehicle-specific constants or runtime WGSL interpolations live here.

/** Frozen physical & AA tuning constants mirroring the literals inside `VEHICLE_DAMAGE_WGSL`. */
export const VEHICLE_DAMAGE_SPEC = Object.freeze({
  strainNoopEps: 0.001,
  frontBumperPartId: 1,
  hoodPartId: 3,
  cockpitPartId: 10,
  tirePartMin: 24,
  hubPartMax: 35,
  wheelBoneMin: 3,
  wheelBoneMax: 10,
  cabinBoneMin: 11,
  cabinBoneMax: 15,
  rotorBoneMin: 16,
  rotorBoneMax: 19,
  panelFrontBumperBone: 20,
  panelHoodBone: 22,
  panelGrilleFrontBone: 24,
  hoodSpanStart: 0.56,
  hoodSpanWidth: 0.40,
  hoodLiftFrac: 0.12,
  noseSpanStart: 0.72,
  noseSpanEnd: 0.96,
  noseCollapseFrac: 0.035,
  noseVerticalFrac: 0.035,
  bareSteelRgb: Object.freeze([0.54, 0.56, 0.60]),
  bareSteelMetalTarget: 0.88,
  bareSteelRoughTarget: 0.30,
  primerMetalTarget: 0.04,
  scratchAaStartFw: 0.08,
  scratchAaEndFw: 0.45,
})

/** Shared vertex deformation snippet compiled into both COLOR and SHADOW shaders. */
export const VEHICLE_DAMAGE_VERTEX_WGSL = /* wgsl */ `
struct VehicleVertexDeform {
  pos: vec3f,
  normal: vec3f,
  strain: f32,
}

// Per-vertex-invocation forward deformation Jacobian columns cached by vehicleDamageVertex
// so COLOR's vehicleDamageTangent computes J * t with zero extra 3D texture reads
// (dead-code eliminated in SHADOW where vehicleDamageTangent is never invoked).
var<private> vehicleDeformJacX: vec3f = vec3f(1.0, 0.0, 0.0);
var<private> vehicleDeformJacY: vec3f = vec3f(0.0, 1.0, 0.0);
var<private> vehicleDeformJacZ: vec3f = vec3f(0.0, 0.0, 1.0);
var<private> vehicleDeformActive: bool = false;

// Rigid non-deforming vehicle parts: wheel/knuckle/roll bones (3..10), cabin active controls (11..15),
// hub-mounted rotors (16..19), cockpit interior (partId 10), and tires/wheels/hubs (partId 24..35).
fn vehicleDamageIsRigid(ids: vec4u) -> bool {
  let b = ids.x;
  let part = ids.w;
  let wheelBone = (b >= 3u && b <= 10u) || (b >= 16u && b <= 19u);
  let cabinBone = b >= 11u && b <= 15u;
  let rigidPart = part == 10u || (part >= 24u && part <= 35u);
  return wheelBone || cabinBone || rigidPart;
}

// Applies vehicle-agnostic hood V-fold (partId 3 / bone 22) and front bumper/grille nose-collapse
// (partId 1 / bones 20, 24) weighting on top of the 3D crash-grid fine-cell displacement.
// Strictly zero when strain and rearward frontal push are zero (undamaged or pure rear-end impacts).
fn vehicleDamageWithPanelFold(
  q: vec3f,
  gridVal: vec4f,
  partId: u32,
  boneIdx: u32,
  extent: vec3f,
) -> vec3f {
  var disp = gridVal.xyz;
  let isHood = partId == 3u || boneIdx == 22u;
  let isFrontBumper = partId == 1u || boneIdx == 20u || boneIdx == 24u;
  if (isHood || isFrontBumper) {
    let strain = clamp(gridVal.w, 0.0, 1.0);
    let uLong = clamp(q.x / max(extent.x, 1e-4), 0.0, 1.0);
    let uHeight = clamp(q.y / max(extent.y, 1e-4), 0.0, 1.0);
    let uLat = abs(q.z / max(extent.z, 1e-4) - 0.5) * 2.0;
    let frontalPush = clamp(-gridVal.x / max(extent.x * 0.08, 1.0), 0.0, 1.0);
    let frontGate = smoothstep(0.45, 0.58, uLong) * smoothstep(0.03, 0.25, strain + frontalPush);
    let frontDrive = clamp(strain * 0.70 + frontalPush * 0.65, 0.0, 1.0) * frontGate;
    let latProfile = 1.0 - 0.28 * uLat * uLat;
    if (isHood && frontDrive > 1e-5) {
      let hoodSpan = clamp((uLong - 0.56) / 0.40, 0.0, 1.0);
      let tent = sin(hoodSpan * 3.14159265);
      let tent2 = tent * tent;
      let vFoldRidge = tent2 * (0.65 + 0.35 * tent2);
      disp.y += extent.y * 0.12 * vFoldRidge * latProfile * frontDrive;
    }
    if (isFrontBumper && frontDrive > 1e-5) {
      let noseSpan = smoothstep(0.72, 0.96, uLong);
      disp.x -= extent.x * 0.035 * noseSpan * latProfile * frontDrive;
      disp.y += extent.y * 0.035 * (smoothstep(0.28, 0.62, uHeight) - 0.35) * noseSpan * frontDrive;
    }
  }
  return disp;
}

fn vehicleCrashSample(q: vec3f, extent: vec3f) -> vec4f {
  let uvw = clamp(q / extent, vec3f(0.0), vec3f(1.0));
  return textureSampleLevel(crashGrid, crashSampler, uvw, 0.0);
}

fn vehicleCrashDispAt(q: vec3f, partId: u32, boneIdx: u32, extent: vec3f) -> vec3f {
  let gridVal = vehicleCrashSample(q, extent);
  return vehicleDamageWithPanelFold(q, gridVal, partId, boneIdx, extent);
}

// Forward-gradient tangent transform J * t re-orthogonalized against the bent cofactor normal,
// with a pole-safe unit-length fallback on UV/tangent-free primitives (length(t) == 0) or
// degenerate/collinear projections.
fn vehicleDamageTangent(t: vec3f, bentNormal: vec3f) -> vec3f {
  let nLen2 = dot(bentNormal, bentNormal);
  let nUnit = select(vec3f(0.0, 1.0, 0.0), bentNormal * inverseSqrt(nLen2), nLen2 > 1e-8);
  let fallbackAxis = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(nUnit.x) > 0.9);
  let fallbackRaw = cross(fallbackAxis, nUnit);
  let fallbackT = fallbackRaw * inverseSqrt(max(dot(fallbackRaw, fallbackRaw), 1e-8));
  var outT = fallbackT;
  if (dot(t, t) > 1e-8) {
    let rawT = select(
      t,
      vehicleDeformJacX * t.x + vehicleDeformJacY * t.y + vehicleDeformJacZ * t.z,
      vehicleDeformActive,
    );
    let orthoT = rawT - nUnit * dot(nUnit, rawT);
    let orthoLen2 = dot(orthoT, orthoT);
    if (orthoLen2 > 1e-8) {
      outT = orthoT * inverseSqrt(orthoLen2);
    }
  }
  return outT;
}

// Vertex crumple, cofactor normals, forward Jacobian caching & rigid wheel/cabin guard (Wave 1.3b).
// ids.x = bone index (0..27), ids.w = semantic partId (1 = front bumper, 3 = hood, 10 = cockpit, 24..35 = wheels).
// Both COLOR and SHADOW expose sculptedPose, sculptedCrashMeta, crashGrid, and crashSampler identically.
fn vehicleDamageVertex(
  p: vec3f,
  n: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
) -> VehicleVertexDeform {
  // Pipeline specialization Early-Z guard: zero crashGrid or sculptedCrashMeta reads when intact.
  if (!SCULPTED_CRASH_DEFORM) {
    return VehicleVertexDeform(p, n, 0.0);
  }
  vehicleDeformJacX = vec3f(1.0, 0.0, 0.0);
  vehicleDeformJacY = vec3f(0.0, 1.0, 0.0);
  vehicleDeformJacZ = vec3f(0.0, 0.0, 1.0);
  vehicleDeformActive = false;

  let nLen2 = dot(n, n);
  let nUnit = select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(nLen2), nLen2 > 1e-8);
  var outPos = p;
  var outNormal = nUnit;
  var outStrain = 0.0;

  let cMeta = sculptedCrashMeta[car];
  let scale = cMeta.crashOriginScale.w;
  let texel = cMeta.crashDimsTexel.w;
  let validMeta = cMeta.crashFlags.x > 0.5 && scale > 1e-4 &&
    cMeta.crashDimsTexel.x > 1.0 && cMeta.crashDimsTexel.y > 0.0 &&
    cMeta.crashDimsTexel.z > 0.0 && texel > 1e-4;

  if (validMeta && !vehicleDamageIsRigid(ids)) {
    let extent = max(cMeta.crashDimsTexel.xyz * texel, vec3f(1e-4));
    let q = cMeta.crashOriginScale.xyz + p * scale;
    let here = vehicleCrashSample(q, extent);
    let dispFine = vehicleDamageWithPanelFold(q, here, ids.w, ids.x, extent);
    outPos = p + dispFine / scale;
    outStrain = clamp(here.w, 0.0, 1.0);

    // Finite-difference deformation gradient J = I + d(disp)/dq and cofactor normal cof(J) * n
    // (reuses carCrashBend math; scale cancels between q = O + s*p and p' = p + disp(q)/s).
    let h = max(texel * 0.5, 0.5);
    let inv2h = 0.5 / h;
    let dx = (vehicleCrashDispAt(q + vec3f(h, 0.0, 0.0), ids.w, ids.x, extent) -
      vehicleCrashDispAt(q - vec3f(h, 0.0, 0.0), ids.w, ids.x, extent)) * inv2h;
    let dy = (vehicleCrashDispAt(q + vec3f(0.0, h, 0.0), ids.w, ids.x, extent) -
      vehicleCrashDispAt(q - vec3f(0.0, h, 0.0), ids.w, ids.x, extent)) * inv2h;
    let dz = (vehicleCrashDispAt(q + vec3f(0.0, 0.0, h), ids.w, ids.x, extent) -
      vehicleCrashDispAt(q - vec3f(0.0, 0.0, h), ids.w, ids.x, extent)) * inv2h;
    let fx = vec3f(1.0, 0.0, 0.0) + dx;
    let fy = vec3f(0.0, 1.0, 0.0) + dy;
    let fz = vec3f(0.0, 0.0, 1.0) + dz;
    vehicleDeformJacX = fx;
    vehicleDeformJacY = fy;
    vehicleDeformJacZ = fz;
    vehicleDeformActive = true;

    let c0 = cross(fy, fz);
    let c1 = cross(fz, fx);
    let c2 = cross(fx, fy);
    let det = dot(fx, c0);
    let detSign = select(1.0, -1.0, det < 0.0);
    let cof = mat3x3f(c0 * detSign, c1 * detSign, c2 * detSign);
    let rawN = cof * nUnit;
    let rawLen2 = dot(rawN, rawN);
    outNormal = select(nUnit, rawN * inverseSqrt(rawLen2), rawLen2 > 1e-8);
  }

  return VehicleVertexDeform(outPos, outNormal, outStrain);
}
`

/** Complete damage WGSL module (vertex crumple + COLOR-only prevCrashGrid velocity + paint wear + glass crack hooks). */
export const VEHICLE_DAMAGE_WGSL = VEHICLE_DAMAGE_VERTEX_WGSL + /* wgsl */ `
// COLOR-only previous-frame crumple position for accurate TAA motion vectors on impact/rebuild frames.
// Samples prevCrashGrid with the exact same hood V-fold / nose-collapse weighting as vehicleDamageVertex.
// Automatically suppresses vehicle-pbr-compose.ts's SCULPTED_DAMAGE_PREV_VERTEX_FALLBACK_WGSL.
fn vehicleDamagePrevPosition(
  p: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
  currentPos: vec3f,
) -> vec3f {
  var outPos = currentPos;
  if (SCULPTED_CRASH_DEFORM && !vehicleDamageIsRigid(ids)) {
    let cMeta = sculptedCrashMeta[car];
    let scale = cMeta.crashOriginScale.w;
    let validCur = cMeta.crashFlags.x > 0.5 && scale > 1e-4 &&
      cMeta.crashDimsTexel.x > 1.0 && cMeta.crashDimsTexel.y > 0.0 &&
      cMeta.crashDimsTexel.z > 0.0 && cMeta.crashDimsTexel.w > 1e-4;
    if (validCur) {
      let hasPrevGrid = cMeta.prevDimsTexel.x > 1.0 && cMeta.prevDimsTexel.y > 0.0 &&
        cMeta.prevDimsTexel.z > 0.0 && cMeta.prevDimsTexel.w > 1e-4;
      if (hasPrevGrid) {
        let q = cMeta.crashOriginScale.xyz + p * scale;
        let prevExtent = max(cMeta.prevDimsTexel.xyz * cMeta.prevDimsTexel.w, vec3f(1e-4));
        let uvw = clamp(q / prevExtent, vec3f(0.0), vec3f(1.0));
        let prevVal = textureSampleLevel(prevCrashGrid, crashSampler, uvw, 0.0);
        let prevDispFine = vehicleDamageWithPanelFold(q, prevVal, ids.w, ids.x, prevExtent);
        outPos = p + prevDispFine / scale;
      } else {
        // First-impact frame: prevCrashGrid is the 1x1x1 zero fallback, so last frame's vertex was rest p.
        outPos = p;
      }
    }
  }
  return outPos;
}

// Metallic-clearcoat paint wear, crazed lacquer, exposed dark primer & anisotropic bare-steel scrapes (Wave 1.3b).
// Adapts CRASH_SHADING_WGSL's deformPaintSeen for dual-layer automotive clearcoat PBR.
// Strict no-op when strain <= 0.001 or on cabin/glass/wheel surfaces. Single-exit, uniform control flow.
fn vehicleDamagePaintWear(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
) -> SculptedSurface {
  var outSurf = surf;
  let strain = clamp(in.strain, 0.0, 1.0);
  let isExteriorBody = m.flags.y < 0.5 && m.optics.y <= 0.001 && !vehicleDamageIsRigid(in.ids);
  if (strain > 0.001 && isExteriorBody) {
    let cMeta = sculptedCrashMeta[in.car];
    let detail = clamp(cMeta.crashFlags.y, 0.0, 1.0);
    let carScuff = clamp(cMeta.crashFlags.w, 0.0, 1.0);
    let scuffLevel = clamp(strain * (0.85 + 0.25 * carScuff), 0.0, 1.0);
    let creaseLevel = clamp(smoothstep(0.16, 0.90, strain) * 0.95 + strain * 0.12, 0.0, 1.0);
    let isPaint = m.flags.x > 0.5;
    let fSafe = max(fw, 0.0);
    let scratchAA = 1.0 - smoothstep(0.08, 0.45, fSafe);

    if (isPaint) {
      let dp = deformPaintSeen(outSurf.base.rgb, scuffLevel, creaseLevel, in.rest, detail);
      let coatKeep = clamp(dp.clearcoatKeep, 0.0, 1.0);
      let coatLoss = 1.0 - coatKeep;

      // Isolate exposed primer patches vs high-strain bare-steel gouge streaks along fold crests.
      let grain = deformNoise(in.rest * vec3f(2.8, 5.3, 2.2));
      let flake = deformNoise(in.rest * vec3f(1.1, 1.9, 1.1) + vec3f(9.4, 2.5, 0.3));
      let scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35);
      let rubbed = smoothstep(0.10, 0.46, scuffLevel) * scar * detail;
      let foldCrease = smoothstep(0.32, 0.84, creaseLevel) * detail;
      let streakRaw = deformNoise(in.rest * vec3f(7.5, 1.8, 7.5) + vec3f(2.1, 0.4, 5.8));
      let streakNoise = mix(0.55, streakRaw, scratchAA);
      let scratchLine = smoothstep(0.50, 0.80, streakNoise) * foldCrease;
      let gougeBand = smoothstep(0.58, 0.92, strain) * detail;
      let steelCore = max(
        smoothstep(0.50, 0.75, grain) * smoothstep(0.24, 0.66, scuffLevel),
        max(scratchLine * 0.92, gougeBand * (0.45 + 0.55 * streakNoise)),
      );
      let steelMask = clamp(max(rubbed * steelCore, gougeBand * 0.65), 0.0, 1.0);
      let primerMask = clamp(rubbed * (1.0 - steelCore), 0.0, 1.0);

      // Bare stamped steel linear albedo (~0.56 linear, ~0.77 sRGB iron F0) along deep gouges/crests.
      let bareSteelRgb = vec3f(0.54, 0.56, 0.60);
      let steelBlend = clamp(steelMask * 1.15, 0.0, 1.0);
      let wornRgb = mix(dp.albedo, bareSteelRgb, steelBlend);
      outSurf.base = vec4f(max(wornRgb, vec3f(0.0)), outSurf.base.a);

      // Strip clearcoat and haze surrounding crazed lacquer.
      outSurf.coat = clamp(outSurf.coat * coatKeep, 0.0, 1.0);
      outSurf.coatR = clamp(outSurf.coatR + coatLoss * 0.42, 0.045, 1.0);

      // Crazed lacquer & matte primer boost roughness; scraped bare steel settles to brushed-metal roughness.
      let crazedRough = clamp(outSurf.rough + dp.roughBoost * 0.88, 0.045, 0.96);
      let steelRough = clamp(mix(0.36, 0.26, scratchLine * scratchAA), 0.22, 0.44);
      outSurf.rough = clamp(mix(crazedRough, max(outSurf.rough, steelRough), steelMask), 0.045, 0.96);

      // Matte e-coat primer drops metallic toward dielectric; bare steel boosts metallic strongly.
      let afterPrimerMetal = mix(outSurf.metal, 0.04, primerMask * 0.85);
      outSurf.metal = clamp(mix(afterPrimerMetal, 0.88, steelMask), 0.0, 1.0);

      // Recompute basecoat F0 so exposed steel reflects with metallic iron specular.
      outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);

      // Subtle directional scratch anisotropy & car-locked scrape micro-groove tilt (AA-faded).
      let scratchAniso = clamp((steelMask * 0.55 + scratchLine * 0.35) * scratchAA, 0.0, 0.72);
      outSurf.aniso = clamp(outSurf.aniso + scratchAniso, -1.0, 1.0);
      if (scratchAniso > 0.01) {
        let groovePos = in.rest * vec3f(2.2, 8.5, 8.5) + vec3f(2.1, 0.4, 5.8);
        let gC = deformNoise(groovePos);
        let gY = deformNoise(groovePos + vec3f(0.0, 0.22, 0.0)) - gC;
        let gZ = deformNoise(groovePos + vec3f(0.0, 0.0, 0.22)) - gC;
        let pose = sculptedPose[in.car].bone[in.ids.x];
        let poseScale = max(length(pose[0].xyz), 1e-4);
        let gWorld = (pose * vec4f(0.0, gY, gZ, 0.0)).xyz / poseScale;
        let gTan = gWorld - outSurf.n * dot(outSurf.n, gWorld);
        let tilted = outSurf.n - gTan * (0.14 * scratchAniso);
        let tLen2 = dot(tilted, tilted);
        outSurf.n = select(outSurf.n, tilted * inverseSqrt(tLen2), tLen2 > 1e-8);
      }
      outSurf.wear = clamp(max(outSurf.wear, max(coatLoss, steelMask)), 0.0, 1.0);
    } else {
      // Unpainted exterior trim/bumpers: matte scuffing and clearcoat dulling without bare-steel sheen.
      let trimScuff = smoothstep(0.06, 0.85, scuffLevel);
      outSurf.coat = clamp(outSurf.coat * (1.0 - trimScuff * 0.75), 0.0, 1.0);
      outSurf.coatR = clamp(outSurf.coatR + trimScuff * 0.35, 0.045, 1.0);
      outSurf.rough = clamp(outSurf.rough + trimScuff * 0.28, 0.045, 0.96);
      outSurf.wear = clamp(max(outSurf.wear, trimScuff * 0.75), 0.0, 1.0);
    }
  }
  {
    let surf = outSurf;
    return surf;
  }
}

struct VehicleGlassCrackMod {
  normalSlope: vec2f,
  alphaBoost: f32,
  frost: f32,
}

// Per-zone glass fracture normal & frost hook (Wave 3.2, reads glassCrack [front, rear, left, right]).
// Called in uniform control flow, safe for fwidth/textureSample.
fn vehicleDamageGlassCrack(
  in: SculptedV,
  m: SculptedMaterial,
  glassCrack: vec4f,
  fw: f32,
) -> VehicleGlassCrackMod {
  return VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);
}
`
