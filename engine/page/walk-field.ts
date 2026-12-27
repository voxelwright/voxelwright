// One CSR from bay/sidewalks.rs. Visibility has the road field bound and
// shading has marks bound. A second copy costs at most 64 KiB and avoids an
// extra storage binding on phones. All calculations stay near the camera.
export const SIDEWALK_WORDS = 16384

export const walkField = (roadAt?: number) => /* wgsl */ `
fn walkWord(i: u32) -> f32 { return ${roadAt === undefined ? 'bitcast<f32>(marks[i])' : 'roadField[i]'}; }
fn walkPair(i: u32) -> vec2f { return vec2f(walkWord(i), walkWord(i + 1u)); }
fn acrossWalk(u: vec2f) -> vec2f { return vec2f(-u.y, u.x); }
struct WalkFrame {
  axis: vec2f, station: f32, width: f32, d: f32, joint: f32,
  panel: vec2f, tangent: vec2f, drive: f32, pad: f32,
  ${roadAt === undefined ? 'warning: vec2f,' : ''}
}
fn walkAt(anchor: vec2i, p: vec2f) -> WalkFrame {
  var w: WalkFrame;
  w.axis = vec2f(1.0, 0.0);
  w.d = 100.0;
  // Drop a panel after the last possible influence of its wings, joint
  // and iron clearance. A distant record can leave the bin on a refresh.
  w.pad = 24.0 * 24.0;
  ${roadAt === undefined ? `w.warning = vec2f(100.0);
  var nearestWarning = 100.0;` : ''}
  w.joint = 9.0;
  ${roadAt === undefined ? `let base = marks[6] + 5u * marks[7];
  if (marks[2] == 0u || base + 4u > arrayLength(&marks)) { return w; }` : `let base = ${roadAt}u;
  if (base + 4u > arrayLength(&roadField)) { return w; }`}
  let side = u32(walkWord(base + 2u));
  if (side == 0u) { return w; }
  let local = vec2f(anchor - vec2i(walkPair(base))) + p;
  let bin = vec2i(floor(local / walkWord(base + 3u)));
  if (any(bin < vec2i(0)) || any(bin >= vec2i(i32(side)))) { return w; }
  let k = base + 4u + u32(bin.y) * side + u32(bin.x);
  let last = u32(walkWord(k + 1u));
  var best = 2704.0;
  var other = 10000.0;
  var offset = 0.0;
  var bend = 0.0;
  var over = 0.0;
  for (var i = u32(walkWord(k)); i < last; i++) {
    let j = base + u32(walkWord(base + i));
    let r = local - walkPair(j);
    let u = walkPair(j + 2u);
    let size = walkWord(j + 4u);
    let a = dot(r, u);
    let b = dot(r, acrossWalk(u));
    if (size == 0.0) {
      let halfSpan = walkWord(j + 6u);
      ${roadAt === undefined ? `// A shared wing can be closer to a pixel than the centre of the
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
      if (square < best) {
        if (dot(w.axis, u) < 0.82) { other = best; }
        best = square;
        w.d = b;
        w.width = walkWord(j + 6u);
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
        if (d > -1.0 && (d > w.d || best >= 2704.0)) {
          w.axis = select(u, acrossWalk(rel) / max(0.01, length(rel)), end < 0.0);
          w.station = a;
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
  if (best < 2704.0) {
    let scale = inverseSqrt(1.0 + bend * bend);
    w.axis = (w.axis - acrossWalk(w.axis) * bend) * scale;
    w.d = (w.d + offset) * scale;
    if (over > 0.0) { w.d = sign(w.d) * sqrt(best); }
    if (w.width > 0.0) { w.width += offset; }
    w.joint = clamp(0.7071 * (sqrt(other) - sqrt(best)), 0.0, 9.0);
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
