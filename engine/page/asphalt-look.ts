// The look of San Francisco's asphalt where a ray meets it (#810): tyre-polished patches, aggregate grain and sparse
// weathered cracks, as one WGSL function the march's shading calls on a road surface. It changes only what faces up.
//
// Every pattern is keyed on whole 10 cm cells wrapped to 2048 (204.8 m) before anything becomes a float, so a crack
// keeps its place to the millimetre at x 516,000, z 664,000, where an f32 steps by 6 cm. The lattices are powers of
// two that divide 2048, so the wrap has no seam.
//
// What it is tuned to: a velvety matte-satin road under a low warm sun. Tyres polish the dry binder from `baseRough`
// (about 0.92) down into 0.68..0.86 in broad organic patches, so a grazing sun lays an even warm sheen down a hill
// without breaking into puddle hotspots or wet-ice glare. Cracks are sparse jagged displaced lines (single-valued
// functions of their run axis, so no contour can ever close into a ring or teardrop), narrow and sharp-edged (6..9 cm),
// darkened to 0.48..0.62 of the road's albedo, rough (0.92), with a hairline normal tilt of at most 0.035. Cracks and
// grain fade in by the cell's size on screen (`sharp`, pixels a cell spans), so a far road never shimmers. Wet roads
// keep their caller's roughness and an unbent normal, so puddle reflections stay clean.

/** The numbers of the look, one owner: the WGSL below and the CPU loop-check mirror are written from these. */
export const ASPHALT = {
  /** Whole cells are wrapped by this mask (2048 cells, 204.8 m) before they become floats. */
  wrap: 2047,
  /** Dry roughness where tyres have polished the road most, and where least (velvety sheen without sun clipping). */
  polishedRough: 0.78,
  unpolishedRough: 0.88,
  /** A crack's albedo against the road's, darkest and lightest, and its roughness. */
  crackDarkMin: 0.64,
  crackDarkMax: 0.76,
  crackRough: 0.92,
  /** The largest hairline tilt a crack's edge gives the normal (before it is renormalised). */
  crackTilt: 0.020,
  /** Cracks fade in from this many pixels a cell spans, fully over `crackFadeSpan` more. */
  crackFadeFrom: 1.5,
  crackFadeSpan: 4.0,
} as const

/** How much of the cracks show when a cell spans `sharp` pixels: 0 far, 1 near (the WGSL's gate, for checks and tuning). */
export function asphaltCrackFade(sharp: number): number {
  return Math.max(0, Math.min(1, (sharp - ASPHALT.crackFadeFrom) / ASPHALT.crackFadeSpan))
}

const f = (n: number) => n.toFixed(4)

// Exact CPU mirror of `asphHash`, `asphNoise1`, and `asphSeam` so `engine/test/asphalt-look.mjs` can flood-fill
// a 256x256 SF road tile and prove zero closed loops and narrow sharp edges without a GPU.
function jsHash(cx: number, cy: number, seed: number): number {
  let h = (Math.imul(cx >>> 0, 0x8da6b343) ^ Math.imul(cy >>> 0, 0xd8163841) ^ Math.imul(seed >>> 0, 0xcb1ab31f)) >>> 0
  h = Math.imul((h ^ (h >>> 15)) >>> 0, 0x2c1b3c6d) >>> 0
  h = Math.imul((h ^ (h >>> 12)) >>> 0, 0x297a2d39) >>> 0
  h = (h ^ (h >>> 15)) >>> 0
  return (h >>> 8) * (1 / 16777215)
}

function jsNoise1(coord: number, fr: number, lane: number, k: number, seed: number): number {
  const s = 1 << k
  const m = ASPHALT.wrap >> k
  const i = (coord >> k) & m
  const j = (i + 1) & m
  const l = ((coord & (s - 1)) + fr) / s
  const u = l * l * (3 - 2 * l)
  return jsHash(i, lane, seed) * (1 - u) + jsHash(j, lane, seed) * u
}

function jsSmoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

function jsSeam(along: number, frAlong: number, across: number, frAcross: number, segLo: number, seed: number): number {
  const lane = (across >> 6) & 31
  const local = (across & 63) + frAcross
  const n1 = jsNoise1(along, frAlong, lane, 5, seed)
  const n2 = jsNoise1(along, frAlong, lane, 3, seed + 1)
  const n3 = jsNoise1(along, frAlong, lane, 1, seed + 2)
  const center = 32 + (n1 - 0.5) * 18 + (n2 - 0.5) * 4.0 + (n3 - 0.5) * 1.0
  const d = Math.abs(local - center)
  const w = 0.14 + 0.06 * jsNoise1(along, frAlong, lane, 2, seed + 3)
  const line = 1 - jsSmoothstep(w * 0.55, w, d)
  const seg = jsSmoothstep(segLo, segLo + 0.12, jsNoise1(along, frAlong, lane, 3, seed + 4))
  const patch = jsSmoothstep(0.42, 0.66, jsNoise1(along, frAlong, lane, 6, seed + 5))
  return line * seg * patch
}

/** CPU mirror of the WGSL displaced-line crack mask at 10 cm world cell `(cellX, cellZ)` + fractional `(fx, fz)`. */
export function asphaltCrackMask(cellX: number, cellZ: number, fx = 0.5, fz = 0.5): number {
  const cx = (cellX + Math.floor(fx)) & ASPHALT.wrap
  const cz = (cellZ + Math.floor(fz)) & ASPHALT.wrap
  const frx = fx - Math.floor(fx)
  const frz = fz - Math.floor(fz)
  const sA = jsSeam(cz, frz, cx, frx, 0.62, 31)
  const sB = jsSeam(cx, frx, cz, frz, 0.72, 41)
  return Math.max(sA, sB)
}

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

// 2D value noise on a lattice of 2^k cells over the wrapped plane (0..${ASPHALT.wrap}).
fn asphNoise(c: vec2i, fr: vec2f, k: u32, seed: u32) -> f32 {
  let s = f32(1u << k);
  let m = vec2i(${ASPHALT.wrap} >> k);
  let i = (c >> vec2u(k)) & m;
  let j = (i + vec2i(1)) & m;
  let l = (vec2f(c & vec2i(i32(1u << k) - 1)) + fr) / s;
  let u = l * l * (3.0 - 2.0 * l);
  let a = asphHash(i, seed);
  let b = asphHash(vec2i(j.x, i.y), seed);
  let e = asphHash(vec2i(i.x, j.y), seed);
  let d = asphHash(j, seed);
  return mix(mix(a, b, u.x), mix(e, d, u.x), u.y);
}

// 1D value noise along a crack lane's run axis, wrapped at 2048 cells (204.8 m) with zero seam.
fn asphNoise1(coord: i32, fr: f32, lane: i32, k: u32, seed: u32) -> f32 {
  let s = f32(1u << k);
  let m = ${ASPHALT.wrap} >> k;
  let i = (coord >> k) & m;
  let j = (i + 1) & m;
  let l = (f32(coord & (i32(1u << k) - 1)) + fr) / s;
  let u = l * l * (3.0 - 2.0 * l);
  return mix(asphHash(vec2i(i, lane), seed), asphHash(vec2i(j, lane), seed), u);
}

// Displaced single-valued fracture seam inside a 64-cell (6.4 m) lane: x = mask (0..1), y = signed side slope.
// Because center is a single-valued function of the run axis bounded inside [14, 50], a seam can never close into a loop.
fn asphSeam(along: i32, frAlong: f32, across: i32, frAcross: f32, segLo: f32, seed: u32) -> vec2f {
  let lane = (across >> 6u) & 31;
  let local = f32(across & 63) + frAcross;
  let n1 = asphNoise1(along, frAlong, lane, 5u, seed);
  let n2 = asphNoise1(along, frAlong, lane, 3u, seed + 1u);
  let n3 = asphNoise1(along, frAlong, lane, 1u, seed + 2u);
  let center = 32.0 + (n1 - 0.5) * 18.0 + (n2 - 0.5) * 4.0 + (n3 - 0.5) * 1.0;
  let signedD = local - center;
  let d = abs(signedD);
  let w = 0.14 + 0.06 * asphNoise1(along, frAlong, lane, 2u, seed + 3u);
  let line = 1.0 - smoothstep(w * 0.55, w, d);
  let seg = smoothstep(segLo, segLo + 0.12, asphNoise1(along, frAlong, lane, 3u, seed + 4u));
  let patchM = smoothstep(0.42, 0.66, asphNoise1(along, frAlong, lane, 6u, seed + 5u));
  let mask = line * seg * patchM;
  let lip = select(-1.0, 1.0, signedD >= 0.0) * mask * (1.0 - line);
  return vec2f(mask, lip);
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
    let w0 = asphNoise(c, fr, 6u, 11u);
    // The 1.6 m lattice settles to its mean before it is a pixel across, so a far hill's sheen does not crawl.
    let w1 = mix(0.5, asphNoise(c, fr, 4u, 12u), clamp(sharp * 8.0, 0.0, 1.0));
    let wear = smoothstep(0.28, 0.82, w0 * 0.55 + w1 * 0.45);
    // Aggregate grain (40 cm lattice): small flecks in colour and sheen where a cell is a pixel or more.
    var grain = 0.0;
    if (grainOn > 0.0) { grain = (asphNoise(c, fr, 2u, 13u) - 0.5) * grainOn; }
    let worn = mix(${f(ASPHALT.unpolishedRough)}, ${f(ASPHALT.polishedRough)}, wear) + grain * 0.05;
    var rough = mix(baseRough, min(baseRough, worn), dry);
    var albedo = baseAlbedo * (1.0 + grain * 0.07 * up) * (1.0 + 0.02 * wear * dry);
    var tilt = vec2f(0.0);
    if (crackOn > 0.0) {
      let sA = asphSeam(c.y, fr.y, c.x, fr.x, 0.62, 31u);
      let sB = asphSeam(c.x, fr.x, c.y, fr.y, 0.72, 41u);
      let lumBase = dot(baseAlbedo, vec3f(0.2126, 0.7152, 0.0722));
      let paintSoft = 1.0 - smoothstep(0.22, 0.42, lumBase);
      let m = max(sA.x, sB.x) * crackOn * paintSoft;
      let dark = mix(${f(ASPHALT.crackDarkMin)}, ${f(ASPHALT.crackDarkMax)}, w1);
      albedo = albedo * mix(1.0, dark, m);
      rough = mix(rough, max(rough, ${f(ASPHALT.crackRough)}), m * dry);
      tilt = vec2f(sA.y, sB.y) * (${f(ASPHALT.crackTilt)} * crackOn * dry * paintSoft);
    }
    res.albedo = albedo;
    res.rough = clamp(rough, 0.02, 1.0);
    res.n = normalize(n + vec3f(tilt.x, 0.0, tilt.y));
  }
  return res;
}
`
