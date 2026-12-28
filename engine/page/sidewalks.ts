import { walkField } from './walk-field.ts'

export const SIDEWALKS = walkField('marks') + /* wgsl */ `
struct WalkSurface { colour: vec3f, face: vec3f, normal: vec3f, rough: f32, weight: f32 }

// Keep the lobe of a wet or grazing reflection continuous where the
// fitted course gives way to the underlying concrete material.
fn walkRoughness(w: WalkSurface, base: f32) -> f32 {
  return mix(base, w.rough, w.weight);
}

// Project a pixel onto the fitted plane, along the actual joint normal.
// On a steep descent rd.y alone can be almost zero for a well resolved flag.
fn walkPixel(axis: vec2f, n: vec3f, rd: vec3f, pixel: f32) -> f32 {
  let u = vec3f(axis.x, 0.0, axis.y);
  let cot = dot(u, rd) / max(0.025, -dot(n, rd));
  return max(0.009, 0.56 * pixel * length(u + cot * n));
}
fn walkBand(x: f32, r: f32, w: f32) -> f32 { return markBand(x, -r, r, w); }
fn walkBevel(x: f32, w: f32) -> f32 {
  return markBand(x, -0.19, -0.06, w) - markBand(x, 0.06, 0.19, w);
}

// The pan drains along the curb. Its outer tar seam is a few millimetres
// wide. Markings, cast iron and reflectors can all occupy the channel.
struct Gutter { material: vec4f, shadow: vec2f }
fn walkGutter(p: vec3f, rd: vec3f, dist: f32, n: vec3f) -> Gutter {
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let local = p.xz / ROAD_UNIT;
  let w = walkAt(anchor, local);
  let d = -w.d;
  if (d < -0.68 || d > 7.0) { return Gutter(); }
  let t = dist / ROAD_UNIT;
  let across = walkPixel(acrossWalk(w.axis), n, rd, g.pixel * t);
  let along = walkPixel(w.axis, n, rd, g.pixel * t);
  let at = anchor + vec2i(floor(local));
  let fr = fract(local);
  let grit = markField(at, fr, 0u) - 0.5;
  let grain = markField(at, fr, 2u) - 0.5;
  let rise = min(1.0, sqrt(w.pad) / 16.0);
  let grime = rise * (1.0 - smoothstep(0.0, 1.1, d));
  let tar = walkBand(d - 2.72, 0.10, across);
  let joint = walkBand((fract(w.station / 30.0 + 0.5) - 0.5) * 30.0, 0.08, along);
  let blend = 1.0 - smoothstep(235.0, 365.0, t);
  let edge = clamp(0.5 + (2.74 - d) / (2.0 * across), 0.0, 1.0);
  let tone = (1.0 + 0.23 * grit + 0.19 * grain) * (1.0 - 0.73 * grime) * (1.0 - 0.47 * joint);
  let channel = mix(vec3f(0.151, 0.145, 0.132) * tone, vec3f(0.041, 0.039, 0.036), tar);
  // Project the actual lip onto the sloping pan. A voxel shadow map
  // otherwise alternates between no curb and two courses of concrete.
  // Use that map above the lip for all other blockers, including poles.
  let sunward = max(0.0, dot(g.sun.xz, acrossWalk(w.axis)));
  let height = max(0.05, dot(n, g.sun)) / max(n.y, 0.5);
  let reach = rise * sunward / height;
  let softness = max(across, 0.035 + reach * 0.012);
  let occluded = clamp(0.5 + (reach - d) / (2.0 * softness), 0.0, 1.0) * smoothstep(0.0, 0.1, reach);
  let mask = (1.0 - smoothstep(3.0, 7.0, d)) * blend;
  return Gutter(vec4f(channel, max(edge, tar) * blend * (1.0 - smoothstep(0.5, 1.4, across))),
                vec2f(rise, occluded) * mask);
}

// Concrete ground with no kerb to lay flags from: a plaza, a parking lot, the back of a wide walk. One pour, told by
// place and not by cell: painted a cell at a time it was a patchwork of 10 cm squares wherever the fitted top lay on
// a whole cell, and one flat tone where it lay on a quarter cell (#2580).
fn groundPour(plain: vec3f, eye: vec3f, rd: vec3f, distanceToHit: f32) -> vec3f {
  let t = distanceToHit / ROAD_UNIT;
  let p = eye.xz / ROAD_UNIT + rd.xz * t;
  let at = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT) + vec2i(floor(p));
  let fr = fract(p);
  let foot = max(g.pixel * t, 0.009) / max(abs(rd.y), 0.05);
  let shade = markField(at, fr, 6u) - 0.5;
  let wash = (markField(at, fr, 4u) - 0.5) * (1.0 - smoothstep(6.0, 16.0, foot));
  let bloom = (markField(at, fr, 2u) - 0.5) * (1.0 - smoothstep(1.5, 4.0, foot));
  let grit = (markField(at, fr, 0u) - 0.5) * (1.0 - smoothstep(0.25, 0.85, foot));
  let stone = asphStone(((at & vec2i(2047)) * 2 + vec2i(fr * 2.0)) & vec2i(2047), fract(fr * 2.0));
  let pebble = stone.z * (stone.w - 0.5) * (1.0 - smoothstep(0.016, 0.058, foot));
  return plain * (1.0 + 0.10 * shade + 0.12 * wash + 0.10 * bloom + 0.10 * grit + 0.17 * pebble);
}

fn sidewalkLook(col: vec3f, eye: vec3f, rd: vec3f, distanceToHit: f32, normal: vec3f, grade: f32, fast: bool) -> WalkSurface {
  let bare = WalkSurface(col, normal, normal, -1.0, 0.0);
  let t = distanceToHit / ROAD_UNIT;
  if (t >= 476.0) { return bare; }
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let p = eye.xz / ROAD_UNIT + rd.xz * t;
  let w = walkAt(anchor, p);
  let vertical = grade <= -5.0 || normal.y < 0.5;
  let d = max(w.d, 0.0);
  let frontage = clamp(w.width, 50.0, 122.0);
  if (w.d < -1.35 || d >= frontage + 10.0 || (vertical && d > 1.5)) { return bare; }

  let axis = w.axis;
  let inward = acrossWalk(axis);
  let pixel = max(g.pixel * t, 0.009);
  let course = axis * w.course.x + inward * w.course.y;
  let projected = vec2f(walkPixel(course, normal, rd, pixel), walkPixel(inward, normal, rd, pixel));
  let foot = max(projected.x, projected.y);
  let detail = 1.0 - smoothstep(265.0, 420.0, t);
  let weight = (1.0 - smoothstep(340.0, 476.0, t)) * (1.0 - smoothstep(frontage, frontage + 10.0, d));
  let across = max(0.01, projected.y);
  let cap = select(clamp(0.5 + (1.85 - d) / (2.0 * across), 0.0, 1.0), 1.0, vertical);
  let panel = w.warning;
  let pad = length(panel);
  let painted = pad < 51.0 && !(w.drive > 0.0 && w.pad < 4.0);
  let apron = (1.0 - smoothstep(13.0, 19.5, sqrt(w.pad))) * (1.0 - cap);
  let paint = select(0.0, markBand(pad, 18.0, 46.0, max(0.15, foot)), painted);
  var face = normal;
  var depth = 0.0;
  let outward = vec3f(-inward.x, 0.0, -inward.y);
  if (grade <= -1024.0) {
    depth = floor((-grade - 1024.0) / 4096.0) / 255.0;
    face = outward;
  } else if (vertical) {
    face = normalize(mix(normal, outward, weight));
    if (grade <= -5.0) { depth = (round(-grade * 0.125) - 1.0) / 64.0; }
  }
  let plane = select(p, vec2f(w.station, depth), vertical);
  let at = select(anchor, vec2i(0), vertical) + vec2i(floor(plane));
  let fr = fract(plane);
  let grime = smoothstep(0.35, 1.05, depth);
  let landing = !vertical && pad < 17.0;
  let rim = min(7.35 - abs(panel.x), 3.25 - abs(panel.y - 6.7));
  let amber = vec3f(0.755, 0.343, 0.018);
  let lip = vec3f(0.291, 0.288, 0.276);
  let red = vec3f(0.355, 0.026, 0.018);
  let slabBase = vec3f(0.226, 0.224, 0.218);
  if (fast) {
    let curb = mix(lip, red, paint * 0.96);
    let paving = mix(slabBase, curb, cap);
    let inset = select(0.0, clamp(0.5 + rim / (2.0 * foot), 0.0, 1.0), landing);
    return WalkSurface(mix(col, mix(paving, amber, inset) * (1.0 - 0.52 * grime), weight), face, face, 0.82, weight);
  }

  // The cap is one cast member. Fitted rows meet it at a narrow isolation
  // joint, with a wider movement joint once per four flags. Stop the grid
  // at the mitre of two runs, at a driveway or at a dropped crossing.
  let span = w.width - 1.85;
  let row = select(15.0, span / max(1.0, round(span / 15.0)), span >= 9.5);
  let pitch = vec2f(15.0, row);
  let uv = vec2f(w.station, d - 1.85);
  let cell = vec2i(floor(uv / pitch));
  let edge = (fract(uv / pitch + 0.5) - 0.5) * pitch;
  let number = i32(floor(uv.x / pitch.x + 0.5));
  let expansion = (number & 3) == 0;
  let score = vec2f(walkBand(edge.x, select(0.080, 0.113, expansion), projected.x),
                    walkBand(edge.y, select(0.080, 0.11, abs(uv.y) < 0.5), across));
  let clearance = smoothstep(0.25, 1.75, w.joint);
  let fitted = clearance * (1.0 - apron);
  let seam = walkBand(w.joint, 0.098, foot) * (1.0 - smoothstep(2.5, 6.0, foot));
  let cut = max(seam, max(score.x, score.y) * fitted);
  let curbCut = select(0.0, score.x, (number & 1) == 0) * (1.0 - apron);
  let tool = vec2f(walkBevel(edge.x, projected.x), walkBevel(edge.y, across));
  let joint = mix(cut, curbCut, cap) * detail;
  // Pigment changes by pour. The fine inclusion is round, off-axis and
  // integrated away before a pixel spans a stone. No height displacement.
  let wash = markField(at, fr, 4u) - 0.5;
  let bloom = markField(at, fr, 2u) - 0.5;
  let grit = (markField(at, fr, 0u) - 0.5) * (1.0 - smoothstep(0.25, 0.85, foot));
  let flag = markHash(cell + vec2i(92, 487)) - 0.5;
  let cure = markHash(cell + vec2i(439, 81)) - 0.5;
  let slab = fitted * detail * (1.0 - smoothstep(1.5, 5.0, foot));
  // Finer, denser inclusions than the asphalt aggregate. Breaking the
  // lattice up with the second wrap prevents dotted rows at grazing angles.
  let off = (at & vec2i(2047)) * 2;
  let stone = asphStone((off + vec2i(fr * 2.0)) & vec2i(2047), fract(fr * 2.0));
  let pebble = stone.z * (stone.w - 0.5) * (1.0 - smoothstep(0.016, 0.058, foot));
  let speck = (markHash((at & vec2i(2047)) * 16 + vec2i(fr * 16.0)) - 0.5) * (1.0 - smoothstep(0.009, 0.04, foot));
  let damp = smoothstep(0.16, 0.4, wash + 0.24 * bloom + 0.14 * grit);
  let dirt = (1.0 - smoothstep(0.05, 1.3, abs(uv.y))) * (0.13 + 0.08 * bloom + 0.1 * grit);
  let margin = 1.0 - smoothstep(0.04, 0.55, min(abs(edge.x), abs(edge.y)));
  let wear = smoothstep(0.55, 0.68, 0.6 * wash + 0.48 * bloom + 0.6 * grit);
  let tone = 1.0 + 0.23 * flag * slab + 0.17 * wash + 0.115 * bloom + 0.105 * grit + 0.18 * pebble + 0.16 * speck
             - 0.10 * damp - dirt - 0.06 * wear + 0.045 * margin * slab - 0.042 * apron;
  var concrete = (slabBase + vec3f(0.019, 0.002, -0.017) * cure * slab) * tone;
  // Some flags were replaced in whole pours. Preserve their old
  // movement joints and give the younger mix a tighter, cooler finish.
  let newer = smoothstep(0.945, 0.98, markHash(cell + vec2i(161, 832))) * slab;
  concrete = mix(concrete, vec3f(0.28, 0.282, 0.285) * (1.0 + 0.07 * grit + 0.11 * pebble - 0.09 * margin), newer);
  // Independent curb pour, painted only on the two short returns of
  // a pedestrian crossing. The low band gathers dust and occlusion.
  let age = 0.94 + 0.14 * wash + 0.095 * grit + 0.22 * pebble;
  var curb = mix(lip, red, paint * (0.955 - 0.04 * grit - 0.5 * wear)) * age;
  curb *= (1.0 - 0.52 * grime) * (1.0 - 0.095 * smoothstep(0.0, 0.15, depth));
  concrete = mix(concrete, curb, cap) * (1.0 - 0.69 * joint);
  var rough = 0.82 + 0.07 * flag * slab + 0.08 * bloom - 0.09 * cap - 0.10 * paint * cap;
  var n = face;
  if (!vertical) {
    // The sides of a tooled recess and the eased arris catch opposite
    // light. The normal used for contact, bounce and reprojection stays flat.
    let folded = tool * (0.235 * fitted * (1.0 - cap) * detail);
    let bevel = walkBand(d, 0.135, across) * (1.0 - smoothstep(0.09, 0.36, across));
    let turn = folded.x * normalize(course) + folded.y * inward;
    n = normalize(face + vec3f(turn.x, 0.0, turn.y) + outward * bevel * 0.46);
  } else {
    n = normalize(face + vec3f(0.0, 0.52 * (1.0 - smoothstep(0.02, 0.18, depth)), 0.0));
  }

  // The core fits the whole piece before it can be drawn. A driveway
  // or a corner must never clip a lid partway through its rim.
  if (!vertical && w.iron.z > 0.0 && t < 230.0 && foot < 2.0) {
    let grate = w.iron.z == 3.0;
    let local = w.iron.xy;
    let h = abs(local);
    let sides = select(vec2f(2.65, 1.72), vec2f(3.53, 2.29), grate);
    let bound = h - sides + 0.22;
    let inside = 0.22 - length(max(bound, vec2f(0.0))) - min(max(bound.x, bound.y), 0.0);
    let width = max(0.023, foot);
    let mask = clamp(0.5 + inside / (2.0 * width), 0.0, 1.0) * (1.0 - smoothstep(140.0, 230.0, t))
      * (1.0 - smoothstep(0.7, 2.0, width));
    let ribs = walkBand((fract(local.x / 0.47 + 0.5) - 0.5) * 0.47, 0.091, projected.x);
    let recess = walkBand(h.x - sides.x * 0.69, 0.28, projected.x) * walkBand(h.y, 0.13, projected.y);
    let line = markBand(inside, 0.13, 0.28, width);
    let rebate = markBand(inside, 0.28, 0.43, width);
    let iron = select(0.154 + 0.02 * bloom, 0.094 + 0.058 * ribs * (1.0 - smoothstep(0.09, 0.27, width)), grate);
    let value = iron - 0.092 * recess - 0.082 * line + 0.054 * rebate + 0.045 * grit;
    concrete = mix(concrete, vec3f(0.95, 0.97, 0.94) * value, mask);
    rough = mix(rough, 0.63, mask);
  }
  if (landing) {
    let width = max(0.018, foot);
    let field = clamp(0.5 + rim / (2.0 * width), 0.0, 1.0);
    let stud = (fract((panel - vec2f(0.0, 6.7)) / 0.60) - 0.5) * 0.60;
    let fade = 1.0 - smoothstep(0.08, 0.24, width);
    let crown = walkBand(length(stud), 0.125, width);
    let shade = walkBand(length(stud - vec2f(0.036, 0.071)), 0.162, width);
    let border = min(abs(panel.x), abs(rim - 0.10));
    let yellow = amber * (1.0 + grit * 0.13 + (0.42 * crown - 0.59 * shade) * fade - 0.49 * walkBand(border, 0.10, width));
    concrete = mix(concrete, yellow, field);
    rough = mix(rough, 0.68, field);
  }
  return WalkSurface(mix(col, concrete, weight), face, normalize(mix(normal, n, weight)), rough, weight);
}
`
