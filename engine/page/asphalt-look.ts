// The look of San Francisco's asphalt where a ray meets it (#810): tyre-polished patches, aggregate grain and sparse
// weathered cracks, as one WGSL function the march's shading calls on a road surface. It changes only what faces up.
//
// Every pattern is keyed on whole 10 cm cells wrapped to 2048 (204.8 m) before anything becomes a float, so a crack
// keeps its place to the millimetre at x 516,000, z 664,000, where an f32 steps by 6 cm. The lattices are powers of
// two that divide 2048, so the wrap has no seam.
//
// What it is tuned to: a matte-satin road under a low warm sun. Tyres polish the dry binder from `baseRough` (about
// 0.92) down into 0.64..0.88 in broad organic patches, so a grazing sun lays a wide warm sheen down a hill without the
// road blowing out to wet ice. Cracks are sparse jagged seams (albedo 0.52..0.66 of the road's), rough (0.94), broken
// by a 1.6 m gate so no contour closes into a ring, with subtle walls that tilt the normal by at most 0.04. Cracks and
// grain fade in by the cell's size on screen (`sharp`, pixels a cell spans), so a far road never shimmers. Wet roads
// keep their caller's roughness and an unbent normal, so puddle reflections stay clean.

/** The numbers of the look, one owner: the WGSL below is written from these. */
export const ASPHALT = {
  /** Whole cells are wrapped by this mask (2048 cells, 204.8 m) before they become floats. */
  wrap: 2047,
  /** Dry roughness where tyres have polished the road most, and where least. */
  polishedRough: 0.64,
  unpolishedRough: 0.88,
  /** A crack's albedo against the road's, darkest and lightest, and its roughness. */
  crackDarkMin: 0.52,
  crackDarkMax: 0.66,
  crackRough: 0.94,
  /** The largest tilt a crack's wall gives the normal (before it is renormalised). */
  crackTilt: 0.04,
  /** Cracks fade in from this many pixels a cell spans, fully over `crackFadeSpan` more. */
  crackFadeFrom: 1.5,
  crackFadeSpan: 4.0,
} as const

/** How much of the cracks show when a cell spans `sharp` pixels: 0 far, 1 near (the WGSL's gate, for checks and tuning). */
export function asphaltCrackFade(sharp: number): number {
  return Math.max(0, Math.min(1, (sharp - ASPHALT.crackFadeFrom) / ASPHALT.crackFadeSpan))
}

const f = (n: number) => n.toFixed(4)

/**
 * `asphaltLook(worldCell, q, n, sharp, wetness, baseAlbedo, baseRough) -> AsphaltLook` (WGSL; no bindings).
 *
 * `worldCell` is the hit's corner in whole 10 cm world cells (`hit.cell * i32(1u << hit.level)`), `q` where in it the
 * ray met it in 10 cm cells: [0, 1]^3 for a fine cell; for a coarse one pass `q * f32(1u << hit.level)` and the
 * pattern stays continuous (any whole part of `q` is moved into the cell before the wrap). `n` is the surface's normal,
 * `sharp` how many pixels a cell spans, `wetness` 0 dry to 1 soaked. Helpers are `asph`-prefixed; single exit, no loops.
 */
export const ASPHALT_LOOK_WGSL = /* wgsl */ `
struct AsphaltLook { albedo: vec3f, n: vec3f, rough: f32 }

// A lattice point's hash in [0, 1], all in integers.
fn asphHash(c: vec2i, seed: u32) -> f32 {
  var h = (bitcast<u32>(c.x) * 0x8da6b343u) ^ (bitcast<u32>(c.y) * 0xd8163841u) ^ (seed * 0xcb1ab31fu);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return f32(h >> 8u) * (1.0 / 16777215.0);
}

// Value noise on a lattice of 2^k cells over the wrapped plane: x its value, yz its slope per cell along x and z.
// c is the wrapped whole cell (0..${ASPHALT.wrap}), fr the remainder in it.
fn asphNoise(c: vec2i, fr: vec2f, k: u32, seed: u32) -> vec3f {
  let s = f32(1u << k);
  let m = vec2i(${ASPHALT.wrap} >> k);
  let i = (c >> vec2u(k)) & m;
  let j = (i + vec2i(1)) & m;
  let l = (vec2f(c & vec2i(i32(1u << k) - 1)) + fr) / s;
  let u = l * l * (3.0 - 2.0 * l);
  let du = 6.0 * l * (1.0 - l) / s;
  let a = asphHash(i, seed);
  let b = asphHash(vec2i(j.x, i.y), seed);
  let e = asphHash(vec2i(i.x, j.y), seed);
  let d = asphHash(j, seed);
  let v = mix(mix(a, b, u.x), mix(e, d, u.x), u.y);
  let g = vec2f(mix(b - a, d - e, u.y), mix(e - a, d - b, u.x)) * du;
  return vec3f(v, g);
}

// A crack along a noise's middle contour: x how much of it is crack (0..1), yz its slope per cell.
fn asphCrack(nz: vec3f, lo: f32, hi: f32) -> vec3f {
  let r = 1.0 - abs(2.0 * nz.x - 1.0);
  let t = clamp((r - lo) / (hi - lo), 0.0, 1.0);
  let dm = 6.0 * t * (1.0 - t) / (hi - lo);
  return vec3f(t * t * (3.0 - 2.0 * t), -2.0 * sign(nz.x - 0.5) * dm * nz.yz);
}

fn asphaltLook(worldCell: vec3i, q: vec3f, n: vec3f, sharp: f32, wetness: f32, baseAlbedo: vec3f, baseRough: f32) -> AsphaltLook {
  var res = AsphaltLook(baseAlbedo, n, baseRough);
  if (n.y > 0.5) {
    let up = smoothstep(0.5, 0.8, n.y);
    let qi = floor(q.xz);
    let c = (worldCell.xz + vec2i(qi)) & vec2i(${ASPHALT.wrap});
    let fr = q.xz - qi;
    let dry = (1.0 - smoothstep(0.05, 0.6, clamp(wetness, 0.0, 1.0))) * up;
    let grainOn = clamp(sharp / ${f(ASPHALT.crackFadeFrom)}, 0.0, 1.0);
    let crackOn = clamp((sharp - ${f(ASPHALT.crackFadeFrom)}) / ${f(ASPHALT.crackFadeSpan)}, 0.0, 1.0) * up;
    // Tyre polish: broad patches (6.4 m and 1.6 m lattices) where traffic has worn the binder off the stone.
    let w0 = asphNoise(c, fr, 6u, 11u).x;
    // The 1.6 m lattice settles to its mean before it is a pixel across, so a far hill's sheen does not crawl.
    let w1 = mix(0.5, asphNoise(c, fr, 4u, 12u).x, clamp(sharp * 8.0, 0.0, 1.0));
    let wear = smoothstep(0.30, 0.80, w0 * 0.68 + w1 * 0.32);
    // Aggregate grain (40 cm lattice): small flecks in colour and sheen where a cell is a pixel or more.
    var grain = 0.0;
    if (grainOn > 0.0) { grain = (asphNoise(c, fr, 2u, 13u).x - 0.5) * grainOn; }
    let worn = mix(${f(ASPHALT.unpolishedRough)}, ${f(ASPHALT.polishedRough)}, wear) + grain * 0.08;
    var rough = mix(baseRough, min(baseRough, worn), dry);
    var albedo = baseAlbedo * (1.0 + grain * 0.08 * up) * (1.0 + 0.03 * wear * dry);
    var tilt = vec2f(0.0);
    if (crackOn > 0.0) {
      // Sparse jagged fissures: domain-warp with fine angular jitter and gate by a 1.6 m break mask so no contour can
      // ever close into a circular ring or smooth spaghetti loop (#810).
      let spread = asphNoise(c, fr, 7u, 14u).x;
      let patchy = smoothstep(0.56, 0.78, spread);
      let segBreak = smoothstep(0.58, 0.80, asphNoise(c, fr, 4u, 19u).x);
      let jx = (asphNoise(c, fr, 2u, 17u).x - 0.5) * 4.5 + (asphNoise(c, fr, 1u, 21u).x - 0.5) * 1.8;
      let jz = (asphNoise(c, fr, 2u, 18u).x - 0.5) * 4.5 + (asphNoise(c, fr, 1u, 22u).x - 0.5) * 1.8;
      let wPos = fr + vec2f(jx, jz);
      let wFloor = floor(wPos);
      let cw = (c + vec2i(wFloor)) & vec2i(${ASPHALT.wrap});
      let fw = wPos - wFloor;
      let k1 = asphCrack(asphNoise(cw, fw, 5u, 15u), 0.945, 0.992);
      let k2 = asphCrack(asphNoise(cw, fw, 3u, 16u), 0.955, 0.995) * smoothstep(0.64, 0.84, spread) * 0.65;
      let k = select(k2, k1, k1.x >= k2.x);
      let mask = patchy * segBreak * crackOn;
      let m = k.x * mask;
      let dark = mix(${f(ASPHALT.crackDarkMin)}, ${f(ASPHALT.crackDarkMax)}, w1);
      albedo = albedo * mix(1.0, dark, m);
      rough = mix(rough, max(rough, ${f(ASPHALT.crackRough)}), m * dry);
      let g = k.yz * mask;
      let gl = length(g);
      tilt = g * (${f(ASPHALT.crackTilt)} * min(gl, 1.0) / max(gl, 1e-5)) * dry;
    }
    res.albedo = albedo;
    res.rough = clamp(rough, 0.02, 1.0);
    res.n = normalize(n + vec3f(tilt.x, 0.0, tilt.y));
  }
  return res;
}
`
