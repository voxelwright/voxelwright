// One CSR from bay/sidewalks.rs. Visibility has the road field bound and
// shading has marks bound. A second copy costs at most 64 KiB and avoids an
// extra storage binding on phones. All calculations stay near the camera.
export const SIDEWALK_WORDS = 16384

export const walkField = (source: 'marks' | 'roadField') => /* wgsl */ `
fn walkWord(i: u32) -> f32 { return ${source === 'marks' ? 'bitcast<f32>(marks[i])' : 'roadField[i]'}; }
fn walkPair(i: u32) -> vec2f { return vec2f(walkWord(i), walkWord(i + 1u)); }
fn acrossWalk(u: vec2f) -> vec2f { return vec2f(-u.y, u.x); }
struct WalkFrame {
  axis: vec2f, station: f32, width: f32, d: f32, joint: f32,
  panel: vec2f, tangent: vec2f, drive: f32, pad: f32,
  ${source === 'marks' ? 'warning: vec2f, course: vec2f, iron: vec3f,' : ''}
}
${source === 'marks' ? `// Tangents meet at the curb. A row inset d meets the same bisector
// d*tan(turn/2) earlier. They share a station there. Ease that correction
// out over one flag, with its derivative for the projected pixel and tool.
// Only consecutive edges of the same run can move each other's joints.
fn walkJoinEnd(first: u32, end: u32, j: u32, next: bool, origin: vec2f, u: vec2f, span: f32, start: f32, width: f32, d: f32, distK: f32) -> vec2f {
  if (distK > d + 16.0) { return vec2f(0.0); }
  let h = select(j - 7u, j + 7u, next);
  if (h < first || h >= end) { return vec2f(0.0); }
  let size = walkWord(h + 4u);
  if (size <= 0.0) { return vec2f(0.0); }
  let v = walkPair(h + 2u);
  let gap = walkPair(h) - origin + select(v * size, -u * span, next);
  let step = walkWord(h + 5u) - start + select(size, -span, next);
  if (dot(gap, gap) > 0.0001 || abs(step) > 0.01) { return vec2f(0.0); }
  let turn = select(-1.0, 1.0, next) * dot(acrossWalk(u), v);
  let halfTurn = turn / max(0.01, 1.0 + dot(u, v));
  // A change of course width ends both grids on one tooled joint.
  return vec2f(clamp(halfTurn, 0.0, 1.0), select(0.0, 1.0, width != walkWord(h + 6u)));
}
fn walkJoin(first: u32, end: u32, j: u32, a: f32, d: f32) -> vec4f {
  let u = walkPair(j + 2u);
  let span = walkWord(j + 4u);
  let start = walkWord(j + 5u);
  let dist = vec2f(a, span - a);
  if (d <= 0.0 || min(dist.x, dist.y) > d + 16.0) { return vec4f(0.0, 1.0, 0.0, 9.0); }
  let origin = walkPair(j);
  let width = walkWord(j + 6u);
  let e0 = walkJoinEnd(first, end, j, false, origin, u, span, start, width, d, dist.x);
  let e1 = walkJoinEnd(first, end, j, true, origin, u, span, start, width, d, dist.y);
  let inset = vec2f(e0.x, e1.x);
  let terminate = vec2f(e0.y, e1.y);
  let cut = d * inset;
  let run = span - cut.x - cut.y;
  let reach = clamp(run, 0.05, 16.0);
  let t = clamp((dist - cut) / reach, vec2f(0.0), vec2f(1.0));
  let f = (1.0 - t) * (1.0 - t) * (1.0 + 2.0 * t);
  let slope = 6.0 * t * (1.0 - t) / reach;
  let dr = select(0.0, -inset.x - inset.y, run > 0.05 && run < 16.0);
  let signAtEnd = vec2f(-1.0, 1.0);
  let shift = dot(signAtEnd * cut, f);
  let across = dot(signAtEnd, inset * f + cut * slope * (inset + t * dr));
  let seam = mix(vec2f(9.0), abs(dist - cut) * inverseSqrt(1.0 + inset * inset), terminate);
  return vec4f(shift, 1.0 + dot(cut, slope), across, min(seam.x, seam.y));
}
` : ''}
fn walkAt(anchor: vec2i, p: vec2f) -> WalkFrame {
  var w: WalkFrame;
  w.axis = vec2f(1.0, 0.0);
  w.d = 200.0;
  // Drop a panel after the last possible influence of its wings, joint
  // and iron clearance. A distant record can leave the bin on a refresh.
  w.pad = 24.0 * 24.0;
  ${source === 'marks' ? `w.warning = vec2f(100.0);
  var nearestWarning = 100.0;` : ''}
  w.joint = 9.0;
  ${source === 'marks' ? `let base = marks[6] + 5u * marks[7];
  if (marks[2] == 0u || base + 4u > arrayLength(&marks)) { return w; }` : `let base = WALK_BASE;
  if (base + 4u > arrayLength(&roadField)) { return w; }`}
  let side = u32(walkWord(base + 2u));
  if (side == 0u) { return w; }
  let local = vec2f(anchor - vec2i(walkPair(base))) + p;
  let bin = vec2i(floor(local / walkWord(base + 3u)));
  if (any(bin < vec2i(0)) || any(bin >= vec2i(i32(side)))) { return w; }
  let k = base + 4u + u32(bin.y) * side + u32(bin.x);
  let last = u32(walkWord(k + 1u));
  let empty = 200.0 * 200.0;
  var best = empty;
  var other = empty;
  var offset = 0.0;
  var bend = 0.0;
  var over = 0.0;
  ${source === 'marks' ? `var chosen = 0u;
  var along = 0.0;
  w.course = vec2f(1.0, 0.0);` : ''}
  for (var i = u32(walkWord(k)); i < last; i++) {
    let j = base + u32(walkWord(base + i));
    let r = local - walkPair(j);
    let u = walkPair(j + 2u);
    let size = walkWord(j + 4u);
    let a = dot(r, u);
    let b = dot(r, acrossWalk(u));
    if (size == 0.0) {
      let halfSpan = walkWord(j + 6u);
      if (halfSpan < -1.0) {
        ${source === 'marks' ? 'if (dot(r, r) < 49.0) { w.iron = vec3f(a, b, -halfSpan); }' : ''}
        continue;
      }
      ${source === 'marks' ? `// A shared wing can be closer to a pixel than the centre of the
      // supporting ramp. Never use that wing to clip an intact warning tile.
      let edge = max(abs(a) - 7.35, abs(b - 6.7) - 3.25);
      if (halfSpan == 0.0 && edge < nearestWarning) {
        w.warning = vec2f(a, b);
        nearestWarning = edge;
      }` : ''}
      let delta = max(abs(vec2f(a, b)) - vec2f(max(8.0, halfSpan), 3.0), vec2f(0.0));
      let pad = dot(delta, delta);
      if (pad < w.pad) {
        w.panel = vec2f(a, b);
        w.tangent = u;
        w.drive = halfSpan;
        w.pad = pad;
      }
    } else if (size > 0.0) {
      let excess = max(max(-a, a - size), 0.0);
      let square = b * b + excess * excess;
      // Use the same support as sidewalks.rs::bins, independent of
      // whether the surrounding bin happens to contain another edge.
      let width = walkWord(j + 6u);
      let reach = clamp(width, 50.0, 122.0) + 12.0;
      if (square >= reach * reach) { continue; }
      if (square < best) {
        if (best < empty && dot(w.axis, u) < 0.82) { other = best; }
        ${source === 'marks' ? 'chosen = j; along = a;' : ''}
        best = square;
        w.d = b;
        w.width = width;
        w.axis = u;
        // At an outside corner, clamp to the common vertex. Extending
        // both lines past it repeats the last slab on every little facet.
        w.station = walkWord(j + 5u) + clamp(a, 0.0, size);
        over = excess;
      } else if (dot(w.axis, u) < 0.82) { other = min(other, square); }
    } else {
      // Returns follow their parent edges in the packet. The derivative
      // turns the face and the pixel footprint through a flared curb.
      let blend = walkWord(j + 5u);
      let by = walkWord(j + 6u);
      let end = min(a, -size - a);
      if (blend > 0.0 && end > 0.0 && abs(b - w.d) <= 0.25) {
        let f = min(1.0, end / blend);
        let shift = by * f * f * (3.0 - 2.0 * f);
        if (shift > offset) {
          offset = shift;
          bend = by * (6.0 / blend) * f * (1.0 - f) * sign(-size - 2.0 * a);
        }
      } else if (blend == 0.0) {
        let rel = r - u * clamp(a, 0.0, -size);
        let d = by - length(rel);
        if (d > -1.0 && (d > w.d || best >= empty)) {
          w.axis = select(u, acrossWalk(rel) / max(0.01, length(rel)), end < 0.0);
          w.station = a;
          ${source === 'marks' ? 'chosen = 0u;' : ''}
          w.width = by;
          w.d = d;
          best = d * d;
          over = 0.0;
          offset = 0.0;
          bend = 0.0;
        }
      }
    }
  }
  if (best < empty) {
    ${source === 'marks' ? `if (chosen != 0u && over == 0.0 && w.d > 0.0) {
      let join = walkJoin(base + 5u + side * side, base + u32(walkWord(base + 4u)), chosen, along, w.d);
      w.station = walkWord(chosen + 5u) + clamp(along + join.x, 0.0, walkWord(chosen + 4u));
      w.course = join.yz;
      w.joint = join.w;
    }` : ''}
    let scale = inverseSqrt(1.0 + bend * bend);
    w.axis = (w.axis - acrossWalk(w.axis) * bend) * scale;
    w.d = (w.d + offset) * scale;
    if (over > 0.0) { w.d = sign(w.d) * sqrt(best); }
    if (w.width > 0.0) { w.width += offset; }
    w.joint = clamp(0.7071 * (sqrt(other) - sqrt(best)), 0.0, w.joint);
  }
  return w;
}
`

// bay/landings.rs uses a flush toe, a 1.6 m rise and two rounded wings.
// A second evaluation at the column centre identifies the original voxel.
export const WALK_GRADE = /* wgsl */ `
fn walkRise(w: WalkFrame, delta: vec2f) -> vec3f {
  if (w.pad >= 324.0) { return vec3f(1.0, 0.0, 0.0); }
  let u = w.tangent;
  let v = acrossWalk(u);
  let p = w.panel + vec2f(dot(delta, u), dot(delta, v));
  let q = sign(p) * max(abs(p) - vec2f(max(8.0, w.drive), 3.0), vec2f(0.0));
  let r = length(q);
  let slope = select((q.x * u + q.y * v) / max(0.01, 16.0 * r), vec2f(0.0), r >= 16.0);
  return vec3f(min(1.0, r / 16.0), slope);
}
`
