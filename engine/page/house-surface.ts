import { WALL_AT, WALL_SIDE, WALL_WORDS } from './wall-surface.ts'

// The quarter cells of a whole building (#2580) drawn on the grid they were told in. The world holds them on its own grid,
// so on a lot that lies at any other bearing each moulding, sash and shelf is a flight of 2.5 cm steps, one to 15 cm at
// 9 degrees, and each step took its own light: upright ribs on every bay and pane. In the building's own grid every upright
// face lies on a whole quarter cell. So where the true face is follows from the middle of the cell that was met: it is the
// next whole line out from it, and no list of planes has to be searched.
//
// A step's riser is told from a real corner by the same rounding: the cell in front of a face holds a middle past that face.
// Where both of the cell's sides could be one (a cell in six), the cell behind the riser says which.
//
// The grids lie in the wall field (core/src/bay/wall_planes.rs, `grids`), before the planes, their count last: a house's own
// grid, then the slanted ones of its bays.
export const HOUSE_GRID = 12

export const HOUSE_SURFACE = /* wgsl */ `
// Whether the quarter cell \`q\` of the world holds anything.
fn quarterHeld(q: vec3i) -> bool {
  let c = (q >> vec3u(2u)) - g.level[0].cells;
  let whole = kindExactAt(c, 0u);
  if (whole == 0u) { return false; }
  if ((whole & 64u) == 0u) { return true; }
  let word = fineWord(sectorOf(c, 0u), c);
  if (word == 0u) { return true; }
  let side = select(4, 8, (word >> 31u) != 0u);
  let sub = (q & vec3i(3)) * (side / 4);
  let bit = u32(sub.x + side * (sub.z + side * sub.y));
  return ((pool[leafFineBlock(word) + (bit >> 5u)] >> (bit & 31u)) & 1u) != 0u;
}
// Which of the world's upright faces a pane cut in quarter cells looks to, met at \`t\` on a face \`n\`. One sheet set
// askew is a flight of steps, and their short sides are no mirrors set across it: it looks the way it is thin.
fn paneFace(rd: vec3f, t: f32, n: vec3f) -> vec3f {
  let p = g.eye + rd * t - n * 0.02;
  let q = vec3i(floor(vec3f(p.x, p.y - g.sea, p.z) * 4.0)) + vec3i(i32(g.fog.w), 0, i32(g.fogTint.a)) * 4;
  // (Met from over or under, where two cells of a sheet join, it is still the sheet: only its own edge looks up or down.)
  if (abs(n.y) > 0.5 && !quarterHeld(q + vec3i(0, i32(sign(n.y)), 0))) { return n; }
  var run = vec2i(0);
  for (var i = -1; i < 2; i++) {
    run.x += i32(quarterHeld(q + vec3i(2, 0, i))) + i32(quarterHeld(q + vec3i(-2, 0, i)));
    run.y += i32(quarterHeld(q + vec3i(i, 0, 2))) + i32(quarterHeld(q + vec3i(i, 0, -2)));
  }
  if (run.x == run.y && abs(n.y) < 0.5) { return n; }
  return select(vec3f(-sign(rd.x), 0.0, 0.0), vec3f(0.0, 0.0, -sign(rd.z)), run.x > run.y);
}
// As wallHit: the corrected distance, and the packed surface or 0 where the cell keeps its own face.
fn houseHit(rd: vec3f, t: f32, face: u32) -> vec2f {
  let none = vec2f(t, 0.0);
  if (face == 0u || face == 3u || face == 4u) { return none; }
  if (arrayLength(&roadField) < ${WALL_AT + WALL_WORDS}u || roadField[${WALL_AT + 2}] != ${WALL_SIDE}.0) { return none; }
  let planes = ${WALL_AT}u + u32(roadField[${WALL_AT + 3}]);
  let count = u32(roadField[planes - 1u]);
  if (count == 0u) { return none; }
  let first = planes - 1u - count * ${HOUSE_GRID}u;
  let corner = vec2i(i32(roadField[${WALL_AT}]), i32(roadField[${WALL_AT + 1}]));
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a));
  let world = g.eye + rd * t;
  let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea, world.z + f32(anchor.y - corner.y));
  let faceN = unpackFace(face);
  let quarter = vec3i(floor((p - faceN * 0.02) * 4.0));
  let middle = (vec2f(quarter.xz) + 0.5) * 0.25;
  let high = p.y - faceN.y * 0.02;
  // The house it is in, then the slanted side of a bay, if it is in one.
  var k = 0u;
  for (var i = 0u; i < count; ) {
    let at = first + i * ${HOUSE_GRID}u;
    let more = u32(roadField[at + 10u]);
    var held = 0u;
    for (var j = 0u; j <= more; j++) {
      let a = at + j * ${HOUSE_GRID}u;
      let along = vec2f(roadField[a + 2u], roadField[a + 3u]);
      let d = (middle - vec2f(roadField[a], roadField[a + 1u])) * 4.0;
      let u = dot(d, along);
      let w = d.y * along.x - d.x * along.y;
      let inside = u >= roadField[a + 4u] && u <= roadField[a + 5u] && w >= roadField[a + 6u] && w <= roadField[a + 7u]
        && high >= roadField[a + 8u] && high <= roadField[a + 9u];
      if (inside) { held = a; if (j > 0u) { break; } } else if (j == 0u) { break; }
    }
    if (held != 0u) { k = held; break; }
    i += more + 1u;
  }
  if (k == 0u) { return none; }
  let along = vec2f(roadField[k + 2u], roadField[k + 3u]);
  let across = vec2f(-along.y, along.x);
  let origin = vec2f(roadField[k], roadField[k + 1u]);
  let d = (middle - origin) * 4.0;
  let lean = vec2f(dot(faceN.xz, along), dot(faceN.xz, across));
  let along0 = abs(lean.x) >= abs(lean.y);
  // Each way of the grid with its sign turned to the face that was met.
  let toMain = select(across * sign(lean.y), along * sign(lean.x), along0);
  let toOther = select(along * sign(lean.x), across * sign(lean.y), along0);
  let otherLean = min(abs(lean.x), abs(lean.y));
  var n = toMain;
  // (Past here the trace meets whole cells, and a riser is a step of those.)
  let seen = t * g.pixel < 0.25;
  if (dot(rd.xz, toOther) < -0.015) {
    // Behind a riser, past the met face, lies the cell one in from the other way's side.
    let behind = vec3i(faceN) - select(vec3i(i32(sign(toOther.x)), 0, 0), vec3i(0, 0, i32(sign(toOther.y))), abs(faceN.x) > 0.5);
    let into = quarter + vec3i(corner.x, 0, corner.y) * 4;
    if (seen) {
      let out = dot(d, toOther);
      if (ceil(out) - out <= otherLean && quarterHeld(into + behind)) { n = toOther; }
    } else if (kindExactAt((into >> vec3u(2u)) + behind - g.level[0].cells, 0u) != 0u) { n = toOther; }
  }
  let toward = -dot(rd.xz, n);
  if (toward < 0.004) { return none; }
  let turn = u32(round(atan2(n.x, n.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  let packed = f32(1u + turn + (31u << 12u) + (63u << 17u));
  if (!seen) { return vec2f(t, packed); }
  let shift = (dot((p.xz - origin) * 4.0, n) - ceil(dot(d, n) - 0.002)) * 0.25 / toward;
  // At a glance along a face the true one may lie far ahead: the light is right there, the place is the cell's.
  return vec2f(select(t, t + shift, abs(shift) < 1.0 && t + shift > 0.05), packed);
}
`
