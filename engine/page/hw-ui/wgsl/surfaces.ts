// Shared material inputs, bake outputs, shadows and hardware details.
export const SURFACES_WGSL = /* wgsl */ `
// ---------- kinds ----------

// During a bake these hold the projected refraction direction and
// thickness-dependent transmission of the visible surface. The direct
// pipelines have no consumer for them and the compiler removes the stores.
var<private> opticalOffset: vec2f;
var<private> transmissionWeight: f32;

struct Shaded { col: vec3f, cov: f32, glow: vec3f, shade: f32 };

struct Prim {
  px: vec2f,
  q: vec2f,       // from the centre
  b: vec2f,       // half size
  r: f32,
  ch: f32,
  depth: f32,
  press: f32,
  value: f32,
  led: f32,
  emitterY: f32,
  scale: f32,
  color: vec4f,
  flags: u32,
  finish: u32,
};

fn dropShadow(sd: f32, depth: f32, strength: f32) -> f32 {
  // sd is measured from the projected silhouette. The part itself masks
  // the shadow in finishSurface, including when the projection is offset.
  return strength * exp(-max(sd, 0.0) / max(depth * 0.9, 1.0));
}

// Recessed hex socket or slotted insert in a countersunk bore. The conical recess, tool cut
// and rim face different directions, so each catches a different probe.
fn fastener(under: vec3f, q: vec2f, p: Prim, amb: vec3f) -> vec3f {
  let r = length(q);
  // Concentric rings on a countersunk head. The cone points inwards
  // while its burnished outer lip points out, reversing the highlight.
  let d = q / max(r, 0.01);
  let insert = T.plate.a > 0.5;
  let slope = 1.55 * smoothstep(2.4, 4.1, r) - 2.3 * smoothstep(4.3, 5.2, r);
  let normal = normalize(vec3f(d * slope, 1.0));
  if (r < 5.1) {
    opticalOffset = -normal.xy * (0.52 - 0.26 * T.metal.a);
    transmissionWeight = 0.0;
  }
  let finish = select(vec3f(0.11, 0.115, 0.12), T.metal.rgb * vec3f(0.96, 0.78, 0.48), insert);
  let env = litMetal(finish, normal, T.metal.a, 1.0, p.px, 12.0 * p.scale, amb, 0.26);
  let studio = litStudioMetal(finish, normal, T.metal.a, 1.0, amb, 0.24);
  let metal = select(env, max(env, studio * 0.62), insert);
  let hex = max(abs(q.x), dot(abs(q), vec2f(0.5, 0.8660254))) - 1.86;
  let bevel = dot(d, vec2f(-0.41, -0.65));
  let seat = mix(0.14, 0.60 + 0.34 * bevel, smoothstep(-0.45, 0.55, hex));
  let rim = (1.0 - smoothstep(0.0, 0.85, abs(r - 4.15))) * (0.58 - 0.42 * bevel);
  let land = (1.0 - smoothstep(0.0, 0.88, abs(r - 2.4))) * (0.26 - 0.20 * bevel);
  let drive = (1.0 - smoothstep(0.28, 0.79, abs(q.x + 0.63 * q.y))) * (1.0 - smoothstep(1.6, 2.6, r));
  let head = metal * (seat + rim + land + select(0.0, 0.16 * drive, insert)) * select(1.2, 1.02, insert)
    + select(vec3f(0.036), finish * vec3f(0.085, 0.058, 0.022), insert) * (rim + land) / max(F.exposure, 1e-3);
  let bore = mix(head, under * 0.56, smoothstep(4.25, 5.20, r));
  return mix(bore, under, smoothstep(5.00, 6.20, r));
}
`
