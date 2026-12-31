import { walkField, WALK_GRADE } from './walk-field.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { wasmView } from './wasm.ts'

// The branch that refines a real L0 asphalt hit (#1406). The voxel traversal
// still owns visibility, cuts, walls and material. The spline supplies depth
// and slope before GTAO, paint, depth testing, motion vectors and reflections.
export const ROAD_STRIDE = 100 // 10 m in survey cells
export const ROAD_SIDE = 128
// The lower pair is always present. Its trailing offset is zero unless
// a split-level median needs a second pair and a signed distance grid.
export const ROAD_WORDS = 3 + 2 * ROAD_SIDE * ROAD_SIDE
export const FINISH_SIDE = 320
export const ROAD_BASE_WORDS = ROAD_WORDS + 1 + FINISH_SIDE * FINISH_SIDE
export const ROAD_BUFFER_WORDS = ROAD_BASE_WORDS + 3 * ROAD_SIDE * ROAD_SIDE
/** `?smoothground=0` draws hard ground as raw 10 cm cells (for A/B and ground-surface.mjs --raw). */
export const GROUND_SURFACE_ON = new URLSearchParams(globalThis.location?.search ?? '').get('smoothground') !== '0'

type SurveyCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_road_field' | 'bay_road_field_words' | 'bay_sidewalks' | 'bay_sidewalk_words'>

// An older core can rejoin a running page. Its detail flag follows
// the filtered plane directly. The only short packets are the original
// pair, that pair with a flag, and the old full detail packet.
function roadPacket(data: Float32Array<ArrayBuffer>) {
  if (data.length > ROAD_WORDS && data.length !== ROAD_BASE_WORDS - 1) return data
  const packet = new Float32Array(Math.max(ROAD_WORDS + 1, data.length + 1))
  packet.set(data.subarray(0, ROAD_WORDS - 1))
  packet.set(data.subarray(ROAD_WORDS - 1), ROAD_WORDS)
  return packet
}

/** Publish usable heights even when relief could not fit. Only that negative
 * flag needs another try at rest. A zero flag means the street is complete. */
export function roadFieldUpdater() {
  let epoch = -1, x = 0, z = 0, memory: WebAssembly.Memory | undefined
  let due = Infinity, delay = 500
  return (core: SurveyCore, march: Pick<Marcher, 'roadField'>, eyeX: number, eyeZ: number, now: number, active: boolean) => {
    if (!core.bay_road_field || !core.bay_road_epoch) {
      // A live rollback must not render the previous core's survey.
      if (memory) march.roadField(new Float32Array(ROAD_WORDS).fill(-32768))
      memory = undefined
      return
    }
    if (!active) return
    const current = core.bay_road_epoch()
    const changed = epoch !== current || memory !== core.memory || Math.abs(eyeX - x) > ROAD_STRIDE || Math.abs(eyeZ - z) > ROAD_STRIDE
    if (!changed && now < due) return
    if (changed) delay = 500
    x = Math.floor(eyeX)
    z = Math.floor(eyeZ)
    epoch = current
    memory = core.memory
    const ptr = core.bay_road_field(x, z)
    const words = core.bay_road_field_words?.() ?? ROAD_WORDS - 1
    // Either export may grow memory. Borrow both views after the last call.
    const walk = core.bay_sidewalks?.(x, z)
    const count = core.bay_sidewalk_words?.() ?? 0
    const knots = roadPacket(wasmView(Float32Array, memory, ptr, words))
    march.roadField(knots, walk && count ? wasmView(Float32Array, memory, walk, count) : undefined)
    due = Infinity
    if (knots[ROAD_WORDS] < 0) {
      due = now + delay
      delay = Math.min(15000, delay * 2)
    }
  }
}

export const ROAD_BASIS = /* wgsl */ `
@group(0) @binding(4) var<storage, read> roadField: array<f32>;
fn roadRow(i: i32) -> vec3f {
  return vec3f(roadField[i - 1], roadField[i], roadField[i + 1]);
}
// The two roads have independent wearing surfaces right up to the
// median. Choose the layer at the centre of the actual live cell. The
// integer weights give the same decision as Pack::upper_side at a tie.
fn roadSplit(i: i32, cell: vec2i) -> vec2i {
  let upper = i32(roadField[${ROAD_WORDS - 1}]);
  if (upper < ${ROAD_WORDS - 2}) { return vec2i(0); }
  let lo = select(vec2i(0), vec2i(1), cell < vec2i(0));
  let at = i + upper + ${2 * ROAD_SIDE * ROAD_SIDE} - lo.x - lo.y * ${ROAD_SIDE};
  let f = cell + lo * 10;
  let a = (10 - f.x) * i32(roadField[at]) + f.x * i32(roadField[at+1]);
  let b = (10 - f.x) * i32(roadField[at+${ROAD_SIDE}]) + f.x * i32(roadField[at+${ROAD_SIDE+1}]);
  return vec2i(upper, (10 - f.y) * a + f.y * b);
}
fn roadKnotLayer(i: i32, cell: vec2i) -> i32 {
  let split = roadSplit(i, cell);
  return select(i, i + split.x, split.y > 0);
}
fn retainingCourse(kind: u32) -> bool {
  return (kind & 0xff1fu) == 0x0807u && roadField[${ROAD_WORDS - 1}] > 0.0;
}
// Hard ground laid by the survey: concrete (other than 0x0607 pavement), rock, sand and earth.
// Excludes rubble (16), charged (32) and polished (128); allows fine 2.5 cm grade caps (64).
fn hardGroundKind(kind: u32) -> bool {
  ${GROUND_SURFACE_ON ? `let stuff = kind & 15u;
  return (kind & 176u) == 0u
    && (stuff == 1u || stuff == 2u || stuff == 4u || (stuff == 7u && (kind & 0xff1fu) != 0x0607u));` : 'return false;'}
}
// Centred quadratic basis and its derivative (core/src/road.rs).
fn roadWeight(a: f32) -> vec3f {
  return vec3f(0.5 * (0.5 - a) * (0.5 - a), 0.75 - a*a, 0.5 * (0.5 + a) * (0.5 + a));
}
fn roadD(a: f32) -> vec3f { return vec3f(a - 0.5, -2.0*a, a + 0.5); }

// A quarter-metre grid centred on the same survey. Rust samples the same
// patch, iron and wheel-path profiles as the contact solver. The packed
// integers are exact in f32, including signed relief and water retention.
fn roadFinishSample(k: i32) -> vec2f {
  let code = i32(roadField[k]);
  return vec2f(f32((code << 24u) >> 24u), f32((code << 14u) >> 22u)) * 0.001;
}
fn roadFinishRow(k: i32, wx: vec3f, dx: vec3f) -> vec3f {
  let a = roadFinishSample(k - 1);
  let b = roadFinishSample(k);
  let c = roadFinishSample(k + 1);
  return vec3f(a * wx.x + b * wx.y + c * wx.z, dot(vec3f(a.x,b.x,c.x), dx));
}
fn roadFinish(p: vec2f, distance: f32) -> vec4f {
  if (distance >= 280.0 || arrayLength(&roadField) <= ${ROAD_WORDS}u || roadField[${ROAD_WORDS}] != ${FINISH_SIDE}.0) { return vec4f(0.0); }
  let uv = (p - vec2f(240.0)) * 0.4;
  let ij = vec2i(floor(uv + 0.5));
  if (any(ij < vec2i(1)) || any(ij >= vec2i(${FINISH_SIDE - 1}))) { return vec4f(0.0); }
  let f = uv - vec2f(ij);
  let k = ${ROAD_WORDS + 1} + ij.x + ij.y * ${FINISH_SIDE};
  let wx = roadWeight(f.x);
  let dx = roadD(f.x);
  let a = roadFinishRow(k - ${FINISH_SIDE}, wx, dx);
  let b = roadFinishRow(k, wx, dx);
  let c = roadFinishRow(k + ${FINISH_SIDE}, wx, dx);
  let wz = roadWeight(f.y);
  let value = a * wz.x + b * wz.y + c * wz.z;
  let dz = dot(vec3f(a.x,b.x,c.x),roadD(f.y));
  return vec4f(value.xy, value.z * 0.4, dz * 0.4) * (1.0 - smoothstep(200.0,280.0,distance));
}

// Rounded bilinear survey top, reusing the same neighbourhood when the
// correction crosses a column (at most three cells from the ray hit).
fn roadRaw(column: vec2i, grid: vec2i, a: vec3f, b: vec3f, c: vec3f) -> f32 {
  let v = vec2f(column - grid) * 0.1;
  let col = vec3f(max(-v.x, 0.0), 1.0 - abs(v.x), max(v.x, 0.0));
  let row = vec3f(max(-v.y, 0.0), 1.0 - abs(v.y), max(v.y, 0.0));
  return dot(vec3f(dot(a, col), dot(b, col), dot(c, col)), row);
}
fn roadOriginal(column: vec2i, grid: vec2i, a: vec3f, b: vec3f, c: vec3f) -> i32 {
  return i32(floor(roadRaw(column, grid, a, b, c) + 0.5001)) - 1;
}
// The same for a column up to two knots from knot \`i\`, which lies at \`grid\`.
fn roadOriginalFar(column: vec2i, grid: vec2i, i: i32) -> i32 {
  let v = vec2f(column - grid) * 0.1;
  let q = vec2i(floor(v));
  let f = v - vec2f(q);
  let j = i + q.y * ${ROAD_SIDE} + q.x;
  let low = mix(roadField[j], roadField[j + 1], f.x);
  let high = mix(roadField[j + ${ROAD_SIDE}], roadField[j + ${ROAD_SIDE + 1}], f.x);
  return i32(floor(mix(low, high, f.y) + 0.5001)) - 1;
}

fn roadGrade(i: i32, f: vec2f) -> vec3f {
  let j = i + ${ROAD_SIDE * ROAD_SIDE};
  let lo = roadRow(j - ${ROAD_SIDE});
  let mid = roadRow(j);
  let hi = roadRow(j + ${ROAD_SIDE});
  let wx = roadWeight(f.x);
  let wz = roadWeight(f.y);
  let rows = vec3f(dot(lo, wx), dot(mid, wx), dot(hi, wx));
  let h = dot(rows, wz);
  let dx = roadD(f.x);
  let grade = 0.1 * vec2f(dot(vec3f(dot(lo, dx), dot(mid, dx), dot(hi, dx)), wz), dot(rows, roadD(f.y)));
  return vec3f(h, grade);
}
`

/**
 * Which side of a cut kerb a point is on, from the 1.25 cm (or 2.5 cm) cells in its column. 0 where no kerb is cut at this height
 * (a whole cell, or a graded slab, which is the same all over a layer), 1 the road's side, 2 the pavement's.
 */
export const roadCutWgsl = (bricks: boolean) => /* wgsl */ `
fn roadCut(column: vec2i, f: vec2f, y: f32) -> u32 {
  ${bricks ? `let c = vec3i(column.x, i32(floor(y)), column.y) * i32(ROAD_UNIT) - g.level[0].cells;
  let word = fineWord(sectorOf(c, 0u), c);
  if (word == 0u) { return 0u; }
  let at = leafFineBlock(word);
  let q = vec3f(f.x, fract(y), f.y);
  // A cut that is alike in twos each way is written 4 cells a side.
  if ((word >> 31u) == 0u) {
    let s = min(vec3u(q * 4.0), vec3u(3u));
    let slice = (pool[at + (s.y >> 1u)] >> (16u * (s.y & 1u))) & 0xffffu;
    if (slice == 0u || slice == 0xffffu) { return 0u; }
    return 1u + ((slice >> (s.x + 4u * s.z)) & 1u);
  }
  let s = min(vec3u(q * 8.0), vec3u(7u));
  let layer = vec2u(pool[at + 2u * s.y], pool[at + 2u * s.y + 1u]);
  if (all(layer == vec2u(0u)) || all(layer == vec2u(0xffffffffu))) { return 0u; }
  return 1u + ((layer[s.z >> 2u] >> (s.x + 8u * (s.z & 3u))) & 1u);` : 'return 0u;'}
}
`

export const ROAD_SURFACE = ROAD_BASIS + /* wgsl */ `
const WALK_BASE = ${ROAD_BUFFER_WORDS}u;
` + walkField('roadField') + WALK_GRADE + /* wgsl */ `
// Same continuous overshoot bound and derivative as road::limit_walk.
// The rounded live column validates the material. Its height never
// decides where the spline must snap back to the survey.
fn walkGrade(s: vec3f, f: vec2f, a: vec3f, b: vec3f, c: vec3f) -> vec3f {
  let low = select(b, a, f.y < 0.0);
  let high = select(c, b, f.y < 0.0);
  let l = select(low.yz, low.xy, f.x < 0.0);
  let r = select(high.yz, high.xy, f.x < 0.0);
  let uv = fract(f);
  let row = mix(l, r, uv.y);
  let base = mix(row.x, row.y, uv.x);
  let error = s.x - base;
  if (abs(error) <= 0.65) { return s; }
  let t = min(1.0, (abs(error) - 0.65) / 0.6);
  let grad = vec2f(row.y - row.x, mix(r.x - l.x, r.y - l.y, uv.x));
  return vec3f(base + sign(error) * (0.65 + t * (0.6 - 0.3 * t)), mix(s.yz, 0.1 * grad, t));
}

// Retag a mixed cell only when both live neighbours confirm the edge.
// Keep the original carrying cell for edits, lighting and secondary rays.
var<private> edgeKind: u32;
var<private> edgeCell: vec3i;
// Bit 28 of the opaque surface word only selects candidates. The
// material pass tests the fitted position and protects all markings.
var<private> nearGutter: bool;
// Whether the last roadHit refined a retaining coping or surveyed hard ground.
var<private> hitCoping: bool;
var<private> hitGround: bool;
fn curbReveal(outward: vec2f, depth: f32) -> f32 {
  let axis = outward / max(dot(abs(outward), vec2f(1.0)), 0.001);
  let code = u32(round((axis.x + 1.0) * 1023.5)) | select(0u, 2048u, axis.y < 0.0);
  return -1024.0 - f32(code + (u32(round(255.0 * clamp(depth, 0.0, 1.0))) << 12u));
}
fn roadSlope(slope: vec2f) -> f32 {
  let grad = vec2u(round(clamp(slope * 1800.0 + 1024.0, vec2f(0.0), vec2f(2047.0))));
  return f32(1u + grad.x + (grad.y << 11u));
}

// A negative tag, in bands of eight. Keep the signed projection (at most
// three cells) and the depth below the lip in 1/64ths of the rise for the
// shaded gutter line.
fn roadLip(error: f32, shift: f32) -> f32 {
  return -8.0 * (1.0 + round(64.0 * clamp(error, 0.0, 1.0))) + shift;
}
// Whether a ray met this cell through the side it turns to the road. Where a
// kerb's line runs along that side nothing is cut, and only the column before
// it tells a kerb from a hole. Where that road is dug out, it is a hole.
fn roadBeside(cell: vec3i, before: vec2i, grid: vec2i, a: vec3f, b: vec3f, c: vec3f) -> bool {
  if (all(before == cell.xz)) { return false; }
  let kind = roadKind(vec3i(before.x, roadOriginal(before, grid, a, b, c), before.y) * i32(ROAD_UNIT));
  if ((kind & 15u) == 6u || (kind & 79u) == 71u) { return true; }
  return (roadKind(vec3i(before.x, cell.y, before.y) * i32(ROAD_UNIT)) & 79u) == 71u;
}
// Returns t, a pair of slopes and a local bias for pooling. Pack 2 x 11 bits into an exactly representable
// positive float in the otherwise unused pane slot of an opaque hit. A negative
// value tags exposed asphalt below the survey so paint never lines a pothole.
fn roadHit(rd: vec3f, t: f32, fineCell: vec3i, face: u32, kind: u32) -> vec3f {
  edgeKind = 0u;
  nearGutter = false;
  hitCoping = false;
  hitGround = false;
  var out = vec3f(t, 0.0, 0.0);
  // The octree and ray use finest cells. The field, grade and projection
  // limits use the survey's 10 cm cells, including at negative coordinates.
  let cell = vec3i(floor(vec3f(fineCell) / ROAD_UNIT));
  let p = (g.eye + rd * t) / ROAD_UNIT;
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let delta = anchor - vec2i(i32(roadField[0]), i32(roadField[1]));
  let uv = (vec2f(delta) + p.xz - 0.5) * 0.1;
  let ij = vec2i(floor(uv + 0.5));
  if (all(ij >= vec2i(1)) && all(ij < vec2i(${ROAD_SIDE - 1})) && face != 4u) {
    let stuff = kind & 15u;
    let asphalt = stuff == 6u;
    var coping = retainingCourse(kind);
    let plainWalk = (kind & 0xff1fu) == 0x0607u;
    let k = 2 + ij.y * ${ROAD_SIDE} + ij.x;
    // Fast 1-float vertical reject for concrete building walls above ground when no split-level median is present.
    if (!asphalt && !plainWalk && !coping) {
      if (!hardGroundKind(kind)) { return out; }
      if (roadField[${ROAD_WORDS - 1}] <= 0.0) {
        let nearH = roadField[k];
        if (nearH < -32000.0 || abs(f32(cell.y) - nearH) > 4.0) { return out; }
      }
    }
    let grid = vec2i(i32(roadField[0]), i32(roadField[1])) + 10 * ij;
    let split = roadSplit(k, cell.xz - grid);
    // A cut crossed by the face can have its centre on the lower
    // street. The coping itself always belongs to the upper plane.
    if (coping && (split.y < -5000 || split.y > 9280)) {
      coping = false;
    }
    var i = select(k, k + split.x, split.y > 0 || coping);
    var a = roadRow(i - ${ROAD_SIDE});
    var b = roadRow(i);
    var c = roadRow(i + ${ROAD_SIDE});
    if (coping) {
      // Like Pack::coping, test the height difference at the signed
      // column, including where a wall tapers out between metre knots.
      let ka = roadRow(k - ${ROAD_SIDE});
      let kb = roadRow(k);
      let kc = roadRow(k + ${ROAD_SIDE});
      let riseAtCut = roadRaw(cell.xz, grid, a - ka, b - kb, c - kc);
      if (riseAtCut <= 1.5) {
        if (split.y <= 0) { i = k; a = ka; b = kb; c = kc; }
        coping = false;
      }
    }
    let walk = plainWalk || coping;
    let ground = !asphalt && !walk;
    if (ground && !hardGroundKind(kind)) { return out; }
    if (all(min(a, min(b, c)) > vec3f(-32000.0))) {
      if (ground) {
        let rawHere = roadRaw(cell.xz, grid, a, b, c);
        let original = i32(floor(rawHere + 0.5001)) - 1;
        let fine = (kind & 64u) != 0u;
        let topRel = p.y - g.sea / ROAD_UNIT;
        // Accept only the surveyed ground course (or a 2.5 cm grade cap sitting within 3.5 cm of rawHere,
        // never a raised bench/cut lip at original + 1).
        let course = cell.y == original || (cell.y == original + 1 && fine && topRel - rawHere <= 0.35);
        // Ground that comes up to a walk beside it (\`verge\` in the core) goes up by 2.5 cm at a time, over the course. It is
        // drawn where it lies and lit as the slope it is: by the risers' own light it was a band of dark dashes.
        var verge = false;
        if (!course && cell.y == original + 1 && topRel - rawHere <= 1.3) {
          let before = anchor + vec2i(floor(p.xz - rd.xz * 0.02));
          let beside = roadKind(vec3i(before.x, cell.y, before.y) * i32(ROAD_UNIT));
          verge = face == 3u || (fine && topRel - rawHere <= 0.6) || ((beside & 64u) != 0u && hardGroundKind(beside));
        }
        if (course || verge) {
          var openTop = true;
          if (face != 3u || fine) {
            let above = roadKind(vec3i(cell.x, cell.y + 1, cell.z) * i32(ROAD_UNIT));
            if (above != 0u) {
              openTop = cell.y == original && (above & 64u) != 0u && hardGroundKind(above)
                && roadKind(vec3i(cell.x, cell.y + 2, cell.z) * i32(ROAD_UNIT)) == 0u;
            }
          }
          if (openTop) {
            let f = uv - vec2f(ij);
            let surface = walkGrade(roadGrade(i, f), f, a, b, c);
            let h = surface.x;
            let slope = surface.yz;
            let error = h - topRel;
            let toward = dot(slope, rd.xz) - rd.y;
            let g2 = dot(slope, slope);
            if (verge) {
              if (toward > 0.035 && g2 < select(0.01, 0.26, fine)) {
                hitGround = true;
                out = vec3f(t, roadSlope(slope), 0.0);
              }
            } else if (abs(h - f32(original + 1)) <= 1.0 && abs(error) <= 1.5 && toward > 0.035 && g2 < 0.26) {
              // Leave 20 cm (2-cell) stair flights alone: on any slope > 10%, a whole-cell
              // concrete/stone tread has a sibling step standing 1 whole cell above the survey.
              var stair = false;
              if (!fine && (stuff == 7u || stuff == 2u) && g2 > 0.01) {
                let frac = rawHere - f32(original + 1);
                let delta = select(1.25 - frac, -0.75 - frac, frac < 0.0);
                var stepXZ = vec2i(round(delta * slope / g2));
                let overshoot = dot(slope, vec2f(stepXZ)) - delta;
                if (abs(overshoot) > 0.24) {
                  let axisStep = select(vec2i(0, i32(sign(slope.y))), vec2i(i32(sign(slope.x)), 0), abs(slope.x) >= abs(slope.y));
                  stepXZ -= axisStep * i32(sign(overshoot));
                }
                if (all(abs(stepXZ) <= vec2i(10))) {
                  let probeXZ = cell.xz + stepXZ;
                  // (By the survey there, not by going on up this grade: at the end of a ramp a metre long that put the
                  // whole cells beside it a step over the ground, and squares of it stayed as they were.)
                  let probeY = roadOriginalFar(probeXZ, grid, i);
                  if (roadKind(vec3i(probeXZ.x, probeY + 1, probeXZ.y) * i32(ROAD_UNIT)) == kind) {
                    stair = roadKind(vec3i(probeXZ.x, probeY + 2, probeXZ.y) * i32(ROAD_UNIT)) == 0u;
                  }
                }
              }
              if (!stair) {
                let fade = (1.0 - smoothstep(360.0, 480.0, t / ROAD_UNIT)) * smoothstep(0.035, 0.09, toward);
                let distance = error / max(toward, 0.035);
                var corrected = max(0.0, t - ROAD_UNIT * fade * clamp(distance, -3.0, 3.0));
                let atXZ = (g.eye.xz + rd.xz * corrected) / ROAD_UNIT;
                let columnXZ = anchor + vec2i(floor(atXZ));
                var ok = true;
                if (any(columnXZ != cell.xz)) {
                  let y = roadOriginal(columnXZ, grid, a, b, c);
                  let live = roadKind(vec3i(columnXZ.x, y, columnXZ.y) * i32(ROAD_UNIT));
                  if (live == 0u) {
                    ok = false;
                  } else if (!hardGroundKind(live) && (live & 15u) != 6u) {
                    // Do not slide under a sidewalk slab, kerb or wall's foot.
                    corrected = t;
                  } else {
                    let over = roadKind(vec3i(columnXZ.x, y + 1, columnXZ.y) * i32(ROAD_UNIT));
                    if (over != 0u && !((over & 64u) != 0u && (hardGroundKind(over) || (over & 15u) == 6u))) {
                      corrected = t;
                    }
                  }
                }
                if (ok) {
                  hitGround = true;
                  out = vec3f(corrected, roadSlope(slope * fade), 0.0);
                }
              }
            }
          }
        }
        return out;
      }
      // Reconstruct the ungraded column at its centre using the bake's
      // bilinear interpolation. Even a one-cell cut on the high side of a
      // rounding boundary must stay cut, regardless of the smoothed height.
      let w = walkAt(anchor, p.xz);
      nearGutter = w.d > -8.0 && w.d < 4.0;
      let ramp = select(walkRise(w, vec2f(0.0)), vec3f(1.0, 0.0, 0.0), coping);
      let centre = vec2f(cell.xz - anchor) + 0.5 - p.xz;
      let rise = select(0.0, select(walkRise(w, centre).x, 1.0, coping), walk);
      let original = i32(floor(roadRaw(cell.xz, grid, a, b, c) + rise + 0.5001)) - 1;
      // The core cuts a surveyed kerb at 1.25 cm. Its face can start a layer
      // under the pavement's own cell, where only a cut kerb is finer.
      let cut = walk && (kind & 64u) != 0u;
      let before = anchor + vec2i(floor(p.xz - rd.xz * 0.02));
      let foot = walk && cell.y == original - 1 && (cut || roadBeside(cell, before, grid, a, b, c));
      if (coping && cell.y < original) { return out; }
      if (cell.y < original && !foot) {
        return vec3f(t, select(0.0, select(f32(cell.y - original), -1.0, walk), cell.y >= original - 7), 0.0);
      }
      // Only after checking the live column, use the filtered metre
      // survey for both derivatives and the surface intersection.
      let f = uv - vec2f(ij);
      var surface = roadGrade(i, f);
      if (walk) { surface = walkGrade(surface, f, a, b, c); }
      let h = surface.x + select(0.0, ramp.x, walk);
      let grade = surface.yz + select(vec2f(0.0), ramp.yz, walk);
      var detail = vec4f(0.0);
      if (!walk) { detail = roadFinish(vec2f(delta) + p.xz, t / ROAD_UNIT); }
      let slope = grade + detail.zw;
      let error = h + detail.x - (p.y - g.sea / ROAD_UNIT);
      // Only the narrow height interval occupied by the original wearing
      // course. No fill across empty space, retaining walls or other decks.
      // Walks already limit the fit against the continuous survey.
      // An extra partial cell can be the fine cap of that same column.
      let course = cell.y == original || (cell.y == original + 1 && (kind & 64u) != 0u);
      if (coping && (!course || abs(error) > 0.8)) { return out; }
      let toward = dot(slope, rd.xz) - rd.y;
      let distance = error / max(toward, 0.035);
      // Solve the three faces together. A ray reaching a diagonal lip
      // can meet either material in the 1.25 cm coverage mask, or the
      // lower layer of a graded column. Use the first valid intersection,
      // checking both live supports so edits and missing tiles stay open.
      if (!coping && (course || foot) && abs(w.d) < 2.5 && t < 420.0 * ROAD_UNIT && abs(error) < 1.8) {
        let inward = acrossWalk(w.axis);
        let speed = dot(rd.xz, inward);
        let approach = dot(surface.yz, rd.xz) - rd.y;
        let rel = p.y - g.sea / ROAD_UNIT - surface.x;
        let topT = (rel - ramp.x) / max(0.012, approach + dot(ramp.yz, rd.xz));
        let lowT = rel / max(0.012, approach);
        let topSide = w.d + speed * topT;
        let lowSide = w.d + speed * lowT;
        let wallT = -w.d / max(0.001, speed);
        let below = ramp.x - rel + (approach + dot(ramp.yz, rd.xz)) * wallT;
        let wall = speed > 0.001 && below >= 0.0 && rel - approach * wallT >= 0.0;
        let onTop = topSide >= 0.0 && approach + dot(ramp.yz, rd.xz) > 0.012;
        let sideT = select(select(lowT, topT, onTop), wallT, wall);
        if ((wall || onTop || (lowSide <= 0.0 && approach > 0.012)) && abs(sideT) < 4.0) {
          let path = rd.xz * sideT;
          let edge = p.xz + path - inward * (w.d + speed * sideT);
          let low = anchor + vec2i(floor(edge - inward * 0.92));
          let high = anchor + vec2i(floor(edge + inward * 0.92));
          let lift = walkRise(w, vec2f(high - anchor) + 0.5 - p.xz).x;
          let yl = roadOriginal(low, grid, a, b, c);
          let yh = i32(floor(roadRaw(high, grid, a, b, c) + lift + 0.5001)) - 1;
          let lowCell = vec3i(low.x, yl, low.y) * i32(ROAD_UNIT);
          let highCell = vec3i(high.x, yh, high.y) * i32(ROAD_UNIT);
          let lo = roadKind(lowCell);
          let hi = roadKind(highCell);
          if ((lo & 31u) == 6u && (hi & 0xff1fu) == 0x0607u) {
            let paved = onTop || wall;
            if (paved != walk) {
              edgeKind = select(lo, hi, paved);
              edgeCell = select(lowCell, highCell, paved);
            }
            let depth = max(0.0, t + ROAD_UNIT * sideT);
            if (wall) { return vec3f(depth, curbReveal(-inward, below), 0.0); }
            return vec3f(depth, roadSlope(surface.yz + select(vec2f(0.0), ramp.yz, onTop)), 0.0);
          }
        }
      }
      if (toward > 0.035 && (foot || (walk && error > 1.0 && error < 1.5 && (cut || roadBeside(cell, before, grid, a, b, c))))) {
        return vec3f(t, roadLip(error, -clamp(distance, -3.0, 3.0)), 0.0);
      }
      let fits = select(abs(h - f32(original + 1)) <= 1.0 && abs(error - detail.x) <= 1.0,
                        abs(error) <= 2.0, walk);
      if (course && fits && toward > 0.035 && dot(slope,slope) < 0.26) {
        let fade = (1.0 - smoothstep(360.0, 480.0, t / ROAD_UNIT)) * smoothstep(0.035, 0.09, toward);
        var corrected = max(0.0, t - ROAD_UNIT * fade * clamp(distance, -3.0, 3.0));
        // A grazing ray can hit an intact lip then shift into a hole. Check
        // the corrected column in the live tree before writing depth or paint.
        let atXZ = (g.eye.xz + rd.xz * corrected) / ROAD_UNIT;
        let columnXZ = anchor + vec2i(floor(atXZ));
        // Half way up the kerb the cut itself says which side this is. A
        // whole 10 cm column cannot: it left a tooth at every grid step.
        let side = roadCut(columnXZ, fract(atXZ), surface.x + 0.5);
        if (walk && side == 1u) { return vec3f(t, roadLip(error, (corrected - t) / ROAD_UNIT), 0.0); }
        if (!walk && side == 2u) { corrected = t; }
        if (side == 0u && any(columnXZ != cell.xz)) {
          let lift = select(0.0, walkRise(w, vec2f(columnXZ - anchor) + 0.5 - p.xz).x, walk);
          let y = i32(floor(roadRaw(columnXZ, grid, a, b, c) + lift + 0.5001)) - 1;
          let live = roadKind(vec3i(columnXZ.x, y, columnXZ.y) * i32(ROAD_UNIT));
          if (walk && (live & 0xff1fu) != 0x0607u && !(split.x > 0 && retainingCourse(live) && abs(split.y) < 26000)) {
            // A hit on the curb face projects over the carriageway. Its
            // grade still locates the lip, but the rise must stay vertical.
            let below = roadKind(vec3i(columnXZ.x, y - 1, columnXZ.y) * i32(ROAD_UNIT));
            return vec3f(t, select(-1.0, roadLip(error, (corrected - t) / ROAD_UNIT), (below & 15u) == 6u), 0.0);
          }
          if (!walk && (live & 15u) != 6u) {
            // Asphalt that would slide under the pavement or adjacent hard ground stays where it is.
            if ((live & 0xff1fu) != 0x0607u && !hardGroundKind(live)) { return vec3f(t, -1.0, 0.0); }
            corrected = t;
          }
        }
        let grade2 = dot(grade,grade);
        let retention = detail.y - 0.24 * grade2 / (0.0036 + grade2);
        hitCoping = coping;
        out = vec3f(corrected, roadSlope(slope * fade), select(retention * fade, 0.0, walk));
      } else if (error > 1.0 && error < 7.5) {
        out.y = -1.0;
      }
    }
  }
  return out;
}
`
