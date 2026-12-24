// Where rain stands on a street, and how what stands moves (#2591). One owner: the street's own shading, the half-size
// reflections and the cars' mirror images all ask here. When the cars' pass kept its own copy, a car lay mirrored in
// smooth pools that were not there.

/** What the including shader calls its own numbers. */
export interface RoadPoolNames {
  /** Phases of the patterns, wrapped to the world in f64 on the CPU (`patPuddle`, `patWet`, `patRipple`). */
  puddle: string
  wet: string
  ripple: string
  /** Seconds. */
  time: string
  /** The eye, in the frame `p` is in. */
  eye: string
}

/** WGSL (needs `noise2` and `hash2i`; no bindings of its own). */
export function roadPoolsWgsl(at: RoadPoolNames): string {
  return /* wgsl */ `
// How high water stands: 0 where it starts to, below that a film that thins to damp stone. On a surveyed road it follows the
// ground (retention: wheel paths, dips and patches, less the slope that sheds it, core/src/road.rs) and the gutter, and only
// a little noise, the unevenness the survey is too coarse for.
fn poolStand(p: vec3f, n: vec3f, retention: f32, wet: f32, road: bool, gutter: f32) -> f32 {
  let low = noise2(p.xz * 0.023 + ${at.puddle}.xy);
  let mid = noise2(p.xz * 0.071 + ${at.puddle}.zw);
  let noise = select(low * 0.68 + mid * 0.32, low * 0.5 + mid * 0.5, road);
  // On a steep street rain does not stand, but it does not leave either: it runs down it as a film, deepest where the ground is.
  let grade = dot(n.xz, n.xz) / max(n.y * n.y, 0.01);
  let shed = 0.24 * grade / (0.0036 + grade);
  let rag = noise2(p.xz * 0.23 + ${at.wet}.xy) - 0.5;
  let field = select(noise + retention, 0.36 + 0.80 * (noise - 0.5) + 0.30 * rag + 1.3 * (retention + shed) + 0.14 * gutter - 0.35 * shed, road);
  return field - (0.52 - 0.16 * wet);
}
// 0 to 1: how much of a pool stands there.
fn poolCover(stand: f32, stuff: u32, wet: f32) -> f32 {
  return smoothstep(0.0, 0.12 + 0.04 * wet, stand) * smoothstep(0.04, 0.26, wet) * select(0.58, 1.0, stuff == 6u || stuff == 7u);
}
// How the water's face leans, over x and z. wide: how many pixels a 10 cm cell spans.
fn poolLean(p: vec3f, n: vec3f, wide: f32, puddle: f32, wet: f32, rain: f32) -> vec2f {
  var lean = (vec2f(noise2(p.xz * 0.23 + ${at.wet}.xy), noise2(p.zx * 0.29 + ${at.wet}.zw)) - vec2f(0.5)) * (0.030 * wet * (1.0 - puddle * 0.35));
  let moved = puddle * min(rain * 1.5, 1.0);
  if (wide > 0.8 && moved > 0.0) {
    // Rain keeps every sheet of water moving, so what lies in it breaks into short pieces.
    let q = p.xz * 0.37 + ${at.ripple}.zw;
    let s = 2.0 * q + vec2f(0.55, -0.41) * ${at.time};
    lean += (vec2f(noise2(s), noise2(s.yx + vec2f(37.0, 11.0))) - vec2f(0.5)) * (0.055 * moved * smoothstep(0.8, 2.5, wide));
    // Down a hill it runs in low waves, one behind the other, right across the way it flows: what stands behind them is cut
    // into level strokes. The city's streets lie 1 in 6 off the compass, and so do the waves.
    let steep = length(n.xz);
    if (steep > 0.03) {
      let way = select(vec2f(1.0, 6.0), vec2f(6.0, -1.0), abs(n.x) > abs(n.z)) * 0.1643990;
      let down = way * select(-1.0, 1.0, dot(n.xz, way) > 0.0);
      let away = p - ${at.eye};
      // (Gone where a wave is under a pixel or two, seen as flat as it is.)
      let shown = smoothstep(0.25, 0.90, wide * abs(dot(away, n)) / max(length(away), 1.0));
      let wave = noise2(vec2f(1.5 * dot(q, down) - 2.2 * ${at.time}, 0.30 * dot(q, vec2f(-down.y, down.x))));
      lean += down * ((wave - 0.5) * 0.16 * moved * shown * smoothstep(0.03, 0.12, steep));
    }
  }
  if (rain > 0.01 && puddle > 0.04 && wet > 0.08 && wide > 0.65) {
    let ripFade = smoothstep(0.65, 2.2, wide) * puddle * min(rain, wet);
    let r0 = p.xz * 0.25 + ${at.ripple}.xy;
    let ci0 = vec2i(floor(r0)) & vec2i(2047);
    let cf0 = fract(r0);
    let h0a = hash2i(ci0);
    let h0b = hash2i((ci0 + vec2i(137, 293)) & vec2i(2047));
    let h0c = hash2i((ci0 + vec2i(521, 71)) & vec2i(2047));
    let age0 = fract(${at.time} * 1.15 + h0a);
    let off0 = cf0 - vec2f(0.32 + 0.36 * h0b, 0.32 + 0.36 * h0c);
    let dist0 = length(off0);
    let wave0 = sin((dist0 - age0 * 0.42) * 38.0) * exp(-abs(dist0 - age0 * 0.42) * 14.0)
      * (1.0 - age0) * smoothstep(0.0, 0.08, age0) * (1.0 - smoothstep(0.14, 0.32, dist0));

    let r1 = p.xz * 0.37 + ${at.ripple}.zw;
    let ci1 = vec2i(floor(r1)) & vec2i(2047);
    let cf1 = fract(r1);
    let h1a = hash2i((ci1 + vec2i(409, 613)) & vec2i(2047));
    let h1b = hash2i((ci1 + vec2i(733, 191)) & vec2i(2047));
    let h1c = hash2i((ci1 + vec2i(89, 887)) & vec2i(2047));
    let age1 = fract(${at.time} * 1.45 + h1a);
    let off1 = cf1 - vec2f(0.32 + 0.36 * h1b, 0.32 + 0.36 * h1c);
    let dist1 = length(off1);
    let wave1 = sin((dist1 - age1 * 0.40) * 42.0) * exp(-abs(dist1 - age1 * 0.40) * 15.0)
      * (1.0 - age1) * smoothstep(0.0, 0.08, age1) * (1.0 - smoothstep(0.14, 0.32, dist1));

    lean += ((off0 / max(dist0, 1e-4)) * wave0 + (off1 / max(dist1, 1e-4)) * wave1 * 0.75) * (0.13 * ripFade);
  }
  return lean;
}
// What the road's stones leave of a smooth image, for a pass that has no stones of its own. x: how much of the pool closes over
// them, y: how much a damp one shows (0 the black binder, 1 and over a wet face), zw: how it leans.
fn poolStones(p: vec3f, wide: f32, puddle: f32) -> vec4f {
  // (A stone is 2.5 cm, a quarter of a cell; gone where it is under a pixel or two.)
  let near = smoothstep(1.0, 2.5, 0.25 * wide);
  if (near <= 0.0) { return vec4f(puddle, 1.0, 0.0, 0.0); }
  let q = p.xz * 4.0 + 16.0 * ${at.ripple}.xy;
  let tall = noise2(q);
  let stone = 0.72 * near * clamp((tall - 0.30) / 0.5, 0.0, 1.0);
  let closed = smoothstep(stone - 0.06, stone + 0.26, puddle) * smoothstep(0.0, 0.16, puddle);
  let lean = (vec2f(noise2(q + vec2f(0.5, 19.0)), noise2(q.yx + vec2f(53.0, 0.5))) - vec2f(0.5)) * (0.16 * near * (1.0 - closed));
  return vec4f(closed, mix(mix(1.0, 0.15 + 2.6 * tall * tall, near), 1.0, closed), lean);
}
`
}
