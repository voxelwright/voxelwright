// Vehicle-agnostic sculpted-car paint PBR WGSL hooks (#2163).
// Wave 1.1 (automotive paint: metallic micro-flakes, dual-tone flop, clearcoat depth, per-car repaint)
// evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// All hooks are called in uniform control flow so derivatives (`fwidth`/`dpdx`) and `textureSample`
// are always legal before per-material `m.flags` checks. Wave 0 baseline preserves W0.1a visuals.

export const VEHICLE_PBR_PAINT_WGSL = /* wgsl */ `
// Paint surface micro-detail normal slope in panel space (lacquer orange peel).
// Called in uniform control flow; gates output internally on paint material flags.
fn vehiclePbrPaintNormalSlope(
  panel: vec2f,
  fw: f32,
  m: SculptedMaterial,
  motion: vec4f,
) -> vec2f {
  var slope = vec2f(0.0);
  if (m.flags.x > 0.0 && fw < 0.5 && m.flags.y < 0.5) {
    slope = lacquerSlope(panel, fw) * 0.035;
  }
  return slope;
}

// Per-fragment paint material hook (Wave 1.1: repaint override, finish params, clearcoat tuning).
// Called in uniform control flow (safe for fwidth/textureSample); gate writes on m.flags.x > 0.0.
fn vehiclePbrPaintSurface(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  fw: f32,
  paintColor: vec4f,
  paintFinish: vec4f,
) -> SculptedSurface {
  return surf;
}

// Post-combine paint radiance hook (Wave 1.1: distance-antialiased metallic micro-flake glints & flop).
// Called in uniform control flow (safe for fwidth/textureSample); gate writes on m.flags.x > 0.0.
fn vehiclePbrPaintRadiance(
  in: SculptedV,
  m: SculptedMaterial,
  surf: SculptedSurface,
  litEnv: SculptedLighting,
  baseLit: vec3f,
  paintFinish: vec4f,
) -> vec3f {
  return baseLit;
}
`
