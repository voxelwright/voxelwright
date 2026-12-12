// The shapes and wear of a street's own surfacing (#1418): transit and bicycle coating, stencils, lane wear, repair
// cuts and iron, as WGSL the road's marks (marks.ts) include. No bindings. Everything is an area: each shape is worked
// out as the share of a pixel's footprint it covers, so a word stays a word at a glancing look and fades to its mean
// ink far off, with no texture and no sample noise.
//
// Lengths are 10 cm cells. A shape's own axes are x to the driver's right and y the way the driver goes, so a letter's
// foot is at the segment's near end (A) and its head at the far end (B): the perspective stretch is the segment's length.

/** The low four bits of a surfacing record's style. 1 to 7 are the lines, crossings and rails (marks.ts). */
export const ROAD_STYLES = { transitRed: 8, bikeGreen: 9, bikeCrossing: 10, stopBar: 11, stencil: 12, laneWear: 13, repair: 14, iron: 15 } as const
/** The style's top byte: a stencil's ROAD_STENCILS, a lane's pavement condition (0 to 100), a repair's half-width (cells, at most 20), an iron cover's ROAD_IRON. */
export const ROAD_PAYLOAD_SHIFT = 24
export const ROAD_STENCILS = { bus: 1, taxi: 2, only: 3, bicycle: 4, straight: 5, left: 6, right: 7 } as const
export const ROAD_IRON = { manhole: 0, drain: 1 } as const
/** Full widths (cells). A wheel path is ROAD_RUT either side of a lane's middle. */
export const ROAD_WIDTHS = { transitRed: 32, bikeGreen: 17, stopBar: 5, stencil: 23, bicycle: 11, laneWear: 33, manhole: 7, drain: 5 } as const
export const ROAD_RUT = 8

export const ROAD_MARKINGS = /* wgsl */ `
// What a marked road gives its shading besides colour. beads: the share of its light that glass beads send back, against
// its own albedo. lift: what its albedo is multiplied by going into asphaltLook and divided by coming out, so the asphalt's
// value step neither flattens wear nor takes a dark coating for bare road. rough, gloss: a roughness and how much of it
// holds. water: how much longer it stays under a film than the crown of the road (a wheel path's dip).
struct MarkFinish { beads: f32, lift: f32, rough: f32, gloss: f32, water: f32, coating: f32 }

// A soaked, pigmented binder loses diffuse colour under a smooth water
// film. The second component is extra reflected light outside deep puddles.
// Use the rain that actually reaches the road, including shelter.
fn coatingFilm(coating: f32, wet: f32, puddle: f32) -> vec2f {
  let film = coating * smoothstep(0.035, 0.55, wet);
  return vec2f(1.0 - 0.57 * film, 0.32 * film * (1.0 - puddle));
}

// Value noise on a lattice of 2^k cells over the wrapped plane.
fn markField(at: vec2i, fr: vec2f, k: u32) -> f32 {
  let m = vec2i(2047 >> k);
  let c = at & vec2i(2047);
  let i = c >> vec2u(k);
  let j = (i + vec2i(1)) & m;
  let l = (vec2f(c & vec2i(i32(1u << k) - 1)) + fr) / f32(1u << k);
  let u = l * l * (3.0 - 2.0 * l);
  return mix(mix(markHash(i + vec2i(0, 8192)), markHash(vec2i(j.x, i.y + 8192)), u.x), mix(markHash(vec2i(i.x, j.y + 8192)), markHash(j + vec2i(0, 8192)), u.x), u.y);
}

// Fatigue cracking: how near the edge between two blocks of a broken wheel path (about 16 cm each) a point is, cells.
fn markCraze(at: vec2i, fr: vec2f) -> f32 {
  let uv = (vec2f(at & vec2i(2047)) + fr) * 0.625;
  let base = floor(uv);
  let f = uv - base;
  var first = 9.0;
  var second = 9.0;
  for (var i = 0; i < 9; i++) {
    let o = vec2i(i % 3, i / 3) - vec2i(1);
    let h = markHash(vec2i(base) + o + vec2i(0, 16384));
    let e = vec2f(o) + vec2f(h, fract(h * 4096.0)) - f;
    let d = dot(e, e);
    second = min(second, max(first, d));
    first = min(first, d);
  }
  return (sqrt(second) - sqrt(first)) * 0.8;
}

// The share across x of a box from x0 to x1 whose corners turn by rl (left) and rr (right) cells over the last ry of its height.
fn markSpan(x: f32, y: f32, x0: f32, x1: f32, y0: f32, y1: f32, rl: f32, rr: f32, ry: f32, wx: f32, wy: f32) -> f32 {
  let dy = clamp((abs(y - 0.5 * (y0 + y1)) - 0.5 * (y1 - y0) + ry) / ry, 0.0, 1.0);
  let root = sqrt(max(1.0 - dy * dy, 0.0));
  let turn = min(dy / max(root, 0.05) * wy / ry, 0.5);
  return markBand(x, x0 + rl * (1.0 - root), x1 - rr * (1.0 - root), wx + max(rl, rr) * turn);
}
fn markRound(x: f32, y: f32, x0: f32, x1: f32, y0: f32, y1: f32, rl: f32, rr: f32, ry: f32, wx: f32, wy: f32) -> f32 {
  return markSpan(x, y, x0, x1, y0, y1, rl, rr, ry, wx, wy) * markBand(y, y0, y1, wy);
}

// One letter of the road alphabet, w wide and l long: narrow stems, and bars about half as thick again as a stem for
// every three of stretch, as a street's own stencils are cut so a driver sees even strokes.
// 0 B, 1 U, 2 S, 3 T, 4 A, 5 X, 6 I, 7 O, 8 N, 9 L, 10 Y.
fn markLetter(code: u32, x: f32, y: f32, w: f32, l: f32, wx: f32, wy: f32) -> f32 {
  let s = w * 0.235;
  let h = l * 0.088;
  let c = 0.5 * w;
  let ax = abs(x - c);
  let r = w * 0.36;
  let ri = r - s * 0.72;
  let ry = l * 0.13;
  let rj = ry - h * 0.55;
  let tall = markBand(y, 0.0, l, wy);
  var ink = 0.0;
  switch code {
    case 0u: {
      let low = markRound(x, y, 0.0, w, 0.0, 0.5 * l + 0.4 * h, 0.0, r, ry, wx, wy);
      let top = markRound(x, y, 0.0, w * 0.95, 0.5 * l - 0.4 * h, l, 0.0, r, ry, wx, wy);
      let holes = markRound(x, y, s, w - s, h, 0.5 * l - 0.5 * h, 0.0, ri, rj, wx, wy)
        + markRound(x, y, s, w * 0.95 - s, 0.5 * l + 0.5 * h, l - h, 0.0, ri, rj, wx, wy);
      ink = max(low, top) - holes;
    }
    case 1u: {
      ink = markSpan(x, y, 0.0, w, 0.0, 2.0 * l, r, r, ry, wx, wy) * tall
        - markSpan(x, y, s, w - s, h, 2.0 * l, ri, ri, rj, wx, wy) * markBand(y, h, l, wy);
    }
    case 2u: {
      // Two bowls, the upper open to the right and the lower to the left, meeting in the bar between them.
      let up = markRound(x, y, 0.0, w, 0.5 * (l - h), l, r, r, ry, wx, wy) - markRound(x, y, s, w - s, 0.5 * (l + h), l - h, ri, ri, rj, wx, wy);
      let low = markRound(x, y, 0.0, w, 0.0, 0.5 * (l + h), r, r, ry, wx, wy) - markRound(x, y, s, w - s, h, 0.5 * (l - h), ri, ri, rj, wx, wy);
      let lip = 1.9 * h;
      ink = clamp(up, 0.0, 1.0) * (1.0 - markBand(x, c, 9.0 * w, wx) * markBand(y, -9.0 * l, l - lip, wy))
        + clamp(low, 0.0, 1.0) * (1.0 - markBand(x, -9.0 * w, c, wx) * markBand(y, lip, 9.0 * l, wy));
    }
    case 3u: { ink = max(markBand(x, 0.0, w, wx) * markBand(y, l - h, l, wy), markBand(x, c - 0.5 * s, c + 0.5 * s, wx) * tall); }
    case 4u: {
      let lean = (c - s * 0.6) / l;
      let o = c - lean * clamp(y, 0.0, l);
      let wide = wx + lean * wy;
      let inside = markBand(x, c - o + s * 1.04, c + o - s * 1.04, wide);
      ink = (markBand(x, c - o, c + o, wide) - inside * (1.0 - markBand(y, 0.24 * l, 0.24 * l + h, wy))) * tall;
    }
    case 5u: {
      let lean = (2.0 * c - s) / l;
      ink = markBand(ax - abs(y - 0.5 * l) * lean, -0.54 * s, 0.54 * s, wx + lean * wy) * tall;
    }
    case 6u: { ink = markBand(x, c - 0.5 * s, c + 0.5 * s, wx) * tall; }
    case 7u: { ink = markRound(x, y, 0.0, w, 0.0, l, r, r, ry, wx, wy) - markRound(x, y, s, w - s, h, l - h, ri, ri, rj, wx, wy); }
    case 8u: {
      let lean = (w - 1.2 * s) / l;
      ink = max(markBand(ax, c - s, c, wx), markBand(x - (w - 0.6 * s) + y * lean, -0.56 * s, 0.56 * s, wx + lean * wy)) * tall;
    }
    case 9u: { ink = max(markBand(x, 0.0, s, wx) * tall, markBand(x, 0.0, w, wx) * markBand(y, 0.0, h, wy)); }
    default: {
      let fork = 0.45 * l;
      let lean = (c - 0.5 * s) / (l - fork);
      ink = markBand(x, c - 0.5 * s, c + 0.5 * s, wx) * markBand(y, 0.0, fork, wy)
        + markBand(ax - max(y - fork, 0.0) * lean, -0.52 * s, 0.52 * s, wx + lean * wy) * markBand(y, fork, l, wy);
    }
  }
  return clamp(ink, 0.0, 1.0);
}

// A stroke from a to b, hw either side: how far p is outside it, its half-width, and the way off it.
fn markStroke(held: vec4f, p: vec2f, a: vec2f, b: vec2f, hw: f32) -> vec4f {
  let ab = b - a;
  let e = p - a - ab * clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
  let d = length(e);
  return select(held, vec4f(d - hw, hw, e / max(d, 1e-4)), d - hw < held.x);
}
// The same for a wheel's rim.
fn markRim(held: vec4f, p: vec2f, o: vec2f, r: f32, hw: f32) -> vec4f {
  let e = p - o;
  let d = length(e);
  let off = abs(d - r);
  return select(held, vec4f(off - hw, hw, e / max(d, 1e-4)), off - hw < held.x);
}
// A bicycle and its helmeted rider, facing left as the street's own stencil does: 11 wide, 13.4 long before its stretch.
fn markBicycle(x: f32, y: f32, l: f32, wx: f32, wy: f32) -> f32 {
  let k = 13.4 / l;
  let p = vec2f(x, y * k);
  var s = vec4f(1e9, 1.0, 1.0, 0.0);
  s = markRim(s, p, vec2f(3.05, 2.4), 2.0, 0.33);
  s = markRim(s, p, vec2f(-3.05, 2.4), 2.0, 0.33);
  s = markStroke(s, p, vec2f(3.05, 2.4), vec2f(0.5, 2.5), 0.27);
  s = markStroke(s, p, vec2f(3.05, 2.4), vec2f(1.3, 5.3), 0.27);
  s = markStroke(s, p, vec2f(0.5, 2.5), vec2f(1.4, 5.9), 0.27);
  s = markStroke(s, p, vec2f(0.5, 2.5), vec2f(-2.0, 5.3), 0.27);
  s = markStroke(s, p, vec2f(-3.05, 2.4), vec2f(-1.8, 6.6), 0.27);
  s = markStroke(s, p, vec2f(-1.8, 6.6), vec2f(-2.9, 6.9), 0.27);
  // Leg, back, arm, head.
  s = markStroke(s, p, vec2f(1.5, 6.6), vec2f(-0.7, 5.2), 0.45);
  s = markStroke(s, p, vec2f(-0.7, 5.2), vec2f(-0.1, 2.7), 0.38);
  s = markStroke(s, p, vec2f(1.5, 6.9), vec2f(-0.3, 9.9), 0.62);
  s = markStroke(s, p, vec2f(-0.4, 9.7), vec2f(-2.5, 7.4), 0.36);
  s = markStroke(s, p, vec2f(-1.15, 12.05), vec2f(-1.45, 12.0), 1.0);
  let w = max(abs(s.z) * wx + abs(s.w) * wy * k, 0.01);
  let ink = markBand(s.x + s.y, -s.y, s.y, w);
  return mix(ink, 0.36 * markBand(x, -5.5, 5.5, wx) * markBand(y, 0.0, l, wy), smoothstep(0.5, 1.5, w));
}

// A lane arrow: 5 straight on, 6 left, 7 right.
fn markArrow(code: u32, side: f32, y: f32, l: f32, wx: f32, wy: f32) -> f32 {
  var ink = 0.0;
  if (code == 5u) {
    let neck = 0.6 * l;
    let lean = 4.8 / (l - neck);
    let o = max(l - y, 0.0) * lean;
    ink = markBand(side, -0.85, 0.85, wx) * markBand(y, 0.0, neck, wy) + markBand(side, -o, o, wx + lean * wy) * markBand(y, neck, l, wy);
  } else {
    let x = select(side, -side, code == 7u);
    // The stem bends round one corner into a bar, and the head stands on the bar's end. Bar and stem look as thick as
    // each other from the seat, so the bar is thicker on the ground.
    let mid = 0.74 * l;
    let t = 0.07 * l;
    let stem = markRound(x, y, 2.2, 3.9, -l, mid + t, 0.0, 1.7, 2.0 * t, wx, wy) * markBand(y, 0.0, l, wy);
    let bar = markBand(x, -1.6, 2.6, wx) * markBand(y, mid - t, mid + t, wy);
    let rise = 0.26 * l / 5.2;
    let o = clamp(x + 6.8, 0.0, 5.2) * rise;
    ink = max(stem, bar) + markBand(y, mid - o, mid + o, wy + rise * wx) * markBand(x, -6.8, -1.6, wx);
  }
  return min(ink, 1.0);
}

// The ink of a stencil at x to the driver's right of its middle and y on from its foot.
fn markStencil(code: u32, x: f32, y: f32, l: f32, wx: f32, wy: f32) -> f32 {
  var ink = 0.0;
  if (code == 4u) { ink = markBicycle(x, y, l, wx, wy); }
  else if (code >= 5u && code <= 7u) { ink = markArrow(code, x, y, l, wx, wy); }
  else if (code >= 1u && code <= 3u) {
    let n = select(4.0, 3.0, code == 1u);
    let gap = select(1.15, 1.8, code == 1u);
    let w = (${ROAD_WIDTHS.stencil}.0 - (n - 1.0) * gap) / n;
    let i = clamp(floor((x + ${ROAD_WIDTHS.stencil / 2} + 0.5 * gap) / (w + gap)), 0.0, n - 1.0);
    let word = select(select(0xa987u, 0x6543u, code == 2u), 0x210u, code == 1u);
    let letter = markLetter((word >> (4u * u32(i))) & 15u, x + ${ROAD_WIDTHS.stencil / 2} - i * (w + gap), y, w, l, wx, wy);
    // Where a pixel is wider than a stem, the word's mean ink: no letter is read there, and none may sparkle.
    ink = mix(letter, 0.42 * markBand(x, ${-ROAD_WIDTHS.stencil / 2}, ${ROAD_WIDTHS.stencil / 2}, wx) * markBand(y, 0.0, l, wy), smoothstep(0.7, 2.2, wx));
  }
  return ink;
}

// Cast iron let into the road, colour and the share of the pixel it takes: a round cover with its frame, the gap round
// its lid and the lid's worn studs, or a drain's frame and bars across the way wheels run.
fn markIron(code: u32, x: f32, y: f32, l: f32, wx: f32, wy: f32) -> vec4f {
  let worn = vec3f(0.15, 0.145, 0.14);
  let metal = vec3f(0.055, 0.047, 0.041);
  let deep = vec3f(0.012, 0.011, 0.010);
  var iron = metal;
  var cover = 0.0;
  if (code == 1u) {
    cover = markBand(x, -2.5, 2.5, wx) * markBand(y, 0.0, l, wy);
    let grate = markBand(x, -2.05, 2.05, wx) * markBand(y, 0.45, l - 0.45, wy);
    iron = mix(worn, mix(worn, deep, 1.0 - markPeriodic(y - 0.45, 0.8, 0.36, wy)), grate);
  } else {
    let p = vec2f(x, y - 0.5 * l);
    let r = length(p);
    let w = max(length(vec2f(p.x * wx, p.y * wy)) / max(r, 0.2), 0.01);
    cover = markBand(r, -3.5, 3.5, w);
    let studs = markPeriodic(x + 64.0, 0.62, 0.34, wx) * markPeriodic(p.y + 64.0, 0.62, 0.34, wy) * markBand(r, -2.7, 2.7, w);
    iron = mix(metal, worn, max(studs, markBoth(r, 3.12, 3.5, w)));
    iron = mix(iron, deep, markBoth(r, 2.96, 3.12, w));
  }
  return vec4f(iron, cover);
}
`
