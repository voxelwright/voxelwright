// Vehicle-agnostic sculpted-car glass & optical lens WGSL hooks (#2163).
// Wave 2.1b (Beer-Lambert absorption tint, screen-space refraction, side-mirror parallax, rain clip)
// evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// Wave 0 baseline preserves W0.1a transmissive glass & projector lens shading identically.

export const VEHICLE_PBR_GLASS_WGSL = /* wgsl */ `
// Single-exit glass & optical lens shading hook.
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
  glassCrack: vec4f,
  lampDamage: vec4f,
) -> vec4f {
  let crack = vehicleDamageGlassCrack(in, m, glassCrack, fw);
  let cabin = m.flags.y > 0.5;
  let window = m.flags.w == 1.0;
  let projector = m.flags.w == 2.0;
  let alpha = clamp(
    1.0 - (1.0 - envF.g) * m.optics.y * select(0.988, 0.835, window) + crack.alphaBoost,
    0.025,
    0.94,
  );
  let tint = mix(vec3f(0.017, 0.025, 0.031), surf.base.rgb * 0.08, select(0.28, 1.0, projector));
  let glassBody = tint * (litEnv.ambient + litEnv.sunlight / PI) * alpha;
  let reflection =
    skySpec +
    coatSpec +
    litEnv.sunlight * (directSpec + directCoat) +
    evalTubeGlass(in.p, surf.n, -litEnv.v, envF.g) * knobs.lighting0.w;
  let beam = select(vec3f(0.0), vec3f(0.9, 0.965, 1.0) * bulbs.x * 4.6, projector && in.ids.z == 1u);
  var glassLit = litLocal(in.p, surf.n, -litEnv.v, tint * 0.1, surf.rough, 0.45);
  if (cabin) {
    glassLit = vehiclePbrCabinShelter(glassLit, litEnv.exposure, false, true);
  }
  let rad = (glassBody + reflection * litEnv.reflGain + glassLit * 0.6 + beam) * litEnv.exposure;
  return vec4f(rad, alpha);
}
`
