// The paint and rails on a Bay world's roads (#450), drawn by the march as lines and not as cells: sf/marks.mjs writes
// them from the street graph as segments (marks.bin), `grid` files them by the square of 25.6 m they reach into, and
// MARKS (WGSL) lays them over the asphalt a ray meets.
//
// Drawn in 10 cm cells, a line that runs at an angle to the cells was a staircase (the rails up Powell and California),
// and a dash far off was a dot or nothing as each pixel met paint or missed it. Here every line is a band of its real
// width round the segment, and each pixel takes the share of its footprint on the road that the band covers: the
// footprint is a pixel wide across the look and longer along it by how glancing the look is, as a texture's mip
// level filters it. Near, the edge is a pixel's blur; far, a line fades into the road as its share of it.

/**
 * A style's low four bits (sf/marks.mjs STYLE), its colour in the next two (0 white, 1 yellow, 2 rainbow), and from bit
 * 8 its ceiling: the top of the lowest deck over it, plus one (0: none). A surface at that height less CEILING_CLEAR
 * or over it is a deck's, and the street's mark is not drawn on it (#712: the streets under the Bay Bridge's approach
 * painted its deck).
 */
export const STYLES = { whiteLine: 1, whiteDash: 2, yellowDouble: 3, crossBars: 4, crossLines: 5, railsCable: 6, rails: 7 } as const

/** Where a style's ceiling begins (bit), and how far under it a surface must be for the mark to be drawn on it (cells). */
export const CEILING_SHIFT = 8, CEILING_CLEAR = 5

/** The squares the segments are filed by: 256 cells (25.6 m). */
const SHIFT = 8
/** Paint wear is keyed on whole cells wrapped by this mask (2048 cells), in integers. */
const WEAR_WRAP = 2047
/** Whether a square's segments are walked a second time, for crossings, only where its lines run askew (#704, `marked` below): `?markcross=0` walks them always, as before. */
const MARK_CROSSINGS_LAZY = new URLSearchParams(globalThis.location?.search ?? '').get('markcross') !== '0'
/** How far from its segment a mark reaches (a crossing's bars, 1.5 m) and a little over for a footprint's width. */
const REACH = 24

/**
 * marks.bin as the march reads it: eight words of header (the grid's first square x and z, how many squares across
 * and down, where the offsets, the list and the segments begin, how many segments), then each square's first entry
 * in the list (one more than there are squares), the list of segments by square, and the segments (x0, z0, x1, z1,
 * style, cells). Null where the bytes are not marks.
 */
export function grid(bytes: ArrayBuffer): Uint32Array<ArrayBuffer> | null {
  const w = new Int32Array(bytes)
  if (w.length < 3 || w[0] !== 0x4b52414d) return null
  const nc = w[1], ns = w[2]
  if (w.length !== 3 + nc * 4 + ns * 5) return null
  const segs = w.subarray(3 + nc * 4)
  if (!ns) return new Uint32Array(8)
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
  for (let i = 0; i < ns; i++) {
    const s = segs.subarray(i * 5, i * 5 + 4)
    x0 = Math.min(x0, s[0], s[2]); x1 = Math.max(x1, s[0], s[2]); z0 = Math.min(z0, s[1], s[3]); z1 = Math.max(z1, s[1], s[3])
  }
  const gx0 = (x0 - REACH) >> SHIFT, gz0 = (z0 - REACH) >> SHIFT, nx = ((x1 + REACH) >> SHIFT) - gx0 + 1, nz = ((z1 + REACH) >> SHIFT) - gz0 + 1
  const count = new Uint32Array(nx * nz + 1)
  const each = (i: number, f: (k: number) => void) => {
    const s = segs.subarray(i * 5, i * 5 + 4)
    const a0 = (Math.min(s[0], s[2]) - REACH) >> SHIFT, a1 = (Math.max(s[0], s[2]) + REACH) >> SHIFT
    const b0 = (Math.min(s[1], s[3]) - REACH) >> SHIFT, b1 = (Math.max(s[1], s[3]) + REACH) >> SHIFT
    // Only the squares the band round the segment reaches into: a long diagonal does not fill its whole box.
    const dx = s[2] - s[0], dz = s[3] - s[1], l = Math.hypot(dx, dz) || 1, half = (1 << SHIFT) / 2
    for (let gz = b0; gz <= b1; gz++) for (let gx = a0; gx <= a1; gx++) {
      const cx = (gx << SHIFT) + half - s[0], cz = (gz << SHIFT) + half - s[1], t = Math.max(0, Math.min(l, (cx * dx + cz * dz) / l))
      if (Math.hypot(cx - (dx * t) / l, cz - (dz * t) / l) <= half * Math.SQRT2 + REACH) f((gz - gz0) * nx + (gx - gx0))
    }
  }
  for (let i = 0; i < ns; i++) each(i, (k) => count[k + 1]++)
  for (let k = 0; k < nx * nz; k++) count[k + 1] += count[k]
  const head = 8, list = head + count.length, at = list + count[nx * nz], out = new Uint32Array(at + ns * 5)
  out.set([gx0 >>> 0, gz0 >>> 0, nx, nz, head, list, at, ns])
  out.set(count, head)
  const fill = count.slice()
  for (let i = 0; i < ns; i++) each(i, (k) => { out[list + fill[k]++] = i })
  out.set(new Uint32Array(segs.buffer, segs.byteOffset, ns * 5), at)
  return out
}

/**
 * Marked asphalt at ray distance `t`. RGB carries its colour and alpha the area of raised reflector lens.
 * Every position is whole cells (the march's corner near the eye and the cell `ro` is in) and a small remainder, so a
 * line keeps its edge to the millimetre half a megametre from the frame's origin, where a float steps by 6 mm.
 */
export const MARKS = /* wgsl */ `
@group(0) @binding(6) var<storage, read> marks: array<u32>;
// The share of [lo, hi] a box of half-width w round x covers.
fn markBand(x: f32, lo: f32, hi: f32, w: f32) -> f32 { return clamp((min(hi, x + w) - max(lo, x - w)) / (2.0 * w), 0.0, 1.0); }
// The same for a band either side of a line, lo to hi from it.
fn markBoth(d: f32, lo: f32, hi: f32, w: f32) -> f32 { return select(markBand(d, lo, hi, w) + markBand(d, -hi, -lo, w), markBand(d, -hi, hi, w), lo <= 0.0); }
// Paint worn into the road (#810): how much of a mark's paint holds at a whole cell \`at\` and its remainder \`fr\`, 0.90
// to 0.96 of it, where the asphalt's aggregate breaks through in 40 cm patches and 10 cm flecks. Keyed on the cell wrapped
// to 2048 in integers, so it holds half a megametre out; each scale settles to the same mean as a pixel grows past it
// (\`across\`, cells), so a far line keeps its brightness and never sparkles.
fn markHash(c: vec2i) -> f32 {
  var h = (bitcast<u32>(c.x) * 0x8da6b343u) ^ (bitcast<u32>(c.y) * 0xd8163841u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = h ^ (h >> 13u);
  return f32(h >> 8u) * (1.0 / 16777215.0);
}
fn markWear(at: vec2i, fr: vec2f, across: f32) -> f32 {
  let c = at & vec2i(${WEAR_WRAP});
  let i = c >> vec2u(2u);
  let j = (i + vec2i(1)) & vec2i(${WEAR_WRAP >> 2});
  let l = (vec2f(c & vec2i(3)) + fr) * 0.25;
  let u = l * l * (3.0 - 2.0 * l);
  let patches = mix(mix(markHash(i), markHash(vec2i(j.x, i.y)), u.x), mix(markHash(vec2i(i.x, j.y)), markHash(j), u.x), u.y);
  let chips = markHash(c * 5 + vec2i(floor(fr * 5.0)));
  let flecks = markHash(c + vec2i(4096, 0));
  let worn = 0.07 + 0.03 * (patches - 0.5) * clamp((3.0 - across) / 2.0, 0.0, 1.0)
    + 0.09 * (flecks - 0.5) * clamp((0.8 - across) / 0.5, 0.0, 1.0)
    + 0.40 * smoothstep(0.79, 1.0, chips) * (1.0 - smoothstep(0.05, 0.18, across));
  return 1.0 - worn;
}
// How much of the run to x falls on the first \`on\` of each \`period\`, and the share of [x - w, x + w] that does.
fn markOn(x: f32, period: f32, on: f32) -> f32 { let n = floor(x / period); return n * on + clamp(x - n * period, 0.0, on); }
fn markPeriodic(x: f32, period: f32, on: f32, w: f32) -> f32 { return clamp((markOn(x + w, period, on) - markOn(x - w, period, on)) / (2.0 * w), 0.0, 1.0); }
// The bands of a line drawn round its nearest segment, d from it with a footprint w across: white, yellow, a cable car's
// rails, a streetcar's. Rails: the worn top of each rail 6 cm wide, the groove inside it 3 cm, 1067 mm between their
// inner faces for a cable car with the cable's slot between them (2 cm, in steel lips), 1435 mm for a streetcar. Steel
// worn bright where wheels run, the groove and the slot dark with the road's grime.
fn markLines(col: vec3f, slot: u32, d: f32, w: f32, wear: f32) -> vec3f {
  let steel = vec3f(0.26, 0.26, 0.27);
  let dark = vec3f(0.03, 0.028, 0.026);
  var c = col;
  switch slot {
    case 0u: { c = mix(c, looks.palette[2].rgb, markBoth(d, 0.0, 0.5, w) * wear); }
    case 1u: { c = mix(c, looks.palette[59].rgb, markBoth(d, 0.5, 1.5, w) * wear); }
    case 2u: {
      c = mix(c, steel, markBoth(d, 0.1, 0.4, w) + markBoth(d, 5.335, 5.935, w));
      c = mix(c, dark, markBoth(d, 0.0, 0.1, w) + markBoth(d, 5.035, 5.335, w));
    }
    default: {
      c = mix(c, steel, markBoth(d, 7.175, 7.775, w));
      c = mix(c, dark, markBoth(d, 6.875, 7.175, w));
    }
  }
  return c;
}
// (#704) Whether the second walk over a square's segments, for where one line crosses another of its kind, is made
// only where it can find one: where the square holds lines of that kind more than 14 degrees off the first of them.
// A crossing is a segment over 30 degrees off the nearest one, so lines all within 14 degrees of one of them (a
// straight road's lanes) have none, and most asphalt was walking its square twice to learn so. The same picture.
const MARK_CROSSINGS_LAZY: bool = ${MARK_CROSSINGS_LAZY ? 'true' : 'false'};
fn marked(col: vec3f, eye: vec3f, rd: vec3f, distanceToHit: f32, railsOnly: bool) -> vec4f {
  let ro = eye / ROAD_UNIT;
  let t = distanceToHit / ROAD_UNIT;
  let nx = marks[2];
  if (nx == 0u || t > 4000.0) { return vec4f(col, 0.0); }
  // The march's numbers are measured from a corner near the eye (march.ts \`tell\`), which the fog's terms carry.
  let o = floor(ro);
  let oi = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT) + vec2i(i32(o.x), i32(o.z));
  let lp = (ro - o) + rd * t;
  let p = vec2f(lp.x, lp.z);
  // The surface's height in the world's cells (the march's corner is at -g.sea), against each mark's ceiling.
  let wy = lp.y + o.y - g.sea / ROAD_UNIT;
  let at = oi + vec2i(floor(p));
  let gx = (at.x >> ${SHIFT}u) - i32(marks[0]);
  let gz = (at.y >> ${SHIFT}u) - i32(marks[1]);
  if (gx < 0 || gz < 0 || gx >= i32(nx) || gz >= i32(marks[3])) { return vec4f(col, 0.0); }
  let k = marks[4] + u32(gz) * nx + u32(gx);
  let first = marks[k];
  let last = marks[k + 1u];
  if (first == last) { return vec4f(col, 0.0); }
  // The pixel's footprint on the road: a pixel across the look, longer along it as the look glances (a mip's filter).
  let across = g.pixel * max(t, 1.0);
  let along = across / max(abs(rd.y), 0.03);
  let flat = length(rd.xz);
  let v = select(vec2f(1.0, 0.0), rd.xz / flat, flat > 1e-4);
  let white = looks.palette[2].rgb;
  let yellow = looks.palette[59].rgb;
  // Paint is worn the same at this spot whichever line it belongs to (rails are steel and are not).
  let wear = markWear(at, p - floor(p), across);
  var c = col;
  var reflector = 0.0;
  var rim = 0.0;
  var lens = 0.0;
  var track = 0.0;
  // Lines whose bands are drawn round the nearest of their segments (so that a track's rails bend with it): white,
  // yellow, a cable car's, a streetcar's; how far, and the footprint's half-width across that segment.
  var near = array<f32, 4>(1e9, 1e9, 1e9, 1e9);
  var wide = array<f32, 4>(1.0, 1.0, 1.0, 1.0);
  var heading = array<vec2f, 4>(vec2f(0.0), vec2f(0.0), vec2f(0.0), vec2f(0.0));
  // And the nearest that crosses that one (more than 30 degrees off it): where two tracks cross, each keeps its rails
  // in the square their gauges share. A gentle bend's next segment is not one, or its round end would be a spur.
  var cross = array<f32, 4>(1e9, 1e9, 1e9, 1e9);
  var crossWide = array<f32, 4>(1.0, 1.0, 1.0, 1.0);
  // The first line of each kind met in this square, and which kinds hold one that runs another way.
  var firstWay = array<vec2f, 4>(vec2f(0.0), vec2f(0.0), vec2f(0.0), vec2f(0.0));
  var met = 0u;
  var askew = 0u;
  let segs = marks[6];
  for (var i = first; i < last; i++) {
    if ((SHADE_CUT & 16384u) != 0u) { tally += 1u; }
    let s = segs + marks[marks[5] + i] * 5u;
    let a = vec2f(vec2i(i32(marks[s]), i32(marks[s + 1u])) - oi);
    let b = vec2f(vec2i(i32(marks[s + 2u]), i32(marks[s + 3u])) - oi);
    let style = marks[s + 4u];
    let ceiling = (style >> ${CEILING_SHIFT}u) & 0xffffu;
    if (ceiling != 0u && wy >= f32(ceiling) - ${1 + CEILING_CLEAR}.0) { continue; }
    let d = b - a;
    let l = length(d);
    if (l < 0.5) { continue; }
    let u = d / l;
    let r = p - a;
    let tt = dot(r, u);
    let side = r.x * u.y - r.y * u.x;
    // The footprint's half-width across the segment and along it.
    let q = vec2f(-u.y, u.x);
    let wq = max(0.5 * length(vec2f(along * dot(q, v), across * (q.x * v.y - q.y * v.x))), 0.01);
    let wu = max(0.5 * length(vec2f(along * dot(u, v), across * (u.x * v.y - u.y * v.x))), 0.01);
    let kind = style & 15u;
    if (railsOnly && kind != 6u && kind != 7u) { continue; }
    // Raised buttons sit in the dash gap or between the two yellows.
    // Filter both axes on the same footprint as the paint. The dark edge
    // and inset return stay attached to the segment through camera motion.
    if ((kind == 2u || kind == 3u) && tt >= 0.0 && tt <= l) {
      let period = select(60.0, 90.0, kind == 2u);
      let offset = select(30.0, 60.0, kind == 2u);
      let run = tt - floor(tt / period) * period - offset;
      let corner = smoothstep(0.23, 0.60, abs(side)) * 0.18;
      let button = markBand(side, -0.47, 0.47, wq) * markBand(run, -0.54 + corner, 0.54 - corner, wu);
      reflector = max(reflector, button * (1.0 - 0.46 * smoothstep(0.17, 0.5, abs(side))));
      lens = max(lens, markBand(side, -0.32, 0.32, wq) * markBand(abs(run), 0.13, 0.42, wu));
      rim = max(rim, markBand(side, -0.56, 0.56, wq) * markBand(run, -0.61 + corner, 0.61 - corner, wu));
      // A broad, slightly darker polish along the paths of passing tyres.
      let taper = smoothstep(0.0, 12.0, min(tt, l - tt));
      let rut = min(abs(abs(side) - 8.0), abs(abs(side) - 21.0));
      track = max(track, taper * (1.0 - smoothstep(0.4, 3.0, rut)));
    }
    let colour = (style >> 4u) & 3u;
    var paint = select(white, yellow, colour == 1u);
    var cover = 0.0;
    switch kind {
      // A dash of 3 m in every 9 m, 10 cm wide.
      case 2u: { cover = markBoth(side, 0.0, 0.5, wq) * markBand(tt, 0.0, l, wu) * markPeriodic(tt, 90.0, 30.0, wu); }
      // Continental bars: 60 cm wide and 60 cm apart along the crossing, 3 m long across it.
      case 4u: {
        cover = markBoth(side, 0.0, 15.0, wq) * markBand(tt, 2.0, l - 2.0, wu) * markPeriodic(tt - 2.0, 12.0, 6.0, wu);
        if (colour == 2u) {
          let bar = min(u32(max(floor(((tt - 2.0) / max(l - 4.0, 12.0)) * 6.0), 0.0)), 5u);
          let bow = array<vec3f, 6>(vec3f(0.62, 0.03, 0.03), vec3f(0.8, 0.25, 0.02), vec3f(0.85, 0.66, 0.05), vec3f(0.05, 0.4, 0.08), vec3f(0.03, 0.12, 0.55), vec3f(0.3, 0.04, 0.4));
          paint = bow[bar];
        }
      }
      // Two lines either side of the crossing.
      case 5u: { cover = markBoth(side, 13.0, 15.0, wq) * markBand(tt, 0.0, l, wu); }
      default: {
        var slot = -1;
        if (kind == 1u) { slot = 0; } else if (kind == 3u) { slot = 1; } else if (kind == 6u) { slot = 2; } else if (kind == 7u) { slot = 3; }
        if (slot >= 0) {
          let dist = length(r - u * clamp(tt, 0.0, l));
          if (dist < near[slot]) { near[slot] = dist; wide[slot] = wq; heading[slot] = u; }
          let bit = 1u << u32(slot);
          if ((met & bit) == 0u) { met |= bit; firstWay[slot] = u; }
          else if (abs(dot(u, firstWay[slot])) < 0.97) { askew |= bit; }
        }
      }
    }
    c = mix(c, paint, cover * wear);
  }
  if (min(min(near[0], near[1]), min(near[2], near[3])) < 12.0 && (askew != 0u || !MARK_CROSSINGS_LAZY)) {
    for (var i = first; i < last; i++) {
      if ((SHADE_CUT & 16384u) != 0u) { tally += 1u; }
      let s = segs + marks[marks[5] + i] * 5u;
      let kind = marks[s + 4u] & 15u;
      if (railsOnly && kind != 6u && kind != 7u) { continue; }
      let ceiling = (marks[s + 4u] >> ${CEILING_SHIFT}u) & 0xffffu;
      if (ceiling != 0u && wy >= f32(ceiling) - ${1 + CEILING_CLEAR}.0) { continue; }
      var slot = -1;
      if (kind == 1u) { slot = 0; } else if (kind == 3u) { slot = 1; } else if (kind == 6u) { slot = 2; } else if (kind == 7u) { slot = 3; }
      if (slot < 0 || near[slot] > 12.0) { continue; }
      let a = vec2f(vec2i(i32(marks[s]), i32(marks[s + 1u])) - oi);
      let d = vec2f(vec2i(i32(marks[s + 2u]), i32(marks[s + 3u])) - oi) - a;
      let l = length(d);
      if (l < 0.5) { continue; }
      let u = d / l;
      if (abs(dot(u, heading[slot])) > 0.866) { continue; }
      // Only beside it, not round its ends: a branch's or a tight curve's clamped end drew a ring of rail.
      let ta = dot(p - a, u);
      if (ta < 0.0 || ta > l) { continue; }
      let dist = abs((p - a).x * u.y - (p - a).y * u.x);
      if (dist < cross[slot]) { cross[slot] = dist; crossWide[slot] = max(0.5 * length(vec2f(along * dot(vec2f(-u.y, u.x), v), across * (-u.y * v.y - u.x * v.x))), 0.01); }
    }
  }
  for (var k = 0u; k < 4u; k++) {
    c = markLines(c, k, near[k], wide[k], wear);
    if (cross[k] < 12.0) { c = markLines(c, k, cross[k], crossWide[k], wear); }
  }
  let binder = c * (1.0 - 0.19 * track * (1.0 - smoothstep(1.0, 5.0, across)));
  let edge = mix(binder, vec3f(0.028, 0.023, 0.021), rim);
  let housing = mix(edge, vec3f(0.54, 0.29, 0.045), reflector);
  return vec4f(mix(housing, vec3f(1.0, 0.78, 0.36), lens), lens);
}
`

/**
 * Shared WGSL rain wash-off attenuation & wet-surface sheen helpers (#601).
 * Used by `decals.ts` and optional road-mark shading paths so wash-off rules have one owner.
 */
export const MARK_RAIN_WGSL = /* wgsl */ `
// Computes rain-attenuated decal/mark opacity. Upward faces wash fastest; sheltered undersides resist.
fn markRainAtten(baseAlpha: f32, rainWetness: f32, washResist: f32, faceIdx: u32) -> f32 {
  let exposure = select(select(0.55, 0.15, faceIdx == 4u), 1.0, faceIdx == 3u);
  let wetFade = clamp(rainWetness * exposure * (1.0 - clamp(washResist, 0.0, 0.98)) * 0.42, 0.0, 0.85);
  return clamp(baseAlpha * (1.0 - wetFade), 0.0, 1.0);
}

// Darkens porous paint/soot slightly when rain-soaked while preserving bright markings.
fn markWetDarken(col: vec3f, rainWetness: f32, porosity: f32) -> vec3f {
  let damp = 1.0 - clamp(rainWetness, 0.0, 1.0) * clamp(porosity, 0.0, 0.65) * 0.35;
  return col * damp;
}
`

/**
 * Frame-rate-independent rain wash-off integrator (`1 - (1 - p) * exp(-rate * rain * exposure * dt)`).
 * Returns updated `washProgress` in `[0, 1]` where `1` means fully washed away.
 */
export function rainWashoffStep(
  washProgress: number,
  rainIntensity: number,
  dt: number,
  washRate: number,
  upwardExposure = 1.0,
): number {
  const p = Math.max(0, Math.min(1, washProgress))
  if (!(dt > 0) || !(rainIntensity > 0) || !(washRate > 0) || p >= 1) return p
  const h = Math.min(dt, 0.1)
  const k = washRate * Math.max(0, Math.min(2, rainIntensity)) * Math.max(0.05, Math.min(1.5, upwardExposure))
  return Math.min(1, 1 - (1 - p) * Math.exp(-k * h))
}

/** Converts a world normal into its closest cardinal `faceIdx` (`1=+X, 2=-X, 3=+Y, 4=-Y, 5=+Z, 6=-Z`) and rain exposure. */
export function surfaceRainExposure(normal: readonly [number, number, number]): { faceIdx: number; exposure: number } {
  const ax = Math.abs(normal[0])
  const ay = Math.abs(normal[1])
  const az = Math.abs(normal[2])
  if (ax + ay + az < 1e-4) return { faceIdx: 3, exposure: 1.0 }
  if (ax >= ay && ax >= az) return { faceIdx: normal[0] >= 0 ? 1 : 2, exposure: 0.55 }
  if (ay >= az) return { faceIdx: normal[1] >= 0 ? 3 : 4, exposure: normal[1] >= 0 ? 1.0 : 0.15 }
  return { faceIdx: normal[2] >= 0 ? 5 : 6, exposure: 0.55 }
}

