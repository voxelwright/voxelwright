// How a lit bridge looks by night (#2325): the lamps along its roadway, the floodlights that climb its towers, and both of
// them drawn out down the water. The core says where they stand (`hero_light`, `hero_line`, baked with the bridge); one
// rule here lights whatever is there, the march's cells and the far model's faces alike.
//
// Near the eye the lamps are the street's own local lights (`spanLamps`), so they light cars and people and shine in a wet
// road as every street lamp does. Past `near` they hand over to the rule, lamp by lamp, at the same strength.
import type { LocalLightSink } from '../lights.ts'
import { LOCAL_DIFFUSE_KNEE, LOCAL_DIFFUSE_SLOPE } from '../march-shade-wgsl.ts'
import { roadAt, type Span } from './span.ts'

/** How many uprights are floodlit, and how many numbers the core has of each. */
const UPRIGHTS = 6, UPRIGHT = 6
/** What the core's list starts with: the lamps' first places, spacing, count, height and reach out, and the lit road's ends. */
const HEAD = 8
/** Floats of `Globals.spanLit`. */
export const SPAN_LIT_F32 = (4 + UPRIGHTS * 2) * 4

/** A lamp's light on what is under it, as every street lamp's (lights.ts `addStreetLamps`): how far it reaches and where it is half as strong (cells). */
const LAMP_RANGE = 215, LAMP_HALF = 82, LAMP_OUTER = -0.05, LAMP_INNER = 0.58
/** How much of a lamp's glint a face shows: the rails' flat tops, their paint all one plane, are no mirrors. */
const LAMP_GLOSS = 0.07
/** The lamps' light, sodium amber, and the towers' floodlight, paler, so that the orange steel turns gold under it. Linear. */
const LAMP_LIGHT = [32, 16.5, 2] as const
const FLOOD_LIGHT = [3.7, 2.9, 0.7] as const

export interface SpanLights {
  /** The core's list (`hero_light`): m, but for a count and a strength. */
  readonly list: readonly number[]
  /** Its red lights: how far across it they stand, on either side, and where along it and how high each is (m). */
  readonly red: { readonly across: number; readonly at: readonly (readonly [number, number])[] }
  /** Where the local lights begin and end handing over to the rule, cells from the eye. */
  near: readonly [number, number]
}

/** A landmark's lights as the core has them, or null where it has none. */
export function spanLightsOf(core: { hero_light(sort: number, which: number): number }, sort: number): SpanLights | null {
  const list: number[] = []
  for (let v = core.hero_light(sort, 0); Number.isFinite(v); v = core.hero_light(sort, list.length)) list.push(v)
  const reds = HEAD + UPRIGHTS * UPRIGHT
  if (list.length <= reds || (list.length - reds) % 2 !== 1) return null
  // Its lamps are gone through one by one, every frame: a list that says there are a thousand million is a broken pack.
  const [first0, first1, step, count, , , from, to] = list
  if (!(step >= 1 && Number.isInteger(count) && count >= 1 && Math.min(first0, first1) >= from && Math.max(first0, first1) + (count - 1) * step <= to && to - from < 1e4)) return null
  return { list, red: { across: list[reds], at: Array.from({ length: (list.length - reds - 1) / 2 }, (_, i) => [list[reds + 1 + i * 2], list[reds + 2 + i * 2]] as const) }, near: [0, 1] }
}

/** Writes `Globals.spanLit` at `to`: nothing where no bridge is lit. */
export function packSpanLit(f: Float32Array, to: number, lights: SpanLights | null): void {
  f.fill(0, to, to + SPAN_LIT_F32)
  if (!lights) return
  const { list, near } = lights
  f.set([
    list[0], list[1], list[2], list[3],
    list[4], list[5], near[0], near[1],
    ...LAMP_LIGHT, list[6],
    ...FLOOD_LIGHT, list[7],
  ], to)
  for (let i = 0; i < UPRIGHTS; i++) {
    const [u, foot, top, across, deep, strength] = list.slice(HEAD + i * UPRIGHT, HEAD + (i + 1) * UPRIGHT)
    f.set([u, foot, top, strength, across, deep, 0, 0], to + 16 + i * 8)
  }
}

/** The lamp at `u` on one side: where along the bridge and across it, and how high (m). It stands `out` from the roadway's middle square to the roadway, which is turned where it comes ashore. */
function lampAt(span: Span, [, , , , high, out]: readonly number[], u: number, side: number): [number, number, number] {
  const [middle, y, , turn] = roadAt(span, u)
  return [u, middle + side * out * Math.hypot(1, turn), y + high]
}

/** Every lamp of the roadway: where along the bridge and across it, and how high (m). */
export function* lampsOf(span: Span): Generator<readonly [number, number, number]> {
  if (!span.lights) return
  const [first0, first1, step, count] = span.lights.list
  for (const [first, side] of [[first0, -1], [first1, 1]] as const) {
    for (let i = 0; i < count; i++) {
      yield lampAt(span, span.lights.list, first + i * step, side)
    }
  }
}

/** The bridge's lamps near the eye, as local lights of the street's kind. */
export function spanLamps(span: Span, sink: LocalLightSink): void {
  const lights = span.lights
  if (!lights || sink.dark <= 0.02) return
  const [first0, first1, step, count] = lights.list, [ax, az] = span.along
  // The street's lamps reach less far on a lower quality: the rule takes over nearer.
  const reach = sink.quality === 'high' ? 1000 : sink.quality === 'medium' ? 800 : 500
  lights.near = [reach * 0.55, reach]
  const dx = sink.eyeX - span.at[0], dz = sink.eyeZ - span.at[2]
  const u = (dx * ax + dz * az) * 0.1
  const power = Math.min(1, sink.dark * 1.25)
  for (const [first, side] of [[first0, -1], [first1, 1]] as const) {
    const from = Math.max(0, Math.ceil((u - reach * 0.1 - first) / step)), to = Math.min(count - 1, Math.floor((u + reach * 0.1 - first) / step))
    for (let i = from; i <= to; i++) {
      const [lu, w, y] = lampAt(span, lights.list, first + i * step, side)
      const x = span.at[0] + (lu * ax - w * az) * 10, ly = span.at[1] + y * 10 - 1.5, z = span.at[2] + (lu * az + w * ax) * 10
      const t = Math.max(0, Math.min(1, (Math.hypot(x - sink.eyeX, ly - sink.eyeY, z - sink.eyeZ) - lights.near[0]) / (lights.near[1] - lights.near[0])))
      const k = power * (1 - t * t * (3 - 2 * t))
      if (k > 0.004) sink.addSpot(x, ly, z, 0, -1, 0, LAMP_LIGHT[0] * k, LAMP_LIGHT[1] * k, LAMP_LIGHT[2] * k, LAMP_RANGE, LAMP_HALF, LAMP_OUTER, LAMP_INNER, 0, 0, LAMP_GLOSS, 65, 1)
    }
  }
}

/** `Globals.spanLit`, for wgsl-lib.ts `GLOBALS`. */
export const SPAN_LIT_STRUCT = /* wgsl */ `
struct SpanLit {
  lamps: vec4f, // the first lamp's place on either side, how far apart (0: nothing is lit), how many a side
  lamp: vec4f, // how high over the road, how far from its middle; where the local lights hand over (cells from the eye)
  glow: vec4f, flood: vec4f, // the lamps' light and the floodlights'; w: from where to where the road along it is lit, m
  up: array<vec4f, ${UPRIGHTS * 2}>, // (u, foot, top, strength), (half across, half along)
}
`

/**
 * What the lights give (needs `g` and span.ts `SPAN_LINE`). `spanLight` is the light a face throws back, `spanMirror` what the water shows of the
 * bridge. Both are light to add by night, before how dark it is is taken.
 */
export const SPAN_LIGHT = /* wgsl */ `
// Whether a wall here is the bridge's own (a pylon, a pier and its fender, the anchorages): nobody lives in it, and no
// window of it is lit (lit-primary.ts).
fn spanBare(p: vec3f) -> bool {
  if (g.spanLit.lamps.z <= 0.0) { return false; }
  let q = spanTurn(p - g.span.at.xyz) * 0.1;
  if (q.x < g.spanLit.glow.w - 12.0 || q.x > g.spanLit.flood.w + 12.0 || abs(q.z) > 100.0) { return false; }
  let road = spanRoad(q.x);
  let off = abs(q.z - road.x);
  // Whatever stands under the roadway or beside it: the anchorages are the widest, 21 m to either side, down to the ground.
  if (off < 23.0) { return true; }
  for (var i = 0u; i < ${UPRIGHTS}u; i++) {
    let a = g.spanLit.up[i * 2u];
    let b = g.spanLit.up[i * 2u + 1u];
    if (abs(q.x - a.x) < b.y + 5.0 && off < b.x + 5.0) { return true; }
    if (a.w >= 1.0 && q.y < a.y + 2.0 && abs(q.x - a.x) < 45.0 && off < 60.0) { return true; }
  }
  return false;
}
// (A strong light is held back, as the local lights' is: march-shade-wgsl.ts compressLocalLightHdr.)
fn spanHeld(lamps: f32, peak: f32) -> f32 { return lamps / (1.0 + max(lamps * peak - ${LOCAL_DIFFUSE_KNEE.toFixed(2)}, 0.0) * ${LOCAL_DIFFUSE_SLOPE.toFixed(2)}); }
// \`given\`: how much of the near lamps' light is given beside this, by the local lights (spanLamps): 1 where they light
// this too, 0 where nothing does but this (a reflection, the far model).
fn spanLight(p: vec3f, n: vec3f, albedo: vec3f, given: f32) -> vec3f {
  if (g.spanLit.lamps.z <= 0.0) { return vec3f(0.0); }
  let q = spanTurn(p - g.span.at.xyz) * 0.1;
  if (q.x < g.spanLit.glow.w - 12.0 || q.x > g.spanLit.flood.w + 12.0 || q.y < 4.0 || q.y > 240.0 || abs(q.z) > 100.0) { return vec3f(0.0); }
  let road = spanRoad(q.x);
  let off = q.z - road.x;
  let over = q.y - road.y;
  if (abs(off) > 34.0) { return vec3f(0.0); }
  let m = spanTurn(n);
  var lamps = 0.0; // how much of a lamp's colour all of them give here,
  var near = 0.0; // and the local lights of that
  // The lamps: the nearest one on either side is all that reaches a place (they stand further apart than two reach).
  if (over > -0.6 && over < 32.0) {
    for (var k = 0u; k < 2u; k++) {
      let first = g.spanLit.lamps[k];
      let u = first + clamp(round((q.x - first) / g.spanLit.lamps.z), 0.0, g.spanLit.lamps.w - 1.0) * g.spanLit.lamps.z;
      let at = spanRoad(u);
      let to = vec3f(u, at.y + g.spanLit.lamp.x - 0.15, at.x + select(-1.0, 1.0, k == 1u) * g.spanLit.lamp.y * sqrt(1.0 + at.w * at.w)) - q;
      let d2 = dot(to, to) * 100.0;
      let far = d2 * ${(1 / LAMP_RANGE ** 2).toExponential(6)};
      if (far >= 1.0) { continue; }
      let L = to * (10.0 * inverseSqrt(max(d2, 0.01)));
      let c = clamp((L.y - ${LAMP_OUTER.toFixed(3)}) * ${(1 / (LAMP_INNER - LAMP_OUTER)).toFixed(5)}, 0.0, 1.0);
      let win = 1.0 - far * far;
      // (Lamp by lamp, what the local lights do not give any more: spanLamps.)
      let lampAt = p + (g.span.axis.x * vec3f(to.x, 0.0, to.z) + g.span.axis.y * vec3f(-to.z, 0.0, to.x) + vec3f(0.0, to.y, 0.0)) * 10.0;
      let hand = smoothstep(g.spanLit.lamp.z, g.spanLit.lamp.w, distance(lampAt, g.eye));
      let lamp = win * win / (1.0 + d2 * ${(1 / LAMP_HALF ** 2).toExponential(6)}) * c * c * (3.0 - 2.0 * c) * pow(max(dot(m, L), 0.0), 0.72);
      lamps += lamp;
      near += lamp * (1.0 - hand);
    }
  }
  // Of the whole, held back as one light, what the local lights leave, which hold back their own part of it: held back
  // apart, two halves of a lamp were nearly half as bright again as the lamp.
  let paint = g.spanLit.glow.rgb * albedo;
  let peak = max(paint.r, max(paint.g, paint.b));
  var light = g.spanLit.glow.rgb * max(spanHeld(lamps, peak) - given * spanHeld(near, peak), 0.0);
  // What the road throws back up at the ropes and the rails, and what gets under it onto the truss.
  light += g.spanLit.glow.rgb * (0.008 * exp(-max(over, 0.0) / 9.0) * exp(min(over, 0.0) / 14.0) * (1.0 - smoothstep(20.0, 34.0, abs(off))));
  // The floodlights: at an upright's foot and again on the roadway, thrown up it. They stand out in front of it, so what
  // looks along the bridge takes most, its sides less, what looks down all of it; and the light thins as it climbs.
  for (var i = 0u; i < ${UPRIGHTS}u; i++) {
    let a = g.spanLit.up[i * 2u];
    let b = g.spanLit.up[i * 2u + 1u];
    if (abs(q.x - a.x) > b.y + 2.0 || abs(off) > b.x + 2.0 || q.y > a.z + 1.5) { continue; }
    let up = select(q.y - a.y, over, over > -1.5);
    if (up < -3.0) { continue; }
    let climb = smoothstep(-3.0, 7.0, up) * mix(0.3, 1.0, exp(-max(up - 7.0, 0.0) / 62.0));
    let faces = abs(m.x) + 0.42 * abs(m.z) + 0.85 * max(-m.y, 0.0) + 0.04;
    light += g.spanLit.flood.rgb * (a.w * climb * faces);
    break;
  }
  // Paint this red gives back no more than red. The lamps are far brighter than the paint is deep, so some of their own
  // colour comes off its gloss.
  return mix(albedo, vec3f(dot(albedo, vec3f(0.3333))), 0.36) * light;
}
// How much of a bell of spread \`s\` about 0 lies between two places.
fn spanShare(a: f32, b: f32, s: f32) -> f32 { return 0.5 * (tanh(b / (1.25 * s)) - tanh(a / (1.25 * s))); }
// How well a wave mirrors that shows what rises by \`rise\` in every metre to an eye the look rises \`mine\` from, against how
// well the flat water does there (which is what is taken of it all, finish.ts): the steeper the wave, the less.
fn spanGraze(slope: f32) -> f32 {
  let up = 1.0 - slope / sqrt(1.0 + slope * slope);
  return 0.02 + 0.98 * up * up * up * up * up;
}
fn spanWave(mine: f32, rise: f32) -> f32 { return min(spanGraze(max(mine + rise, 0.0) * 0.5) / spanGraze(max(mine, 0.0)), 1.0); }
// What the water at \`p\` shows of the bridge, seen along \`rd\`. The waves tilt it a little every way: by so much that a
// light is drawn out along the look into a path many times as long as it is wide, narrower the lower the eye. (Far off the
// waves are smaller than a pixel: there it is all in the spread and not in the normal.)
fn spanMirror(p: vec3f, rd: vec3f, n: vec3f) -> vec3f {
  if (g.spanLit.lamps.z <= 0.0) { return vec3f(0.0); }
  let q = spanTurn(p - g.span.at.xyz) * 0.1;
  let rough = 0.4 / (1.0 + distance(p, g.eye) / 6000.0);
  let d = spanTurn(reflect(rd, normalize(vec3f(n.x * rough, 1.0, n.z * rough))));
  // Where the look crosses the bridge's line. (The bay shows it: a pond on a hill, over the lamps even, does not.)
  if (q.y > 6.0 || d.y <= 0.0 || abs(d.z) < 1e-3) { return vec3f(0.0); }
  let s = -q.z / d.z;
  if (s <= 0.0) { return vec3f(0.0); }
  let flatness = max(length(d.xz), 1e-3);
  let away = max(s * flatness, 8.0);
  let u = q.x + d.x * s;
  if (u < g.spanLit.glow.w - 60.0 || u > g.spanLit.flood.w + 60.0) { return vec3f(0.0); }
  let slant = abs(d.z) / flatness;
  let mine = d.y / flatness;
  const TILT = 0.17;
  const ACROSS = 0.055;
  var seen = vec3f(0.0);
  // The lamps, one side's half way between the other's.
  let gap = g.spanLit.lamps.z * 0.5;
  let road = spanRoad(u);
  let rise = (road.y + g.spanLit.lamp.x - q.y) / away;
  let wide = ACROSS * (mine + rise);
  let lift = (rise - mine) * 0.5 / TILT;
  let f = (u - g.spanLit.lamps.x) / gap;
  var row = 0.0;
  for (var k = -1; k <= 2; k++) {
    let off = (floor(f) + f32(k) - f) * gap * slant / (away * wide);
    row += exp(-0.5 * off * off);
  }
  // Drawn wider than they stand apart, they are one band.
  let band = wide * away / (gap * slant);
  // (Seen along the bridge one lamp stands before the next, and what is before it hides most of the farther one's path.)
  row = mix(row / (2.5066 * wide), away / (gap * max(slant, 0.55)), smoothstep(0.8, 1.4, band));
  // Towards the ends the lamps stand over land, and what they light there is less and less seen on the water: over a
  // stretch of the bridge, and over a good eleven degrees of the look, or the last lamp's path would end at a ruled line.
  let soft = max(max(650.0, 9.0 * wide * away / slant), 0.2 * away / slant);
  let ends = smoothstep(0.0, soft, u - g.spanLit.glow.w) * smoothstep(0.0, soft, g.spanLit.flood.w - u);
  // (A lamp's strength for its light on the road under it, lights.ts: what falls on a face \`d\` cells off is
  // LAMP_HALF^2 / d^2 of its colour, a face throwing back light as wide as the sky.)
  seen += g.spanLit.glow.rgb * (${(3.1416 * (LAMP_HALF / 10) ** 2 * 0.62).toFixed(1)} * ends * row * spanWave(mine, rise) * exp(-0.5 * lift * lift) / (2.0 * 2.5066 * TILT * away * away));
  // The towers and the pylons: a lit face, as much of it as lies in what the waves show here.
  for (var i = 0u; i < ${UPRIGHTS}u; i++) {
    let a = g.spanLit.up[i * 2u];
    let b = g.spanLit.up[i * 2u + 1u];
    let mid = (a.x - u) * slant / away;
    let half = (b.x * abs(d.x) / flatness + b.y * slant) / away;
    let w = ACROSS * (mine + (a.z + a.y) * 0.5 / away);
    let show = spanShare(mid - half, mid + half, w) * spanShare((a.y - q.y) / away - mine, (a.z - q.y) / away - mine, 2.0 * TILT);
    seen += g.spanLit.flood.rgb * vec3f(0.45, 0.17, 0.08) * (a.w * 1.3 * show * spanWave(mine, (a.z + a.y) * 0.5 / away));
  }
  // The wind roughens the bay in patches, and the light on it is mottled by them: tens of metres wide, and hundreds.
  let gust = sin(q.x * 0.0131 + 1.9 * sin(q.z * 0.0087 + 0.6)) * sin(q.z * 0.0173 + 1.6 * sin(q.x * 0.0061));
  let chop = sin(q.x * 0.071 + 2.1 * sin(q.z * 0.043)) * sin(q.z * 0.113 + 1.7 * sin(q.x * 0.039 + 1.1));
  seen *= max(1.0 + 0.34 * gust + 0.36 * chop, 0.2);
  // Seen along the bridge lamp stands behind lamp: together they are bright, and never a sheet of white.
  return seen / (1.0 + 0.75 * max(seen.r, seen.g));
}
`
