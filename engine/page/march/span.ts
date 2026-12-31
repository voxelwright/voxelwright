// A bridge's roadway as it was built (#2325). Its cells are plain ones and climb a step at a time; the core has the line
// the deck was made from (`hero_line`), and the visibility pass lays what a ray meets of those steps onto it, as
// road-surface.ts lays a street onto its survey. Nothing is told finer for it, so the near roadway keeps the flat fill
// (march-trace/vis.ts `cs_vis_flat`), and far cells, 40 cm tall, are as smooth as near ones and hold cars at their wheels.
import type { SpanLights } from './span-light.ts'

/**
 * At how many places along the roadway its middle, its height and how they change are told. A bridge is straight and bends
 * where it comes ashore, so there are three stretches of them: a cubic through them is within 6 mm of it in height and 3 cm
 * across (test/span-deck.mjs). (In height it has to be that near: by it is told which cell of a column is the deck's top.)
 */
const BEND = 36, STRAIGHT = 128
/** How far into its straight the close knots go on, metres. */
const INTO = 100
const KNOTS = BEND + STRAIGHT + BEND
/** The most lines painted along it. */
const MARKS = 6
/** What the core tells of each (`hero_mark`). */
const MARK_VALUES = 7
/** Floats of `Globals.span`. */
export const SPAN_F32 = (3 + KNOTS + MARKS * 2) * 4

interface SpanCore {
  hero_line(sort: number, u: number, which: number): number
  hero_mark(sort: number, i: number, which: number): number
}

export interface Span {
  /** Its foot's middle, world cells, and its way along, a unit vector (x, z). */
  readonly at: readonly [number, number, number]
  readonly along: readonly [number, number]
  /** From where to where along it the roadway is told (m), and between which two places it is straight. */
  readonly from: number
  readonly to: number
  readonly straight: readonly [number, number]
  /** Knot by knot how far across its middle is, how high (m), and how much those change in a metre. */
  readonly road: Float32Array
  /** The lines painted on it, on both sides of its middle: how far out, half how wide, its middle along and half how long (m), how far on the next, how many, its kind. */
  readonly marks: readonly (readonly number[])[]
  /** From where to where every one of them is told: past that its cells' own paint is right (the Marin end's turnaround). */
  readonly painted: readonly [number, number]
  /** How it is lit by night, or null where it is not. */
  readonly lights: SpanLights | null
}

/** Its knots, stretch by stretch: where each starts, how far apart they are, the first of them and how many. */
function stretches({ from, to, straight: [a, b] }: Pick<Span, 'from' | 'to' | 'straight'>): { start: number; each: number; first: number; count: number }[] {
  return [[from, a, 0, BEND], [a, b, BEND, STRAIGHT], [b, to, BEND + STRAIGHT, BEND]].map(([start, end, first, count]) => ({ start, each: Math.max(end - start, 0.001) / (count - 1), first, count }))
}

/** The roadway a landmark carries, or null where the core has no line of one. */
export function spanOf(core: SpanCore, sort: number, at: readonly [number, number, number], turn: number, lights: SpanLights | null = null): Span | null {
  const from = core.hero_line(sort, 0, 2), to = core.hero_line(sort, 0, 3)
  if (!(to > from)) return null
  const line = (u: number, which: number) => core.hero_line(sort, Math.max(from, Math.min(to - 0.01, u)), which)
  const middle = line((from + to) / 2, 0), bent = (u: number) => Math.abs(line(u, 0) - middle) > 0.005
  // (From the middle out: the line crosses the straight one on its way into a bend.)
  const straight: [number, number] = [(from + to) / 2, (from + to) / 2]
  while (straight[0] > from && !bent(straight[0])) straight[0] = Math.max(from, straight[0] - 1)
  while (straight[1] < to && !bent(straight[1])) straight[1] = Math.min(to, straight[1] + 1)
  // (Its grade changes a little farther out than it turns.)
  if (straight[1] - straight[0] > INTO * 3) { straight[0] += INTO; straight[1] -= INTO }
  const road = new Float32Array(KNOTS * 4)
  for (let i = 0; i < KNOTS; i++) {
    const { start, each, first } = stretches({ from, to, straight }).find((s) => i < s.first + s.count)!
    const u = start + each * (i - first), low = Math.max(from, u - 1), high = Math.min(to - 0.01, u + 1)
    for (const which of [0, 1]) {
      road[i * 4 + which] = line(u, which)
      road[i * 4 + 2 + which] = (line(high, which) - line(low, which)) / (high - low)
    }
  }
  const marks: number[][] = []
  while (marks.length < MARKS && core.hero_mark(sort, marks.length, 0) >= 0) marks.push(Array.from({ length: MARK_VALUES }, (_, which) => core.hero_mark(sort, marks.length, which)))
  const painted: [number, number] = [Math.max(from, ...marks.map(([, , middle, long]) => middle - long)), Math.min(to, ...marks.map(([, , middle, long, every, count]) => middle + every * (count - 1) + long))]
  return road.every(Number.isFinite) ? { at, along: [Math.cos(turn), Math.sin(turn)], from, to, straight, road, marks, painted, lights } : null
}

/** Writes `Globals.span` at `to`: nothing where there is no bridge. */
export function packSpan(f: Float32Array, to: number, span: Span | null, anchor: readonly number[]): void {
  f.fill(0, to, to + SPAN_F32)
  if (!span) return
  const { at, along } = span
  f.set([at[0] - anchor[0], at[1] - anchor[1], at[2] - anchor[2], 1, along[0], along[1], span.from, span.to, ...span.straight, ...span.painted], to)
  f.set(span.road, to + 12)
  span.marks.forEach(([out, half, middle, long, every, count, kind], i) => f.set([out, half, kind, every, middle, long, count, 0], to + 12 + KNOTS * 4 + i * 8))
}

/** Where the roadway is at `u`, as the shader has it: how far across the bridge its middle is, how high (m), its grade and how it turns. */
export function roadAt(span: Span, u: number): [number, number, number, number] {
  const { start, each, first, count } = stretches(span)[u < span.straight[0] ? 0 : u > span.straight[1] ? 2 : 1]
  const f = Math.max(0, Math.min(count - 1, (u - start) / each)), i = Math.min(count - 2, Math.floor(f)), t = f - i
  const at = (axis: number): [number, number] => {
    const [b, c, m0, m1] = [0, 4, 2, 6].map((k) => span.road[(first + i) * 4 + k + axis] * (k % 4 ? each : 1))
    const cubic = 2 * b - 2 * c + m0 + m1, square = 3 * c - 3 * b - 2 * m0 - m1
    return [((cubic * t + square) * t + m0) * t + b, ((3 * cubic * t + 2 * square) * t + m0) / each]
  }
  const [across, turn] = at(0), [height, grade] = at(1)
  return [across, height, grade, turn]
}

/** `Globals.span`, for wgsl-lib.ts `GLOBALS`. */
export const SPAN_STRUCT = /* wgsl */ `
struct Span {
  at: vec4f, // its foot's middle (as the eye is measured), w: 1 where there is one
  axis: vec4f, // its way along (x, z); from where to where the roadway is told, m
  straight: vec4f, // between which two places it is straight; between which two all its lines are told
  road: array<vec4f, ${KNOTS}>, // where the roadway's middle is across it, how high, and how much those change in a metre
  marks: array<vec4f, ${MARKS * 2}>, // a painted line: how far out, half its width, its kind, how far on the next; its middle along, half its length, how many
}
`

/** The roadway's line (needs `g`). */
export const SPAN_LINE = /* wgsl */ `
// Where the roadway's middle is across the bridge at \`u\`, how high, its grade, and how it turns (span.ts \`roadAt\`).
fn spanRoad(u: f32) -> vec4f {
  var ends = vec2f(g.span.straight.xy);
  var first = ${BEND}u;
  var last = ${STRAIGHT - 1}.0;
  if (u < ends.x) { ends = vec2f(g.span.axis.z, ends.x); first = 0u; last = ${BEND - 1}.0; }
  else if (u > ends.y) { ends = vec2f(ends.y, g.span.axis.w); first = ${BEND + STRAIGHT}u; last = ${BEND - 1}.0; }
  let each = max(ends.y - ends.x, 0.001) / last;
  let f = clamp((u - ends.x) / each, 0.0, last);
  let i = min(floor(f), last - 1.0);
  let t = f - i;
  let a = g.span.road[first + u32(i)];
  let b = g.span.road[first + u32(i) + 1u];
  let m0 = a.zw * each;
  let m1 = b.zw * each;
  let cubic = 2.0 * (a.xy - b.xy) + m0 + m1;
  let square = 3.0 * (b.xy - a.xy) - 2.0 * m0 - m1;
  return vec4f(((cubic * t + square) * t + m0) * t + a.xy, (((3.0 * cubic * t + 2.0 * square) * t + m0) / each).yx);
}
// A direction along the bridge, up, and across it.
fn spanTurn(d: vec3f) -> vec3f { return vec3f(d.x * g.span.axis.x + d.z * g.span.axis.y, d.y, d.z * g.span.axis.x - d.x * g.span.axis.y); }
`

/**
 * What a ray meets of the deck's steps, laid onto the deck: how far along the ray, and the grade as `roadHit` packs it
 * (road-surface.ts), 0 where it met something else. Its cells round the deck to the nearest, so only the one cell of a column
 * whose middle is the last under the deck can be its top or a riser: a rail, a post and the barrier stand on it and are of
 * other stuff or in the middle, a hole of a single cell shows the next one, and the plaza's cross-fall is the ground's own to grade.
 *
 * Seen from low down the deck is a good half metre nearer or farther than the step, so what is painted there is another
 * column's to say: `deckCell` and `deckKind` are of the column stood on, out of the live tree (needs `kindExactAt`). Where
 * that column is cut away, the step stays as it was met. The lines painted along it are drawn where they are, not where
 * its cells are: straight on a deck that is turned from their grid, and as thin a kilometre on.
 */
export const SPAN_DECK = /* wgsl */ `
var<private> deckCell: vec3i;
var<private> deckKind: u32;
fn deckStuff(kind: u32) -> bool { let stuff = kind & 15u; return stuff == 6u || stuff == 7u || stuff == 9u; }
// What is painted \`off\` the roadway's middle at \`u\`, or its blacktop, where a cell of it is \`made\`.
fn deckPaint(u: f32, off: f32, made: u32) -> u32 {
  if (u < g.span.straight.z || u > g.span.straight.w) { return made; }
  var paint = 6u;
  var ours = (made & 15u) == 6u;
  for (var i = 0u; i < ${MARKS}u; i++) {
    let a = g.span.marks[i * 2u];
    let b = g.span.marks[i * 2u + 1u];
    if (a.y <= 0.0) { break; }
    let kind = u32(a.z);
    ours = ours || made == kind;
    let along = u - b.x - a.w * clamp(round((u - b.x) / max(a.w, 0.001)), 0.0, b.z - 1.0);
    if (abs(off - a.x) < a.y && abs(along) < b.y) { paint = kind; }
  }
  return select(made, paint, ours);
}
// How far the deck is over the middle of a cell of a level's box, \`road\` its line at \`u\`, a few metres away at most.
fn deckOver(cell: vec3f, level: u32, u: f32, road: vec4f) -> f32 {
  let mid = spanTurn(g.level[level].boxMin + (cell + 0.5) / g.level[level].scale - g.span.at.xyz) * (0.1 / ROAD_UNIT);
  return road.y + road.z * (mid.x - u) - mid.y;
}
// Whether a cell may be a deck's at all, before a ray to it is made: nearly none in a city is.
fn deckMayBe(cell: vec3i, level: u32, kind: u32) -> bool {
  if (g.span.at.w <= 0.0 || level > 4u || !deckStuff(kind)) { return false; }
  let at = spanTurn(g.level[level].boxMin + vec3f(cell - g.level[level].cells) / g.level[level].scale - g.span.at.xyz) * (0.1 / ROAD_UNIT);
  return at.x > g.span.axis.z - 3.0 && at.x < g.span.axis.w + 3.0 && abs(at.z) < 113.0;
}
fn deckHit(rd: vec3f, t: f32, cell: vec3i, level: u32, kind: u32, face: u32) -> vec2f {
  let none = vec2f(t, 0.0);
  deckCell = cell;
  deckKind = kind & 0xffbfu; // (No longer a cell of finer ones.)
  if (g.span.at.w <= 0.0 || level > 4u || face == 4u || !deckStuff(kind)) { return none; }
  let q = spanTurn(g.eye + rd * t - g.span.at.xyz) * (0.1 / ROAD_UNIT);
  if (q.x <= g.span.axis.z || q.x >= g.span.axis.w || abs(q.z) > 110.0) { return none; }
  let road = spanRoad(q.x);
  let off = abs(q.z - road.x);
  let size = 0.1 * f32(1u << level);
  let lv = g.level[level];
  if (off > 14.0 || ((kind & 15u) != 6u && off < 0.3 + size)) { return none; }
  // Its top cell, whose middle is under the deck and the next one's is not: the layer under it, laid bare, is a hole.
  let slack = 0.006 / size;
  let deep = deckOver(vec3f(cell - lv.cells), level, q.x, road) / size;
  if (deep < -slack || deep > 1.0 + slack) { return none; }
  let d = spanTurn(rd);
  // (Along the deck there is no telling how far: what is met stays where it was met.)
  let toward = road.z * d.x - d.y;
  let shift = clamp(select(0.0, (q.y - road.y) / toward, toward > 0.002), -30.0, 30.0);
  let on = max(t + shift * 10.0 * ROAD_UNIT, 0.05);
  var column = vec3i(floor((g.eye + rd * on - lv.boxMin) * lv.scale));
  if (any(column.xz + lv.cells.xz != cell.xz) && all(column.xz > vec2i(0)) && all(column.xz < vec2i(lv.boxSize.xz))) {
    let tall = deckOver(vec3f(vec2f(column.xz), 0.0).xzy, level, q.x, road) / size;
    column.y = i32(ceil(tall)) - 1;
    if (column.y < 1 || column.y >= i32(lv.boxSize.y)) { return none; }
    var stands = kindExactAt(column, level);
    // (Where the deck is at the very middle of a cell the core may have rounded the other way; and it bends a little on the way there.)
    if (stands == 0u && tall - f32(column.y) < slack + 0.0003 * shift * shift / size) { column.y -= 1; stands = kindExactAt(column, level); }
    if (stands == 0u) { return none; }
    if (deckStuff(stands)) { deckCell = column + lv.cells; deckKind = stands & 0xffbfu; }
  }
  let to = spanTurn(g.eye + rd * on - g.span.at.xyz) * (0.1 / ROAD_UNIT);
  deckKind = deckPaint(to.x, abs(to.z - road.x - road.w * (to.x - q.x)) / sqrt(1.0 + road.w * road.w), deckKind);
  let grade = vec2u(round(clamp(road.z * g.span.axis.xy * 1800.0 + 1024.0, vec2f(0.0), vec2f(2047.0))));
  return vec2f(on, f32(1u + grade.x + (grade.y << 11u)));
}
`
