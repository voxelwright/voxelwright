import { WALL_AT, WALL_BIN, WALL_PLANE, WALL_SIDE, WALL_SLOTS, WALL_WORDS } from './wall-surface.ts'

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
// Whether a quarter of a cell of level \`L\` holds anything. \`q\` counts quarters from the corner of the level's box.
fn quarterIn(q: vec3i, L: u32) -> bool {
  let c = q >> vec3u(2u);
  let whole = kindExactAt(c, L);
  if (whole == 0u) { return false; }
  if ((whole & 64u) == 0u) { return true; }
  let word = fineWord(sectorOf(c, L), c);
  if (word == 0u) { return true; }
  let side = select(4, 8, (word >> 31u) != 0u);
  let sub = (q & vec3i(3)) * (side / 4);
  let bit = u32(sub.x + side * (sub.z + side * sub.y));
  return ((pool[leafFineBlock(word) + (bit >> 5u)] >> (bit & 31u)) & 1u) != 0u;
}
fn quarterHeld(q: vec3i) -> bool { return quarterIn(q - g.level[0].cells * 4, 0u); }
// What it holds, 0 for air.
fn quarterKind(q: vec3i, L: u32) -> u32 {
  let c = q >> vec3u(2u);
  let whole = kindExactAt(c, L);
  if ((whole & 64u) == 0u) { return whole; }
  let word = fineWord(sectorOf(c, L), c);
  if (word == 0u) { return whole; }
  let block = leafFineBlock(word);
  let side = select(4, 8, (word >> 31u) != 0u);
  let sub = (q & vec3i(3)) * (side / 4);
  let bit = u32(sub.x + side * (sub.z + side * sub.y));
  let held = pool[block + (bit >> 5u)];
  if (((held >> (bit & 31u)) & 1u) == 0u) { return 0u; }
  let kinds = block + (u32(side * side * side) >> 5u);
  let one = pool[kinds];
  if ((one & UNIFORM) != 0u) { return (one & 0xffffu) | 64u; }
  var i = countOneBits(held & ((1u << (bit & 31u)) - 1u));
  for (var w = 0u; w < (bit >> 5u); w++) { i += countOneBits(pool[block + w]); }
  return ((pool[kinds + 1u + (i >> 1u)] >> (16u * (i & 1u))) & 0xffffu) | 64u;
}
// Where a ray is through a pane cut in quarter cells, which leaves the first of them at \`leave\`. At a slant a sheet set
// askew is ten cells of glass one behind the other with air at its steps. As a walk each they ran out of panes to look
// through, and the last one was drawn as a mirror: a dash of sky on the room behind.
fn paneOut(rd: vec3f, leave: f32, L: u32) -> f32 {
  let by = g.level[L].scale * 4.0;
  let q0 = (g.eye - g.level[L].boxMin) * by;
  let ahead = max(sign(rd), vec3f(0.0));
  let k = 1.0 / (rd * by);
  var at = leave;
  var out = leave;
  var air = 0;
  for (var i = 0; i < 20; i++) {
    let q = floor(q0 + rd * (at * by));
    let kind = quarterKind(vec3i(q), L);
    let side = (q + ahead - q0) * k;
    at = max(min(side.x, min(side.y, side.z)), at) + 0.002 / by;
    if (windowGlass(kind)) { out = at; air = 0; continue; }
    air++;
    if (kind != 0u || air > 4) { break; }
  }
  return out;
}
// Which of the world's upright faces a pane cut in quarter cells looks to, met at \`t\` on a face \`n\`. One sheet set
// askew is a flight of steps, and their short sides are no mirrors set across it: it looks the way it is thin.
fn paneFace(rd: vec3f, t: f32, n: vec3f, L: u32) -> vec3f {
  let q = vec3i(floor(((g.eye - g.level[L].boxMin + rd * t) * g.level[L].scale - n * 0.02) * 4.0));
  // (Met from over or under, where two cells of a sheet join, it is still the sheet: only its own edge looks up or down.)
  if (abs(n.y) > 0.5 && !quarterIn(q + vec3i(0, i32(sign(n.y)), 0), L)) { return n; }
  var run = vec2i(0);
  for (var i = -1; i < 2; i++) {
    run.x += i32(quarterIn(q + vec3i(2, 0, i), L)) + i32(quarterIn(q + vec3i(-2, 0, i), L));
    run.y += i32(quarterIn(q + vec3i(i, 0, 2), L)) + i32(quarterIn(q + vec3i(i, 0, -2), L));
  }
  if (run.x == run.y && abs(n.y) < 0.5) { return n; }
  return select(vec3f(-sign(rd.x), 0.0, 0.0), vec3f(0.0, 0.0, -sign(rd.z)), run.x > run.y);
}
// As wallHit: the corrected distance, and the packed surface or 0 where the cell keeps its own face.
fn houseHit(rd: vec3f, t: f32, kind: u32, face: u32) -> vec2f {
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
    // (A side that looks away from the eye is not the one that was met.)
    if (dot(rd.xz, toMain) > -0.004) { n = toOther; }
  }
  let toward = -dot(rd.xz, n);
  if (toward < 0.004) { return none; }
  let turn = u32(round(atan2(n.x, n.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  let packed = f32(1u + turn + (select(31u, 0u, isTrim(kind, u32(roadField[k + 11u]))) << 12u) + (63u << 17u));
  if (!seen) { return vec2f(t, packed); }
  let shift = (dot((p.xz - origin) * 4.0, n) - ceil(dot(d, n) - 0.002)) * 0.25 / toward;
  // At a glance along a face the true one may lie far ahead: the light is right there, the place is the cell's.
  return vec2f(select(t, t + shift, abs(shift) < 1.0 && t + shift > 0.05), packed);
}
struct WallPast { t: f32, packed: f32, kind: u32, cell: vec3i, face: u32 }
// A wall keeps whole cells, its mouldings are cut in quarters, and where a row of the one meets a row of the other the
// whole cells stand up to half a cell before the wall or behind it. A ray in that notch ends on the side, the top or the
// underside of a cell that no wall has: a dark dash a hand's breadth from every belt and sill. The wall is where the ray
// crosses its plane, before the notch or past it, as long as there is wall behind that place and no moulding before it.
fn wallPast(rd: vec3f, t: f32, fineCell: vec3i, kind: u32, face: u32) -> WallPast {
  var res = WallPast(t, 0.0, kind, fineCell, face);
  let stuff = kind & 15u;
  if ((kind & 16u) != 0u || face == 0u || !(stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u)) { return res; }
  if (arrayLength(&roadField) < ${WALL_AT + WALL_WORDS}u || roadField[${WALL_AT + 2}] != ${WALL_SIDE}.0) { return res; }
  let corner = vec2i(i32(roadField[${WALL_AT}]), i32(roadField[${WALL_AT + 1}]));
  let local = vec2i(floor(vec2f(fineCell.xz) / ROAD_UNIT)) - corner;
  if (any(local < vec2i(0)) || any(local >= vec2i(${WALL_BIN * WALL_SIDE}))) { return res; }
  let bin = local / ${WALL_BIN};
  let list = u32(roadField[${WALL_AT + 4} + bin.y * ${WALL_SIDE} + bin.x]);
  let first = ${WALL_AT}u + list / ${WALL_SLOTS}u;
  let count = list % ${WALL_SLOTS}u;
  let planes = ${WALL_AT}u + u32(roadField[${WALL_AT + 3}]);
  // (Only a house made whole has mouldings in quarters: with none in reach there is no such notch to look for.)
  if (count == 0u || roadField[planes - 1u] == 0.0) { return res; }
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let world = (g.eye + rd * t) / ROAD_UNIT;
  let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
  let most = select(0.8, 0.13, (kind & 64u) != 0u);
  var best = 7.0;
  var won = 0u;
  for (var i = 0u; i < count; i++) {
    let k = planes + u32(roadField[first + i]) * ${WALL_PLANE}u;
    let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
    let d = dot(p.xz - vec2f(roadField[k], roadField[k + 1u]), n);
    // (A quarter cell further before the wall than its own middle can put it is a moulding.)
    if (d > most || d < -0.8) { continue; }
    let toward = -dot(rd.xz, n);
    if (toward < 0.015) { continue; }
    let q = p + rd * (d / toward);
    if (abs(d / toward) >= abs(best) || q.y > roadField[k + 6u] || q.y < roadField[k + 5u]
        || abs(dot(q.xz - vec2f(roadField[k], roadField[k + 1u]), vec2f(n.y, -n.x))) > roadField[k + 2u] + 0.05) { continue; }
    best = d / toward;
    won = k;
  }
  if (won == 0u || t + best * ROAD_UNIT < 0.05) { return res; }
  let n = vec3f(roadField[won + 3u], 0.0, roadField[won + 4u]);
  let q = p + rd * best;
  let home = vec3f(f32(corner.x), 0.0, f32(corner.y));
  // What stands before it: only the wall's own cell may, one whose middle is inside.
  let before = vec3i(floor((q + n * 0.2) * 4.0)) + vec3i(corner.x, 0, corner.y) * 4;
  let over = quarterKind(before - g.level[0].cells * 4, 0u);
  if (over != 0u) {
    let middle = vec3f(before >> vec3u(2u)) + 0.5 - home;
    if ((over & 64u) != 0u || dot(middle.xz - vec2f(roadField[won], roadField[won + 1u]), n.xz) > 0.02) { return res; }
  }
  // What stands behind it: a recess cut in quarters is none, and where the whole cell there was left out the next one is.
  var into = vec3i(floor((q - n * 0.2) * 4.0)) + vec3i(corner.x, 0, corner.y) * 4;
  var cell = into >> vec3u(2u);
  var held = quarterKind(into - g.level[0].cells * 4, 0u);
  if (held == 0u) {
    if (kindExactAt(cell - g.level[0].cells, 0u) != 0u) { return res; }
    cell = vec3i(floor(q - n * 0.75)) + vec3i(corner.x, 0, corner.y);
    held = kindExactAt(cell - g.level[0].cells, 0u);
    if ((held & 64u) != 0u) { return res; }
  }
  let is = held & 15u;
  if ((held & 16u) != 0u || !(is == 7u || is == 8u || is == 9u || is == 10u || is == 14u)) { return res; }
  res.t = t + best * ROAD_UNIT;
  res.packed = wallTold(won, q.y, held);
  res.kind = held & ~64u;
  res.cell = cell * i32(ROAD_UNIT);
  res.face = select(select(6u, 5u, n.z > 0.0), select(2u, 1u, n.x > 0.0), abs(n.x) > abs(n.z));
  return res;
}
`
