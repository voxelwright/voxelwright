// Vehicle-agnostic sculpted-car interior PBR WGSL hooks (#2163).
// Wave 1.2 (Charlie sheen fabric/Alcantara, procedural leather grain, brushed metal anisotropy, cabin AO)
// evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// All hooks are called in uniform control flow so derivatives (`fwidth`) and `textureSample` are legal
// before per-material `m.flags.y > 0.5` checks. Wave 0 baseline preserves W0.1a visuals identically.

export const VEHICLE_PBR_INTERIOR_WGSL = /* wgsl */ `
// Per-fragment interior material hook (Wave 1.2: leather grain, Alcantara/cloth, brushed metal).
// Called in uniform control flow (safe for fwidth/textureSample); gate writes on m.flags.y > 0.5.
fn vehiclePbrInteriorSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
) -> SculptedSurface {
  return surf;
}

// Soft luminance shoulder attenuating unoccluded local street/headlight beams inside the cabin.
fn vehiclePbrCabinShelter(light: vec3f, exposure: f32, panel: bool, crystal: bool) -> vec3f {
  let peak = max(light.x, max(light.y, light.z)) * exposure;
  let transmission = select(select(0.30, 0.12, panel), 0.075, crystal);
  let limit = select(select(0.215, 0.047, panel), 0.018, crystal);
  return light * (transmission / (1.0 + peak * (transmission / limit)));
}

// Cabin indirect-light height occlusion multiplier (1.0 outside cabin).
fn vehiclePbrCabinOcclusion(in: SculptedV, m: SculptedMaterial) -> f32 {
  let cabin = m.flags.y > 0.5;
  let cabinHeight = smoothstep(12.0, 44.0, in.rest.y);
  return select(1.0, 0.32 + 0.36 * cabinHeight, cabin);
}

// Interior cloth/velvet/Alcantara grazing sheen lobe (Wave 1.2 upgrades to Charlie sheen BRDF).
fn vehiclePbrInteriorSheen(
  surf: SculptedSurface,
  litEnv: SculptedLighting,
  m: SculptedMaterial,
) -> vec3f {
  return surf.pile * pow(1.0 - litEnv.nv, 2.0) * (litEnv.fill + litEnv.sunlight * 0.30);
}
`
