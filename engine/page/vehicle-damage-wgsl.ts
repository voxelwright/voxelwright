// Vehicle-agnostic sculpted-car physical destruction & wear WGSL hooks (#2163, #2180).
// Wave 1.3b implements:
//   - Crash-grid vertex crumple guarded by `SCULPTED_CRASH_DEFORM` (zero texture reads when intact)
//   - Finite-difference cofactor normals (matching `carCrashBend` in `oracle-glb.ts` + `sculptedNormal`'s
//     `front_facing` flip) + forward-gradient tangents `J * t` re-orthogonalized against the bent normal
//     with pole-safe fallback on tangent-free meshes
//   - Frontal-push-gated vehicle-agnostic hood V-fold (`partId == 3u`) & cohesive nose-collapse
//     (`partId == 1u, 12u`) weighting with strict wheel/rotor (`bones 3..10, 16..19`, `partId 24..35`)
//     & cockpit (`partId == 10u`, `bones 11..15`) non-deformation guards (note: `MATERIAL_STORAGE` is
//     fragment-only, so door-card interior trim on bones 1..2 stays cohesive with its deforming door
//     shell while `vehicleDamagePaintWear` still excludes `m.flags.y > 0.5`)
//   - COLOR-only `vehicleDamagePrevPosition` sampling `prevCrashGrid` for accurate impact-frame TAA velocity
//   - Metallic-clearcoat paint wear (`vehicleDamagePaintWear`) adapting `CRASH_SHADING_WGSL`'s
//     `deformPaintSeen` in `in.rest * 0.12` space with full distance-AA fading, clearcoat stripping,
//     crazing, dark primer & car-locked directional bare-steel groove micro-normal relief
// Wave 3.2 (spiderweb glass cracking) and Wave 3.5 (deflated tire contact-patch squash) evolve
// the remaining hooks in this file without altering the frozen pipeline layout.
// Zero vehicle-specific constants or runtime WGSL interpolations live here.

/** Frozen physical & AA tuning constants mirroring the literals inside `VEHICLE_DAMAGE_WGSL`. */
export const VEHICLE_DAMAGE_SPEC = Object.freeze({
  strainNoopEps: 0.001,
  frontBumperPartId: 1,
  hoodPartId: 3,
  cockpitPartId: 10,
  frontLampsPartId: 12,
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
  noseCollapseFrac: 0.018,
  noseVerticalFrac: 0.025,
  wearRestScale: 0.12,
  bareSteelRgb: Object.freeze([0.54, 0.56, 0.60]),
  bareSteelMetalTarget: 0.88,
  bareSteelRoughTarget: 0.30,
  primerMetalTarget: 0.04,
  grooveAaStartFw: 0.15,
  grooveAaEndFw: 0.45,
  scratchAaStartFw: 0.18,
  scratchAaEndFw: 0.55,
  grainAaStartFw: 0.25,
  grainAaEndFw: 0.85,
  facetKeep: 0.42,
  facetDentTop: 0.30,
  facetDentSide: 0.22,
  facetLevelCells: 4.0,
  facetDentLevelCells: 3.0,
  scrapeMovedFromCells: 1.2,
  scrapeMovedFullCells: 5.0,
  lampCrackFrom: 0.30,
  lampCrackFull: 0.80,
  tireDamageNoopEps: 0.001,
  tireShreddedThreshold: 1.5,
  tireContactHeightM: 0.16,
  tireBulgeHeightM: 0.20,
  tireMaxSquashM: 0.085,
  tireMaxBulgeM: 0.042,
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
// Note: MATERIAL_STORAGE (m.flags.y) is fragment-only in sculpted-car-runtime.ts; guarding COCKPIT +
// cabin bones keeps cabin seats/dash/controls rigid while letting door cards on bones 1..2 bend with
// their outer door skin instead of clipping through it.
fn vehicleDamageIsRigid(ids: vec4u) -> bool {
  let b = ids.x;
  let part = ids.w;
  let wheelBone = (b >= 3u && b <= 10u) || (b >= 16u && b <= 19u);
  let cabinBone = b >= 11u && b <= 15u;
  let rigidPart = part == 10u || (part >= 24u && part <= 35u);
  return wheelBone || cabinBone || rigidPart;
}

// Applies vehicle-agnostic hood V-fold (partId 3 / bone 22) and cohesive front nose-collapse
// (partId 1 bumper/grille, partId 12 front lamps / bones 20, 24) on top of crash-grid displacement.
// Strictly gated on rearward frontal compression (-gridVal.x > 0) so undamaged, roof, side, and
// rear-end impacts never trigger spurious hood V-fold or nose collapse.
fn vehicleDamageWithPanelFold(
  q: vec3f,
  gridVal: vec4f,
  partId: u32,
  boneIdx: u32,
  extent: vec3f,
) -> vec3f {
  var disp = gridVal.xyz;
  let isHood = partId == 3u || boneIdx == 22u;
  let isFrontNose = partId == 1u || partId == 12u || boneIdx == 20u || boneIdx == 24u;
  if (isHood || isFrontNose) {
    let strain = clamp(gridVal.w, 0.0, 1.0);
    let uLong = clamp(q.x / max(extent.x, 1e-4), 0.0, 1.0);
    let uHeight = clamp(q.y / max(extent.y, 1e-4), 0.0, 1.0);
    let uLat = abs(q.z / max(extent.z, 1e-4) - 0.5) * 2.0;
    let frontalPush = clamp(-gridVal.x / max(extent.x * 0.08, 1.0), 0.0, 1.0);
    let pushGate = smoothstep(0.03, 0.25, frontalPush);
    let frontGate = smoothstep(0.45, 0.58, uLong) * pushGate;
    let frontDrive = clamp(frontalPush * 0.70 + strain * 0.35, 0.0, 1.0) * frontGate;
    let latProfile = 1.0 - 0.28 * uLat * uLat;
    if (isHood && frontDrive > 1e-5) {
      let hoodSpan = clamp((uLong - 0.56) / 0.40, 0.0, 1.0);
      let tent = sin(hoodSpan * 3.14159265);
      let tent2 = tent * tent;
      let vFoldRidge = tent2 * (0.65 + 0.35 * tent2);
      disp.y += extent.y * 0.12 * vFoldRidge * latProfile * frontDrive;
    }
    if (isFrontNose && frontDrive > 1e-5) {
      let noseSpan = smoothstep(0.72, 0.96, uLong);
      disp.x -= extent.x * 0.018 * noseSpan * latProfile * frontDrive;
      disp.y += extent.y * 0.025 * (smoothstep(0.28, 0.62, uHeight) - 0.35) * noseSpan * frontDrive;
    }
  }
  return disp;
}

// Flat plates meeting in sharp folds, 0..1 over a sheet's two axes (fine cells): two triangle waves whose folds lie about
// 32 and 25 cm apart at angles that never line up, the second bent a little by the first. A smooth push alone reads as
// rubber; steel gives way in plates (#2590). A function of place alone, so the skin of two parts that touch folds as one.
fn vehicleDamagePlates(a: f32, b: f32) -> f32 {
  let t0 = abs(fract(a * 0.0355 + b * 0.0155) * 2.0 - 1.0);
  let t1 = abs(fract(b * 0.0465 - a * 0.019 + 0.30 * t0) * 2.0 - 1.0);
  return t0 * 0.55 + t1 * 0.45;
}

// What the plates add to the crash grid's push. They hold the skin back along the push itself, by plates that vary
// across it, so the sheet shears and never overtakes itself; it never goes past the grid, so it stays clear of the tyres
// and the cabin as the grid left it. A push along or across the car also dents its level tops down and its flanks in.
// All of it levels off with the push (at 4 and 3 fine cells): the grid squeezes skin to a third of its length, and there a
// deeper or a narrower plate turns the mesh's long thin triangles over (engine/test/crumple-winding.mjs).
fn vehicleDamageFacets(q: vec3f, gridVal: vec4f, extent: vec3f) -> vec3f {
  let push = abs(gridVal.xyz);
  let went = length(gridVal.xyz);
  var add = vec3f(0.0);
  if (went > 1e-4) {
    let top = vehicleDamagePlates(q.x, q.z);
    let flank = vehicleDamagePlates(q.x, q.y);
    let way = push * push / (went * went);
    let held = 0.42 / (1.0 + went / 4.0) * (way.x * vehicleDamagePlates(q.y, q.z) + way.y * top + way.z * flank);
    let dent = 1.0 / (1.0 + went / 3.0);
    let lateral = clamp(q.z / max(extent.z, 1e-4) * 2.0 - 1.0, -1.0, 1.0);
    add = -gridVal.xyz * held -
      vec3f(0.0, (push.x + push.z) * 0.30 * top * dent, push.x * 0.22 * flank * lateral * dent);
  }
  return add;
}

// Paint goes where the skin was driven in against something, most along the folds: the grid's own strain reads near
// zero on a face pushed back flat.
fn vehicleDamageScrape(q: vec3f, gridVal: vec4f) -> f32 {
  let moved = smoothstep(1.2, 5.0, length(gridVal.xyz));
  let fold = smoothstep(0.62, 0.86, max(vehicleDamagePlates(q.y, q.z), vehicleDamagePlates(q.x, q.z)));
  return moved * (0.20 + 0.45 * fold);
}

fn vehicleCrashSample(q: vec3f, extent: vec3f) -> vec4f {
  let uvw = clamp(q / extent, vec3f(0.0), vec3f(1.0));
  return textureSampleLevel(crashGrid, crashSampler, uvw, 0.0);
}

fn vehicleCrashDispAt(q: vec3f, partId: u32, boneIdx: u32, extent: vec3f) -> vec3f {
  let gridVal = vehicleCrashSample(q, extent);
  return vehicleDamageWithPanelFold(q, gridVal, partId, boneIdx, extent) + vehicleDamageFacets(q, gridVal, extent);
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

// Vehicle-agnostic deflated rubber tire contact-patch squash & lower sidewall outward bulge (Wave 3.5 / Wave 4).
// Applies strictly to attached rubber tires (partId 24..27 on *_Roll bones 4,6,8,10) when 0.001 < tireDamage[c] < 1.5
// (shredded bare rims >= 1.5 hide *_Tire and leave alloy rims rigid). Uses fixedPose^-1 * (bonePose * p) so the flat
// contact patch stays locked at the ground across spin, steer, camber, and suspension travel with zero singularity at roll=0.
// Performs zero crashGrid or sculptedCrashMeta reads, so intact cars with flat tires stay on the Early-Z pipeline.
fn vehicleDamageTireSquash(
  p: vec3f,
  n: vec3f,
  ids: vec4u,
  car: u32,
  bonePose: mat4x4f,
  tireDamage: vec4f,
) -> VehicleVertexDeform {
  var outPos = p;
  var outNormal = n;
  let isRubberTire = any(tireDamage > vec4f(0.001)) && ids.w >= 24u && ids.w <= 27u &&
    (ids.x == 4u || ids.x == 6u || ids.x == 8u || ids.x == 10u);
  if (isRubberTire) {
    let corner = ids.w - 24u;
    let rawDmg = select(
      select(tireDamage.z, tireDamage.w, corner == 3u),
      select(tireDamage.x, tireDamage.y, corner == 1u),
      corner < 2u,
    );
    if (rawDmg > 0.001 && rawDmg < 1.5) {
      let fixedPose = sculptedPose[car].bone[3u + 2u * corner];
      let f0 = fixedPose[0].xyz;
      let f1 = fixedPose[1].xyz;
      let f2 = fixedPose[2].xyz;
      let b0 = bonePose[0].xyz;
      let b1 = bonePose[1].xyz;
      let b2 = bonePose[2].xyz;
      let fLen2 = dot(f0, f0);
      let bLen2 = dot(b0, b0);
      if (fLen2 > 1e-6 && bLen2 > 1e-6) {
        let nLen2 = dot(n, n);
        let nUnit = select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(nLen2), nLen2 > 1e-8);
        let invF2 = 1.0 / fLen2;
        let invB2 = 1.0 / bLen2;
        let wPos = (bonePose * vec4f(p, 1.0)).xyz;
        let dFix = wPos - fixedPose[3].xyz;
        let pUnrolledY = dot(dFix, f1) * invF2;
        let deflation = clamp(rawDmg, 0.0, 1.0);
        let squashCurve = deflation * (0.65 + 0.35 * deflation);
        let contactW = 1.0 - smoothstep(0.0, 0.16, max(pUnrolledY, 0.0));
        let bulgeT = clamp(pUnrolledY / 0.20, 0.0, 1.0);
        let bulgeW = sin(bulgeT * 3.14159265);
        let nWorld = (bonePose * vec4f(nUnit, 0.0)).xyz;
        let nUnrolledRaw = vec3f(dot(nWorld, f0), dot(nWorld, f1), dot(nWorld, f2));
        let nULen2 = dot(nUnrolledRaw, nUnrolledRaw);
        let nUnrolled = select(vec3f(0.0, 1.0, 0.0), nUnrolledRaw * inverseSqrt(nULen2), nULen2 > 1e-8);
        let tireDy = 0.085 * squashCurve * contactW;
        let tireDz = nUnrolled.z * (0.042 * squashCurve * bulgeW);
        let wDelta = f1 * tireDy + f2 * tireDz;
        let dpLocal = vec3f(dot(wDelta, b0), dot(wDelta, b1), dot(wDelta, b2)) * invB2;
        outPos = p + dpLocal;
        let tiltWorld = -f1 * (0.35 * squashCurve * contactW) + f2 * (nUnrolled.z * 0.22 * squashCurve * bulgeW);
        let tiltedW = nWorld + tiltWorld * sqrt(bLen2) * inverseSqrt(fLen2);
        let nLocRaw = vec3f(dot(tiltedW, b0), dot(tiltedW, b1), dot(tiltedW, b2));
        let nLocLen2 = dot(nLocRaw, nLocRaw);
        outNormal = select(nUnit, nLocRaw * inverseSqrt(nLocLen2), nLocLen2 > 1e-8);
      }
    }
  }
  return VehicleVertexDeform(outPos, outNormal, 0.0);
}

// Vertex crumple, cofactor normals, forward Jacobian caching, rigid wheel/cabin guard (Wave 1.3b),
// and deflated rubber tire contact-patch squash & lower sidewall bulge (Wave 3.5 / Wave 4).
// ids.x = bone index (0..27), ids.w = semantic partId (1 = front bumper, 3 = hood, 10 = cockpit, 12 = front lamps, 24..27 = tires, 28..35 = rims/hubs).
// Both COLOR and SHADOW expose sculptedPose, sculptedCrashMeta, crashGrid, and crashSampler identically.
fn vehicleDamageVertex(
  pIn: vec3f,
  nIn: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
) -> VehicleVertexDeform {
  let tireSquashed = vehicleDamageTireSquash(pIn, nIn, ids, car, bonePose, tireDamage);
  let p = tireSquashed.pos;
  let n = tireSquashed.normal;
  // Pipeline specialization Early-Z guard: zero crashGrid or sculptedCrashMeta reads on intact cars.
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
    let dispFine = vehicleDamageWithPanelFold(q, here, ids.w, ids.x, extent) + vehicleDamageFacets(q, here, extent);
    outPos = p + dispFine / scale;
    outStrain = clamp(max(here.w, vehicleDamageScrape(q, here)), 0.0, 1.0);

    // Finite-difference deformation gradient J = I + d(disp)/dq and cofactor normal cof(J) * n
    // (matches carCrashBend in oracle-glb.ts; sculptedNormal's front_facing flip handles winding).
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

    let cof = mat3x3f(cross(fy, fz), cross(fz, fx), cross(fx, fy));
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
        let prevDispFine = vehicleDamageWithPanelFold(q, prevVal, ids.w, ids.x, prevExtent) +
          vehicleDamageFacets(q, prevVal, prevExtent);
        outPos = p + prevDispFine / scale;
      } else {
        // First-impact frame: prevCrashGrid is the 1x1x1 zero fallback, so last frame's vertex was rest p.
        outPos = p;
      }
    }
  }
  return outPos;
}

// Metallic-clearcoat paint wear, crazed lacquer, exposed dark primer & bare-steel scrapes (Wave 1.3b).
// Adapts CRASH_SHADING_WGSL's deformPaintSeen in oracle-glb.ts's in.rest * 0.12 coordinate scale with
// multi-band distance-AA fading and car-locked bare-steel groove micro-normal tilt.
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
    // Match oracle-glb.ts:706 (in.restPos * 0.12) and fade every noise band below Nyquist to prevent TAA shimmer.
    let wearP = in.rest * 0.12;
    let grooveAA = 1.0 - smoothstep(0.15, 0.45, fSafe);
    let scratchAA = 1.0 - smoothstep(0.18, 0.55, fSafe);
    let grainAA = 1.0 - smoothstep(0.25, 0.85, fSafe);

    if (isPaint) {
      let dp = deformPaintSeen(outSurf.base.rgb, scuffLevel, creaseLevel, wearP, detail);
      // Smooth spatial-mean fallback at far distances so high-frequency grain/flake never aliases.
      let meanRubbed = smoothstep(0.10, 0.46, scuffLevel) * 0.464 * detail;
      let meanFold = smoothstep(0.32, 0.84, creaseLevel) * detail;
      let meanCrazed = smoothstep(0.10, 0.65, scuffLevel) * (0.50 + 0.50 * creaseLevel);
      let meanPrimer = mix(vec3f(0.14, 0.13, 0.12), outSurf.base.rgb, 0.14);
      let meanAlbedo = mix(outSurf.base.rgb, meanPrimer, meanRubbed);
      let meanRoughBoost = min(0.92, scuffLevel * 0.02 + meanCrazed * 0.54 + meanRubbed * 0.62);
      let meanCoatKeep = (1.0 - meanCrazed * 0.88) * (1.0 - meanRubbed * 0.98) * (1.0 - meanFold * 0.55);
      let dpAlbedo = mix(meanAlbedo, dp.albedo, grainAA);
      let dpRoughBoost = mix(meanRoughBoost, dp.roughBoost, grainAA);
      let coatKeep = clamp(mix(meanCoatKeep, dp.clearcoatKeep, grainAA), 0.0, 1.0);
      let coatLoss = 1.0 - coatKeep;

      // Isolate exposed primer patches vs high-strain bare-steel gouge streaks along fold crests.
      let grain = mix(0.5, deformNoise(wearP * vec3f(2.8, 5.3, 2.2)), grainAA);
      let flake = mix(0.5, deformNoise(wearP * vec3f(1.1, 1.9, 1.1) + vec3f(9.4, 2.5, 0.3)), grainAA);
      let scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35);
      let rubbed = smoothstep(0.10, 0.46, scuffLevel) * scar * detail;
      let foldCrease = smoothstep(0.32, 0.84, creaseLevel) * detail;
      let streakRaw = deformNoise(wearP * vec3f(7.5, 1.8, 7.5) + vec3f(2.1, 0.4, 5.8));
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
      let wornRgb = mix(dpAlbedo, bareSteelRgb, steelBlend);
      outSurf.base = vec4f(max(wornRgb, vec3f(0.0)), outSurf.base.a);

      // Strip clearcoat and haze surrounding crazed lacquer.
      outSurf.coat = clamp(outSurf.coat * coatKeep, 0.0, 1.0);
      outSurf.coatR = clamp(outSurf.coatR + coatLoss * 0.42, 0.045, 1.0);

      // Crazed lacquer & matte primer boost roughness; scraped bare steel settles to brushed-metal roughness.
      let crazedRough = clamp(outSurf.rough + dpRoughBoost * 0.88, 0.045, 0.96);
      let steelRough = clamp(mix(0.36, 0.26, scratchLine * scratchAA), 0.22, 0.44);
      outSurf.rough = clamp(mix(crazedRough, max(outSurf.rough, steelRough), steelMask), 0.045, 0.96);

      // Matte e-coat primer drops metallic toward dielectric; bare steel boosts metallic strongly.
      let afterPrimerMetal = mix(outSurf.metal, 0.04, primerMask * 0.85);
      outSurf.metal = clamp(mix(afterPrimerMetal, 0.88, steelMask), 0.0, 1.0);

      // Recompute basecoat F0 so exposed steel reflects with metallic iron specular.
      outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);

      // Directional scrape groove normal relief (visible in sculptedLit) & surf.aniso signal (AA-faded).
      let scratchAniso = clamp((steelMask * 0.55 + scratchLine * 0.35) * scratchAA, 0.0, 0.72);
      outSurf.aniso = clamp(outSurf.aniso + scratchAniso, -1.0, 1.0);
      let grooveStrength = clamp((steelMask * 0.65 + scratchLine * 0.35) * grooveAA, 0.0, 1.0);
      if (grooveStrength > 0.01) {
        let groovePos = wearP * vec3f(2.2, 8.5, 8.5) + vec3f(2.1, 0.4, 5.8);
        let gC = deformNoise(groovePos);
        let gY = deformNoise(groovePos + vec3f(0.0, 0.22, 0.0)) - gC;
        let gZ = deformNoise(groovePos + vec3f(0.0, 0.0, 0.22)) - gC;
        let pose = sculptedPose[in.car].bone[in.ids.x];
        let poseScale = max(length(pose[0].xyz), 1e-4);
        let gWorld = (pose * vec4f(0.0, gY, gZ, 0.0)).xyz / poseScale;
        let gTan = gWorld - outSurf.n * dot(outSurf.n, gWorld);
        let tilted = outSurf.n - gTan * (0.18 * grooveStrength);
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

// A struck lamp's lens and housing (partId 12, 13), as the same mod the windows use: white crack lines (frost), dark
// gaps where a shard is gone (alphaBoost) and a lean of its own for each shard that stayed. lampDamage is per corner,
// so the lamp on the untouched side stays whole. Any other surface keeps what the windows' own cracks gave it (pane).
// Nothing on an intact car: only the damaged pipeline calls it, in uniform control flow like every hook.
fn vehicleDamageLampCrack(in: SculptedV, lampDamage: vec4f, fw: f32, pane: VehicleGlassCrackMod) -> VehicleGlassCrackMod {
  var outMod = pane;
  if (in.ids.w == 12u || in.ids.w == 13u) {
    let left = in.rest.z < 0.0;
    let hurt = select(
      select(lampDamage.w, lampDamage.z, left),
      select(lampDamage.y, lampDamage.x, left),
      in.ids.w == 12u,
    );
    let crack = smoothstep(0.30, 0.80, clamp(hurt, 0.0, 1.0));
    if (crack > 0.001) {
      // Shards about 7 cm across with straight edges (the same cells the windows break into), each leaning its own way.
      let q = vec2f(in.rest.z, in.rest.y * 0.82 + in.rest.x * 0.57) / 2.8;
      let base = floor(q);
      var nearest = 1e9;
      var next = 1e9;
      var seed = vec3f(0.5);
      for (var oy = -1; oy <= 1; oy = oy + 1) {
        for (var ox = -1; ox <= 1; ox = ox + 1) {
          let cell = base + vec2f(f32(ox), f32(oy));
          let h = vehicleGlassHash2(cell, 9.0);
          let d = distance(q, cell + vec2f(0.5) + (h.xy - vec2f(0.5)) * 0.8);
          if (d < nearest) {
            next = nearest;
            nearest = d;
            seed = h;
          } else if (d < next) {
            next = d;
          }
        }
      }
      let near = 1.0 - smoothstep(0.35, 1.4, max(fw, 0.0));
      let line = 1.0 - smoothstep(0.03, 0.10, next - nearest);
      let gone = step(1.0 - 0.5 * crack, seed.z);
      outMod.frost = crack * mix(0.12, line, near);
      outMod.alphaBoost = crack * mix(0.30, gone, near);
      outMod.normalSlope = (seed.xy - vec2f(0.5)) * (0.55 * crack * near);
    }
  }
  return outMod;
}

// A car that burnt out (#2590): soot over paint, chrome, rubber, trim and what is left of the cabin alike. crashFlags.w
// is 1 plus how burnt it is on such a car and at most 1 on any other. Fire leaves it uneven: ash lies pale on what faces
// up, bare steel rusts orange where the paint burnt off, and low down on the sills some of the soot is thin.
fn vehicleDamageChar(in: SculptedV, surf: SculptedSurface, fw: f32) -> SculptedSurface {
  var outSurf = surf;
  let burnt = clamp(sculptedCrashMeta[in.car].crashFlags.w - 1.0, 0.0, 1.0);
  if (burnt > 0.001) {
    let p = in.rest * 0.12;
    let near = 1.0 - smoothstep(0.25, 0.85, max(fw, 0.0));
    let broad = deformNoise(p * 0.42 + vec3f(3.1, 7.7, 1.9));
    let patchy = deformNoise(p * 1.5 + vec3f(8.3, 0.7, 4.4));
    let grit = mix(0.5, deformNoise(p * 7.0), near);
    let sheet = select(0.0, 1.0, surf.metal > 0.35 || surf.coat > 0.2 || surf.rough > 0.85);
    let soot = mix(vec3f(0.011, 0.010, 0.0095), vec3f(0.036, 0.033, 0.031), grit * 0.6 + patchy * 0.4);
    let own = min(surf.base.rgb, vec3f(0.35)) * 0.16;
    var rgb = mix(soot + own * smoothstep(0.35, 0.8, patchy), soot, smoothstep(0.2, 0.65, broad));
    let rust = smoothstep(0.56, 0.80, broad * 0.6 + patchy * 0.4) * (0.45 + 0.55 * grit) * sheet;
    rgb = mix(rgb, mix(vec3f(0.058, 0.026, 0.013), vec3f(0.150, 0.062, 0.024), grit), rust * 0.75);
    let ash = smoothstep(0.45, 0.95, surf.n.y) * smoothstep(0.42, 0.78, patchy * 0.7 + grit * 0.3);
    rgb = mix(rgb, vec3f(0.155, 0.148, 0.140), ash * 0.42);
    outSurf.base = vec4f(mix(surf.base.rgb, rgb, burnt), surf.base.a);
    outSurf.rough = mix(surf.rough, clamp(0.80 + 0.16 * grit, 0.045, 0.98), burnt);
    outSurf.metal = surf.metal * (1.0 - burnt);
    outSurf.coat = surf.coat * (1.0 - burnt);
    outSurf.spec = mix(surf.spec, 0.03, burnt);
    outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);
    outSurf.pile = surf.pile * (1.0 - burnt);
    outSurf.emissive = surf.emissive * (1.0 - burnt);
  }
  return outSurf;
}

// The housing behind the lens: an empty dark bucket where a shard is gone, frosted along the cracks, its light with it.
fn vehicleDamageLampWear(in: SculptedV, surf: SculptedSurface, crack: VehicleGlassCrackMod) -> SculptedSurface {
  var outSurf = surf;
  if ((in.ids.w == 12u || in.ids.w == 13u) && crack.frost + crack.alphaBoost > 0.001) {
    let gone = clamp(crack.alphaBoost, 0.0, 1.0);
    let line = clamp(crack.frost, 0.0, 1.0) * (1.0 - gone);
    var rgb = mix(outSurf.base.rgb, vec3f(0.62, 0.65, 0.68), line * 0.75);
    rgb = mix(rgb, vec3f(0.012, 0.012, 0.014), gone * 0.94);
    outSurf.base = vec4f(rgb, outSurf.base.a);
    outSurf.coat = outSurf.coat * (1.0 - max(gone, line));
    outSurf.rough = clamp(mix(outSurf.rough, 0.72, max(gone, line * 0.6)), 0.045, 1.0);
    outSurf.metal = outSurf.metal * (1.0 - max(gone, line));
    outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);
    outSurf.emissive = outSurf.emissive * (1.0 - gone * 0.95);
  }
  return outSurf;
}

// Vehicle-agnostic 6-pane -> 4-zone durable glassCrack mapping (0: front/Windshield+Sunroof,
// 1: rear/Backlight, 2: left/Door_FL+Quarter_L, 3: right/Door_FR+Quarter_R).
// Uses only sign-invariant abs(localN) and rest-space coordinates so both outer and inner shells
// of two-sided glass panes always map to the exact same zone.
fn vehicleGlassZoneFromVert(ids: vec4u, rest: vec3f, localN: vec3f) -> u32 {
  var zone = 0u;
  if (ids.x == 1u || ids.w == 5u || ids.w == 7u) {
    zone = 2u;
  } else if (ids.x == 2u || ids.w == 6u || ids.w == 8u) {
    zone = 3u;
  } else {
    let absN = abs(localN);
    let isSidePane = absN.z > 0.58 && absN.z > absN.x * 1.25;
    if (isSidePane) {
      let sideVal = select(rest.z, localN.z, abs(rest.z) < 1e-4);
      zone = select(3u, 2u, sideVal < 0.0);
    } else if (absN.y > 0.96 && rest.x > -24.0) {
      // Horizontal glass roof / sunroof maps to front zone (matching sculptedPaneZone(SUNROOF) == 0).
      zone = 0u;
    } else {
      zone = select(1u, 0u, rest.x >= -4.0);
    }
  }
  return zone;
}

// 2D hash returning deterministic [0, 1]^3 values for Voronoi spiderweb fracture hubs.
fn vehicleGlassHash2(cell: vec2f, zoneF: f32) -> vec3f {
  let p = vec3f(cell.x, cell.y, zoneF);
  return vec3f(
    deformHash(p + vec3f(1.7, 3.1, 0.5)),
    deformHash(p + vec3f(7.3, 2.9, 4.1)),
    deformHash(p + vec3f(5.9, 8.7, 2.3)),
  );
}

// High-res refractive spiderweb glass cracking hook (Wave 3.2, #2186).
// Maps all 6 sculpted panes onto glassCrack [front, rear, left, right] via in.ids & car-local geometry,
// upgrades deformGlass with radial fracture spokes, staggered concentric tempered-glass rings,
// impact bullseye scatter, Voronoi web seams, refractive normal perturbation along veins, and milky
// white internal frost scatter with fw distance-AA fading (strict no-op when crack <= 0.001 or on
// ceramic-frit borders m.flags.w == 7.0, lamp lenses, mirrors, cabin crystal, or opaque surfaces).
// Single-exit, uniform control flow (safe for fwidth/textureSample).
fn vehicleDamageGlassCrack(
  in: SculptedV,
  m: SculptedMaterial,
  glassCrack: vec4f,
  fw: f32,
) -> VehicleGlassCrackMod {
  var outMod = VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);
  let isWindowGlass = m.optics.y > 0.001 && m.flags.y < 0.5 && m.flags.w < 1.5 &&
    m.mr.y < 0.9 && in.ids.w != 12u && in.ids.w != 13u;
  let fritClear = 1.0 - clamp(m.extra0.z, 0.0, 1.0);
  if (isWindowGlass && fritClear > 0.001) {
    let pose = sculptedPose[in.car].bone[in.ids.x];
    let rawLocalN = (vec4f(in.n, 0.0) * pose).xyz;
    let nLen2 = dot(rawLocalN, rawLocalN);
    let localN = select(vec3f(0.0, 1.0, 0.0), rawLocalN * inverseSqrt(nLen2), nLen2 > 1e-8);
    let zone = vehicleGlassZoneFromVert(in.ids, in.rest, localN);
    let rawCrack = select(
      select(glassCrack.z, glassCrack.w, zone == 3u),
      select(glassCrack.x, glassCrack.y, zone == 1u),
      zone < 2u,
    );
    let crack = clamp(rawCrack, 0.0, 1.0);
    if (crack > 0.001) {
      let zoneF = f32(zone);
      // Continuous zone-aligned 2D pane projection (no 45-deg panelUV axis switch seam, identical on outer & inner glass shells).
      let rakeSign = select(0.57, -0.57, zone == 0u);
      let p2 = select(
        vec2f(in.rest.z, in.rest.y * 0.82 + in.rest.x * rakeSign),
        in.rest.xy,
        zone >= 2u,
      );
      let cellSize = 22.0;
      let zoneOffset = vec2f(zoneF * 1.37 + 0.41, zoneF * 0.89 + 0.27);
      let q = p2 / cellSize + zoneOffset;
      let baseCell = floor(q);

      // 3x3 seam-free Voronoi search for nearest tempered-glass impact hub & inter-web boundary.
      var bestD2 = 1e9;
      var secondD2 = 1e9;
      var bestDelta = vec2f(0.0);
      var hubSeed = 0.5;
      for (var oy = -1; oy <= 1; oy = oy + 1) {
        for (var ox = -1; ox <= 1; ox = ox + 1) {
          let cellId = baseCell + vec2f(f32(ox), f32(oy));
          let h = vehicleGlassHash2(cellId, zoneF);
          let hubPos = cellId + vec2f(0.5) + (h.xy - vec2f(0.5)) * 0.56;
          let delta = q - hubPos;
          let d2 = dot(delta, delta);
          if (d2 < bestD2) {
            secondD2 = bestD2;
            bestD2 = d2;
            bestDelta = delta;
            hubSeed = h.z;
          } else if (d2 < secondD2) {
            secondD2 = d2;
          }
        }
      }

      let bestVec = bestDelta * cellSize;
      let radial = sqrt(max(bestD2, 0.0)) * cellSize;
      let secondDist = sqrt(max(secondD2, bestD2)) * cellSize;
      let edgeDist = max(secondDist - radial, 0.0);
      let angle = atan2(bestVec.y, bestVec.x + 1e-5);

      let fSafe = max(fw, 0.0);
      let aaWidth = max(0.07, fSafe * 1.15);
      let normalAA = 1.0 - smoothstep(0.14, 0.44, fSafe);
      let veinAA = 1.0 - smoothstep(0.16, 0.52, fSafe);

      // Progressive severity drive (full cobweb density approaching 0.72 shatter threshold, strictly monotonic on (0, 1]).
      let sev = clamp(crack * (1.28 - 0.28 * crack), 0.0, 1.0);
      let jag = (deformNoise(in.rest * 0.28 + vec3f(2.3, 5.1, 1.7)) - 0.5) * 0.42;

      // Primary & secondary radial fracture spokes with constant physical vein thickness.
      let spokeFreq = 9.0 + floor(hubSeed * 5.0);
      let spokePhase = angle * spokeFreq + jag + sin(radial * 0.38 + hubSeed * 6.2831853) * 0.18;
      let spokeSin = sin(spokePhase);
      let spokeDist = abs(spokeSin) * max(radial, 1.2) / spokeFreq;
      let primarySpoke = 1.0 - smoothstep(0.06, 0.19 + aaWidth, spokeDist);

      let secFreq = spokeFreq * 2.0;
      let secPhase = angle * secFreq - jag * 1.35 + cos(radial * 0.52 + hubSeed * 3.1415926) * 0.24;
      let secDist = abs(sin(secPhase)) * max(radial, 1.5) / secFreq;
      let secSpoke = (1.0 - smoothstep(0.04, 0.13 + aaWidth, secDist)) * smoothstep(0.24, 0.68, sev);
      let spokes = max(primarySpoke, secSpoke * 0.74);

      // Concentric staggered tempered-glass rings (locked in pane space so progressive impacts propagate without sliding).
      let sector = floor((angle + 3.14159265) * (spokeFreq / 3.14159265));
      let ringShift = deformHash(vec3f(sector, floor(hubSeed * 19.0), zoneF + 1.0)) * 3.14159265;
      let ringFreq = 0.72;
      let ringWave = sin(radial * ringFreq + ringShift + jag * 1.25);
      let ringDist = abs(ringWave) / ringFreq;
      let primaryRing = 1.0 - smoothstep(0.05, 0.16 + aaWidth, ringDist);
      let secRingWave = sin(radial * (ringFreq * 2.0) + ringShift * 1.7 - jag * 0.9);
      let secRingDist = abs(secRingWave) / (ringFreq * 2.0);
      let secRing = (1.0 - smoothstep(0.04, 0.12 + aaWidth, secRingDist)) * smoothstep(0.32, 0.78, sev);
      let rings = max(primaryRing, secRing * 0.72) * smoothstep(1.1, 2.8, radial);

      // Crushed milky bullseye star at impact center & outer Voronoi web seams at higher severity.
      let core = (1.0 - smoothstep(0.45, 2.2 + sev * 1.8, radial)) * smoothstep(0.06, 0.52, sev);
      let reach = mix(11.5, 28.0, smoothstep(0.04, 0.88, sev));
      let radialEnv = 1.0 - smoothstep(reach * 0.52, reach, radial);
      let spider = clamp(max(max(spokes, rings * 0.86), core), 0.0, 1.0) * radialEnv;
      let webSeam = (1.0 - smoothstep(0.07, 0.26 + aaWidth, edgeDist)) * smoothstep(0.32, 0.82, sev);
      let vein = clamp(max(spider, webSeam * 0.78), 0.0, 1.0);

      // Refractive facet normal perturbation across radial spokes and concentric rings (AA-faded before fw=0.44).
      let invRad = inverseSqrt(max(dot(bestVec, bestVec), 1e-6));
      let radDir = bestVec * invRad;
      let tanDir = vec2f(-radDir.y, radDir.x);
      let spokeSign = select(-1.0, 1.0, spokeSin >= 0.0);
      let ringSign = select(-1.0, 1.0, ringWave >= 0.0);
      let facetSlope = tanDir * (spokeSign * spokes * 0.52) + radDir * (ringSign * rings * 0.34);
      let slopeScale = sev * radialEnv * normalAA * fritClear;
      let normalSlope = clamp(facetSlope * slopeScale, vec2f(-0.55), vec2f(0.55));

      // White milky internal scatter & opacity boost along fracture veins with distance-AA spatial mean fallback.
      let meanVein = sev * radialEnv * 0.24;
      let veinFiltered = mix(meanVein, vein * sev, veinAA);
      let coreFiltered = mix(sev * radialEnv * 0.08, core * sev, veinAA);
      let frost = clamp((veinFiltered * 0.88 + coreFiltered * 0.52 + sev * sev * 0.14 * radialEnv) * fritClear, 0.0, 1.0);
      let alphaBoost = clamp((veinFiltered * 0.58 + coreFiltered * 0.40 + sev * 0.10 * radialEnv) * fritClear, 0.0, 0.85);
      outMod = VehicleGlassCrackMod(normalSlope, alphaBoost, frost);
    }
  }
  return outMod;
}

struct VehicleGlassBulletHoleMod {
  holeCore: f32,
  holeRim: f32,
  webVein: f32,
  normalSlope: vec2f,
}

// Crisp laminated windscreen bullet entry hole + milky crushed-PVB collar + growing radial & concentric
// spiderweb cracks (#2266). Reads primary bullet hub (dash.yz in continuous pane p2 fine units) and
// hit count (dash.w >= 1.0). Strict no-op when dash.w < 0.5, on non-windshield panes, or on frit/mirrors.
// Single-exit, uniform control flow (safe for fwidth/textureSample).
fn vehicleDamageGlassBulletHole(
  in: SculptedV,
  m: SculptedMaterial,
  dash: vec4f,
  fw: f32,
) -> VehicleGlassBulletHoleMod {
  var outHole = VehicleGlassBulletHoleMod(0.0, 0.0, 0.0, vec2f(0.0));
  let hitCount = dash.w;
  let isWindowGlass = m.optics.y > 0.001 && m.flags.y < 0.5 && m.flags.w < 1.5 &&
    m.mr.y < 0.9 && in.ids.w != 12u && in.ids.w != 13u;
  let fritClear = 1.0 - clamp(m.extra0.z, 0.0, 1.0);
  if (hitCount >= 0.5 && isWindowGlass && fritClear > 0.001) {
    let pose = sculptedPose[in.car].bone[in.ids.x];
    let rawLocalN = (vec4f(in.n, 0.0) * pose).xyz;
    let nLen2 = dot(rawLocalN, rawLocalN);
    let localN = select(vec3f(0.0, 1.0, 0.0), rawLocalN * inverseSqrt(nLen2), nLen2 > 1e-8);
    let zone = vehicleGlassZoneFromVert(in.ids, in.rest, localN);
    if (zone == 0u) {
      let p2 = vec2f(in.rest.z, in.rest.y * 0.82 - in.rest.x * 0.57);
      let delta = p2 - dash.yz;
      let dist = length(delta);
      let ang = atan2(delta.y, delta.x + 1e-5);

      let fSafe = max(fw, 0.0);
      let aaWidth = max(0.05, fSafe * 1.1);
      let normalAA = 1.0 - smoothstep(0.14, 0.44, fSafe);
      let veinAA = 1.0 - smoothstep(0.16, 0.52, fSafe);

      let jag = (deformNoise(in.rest * 0.45 + vec3f(3.7, 1.9, 6.1)) - 0.5) * 0.36;
      let rHole = dist + jag * 0.14;

      // Crisp dark bullet puncture bore (~1.3 cm radius in 2.5 cm fine units).
      let holeCore = (1.0 - smoothstep(0.36, 0.58 + aaWidth, rHole)) * fritClear;

      // Bright pulverized PVB laminated-glass collar ringing the dark bore: in shot-windscreen photos a broad, even,
      // near-white diffuse band that holds full strength out to ~3 bore radii (~1.4 fine units) and fades by ~4.5
      // radii, well inside the clear pane. Kept uniform (the scatter is diffuse); the glints ride on facet normals.
      let extraHits = clamp(hitCount - 1.0, 0.0, 5.0);
      let rimPlateau = 1.4 + extraHits * 0.12;
      let rimOuter = 2.1 + extraHits * 0.18;
      let holeRim = smoothstep(0.34, 0.56, rHole) *
        (1.0 - smoothstep(rimPlateau, rimOuter + aaWidth, rHole)) * fritClear;
      // Crushed-glass facets: per-cell hashed tilts over the collar catch the sun as sharp glints (AA-faded).
      let facetCell = floor(p2 * 5.5);
      let facetA = deformHash(vec3f(facetCell, 7.1)) * 6.2831853;
      let facetTilt = deformHash(vec3f(facetCell, 2.9)) * 0.42;
      let facetSlope = vec2f(cos(facetA), sin(facetA)) * (facetTilt * holeRim * normalAA);

      // Radial fracture spokes & staggered concentric spiderweb rings growing with hit count.
      let growth = clamp(extraHits * 0.28, 0.0, 1.0);
      let reach = mix(6.5, 20.0, growth);
      let radialEnv = (1.0 - smoothstep(reach * 0.48, reach, dist)) * smoothstep(0.42, 0.72, dist);

      let spokeFreq = 12.0;
      let spokeSin = sin(ang * spokeFreq + jag * 1.6 + sin(dist * 0.55) * 0.16);
      let spokeDist = abs(spokeSin) * max(dist, 0.9) / spokeFreq;
      let primarySpoke = 1.0 - smoothstep(0.035, 0.12 + aaWidth, spokeDist);
      let secDist = abs(sin(ang * 24.0 - jag * 1.9)) * max(dist, 1.2) / 24.0;
      let secSpoke = (1.0 - smoothstep(0.025, 0.09 + aaWidth, secDist)) * smoothstep(0.15, 0.75, growth);
      let spokes = max(primarySpoke, secSpoke * 0.78);

      let sector = floor((ang + 3.14159265) * (spokeFreq / 3.14159265));
      let ringShift = deformHash(vec3f(sector, floor(hitCount), 1.3)) * 3.14159265;
      let ringFreq = 1.15;
      let ringWave = sin(dist * ringFreq + ringShift + jag * 1.1);
      let ringDist = abs(ringWave) / ringFreq;
      let rings = (1.0 - smoothstep(0.03, 0.11 + aaWidth, ringDist)) * smoothstep(0.85, 1.65, dist);

      let rawWeb = clamp(max(spokes, rings * 0.90), 0.0, 1.0) * radialEnv;
      let webVein = mix(radialEnv * 0.22, rawWeb, veinAA) * fritClear;

      let invDist = inverseSqrt(max(dot(delta, delta), 1e-6));
      let rDir = delta * invDist;
      let tDir = vec2f(-rDir.y, rDir.x);
      let spokeSign = select(-1.0, 1.0, spokeSin >= 0.0);
      let ringSign = select(-1.0, 1.0, ringWave >= 0.0);
      let rawSlope = (rDir * (holeRim * 0.20 + ringSign * rings * 0.30 * radialEnv) +
        tDir * (spokeSign * spokes * 0.45 * radialEnv)) * normalAA * fritClear + facetSlope * fritClear;
      let normalSlope = clamp(rawSlope, vec2f(-0.55), vec2f(0.55));
      outHole = VehicleGlassBulletHoleMod(holeCore, holeRim, webVein, normalSlope);
    }
  }
  return outHole;
}
`

/** Frozen physical & AA tuning constants mirroring `vehicleDamageGlassCrack` inside `VEHICLE_DAMAGE_WGSL` (#2186). */
export const VEHICLE_GLASS_CRACK_SPEC = Object.freeze({
  crackNoopEps: 0.001,
  fritOpticalRole: 7.0,
  mirrorMetalThreshold: 0.9,
  maxWindowOpticalRole: 1.5,
  voronoiCellSizeFine: 22.0,
  voronoiJitter: 0.56,
  sideNormalMinZ: 0.58,
  sideNormalRatioX: 1.25,
  sunroofMinAbsNy: 0.96,
  sunroofMinRestX: -24.0,
  frontRearSplitRestX: -4.0,
  normalAaStartFw: 0.14,
  normalAaEndFw: 0.44,
  veinAaStartFw: 0.16,
  veinAaEndFw: 0.52,
  maxNormalSlope: 0.55,
  maxAlphaBoost: 0.85,
  maxFrost: 1.0,
})
