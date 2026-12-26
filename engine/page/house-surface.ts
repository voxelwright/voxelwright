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
  let safeRd = select(rd, vec3f(1e-7), abs(rd) < vec3f(1e-7));
  let way = select(vec3i(-1), vec3i(1), safeRd > vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), safeRd > vec3f(0.0));
  let k = 1.0 / (safeRd * by);
  let per = abs(k);
  var q = vec3i(floor(q0 + rd * (leave * by)));
  var side = (vec3f(q) + ahead - q0) * k;
  var out = leave;
  var air = 0;
  for (var i = 0; i < 28; i++) {
    let kind = quarterKind(q, L);
    let stepT = max(min(side.x, min(side.y, side.z)), leave);
    if (side.x <= side.y && side.x <= side.z) { side.x += per.x; q.x += way.x; }
    else if (side.y <= side.z) { side.y += per.y; q.y += way.y; }
    else { side.z += per.z; q.z += way.z; }
    if (windowGlass(kind)) { out = stepT + 0.002 / by; air = 0; continue; }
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
  if (abs(run.x - run.y) <= 2 && abs(n.y) < 0.5) {
    // A 45-degree sheet runs equally along X and Z: check diagonals at d=2..3 (past 2-thick span) and pick one consistent sheet face.
    var diag = vec2i(0);
    for (var d = 2; d <= 3; d++) {
      diag.x += i32(quarterIn(q + vec3i(d, 0, d), L)) + i32(quarterIn(q + vec3i(-d, 0, -d), L));
      diag.y += i32(quarterIn(q + vec3i(d, 0, -d), L)) + i32(quarterIn(q + vec3i(-d, 0, d), L));
    }
    if (abs(diag.x - diag.y) >= 2) { return vec3f(0.0, 0.0, -sign(rd.z)); }
    if (run.x == run.y) { return n; }
  }
  return select(vec3f(-sign(rd.x), 0.0, 0.0), vec3f(0.0, 0.0, -sign(rd.z)), run.x > run.y);
}
// As wallHit: the corrected distance, and the packed surface or 0 where the cell keeps its own face.
fn houseHit(rd: vec3f, t: f32, face: u32) -> vec2f {
  let none = vec2f(t, 0.0);
  if (face == 0u) { return none; }
  let capFace = face == 3u || face == 4u;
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
  let mainLean = max(abs(lean.x), abs(lean.y));
  let otherLean = min(abs(lean.x), abs(lean.y));
  var n = toMain;
  // (Past here the trace meets whole cells, and a riser is a step of those.)
  let seen = t * g.pixel < 0.25;
  var capShift = 0.0;
  var hasCapShift = false;
  if (capFace) {
    // At a 10 cm seam between a quarter-cell trim/window row and a whole-cell wall row below/above,
    // a recessed whole cell exposes a horizontal lip (face 3/4) BEHIND the true wall plane. Real projecting
    // ledges (sills, belts, lintels, parapets) sit IN FRONT of the wall plane (bestOut > 0.0) and stay horizontal.
    let into = quarter + vec3i(corner.x, 0, corner.y) * 4;
    let onSeam = (face == 4u && (into.y & 3) == 0) || (face == 3u && (into.y & 3) == 3);
    if (!onSeam || !seen) { return none; }
    let cAdj = (into >> vec3u(2u)) + vec3i(0, select(-1, 1, face == 3u), 0) - g.level[0].cells;
    if (kindExactAt(cAdj, 0u) != 0u) { return none; }
    let localCell = vec2i(floor(middle));
    if (any(localCell < vec2i(0)) || any(localCell >= vec2i(${WALL_BIN * WALL_SIDE}))) { return none; }
    let bin = localCell / ${WALL_BIN};
    let list = u32(roadField[${WALL_AT + 4} + bin.y * ${WALL_SIDE} + bin.x]);
    let pFirst = ${WALL_AT}u + list / ${WALL_SLOTS}u;
    let pCount = list % ${WALL_SLOTS}u;
    if (pCount == 0u) { return none; }
    var bestCost = 1e9;
    var bestOut = 1e9;
    var bestN = vec2f(0.0);
    var bestOrig = vec2f(0.0);
    for (var pi = 0u; pi < pCount; pi++) {
      let pk = planes + u32(roadField[pFirst + pi]) * ${WALL_PLANE}u;
      if (((u32(roadField[pk + 9u]) >> 10u) & 1u) != 0u) { continue; }
      let pn = vec2f(roadField[pk + 3u], roadField[pk + 4u]);
      let pTow = -dot(rd.xz, pn);
      if (pTow < 0.05) { continue; }
      let pOrig = vec2f(roadField[pk], roadField[pk + 1u]);
      let away = middle - pOrig;
      let pOut = dot(away, pn);
      if (pOut < -0.85 || pOut > 3.0) { continue; }
      if (abs(dot(away, vec2f(pn.y, -pn.x))) > roadField[pk + 2u] + 0.75) { continue; }
      if (high < roadField[pk + 5u] - 0.5 || high > roadField[pk + 6u] + 0.5) { continue; }
      let cost = abs(pOut);
      if (cost < bestCost) { bestCost = cost; bestOut = pOut; bestN = pn; bestOrig = pOrig; }
    }
    if (bestCost >= 1e8 || bestOut > 0.0) { return none; }
    let inXZ = vec2i(floor(middle - bestN * 0.85)) + corner - g.level[0].cells.xz;
    let kIn = kindExactAt(vec3i(inXZ.x, cAdj.y, inXZ.y), 0u);
    if (kIn == 0u || (kIn & 64u) != 0u) { return none; }
    n = bestN;
    capShift = dot(p.xz - bestOrig, bestN) / (-dot(rd.xz, bestN));
    hasCapShift = true;
  } else if (dot(rd.xz, toOther) < -0.015) {
    // Behind a riser, past the met face, lies the cell one in from the other way's side.
    let stepOtherOut = select(vec3i(i32(sign(toOther.x)), 0, 0), vec3i(0, 0, i32(sign(toOther.y))), abs(faceN.x) > 0.5);
    let behind = vec3i(faceN) - stepOtherOut;
    let into = quarter + vec3i(corner.x, 0, corner.y) * 4;
    let near45 = abs(mainLean - otherLean) < 0.02;
    if (seen) {
      let out = dot(d, toOther);
      let nearOther = ceil(out - 0.002) - out <= otherLean + 0.002;
      let heldOther = quarterHeld(into + behind);
      if (near45) {
        // At ~45 degrees both grid axes lean equally onto the cube face: step perpendicular to faceN
        // (±0.707 along each candidate normal, immune to ±0 diagonal rounding) to see which side is open air.
        let outOpen = !quarterHeld(into + stepOtherOut);
        let inSolid = quarterHeld(into - stepOtherOut);
        if (outOpen && inSolid) {
          n = toOther;
        } else if (outOpen != inSolid) {
          let behindMain = vec3i(faceN) - select(vec3i(i32(sign(toMain.x)), 0, 0), vec3i(0, 0, i32(sign(toMain.y))), abs(faceN.x) > 0.5);
          let outMain = dot(d, toMain);
          let nearMain = ceil(outMain - 0.002) - outMain <= mainLean + 0.002;
          let heldMain = quarterHeld(into + behindMain);
          if ((heldOther && !heldMain) || (nearOther && !nearMain && (heldOther || !heldMain))) {
            n = toOther;
          }
        }
      } else if (nearOther && heldOther) {
        n = toOther;
      } else if (!quarterHeld(into + stepOtherOut)) {
        // 1. toMain is backfacing (a real toMain face cannot be hit from behind): must be a toOther step riser.
        let mainBack = nearOther && dot(rd.xz, toMain) >= -0.004;
        // 2. Fine-to-whole vertical wall seam: the cell at \`into + behind\` is an empty recessed whole-cell column,
        //    while solid whole-cell wall continues immediately inward along -toOther (never flattens deep window reveals).
        var wholeWallSeam = false;
        if (!mainBack) {
          let cNext = ((into + vec3i(faceN)) >> vec3u(2u)) - g.level[0].cells;
          let cBehind = ((into + behind) >> vec3u(2u)) - g.level[0].cells;
          if (kindExactAt(cNext, 0u) == 0u || kindExactAt(cBehind, 0u) == 0u) {
            let inXZ = vec2i(floor(middle + faceN.xz * 0.25 - toOther * 0.85)) + corner - g.level[0].cells.xz;
            let kWhole = kindExactAt(vec3i(inXZ.x, (into.y >> 2) - g.level[0].cells.y, inXZ.y), 0u);
            wholeWallSeam = kWhole != 0u && (kWhole & 64u) == 0u;
          }
        }
        // 3. Narrow projecting trim front-face riser near its corner (where \`into + behind\` steps past the trim edge).
        let outMain = dot(d, toMain);
        let gapOther = ceil(out - 0.002) - out;
        let gapMain = ceil(outMain - 0.002) - outMain;
        let cornerRiser = nearOther && quarterHeld(into - stepOtherOut) && (gapOther / max(otherLean, 0.01) < gapMain / max(mainLean, 0.01));
        if (mainBack || wholeWallSeam || cornerRiser) {
          n = toOther;
        }
      }
    } else {
      let heldOther = kindExactAt((into >> vec3u(2u)) + behind - g.level[0].cells, 0u) != 0u;
      if (near45) {
        let behindMain = vec3i(faceN) - select(vec3i(i32(sign(toMain.x)), 0, 0), vec3i(0, 0, i32(sign(toMain.y))), abs(faceN.x) > 0.5);
        let heldMain = kindExactAt((into >> vec3u(2u)) + behindMain - g.level[0].cells, 0u) != 0u;
        if (heldOther && !heldMain) { n = toOther; }
      } else if (heldOther) {
        n = toOther;
      }
    }
  }
  let toward = -dot(rd.xz, n);
  if (toward < 0.004) { return none; }
  let turn = u32(round(atan2(n.x, n.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  let packed = f32(1u + turn + (31u << 12u) + (63u << 17u));
  if (!seen) { return vec2f(t, packed); }
  let shift = select((dot((p.xz - origin) * 4.0, n) - ceil(dot(d, n) - 0.002)) * 0.25 / toward, capShift, hasCapShift);
  // At a glance along a face the true one may lie far ahead: the light is right there, the place is the cell's.
  return vec2f(select(t, t + shift, abs(shift) < 1.0 && t + shift > 0.05), packed);
}
`
