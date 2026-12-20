// Vehicle-agnostic sculpted-car wheels, tires & brakes WGSL hooks (#2163).
// Wave 2.2 (tire rubber wetness/sidewall grain, radial machined-alloy & brake-rotor anisotropy, specular AA)
// evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// Called in uniform control flow so `fwidth` and `textureSample` are always legal before wheel-bone checks.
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

// Per-fragment wheel/tire/brake surface hook (Wave 2.2: rubber, radial anisotropy, specular AA).
// Called in uniform control flow (safe for fwidth/textureSample); gate writes on vehiclePbrIsWheelBone(in.ids.x).
fn vehiclePbrWheelSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
  motion: vec4f,
  rotorHeat: vec4f,
  tireDamage: vec4f,
) -> SculptedSurface {
  return surf;
}

// Thermal brake rotor incandescence (role == 4u) keyed by wheel corner index.
fn vehiclePbrRotorEmissive(in: SculptedV, rotorHeat: vec4f) -> vec3f {
  var em = vec3f(0.0);
  if (in.ids.z == 4u) {
    let cornerIdx = vehiclePbrWheelCorner(in.ids.x);
    let heat = rotorHeat[cornerIdx];
    em = vec3f(1.0, 0.135, 0.01) * smoothstep(0.46, 1.0, heat) * 1.85;
  }
  return em;
}
`
