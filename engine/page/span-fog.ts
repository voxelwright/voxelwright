// The sea's fog in the Golden Gate (#2325): a bank that lies on the ocean, comes in through the strait under the bridge and
// thins over the bay, its top about the roadway's height, so that the towers and the cables stand up out of it. froxel-fog.ts
// is the air round the eye, 600 m of it; this is one thing in one place, seen whole from kilometres off.
//
// All of it is told in the bridge's own frame (span.ts): u along it, y up from the water, w across it towards the bay, in
// metres. Its top is a height over (u, w) that drifts with the sea wind; under that it is as thick as fog is, at its edge it
// frays. Rays are walked through it at half the picture's size, in long strides where they are over it and short ones in it,
// and the result is laid over the picture by depth, so a hanger's rope in front of it stays sharp. The sun lights it through
// itself and past the bridge, whose towers and roadway throw their shadows on it; by night the bridge's own lamps do.
import { shader, type Target } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { roadAt, type Span } from './march/span.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
import { NOISE_COMMON_WGSL } from './volumetric-clouds.ts'

/** What the bank is at an amount of it: how high its top lies (m), how far into the bay it reaches (m past the bridge), and the highest any of it gets. */
export function gateBank(amount: number): { top: number; reach: number; most: number } {
  const top = 16 + 58 * amount, reach = Math.min(3800, 150 + 3300 * amount * amount)
  return { top, reach, most: top * 1.5 + 34 }
}

/** How far the bank is told: along the bridge to either side, and out over the ocean (m). */
const SOUTH = -9000, NORTH = 5000, OCEAN = -10000
/** Floats of its uniform, and bytes. */
const FLOATS = 64
export const BANK_BYTES = FLOATS * 4
/** A side of its noise. */
const NOISE_SIZE = 64

const NOISE_CODE = /* wgsl */ `
${NOISE_COMMON_WGSL}
@group(0) @binding(0) var out: texture_storage_3d<rgba8unorm, write>;
// r: long rolling swells. g: heaps, round above and creased between. b: what frays an edge. a: swells again, other ones.
@compute @workgroup_size(4, 4, 4) fn cs(@builtin(global_invocation_id) id: vec3u) {
  let p = (vec3f(id) + 0.5) / ${NOISE_SIZE}.0;
  let heap = worley3(p, 4.0, 7u) * 0.6 + worley3(p, 9.0, 19u) * 0.28 + worley3(p, 18.0, 31u) * 0.12;
  let fray = worley3(p, 6.0, 43u) * 0.55 + worley3(p, 13.0, 59u) * 0.3 + perlin3(p, 16.0, 71u) * 0.15;
  textureStore(out, id, vec4f(perlinFbm3(p, 3.0, 3u), heap, fray, perlinFbm3(p, 4.0, 83u)));
}
`

/** What a frame tells of it (`packBank`). */
const BANK_STRUCT = /* wgsl */ `
struct Bank {
  eye: vec3f, tanHalf: f32, // the eye in the bridge's frame, m
  right: vec3f, aspect: f32,
  up: vec3f, time: f32,
  forward: vec3f, amount: f32, // 0: there is none
  sun: vec3f, top: f32,
  sunLight: vec3f, reach: f32,
  sky: vec3f, most: f32,
  horizon: vec3f, lamps: f32, // how much of the lamps is lit, 0 by day
  lamp: vec4f, // the first lamp's place on either side, how far apart, how many
  line: vec4f, // how high and how far out they stand; from where to where the road is lit
  road: vec4f, // the roadway: its height amid the main span, how it falls away (m a m2), its half width, how deep it is
  tower: vec4f, // where a tower stands (either side of 0), its foot and top, how far apart its legs' middles are
  leg: vec4f, // half a leg across and along; the frame's turn of the dither; a stride's least, m
  size: vec4f, // the picture's size and the half picture's, pixels
  jitter: vec4f, // the picture's own shift this frame (NDC); how many strides
  horizonSun: vec4f, // the horizon under the sun
}
`

/** The bank's shape, and `Bank` (needs `f`, `noise` and `wrapped`). Everything that asks how thick it is somewhere asks this. */
export const SPAN_FOG_FIELD = /* wgsl */ `
${BANK_STRUCT}
// How much of the bank there is over a place, 0 to 1: all of the ocean and the strait, less and less of the bay, none of the land.
fn bankMask(p: vec2f) -> f32 {
  // The shore south of the strait goes away to the south-west, and the one north of it stands higher than any of this.
  let out = max(-p.y - 350.0, 0.0);
  let south = smoothstep(-1560.0, -1060.0, p.x + out * 0.62);
  let north = 1.0 - smoothstep(900.0, 1500.0, p.x - out * 1.4);
  let bay = 1.0 - smoothstep(f.reach * 0.12, f.reach, p.y + 0.10 * abs(p.x));
  // Out on the ocean it lies along the whole coast, a mile off the beach.
  let coast = smoothstep(4300.0, 6400.0, -p.y);
  let ends = smoothstep(${OCEAN}.0, ${OCEAN + 3000}.0, p.y) * smoothstep(${SOUTH}.0, ${SOUTH + 2500}.0, p.x) * (1.0 - smoothstep(${NORTH - 1800}.0, ${NORTH}.0, p.x));
  return max(south * north, coast) * bay * ends;
}
// How high its top lies over a place, m. Under 0 there is none there.
fn bankTop(p: vec2f) -> f32 {
  let m = bankMask(p);
  if (m <= 0.0) { return -100.0; }
  // It drifts in from the ocean, the heaps on it a little faster than the swells, and both change as they go.
  let q = vec2f(p.x, p.y - f.time * 7.0);
  let swell = textureSampleLevel(noise, wrapped, vec3f(q.x, f.time * 0.9, q.y) / 2900.0, 0.0).r - 0.5;
  let heap = textureSampleLevel(noise, wrapped, vec3f(p.x, f.time * 2.2, p.y - f.time * 9.5) / 1050.0 + 0.37, 0.0).g - 0.52;
  let puff = textureSampleLevel(noise, wrapped, vec3f(p.x, f.time * 3.1, p.y - f.time * 11.0) / 390.0 + 0.71, 0.0).g - 0.52;
  let lie = f.top * (1.0 + 1.5 * swell) + (44.0 + 0.5 * f.top) * heap + 26.0 * puff;
  return lie - (1.0 - m) * (f.top * 1.25 + 24.0);
}
// How thick it is at a place, 0 to 1, whose top is \`top\` there: frayed at its edge.
fn bankAt(q: vec3f, top: f32) -> f32 {
  let under = top - q.y;
  if (under <= 0.0) { return 0.0; }
  let fray = 1.0 - textureSampleLevel(noise, wrapped, vec3f(q.x, q.y * 1.6 + f.time * 1.3, q.z - f.time * 8.2) / 230.0, 0.0).b;
  let d = clamp((under - fray * 21.0) / 20.0, 0.0, 1.0);
  return d * d * (3.0 - 2.0 * d);
}
// The same without the fraying, for the light's own way through it.
fn bankRough(q: vec3f) -> f32 { return smoothstep(9.0, 33.0, bankTop(q.xz) - q.y); }
// What a metre of its thickest takes of what is seen through it.
const BANK_THICK = 0.03;
// It never closes in on whoever is in it: the road and the water by the eye stay clear enough to play on.
fn bankNear(t: f32) -> f32 { return mix(0.1, 1.0, smoothstep(30.0, 330.0, t)); }
`

const TRACE_CODE = /* wgsl */ `
${SPAN_FOG_FIELD}
@group(0) @binding(0) var<uniform> f: Bank;
@group(0) @binding(1) var noise: texture_3d<f32>;
@group(0) @binding(2) var wrapped: sampler;
@group(0) @binding(3) var seen: texture_depth_2d;
struct Out { @location(0) light: vec4f, @location(1) far: f32 }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
fn dither(at: vec2f) -> f32 { return fract(52.9829189 * fract(dot(at + 5.588238 * f.leg.z, vec2f(0.06711056, 0.00583715)))); }
fn lobe(c: f32, g: f32) -> f32 { let d = 1.0 + g * g - 2.0 * g * c; return (1.0 - g * g) / (d * sqrt(d)); }
fn slab(start: vec3f, way: vec3f, low: vec3f, high: vec3f) -> vec2f {
  let a = (low - start) / way;
  let b = (high - start) / way;
  let n = min(a, b);
  let x = max(a, b);
  return vec2f(max(n.x, max(n.y, n.z)), min(x.x, min(x.y, x.z)));
}
fn hits(start: vec3f, way: vec3f, middle: vec3f, half: vec3f) -> f32 {
  let s = slab(start, way, middle - half, middle + half);
  // (Its edge softens with how far off the thing stands that throws it, as wide as the sun is, and wider in fog.)
  return smoothstep(0.0, 3.0 + 0.03 * max(s.x, 0.0), s.y - max(s.x, 0.0)) * step(0.0, s.y);
}
// How much of the sun the bridge leaves a place: its towers' legs and struts, and its roadway.
fn pastBridge(q: vec3f) -> f32 {
  if (abs(q.x) > 3000.0) { return 1.0; }
  var shade = 0.0;
  let half = (f.tower.z - f.tower.y) * 0.5;
  for (var k = 0; k < 2; k++) {
    let u = select(-f.tower.x, f.tower.x, k == 1);
    let whole = slab(q, f.sun, vec3f(u - f.leg.y, f.tower.y, -f.tower.w - f.leg.x), vec3f(u + f.leg.y, f.tower.z, f.tower.w + f.leg.x));
    if (whole.y <= max(whole.x, 0.0)) { continue; }
    for (var side = -1.0; side < 2.0; side += 2.0) { shade = max(shade, hits(q, f.sun, vec3f(u, f.tower.y + half, side * f.tower.w), vec3f(f.leg.y, half, f.leg.x))); }
    for (var i = 0; i < 4; i++) { shade = max(shade, hits(q, f.sun, vec3f(u, array(116.0, 156.0, 189.0, 219.0)[i], 0.0), vec3f(3.4, 5.4, f.tower.w))); }
  }
  // The roadway hangs in a long curve: what counts is how high it is where the light crosses it.
  let cross = -q.z / f.sun.z;
  let u = q.x + f.sun.x * cross;
  if (cross > -40.0 && u > f.line.z && u < f.line.w) {
    let y = f.road.x - f.road.y * u * u - f.road.w * 0.5;
    shade = max(shade, 0.85 * hits(q, f.sun, vec3f(u, y, 0.0), vec3f(4000.0, f.road.w * 0.5, f.road.z)));
  }
  return 1.0 - shade;
}
// A row of lamps without end, all of one strength, seen from \`d\` off the row at \`along\` from one of them: the sum of
// what each gives, one over the square of how far off it is.
fn row(d: f32, along: f32, apart: f32) -> f32 {
  let a = min(6.2831853 * d / apart, 12.0);
  return 3.14159265 / (apart * d) * sinh(a) / (cosh(a) - cos(6.2831853 * along / apart));
}
// What the bridge's own lights throw into the fog round a place: the lamps along the roadway, and the floodlit towers.
fn lampsAt(q: vec3f) -> vec3f {
  if (q.x < f.line.z - 250.0 || q.x > f.line.w + 250.0 || abs(q.z) > 420.0) { return vec3f(0.0); }
  let road = f.road.x - f.road.y * q.x * q.x;
  let ends = smoothstep(f.line.z - 60.0, f.line.z + 60.0, q.x) * (1.0 - smoothstep(f.line.w - 60.0, f.line.w + 60.0, q.x));
  var amber = 0.0;
  for (var k = 0u; k < 2u; k++) {
    let d = max(length(vec2f(q.y - road - f.line.x, q.z - select(-1.0, 1.0, k == 1u) * f.line.y)), 1.6);
    // (The fog between takes its share, and the roadway keeps its lamps' light from what lies under it.)
    amber += row(d, q.x - f.lamp[k], f.lamp.z) * exp(-d / 46.0);
  }
  let under = smoothstep(4.0, -10.0, q.y - road) * (1.0 - smoothstep(f.road.z, f.road.z + 40.0, abs(q.z)));
  var light = vec3f(1.0, 0.44, 0.09) * (amber * ends * mix(1.0, 0.12, under) * 240.0);
  for (var k = 0; k < 2; k++) {
    let off = length(vec2f(max(abs(q.x - select(-f.tower.x, f.tower.x, k == 1)) - f.leg.y, 0.0), max(abs(q.z) - f.tower.w - f.leg.x, 0.0)));
    let climb = select(0.55 * exp(-max(q.y - f.tower.y, 0.0) / 40.0), exp(-(q.y - road) / 55.0), q.y > road);
    light += vec3f(1.0, 0.40, 0.13) * (climb * exp(-off / 42.0) * 300.0 / (off + 9.0));
  }
  return light;
}
@fragment fn fs(@builtin(position) at: vec4f) -> Out {
  // Of the four pixels under this one the nearest or the farthest, turn about like a chessboard: so that beside every rope
  // there is one that looked past it.
  let half = vec2i(at.xy);
  let most = vec2i(f.size.xy) - 1;
  let a = textureLoad(seen, min(half * 2, most), 0);
  let b = textureLoad(seen, min(half * 2 + vec2i(1, 0), most), 0);
  let c = textureLoad(seen, min(half * 2 + vec2i(0, 1), most), 0);
  let d = textureLoad(seen, min(half * 2 + vec2i(1, 1), most), 0);
  let z = select(min(min(a, b), min(c, d)), max(max(a, b), max(c, d)), ((half.x + half.y) & 1) == 0);
  let ndc = vec2f(at.x * 2.0 / f.size.x * 2.0 - 1.0, 1.0 - at.y * 2.0 / f.size.y * 2.0) + f.jitter.xy;
  let D = normalize(f.forward + f.tanHalf * (f.right * ndc.x * f.aspect + f.up * ndc.y));
  // (The depth is NEAR over how far off, in cells; NEAR is 1.)
  let far = select(1e5, 0.1 / max(z, 1e-9), z > 0.0);
  var out: Out;
  out.light = vec4f(0.0, 0.0, 0.0, 1.0);
  out.far = far;
  let way = select(D, vec3f(1e-6), abs(D) < vec3f(1e-6));
  let span = slab(f.eye, way, vec3f(${SOUTH}.0, -2.0, ${OCEAN}.0), vec3f(${NORTH}.0, f.most, f.reach + 200.0));
  let t1 = min(span.y, far / max(dot(D, f.forward), 1e-3));
  var t = max(span.x, 12.0);
  if (t >= t1) { return out; }
  let least = f.leg.w;
  t += dither(at.xy) * max(least, t * 0.012);
  let towards = dot(D, f.sun);
  // Light goes through fog mostly straight on: looked at against the sun its edges shine. Deep in, it has forgotten which way it came.
  let straight = min(mix(1.0, lobe(towards, 0.62), 0.62), 3.4);
  let turned = mix(1.0, lobe(towards, 0.28), 0.6);
  // The horizon it stands before, as the sky has it: ablaze under a low sun.
  let sunward = max(dot(normalize(way.xz), normalize(f.sun.xz)), 0.0);
  let horizon = mix(f.horizon, f.horizonSun.rgb, sunward * sunward);
  var clear = 1.0;
  var got = vec3f(0.0);
  var reached = 0.0;
  var last = 0.0;
  var lit = vec3f(0.0);
  let strides = i32(f.jitter.z);
  for (var i = 0; i < strides; i++) {
    if (t >= t1 || clear < 0.015) { break; }
    let q = f.eye + D * t;
    let top = bankTop(q.xz);
    let over = q.y - top;
    last = 0.0;
    // (Longer as the strides run out: the bank's far end counts too.)
    let spent = f32(i) / f.jitter.z;
    let near = max(least, t * 0.013) * (1.0 + 9.0 * spent * spent * spent);
    if (over > 0.0) {
      // Over it: as far on as it surely takes to come down to it, for its top is nowhere steeper than one in two or so.
      t += clamp(over / max(0.5 - D.y, 0.12), near, 260.0);
      continue;
    }
    let thick = bankAt(q, top) * bankNear(t);
    let stride = min(near * (1.0 + 1.4 * (1.0 - clear)), t1 - t + 0.5);
    last = thick;
    if (thick > 0.004) {
      // How much fog the sun comes through to here: a short way off, farther, and farther still.
      let s1 = bankRough(q + f.sun * 14.0);
      let s2 = bankRough(q + f.sun * 48.0);
      let s3 = bankRough(q + f.sun * 135.0);
      let deep = BANK_THICK * (s1 * 28.0 + s2 * 44.0 + s3 * 130.0);
      let open = pastBridge(q);
      let sun = open * (0.50 * exp(-deep) * straight + 0.52 * exp(-0.22 * deep) * turned) + mix(0.5, 1.0, open) * 0.16 * exp(-0.05 * deep);
      let crest = exp(-max(-over, 0.0) / 30.0);
      // (A trough between heaps sees less of the sky than a heap does.)
      let risen = mix(0.62, 1.12, smoothstep(-0.45, 0.5, (top - f.top) / (0.45 * f.top + 30.0)));
      let sky = (f.sky * mix(0.3, 0.72, crest) + horizon * mix(0.04, 0.24, crest)) * risen;
      var light = f.sunLight * sun * mix(0.8, 1.0, risen) + sky;
      if (f.lamps > 0.0) { light += lampsAt(q) * f.lamps; }
      lit = light;
      let took = 1.0 - exp(-thick * BANK_THICK * stride);
      got += light * (clear * took);
      reached += t * clear * took;
      clear *= 1.0 - took;
    }
    t += stride;
  }
  // What is left of the way when the strides are spent is as thick as the last of it was.
  if (t < t1 && clear >= 0.015 && last > 0.004) {
    let took = 1.0 - exp(-last * BANK_THICK * min(t1 - t, 600.0));
    got += lit * (clear * took);
    reached += t * clear * took;
    clear *= 1.0 - took;
  }
  let laid = 1.0 - clear;
  if (laid < 0.002) { return out; }
  // Far off the air between takes it into the horizon, as it does the land.
  let air = 1.0 - exp(-max(reached / laid - 600.0, 0.0) / 11000.0);
  out.light = vec4f(mix(got, horizon * laid, air), clear);
  return out;
}
`

const LAY_CODE = /* wgsl */ `
${SPAN_FOG_FIELD}
@group(0) @binding(0) var<uniform> f: Bank;
@group(0) @binding(1) var bank: texture_2d<f32>;
@group(0) @binding(2) var bankFar: texture_2d<f32>;
@group(0) @binding(3) var seen: texture_depth_2d;
@group(0) @binding(4) var noise: texture_3d<f32>;
@group(0) @binding(5) var wrapped: sampler;
struct Laid { @location(0) fog: vec4f, @location(1) clear: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
// How much is seen through the bank as far as \`far\`, told roughly.
fn through(at: vec2f, far: f32) -> f32 {
  let ndc = vec2f(at.x * 2.0 / f.size.x - 1.0, 1.0 - at.y * 2.0 / f.size.y) + f.jitter.xy;
  let D = f.forward + f.tanHalf * (f.right * ndc.x * f.aspect + f.up * ndc.y);
  let long = far * length(D);
  var deep = 0.0;
  for (var i = 0; i < 10; i++) {
    let t = (f32(i) + 0.5) / 10.0;
    let q = f.eye + D * (far * t);
    if (q.y < f.most) { deep += bankAt(q, bankTop(q.xz)) * bankNear(long * t); }
  }
  return exp(-deep * 0.1 * long * BANK_THICK);
}
@fragment fn fs(@builtin(position) at: vec4f) -> Laid {
  let z = textureLoad(seen, vec2i(at.xy), 0);
  let far = select(1e5, 0.1 / max(z, 1e-9), z > 0.0);
  let p = at.xy * 0.5 - 0.5;
  let base = floor(p);
  let t = p - base;
  let most = vec2i(f.size.zw) - 1;
  var sum = vec4f(0.0);
  var weight = 0.0;
  var nearest = 1e9;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let c = clamp(vec2i(base) + o, vec2i(0), most);
    let w = mix(1.0 - t, t, vec2f(o));
    // Those that looked as far as this pixel does count, by how near they stand to it.
    let looked = textureLoad(bankFar, c, 0).r;
    nearest = min(nearest, looked);
    let apart = abs(looked - far) / far;
    let k2 = (w.x * w.y + 0.02) / (0.004 + apart * apart * 4.0);
    sum += textureLoad(bank, c, 0) * k2;
    weight += k2;
  }
  var fog = sum / weight;
  // A rope's lone pixel, which all four looked past: the bank before it is measured, in their light.
  if (nearest > far * 1.3 && fog.a < 0.9985) {
    let own = max(through(at.xy, far), fog.a);
    fog = vec4f(fog.rgb * ((1.0 - own) / (1.0 - fog.a)), own);
  }
  if (fog.a > 0.9985) { discard; }
  return Laid(fog, vec4f(fog.a));
}
`

/** The light the bank stands in, linear, as the scene's own overlays take it. */
export interface BankLight {
  /** Which way the sun (or the moon) is, world. */
  readonly sun: readonly number[]
  readonly sunLight: readonly number[]
  readonly sky: readonly number[]
  readonly horizon: readonly number[]
  /** The horizon under the sun. */
  readonly horizonSun: readonly number[]
  /** How much of the bridge's lamps is lit. */
  readonly lamps: number
}

export interface SpanFog {
  /** What is asked of it by the lamps' glow (span-glow.ts): the bank's uniform (`Bank`) and its noise. */
  readonly field: { readonly bank: GPUBuffer; readonly noise: GPUTextureView; readonly wrapped: GPUSampler }
  /** `size` is the picture's, `whole` that of the texture it is in (`Target.allocSize`; the same when left out). Sends this frame's view and light, and how much of it there is (weather.ts `gateFog`). True when any of the bank may be in the picture. */
  prepare(size: readonly [number, number], view: View, span: Span | null, amount: number, light: BankLight, timeS: number, frame: number, strides: number, ndcJitter?: readonly number[], whole?: readonly [number, number]): boolean
  /** How much is seen through the bank, pixel by pixel, as this frame's `draw` lays it, and how much of it the picture takes (froxel-fog.ts `veil`). */
  readonly cover: { readonly view: GPUTextureView | null; readonly x: number; readonly y: number }
  /** Walks the bank, at half `to`'s size, against its depth, and lays it over its colour. No pass may be open. */
  draw(encoder: GPUCommandEncoder, to: Target, writes?: GPURenderPassTimestampWrites): void
  destroy(): void
}

/** Whether any of a box, `low` to `high` in the bridge's frame, may be in the picture of an eye there. */
export function boxInView(eye: readonly number[], right: readonly number[], up: readonly number[], forward: readonly number[], tanHalf: number, aspect: number, low: readonly number[], high: readonly number[]): boolean {
  if (eye.every((v, i) => v >= low[i] && v <= high[i])) return true
  const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  // Out when all eight corners are on the outer side of one of the picture's planes.
  const planes = [forward, ...[1, -1].map((s) => forward.map((v, i) => v * tanHalf * aspect + s * right[i])), ...[1, -1].map((s) => forward.map((v, i) => v * tanHalf + s * up[i]))]
  return planes.every((n) => {
    for (let k = 0; k < 8; k++) {
      const corner = [0, 1, 2].map((a) => ((k >> a) & 1 ? high[a] : low[a]) - eye[a])
      if (dot(corner, n) > 0) return true
    }
    return false
  })
}

/** Writes the bank's uniform (`Bank`, at `f`) for an eye; false when none of it is in the picture. */
export function packBank(f: Float32Array, size: readonly [number, number], view: Pick<View, 'eye' | 'right' | 'up' | 'forward' | 'tanHalf'>, span: Span, amount: number, light: BankLight, timeS: number, frame: number, strides: number, ndcJitter: readonly number[] = [0, 0]): boolean {
  f.fill(0)
  if (amount <= 0.02) return false
  const [ax, az] = span.along, turn = (d: readonly number[]) => [d[0] * ax + d[2] * az, d[1], d[2] * ax - d[0] * az]
  const eye = turn(view.eye.map((v, i) => (v - span.at[i]) * 0.1)), right = turn(view.right), up = turn(view.up), forward = turn(view.forward)
  const { top, reach, most } = gateBank(amount), aspect = size[0] / size[1]
  // The strait and the bay before it, and the ocean, which is far wider.
  const seen = (low: readonly number[], high: readonly number[]) => boxInView(eye, right, up, forward, view.tanHalf, aspect, low, high)
  if (!seen([-1600, -2, -400], [1550, most, reach + 200]) && !seen([SOUTH, -2, OCEAN], [NORTH, most, -350])) return false
  const middle = roadAt(span, 0)[1], end = roadAt(span, 640)[1], list = span.lights?.list
  // (The sun's way is never quite along an axis, or a shadow would be divided by nothing.)
  const sun = turn(light.sun).map((v) => (Math.abs(v) < 1e-4 ? 1e-4 : v)), long = Math.hypot(...sun)
  // Under a low sun the realm's own light is dim and its clouds glow in a far stronger one: the bank takes a light between the two.
  const low = 1 + 1.4 * Math.min(1, Math.max(0, (0.42 - sun[1] / long) / 0.3)), sunLight = light.sunLight.slice(0, 3).map((v) => v * low)
  f.set([
    ...eye, view.tanHalf, ...right, aspect, ...up, timeS % 86400, ...forward, amount,
    ...sun.map((v) => v / long), top, ...sunLight, reach, ...light.sky.slice(0, 3), most, ...light.horizon.slice(0, 3), list ? light.lamps : 0,
    ...(list ? [list[0], list[1], list[2], list[3], list[4], list[5], list[6], list[7]] : [0, 0, 1, 0, 0, 0, span.from, span.to]),
    middle, (middle - end) / 640 ** 2, 13.7, 7.6,
    640, 13, 227, 13.7,
    4, 6.4, frame % 64, 5,
    size[0], size[1], Math.ceil(size[0] / 2), Math.ceil(size[1] / 2),
    ndcJitter[0] ?? 0, ndcJitter[1] ?? 0, strides, 0,
    ...light.horizonSun.slice(0, 3), 0,
  ])
  return true
}

export async function spanFog(device: GPUDevice, format: GPUTextureFormat): Promise<SpanFog> {
  const [noiseModule, traceModule, layModule] = await Promise.all([shader(device, 'span-fog-noise', NOISE_CODE), shader(device, 'span-fog', TRACE_CODE), shader(device, 'span-fog-lay', LAY_CODE)])
  const half: GPUTextureFormat = 'rgba16float', full: GPUPrimitiveState = { topology: 'triangle-list' }
  const C = GPUShaderStage.COMPUTE, F = GPUShaderStage.FRAGMENT
  const noiseBgl = device.createBindGroupLayout({
    label: 'span-fog-noise-bgl',
    entries: [{ binding: 0, visibility: C, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } }],
  })
  const traceBgl = device.createBindGroupLayout({
    label: 'span-fog-bgl',
    entries: [
      { binding: 0, visibility: F, buffer: { type: 'uniform' } },
      { binding: 1, visibility: F, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: F, sampler: { type: 'filtering' } },
      { binding: 3, visibility: F, texture: { sampleType: 'depth', viewDimension: '2d' } },
    ],
  })
  const layBgl = device.createBindGroupLayout({
    label: 'span-fog-lay-bgl',
    entries: [
      { binding: 0, visibility: F, buffer: { type: 'uniform' } },
      { binding: 1, visibility: F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 2, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 3, visibility: F, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 4, visibility: F, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 5, visibility: F, sampler: { type: 'filtering' } },
    ],
  })
  const [make, trace, lay] = await Promise.all([
    createComputePipelineAsync(device, { label: 'span-fog-noise', layout: device.createPipelineLayout({ label: 'span-fog-noise-pl', bindGroupLayouts: [noiseBgl] }), compute: { module: noiseModule, entryPoint: 'cs' } }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, { label: 'span-fog', layout: device.createPipelineLayout({ label: 'span-fog-pl', bindGroupLayouts: [traceBgl] }), vertex: { module: traceModule, entryPoint: 'vs' }, fragment: { module: traceModule, entryPoint: 'fs', targets: [{ format: half }, { format: 'r32float' }] }, primitive: full }, { warmPhase: 'first5m' }),
    // Over the picture; the march's glow in alpha (glow.ts) is kept as it was.
    createRenderPipelineAsync(device, { label: 'span-fog-lay', layout: device.createPipelineLayout({ label: 'span-fog-lay-pl', bindGroupLayouts: [layBgl] }), vertex: { module: layModule, entryPoint: 'vs' }, fragment: { module: layModule, entryPoint: 'fs', targets: [{ format, blend: { color: { srcFactor: 'one', dstFactor: 'src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }, { format: 'r8unorm' }] }, primitive: full }, { warmPhase: 'first5m' }),
  ])
  const noise = device.createTexture({ label: 'span-fog-noise', size: [NOISE_SIZE, NOISE_SIZE, NOISE_SIZE], dimension: '3d', format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
  const wrapped = device.createSampler({ label: 'span-fog', addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat', magFilter: 'linear', minFilter: 'linear' })
  const once = device.createCommandEncoder({ label: 'span-fog-noise' }), pass = once.beginComputePass({ label: 'span-fog-noise' })
  pass.setPipeline(make)
  pass.setBindGroup(0, device.createBindGroup({ layout: noiseBgl, entries: [{ binding: 0, resource: noise.createView() }] }))
  pass.dispatchWorkgroups(NOISE_SIZE / 4, NOISE_SIZE / 4, NOISE_SIZE / 4)
  pass.end()
  device.queue.submit([once.finish()])
  const bank = device.createBuffer({ label: 'span-fog-u', size: BANK_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const f = new Float32Array(FLOATS), field = { bank, noise: noise.createView(), wrapped }
  /** The half picture, as large as any asked for yet, and what it is bound with. */
  let room: { w: number; h: number; light: GPUTexture; far: GPUTexture; lightView: GPUTextureView; farView: GPUTextureView } | null = null
  /** How much is seen through it, exactly as large as the texture the picture is in: one pass writes both. */
  let clear: { w: number; h: number; texture: GPUTexture; view: GPUTextureView } | null = null
  let bound: { depth: GPUTextureView; room: object; trace: GPUBindGroup; lay: GPUBindGroup } | null = null
  let size: readonly [number, number] = [1, 1], w = 1, h = 1, shown = false
  const laid: { view: GPUTextureView | null; x: number; y: number } = { view: null, x: 1, y: 1 }
  const forget = () => { room?.light.destroy(); room?.far.destroy(); room = null; bound = null }
  return {
    field,
    prepare(asked, view, span, amount, light, timeS, frame, strides, ndcJitter, whole = asked) {
      const was = shown
      size = asked
      shown = span !== null && packBank(f, asked, view, span, amount, light, timeS, frame, strides, ndcJitter)
      if (shown || was) device.queue.writeBuffer(bank, 0, f)
      w = Math.ceil(size[0] / 2)
      h = Math.ceil(size[1] / 2)
      if (shown && (!room || room.w < w || room.h < h)) {
        const [rw, rh] = [Math.max(w, room?.w ?? 0), Math.max(h, room?.h ?? 0)]
        forget()
        const made = (label: string, f: GPUTextureFormat) => device.createTexture({ label, size: [rw, rh], format: f, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
        const light = made('span-fog-light', half), far = made('span-fog-far', 'r32float')
        room = { w: rw, h: rh, light, far, lightView: light.createView(), farView: far.createView() }
      }
      if (shown && (clear?.w !== whole[0] || clear.h !== whole[1])) {
        clear?.texture.destroy()
        const texture = device.createTexture({ label: 'span-fog-clear', size: [whole[0], whole[1]], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
        clear = { w: whole[0], h: whole[1], texture, view: texture.createView() }
      }
      if (clear) { laid.view = clear.view; laid.x = size[0] / clear.w; laid.y = size[1] / clear.h }
      return shown
    },
    cover: laid,
    draw(encoder, to, writes) {
      if (!room || !clear) return
      if (!bound || bound.depth !== to.depth || bound.room !== room) {
        bound = {
          depth: to.depth, room,
          trace: device.createBindGroup({ layout: traceBgl, entries: [{ binding: 0, resource: { buffer: bank } }, { binding: 1, resource: field.noise }, { binding: 2, resource: wrapped }, { binding: 3, resource: to.depth }] }),
          lay: device.createBindGroup({ layout: layBgl, entries: [{ binding: 0, resource: { buffer: bank } }, { binding: 1, resource: room.lightView }, { binding: 2, resource: room.farView }, { binding: 3, resource: to.depth }, { binding: 4, resource: field.noise }, { binding: 5, resource: wrapped }] }),
        }
      }
      const walk = encoder.beginRenderPass({ label: 'span-fog', colorAttachments: [{ view: room.lightView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }, { view: room.farView, loadOp: 'clear', storeOp: 'store', clearValue: [1e5, 0, 0, 0] }], ...(writes ? { timestampWrites: writes } : {}) })
      walk.setViewport(0, 0, w, h, 0, 1)
      walk.setScissorRect(0, 0, w, h)
      walk.setPipeline(trace)
      walk.setBindGroup(0, bound.trace)
      walk.draw(3)
      walk.end()
      const over = encoder.beginRenderPass({ label: 'span-fog-lay', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: clear.view, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 1] }] })
      over.setViewport(0, 0, size[0], size[1], 0, 1)
      over.setScissorRect(0, 0, size[0], size[1])
      over.setPipeline(lay)
      over.setBindGroup(0, bound.lay)
      over.draw(3)
      over.end()
    },
    destroy() {
      forget()
      clear?.texture.destroy()
      clear = null
      noise.destroy()
      bank.destroy()
    },
  }
}
