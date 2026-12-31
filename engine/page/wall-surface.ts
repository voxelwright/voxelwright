import { SIDEWALK_WORDS } from './walk-field.ts'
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
export const WALL_AT = ROAD_BUFFER_WORDS + SIDEWALK_WORDS
/** `?walls=0` draws the voxel steps, for A/B at one camera. */
export const WALLS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('walls') !== '0'

// Far outer wall planes for every level past the finest (#2580), appended to the same storage buffer right after the near field.
export const FAR_WALL_WORDS = 294912
export const FAR_WALL_BIN = 64
export const FAR_WALL_SIDE = 160
export const FAR_WALL_PLANE = 11
export const FAR_WALL_SLOTS = 32
/** From this on the last word of a plane tells a machine on a roof, and no wall (core/src/houses/heads.rs `HeadSort`). */
const HEAD_MACHINE = 2 << 17
export const FAR_WALL_AT = WALL_AT + WALL_WORDS
/** `?farwalls=0` draws the coarser levels' voxel steps, for A/B at one camera. */
export const FAR_WALLS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('farwalls') !== '0'

type WallCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_wall_field' | 'bay_wall_field_words'>
type FarWallCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_far_wall_field' | 'bay_far_wall_field_words'>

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

/** Sends the far outer wall planes round the eye again after 40 m, or when a pack lands (#2580). */
export function farWallFieldUpdater(enabled = FAR_WALLS_ON) {
  let epoch = -1, x = 0, z = 0, memory: WebAssembly.Memory | undefined
  return (core: FarWallCore, march: Partial<Pick<Marcher, 'farWallField'>>, eyeX: number, eyeZ: number, active: boolean) => {
    if (!enabled || !march.farWallField || !core.bay_far_wall_field || !core.bay_far_wall_field_words || !core.bay_road_epoch) {
      if (memory && march.farWallField) march.farWallField(new Float32Array(4))
      memory = undefined
      return
    }
    const current = core.bay_road_epoch()
    if (!active && (!memory || (memory === core.memory && epoch === current))) return
    if (epoch === current && memory === core.memory && Math.abs(eyeX - x) <= 400 && Math.abs(eyeZ - z) <= 400) return
    x = Math.floor(eyeX)
    z = Math.floor(eyeZ)
    epoch = current
    memory = core.memory
    const ptr = core.bay_far_wall_field(x, z)
    march.farWallField(wasmView(Float32Array, memory, ptr, core.bay_far_wall_field_words()))
  }
}

/** Reads the packed plan angle, the trim's contact shade, its sunlight and the indoor flag back out of vis1.z. */
export const WALL_PACK_WGSL = /* wgsl */ `
fn refinedWall(packed: u32, metaValue: f32) -> bool { return metaValue != 0.0 && (packed & 0x20000000u) != 0u; }
fn wallNormal(metaValue: f32) -> vec3f {
  if (metaValue < 0.0) {
    let code = u32(-metaValue) - 1u;
    let a = f32(code & 4095u) * ${(2 * Math.PI / 4096).toFixed(10)};
    let magY = f32((code >> 12u) & 1023u) / 1023.0;
    let ny = select(magY, -magY, (code & 0x400000u) != 0u);
    let nh = sqrt(max(1.0 - ny * ny, 0.0));
    return vec3f(sin(a) * nh, ny, cos(a) * nh);
  }
  let a = f32((u32(metaValue) - 1u) & 4095u) * ${(2 * Math.PI / 4096).toFixed(10)};
  return vec3f(sin(a), 0.0, cos(a));
}
// Downward-facing refined plane (freeway wing/girder/cap soffit, bit 22 of negative metaValue, #2842).
fn wallDown(metaValue: f32) -> bool {
  return metaValue < 0.0 && (((u32(-metaValue) - 1u) & 0x400000u) != 0u);
}
// x: ambient left by the belt or cornice overhead, y: sun left by its shadow.
fn wallShade(metaValue: f32) -> vec2f {
  if (metaValue < 0.0) { return vec2f(1.0); }
  let code = u32(metaValue) - 1u;
  return vec2f(select(f32((code >> 12u) & 31u) / 31.0, 1.0, wallPlain(metaValue)), f32((code >> 17u) & 63u) / 63.0);
}
// The wall looks into a room (bit 10 of the plane's last word, #2580). Ask only where refinedWall holds.
fn wallIndoor(metaValue: f32) -> bool {
  if (metaValue < 0.0) { return false; }
  return ((u32(metaValue) - 1u) & 0x800000u) != 0u;
}
// Painted wood that is not of the paint its house's boards are laid under: trim, planed smooth. No belt or cornice leaves
// less than 0.38 of the ambient, so none left at all says it.
fn wallPlain(metaValue: f32) -> bool {
  return metaValue > 0.0 && (((u32(metaValue) - 1u) >> 12u) & 31u) == 0u;
}
fn isTrim(kind: u32, boards: u32) -> bool {
  let paint = (kind >> 8u) & 255u;
  return (kind & 15u) == 10u && paint != 0u && boards != 0u && paint != boards;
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
// The packed surface of the plane at \`won\`, \`high\` cells over the sea: its bearing, and what its belts and cornice shade.
fn wallTold(won: u32, high: f32, kind: u32) -> f32 {
  let n = vec3f(roadField[won + 3u], 0.0, roadField[won + 4u]);
  let trim = u32(roadField[won + 7u]);
  let base = roadField[won + 5u];
  let eave = roadField[won + 6u];
  let storey = f32(trim & 255u);
  let line = max(f32((trim >> 8u) & 255u), ceil((high - base + 0.15) / storey));
  let belt = base + line * storey - 0.35;
  var shade = vec2f(1.0);
  if (belt < eave - 6.0) { shade = wallUnder(belt - high, 3.1, n); }
  if ((trim & 65536u) != 0u) { shade = min(shade, wallUnder(eave - 5.7 - high, 6.6, n)); }
  let turn = u32(round(atan2(n.x, n.z) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  let told = u32(roadField[won + 9u]);
  let planed = isTrim(kind, (told >> 11u) & 255u);
  // The 24th and last bit an f32 holds whole tells a wall that looks into a room.
  return f32(1u + turn + (select(u32(round(shade.x * 31.0)), 0u, planed) << 12u) + (u32(round(shade.y * 63.0)) << 17u) + (((told >> 10u) & 1u) << 23u));
}
// Returns the corrected distance, and the packed surface or 0 where the cell keeps its own face.
fn wallHit(rd: vec3f, t: f32, fineCell: vec3i, kind: u32, face: u32) -> vec2f {
  let none = vec2f(t, 0.0);
  let stuff = kind & 15u;
  if ((kind & 80u) != 0u || face == 0u || face == 3u || face == 4u
      || !(stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u)) { return none; }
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
    if (f32(cell.y) > roadField[k + 6u] + 1.0) { continue; }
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
  // Interior room partitions are 5 quarter-cells (1.25 cells) thick, so probe 0.56 cells behind indoor faces
  // instead of 0.75 (which can step through the back of a rotated 1.25-cell partition and leave vertical seam ticks).
  let indoor = (u32(roadField[won + 9u]) >> 10u) & 1u;
  let n = vec3f(roadField[won + 3u], 0.0, roadField[won + 4u]);
  let q = p + rd * shift;
  let behind = vec3i(floor(q - n * select(0.75, 0.56, indoor == 1u))) + vec3i(corner.x, 0, corner.y);
  if (any(behind != cell)) {
    let live = kindExactAt(behind * i32(ROAD_UNIT) - g.level[0].cells, 0u) & 15u;
    if (live == 0u || live == 5u || live == 11u) { return none; }
  }
  return vec2f(t + shift * ROAD_UNIT, wallTold(won, q.y, kind));
}
// Which way the wall looks that a pane is set in, from the side it is seen from: a pane is glazed into a wall at any bearing
// (#2580), and the steps it is cut in are no mirrors of their own. \`n\`, the face that was met, where no wall is known.
fn panePlane(rd: vec3f, t: f32, n: vec3f) -> vec3f {
  if (abs(n.y) > 0.5 || arrayLength(&roadField) < ${WALL_AT + WALL_WORDS}u) { return n; }
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let world = (g.eye + rd * t) / ROAD_UNIT;
  var found = n;
  var best = 4.0;
  if (roadField[${WALL_AT + 2}] == ${WALL_SIDE}.0) {
    let corner = vec2i(i32(roadField[${WALL_AT}]), i32(roadField[${WALL_AT + 1}]));
    let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
    let local = vec2i(floor(p.xz));
    if (all(local >= vec2i(0)) && all(local < vec2i(${WALL_BIN * WALL_SIDE}))) {
      let bin = local / ${WALL_BIN};
      let list = u32(roadField[${WALL_AT + 4} + bin.y * ${WALL_SIDE} + bin.x]);
      let first = ${WALL_AT}u + list / ${WALL_SLOTS}u;
      let count = list % ${WALL_SLOTS}u;
      let planes = ${WALL_AT}u + u32(roadField[${WALL_AT + 3}]);
      for (var i = 0u; i < count; i++) {
        let k = planes + u32(roadField[first + i]) * ${WALL_PLANE}u;
        let own = vec2f(roadField[k + 3u], roadField[k + 4u]);
        let away = p.xz - vec2f(roadField[k], roadField[k + 1u]);
        let past = abs(dot(away, vec2f(own.y, -own.x))) - roadField[k + 2u];
        if (past > 1.0 || p.y > roadField[k + 6u] + 1.0 || p.y < roadField[k + 5u] - 1.0) { continue; }
        let toward = -dot(rd.xz, own);
        let seen = own * select(-1.0, 1.0, toward >= 0.0);
        if (abs(toward) < 0.004 || dot(seen, n.xz) < 0.05) { continue; }
        let cost = abs(dot(away, own) + 1.4) + max(past, 0.0);
        if (cost < best) { best = cost; found = vec3f(seen.x, 0.0, seen.y); }
      }
    }
  }
  // Beyond the 64 m near field, fall back to the far outer wall field for level-1 mirror glass (#2580).
  if (best >= 4.0 && arrayLength(&roadField) >= ${FAR_WALL_AT + FAR_WALL_WORDS}u && roadField[${FAR_WALL_AT + 2}] == ${FAR_WALL_SIDE}.0) {
    let corner = vec2i(i32(roadField[${FAR_WALL_AT}]), i32(roadField[${FAR_WALL_AT + 1}]));
    let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
    let local = vec2i(floor(p.xz));
    if (all(local >= vec2i(0)) && all(local < vec2i(${FAR_WALL_BIN * FAR_WALL_SIDE}))) {
      let bin = local / ${FAR_WALL_BIN};
      let list = u32(roadField[${FAR_WALL_AT + 4} + bin.y * ${FAR_WALL_SIDE} + bin.x]);
      let first = ${FAR_WALL_AT}u + list / ${FAR_WALL_SLOTS}u;
      let count = list % ${FAR_WALL_SLOTS}u;
      let planes = ${FAR_WALL_AT}u + u32(roadField[${FAR_WALL_AT + 3}]);
      var fBest = 6.0;
      for (var i = 0u; i < count; i++) {
        let k = planes + u32(roadField[first + i]) * ${FAR_WALL_PLANE}u;
        // (A slope, or a machine on a roof.)
        if (roadField[k + 7u] > 0.0 || roadField[k + 10u] >= ${HEAD_MACHINE}.0) { continue; }
        let own = vec2f(roadField[k + 3u], roadField[k + 4u]);
        let away = p.xz - vec2f(roadField[k], roadField[k + 1u]);
        let past = abs(dot(away, vec2f(own.y, -own.x))) - roadField[k + 2u];
        if (past > 2.0 || p.y > roadField[k + 6u] + 2.0 || p.y < roadField[k + 5u] - 2.0) { continue; }
        let toward = -dot(rd.xz, own);
        let seen = own * select(-1.0, 1.0, toward >= 0.0);
        if (abs(toward) < 0.004 || dot(seen, n.xz) < 0.05) { continue; }
        let cost = abs(dot(away, own) + 1.0) + max(past, 0.0);
        if (cost < fBest) { fBest = cost; found = vec3f(seen.x, 0.0, seen.y); }
      }
    }
  }
  return found;
}
fn wallBits(metaValue: f32) -> u32 {
  // Eighths of a turn, centred so a wall on an axis never straddles two.
  return 0x20000000u | (((((((u32(abs(metaValue)) - 1u) & 4095u) + 256u) >> 9u) & 3u)) << 30u);
}
`

/**
 * Far outer wall and roof plane projection for levels 1..5 (#2580). Included alongside `WALL_SURFACE` in `march-trace/vis.ts`.
 * - Vertical walls (`slope <= 0`): slides the primary hit to the building's exact plane, adopts its normal (full shade bits ->
 *   no level-0 belt/cornice contact shade), and re-samples the outermost wall cell so window edges and floor bands stay straight.
 * - The heads of flat roofs' walls and the larger machines (#2840): thin boxes, met exactly whatever cells they are made of
 *   (`headHit`). A look that misses the box goes on past its cells.
 * - Pitched roof slopes (`slope > 0`): projects roof covering hits onto the exact 3D slope plane with packed 3D normal (`packed < 0`),
 *   falling back to the plane's normal at silhouettes while leaving dormers, chimneys and hatches as cells.
 * Single-exit for Metal AGX compile hygiene.
 */
export const FAR_WALL_SURFACE = /* wgsl */ `
// \`over\`: 0, or how far along the ray it goes on, having met a cell that stands out of its wall where the wall itself is no more.
// \`by\` is then the side it goes on by.
struct FarWallRes { t: f32, packed: f32, cell: vec3i, kind: u32, face: u32, over: f32, by: u32 }
// Whether a wall ends in a cornice or an eave, and no flat edge: -1, or the lowest bit of the number that also says where its
// uprights stand (core/src/houses/general.rs \`Bars::code\`: under -3).
fn wallCrowned(slope: f32) -> bool { return slope == -1.0 || (slope < -3.5 && (u32(-slope) & 1u) != 0u); }
// Where to look for what is at \`u\` along such a wall (dm from its middle). In great cells a pier or a fin is a whole cell wide at
// least, whatever it is near by: 80 cm for 30, and a tower's front grew paler at every step away from it. What is over the
// upright's own width is taken from beside it. As \`far_bays\` there has it: the same least, the same bays too narrow for one.
fn wallUpright(slope: f32, u: f32, n: vec2f, cellDm: f32) -> f32 {
  if (slope > -3.5) { return u; }
  let code = u32(-slope) - 4u;
  let c = cellDm * 4.0;
  let bay = f32((code >> 10u) & 511u) * 2.0;
  let wide = f32(code >> 19u) * 2.0;
  let least = select(select(0.0, max(wide, c), wide * 2.0 >= c), max(wide, c), (code & 2u) != 0u);
  let post = max(least, c / max(abs(n.x), abs(n.y)));
  if (least == 0.0 || bay < least * 3.0 || bay * 5.0 < post * 13.0) { return u; }
  let at = u * 4.0 / bay - f32((code >> 2u) & 255u) / 256.0;
  let off = (at - round(at)) * bay;
  if (abs(off) <= wide * 0.5) { return u - off * 0.25; }
  let away = min(max(abs(off), (post + c * (abs(n.x) + abs(n.y))) * 0.5 + 0.05 * c), bay * 0.5);
  return u + (select(-away, away, off >= 0.0) - off) * 0.25;
}
// What is thin on a front, drawn line by line (core/src/houses/general.rs \`Lines\`): \`kind\` is 0 where the look at \`u\` along the wall
// and \`y\` (dm) meets none, \`out\` is how far before the wall it meets one, \`side\` is 1 or -1 where that is a fin's side that looks up
// or down the wall. \`way\` is how far along the wall the look goes for each dm in, \`px\` how wide a pixel is there.
struct FrontLine { kind: u32, out: f32, side: f32 }
fn frontLine(at: u32, slope: f32, base: f32, top: f32, u: f32, y: f32, way: f32, px: f32, onGlass: bool) -> FrontLine {
  var line = FrontLine(0u, 0.0, 0.0);
  let shape = u32(roadField[at + 1u]);
  let tall = roadField[at + 4u];
  let first = roadField[at + 3u] + max(ceil((base - 2.0 - roadField[at + 3u]) / tall), 0.0) * tall;
  let screen = roadField[at + 5u];
  let deck = roadField[at + 3u] + floor((top - roadField[at + 3u] - 5.0) / tall) * tall;
  let last = select(deck, top, screen > 0.0 && top > screen - 2.0);
  let code = u32(-slope) - 4u;
  let bay = f32((code >> 10u) & 511u) * 0.5;
  let phase = f32((code >> 2u) & 255u) / 256.0;
  let kinds = u32(roadField[at]);
  let postKind = (kinds & 15u) | (((kinds >> 4u) & 255u) << 8u);
  let barKind = ((kinds >> 12u) & 15u) | (((kinds >> 16u) & 255u) << 8u);
  let wide = f32(shape & 31u) * 0.125;
  let out = f32((shape >> 5u) & 31u) * 0.25;
  if (y >= first && y < last) {
    if (wide > 0.0) {
      // From the fins' own front to the wall: the first of them the look goes into, by its front or by its side.
      // Where a glance along the wall has a bay in two or three pixels it is all fins or all wall, whichever is more of it: what
      // was seen between them was a sprinkle of single bright pixels.
      let slant = max(abs(way), 1e-4);
      let share = (slant * out + 2.0 * wide) / bay;
      let whole = select(0.0, 1.0, share > 0.5);
      let deep = clamp((mix(whole, share, smoothstep(2.0, 6.0, bay / (sqrt(1.0 + way * way) * px))) * bay - 2.0 * wide) / slant, 0.0, bay);
      let x = (u - way * out) / bay - phase;
      let ahead = select(x - floor(x), ceil(x) - x, way > 0.0) * bay - wide;
      if (abs(x - round(x)) * bay <= wide) {
        line = FrontLine(postKind, out, 0.0);
      } else if (ahead >= 0.0 && slant * deep >= ahead) {
        line = FrontLine(postKind, max(out - ahead / slant, 0.0), select(1.0, -1.0, way > 0.0));
      }
    }
    // Lines on the wall itself fade where they are a small part of a pixel, or they would crawl.
    let pier = min(f32((shape >> 16u) & 63u) * 0.25, bay / 3.0);
    let x = u / bay - phase;
    if (line.kind == 0u && abs(x - round(x)) * bay <= pier * 0.5 * smoothstep(0.1, 0.35, pier / px)) {
      line.kind = postKind;
    } else if (line.kind == 0u && onGlass) {
      let thin = 0.25 * smoothstep(0.1, 0.35, 0.5 / px);
      let bars = min((shape >> 10u) & 7u, u32(max(bay - pier, 0.0) / 6.0));
      let step = (bay - pier) / f32(bars + 1u);
      let into = fract(x) * bay - 0.5 * pier;
      let bar = clamp(round(into / step), 1.0, max(f32(bars), 1.0)) * step;
      // (As far along as it stands out from the glass.)
      let near = into - way * f32((shape >> 13u) & 7u) * 0.25;
      let storey = u32(roadField[at + 2u]);
      let up = fract((y - roadField[at + 3u]) / tall) * tall;
      let sash = f32((shape >> 22u) & 3u) * 0.25;
      let course = f32((storey >> 14u) & 7u) * 0.25;
      let rows = vec3f(f32(storey & 127u) * 0.25 + 0.5 * sash, tall - f32((storey >> 7u) & 127u) * 0.25 - 0.5 * sash, tall - 0.5 * course);
      let high = vec3f(sash, sash, course);
      let across = any(abs(vec3f(up) - rows) < 0.5 * high * smoothstep(vec3f(0.1), vec3f(0.35), high / px));
      if ((bars > 0u && min(into, near) <= bar + thin && max(into, near) >= bar - thin)
          || (across && y < deck && (storey & 0x20000u) != 0u)) {
        line.kind = barKind;
      }
    }
  }
  return line;
}
// How high a wall with a flat top is seen from below. A look that rises crosses its plane and meets its cells up to 0.7 of one
// further in, and higher: just under the top some of them are met and some are passed over, and the edge was a saw. All of it
// ends where none is passed over.
fn wallHead(k: u32, rd: vec3f, toward: f32, cellDm: f32) -> f32 {
  // (The page knows the head of this one: no cell of it ends the wall lower than it is.)
  if (roadField[k + 10u] != 0.0) { return roadField[k + 6u]; }
  // (Of the others none in cells of 80 cm has a parapet: 1 m of most.)
  let top = roadField[k + 6u] - select(0.0, 10.0, cellDm > 7.0);
  let inner = 0.5 * (abs(roadField[k + 3u]) + abs(roadField[k + 4u])) * cellDm;
  return min(top, round(top / cellDm) * cellDm - inner * min(rd.y / toward, 16.0));
}
// Whether there is nothing where a wall ends: past its end (or its top) at \`q\`, a cell on, just behind its plane.
fn wallEnds(q: vec3f, k: u32, past: bool, above: bool, cellDm: f32, level: u32) -> bool {
  let lv = g.level[level];
  let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
  let tang = vec2f(n.y, -n.x);
  let mid = vec2f(roadField[k], roadField[k + 1u]);
  let u = dot(q.xz - mid, tang);
  // (The cells of a head stand up to a cell over it.)
  let clear = select(1.0, 1.6, roadField[k + 10u] != 0.0) * cellDm;
  let far = select(u, sign(u) * max(abs(u), roadField[k + 2u] + cellDm), past);
  let y = select(q.y, max(q.y, roadField[k + 6u] + clear), above);
  let at = mid + tang * far - n * 0.5 * cellDm;
  let corner = vec2f(roadField[${FAR_WALL_AT}], roadField[${FAR_WALL_AT + 1}]);
  let anchor = vec2f(g.fog.w, g.fogTint.a) / ROAD_UNIT;
  let here = vec3f(at.x + corner.x - anchor.x, y + g.sea / ROAD_UNIT, at.y + corner.y - anchor.y) * ROAD_UNIT;
  let c = vec3i(floor((here - lv.boxMin) * lv.scale));
  return any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize)) || kindExactAt(c, level) == 0u;
}
// The head of a wall is a thin box: from its outer plane \`thick\` in, from the deck to the top. So is a machine on a roof. In cells
// of 20 cm and up a turned one is a row of teeth, so its cells only say that it is there: \`at\` is how far on from the hit the look
// meets the nearest such box (1e9: none), \`on\` how far on it is past the cells of the one that the hit is of, or 0 where it is of none.
// Where it comes down beside the head's inner side, on cells of the wall or on none, \`floor\` is what the deck is of, \`cell\` one of its
// cells and \`down\` how far on it is.
struct HeadRes { at: f32, n: vec3f, kind: u32, cell: vec3i, on: f32, by: u32, floor: u32, down: f32 }
fn headKind(code: u32) -> u32 { return (code & 15u) | ((code >> 4u) << 8u); }
fn headHit(rd: vec3f, p: vec3f, cell: vec3i, level: u32, kind: u32, face: u32, first: u32, count: u32, planes: u32, corner: vec2i) -> HeadRes {
  var res = HeadRes(1e9, vec3f(0.0), 0u, cell, 0.0, 0u, 0u, 1e9);
  let lv = g.level[level];
  let c = 1.0 / (lv.scale * ROAD_UNIT);
  let mid = vec3f((vec2f(cell.xz) + 0.5) * c - vec2f(corner), (f32(cell.y) + 0.5) * c);
  var won = 0u;
  var own = 0u;
  var aside = vec2f(0.0);
  var under = false;
  for (var i = 0u; i < count; i++) {
    let k = planes + u32(roadField[first + i]) * ${FAR_WALL_PLANE}u;
    let told = u32(roadField[k + 10u]);
    if (told == 0u) { continue; }
    let top = roadField[k + 6u];
    let deck = top - f32((told >> 7u) & 1023u) * 0.25;
    // A deck is as high as its cells are: from there on up is the head.
    let low = (floor(deck / c - 0.499) + 1.0) * c;
    if (mid.z < low - 1.5 * c || mid.z > top + 1.5 * c) { continue; }
    let thick = f32(told & 127u) * 0.25;
    let sort = told >> 17u;
    let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
    let tang = vec2f(n.y, -n.x);
    let half = roadField[k + 2u];
    let base = vec2f(roadField[k], roadField[k + 1u]);
    // Out of the plane, up, and along it.
    let a = vec3f(dot(p.xz - base, n), p.y, dot(p.xz - base, tang));
    let m = vec3f(dot(mid.xy - base, n), mid.z, dot(mid.xy - base, tang));
    var d = vec3f(dot(rd.xz, n), rd.y, dot(rd.xz, tang));
    d = select(d, vec3f(1e-5), abs(d) < vec3f(1e-5));
    let deep = select(max(thick, c), thick, sort == 2u);
    let kinds = u32(roadField[k + 9u]);
    let isKind = (kind & 0xff0fu) == headKind(kinds & 4095u) || (kind & 0xff0fu) == headKind(kinds >> 12u);
    // Whether the cell met is one the head is made of.
    let isOf = isKind && m.x > -deep - 0.1 && m.x < 0.1 && m.y > low && m.y < top + 0.55 * c
      && abs(m.z) < half + select(1.5 * c, 0.1, sort == 2u);
    if (isOf) {
      // On past all of them, or down to the deck.
      let far = max(half, abs(m.z)) + 0.72 * c;
      let e = (select(vec3f(-deep - 0.72 * c, low, -far), vec3f(0.72 * c, top + 1.05 * c, far), d > vec3f(0.0)) - a) / d;
      let on = min(e.x, min(e.y, e.z));
      if (on > res.on) {
        res.on = on;
        res.by = select(select(select(5u, 6u, rd.z > 0.0), select(1u, 2u, rd.x > 0.0), abs(rd.x) > abs(rd.z)), select(3u, 4u, d.y > 0.0), on == e.y);
      }
    }
    let down = (low - a.y) / d.y;
    let foot = a + d * down;
    if (sort != 2u && d.y < 0.0 && foot.x > -deep - 0.72 * c && foot.x < -thick && abs(foot.z) < half) {
      aside -= n * (1.25 * c + deep + foot.x);
      res.down = down;
      under = under || (face == 3u && isKind && abs(down * d.y) < 0.1 * c);
    }
    let lo = (vec3f(-thick, low, -half - 0.02) - a) / d;
    let hi = (vec3f(0.0, top, half + 0.02) - a) / d;
    let near = min(lo, hi);
    let s = max(near.x, max(near.y, near.z));
    let end = max(lo, hi);
    // (Not one the look came through long ago, and never from under it.)
    if (s >= min(end.x, min(end.y, end.z)) || s >= res.at || s < -8.0 * c || (s == near.y && d.y > 0.0)) { continue; }
    let q = a + d * s;
    // (What the front of a screen is of the cells say, and so they do of the wall under the head.)
    if (s == near.x && d.x < 0.0 && (sort == 1u || q.y < deck)) { continue; }
    res.at = s;
    res.n = select(select(vec3f(tang.x, 0.0, tang.y) * -sign(d.z), vec3f(n.x, 0.0, n.y) * -sign(d.x), s == near.x), vec3f(0.0, 1.0, 0.0), s == near.y);
    // A cap of 7 cm is as much of its sides, and a machine stands on a curb of 20.
    let isCap = select(q.y > top - 0.75, q.y > deck + 2.0, sort == 2u) || s == near.y;
    res.kind = headKind(select(kinds >> 12u, kinds & 4095u, isCap));
    won = k;
    own = select(0u, k, isOf);
  }
  if (won == 0u || res.at > max(res.on, 0.02)) {
    res.at = 1e9;
  } else if (own != won) {
    // It met another's cell, or came through between two of these: it is there if one of its own is, across it here.
    let n = vec2f(roadField[won + 3u], roadField[won + 4u]);
    let told = u32(roadField[won + 10u]);
    let thick = f32(told & 127u) * 0.25;
    var q = p + rd * res.at;
    // (A machine is as high as the middles of its cells: its top row may have none.)
    if ((told >> 17u) == 2u) { q.y = min(q.y, roadField[won + 6u] - 0.52 * c); }
    let o = dot(q.xz - vec2f(roadField[won], roadField[won + 1u]), n);
    let into = n * (-0.5 * select(max(thick, c), thick, (told >> 17u) == 2u) - o);
    let axis = select(vec2f(0.0, c), vec2f(c, 0.0), abs(n.x) >= abs(n.y));
    var live = false;
    for (var i = 0; i < 3 && !live; i++) {
      let at = vec3f(q.x + into.x, q.y, q.z + into.y) + vec3f(axis.x, 0.0, axis.y) * f32(select(1 - 2 * (i & 1), 0, i == 0));
      let there = vec3i(floor(vec3f(at.x + f32(corner.x), at.y, at.z + f32(corner.y)) / c)) - lv.cells;
      if (all(there >= vec3i(0)) && all(there < vec3i(lv.boxSize)) && kindExactAt(there, level) != 0u) {
        live = true;
        res.cell = there + lv.cells;
      }
    }
    if (!live) { res.at = 1e9; }
  }
  if (res.at > 1e8 && res.down < 1e8 && (under || (res.on > 0.0 && res.by == 3u && abs(res.on - res.down) < 0.1 * c))) {
    let q = p + rd * res.down;
    let there = vec3i(floor(vec3f(q.x + aside.x + f32(corner.x), q.y - 0.5 * c, q.z + aside.y + f32(corner.y)) / c)) - lv.cells;
    if (all(there >= vec3i(0)) && all(there < vec3i(lv.boxSize))) {
      let live = kindExactAt(there, level);
      if ((live & 80u) == 0u && (live & 15u) >= 7u) { res.floor = live; res.cell = there + lv.cells; }
    }
  }
  return res;
}
fn farWallHit(rd: vec3f, t: f32, cell: vec3i, level: u32, kind: u32, face: u32) -> FarWallRes {
  var res = FarWallRes(t, 0.0, cell, kind, face, 0.0, face);
  let stuff = kind & 15u;
  let wallKind = (stuff >= 7u && stuff <= 12u) || stuff == 14u;
  let onSide = face != 0u && face != 3u && face != 4u;
  // (Under a cell of the wall as on top of one: from the street a tower's bands had a row of dark steps along them.)
  let under = face == 4u;
  let onTop = face == 3u || under;
  if (level >= 1u && level <= 5u && (kind & 80u) == 0u && wallKind && (onSide || onTop)
      && arrayLength(&roadField) >= ${FAR_WALL_AT + FAR_WALL_WORDS}u && roadField[${FAR_WALL_AT + 2}] == ${FAR_WALL_SIDE}.0) {
    let lv = g.level[level];
    let cellDm = 1.0 / (lv.scale * ROAD_UNIT);
    let cellDmI = max(i32(round(cellDm)), 1);
    let corner = vec2i(i32(roadField[${FAR_WALL_AT}]), i32(roadField[${FAR_WALL_AT + 1}]));
    let local = cell.xz * cellDmI - corner;
    if (all(local >= vec2i(0)) && all(local < vec2i(${FAR_WALL_BIN * FAR_WALL_SIDE}))) {
      let bin = local / ${FAR_WALL_BIN};
      let list = u32(roadField[${FAR_WALL_AT + 4} + bin.y * ${FAR_WALL_SIDE} + bin.x]);
      let count = list % ${FAR_WALL_SLOTS}u;
      if (count > 0u) {
        let first = ${FAR_WALL_AT}u + list / ${FAR_WALL_SLOTS}u;
        let planes = ${FAR_WALL_AT}u + u32(roadField[${FAR_WALL_AT + 3}]);
        let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
        let world = (g.eye + rd * t) / ROAD_UNIT;
        let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
        let middle = vec2f(local) + 0.5 * cellDm;
        let cellY = (f32(cell.y) + 0.5) * cellDm;
        let faceN3 = unpackFace(face);
        let faceN = faceN3.xz;
        let isRoofMat = stuff == 14u || stuff == 8u;
        let head = headHit(rd, p, cell, level, kind, face, first, count, planes, corner);
        var bestWall = 1e9;
        var shiftWall = 0.0;
        var bestWallPast = 0.0;
        var bestWallOver = 0.0;
        var wonWall = 0u;
        var bestRoof = 1e9;
        var shiftRoof = 0.0;
        var bestRoofPast = 0.0;
        var wonRoof = 0u;
        for (var i = 0u; i < count; i++) {
          let k = planes + u32(roadField[first + i]) * ${FAR_WALL_PLANE}u;
          let pSlope = roadField[k + 7u];
          let pHead = roadField[k + 10u];
          if (pHead >= ${HEAD_MACHINE}.0) { continue; }
          if (pSlope > 0.0) {
            if (!isRoofMat) { continue; }
            let wantStuff = select(14u, 8u, pSlope >= 50.0);
            if (stuff != wantStuff) { continue; }
            let pBase = roadField[k + 5u];
            let pTop = roadField[k + 6u];
            if (cellY < pBase - 1.5 * cellDm || cellY > pTop + 1.5 * cellDm) { continue; }
            let m = select(pSlope, pSlope - 100.0, pSlope >= 50.0);
            let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
            let invLen = inverseSqrt(1.0 + m * m);
            let ny = invLen;
            let nh = m * invLen;
            let n3 = vec3f(n.x * nh, ny, n.y * nh);
            let toward3 = -dot(rd, n3);
            if (toward3 < 0.02 || dot(faceN3, n3) < 0.01) { continue; }
            let pMid = vec2f(roadField[k], roadField[k + 1u]);
            let away = middle - pMid;
            let dIn = -dot(away, n);
            let run = (pTop - pBase) / m;
            if (dIn < -1.1 * cellDm || dIn > run + 1.1 * cellDm) { continue; }
            let halfLen = roadField[k + 2u];
            let tang = vec2f(n.y, -n.x);
            if (abs(dot(away, tang)) > halfLen + 1.1 * cellDm) { continue; }
            let cDist = (cellY - pBase) * ny - dIn * nh;
            if (abs(cDist) > 1.2 * cellDm + 1.5) { continue; }
            let dist = (p.y - pBase) * ny + dot(p.xz - pMid, n) * nh;
            let slide = dist / toward3;
            let q = p + rd * slide;
            let qIn = -dot(q.xz - pMid, n);
            let qU = abs(dot(q.xz - pMid, tang));
            let past = max(qU - halfLen - 0.1 * cellDm, 0.0) + max(max(-qIn - 0.1 * cellDm, qIn - run - 0.1 * cellDm), 0.0);
            let cost = abs(cDist) + 0.15 * abs(slide) + 20.0 * past;
            if (cost < bestRoof) { bestRoof = cost; shiftRoof = slide; bestRoofPast = past; wonRoof = k; }
            continue;
          }
          if (onTop) {
            let pTop = roadField[k + 6u];
            // The top of a cell of the wall itself, below its edge: a floor band's, a sill's. Seen from above, a slanting wall's
            // were a row of steps over every storey. The look goes through the wall's plane, as one that met a cell's side does.
            let ledge = under || p.y < pTop - 0.55 * cellDm;
            if (wallCrowned(pSlope) && !ledge) { continue; }
            if (p.y > pTop + 1.55 * cellDm || p.y < roadField[k + 5u] + cellDm) { continue; }
            let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
            if (pHead == 0.0 && (abs(n.x) < 0.001 || abs(n.y) < 0.001)) { continue; }
            let toward = -dot(rd.xz, n);
            if (toward < 0.015) { continue; }
            let pMid = vec2f(roadField[k], roadField[k + 1u]);
            let awayHit = p.xz - pMid;
            let outHit = dot(awayHit, n);
            if (outHit <= select(0.0, -1.75 * cellDm, ledge) || outHit > 1.15 * cellDm) { continue; }
            let halfLen = roadField[k + 2u];
            let tang = vec2f(n.y, -n.x);
            if (abs(dot(awayHit, tang)) > halfLen + 0.75 * cellDm) { continue; }
            let slide = outHit / toward;
            // (Over its head there is nothing of it.)
            if (pHead != 0.0 && (rd.y <= 0.0 || wallCrowned(pSlope)) && p.y + rd.y * slide > roadField[k + 6u]) { continue; }
            let ahead = p.xz + rd.xz * slide - pMid;
            let past = max(abs(dot(ahead, tang)) - halfLen - 0.05 * cellDm, 0.0);
            let above = select(max(p.y + rd.y * slide - wallHead(k, rd, toward, cellDm), 0.0), 0.0, rd.y <= 0.0 || wallCrowned(pSlope));
            let cost = abs(slide) + 5.0 * above + select(0.0, 1000.0 + 20.0 * past, past > 0.0);
            if (cost < bestWall) { bestWall = cost; shiftWall = slide; bestWallPast = past; bestWallOver = above; wonWall = k; }
          } else {
            let n = vec2f(roadField[k + 3u], roadField[k + 4u]);
            let lean = dot(faceN, n);
            let toward = -dot(rd.xz, n);
            // (A wall that runs with the cells is as flat as they are, but for lines the page has to draw.)
            if (toward < 0.015 || lean < 0.01 || (lean > 0.9995 && roadField[k + 8u] == 0.0 && pHead == 0.0)) { continue; }
            if (cellY < roadField[k + 5u] - cellDm || cellY > roadField[k + 6u] + cellDm) { continue; }
            let pMid = vec2f(roadField[k], roadField[k + 1u]);
            let away = middle - pMid;
            let out = dot(away, n);
            // Projecting cornices, balconies and bays lie more than a cell out of the plane and keep their own cells.
            let inside = out < -1.15 * cellDm || out + lean * cellDm < -0.55 * cellDm;
            if (out > 0.65 * cellDm + 0.5 || out < -3.0 * cellDm) { continue; }
            let halfLen = roadField[k + 2u];
            let tang = vec2f(n.y, -n.x);
            if (abs(dot(away, tang)) > halfLen + 0.75 * cellDm) { continue; }
            let slide = dot(p.xz - pMid, n) / toward;
            // (Over its head there is nothing of it.)
            if (pHead != 0.0 && (rd.y <= 0.0 || wallCrowned(pSlope)) && p.y + rd.y * slide > roadField[k + 6u]) { continue; }
            let ahead = p.xz + rd.xz * slide - pMid;
            let past = max(abs(dot(ahead, tang)) - halfLen - 0.05 * cellDm, 0.0);
            let above = select(max(p.y + rd.y * slide - wallHead(k, rd, toward, cellDm), 0.0), 0.0, rd.y <= 0.0 || wallCrowned(pSlope));
            // (Deeper in there is only the back of the wall's own head, for a look that came in over it, and at its end the steps of
            // the wall round the corner: the last cell of this one may be missing.)
            if (inside && above == 0.0 && (out < -2.0 * cellDm || abs(dot(ahead, tang)) < halfLen - cellDm)) { continue; }
            let cost = abs(slide) + 5.0 * above + select(0.0, 1000.0 + 20.0 * past, past > 0.0);
            if (cost < bestWall) { bestWall = cost; shiftWall = slide; bestWallPast = past; bestWallOver = above; wonWall = k; }
          }
        }
        let wallAhead = wonWall != 0u && bestWallPast <= 0.35 * cellDm && bestWallOver == 0.0;
        if (head.on > 0.0) {
          // (Unless one of these is met first.)
          res.over = t + head.on * ROAD_UNIT;
          res.by = head.by;
        }
        if (head.at < 1e8 && t + head.at * ROAD_UNIT >= 0.05 && (!wallAhead || head.at <= shiftWall + 0.05)) {
          let turn = u32(round(atan2(head.n.x, head.n.z) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
          let up = head.n.y > 0.5;
          let side = select(select(6u, 5u, head.n.z > 0.0), select(2u, 1u, head.n.x > 0.0), abs(head.n.x) >= abs(head.n.z));
          res = FarWallRes(t + head.at * ROAD_UNIT, select(f32(1u + turn + (31u << 12u) + (63u << 17u)), -f32(1u + (1023u << 12u)), up), head.cell, head.kind, select(side, 3u, up), 0.0, face);
        } else if (head.floor != 0u && t + head.down * ROAD_UNIT >= 0.05 && (!wallAhead || head.down <= shiftWall)) {
          res = FarWallRes(t + head.down * ROAD_UNIT, -f32(1u + (1023u << 12u)), head.cell, head.floor, 3u, 0.0, 3u);
        } else if (wonRoof != 0u && (wonWall == 0u || bestRoof <= bestWall)) {
          let pSlope = roadField[wonRoof + 7u];
          let m = select(pSlope, pSlope - 100.0, pSlope >= 50.0);
          let n = vec2f(roadField[wonRoof + 3u], roadField[wonRoof + 4u]);
          let ny = inverseSqrt(1.0 + m * m);
          let turn = u32(round(atan2(n.x, n.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
          let ny10 = clamp(u32(round(ny * 1023.0)), 1u, 1022u);
          let packedRoof = -f32(1u + turn + (ny10 << 12u));
          let canSlide = bestRoofPast <= 0.45 * cellDm && abs(shiftRoof) <= 6.0 * cellDm && t + shiftRoof * ROAD_UNIT >= 0.05;
          let newT = select(t, t + shiftRoof * ROAD_UNIT, canSlide);
          res = FarWallRes(newT, packedRoof, cell, kind, face, 0.0, face);
        } else if (wonWall != 0u && !(face == 3u) && (bestWallPast > 0.0 || bestWallOver > 0.0) && abs(shiftWall) <= 64.0 * cellDm
            && wallEnds(p + rd * shiftWall, wonWall, bestWallPast > 0.0, bestWallOver > 0.0, cellDm, level)) {
          // It goes past the end of the wall, or over its top: what it met is a corner of a cell that stands out of the wall there,
          // and a tower's edges were saws against the sky.
          let rise = select(0.0, (roadField[wonWall + 6u] - p.y) / max(rd.y, 1e-3), bestWallOver > 0.0);
          res.over = max(res.over, t + max(max(shiftWall, rise), 0.0) * ROAD_UNIT);
        } else if (wonWall != 0u && bestWallPast <= 0.35 * cellDm && abs(shiftWall) <= select(16.0, 64.0, roadField[wonWall + 8u] > 0.0) * cellDm && t + shiftWall * ROAD_UNIT >= 0.05) {
          let n = vec2f(roadField[wonWall + 3u], roadField[wonWall + 4u]);
          let tang = vec2f(n.y, -n.x);
          let pMid = vec2f(roadField[wonWall], roadField[wonWall + 1u]);
          let halfLen = roadField[wonWall + 2u];
          let pTop = roadField[wonWall + 6u];
          let pSlope = roadField[wonWall + 7u];
          let qY = p.y + rd.y * shiftWall;
          let yCapBase = ceil((pTop - 0.05) / cellDm) * cellDm;
          let yCap = select(yCapBase, yCapBase + cellDm, p.y >= yCapBase);
          let domStep = select(vec3i(0, 0, select(-1, 1, n.y < 0.0)), vec3i(select(-1, 1, n.x < 0.0), 0, 0), abs(n.x) >= abs(n.y));
          let boxI = vec3i(lv.boxSize);
          let onLedge = under || (onTop && p.y < pTop - 0.55 * cellDm);
          // (Not the roof of a lower wing against the wall, nor a balcony's floor: those go on outward.)
          let beyond = cell - lv.cells - 2 * domStep;
          if (onLedge && (any(beyond < vec3i(0)) || any(beyond >= boxI) || kindExactAt(beyond, level) != 0u)) { return res; }
          if (!onTop && !wallCrowned(pSlope) && rd.y < -0.01 && qY > yCap && p.y < yCap) {
            // Recessed vertical notch whose ray crossed above the flat parapet line: clamp to the horizontal roof cap.
            let shiftTop = (yCap - p.y) / rd.y;
            if (abs(shiftTop) <= 8.0 * cellDm && t + shiftTop * ROAD_UNIT >= 0.05) {
              let qTop = g.eye + rd * (t + shiftTop * ROAD_UNIT)
                - vec3f(n.x * 0.35 * cellDm * ROAD_UNIT, 0.5 * cellDm * ROAD_UNIT, n.y * 0.35 * cellDm * ROAD_UNIT);
              var cTop = vec3i(floor((qTop - lv.boxMin) * lv.scale));
              if (all(cTop >= vec3i(0)) && all(cTop < boxI)) {
                var live = kindExactAt(cTop, level);
                if (live == 0u) {
                  cTop += domStep;
                  if (all(cTop >= vec3i(0)) && all(cTop < boxI)) { live = kindExactAt(cTop, level); }
                }
                let liveStuff = live & 15u;
                if (live != 0u && (live & 80u) == 0u && ((liveStuff >= 7u && liveStuff <= 12u) || liveStuff == 14u || liveStuff == 15u)) {
                  res = FarWallRes(t + shiftTop * ROAD_UNIT, 0.0, cTop + lv.cells, live, 3u, 0.0, face);
                }
              }
            }
          } else {
            let qXZ = p.xz + rd.xz * shiftWall;
            let uQ = dot(qXZ - pMid, tang);
            let inset = min(0.5 * (abs(n.x) + abs(n.y)) * cellDm, halfLen * 0.5);
            let uClamp = clamp(uQ, -(halfLen - inset), halfLen - inset);
            let lined = u32(roadField[wonWall + 8u]);
            let barred = lined == 0u && pSlope < -3.5 && level >= 2u;
            var uSeen = select(uClamp, clamp(wallUpright(pSlope, uClamp, n, cellDm), -(halfLen - inset), halfLen - inset), barred);
            var nextBay = 0.0;
            if (lined != 0u) {
              // What is behind the lines: the middle of the bay, where no cell is of an upright. (Where bays are too narrow for one
              // each in cells of this size some have one that fills them; the next has none.)
              nextBay = f32(((u32(-pSlope) - 4u) >> 10u) & 511u) * 0.5;
              let phase = f32(((u32(-pSlope) - 4u) >> 2u) & 255u) / 256.0;
              if (level >= 3u) { uSeen = clamp((floor(uClamp / nextBay - phase) + 0.5 + phase) * nextBay, -(halfLen - inset), halfLen - inset); }
            }
            let pullXZ = tang * (uSeen - uQ);
            let yNudge = select(0.0, -0.25 * cellDm * ROAD_UNIT, onTop && !onLedge);
            let qPlane = g.eye + rd * (t + shiftWall * ROAD_UNIT) + vec3f(pullXZ.x * ROAD_UNIT, yNudge, pullXZ.y * ROAD_UNIT);
            var cLocal = vec3i(floor((qPlane - lv.boxMin) * lv.scale));
            // (At the end of the box the wall's own cell may be over it: then it is of what was met.)
            let outside = any(cLocal < vec3i(0)) || any(cLocal >= boxI);
            if (outside) { cLocal = cell - lv.cells; }
            {
              // cLocal holds qPlane: its middle is within 0.707 of a cell of the wall's plane. Where it is air, each step along
              // the dominant axis goes at least as far in, and the first cell met is the wall's own or a window's behind it
              // (three steps reach glass a cell deep at any bearing). A flat roof's edge is one step from its plane.
              var live = select(kindExactAt(cLocal, level), kind, outside);
              var inward = 0.0;
              for (var step = select(3, 1, onTop && !onLedge); step > 0 && live == 0u; step--) {
                // (Among uprights straight in, by half a cell: a step along the axis is one sideways too, into the pier beside it.)
                inward += 0.5 * cellDm * ROAD_UNIT;
                cLocal = select(cLocal + domStep, vec3i(floor((qPlane - vec3f(n.x, 0.0, n.y) * inward - lv.boxMin) * lv.scale)), barred);
                if (any(cLocal < vec3i(0)) || any(cLocal >= boxI)) { break; }
                live = kindExactAt(cLocal, level);
              }
              if (lined != 0u && level >= 3u && live != 0u) {
                let kinds = u32(roadField[${FAR_WALL_AT}u + lined]);
                if ((live & 0xff0fu) == ((kinds & 15u) | (((kinds >> 4u) & 255u) << 8u))) {
                  let beside = vec3f(tang.x, 0.0, tang.y) * nextBay * ROAD_UNIT * select(1.0, -1.0, uSeen > 0.0);
                  let c = vec3i(floor((qPlane + beside - vec3f(n.x, 0.0, n.y) * inward - lv.boxMin) * lv.scale));
                  if (all(c >= vec3i(0)) && all(c < boxI)) {
                    let other = kindExactAt(c, level);
                    if ((other & 15u) == 11u) { live = other; cLocal = c; }
                  }
                }
              }
              let liveStuff = live & 15u;
              if (live != 0u && (live & 80u) == 0u && ((liveStuff >= 7u && liveStuff <= 12u) || liveStuff == 14u || liveStuff == 15u)) {
                let toward = -dot(rd.xz, n);
                var line = FrontLine(0u, 0.0, 0.0);
                if (lined != 0u) {
                  line = frontLine(${FAR_WALL_AT}u + lined, pSlope, roadField[wonWall + 5u], pTop, uQ, qY,
                    dot(rd.xz, tang) / toward, (t / ROAD_UNIT + shiftWall) * g.pixel, liveStuff == 11u);
                }
                let own = select(n, tang * line.side, line.side != 0.0);
                let turn = u32(round(atan2(own.x, own.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
                let ownFace = select(select(6u, 5u, own.y > 0.0), select(2u, 1u, own.x > 0.0), abs(own.x) >= abs(own.y));
                res = FarWallRes(t + (shiftWall - line.out / toward) * ROAD_UNIT, f32(1u + turn + (31u << 12u) + (63u << 17u)), cLocal + lv.cells,
                  select(live, line.kind, line.kind != 0u), select(face, ownFace, onTop || line.side != 0.0), 0.0, face);
              }
            }
          }
        }
      }
    }
  }
  return res;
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
 * lamp. An eye on a street has adapted to the sky's blue, which the sky itself keeps. Half, not 0.8 (#2648): at 0.8 every
 * wall in shade was grey, with no cool sky or warm bounce left in it.
 */
export const WALL_LIGHT_WHITEN = 0.5

// Every finish ends the same way: its colour, its class of surface, and which joints lie in it.
const finish = (albedo: string, mat: string) =>
  `result = wallDetailResult(${albedo}, SURFACE_${mat}, tone, bed, seam, seen, ${mat === 'BRICK'});`

/** Cladding at its real size in the wall's own plane, filtered to the pixel. `p` is in 10 cm cells, y over the sea.
 * Needs SURFACE_CLASS_WGSL and the shade's class gates (march-shade/shade-class.ts). Tilt is in (wall tangent, up) order. Joint coverage already includes the visibility fade. */
export const WALL_DETAIL_WGSL = /* wgsl */ `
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
struct WallDetail { albedo: vec3f, rough: f32, porosity: f32, joint: f32, unitHash: f32, tilt: vec2f, seen: f32 }
fn wallGrain(i: f32, j: f32, seed: u32) -> f32 { return surfaceUnitHash(i, j, seed); }
fn wallDetailResult(albedo: vec3f, mat: SurfaceClass, tone: f32, bed: vec3f, seam: vec3f, seen: f32, brick: bool) -> WallDetail {
  let tilt = vec2f(surfaceTilt(mat.tiltStrength, seam.y, seam.z, seen), surfaceTilt(mat.tiltStrength, bed.y, bed.z, seen));
  let joint = max(bed.x, seam.x) * seen;
  let rough = surfaceRoughness(mat, tone, seen, select(0.0, joint, brick));
  return WallDetail(albedo, rough, mat.porosity, joint, tone, tilt, seen);
}
// x is coverage, yz sample the two lips, half a joint width either side.
fn wallJoint(x: f32, size: f32, px: f32) -> vec3f {
  let w = 0.5 * size;
  return vec3f(wallLine(x, size, px), wallLine(x + w, size, px), wallLine(x - w, size, px));
}
fn wallDetail(kind: u32, base: vec3f, p: vec3f, n: vec3f, px: vec2f) -> WallDetail {
  var result: WallDetail;
  let stuff = kind & 15u;
  let ci = (kind >> 8u) & 255u;
  let tangent = vec2f(n.z, -n.x);
  // Whole, not wrapped: any wrap that is not a common multiple of every pitch moves the boards as the eye travels. Over
  // the city an f32 still holds a hundredth of a cell.
  let u = dot(p.xz, tangent) + dot(vec2f(g.fog.w, g.fogTint.a) / ROAD_UNIT, tangent);
  let y = p.y;
  // Weather on a scale of metres, the same on every step of the wall: broad fading (±0.07), and subtle rain runs.
  let broad = soft(vec2f(u, y) / 31.0, 3u) - 0.5;
  let runs = soft(vec2f(u / 5.0, y / 47.0), 5u);
  let worn = broad * 0.14 - smoothstep(0.52, 0.86, runs) * 0.05;
  // Attenuate masonry/board/stucco joints smoothly over 12..25 m so mid/far buildings stay clean beside vehicles (#2648).
  let dist = length(p - vec3f(g.eye.x, g.eye.y - g.sea, g.eye.z) / ROAD_UNIT);
  let distFade = 1.0 - smoothstep(120.0, 250.0, dist);
  var v = 1.0 + worn;
  // Cladding is chosen strictly from material metadata (never inferred from paint hue, #2648).
  if (HAS_MASONRY && stuff == 8u) {
    let row = y / 0.75;
    let across = u / 2.2 + 0.5 * (floor(row) - 2.0 * floor(floor(row) * 0.5));
    let seen = (1.0 - smoothstep(0.35, 1.0, max(px.x / 2.2, px.y / 0.75))) * distFade;
    let tone = wallGrain(floor(across), floor(row), 4u);
    v += tone * 0.15 * seen;
    // One in nine lay nearer the fire. (It was a run of the world's cells, 40 cm long and half as light as the wall: #2580.)
    v -= select(0.0, 0.19, wallGrain(floor(across), floor(row), 21u) > 0.39) * seen;
    let bed = wallJoint(row, 0.14, px.y / 0.75);
    let seam = wallJoint(across, 0.05, px.x / 2.2);
    let joint = max(bed.x, seam.x);
    let bareBrick = mix(base * max(v, 0.2), vec3f(0.50, 0.48, 0.44), joint * 0.32 * seen);
    let paintedBrick = base * max(v - joint * 0.20 * seen, 0.2);
    ${finish('select(paintedBrick, bareBrick, ci == 0u)', 'BRICK')}
  } else if (HAS_MASONRY && stuff == 14u) {
    let row = y / 1.7;
    let jitter = wallGrain(0.0, floor(row), 8u);
    let across = u / 1.5 + jitter * 2.0;
    let seen = (1.0 - smoothstep(0.35, 1.0, max(px.x / 1.5, px.y / 1.7))) * distFade;
    let tone = wallGrain(floor(across), floor(row), 7u);
    v += tone * 0.10 * seen;
    let bed = wallJoint(row, 0.10, px.y / 1.7);
    let seam = wallJoint(across, 0.05, px.x / 1.5);
    v -= (bed.x * 0.18 + seam.x * 0.10) * seen;
    ${finish('base * max(v, 0.2)', 'STONE')}
  } else if ((HAS_SOFT || HAS_SURVEYED) && stuff == 10u) {
    if (ci != 0u) {
      // Painted wood siding: 14 cm lapped clapboards, calmed to subtle hand-finished relief.
      let row = y / 1.4;
      let seen = (1.0 - smoothstep(0.35, 1.0, px.y / 1.4)) * distFade;
      let butt = u / 23.0 + wallGrain(0.0, floor(row), 11u) * 7.0;
      let tone = wallGrain(floor(butt), floor(row), 12u);
      v += (tone * 0.10 + (fract(row) - 0.5) * 0.05) * seen;
      let bed = wallJoint(row, 0.15, px.y / 1.4);
      let seam = wallJoint(butt, 0.006, px.x / 23.0);
      v -= (bed.x * 0.20 + seam.x * 0.12) * seen;
      ${finish('base * max(v, 0.2)', 'PAINTED')}
    } else {
      let across = u / 1.4;
      let tone = wallGrain(floor(across), 0.0, 5u);
      let seen = (1.0 - smoothstep(0.35, 1.0, px.x / 1.4)) * distFade;
      v += tone * 0.08 * seen;
      let bed = vec3f(0.0);
      let seam = wallJoint(across, 0.07, px.x / 1.4);
      ${finish('base * max(v - seam.x * 0.18 * seen, 0.2)', 'WOOD')}
    }
  } else if ((HAS_ROAD || HAS_SURVEYED) && stuff == 7u) {
    let row = y / 6.0;
    let across = u / 12.0 + 0.5 * (floor(row) - 2.0 * floor(floor(row) * 0.5));
    let seen = (1.0 - smoothstep(0.35, 1.0, max(px.x / 12.0, px.y / 6.0))) * distFade;
    let tone = wallGrain(floor(across), floor(row), 9u);
    v += tone * 0.05 * seen;
    let bed = wallJoint(row, 0.03, px.y / 6.0);
    let seam = wallJoint(across, 0.016, px.x / 12.0);
    ${finish('base * max(v - max(bed.x, seam.x) * 0.12 * seen, 0.2)', 'CONCRETE')}
  } else if (HAS_MASONRY) {
    // Plain and painted plaster walls are hand-troweled stucco regardless of paint hue: one skin, with no joints in it. Drawn
    // with a course every 40 cm (as it was till #2580) a house of plaster stood there as a wall of concrete blocks.
    let seen = (1.0 - smoothstep(0.35, 1.0, px.y / 4.0)) * distFade;
    let tone = soft(vec2f(u / 7.0, y / 3.0), 9u) - 0.5;
    v += tone * 0.06 * seen;
    let bed = vec3f(0.0);
    let seam = vec3f(0.0);
    let grain = (soft(vec2f(u, y) * 1.9, 13u) - 0.5) * 0.06 * (1.0 - smoothstep(0.2, 0.7, max(px.x, px.y))) * distFade;
    ${finish('base * max(v + grain, 0.2)', 'STUCCO')}
  }
  return result;
}
`
