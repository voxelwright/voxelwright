// The look of San Francisco's asphalt where a ray meets it (#810): tyre-polished patches, aggregate grain and sparse
// weathered cracks, as one WGSL function the march's shading calls on a road surface. It changes only what faces up.
//
// Every pattern is keyed on whole 10 cm cells wrapped to 2048 (204.8 m) before anything becomes a float, so a crack
// keeps its place to the millimetre at x 516,000, z 664,000, where an f32 steps by 6 cm. The lattices are powers of
// two that divide 2048, so the wrap has no seam.
//
// What it is tuned to: a velvety matte-satin road under a low warm sun. Tyres polish the dry binder from
// `unpolishedRough` (0.87) to `polishedRough` (0.84) in broad organic patches, a narrow band so a grazing sun lays an
// even warm sheen down a hill without breaking into puddle hotspots or damp mottling. Cracks are sparse jagged displaced
// lines (single-valued functions of their run axis, so no contour can ever close into a ring or teardrop), hairline
// (under 10 cm), darkened to 0.76..0.86 of the road's albedo, rough (0.92), with a normal tilt of at most 0.015. Cracks
// and grain fade in by the cell's size on screen (`sharp`, pixels a cell spans), so a far road never shimmers. Wet
// roads keep their caller's roughness and an unbent normal, so puddle reflections stay clean.
//
// Style C (`?style=c`, #1082, the artbook's clean arcade asphalt): every road cell is the bake's one measured grey
// (bay.rs `MEASURED_ASPHALT`, palette grey 9, linear 0.135). On surveyed roads the march uses the base tint
// and this continuous wear field, since discrete paint noise outlined every block (#1406).
// Under Style C the bare asphalt's mean is settled to `styleValue` of that grey (0.089 linear)
// and, where a cell spans a few pixels, its deviation from it is compressed to the power `styleSpeckle`, so the
// road reads as one clean surface a step darker than its pavement. Lane paint at full strength is far outside the band
// `styleBandIn`..`styleBandOut` and keeps its value. A pixel only partly painted (a line's antialiased edge, under
// about 13% white or 25% yellow) falls inside the band: near the eye its excess over the road is compressed like
// speckle (a tenth of white goes from +36% to +13%), which hardens a line's one-pixel fringe; far off (a cell under a
// pixel) only the even value step runs, so a sub-pixel line keeps its contrast. A wet road's bare asphalt darkens to `styleWetDark` (porous binder holding
// water), so the coloured lights its mirror path draws over it are not washed in a neutral grey. Roughness, normals
// and the cracks are the same with the style on or off. The style is chosen when the shader is built (`asphStyleC`).
//
// Style C's wet night (#1082 part 2, `asphaltWetWgsl` below, its own constant `asphWetStyleC`) is the mirror path's
// share: on soaked asphalt at night the mirror is sharper and stronger, the overcast sky it shows is dimmed and the
// lights it shows are kept whole, so the road reads as deep dark wet asphalt carrying coloured reflections (C-01, NR-03).

import { STYLE_C } from './style.ts'

/** The numbers of the look, one owner: the WGSL below and the CPU loop-check mirror are written from these. */
export const ASPHALT = {
  /** Whole cells are wrapped by this mask (2048 cells, 204.8 m) before they become floats. */
  wrap: 2047,
  /** Dry roughness range (narrow 0.03 band so grazing sunrise reads as even dry velvety asphalt, never damp mottling). */
  polishedRough: 0.84,
  unpolishedRough: 0.87,
  /** A crack's albedo against the road's, darkest and lightest, and its roughness. */
  crackDarkMin: 0.76,
  crackDarkMax: 0.86,
  crackRough: 0.92,
  /** The largest hairline tilt a crack's edge gives the normal (before it is renormalised). */
  crackTilt: 0.015,
  /** Cracks fade in from this many pixels a cell spans, fully over `crackFadeSpan` more. */
  crackFadeFrom: 1.5,
  crackFadeSpan: 4.0,
  /** Style C: the bake's measured road grey (bay.rs MEASURED_ASPHALT = palette grey 9), linear luminance. */
  stylePivot: 0.1351,
  /** Style C: the bare road's mean between fresh binder and worn aggregate (0.66 × 0.135 = 0.089). */
  styleValue: 0.66,
  /** Style C: bare asphalt's deviation from the measured grey is raised to this power (+-25% speckle becomes +-10%). */
  styleSpeckle: 0.4,
  /**
   * Style C: the speckle step fades in from this many pixels a cell spans, fully over `styleSpeckleSpan` more. Where a
   * cell is under a pixel the speckle is already averaged away, and a lane line thinner than a pixel arrives as a faint
   * blend of paint (a tenth of white is +36% over the road) that the step would flatten like speckle, so far lines
   * would fade. Below it only the even value step runs, which keeps paint's contrast over the road.
   */
  styleSpeckleFrom: 1.0,
  styleSpeckleSpan: 2.0,
  /** Style C: |log2(luminance / grey)| up to `styleBandIn` is bare asphalt; from `styleBandOut` on (paint) untouched. */
  styleBandIn: 0.45,
  styleBandOut: 0.7,
  /** Style C: what a soaked road's bare asphalt keeps of its albedo (wet porous binder; paint is left to its beads). */
  styleWetDark: 0.72,
  /**
   * Style C wet night (#1082 part 2, `asphaltWetWgsl`): the night factor is 1 at `g.day` up to `styleWetNightFrom` and
   * 0 from `styleWetNightTo`, so dusk blends and daytime rain keeps the default mirror.
   */
  styleWetNightFrom: 0.08,
  styleWetNightTo: 0.4,
  /** Style C wet night (#2591): what the soaked road's own colour is multiplied by, on top of the wet darkening. */
  styleWetNightTint: [0.50, 0.60, 0.74],
  /** Style C wet night: the soaked road's mirror roughness is capped here (the previous path stops at 0.24, a milky blur). */
  styleWetRough: 0.2,
  /** Style C wet night: a soaked road's mirror between puddles (the previous path's is 0.24); puddles keep 0.96. */
  styleWetMirror: 0.34,
  /**
   * Style C wet night: a reflection no brighter than the open sky in its direction (the overcast sky itself, haze, dark
   * facades) keeps `styleWetSky` of itself, so the road stays deep and dark. One brighter than the sky by
   * `styleWetLitFrom`..`styleWetLitTo` times is a wall in lamplight and keeps `styleWetWall`: whole and saturated, a painted
   * wall lay in the pools as flat bright patches (#2591). From `styleWetLightFrom` to `styleWetLightTo` times it is a light
   * itself (neon, a lamp, a lit shop) and keeps `styleWetLit` (all of itself: a mirror never returns more than reaches it) at
   * `styleWetSat` of its saturation (luminance kept). Brightness order is kept.
   */
  styleWetSky: 0.6,
  /** The same in a pool: it is a sheet of water, and shows the storm's blue. */
  styleWetPoolSky: 0.91,
  styleWetLit: 1.0,
  styleWetLitFrom: 1.5,
  styleWetLitTo: 5.5,
  styleWetWall: 0.5,
  styleWetLightFrom: 8,
  styleWetLightTo: 22,
  styleWetSat: 1.5,
  /**
   * Style C wet night: between puddles, the share of the road's own light a mirror does not cover at full mirror. On a
   * soaked road at night that light is mostly the lamps' and headlights' wet streaks (`wetLightSheen`), the mirror's
   * own reflection of lights its trace cannot see, so the mirror does not bury it. Puddles cover it as before.
   */
  styleWetOwnKeep: 0.5,
} as const

/** The luminance weights the look uses (Rec. 709, linear). */
const LUM = [0.2126, 0.7152, 0.0722] as const

/**
 * CPU mirror of the Style C value step (WGSL `asphStyleScale`): what an up-facing asphalt pixel of linear luminance
 * `lum` is multiplied by, with `wetness` 0 dry to 1 soaked, `up` the normal's upward share (1 flat) and `sharp` the
 * pixels a cell spans (the speckle step needs a cell to be a few pixels across). 1 for paint.
 */
export function asphaltStyleScale(lum: number, wetness = 0, up = 1, sharp = 8): number {
  const l = Math.max(lum, 1e-4)
  const ratio = l / ASPHALT.stylePivot
  const lr = Math.log2(ratio)
  const bare = (1 - jsSmoothstep(ASPHALT.styleBandIn, ASPHALT.styleBandOut, Math.abs(lr))) * up
  // Every asphalt settles and soaks, darker than the grey or not: only paint (above the band) keeps its value.
  const asphalt = (1 - jsSmoothstep(ASPHALT.styleBandIn, ASPHALT.styleBandOut, lr)) * up
  const speckleOn = Math.max(0, Math.min(1, (sharp - ASPHALT.styleSpeckleFrom) / ASPHALT.styleSpeckleSpan))
  const toward = ratio ** ((ASPHALT.styleSpeckle - 1) * speckleOn)
  const wet = jsSmoothstep(0.05, 0.6, Math.max(0, Math.min(1, wetness)))
  return (1 + (ASPHALT.styleValue - 1) * asphalt) * (1 + (toward - 1) * bare) * (1 + (ASPHALT.styleWetDark - 1) * wet * asphalt)
}

/** Linear luminance of an RGB triple, with the look's weights. */
export function asphaltLum(rgb: readonly [number, number, number]): number {
  return rgb[0] * LUM[0] + rgb[1] * LUM[1] + rgb[2] * LUM[2]
}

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
  return jsHash(i, lane, seed) * (1 - l) + jsHash(j, lane, seed) * l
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
  const center = 32 + (n1 - 0.5) * 14 + (n2 - 0.5) * 2.8 + (n3 - 0.5) * 0.7
  const d = Math.abs(local - center)
  const w = 0.10 + 0.04 * jsNoise1(along, frAlong, lane, 2, seed + 3)
  const line = 1 - jsSmoothstep(w * 0.50, w, d)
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
 * `asphaltLook(worldCell, q, n, sharp, wetness, baseAlbedo, baseRough) -> AsphaltLook` (WGSL; no bindings), built for
 * the previous look or Style C (`styleC`, a module-scope `const asphStyleC`).
 *
 * `worldCell` is the hit's corner in whole 10 cm world cells (`hit.cell * i32(1u << hit.level)`), `q` where in it the
 * ray met it in 10 cm cells: [0, 1]^3 for a fine cell; for a coarse one pass `q * f32(1u << hit.level)` and the
 * pattern stays continuous (any whole part of `q` is moved into the cell before the wrap). `n` is the surface's normal,
 * `sharp` how many pixels a cell spans, `wetness` 0 dry to 1 soaked. Helpers are `asph`-prefixed; single exit, no loops.
 */
export function asphaltLookWgsl(styleC: boolean, layered = false): string {
  return /* wgsl */ `
struct AsphaltLook { albedo: vec3f, n: vec3f, rough: f32 }

// Style C (#1082): clean arcade asphalt. Chosen when the shader is built; the previous look never runs the branch.
const asphStyleC: bool = ${styleC ? 'true' : 'false'};

// A lattice point's hash in [0, 1], all in integers.
fn asphHash(c: vec2i, seed: u32) -> f32 {
  var h = (bitcast<u32>(c.x) * 0x8da6b343u) ^ (bitcast<u32>(c.y) * 0xd8163841u) ^ (seed * 0xcb1ab31fu);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return f32(h >> 8u) * (1.0 / 16777215.0);
}

// The two-centimetre stones drive paint loss, colour, normals and glints.
// Both integer rotations advance by whole periods at the 2048-cell wrap.
// Return the local offset, coverage and height seed.
fn asphStone(c: vec2i, fr: vec2f) -> vec4f {
  let plane = vec2f(c) + fr;
  let uv = vec2f(dot(plane, vec2f(4.0, 3.0)), dot(plane, vec2f(-3.0, 4.0)));
  let pebble = vec2i(floor(uv)) & vec2i(2047);
  let tone = asphHash(pebble, 57u);
  let jitter = asphHash(pebble, 58u);
  let r = fract(uv) - 0.5 + (vec2f(jitter, fract(jitter * 31.0)) - 0.5) * 0.46;
  return vec4f(r, 1.0 - smoothstep(0.02, 0.15, dot(r, r)), tone);
}

// Resolved peak and fine inclusion for the direct-light pass.
var<private> asphPeaks: vec2f;
// The same further off, where a stone is under a pixel: wetter and drier grit, never finer than a pixel or two on
// screen (\`foot\` is how much road, in cells, a pixel covers along the view), so the far road is no flat sheet either.
// Its finest lattice is 2.5 cm.
fn asphSheen(c: vec2i, fr: vec2f, foot: f32) -> f32 {
  let k = clamp(log2(max(foot, 1e-3) * 3.0), 0.0, 7.0);
  let k0 = u32(k);
  let part = floor(fr * 4.0);
  let c4 = c * 4 + vec2i(part);
  let fr4 = fr * 4.0 - part;
  // (The next lattice is asked for only where it shows: over the last third of each step.)
  var n = asphNoise(c4, fr4, k0, 91u);
  let next = smoothstep(0.65, 1.0, fract(k));
  if (next > 0.0) { n = mix(n, asphNoise(c4, fr4, k0 + 1u, 91u), next); }
  return mix(0.70 + 0.60 * smoothstep(0.2, 0.8, n), 1.0, 0.85 * smoothstep(2.0, 5.0, k));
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

// Piecewise-linear 1D noise along a crack lane's run axis so stress cracks read as angular hairlines, never curved S-hooks.
fn asphNoise1(coord: i32, fr: f32, lane: i32, k: u32, seed: u32) -> f32 {
  let s = f32(1u << k);
  let m = ${ASPHALT.wrap} >> k;
  let i = (coord >> k) & m;
  let j = (i + 1) & m;
  let l = (f32(coord & (i32(1u << k) - 1)) + fr) / s;
  return mix(asphHash(vec2i(i, lane), seed), asphHash(vec2i(j, lane), seed), l);
}

// Displaced single-valued fracture seam inside a 64-cell (6.4 m) lane: x = mask (0..1), y = signed side slope.
// Because center is a single-valued function of the run axis bounded inside [18, 46], a seam can never close into a loop.
fn asphSeam(along: i32, frAlong: f32, across: i32, frAcross: f32, segLo: f32, seed: u32) -> vec2f {
  let lane = (across >> 6u) & 31;
  let local = f32(across & 63) + frAcross;
  var res = vec2f(0.0);
  // The seam's own noise is asked for only where it can lie: near enough its lane's middle, within reach of its broad bend.
  if (abs(local - 32.0) < 8.9) {
    let n1 = asphNoise1(along, frAlong, lane, 5u, seed);
    let broad = 32.0 + (n1 - 0.5) * 14.0;
    if (abs(local - broad) < 1.9) {
      let n2 = asphNoise1(along, frAlong, lane, 3u, seed + 1u);
      let n3 = asphNoise1(along, frAlong, lane, 1u, seed + 2u);
      let center = broad + (n2 - 0.5) * 2.8 + (n3 - 0.5) * 0.7;
      let signedD = local - center;
      let d = abs(signedD);
      if (d < 0.14) {
        let w = 0.10 + 0.04 * asphNoise1(along, frAlong, lane, 2u, seed + 3u);
        let line = 1.0 - smoothstep(w * 0.50, w, d);
        let seg = smoothstep(segLo, segLo + 0.12, asphNoise1(along, frAlong, lane, 3u, seed + 4u));
        let patchM = smoothstep(0.42, 0.66, asphNoise1(along, frAlong, lane, 6u, seed + 5u));
        let mask = line * seg * patchM;
        res = vec2f(mask, select(-1.0, 1.0, signedD >= 0.0) * mask * (1.0 - line));
      }
    }
  }
  return res;
}

// Style C's value step (asphaltStyleScale's mirror): bare asphalt near the measured grey keeps its mean at styleValue of
// it and, where a cell is a few pixels across, its deviation to the power styleSpeckle; it darkens when wet. Paint, far
// outside the band, is left alone.
fn asphStyleScale(lumIn: f32, wetness: f32, up: f32, sharp: f32) -> f32 {
  let ratio = max(lumIn, 1e-4) / ${f(ASPHALT.stylePivot)};
  let lr = log2(ratio);
  let bare = (1.0 - smoothstep(${f(ASPHALT.styleBandIn)}, ${f(ASPHALT.styleBandOut)}, abs(lr))) * up;
  // Every asphalt settles and soaks, darker than the grey or not: only paint (above the band) keeps its value.
  let asphalt = (1.0 - smoothstep(${f(ASPHALT.styleBandIn)}, ${f(ASPHALT.styleBandOut)}, lr)) * up;
  let speckleOn = clamp((sharp - ${f(ASPHALT.styleSpeckleFrom)}) / ${f(ASPHALT.styleSpeckleSpan)}, 0.0, 1.0);
  let toward = pow(ratio, (${f(ASPHALT.styleSpeckle)} - 1.0) * speckleOn);
  let wet = smoothstep(0.05, 0.6, clamp(wetness, 0.0, 1.0));
  return mix(1.0, ${f(ASPHALT.styleValue)}, asphalt) * mix(1.0, toward, bare) * mix(1.0, ${f(ASPHALT.styleWetDark)}, wet * asphalt);
}

fn asphaltLook(worldCell: vec3i, q: vec3f, n: vec3f, sharp: f32, wetness: f32, baseAlbedo: vec3f, baseRough: f32) -> AsphaltLook {
  var res = AsphaltLook(baseAlbedo, n, baseRough);
  if (n.y > 0.5) {
    let up = smoothstep(0.5, 0.8, n.y);
    let lumBase = dot(baseAlbedo, vec3f(0.2126, 0.7152, 0.0722));
    var base = baseAlbedo;
    // In the player roadLayer owns absorption. Wetness still damps relief.
    if (asphStyleC) { base = baseAlbedo * asphStyleScale(lumBase, ${layered ? '0.0' : 'wetness'}, up, sharp); }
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
    let wear = smoothstep(0.18, 0.88, w0 * 0.65 + w1 * 0.35);
    // Aggregate grain (40 cm lattice): small flecks in colour and sheen where a cell is a pixel or more.
    var grain = 0.0;
    if (grainOn > 0.0) { grain = (asphNoise(c, fr, 2u, 13u) - 0.5) * grainOn; }
    let worn = mix(${f(ASPHALT.unpolishedRough)}, ${f(ASPHALT.polishedRough)}, wear) + grain * 0.025;
    var rough = mix(baseRough, min(baseRough, worn), dry);
    var albedo = base * (1.0 + grain * 0.07 * up) * (1.0 + 0.02 * wear * dry);
    // Fine stone and binder, independent of the block grid and height.
    // Sub-pixel aggregate settles to the same mean at grazing angles.
    let binderTone = (w0 - 0.5) * 0.17 + (w1 - 0.5) * 0.13;
    let asphaltOnly = 1.0 - smoothstep(0.2, 0.42, lumBase);
    let gravelOn = smoothstep(3.0, 12.0, sharp) * up;
    albedo *= (1.0 + binderTone * up * asphaltOnly) * mix(vec3f(1.0), vec3f(0.90, 0.965, 1.045), asphaltOnly);
    var tilt = vec2f(0.0);
    if (gravelOn > 0.0) {
      // Rotate two different grain sizes away from the world grid. Vary
      // chip centres and the sign of their contrast to hide the lattice.
      let plane = vec2f(c) + fr;
      let gravel = asphStone(c, fr);
      let r = gravel.xy;
      let chip = gravel.z;
      let tone = gravel.w;
      let fleckUV = vec2f(dot(plane, vec2f(7.0, -11.0)), dot(plane, vec2f(11.0, 7.0)));
      let fleck = (asphHash(vec2i(floor(fleckUV)) & vec2i(2047), 59u) - 0.5) * smoothstep(8.0, 23.0, sharp);
      asphPeaks = vec2f(tone * chip * gravelOn, fleck + 0.5);
      asphGrit = mix(1.0, min(0.70 + 1.65 * tone * chip, 1.75), gravelOn);
      let stone = (tone - 0.5) * chip * 0.50 + fleck * 0.33;
      albedo *= 1.0 + stone * gravelOn * (0.35 + 0.65 * asphaltOnly);
      tilt = (r * chip * (tone - 0.5) + vec2f(fleck, -fleck) * 0.4) * (0.10 * gravelOn * dry);
    }
    if (crackOn > 0.0) {
      let sA = asphSeam(c.y, fr.y, c.x, fr.x, 0.62, 31u);
      let sB = asphSeam(c.x, fr.x, c.y, fr.y, 0.72, 41u);
      let paintSoft = 1.0 - smoothstep(0.22, 0.42, lumBase);
      let m = max(sA.x, sB.x) * crackOn * paintSoft;
      let dark = mix(${f(ASPHALT.crackDarkMin)}, ${f(ASPHALT.crackDarkMax)}, w1);
      albedo = albedo * mix(1.0, dark, m);
      rough = mix(rough, max(rough, ${f(ASPHALT.crackRough)}), m * dry);
      tilt += vec2f(sA.y, sB.y) * (${f(ASPHALT.crackTilt)} * crackOn * dry * paintSoft);
    }
    res.albedo = albedo;
    res.rough = clamp(rough, 0.02, 1.0);
    res.n = normalize(n + vec3f(tilt.x, 0.0, tilt.y));
  }
  return res;
}
`
}

/** The look as this page draws it: Style C unless `?style=default` (march-shade.ts uses it). */
export const ASPHALT_LOOK_WGSL = asphaltLookWgsl(STYLE_C)

/**
 * CPU mirror of `asphWetNight`: how much of the Style C wet-night mirror a road pixel takes, 0 with the style off, for
 * anything but asphalt (stuff 6), dry (`localWet` 0) or by day.
 */
export function asphaltWetNight(styleC: boolean, stuff: number, localWet: number, day: number): number {
  if (!styleC || stuff !== 6) return 0
  return Math.max(0, Math.min(1, localWet)) * (1 - jsSmoothstep(ASPHALT.styleWetNightFrom, ASPHALT.styleWetNightTo, day))
}

/** CPU mirror of `asphWetGain`: what a wet-night reflection `ratio` times as bright as the open sky is multiplied by. */
export function asphaltWetGain(ratio: number, puddle = 0): number {
  const sky = ASPHALT.styleWetSky + (ASPHALT.styleWetPoolSky - ASPHALT.styleWetSky) * puddle
  const wall = sky + (ASPHALT.styleWetWall - sky) * jsSmoothstep(ASPHALT.styleWetLitFrom, ASPHALT.styleWetLitTo, ratio)
  return wall + (ASPHALT.styleWetLit - wall) * jsSmoothstep(ASPHALT.styleWetLightFrom, ASPHALT.styleWetLightTo, ratio)
}

/**
 * `asphaltWetWgsl(styleC)`: Style C's wet-night road mirror (#1082 part 2), helpers both march-shade.ts (inline and
 * split mirrors) and march-trace.ts (the split pass's classifier and tracer) include, so roughness agrees between the
 * GGX lobe, the denoiser and the composite. No bindings: the caller passes `g.day`. With the style off
 * (`asphWetStyleC` false) `asphWetNight` is 0 and every helper hands back its input: the previous look is untouched.
 *
 * Why: a soaked road's mirror shows mostly the night's overcast sky, which the city lights from below into a milky
 * grey-brown; mixed over the dark wet binder it lifts the whole road to that grey. The artbook's wet night (C-01, NR-03)
 * is deep dark asphalt carrying only the coloured lights. So under Style C at night the mirror is sharper
 * (`styleWetRough`) and stronger between puddles (`styleWetMirror`), what it shows is dimmed where it is no brighter
 * than the open sky and kept whole and saturated where it is a light (`asphWetSeen`), and the road's own lamp sheens are
 * not covered by the mirror as much (`asphWetOwn`).
 */
export function asphaltWetWgsl(styleC: boolean): string {
  return /* wgsl */ `
// Style C wet night (#1082). Chosen when the shader is built; the previous look never runs the branch.
const asphWetStyleC: bool = ${styleC ? 'true' : 'false'};
// What the stones make of the wet road's mirror: each is its own wet face, and the binder between them shows little. The road's
// look sets it; a world without surveyed streets has no such look, and leaves it at 1.
var<private> asphGrit: f32 = 1.0;

// A pool of a depth (0 to 1) over the stones here: the tall ones stand out of its rim, so it ends in broken water and not in a line.
fn asphWetPool(depth: f32) -> f32 {
  let stone = 0.72 * clamp((asphGrit - 0.70) / 1.05, 0.0, 1.0);
  return smoothstep(stone - 0.06, stone + 0.26, depth) * smoothstep(0.0, 0.16, depth);
}

// 0..1: how much of the wet-night mirror a top face takes (asphalt only, soaked, at night).
fn asphWetNight(stuff: u32, localWet: f32, day: f32) -> f32 {
  var w = 0.0;
  if (asphWetStyleC && stuff == 6u) {
    w = clamp(localWet, 0.0, 1.0) * (1.0 - smoothstep(${f(ASPHALT.styleWetNightFrom)}, ${f(ASPHALT.styleWetNightTo)}, day));
  }
  return w;
}

// Follow the material across LOD and the edge of the near-road grade
// correction. Paint and warning tiles on the plain paving mix share its
// film. The slabs absorb more water than asphalt and their reflection
// stays a little broader.
fn asphWetPaving(packed: u32) -> bool {
  return asphWetStyleC && (packed & 0xff1fu) == 0x0607u;
}
fn asphWetStreet(packed: u32, stuff: u32, wet: f32, day: f32) -> f32 {
  if (asphWetPaving(packed)) { return 0.82 * asphWetNight(6u, wet, day); }
  return asphWetNight(stuff, wet, day);
}
fn asphWetAlbedo(packed: u32, wet: f32, puddle: f32) -> f32 {
  return 1.0 - (select(0.26, 0.53, asphWetPaving(packed)) + 0.16 * puddle) * wet;
}

// The wet mirror's roughness, capped toward a crisp night mirror.
fn asphWetRough(rough: f32, wn: f32) -> f32 {
  return mix(rough, min(rough, ${f(ASPHALT.styleWetRough)}), wn);
}

// What the wet mirror adds between puddles over the default localWet * (0.24 + 0.72 * puddle).
fn asphWetMirrorLift(localWet: f32, puddle: f32, wn: f32) -> f32 {
  return wn * localWet * (${f(ASPHALT.styleWetMirror)} - 0.24) * (1.0 - puddle);
}

// What a reflection as bright as ratio times the open sky is multiplied by (asphaltWetGain's mirror).
fn asphWetGain(ratio: f32, puddle: f32) -> f32 {
  let wall = mix(mix(${f(ASPHALT.styleWetSky)}, ${f(ASPHALT.styleWetPoolSky)}, puddle), ${f(ASPHALT.styleWetWall)}, smoothstep(${f(ASPHALT.styleWetLitFrom)}, ${f(ASPHALT.styleWetLitTo)}, ratio));
  return mix(wall, ${f(ASPHALT.styleWetLit)}, smoothstep(${f(ASPHALT.styleWetLightFrom)}, ${f(ASPHALT.styleWetLightTo)}, ratio));
}

// The reflection the wet road shows: the sky and lit walls dimmed; a light, kept whole and saturated.
fn asphWetSeen(seen: vec3f, skyLum: f32, wn: f32, puddle: f32) -> vec3f {
  let l = dot(seen, vec3f(0.2126, 0.7152, 0.0722));
  let ratio = l / max(skyLum, 1e-4);
  let lit = smoothstep(${f(ASPHALT.styleWetLightFrom)}, ${f(ASPHALT.styleWetLightTo)}, ratio);
  let vivid = max(mix(vec3f(l), seen, mix(1.0, ${f(ASPHALT.styleWetSat)}, lit)), vec3f(0.0));
  return mix(seen, vivid * asphWetGain(ratio, puddle), wn);
}

// How a wet face takes to a mirror as the eye drops: a pool shows itself from higher up than a film of rain does.
fn asphWetFace(fresnel: f32, puddle: f32, wn: f32) -> f32 {
  return mix(0.25 + 0.75 * fresnel, 0.26 + 0.74 * fresnel, puddle * wn);
}

// The share of the road's own light left under a mirror of weight m (1 - m by default); puddles cover it as before.
fn asphWetOwn(m: f32, puddle: f32, wn: f32) -> f32 {
  return 1.0 - m * (1.0 - ${f(ASPHALT.styleWetOwnKeep)} * wn * (1.0 - puddle));
}
`
}

/** The wet-night helpers as this page builds them (march-shade.ts and march-trace.ts include it). */
export const ASPHALT_WET_WGSL = asphaltWetWgsl(STYLE_C)

// The player links the generated material with MARKS. Reflected light
// keeps its own trace, this is the coloured film on the binder beneath it.
export const ASPHALT_FINISH = /* wgsl */ `
// Floor division for fine worlds, including cells west or south of the origin.
fn roadCorner(corner: vec3i, unit: i32) -> vec3i {
  return (corner - (corner & vec3i(unit - 1))) / unit;
}
fn roadLayer(base: vec3f, rough: f32, water: vec2f, p: vec3f, nv: f32, lowSun: f32, cut: bool, binder: f32) -> AsphaltOut {
  // A cut skips marked(), so its default protection is not a painted surface.
  let marking = select(max(markProtected, markFinish.beads), 0.0, cut);
  var tint = vec3f(1.0);
  var oil = 0.0;
  let waiting = max(markStop, water.y);
  if (shadeExtra.skyReflect.w >= 0.0 && !cut && waiting > 0.0 && water.x > 0.01 && marking == 0.0) {
    let pool = noise2(p.xz * 0.071 + shadeExtra.patPuddle.zw);
    let fringe = noise2(p.xz * 0.23 + shadeExtra.patWet.xy);
    let thickness = pool + 0.21 * fringe;
    oil = waiting * smoothstep(0.67, 0.82, thickness);
    tint += 0.26 * cos(vec3f(0.0,2.1,4.2) + (thickness * 23.0 + nv * 5.0));
  }
  var layer = asphalt_eval(AsphaltIn(base, rough, water.x, marking, nv, markFinish.water,
    asphPeaks.x, asphPeaks.y, 0.0, lowSun, tint, oil), AsphaltParams());
  // Optional authored absorption and the stock film act on the same dry base.
  if (!cut && binder < 1.0 && marking == 0.0) { layer.albedo = min(layer.albedo, base * binder); }
  return layer;
}

fn exposedCourse(base: vec3f, depth: f32, cell: vec3i, q: vec3f) -> vec3f {
  let c = (cell.xz + vec2i(floor(q.xz))) & vec2i(2047);
  let grit = asphNoise(c, fract(q.xz), 0u, 81u);
  let aggregate = asphStone(c, fract(q.xz));
  let concrete = vec3f(0.22, 0.205, 0.18) * (0.65 + 0.55 * grit + 0.36 * aggregate.z * aggregate.w);
  return mix(base, concrete, smoothstep(0.35, 2.7, depth + grit - 0.5));
}

// Lane paint, by its value: it keeps the lamps' light.
fn marking01(albedo: vec3f) -> f32 { return smoothstep(0.2, 0.36, dot(albedo, vec3f(0.2126, 0.7152, 0.0722))); }

struct RoadSkin { albedo: vec3f, n: vec3f, rough: f32, glint: f32 }
fn finishRoad(base: vec3f, rough: f32, normal: vec3f, p: vec3f, rd: vec3f, hit: Hit,
              roadMeta: f32, water: vec2f, binder: f32) -> RoadSkin {
  let lv = g.level[hit.level];
  let scale = 1u << hit.level;
  let corner = hit.cell * i32(scale);
  let cell = roadCorner(corner, i32(ROAD_UNIT));
  let residual = corner - cell * i32(ROAD_UNIT);
  let q = ((p - lv.boxMin) - vec3f(hit.cell - lv.cells) * f32(scale) + vec3f(residual)) / ROAD_UNIT;
  var look = AsphaltLook(base * markFinish.lift, normal, rough);
  if (!FAST_SHADE) {
    let sharp = ROAD_UNIT / (max(hit.t, 1.0) * g.pixel);
    look = asphaltLook(cell, q, normal, sharp, water.x, look.albedo, rough);
    if (asphStyleC && water.x > 0.05) {
      let qi = floor(q.xz);
      asphGrit *= mix(1.0, asphSheen((cell.xz + vec2i(qi)) & vec2i(2047), q.xz - qi, 1.0 / (sharp * max(-rd.y, 0.02))), min(water.x * 2.0, 1.0));
    }
  }
  look.albedo /= markFinish.lift;
  look.rough = mix(look.rough, markFinish.rough, markFinish.gloss);
  if (hit.out < 0.0) {
    look.albedo = exposedCourse(look.albedo, -roadMeta, cell, q);
    look.rough = 0.94;
  }
  let layer = roadLayer(look.albedo, look.rough, water, p, saturate(dot(look.n, -rd)),
    1.0 - smoothstep(0.12, 0.55, dot(look.n, g.sun)), hit.out < 0.0, binder);
  // Soaked binder gives back little of a lamp's light but the glint on it: by night the road is near black and faintly blue. Paint
  // of any shade keeps its colour, and so does the course a crater lays bare.
  let night = select(0.0, water.x * (1.0 - smoothstep(${f(ASPHALT.styleWetNightFrom)}, ${f(ASPHALT.styleWetNightTo)}, g.day)) * (1.0 - max(marking01(look.albedo), max(markProtected, markFinish.beads))), asphStyleC && hit.out >= 0.0);
  return RoadSkin(layer.albedo * mix(vec3f(1.0), vec3f(${ASPHALT.styleWetNightTint.join(', ')}), night), look.n, layer.roughness, layer.glint);
}
`
