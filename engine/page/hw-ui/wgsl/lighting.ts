export const LIGHTING_WGSL = /* wgsl */ `
// ---------- the scene behind ----------

/** Sharp scene radiance at a target pixel (pre-tonemap HDR). */
fn sceneAt(px: vec2f) -> vec3f {
  if (BAKE) { return vec3f(0.0); }
  let uv = clamp(px * F.invTarget * F.srcUvMax, F.srcUvLo, F.srcUvHi);
  return textureSampleLevel(scene, lin, uv, 0.0).rgb;
}

/** Blurred scene radiance from the pyramid at level lod. */
fn pyrAt(px: vec2f, lod: f32) -> vec3f {
  if (BAKE) { return vec3f(0.0); }
  let uv = clamp(px * F.invTarget, vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(pyr, lin, uv, clamp(lod, 0.0, F.lods - 1.0)).rgb;
}

/** The scene's mean radiance: four taps of the pyramid's coarsest level. */
fn ambient() -> vec3f {
  if (BAKE) { return vec3f(0.0); }
  let top = F.lods - 1.0;
  let t = F.targetPx;
  return (pyrAt(t * vec2f(0.25, 0.25), top) + pyrAt(t * vec2f(0.75, 0.25), top)
        + pyrAt(t * vec2f(0.25, 0.75), top) + pyrAt(t * vec2f(0.75, 0.75), top)) * 0.25;
}

/**
 * Light reflected toward the viewer by a surface of normal n. A flat face mirrors the room in front of the screen,
 * which the picture does not hold: a dim share of the ambient. A tilted face (a bevel, a chamfer, a knob's shoulder)
 * mirrors the scene beyond the edge it faces: the perimeter probe, read from the pyramid at a level that grows with
 * roughness.
 */
fn envSpec(px: vec2f, n: vec3f, rough: f32, reach: f32, amb: vec3f) -> vec3f {
  let r = reflect(VIEW_IN, n);
  let side = length(r.xy);
  if (side < 1e-5) { return amb * 0.3; }
  if (BAKE) { return amb * (0.3 * (1.0 - clamp(side * 1.8, 0.0, 1.0))); }
  let dir = r.xy / side;
  let probe = pyrAt(px + dir * reach * (0.6 + side), 1.5 + rough * (F.lods - 2.0));
  return mix(amb * 0.3, probe, clamp(side * 1.8, 0.0, 1.0));
}

fn schlick(f0: vec3f, cosT: f32) -> vec3f {
  let u = 1.0 - clamp(cosT, 0.0, 1.0);
  let u2 = u * u;
  return f0 + (vec3f(1.0) - f0) * (u2 * u2 * u);
}

/** The key light's level: the scene's own, or the studio's when that is brighter (a dark scene). */
fn keyLevel(amb: vec3f) -> f32 {
  return max(clamp(hwLuma(amb) * 2.0, 0.0, 1.2), STUDIO_KEY / max(F.exposure, 1e-3));
}

/** The key light on a surface of normal n, from the upper left. */
fn keyLight(n: vec3f, amb: vec3f) -> f32 {
  return (0.35 + 0.65 * max(dot(n, keyN()), 0.0)) * keyLevel(amb);
}

/**
 * The key's highlight (normalised Blinn-Phong, lobe from roughness, Fresnel at the half vector), per unit key level.
 * A flat face sits outside the lobe; a bevel or shoulder turned toward the key catches a crisp line of it.
 */
fn keySpec(n: vec3f, rough: f32, f0: vec3f) -> vec3f {
  let ndh = dot(n, keyHalf());
  if (ndh <= 0.0) { return vec3f(0.0); }
  let a = max(rough * rough, 0.004);
  let sh = clamp(2.0 / (a * a) - 2.0, 4.0, 512.0);
  if ((1.0 - ndh) * sh > 14.0) { return vec3f(0.0); }
  let d = min((sh + 2.0) * 0.15915494 * pow(ndh, sh), 40.0);
  return schlick(f0, keyHalf().z) * d;
}

/** Opaque lacquer, plastic or ceramic: diffuse plus a dielectric Fresnel reflection of the probes and the key. */
fn litDielectric(base: vec3f, n: vec3f, rough: f32, ao: f32, px: vec2f, reach: f32, amb: vec3f) -> vec3f {
  let fr = schlick(vec3f(0.04), n.z);
  let diffuse = base * (amb * 0.55 + vec3f(keyLight(n, amb))) * ao;
  let spec = envSpec(px, n, rough, reach, amb) * fr * (1.0 - rough * 0.6);
  return diffuse * (vec3f(1.0) - fr) + (spec + keySpec(n, rough, vec3f(0.04)) * keyLevel(amb)) * ao;
}

/** Metal lit by the studio alone: no probe, so nothing bright beside it shows in it (a toggle's state stays its own). */
fn litStudioMetal(f0: vec3f, n: vec3f, rough: f32, ao: f32, amb: vec3f, sheen: f32) -> vec3f {
  let fr = schlick(f0, n.z);
  return (fr * (amb * 0.3 + vec3f(keyLight(n, amb) * (0.25 + sheen))) + keySpec(n, rough, f0) * keyLevel(amb)) * ao;
}

/** Metal: no diffuse, coloured Fresnel reflection of the probes plus the key light's sheen. */
fn litMetal(f0: vec3f, n: vec3f, rough: f32, ao: f32, px: vec2f, reach: f32, amb: vec3f, sheen: f32) -> vec3f {
  let fr = schlick(f0, n.z);
  let env = envSpec(px, n, rough, reach, amb);
  return fr * (env + vec3f(keyLight(n, amb) * (0.25 + sheen))) * ao;
}

fn ledColor(c: vec4f, flags: u32, px: vec2f) -> vec3f {
  var base = select(T.led.rgb, c.rgb * LED_GAIN, c.a > 0.5);
  // Meter zones, health and other fixed signals keep their assigned colour.
  if (c.a < 0.5 && ((flags & 16u) != 0u || T.led.a > 1.5)) {
    let w = 0.5 + 0.5 * sin(F.time * 1.3 + (px.x + px.y) * 0.004);
    base = mix(base, T.led2.rgb, w);
  }
  return base;
}
`
