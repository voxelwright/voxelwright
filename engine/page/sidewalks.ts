// The marks buffer ends with bay/sidewalks.rs's moving index. Work in survey
// cells relative to its origin so even the studs keep their phase as we move.
export const SIDEWALK_WORDS = 16384

export const SIDEWALKS = /* wgsl */ `
fn walkWord(i: u32) -> f32 { return bitcast<f32>(marks[i]); }
fn walkPair(i: u32) -> vec2f { return vec2f(walkWord(i), walkWord(i + 1u)); }
// How much water a flag holds where the ray met it: each lies a little differently, and the joints between them run full.
var<private> walkWater: f32 = 0.0;
// How much of the pixel is the tooled joint between two flags: it breaks their mirror.
var<private> walkCut: f32 = 0.0;
struct WalkSurface { colour: vec3f, face: vec3f }
fn sidewalkLook(col: vec3f, eye: vec3f, rd: vec3f, distanceToHit: f32, normal: vec3f, grade: f32, fast: bool) -> WalkSurface {
  let bare = WalkSurface(col, normal);
  let t = distanceToHit / ROAD_UNIT;
  let base = marks[6] + 5u * marks[7];
  if (t >= 400.0 || marks[2] == 0u || base + 4u > arrayLength(&marks)) { return bare; }
  let side = u32(walkWord(base + 2u));
  if (side == 0u) { return bare; }
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let p = eye.xz / ROAD_UNIT + rd.xz * t;
  let local = vec2f(anchor - vec2i(walkPair(base))) + p;
  let bin = vec2i(floor(local / walkWord(base + 3u)));
  if (any(bin < vec2i(0)) || any(bin >= vec2i(i32(side)))) { return bare; }
  let k = base + 4u + u32(bin.y) * side + u32(bin.x);
  let last = u32(walkWord(k + 1u));
  var best = 2500.0;
  var pad = 3844.0;
  var panel = vec2f(100.0);
  var axis = vec2f(1.0, 0.0);
  var s = 0.0;
  var signed = 0.0;
  var width = 0.0;
  for (var i = u32(walkWord(k)); i < last; i++) {
    let j = base + u32(walkWord(base + i));
    let r = local - walkPair(j);
    let u = walkPair(j + 2u);
    let size = walkWord(j + 4u);
    let a = dot(r, u);
    let b = dot(r, vec2f(-u.y, u.x));
    if (size == 0.0) {
      if (dot(r, r) < pad) { panel = vec2f(a, b); pad = dot(r, r); }
      continue;
    }
    let offset = r - u * clamp(a, 0.0, size);
    let square = dot(offset, offset);
    if (square < best && b > -1.25) {
      signed = b;
      width = walkWord(j + 6u);
      best = square;
      axis = u;
      s = walkWord(j + 5u) + a;
    }
  }
  let vertical = normal.y < 0.5 || grade <= -5.0;
  if (best >= 2500.0 || (vertical && best > 2.25)) { return bare; }
  let d = sqrt(best);
  let at = anchor + vec2i(floor(p));
  let fr = fract(p);
  let pixel = max(g.pixel * t, 0.02);
  let projected = vec2f(dot(rd.xz, axis), dot(rd.xz, vec2f(-axis.y, axis.x))) / max(abs(rd.y), 0.045);
  let footprint = 0.5 * pixel * sqrt(vec2f(1.0) + projected * projected);
  let weight = (1.0 - smoothstep(295.0, 400.0, t)) * (1.0 - smoothstep(39.0, 50.0, d));
  // Keep the coloured crossing returns on Min without the slab and grit layers.
  let cap = select(clamp(0.5 + (1.95 - d) / (2.0 * footprint.y), 0.0, 1.0), 1.0, vertical);
  var paint = 0.0;
  if (pad < 3300.0) { paint = markBand(sqrt(pad), 19.0, 51.0, max(0.12, footprint.x)); }
  let landingWidth = max(0.06, 0.5 * pixel);
  let rim = min(7.5 - abs(panel.x), 3.9 - abs(panel.y - 6.6));
  let field = clamp(0.5 + rim / (2.0 * landingWidth), 0.0, 1.0);
  let amber = vec3f(0.77, 0.345, 0.012);
  var grit = 0.0;
  if (!fast) { grit = (markField(at, fr, 0u) - 0.5) * (1.0 - smoothstep(0.4, 1.4, pixel)); }
  // The ray can strike either side of a stair-stepped voxel lip. Use
  // the projected grade at the surveyed edge to light the continuous
  // reveal, keeping the original voxel for depth and destruction.
  var face = normal;
  var contact = 1.0;
  if (best < 2.25) {
    let outward = vec3f(axis.y, 0.0, -axis.x);
    let band = round(-grade * 0.125);
    let shift = select(0.0, grade + 8.0 * band, grade <= -5.0);
    let top = signed - dot(rd, outward) * shift;
    let fraction = select(1.0, 1.0 - smoothstep(-0.13, 0.15, top), grade > 0.0 || grade <= -5.0);
    let amount = select(fraction, 0.0, dot(outward, rd) >= 0.0 || (!vertical && grade <= 0.0));
    if (amount > 0.0) { face = normalize(mix(normal, outward, amount * weight)); }
    // The bottom centimetres are in contact shadow and collect road
    // grime. Measure down from the continuous grade across cell steps.
    if (grade <= -5.0) {
      let depth = (band - 1.0) / 64.0;
      contact = 1.0 - 0.69 * amount * smoothstep(0.47, 1.0, depth + 0.09 * grit);
    }
  }
  if (fast) {
    let curb = mix(vec3f(0.40, 0.384, 0.35), vec3f(0.37, 0.027, 0.018), paint * 0.965);
    let paving = mix(col, curb, cap);
    let landing = select(0.0, field, !vertical && pad < 225.0);
    return WalkSurface(mix(col, mix(paving, amber, landing) * contact, weight), face);
  }
  let wash = markField(at, fr, 4u) - 0.5;
  // A continuous cast curb, then 1.5 m flags. The two sides of the
  // tooled joint catch different amounts of light. Integrate each across
  // the projected pixel so a long downhill look does not flicker.
  let uv = vec2f(s, d - 1.95);
  // Fit whole rows across the recorded sidewalk. An unmeasured
  // frontage or a corner keeps the ordinary five-foot pitch.
  let span = max(1.0, width - 1.95);
  let row = select(15.0, span / max(1.0, round(span / 15.0)), width >= 12.0);
  let pitch = vec2f(15.0, row);
  let edge = (fract(uv / pitch + 0.5) - 0.5) * pitch;
  let slab = markHash(vec2i(floor(uv / pitch))) - 0.5;
  let cut = max(markBand(edge.x, -0.115, 0.115, footprint.x), markBand(edge.y, -0.115, 0.115, footprint.y));
  let lip = max(markBand(edge.x, 0.115, 0.25, footprint.x), markBand(edge.y, 0.115, 0.25, footprint.y));
  walkCut = cut * weight * (1.0 - cap);
  walkWater = weight * (1.0 - cap) * (0.10 + 0.34 * slab + 0.30 * exp(-0.55 * min(abs(edge.x), abs(edge.y))) + 0.30 * wash);
  let sand = (markHash((at & vec2i(2047)) * 5 + vec2i(fr * 5.0)) - 0.5) * (1.0 - smoothstep(0.1, 0.27, pixel));
  // Dust settles just inside the curb. A darker tide mark breaks up
  // individual flags without repeating a stain at every joint.
  let damp = smoothstep(0.18, 0.36, wash + 0.23 * grit + 0.045 * sand);
  let dirt = (1.0 - smoothstep(0.0, 1.4, abs(edge.y))) * (0.10 + 0.16 * grit);
  let tone = 1.0 + 0.21 * slab + 0.19 * wash + 0.13 * grit + 0.15 * sand - 0.13 * damp - dirt;
  var concrete = mix(col, vec3f(0.318, 0.306, 0.285), 0.89) * tone;
  var curb = vec3f(0.40, 0.384, 0.35) * (0.98 + 0.1 * slab + 0.16 * sand + 0.09 * wash);
  // Short painted returns either side of the crossing. No red band
  // through the landing itself, nor along an entire residential block.
  if (paint > 0.0) {
    curb = mix(curb, vec3f(0.37, 0.027, 0.018) * (1.0 + 0.1 * grit + 0.15 * wash + 0.18 * sand), paint * (0.965 - 0.06 * sand));
  }
  concrete = mix(concrete, curb, cap) * (1.0 - 0.56 * cut + 0.12 * lip);
  // Flush inspection lids in the service strip, with a recessed
  // rectangular rim, two lifting slots and a ribbed iron casting.
  if (!vertical && pad > 400.0 && d > 2.4 && d < 10.0 && t < 205.0 && markHash(vec2i(i32(floor(s / 15.0)), 471)) < 0.15) {
    let h = abs(vec2f(fract(s / 15.0) * 15.0 - 7.5, d - 6.2));
    let inside = min(3.6 - h.x, 2.45 - h.y);
    let w = max(0.06, 0.5 * pixel);
    let mask = clamp(0.5 + inside / (2.0 * w), 0.0, 1.0);
    let ribs = markBand(fract(h.x / 0.53) * 0.53, 0.15, 0.35, w) * (1.0 - smoothstep(0.12, 0.5, w));
    let holes = markBand(h.x, 2.02, 2.68, w) * markBand(h.y, -1.0, 0.19, w);
    let value = 0.126 + 0.045 * ribs - 0.085 * holes - 0.09 * markBand(inside, 0.16, 0.36, w);
    concrete = mix(concrete, vec3f(0.98, 0.97, 0.90) * value, mask * (1.0 - smoothstep(120.0, 205.0, t)));
  }
  if (!vertical && pad < 225.0) {
    let width = landingWidth;
    // Two inset warning tiles. The domes disappear into the average
    // colour sooner than their frame and centre joint.
    let stud = (fract(panel / 0.60) - 0.5) * 0.60;
    let fade = 1.0 - smoothstep(0.12, 0.45, pixel / max(abs(rd.y), 0.15));
    let crown = markBand(length(stud), -1.0, 0.145, width);
    let shade = markBand(length(stud - vec2f(0.04, 0.07)), -1.0, 0.18, width);
    let seam = min(abs(panel.x), rim);
    let yellow = amber * (1.0 + grit * 0.14 + (0.47 * crown - 0.64 * shade) * fade - 0.52 * markBand(seam, -0.25, 0.14, width));
    concrete = mix(concrete, yellow, field);
  }
  return WalkSurface(mix(col, concrete * contact, weight), face);
}
`
