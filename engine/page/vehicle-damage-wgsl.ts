// Vehicle-agnostic sculpted-car physical destruction & wear WGSL hooks (#2163).
// Wave 1.3b (crash-grid vertex crumple, cofactor normals, paint scrapes/primer/char wear),
// Wave 3.2 (spiderweb glass cracking), and Wave 3.5 (deflated tire contact-patch squash)
// evolve ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// Both COLOR and SHADOW shaders expose `sculptedPose`, `crashGrid`, and `crashSampler` under
// identical names, and `vehicleDamageVertex` receives both `bodyPose` (bone 0) and `bonePose`
// so spinning tire meshes can locate their unspun ground contact patch cleanly.
// Wave 0 stubs preserve authored rest geometry, paint, and glass visuals identically.

/** Shared vertex deformation snippet compiled into both COLOR and SHADOW shaders. */
export const VEHICLE_DAMAGE_VERTEX_WGSL = /* wgsl */ `
struct VehicleVertexDeform {
  pos: vec3f,
  normal: vec3f,
  strain: f32,
}

// Vertex crumple & flat-tire squash hook (Wave 1.3b crash-grid + Wave 3.5 tire deflation).
// ids.x = bone index (0..27), ids.w = semantic partId (24..27 = tires FL..RR).
// Both COLOR and SHADOW expose sculptedPose, crashGrid, and crashSampler identically.
fn vehicleDamageVertex(
  p: vec3f,
  n: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
) -> VehicleVertexDeform {
  return VehicleVertexDeform(p, n, 0.0);
}
`

/** Complete damage WGSL module (vertex crumple/tire-squash + paint wear + glass crack hooks). */
export const VEHICLE_DAMAGE_WGSL = VEHICLE_DAMAGE_VERTEX_WGSL + /* wgsl */ `
// Paint scratch, exposed primer, bare metal & soot/char wear hook (Wave 1.3b).
// Called in uniform control flow (surf.wear is seeded from in.strain), safe for fwidth/textureSample.
fn vehicleDamagePaintWear(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
) -> SculptedSurface {
  return surf;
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
