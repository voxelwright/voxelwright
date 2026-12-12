// The branch that refines a real L0 asphalt hit (#1406). The voxel traversal
// still owns visibility, cuts, walls and material. The spline supplies depth
// and slope before GTAO, paint, depth testing, motion vectors and reflections.
export const ROAD_SIDE = 128
export const ROAD_WORDS = 2 + 2 * ROAD_SIDE * ROAD_SIDE

export const ROAD_SURFACE = /* wgsl */ `
@group(0) @binding(4) var<storage, read> roadField: array<f32>;
fn roadRow(i: i32) -> vec3f {
  return vec3f(roadField[i - 1], roadField[i], roadField[i + 1]);
}
// Centred quadratic basis and its derivative (core/src/road.rs).
fn roadWeight(a: f32) -> vec3f {
  return vec3f(0.5 * (0.5 - a) * (0.5 - a), 0.75 - a*a, 0.5 * (0.5 + a) * (0.5 + a));
}
fn roadD(a: f32) -> vec3f { return vec3f(a - 0.5, -2.0*a, a + 0.5); }

// Rounded bilinear survey top, reusing the same neighbourhood when the
// correction crosses a column (at most three cells from the ray hit).
fn roadOriginal(column: vec2i, grid: vec2i, a: vec3f, b: vec3f, c: vec3f) -> i32 {
  let v = vec2f(column - grid) * 0.1;
  let col = vec3f(max(-v.x, 0.0), 1.0 - abs(v.x), max(v.x, 0.0));
  let row = vec3f(max(-v.y, 0.0), 1.0 - abs(v.y), max(v.y, 0.0));
  let raw = dot(vec3f(dot(a, col), dot(b, col), dot(c, col)), row);
  return i32(floor(raw + 0.5001)) - 1;
}

// Returns t and a pair of slopes. Pack 2 x 11 bits into an exactly representable
// positive float in the otherwise unused pane slot of an opaque hit. A negative
// value tags exposed asphalt below the survey so paint never lines a pothole.
fn roadHit(rd: vec3f, t: f32, fineCell: vec3i, face: u32, kind: u32) -> vec2f {
  var out = vec2f(t, 0.0);
  // The octree and ray use finest cells. The field, grade and projection
  // limits use the survey's 10 cm cells, including at negative coordinates.
  let cell = vec3i(floor(vec3f(fineCell) / ROAD_UNIT));
  let p = (g.eye + rd * t) / ROAD_UNIT;
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let delta = anchor - vec2i(i32(roadField[0]), i32(roadField[1]));
  let uv = (vec2f(delta) + p.xz - 0.5) * 0.1;
  let ij = vec2i(floor(uv + 0.5));
  if (all(ij >= vec2i(1)) && all(ij < vec2i(${ROAD_SIDE - 1})) && face != 4u) {
    let i = 2 + ij.y * ${ROAD_SIDE} + ij.x;
    let a = roadRow(i - ${ROAD_SIDE});
    let b = roadRow(i);
    let c = roadRow(i + ${ROAD_SIDE});
    if (all(min(a, min(b, c)) > vec3f(-32000.0))) {
      // Reconstruct the ungraded column at its centre using the bake's
      // bilinear interpolation. Even a one-cell cut on the high side of a
      // rounding boundary must stay cut, regardless of the smoothed height.
      let grid = vec2i(i32(roadField[0]), i32(roadField[1])) + 10 * ij;
      let original = roadOriginal(cell.xz, grid, a, b, c);
      if (cell.y < original) {
        return vec2f(t, select(0.0, -1.0, cell.y >= original - 7));
      }
      // Only after checking the live column, use the filtered metre
      // survey for both derivatives and the surface intersection.
      let j = i + ${ROAD_SIDE * ROAD_SIDE};
      let lo = roadRow(j - ${ROAD_SIDE});
      let mid = roadRow(j);
      let hi = roadRow(j + ${ROAD_SIDE});
      let f = uv - vec2f(ij);
      let wx = roadWeight(f.x);
      let wz = roadWeight(f.y);
      let rows = vec3f(dot(lo, wx), dot(mid, wx), dot(hi, wx));
      let h = dot(rows, wz);
      let dx = roadD(f.x);
      let slope = 0.1 * vec2f(dot(vec3f(dot(lo, dx), dot(mid, dx), dot(hi, dx)), wz), dot(rows, roadD(f.y)));
      let error = h - (p.y - g.sea / ROAD_UNIT);
      // Only the narrow height interval occupied by the original wearing
      // course. No fill across empty space, retaining walls or other decks.
      // Match the solver's one-cell tolerance against the original top.
      // An extra partial cell can be the fine cap of that same column.
      let course = cell.y == original || (cell.y == original + 1 && (kind & 64u) != 0u);
      let toward = dot(slope, rd.xz) - rd.y;
      let distance = error / max(toward, 0.035);
      if (course && abs(h - f32(original + 1)) <= 1.0 && abs(error) <= 1.0 && toward > 0.035 && dot(slope,slope) < 0.26) {
        let fade = (1.0 - smoothstep(360.0, 480.0, t / ROAD_UNIT)) * smoothstep(0.035, 0.09, toward);
        let corrected = max(0.0, t - ROAD_UNIT * fade * clamp(distance, -3.0, 3.0));
        // A grazing ray can hit an intact lip then shift into a hole. Check
        // the corrected column in the live tree before writing depth or paint.
        let columnXZ = anchor + vec2i(floor((g.eye.xz + rd.xz * corrected) / ROAD_UNIT));
        if (any(columnXZ != cell.xz)) {
          let y = roadOriginal(columnXZ, grid, a, b, c);
          let live = roadKind(vec3i(columnXZ.x, y, columnXZ.y) * i32(ROAD_UNIT));
          if ((live & 15u) != 6u) { return vec2f(t, -1.0); }
        }
        let grad = vec2u(round(clamp(slope * fade * 1800.0 + 1024.0, vec2f(0.0), vec2f(2047.0))));
        out = vec2f(corrected, f32(1u + grad.x + (grad.y << 11u)));
      } else if (error > 1.0 && error < 7.5) {
        out.y = -1.0;
      }
    }
  }
  return out;
}
`
