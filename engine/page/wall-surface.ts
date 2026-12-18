import { ROAD_BUFFER_WORDS } from './road-surface.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { wasmView } from './wasm.ts'

// The exact plane behind a stepped voxel wall (#1440). A wall off the grid's bearing is a flight of 10 cm steps, and
// each step's face took its own normal, sunlight, GI and paint: pinstripes and patches on the wall and saw teeth
// beside its fitted trim. The traversal still finds the cell. An intact outermost cell is then drawn on the plane it
// was cut from (core/src/bay/wall_planes.rs), before AO, GI, depth testing and motion read it.
// Holes, openings, glass, rubble and anything deeper than the first cell keep the voxels' own surface.
export const WALL_WORDS = 81920
export const WALL_BIN = 16
export const WALL_SIDE = 80
export const WALL_PLANE = 10
export const WALL_SLOTS = 64
/** Where the walls start in the road survey's buffer. The trace pass has no storage binding to spare. */
export const WALL_AT = ROAD_BUFFER_WORDS
/** `?walls=0` draws the voxel steps, for A/B at one camera. */
export const WALLS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('walls') !== '0'
/** `?paints=0` draws reconstructed fronts in the palette's tints, for A/B at one camera. */
export const OWN_PAINTS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('paints') !== '0'
/** The paint field (core/src/bay/wall_paints.rs): words before its directory, tiles a side, words a table. */
export const PAINT_HEAD = 4
export const PAINT_SIDE = 256
export const PAINT_TABLE = 256
export const PAINT_MATERIALS = 1 << 8 | 1 << 9 | 1 << 10 | 1 << 12

type WallCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_wall_field' | 'bay_wall_field_words'>

/** Sends the planes round the eye again after 12 m, or when a pack lands. */
export function wallFieldUpdater() {
  let epoch = -1, x = 0, z = 0, memory: WebAssembly.Memory | undefined
  return (core: WallCore, march: Pick<Marcher, 'wallField'>, eyeX: number, eyeZ: number, active: boolean) => {
    if (!WALLS_ON || !core.bay_wall_field || !core.bay_wall_field_words || !core.bay_road_epoch) {
      // A live rollback to a core without the planes must not keep the last one's.
      if (memory) march.wallField(new Float32Array(4))
      memory = undefined
      return
    }
    const current = core.bay_road_epoch()
    // Indoors the street still shows through the windows, so a swapped core or a pack that lands cannot wait for the door.
    if (!active && (!memory || (memory === core.memory && epoch === current))) return
    if (epoch === current && memory === core.memory && Math.abs(eyeX - x) <= 120 && Math.abs(eyeZ - z) <= 120) return
    x = Math.floor(eyeX)
    z = Math.floor(eyeZ)
    epoch = current
    memory = core.memory
    const ptr = core.bay_wall_field(x, z)
    march.wallField(wasmView(Float32Array, memory, ptr, core.bay_wall_field_words()))
  }
}

/** Reads the packed plan angle, the trim's contact shade and its sunlight back out of vis1.z. */
export const WALL_PACK_WGSL = /* wgsl */ `
// 0 unless the bundle has reconstructed walls; at least 1 where it does, even with no finish on them (the baker's count).
override WALL_FINISH_WORDS: u32 = 0u;
override WALL_PAINT_WORDS: u32 = 0u;
fn refinedWall(packed: u32, metaValue: f32) -> bool { return metaValue > 0.0 && (packed & 0x20000000u) != 0u; }
fn wallNormal(metaValue: f32) -> vec3f {
  let a = f32((u32(metaValue) - 1u) & 4095u) * ${(2 * Math.PI / 4096).toFixed(10)};
  return vec3f(sin(a), 0.0, cos(a));
}
// x: ambient left by the belt or cornice overhead, y: sun left by its shadow.
fn wallShade(metaValue: f32) -> vec2f {
  let code = u32(metaValue) - 1u;
  return vec2f(f32((code >> 12u) & 31u) / 31.0, f32((code >> 17u) & 63u) / 63.0);
}
`

export const WALL_SURFACE = /* wgsl */ `
// A belt or cornice \`reach\` cells deep whose underside is \`gap\` cells above.
fn wallUnder(gap: f32, reach: f32, n: vec3f) -> vec2f {
  if (gap < -0.2) { return vec2f(1.0); }
  let near = max(gap, 0.0);
  let shade = 1.0 - 0.62 * exp(-near / (0.85 * reach));
  let out = dot(g.sun.xz, n.xz);
  let drop = reach * g.sun.y / max(out, 0.02);
  let lit = select(1.0, mix(0.14, 1.0, smoothstep(-0.3, 0.3 + 0.14 * reach, near - drop)), out > 0.02 && g.sun.y > 0.0);
  return vec2f(shade, lit);
}
// Corrected distance, packed surface (zero for a miss), and placement/finish.
fn wallHit(rd: vec3f, t: f32, fineCell: vec3i, kind: u32, face: u32) -> vec3f {
  let none = vec3f(t, 0.0, 0.0);
  let stuff = kind & 15u;
  if ((kind & 80u) != 0u || face == 0u || face == 3u || face == 4u
      || !(stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u)) { return none; }
  if (arrayLength(&roadField) < ${WALL_AT + WALL_WORDS}u || roadField[${WALL_AT + 2}] != ${WALL_SIDE}.0) { return none; }
  let corner = vec2i(i32(roadField[${WALL_AT}]), i32(roadField[${WALL_AT + 1}]));
  let cell = vec3i(floor(vec3f(fineCell) / ROAD_UNIT));
  let local = cell.xz - corner;
  if (any(local < vec2i(0)) || any(local >= vec2i(${WALL_BIN * WALL_SIDE}))) { return none; }
  let bin = local / ${WALL_BIN};
  let list = u32(roadField[${WALL_AT + 4} + bin.y * ${WALL_SIDE} + bin.x]);
  let first = ${WALL_AT}u + list / ${WALL_SLOTS}u;
  let count = list % ${WALL_SLOTS}u;
  let planes = ${WALL_AT}u + u32(roadField[${WALL_AT + 3}]);
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let world = (g.eye + rd * t) / ROAD_UNIT;
  let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
  let middle = vec2f(local) + 0.5;
  let faceN = unpackFace(face).xz;
  var best = 1e9;
  var shift = 0.0;
  var won = 0u;
  for (var i = 0u; i < count; i++) {
    let k = planes + u32(roadField[first + i]) * ${WALL_PLANE}u;
    let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
    let away = middle - vec2f(roadField[k], roadField[k + 1u]);
    let out = dot(away, n);
    let toward = -dot(rd.xz, n);
    // Cut from the polygon by its middle, so the cell in front of an outermost one has its middle outside. Where it lies
    // inside, a cell is missing there: a chip, a hole or an opening. The voxel trim stands a cell proud of the plane.
    // A middle exactly on the plane (common at 45 degrees) is wall only where the polygon lies to its +X (bay.rs, probe).
    // That test rounds x to 1/256 of a cell this far from the city's corner, so the tie is as wide as that looks along n.
    let lean = dot(faceN, n);
    let tie = 0.0003 + 0.004 * abs(n.x);
    if (out <= -1.02 || out > 1.75 || toward < 0.015 || lean < 0.01 || out + lean < select(-tie, tie, n.x < 0.0)) { continue; }
    if (abs(dot(away, vec2f(n.y, -n.x))) > roadField[k + 2u] + 0.75 + max(out, 0.0)) { continue; }
    // A reconstruction changes outline at the bay floor. Its planes have
    // exact [base, top) bounds and no procedural trim (word 7 is zero).
    if (WALL_FINISH_WORDS != 0u && roadField[k + 7u] == 0.0) {
      if (f32(cell.y) < roadField[k + 5u] || f32(cell.y) >= roadField[k + 6u]) { continue; }
    } else if (f32(cell.y) > roadField[k + 6u] + 1.0) { continue; }
    let proud = select(0.0, 1.0, out > 0.02);
    let slide = (dot(p.xz - vec2f(roadField[k], roadField[k + 1u]), n) - proud) / toward;
    // Inside its own wall a cell may stand proud of the next one round a corner: its own always wins.
    // At a corner the ray may meet this plane past its own end, in front of the other wall.
    let ahead = p.xz + rd.xz * slide - vec2f(roadField[k], roadField[k + 1u]);
    let past = max(abs(dot(ahead, vec2f(n.y, -n.x))) - roadField[k + 2u] - 0.05 - proud, 0.0);
    let cost = abs(slide) + 100.0 * proud + 20.0 * past;
    if (cost < best) { best = cost; shift = slide; won = k; }
  }
  // With the eye between the steps and the plane there is no surface ahead to draw: the step itself is.
  if (won == 0u || abs(shift) > 40.0 || t + shift * ROAD_UNIT < 0.05) { return none; }
  // The corrected point must still have wall behind it: it may have slid past a jamb or into a hole.
  let n = vec3f(roadField[won + 3u], 0.0, roadField[won + 4u]);
  let q = p + rd * shift;
  let behind = vec3i(floor(q - n * 0.75)) + vec3i(corner.x, 0, corner.y);
  if (any(behind != cell)) {
    let live = kindExactAt(behind * i32(ROAD_UNIT) - g.level[0].cells, 0u) & 15u;
    if (live == 0u || live == 5u || live == 11u) { return none; }
  }
  let trim = u32(roadField[won + 7u]);
  let base = roadField[won + 5u];
  let eave = roadField[won + 6u];
  var storey = f32(trim & 255u);
  var trimmed = true;
  if (WALL_FINISH_WORDS != 0u) { storey = max(1.0, storey); trimmed = trim != 0u; }
  let line = max(f32((trim >> 8u) & 255u), ceil((q.y - base + 0.15) / storey));
  let belt = base + line * storey - 0.35;
  var shade = vec2f(1.0);
  if (trimmed && belt < eave - 6.0) { shade = wallUnder(belt - q.y, 3.1, n); }
  if ((trim & 65536u) != 0u) { shade = min(shade, wallUnder(eave - 5.7 - q.y, 6.6, n)); }
  let turn = u32(round(atan2(n.x, n.z) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  var finish = 0u;
  if (WALL_FINISH_WORDS != 0u) { finish = u32(roadField[won + 9u]) >> 10u; }
  return vec3f(t + shift * ROAD_UNIT, f32(1u + turn + (u32(round(shade.x * 31.0)) << 12u) + (u32(round(shade.y * 63.0)) << 17u)), -f32(finish));
}
fn wallBits(metaValue: f32) -> u32 {
  // Eighths of a turn, centred so a wall on an axis never straddles two.
  return 0x20000000u | (((((((u32(metaValue) - 1u) & 4095u) + 256u) >> 9u) & 3u)) << 30u);
}
`

/**
 * Companion WGSL helper (included alongside `WALL_SURFACE` + `GLASS` in `march-trace.ts`) that resolves
 * the exact surveyed building `(buildingId, floor, bay)` and normalized window frame `(u, v, wallYaw)`
 * for a sealed upper-story glass cell at L0 (#1562), packing into `vis1.yz` with zero extra GPU bindings.
 */
export const UPPER_WINDOW_WALL_PLANE_WGSL = /* wgsl */ `
fn upperWindowPlane(rd: vec3f, t: f32, fineCell: vec3i, kind: u32) -> vec2f {
  var out = vec2f(-1.0, 0.0);
  if (isSealedUpperWindow(kind) && arrayLength(&roadField) >= ${WALL_AT + WALL_WORDS}u && roadField[${WALL_AT + 2}] == ${WALL_SIDE}.0) {
    let corner = vec2i(i32(roadField[${WALL_AT}]), i32(roadField[${WALL_AT + 1}]));
    let cell = vec3i(floor(vec3f(fineCell) / ROAD_UNIT));
    let local = cell.xz - corner;
    if (all(local >= vec2i(0)) && all(local < vec2i(${WALL_BIN * WALL_SIDE}))) {
      let bin = local / ${WALL_BIN};
      let list = u32(roadField[${WALL_AT + 4} + bin.y * ${WALL_SIDE} + bin.x]);
      let first = ${WALL_AT}u + list / ${WALL_SLOTS}u;
      let count = list % ${WALL_SLOTS}u;
      let planes = ${WALL_AT}u + u32(roadField[${WALL_AT + 3}]);
      let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
      let world = (g.eye + rd * t) / ROAD_UNIT;
      let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
      let middle = vec2f(local) + 0.5;
      var best = 1e9;
      var won = 0u;
      for (var i = 0u; i < count; i++) {
        let k = planes + u32(roadField[first + i]) * ${WALL_PLANE}u;
        let modFlipC = u32(roadField[k + 9u]);
        let bSeedC = u32(roadField[k + 8u]);
        // Skip projecting-bay sub-faces and short facet/ring walls (bit 9 set or seed == 0).
        if ((modFlipC & 512u) != 0u || bSeedC == 0u) { continue; }
        let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
        let away = middle - vec2f(roadField[k], roadField[k + 1u]);
        let distOut = dot(away, n);
        let toward = -dot(rd.xz, n);
        if (distOut < -3.5 || distOut > 3.0 || toward < 0.01) { continue; }
        let half = roadField[k + 2u];
        let alongDist = abs(dot(away, vec2f(n.y, -n.x))) - half;
        if (alongDist > 2.0 || f32(cell.y) > roadField[k + 6u] + 2.0 || f32(cell.y) < roadField[k + 5u]) { continue; }
        let cost = abs(distOut + 1.0) + max(alongDist, 0.0) * 4.0;
        if (cost < best) { best = cost; won = k; }
      }
      if (won != 0u) {
        let n = vec2f(roadField[won + 3u], roadField[won + 4u]);
        let half = max(roadField[won + 2u], 1.0);
        let base = roadField[won + 5u];
        let trim = u32(roadField[won + 7u]);
        let storey = max(f32(trim & 255u), 1.0);
        let bSeed = u32(roadField[won + 8u]);
        let modFlip = u32(roadField[won + 9u]);
        let bayMod = max(f32(modFlip & 255u), 1.0);
        let flip = (modFlip & 256u) != 0u;
        let long = 2.0 * half;
        let tangent = vec2f(n.y, -n.x);
        let alongRaw = dot(p.xz - vec2f(roadField[won], roadField[won + 1u]), tangent);
        let along = select(alongRaw + half, half - alongRaw, flip);
        let bayCount = max(1.0, floor(long / bayMod));
        let within = along - (long - bayCount * bayMod) * 0.5;
        let bayIdx = clamp(i32(floor(within / bayMod)), 0, i32(bayCount) - 1);
        let floorIdx = max(i32(floor((p.y - base) / storey)), 1);
        let bayLocal = within - f32(bayIdx) * bayMod;
        let uRaw = clamp(bayLocal / bayMod, 0.0, 1.0);
        let uNorm = select(uRaw, 1.0 - uRaw, flip);
        let fy = (p.y - base) - f32(floorIdx) * storey;
        let roomH = max(storey - 13.0, 10.0);
        let vNorm = clamp((fy - 7.0) / roomH, 0.0, 1.0);
        let asp = bayMod / roomH;
        let asp2 = select(select(0u, 1u, asp >= 1.05), select(2u, 3u, asp >= 1.68), asp >= 1.35);
        let angIdx = u32(round(atan2(n.x, n.y) * ${(64 / (2 * Math.PI)).toFixed(6)} + 64.0)) & 63u;
        let u7 = u32(round(uNorm * 127.0)) & 127u;
        let v7 = u32(round(vNorm * 127.0)) & 127u;
        let packedY = -2.0 - f32(u7 | (v7 << 7u) | (angIdx << 14u) | (asp2 << 20u));
        let seed23 = upperRoomSeed(bSeed, floorIdx, bayIdx);
        out = vec2f(packedY, f32(seed23));
      }
    }
  }
  return out;
}
`

/**
 * How far the light a wall gathers by day is taken to its own grey. Style C's sky is cobalt with almost no red in it, and
 * the GI and the sky's fill brought that onto shaded paint whole: an aqua wall kept a tenth of its red and read as a
 * lamp. An eye on a street has adapted to the sky's blue, which the sky itself keeps.
 */
export const WALL_LIGHT_WHITEN = 0.8

/** Cladding at its real size in the wall's own plane, filtered to the pixel. `p` is in 10 cm cells, y over the sea. */
export const WALL_FINISH_WGSL = /* wgsl */ `
fn wallLight(c: vec3f) -> vec3f {
  return mix(c, vec3f(dot(c, vec3f(0.2126, 0.7152, 0.0722))), ${WALL_LIGHT_WHITEN.toFixed(2)} * clamp(g.day, 0.0, 1.0));
}
// The share of a pixel \`w\` wide, centred at \`x\` in a unit period, that a line from 0 to \`size\` covers.
fn wallLine(x: f32, size: f32, w: f32) -> f32 {
  let wide = max(w, 1e-4);
  let a = x - 0.5 * wide;
  let b = x + 0.5 * wide;
  let sum = (floor(b) * size + min(fract(b), size)) - (floor(a) * size + min(fract(a), size));
  return clamp(sum / wide, 0.0, 1.0);
}
fn wallGrain(i: f32, j: f32, seed: u32) -> f32 { return hash3i(vec3i(i32(i), i32(j), 7), seed) - 0.5; }
// Read the survey only in deferred shading. A placement box can also
// contain a neighbour, so require a matching run of baked plaster.
fn finishWord(i: u32) -> i32 { return i32(bitcast<f32>(marks[i])); }
fn plasterFinish(hitCell: vec3i, level: u32, kind: u32, surfaceY: f32) -> u32 {
  if (WALL_FINISH_WORDS == 0u || (kind & 95u) != 9u || level > 1u) { return 0u; }
  let cell = vec3i(floor(vec3f(hitCell) / ROAD_UNIT));
  let plane = u32(max(0.0, -1.0 - surfaceY));
  let base = arrayLength(&marks) - WALL_FINISH_WORDS;
  let count = u32(finishWord(base));
  var at = base + 1u;
  for (var i = 1u; i <= count; i++) {
    let origin = vec3i(finishWord(at), finishWord(at+1u), finishWord(at+2u));
    let size = vec3i(finishWord(at+3u), finishWord(at+4u), finishWord(at+5u));
    let length = u32(finishWord(at+6u));
    let first = at + 7u;
    let area = u32(size.x * size.z);
    let runs = first + area + (area >> 2u);
    at = runs + length;
    let p = cell - (origin >> vec3u(level));
    if (any(p < vec3i(0)) || any(p >= (size >> vec3u(level)))) { continue; }
    let column = u32(p.x) + u32(p.z) * (u32(size.x) >> level) + level * area;
    var j = u32(finishWord(first + column));
    if (j == 0u) { continue; }
    while (j <= length) {
      let span = u32(finishWord(runs + j - 1u));
      if (u32(p.y) < (span & 1023u)) { break; }
      if (u32(p.y) <= ((span >> 10u) & 1023u)) {
        return select((span >> 20u) & 3u, plane & 3u, (plane >> 2u) == i);
      }
      if ((span & 4194304u) != 0u) { break; }
      j++;
    }
  }
  return 0u;
}
// The exact paint of a cell of a reconstructed front, linear, w 1 (#1867): a palette tint is up to .05 of OKLab off it.
// One tile, one column, one table: a pixel off those fronts ends at the first read. Glass, rubble and cells outside the
// building's own heights keep their tint, and so does every other pack (WALL_PAINT_WORDS is 0).
fn ownPaint(hitCell: vec3i, level: u32, kind: u32) -> vec4f {
  var out = vec4f(0.0);
  let tint = (kind >> 8u) & 255u;
  // Brick, plaster, wood and metal: wall_paints.rs MATERIALS.
  if (WALL_PAINT_WORDS != 0u && tint != 0u && level <= 4u && (kind & 80u) == 0u && ((${PAINT_MATERIALS}u >> (kind & 15u)) & 1u) != 0u) {
    let base = arrayLength(&marks) - WALL_PAINT_WORDS;
    let cell = vec3i(floor(vec3f(hitCell) / ROAD_UNIT));
    let tile = (cell.xz >> vec2u(4u - level)) - vec2i(i32(marks[base]), i32(marks[base + 1u]));
    if (marks[base + 2u] == ${PAINT_SIDE}u && all(tile >= vec2i(0)) && all(tile < vec2i(${PAINT_SIDE}))) {
      let at = marks[base + ${PAINT_HEAD}u + u32(tile.y * ${PAINT_SIDE} + tile.x)];
      if (at != 0u) {
        // 16 x 16 columns, then 8 x 8 and on: 0, 256, 320, 336, 340 words in.
        let side = 16u >> level;
        let uv = vec2u(cell.xz) & vec2u(side - 1u);
        let column = marks[base + at + (1024u - 4u * side * side) / 3u + uv.y * side + uv.x];
        if (column != 0u) {
          let table = base + ${PAINT_HEAD + PAINT_SIDE * PAINT_SIDE}u + ((column >> 20u) - 1u) * ${PAINT_TABLE}u;
          let low = (cell.y << level) - i32(marks[table]);
          let paint = marks[table + tint];
          if (paint != 0u && low + i32(1u << level) > i32(column & 1023u) && low <= i32((column >> 10u) & 1023u)) {
            let root = vec3f(f32(paint & 1023u), f32((paint >> 10u) & 1023u), f32((paint >> 20u) & 1023u)) / 1023.0;
            out = vec4f(root * root, 1.0);
          }
        }
      }
    }
  }
  return out;
}
fn wallFinish(kind: u32, finish: u32, base: vec3f, p: vec3f, n: vec3f, px: vec2f) -> vec3f {
  let stuff = kind & 15u;
  let ci = (kind >> 8u) & 255u;
  let tangent = vec2f(n.z, -n.x);
  // Whole, not wrapped: any wrap that is not a common multiple of every pitch moves the boards as the eye travels. Over
  // the city an f32 still holds a hundredth of a cell.
  let u = dot(p.xz, tangent) + dot(vec2f(g.fog.w, g.fogTint.a) / ROAD_UNIT, tangent);
  let y = p.y;
  // Weather on a scale of metres, the same on every step of the wall.
  let worn = (soft(vec2f(u, y) / 31.0, 3u) - 0.5) * 0.075 + (soft(vec2f(u / 7.0, y / 43.0), 5u) - 0.5) * 0.045;
  var v = 1.0 + worn;
  if (stuff == 8u || (stuff == 9u && finish == 3u)) {
    let row = y / 0.75;
    let across = u / 2.2 + 0.5 * (floor(row) - 2.0 * floor(floor(row) * 0.5));
    let seen = 1.0 - smoothstep(0.35, 1.0, max(px.x / 2.2, px.y / 0.75));
    v += wallGrain(floor(across), floor(row), 4u) * 0.30 * seen;
    let joint = max(wallLine(row, 0.14, px.y / 0.75), wallLine(across, 0.05, px.x / 2.2));
    return mix(base * v, vec3f(0.50, 0.48, 0.44), joint * 0.62);
  }
  if (stuff == 14u) {
    let row = y / 1.7;
    let jitter = wallGrain(0.0, floor(row), 8u);
    let across = u / 1.5 + jitter * 2.0;
    let seen = 1.0 - smoothstep(0.35, 1.0, max(px.x / 1.5, px.y / 1.7));
    v += wallGrain(floor(across), floor(row), 7u) * 0.15 * seen;
    v -= wallLine(row, 0.10, px.y / 1.7) * 0.34 + wallLine(across, 0.05, px.x / 1.5) * 0.18;
    return base * max(v, 0.2);
  }
  if (stuff == 10u) {
    let across = u / 1.4;
    v += wallGrain(floor(across), 0.0, 5u) * 0.10 * (1.0 - smoothstep(0.35, 1.0, px.x / 1.4));
    return base * max(v - wallLine(across, 0.07, px.x / 1.4) * 0.3, 0.2);
  }
  if (stuff == 7u) {
    let row = y / 6.0;
    let across = u / 12.0 + 0.5 * (floor(row) - 2.0 * floor(floor(row) * 0.5));
    v += wallGrain(floor(across), floor(row), 9u) * 0.06;
    return base * max(v - max(wallLine(row, 0.03, px.y / 6.0), wallLine(across, 0.016, px.x / 12.0)) * 0.22, 0.2);
  }
  // Only legacy plaster takes 14 cm boards from the palette.
  if (finish == 2u || (finish == 0u && ci >= 16u && (ci - 16u) % 10u >= 2u)) {
    let row = y / 1.4;
    let seen = 1.0 - smoothstep(0.35, 1.0, px.y / 1.4);
    let butt = u / 41.0 + wallGrain(0.0, floor(row), 11u) * 7.0;
    v += (wallGrain(floor(butt), floor(row), 12u) * 0.035 + (fract(row) - 0.5) * 0.06) * seen;
    v -= wallLine(row, 0.13, px.y / 1.4) * 0.30 + wallLine(butt, 0.003, px.x / 41.0) * 0.12 * seen;
    return base * max(v, 0.2);
  }
  return base * (v + (soft(vec2f(u, y) * 1.9, 13u) - 0.5) * 0.05 * (1.0 - smoothstep(0.2, 0.7, max(px.x, px.y))));
}
`
