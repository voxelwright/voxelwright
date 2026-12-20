// Vehicle-agnostic sculpted-car lighting, live displays & weather response WGSL hooks (#2163).
// Wave 3.1 (layered headlamp/taillamp optics, live dash displays, animated signals, rain/wet response)
// evolves ONLY this file without modifying `vehicle-pbr-compose.ts` or `sculpted-car-shader.ts`.
// All hooks are called in uniform control flow so `fwidth`/`textureSample` stay valid before per-material branches.
// Wave 0 baseline preserves W0.1a 7-segment display, lamp modulation, and raindrop beads identically.

export const VEHICLE_PBR_LIGHTS_WGSL = /* wgsl */ `
// Branchless bit-packed 7-segment digit mask (avoids dynamically-indexed local var arrays on Metal).
fn sculptedDigitBits(val: u32) -> u32 {
  let w0 = 63u | (6u << 7u) | (91u << 14u) | (79u << 21u);
  let w1 = 102u | (109u << 7u) | (125u << 14u) | (7u << 21u);
  let w2 = 127u | (111u << 7u);
  let word = select(select(w2, w1, val < 8u), w0, val < 4u);
  return (word >> ((val & 3u) * 7u)) & 127u;
}

// Generic 7-segment numeric readout in display-local millimetres, scaled to manifest display height.
fn sculptedSevenSeg(xy: vec2f, value: u32, centerY: f32, halfHeight: f32, footprint: f32) -> f32 {
  let digits = select(select(1u, 2u, value > 9u), 3u, value > 99u);
  let scale = 19.0 / max(halfHeight, 1.0);
  let sx = xy.x * scale;
  let sy = (xy.y - centerY) * scale;
  let stepX = select(23.2, 16.2, digits == 3u);
  let col = clamp(i32(floor(sx / stepX + f32(digits) * 0.5)), 0, i32(digits) - 1);
  let place = digits - 1u - u32(col);
  let val = (value / select(select(1u, 10u, place == 1u), 100u, place == 2u)) % 10u;
  let bits = sculptedDigitBits(val);
  let center = (f32(col) + 0.5 - f32(digits) * 0.5) * stepX;
  let x = sx - center;
  let y = sy;
  let hw = stepX * 0.316;
  let r = select(1.94, 1.62, digits == 3u);
  let a = max(0.16, min(2.2, footprint * scale * 0.5));
  let hmask = select(select(8u, 1u, y > 0.0), 64u, abs(y) < 7.4);
  let vmask = select(select(16u, 4u, x > 0.0), select(32u, 2u, x > 0.0), y > 0.0);
  let dh = length(vec2f(max(abs(x) - hw + 0.68, 0.0), min(abs(y), abs(abs(y) - 14.8))));
  let dv = length(vec2f(abs(x) - hw, max(abs(abs(y) - 7.4) - 6.33, 0.0)));
  let d = min(select(99.0, dh, (bits & hmask) != 0u), select(99.0, dv, (bits & vmask) != 0u));
  return 1.0 - smoothstep(r - a, r + a, d);
}

// Weather micro-detail normal slope in panel space (raindrops & wet glass bead deflection).
// Called in uniform control flow; gates output internally on paint/glass exterior flags.
fn vehiclePbrWeatherNormalSlope(
  panel: vec2f,
  fw: f32,
  m: SculptedMaterial,
  motion: vec4f,
  nv: f32,
) -> vec2f {
  var slope = vec2f(0.0);
  if ((m.flags.x > 0.0 || m.optics.y > 0.0) && fw < 0.5 && m.flags.y < 0.5 && motion.w > 0.001) {
    let drop = rainSlope(panel, fw, motion.y, motion.w);
    slope = select(drop, wetPaneSlope(drop, nv), m.optics.y > 0.0);
  }
  return slope;
}

// Lamp, optical strip & manifest-driven digital dash display emissive evaluation.
// Called in uniform control flow (safe for fwidth/textureSample).
fn vehiclePbrLampEmissive(
  in: SculptedV,
  m: SculptedMaterial,
  baseEm: vec3f,
  fw: f32,
  bulbs: vec4f,
  lampDamage: vec4f,
) -> vec3f {
  var em = baseEm;
  let cabin = m.flags.y > 0.5;
  if (cabin && bulbs.w > 0.5 && m.flags.z > 0.5 && modelParams.displayOrigin.w > 0.5) {
    let q = (in.rest * modelParams.scale.y - modelParams.displayOrigin.xyz) * 1000.0;
    let planeDist = abs(dot(modelParams.displayPlane.xyz, q) + modelParams.displayPlane.w);
    if (
      abs(q.z) < modelParams.displayBounds.x &&
      abs(q.y - modelParams.displayBounds.y) < modelParams.displayBounds.z &&
      planeDist < modelParams.displayBounds.w
    ) {
      em += modelParams.displayColor.rgb * sculptedSevenSeg(
        q.zy,
        u32(bulbs.w),
        modelParams.displayBounds.y,
        modelParams.displayBounds.z,
        fw * modelParams.scale.z,
      );
    }
  }
  if (in.ids.z == 1u) {
    em *= 0.62 + 0.42 * bulbs.x;
  }
  if (in.ids.z == 2u) {
    if (m.flags.w == 3.0) { em *= 0.55 + 1.35 * min(bulbs.x, 1.0) + 5.5 * bulbs.y; }
    if (m.flags.w == 4.0) { em *= 0.66 + min(bulbs.x, 1.0) + 1.9 * bulbs.y; }
    if (m.flags.w == 5.0) { em += vec3f(1.0, 0.985, 0.95) * bulbs.z * 4.4; }
  }
  if (in.ids.z == 3u) {
    em *= 0.28 + 0.53 * min(bulbs.x, 1.0);
  }
  return em;
}
`
