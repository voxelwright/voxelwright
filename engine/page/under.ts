// The shade under a living or parked vehicle (#245). A body is drawn as pieces/meshes and casts soft ambient
// contact shadows onto the road: under-chassis occlusion, 4-tire contact lobes from each vehicle's real wheel data,
// and a hill-conforming 5×4 grid that follows steep SF streets and crests without floating or speckling.
// Ground heights are cached per parked/stationary car and invalidated when the car moves or world edits occur.
// Outer halo and tire contact lobes pass through `skyShare` so sunlit asphalt is never double-darkened on top of
// `dynamic-shadows.ts` and GTAO.
import { DEPTH, shader, type Target } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, SHADOWS, sunlitText, VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL } from './shader-probe.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/** How far past its outline a thing keeps the sky off the ground (cells): a car's side, 1.4 m high, hides a fifth of it 1 m off. */
const REACH = 16
/** How much nearer than it lies the shade is tested against the ground: 4 % is 3 cells at the chase eye's 7 m. */
const NEARER = 1.04
/** Hill-conforming grid dimensions (5 along length × 4 across width = 20 vertices, 12 sub-quads, 72 indices). */
export const UNDER_GRID_U = 5
export const UNDER_GRID_V = 4
export const UNDER_GRID_VERTS = UNDER_GRID_U * UNDER_GRID_V
export const UNDER_GRID_INDICES = (UNDER_GRID_U - 1) * (UNDER_GRID_V - 1) * 6
/** Smooth distance fade bounds (cells): full strength up to 75 m, smoothly fading to 0 by 110 m. */
export const UNDER_FADE_START = 750
export const UNDER_FADE_END = 1100
/** Vertex lift over sampled ground height (cells): finer 5×4 grid conforms to hills/crests, hugging the road at 0.15 cells (1.5 cm) so grazing views have no parallax gap under the sill while `NEARER` prevents voxel-step specks. */
export const UNDER_LIFT_CAR = 0.15
const UNDER_LIFT_SCORCH = 0.14

/** Per-vertex stride in 32-bit words: at(3f), local(2f), shadeIdx(1u). */
export const UNDER_VERT_WORDS = 6
/** Per-shade storage struct size in 32-bit floats: 6 × vec4f = 24 floats (96 bytes). */
const INFO_FLOATS = 24
const MOST = 128

// Written when the pass is first warmed: the sun maps' size is chosen after boot (sun.ts), as for the wheels.
const code = () => /* wgsl */ `
${GLOBALS}
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, standsIn: f32, ndcJitter: vec2f, pad1: vec2f }
struct ShadeInfo {
  body: vec4f,       // bx, bz, high, dark (< 0 encodes blast scorch stain)
  tirePos01: vec4f,  // t0.x, t0.z, t1.x, t1.z (local XZ cells)
  tirePos23: vec4f,  // t2.x, t2.z, t3.x, t3.z
  tireSize01: vec4f, // r0.x, r0.z, r1.x, r1.z (contact half-extents in local XZ cells)
  tireSize23: vec4f, // r2.x, r2.z, r3.x, r3.z
  tireWeight: vec4f, // w0, w1, w2, w3 ([0..1], 0 when detached or lifted)
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<uniform> g: Globals;
@group(0) @binding(2) var sunMap: texture_2d_array<f32>;
@group(0) @binding(3) var<storage, read> shadeInfo: array<ShadeInfo>;
${sunlitText(false)}
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f,
  @location(1) @interpolate(flat) shadeIdx: u32,
  @location(2) at: vec3f,
}
const NEAR = 1.0;
const FAR = 100000.0;
// A grid vertex: world offset from the eye (cells), local XZ from the thing's middle (cells), and its ShadeInfo index.
@vertex fn vs(@location(0) at: vec3f, @location(1) local: vec2f, @location(2) shadeIdx: u32) -> Out {
  let d = dot(at, u.forward);
  // Tested a little nearer than it lies: a road climbs in 1-cell voxel steps between grid samples, and without bias it broke into specks.
  let clip = vec4f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf, NEAR * ${NEARER}, d);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.local = local;
  out.shadeIdx = shadeIdx;
  out.at = at;
  return out;
}
// How much of the sky's light the ground loses beside and under a body that stands on it. Beside: what an endless wall as
// high hides of the sky, half of it at the wall's foot. Under: from that to nearly all within half a metre of its edge.
fn skyHidden(local: vec2f, body: vec3f) -> f32 {
  let round = min(3.0, min(body.x, body.y) * 0.5);
  let q = abs(local) - (body.xy - vec2f(round));
  let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - round;
  let out = max(d, 0.0);
  let beside = 0.5 * (1.0 - out / sqrt(out * out + body.z * body.z)) * (1.0 - smoothstep(${(REACH * 0.4).toFixed(1)}, ${REACH.toFixed(1)}, out));
  return mix(beside, 0.94, smoothstep(0.0, 5.0, -d));
}
// Localized rubber-on-asphalt contact lobe beneath a single wheel (vanishes cleanly outside ~1.5 tire radii).
fn tireContactLobe(local: vec2f, pos: vec2f, rad: vec2f, w: f32) -> f32 {
  if (w <= 0.001) { return 0.0; }
  let d = (local - pos) / max(rad, vec2f(0.5));
  let r2 = dot(d, d);
  return w * 0.72 * exp(-r2 * 1.45) * (1.0 - smoothstep(1.3, 2.3, r2));
}
fn evalTireLobes(local: vec2f, info: ShadeInfo) -> f32 {
  let w = info.tireWeight;
  if (max(max(w.x, w.y), max(w.z, w.w)) <= 0.001) { return 0.0; }
  var keep = 1.0 - tireContactLobe(local, info.tirePos01.xy, info.tireSize01.xy, w.x);
  keep *= 1.0 - tireContactLobe(local, info.tirePos01.zw, info.tireSize01.zw, w.y);
  keep *= 1.0 - tireContactLobe(local, info.tirePos23.xy, info.tireSize23.xy, w.z);
  keep *= 1.0 - tireContactLobe(local, info.tirePos23.zw, info.tireSize23.zw, w.w);
  return 1.0 - keep;
}
// How much of the sun a place on the ground sees, over a patch four cells wide. One look at the sun's map goes from sun to shade
// within a cell, and the road's own sun (sunlitSoft) over as many as ten: where a house's shade crossed the road beside a car, this
// shade began at a stair of cells that the road itself did not have (#2612). The looks keep the height of the place, and lie on a
// turned square, so an edge along either axis meets them one cell after another.
const SUN_LOOKS = array<vec2f, 4>(vec2f(-0.5, -1.5), vec2f(1.5, -0.5), vec2f(0.5, 1.5), vec2f(-1.5, 0.5));
fn sunOnGround(p: vec3f) -> f32 {
  var lit = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let o = SUN_LOOKS[k];
    lit += max(sunlit(vec3f(p.x + o.x, p.y, p.z + o.y), vec3f(0.0, 1.0, 0.0), 0u), 0.0);
  }
  return lit * 0.25;
}
// The share of the light on open ground here that is the sky's. Only that share is kept off beside a body: where the sun
// stands on the street the body's own shadow is drawn by the sun's pass (dynamic-shadows.ts).
fn skyShare(at: vec3f) -> f32 {
  if ((g.flags & ${SHADOWS}u) == 0u || g.sunMaps == 0u || g.sun.y <= 0.0) { return 1.0; }
  let lum = vec3f(0.2126, 0.7152, 0.0722);
  // Asked above the quad by more than the road may swell past it (NEARER, so more with distance): a point that lay in the road
  // was shaded by the road itself, in specks round every car beyond a few metres.
  let sun = sunOnGround(at + g.eye + vec3f(0.0, 2.0 + ${(NEARER - 1).toFixed(2)} * length(at), 0.0)) * 3.6 * g.sun.y * dot(g.lightSun.rgb, lum);
  let sky = 0.5 * dot(g.lightFill.rgb, lum);
  return sky / max(sky + sun, 1e-4);
}
fn evalFs(in: Out) -> vec4f {
  let info = shadeInfo[in.shadeIdx];
  let dark = info.body.w;
  // Negative dark encodes a blast/fire ground scorch stain: radial soot ring with organic charred edge (#584).
  if (dark < 0.0) {
    let scorch = -dark;
    let uv = in.local / info.body.xy;
    let r = length(uv);
    let ang = atan2(uv.y, uv.x);
    let edge = 0.09 * sin(ang * 5.0 + 0.7) + 0.06 * cos(ang * 9.0 - 1.3) + 0.04 * sin(ang * 13.0 + 2.1);
    let a = scorch * (1.0 - smoothstep(0.28, 0.96, r + edge));
    let linA = 1.0 - pow(1.0 - clamp(a, 0.0, 0.94), 2.0);
    return vec4f(0.0, 0.0, 0.0, linA);
  }
  let bodyHidden = skyHidden(in.local, info.body.xyz);
  let tireHidden = evalTireLobes(in.local, info);
  let hidden = 1.0 - (1.0 - bodyHidden) * (1.0 - tireHidden);
  // Drive whole strictly from bodyHidden (never tireHidden) so tire outer edges still pass through skyShare
  // and never double-darken sunlit asphalt on top of dynamic-shadows.ts + GTAO.
  let whole = max(u.standsIn, smoothstep(0.5, 0.9, bodyHidden));
  var share = 1.0;
  if (hidden > 0.0 && whole < 1.0) { share = mix(skyShare(in.at), 1.0, whole); }
  return vec4f(0.0, 0.0, 0.0, clamp(hidden * dark * share, 0.0, 0.95));
}
struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}
@fragment fn fs_vel(in: Out) -> VelOut {
  return VelOut(evalFs(in), vec2f(0.0));
}
`

/** Real wheel contact lobe in the shade's local XZ frame (cells from car center), half-extents, and [0..1] ground contact weight. */
export interface ShadeWheel {
  readonly lx: number
  readonly lz: number
  readonly rx: number
  readonly rz: number
  readonly weight: number
}

/** What lies under a thing: its middle (the world's cells), its turn about y, half its width along its own x and z, how high it is and how high its underside is over the ground there (cells). Optional `scorch` draws a radial blast/soot stain (#584). */
export interface Shade {
  at: readonly [number, number, number]
  yaw: number
  half: readonly [number, number]
  high: number
  lift: number
  scorch?: number
  /** Stable key (living thing id or negative street car id) enabling parked-car ground height caching. */
  cacheKey?: number
  /** Local road slope `[dy/dlx, dy/dlz]` from the vehicle's pitch & roll quaternion so uphill ground sampling never starts inside terrain. */
  slope?: readonly [number, number]
  /** Real per-wheel contact lobes from each vehicle's actual wheel data (omitting detached wheels, faded by per-wheel lift). */
  wheels?: readonly ShadeWheel[]
}

/** Extracts local `[dy/dlx, dy/dlz]` road slope from a vehicle body quaternion `[qx, qy, qz, qw]`. */
export function shadeSlopeFromQuat(q: readonly [number, number, number, number]): readonly [number, number] {
  const [qx, qy, qz, qw] = q
  const r00 = 1 - 2 * (qy * qy + qz * qz)
  const r02 = 2 * (qx * qz + qy * qw)
  const r10 = 2 * (qx * qy + qz * qw)
  const r11 = 1 - 2 * (qx * qx + qz * qz)
  const r12 = 2 * (qy * qz - qx * qw)
  const r20 = 2 * (qx * qz - qy * qw)
  const r22 = 1 - 2 * (qx * qx + qy * qy)
  if (r11 <= 0.45) return [0, 0]
  const hX = Math.max(Math.hypot(r00, r20), 0.5)
  const hZ = Math.max(Math.hypot(r02, r22), 0.5)
  return [
    Math.max(-0.6, Math.min(0.6, r10 / hX)),
    Math.max(-0.6, Math.min(0.6, r12 / hZ)),
  ]
}

/** Per-frame contact-shadow telemetry for busy-street CPU cost and cache hit-rate reporting. */
export interface UnderStats {
  readonly prepared: number
  readonly cacheHits: number
  readonly cacheMisses: number
  readonly groundSamples: number
  readonly prepMs: number
}

export interface Under {
  /** Prepares vertex, storage, and uniform buffers before a render pass begins; returns true when at least one shadow mesh will draw. */
  prepare(
    to: Target,
    view: View,
    shades: readonly Shade[],
    ground: (x: number, y: number, z: number) => number,
    light: number,
    sun: readonly [number, number, number],
    temporal?: OverlayTemporal,
    contactScale?: number,
    scorchScale?: number,
    sunDrawn?: boolean,
    editSeq?: number,
    roadEpoch?: number,
  ): boolean
  /** Records the prepared shadow meshes into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Workbench-only lazy probe pass: multiplies `probeOut[slot].envContact.w` by `(1 - linA)` at probed pixels matching `depthView`. */
  probe(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** Darkens the ground under each thing; `ground(x, y, z)` is the height of what is under a place (cells), looked for down from `y`; `light` how much of the sky's light there is to keep out (0 to 1). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, shades: readonly Shade[], ground: (x: number, y: number, z: number) => number, light: number, sun: readonly [number, number, number], sharedPass?: GPURenderPassEncoder): void
  readonly stats: UnderStats
  warm?(): Promise<void>
  destroy?(): void
}

/** What the shade reads of the world: whether the sun stands on the ground beside a thing (march's globals and sun maps). */
export interface UnderWorld { globals: GPUBuffer; sunMap: GPUTextureView }

/**
 * Pure helper computing up to 4 real per-wheel contact lobes in local body XZ (cells from center) from a vehicle's
 * actual `feet` and optional carved `wheelProfile`. Omits detached wheels (`detachedMask`), and when `pos`/`rot`/`groundUnder`
 * are supplied, smoothly fades each wheel's contact lobe as that wheel lifts off the road (0 once lifted >= 5.5 cells or flipped).
 */
export function computeShadeWheels(opts: {
  readonly size: readonly [number, number, number]
  readonly front: number
  readonly feet: readonly { readonly at: readonly [number, number, number]; readonly reach: number }[]
  readonly profile?: { readonly feet: readonly { readonly radius: number; readonly width: number; readonly centerLat: number; readonly restHubY: number }[] }
  readonly detachedMask?: number
  readonly pos?: readonly [number, number, number]
  readonly rot?: readonly [number, number, number, number]
  readonly wheelSusp?: readonly { readonly susp: number; readonly detached?: boolean }[]
  readonly groundUnder?: (x: number, y: number, z: number) => number
}): ShadeWheel[] {
  const { size, front, feet, profile, detachedMask = 0, pos, rot, wheelSusp, groundUnder } = opts
  const count = Math.min(feet.length, 4)
  if (!count) return []
  const alongX = (front & 3) < 2
  const latSpan = alongX ? size[2] : size[0]
  let minReach = Infinity
  for (let i = 0; i < feet.length; i++) if (feet[i].reach < minReach) minReach = feet[i].reach
  if (!Number.isFinite(minReach)) minReach = 6

  // Precompute body rotation matrix once when evaluating per-wheel world lift.
  let r00 = 1, r01 = 0, r02 = 0, r10 = 0, r11 = 1, r12 = 0, r20 = 0, r21 = 0, r22 = 1
  const evalLift = Boolean(pos && rot && groundUnder)
  if (rot) {
    const [qx, qy, qz, qw] = rot
    r00 = 1 - 2 * (qy * qy + qz * qz); r01 = 2 * (qx * qy - qz * qw); r02 = 2 * (qx * qz + qy * qw)
    r10 = 2 * (qx * qy + qz * qw); r11 = 1 - 2 * (qx * qx + qz * qz); r12 = 2 * (qy * qz - qx * qw)
    r20 = 2 * (qx * qz - qy * qw); r21 = 2 * (qy * qz + qx * qw); r22 = 1 - 2 * (qx * qx + qy * qy)
  }
  const upright = r11 >= 0.35

  const out: ShadeWheel[] = []
  for (let i = 0; i < count; i++) {
    if (((detachedMask | 0) & (1 << i)) !== 0) continue
    if (wheelSusp?.[i]?.detached) continue
    const foot = feet[i]
    const prof = profile?.feet[i]
    const fLat = alongX ? foot.at[2] : foot.at[0]
    const sideLow = fLat < latSpan * 0.5
    const radius = prof ? prof.radius : Math.max(3.05, Math.min(3.45, minReach * 0.55))
    const width = prof ? prof.width : Math.max(2.3, radius * 0.72)
    const wheelLat = prof ? prof.centerLat : (sideLow ? 0.8 : latSpan - 0.8)
    const restHubY = prof ? prof.restHubY : foot.at[1]
    const hx = alongX ? foot.at[0] : wheelLat
    const hz = alongX ? wheelLat : foot.at[2]
    const lx = hx - size[0] * 0.5
    const ly = restHubY - size[1] * 0.5
    const lz = hz - size[2] * 0.5

    let weight = 1.0
    if (evalLift) {
      if (!upright) {
        weight = 0
      } else {
        const susp = wheelSusp?.[i]?.susp ?? 0
        const wx = pos![0] + r00 * lx + r01 * ly + r02 * lz + r01 * susp
        const wy = pos![1] + r10 * lx + r11 * ly + r12 * lz + r11 * susp
        const wz = pos![2] + r20 * lx + r21 * ly + r22 * lz + r21 * susp
        const gy = groundUnder!(wx, wy + radius + 1.5, wz)
        const wheelLift = Math.max(0, (wy - radius) - gy)
        weight = Math.max(0, Math.min(1, 1 - wheelLift / 5.5))
      }
    }
    if (weight <= 0.01) continue
    const rx = alongX ? Math.max(1.8, radius * 0.88) : Math.max(1.3, width * 0.72)
    const rz = alongX ? Math.max(1.3, width * 0.72) : Math.max(1.8, radius * 0.88)
    out.push({ lx, lz, rx, rz, weight })
  }
  return out
}

/**
 * How far the shade under a thing `high` cells tall is moved the way its shadow falls (cells, x and z), with `sun` towards the sun: as
 * far as half its height would throw it. Not where the frame draws the sun's own shadow of it (`sunDrawn`): that one knows where the
 * sun is kept off by the houses, and this one beside it was a second, black, on a street that lay in shade already (#1972).
 * Nor with no sun up, at night and in a dark studio.
 */
export function thrown(high: number, sun: readonly [number, number, number], sunDrawn: boolean): [number, number] {
  if (sunDrawn || sun[1] <= 0.05) return [0, 0]
  const flat = Math.hypot(sun[0], sun[2]) || 1, far = Math.min(8, high / 2 / Math.max(sun[1], 0.25)) * Math.min(1, flat * 2)
  return [-(sun[0] / flat) * far, -(sun[2] / flat) * far]
}

interface GroundCacheEntry {
  mx: number
  mz: number
  y: number
  yaw: number
  hx: number
  hz: number
  editSeq: number
  roadEpoch: number
  frame: number
  readonly heights: Float32Array
}

/** Center-outward traversal order for grid axes so steep uphill/cross-slope samples propagate height from the car center outward. */
function centerOutwardOrder(count: number): readonly number[] {
  const mid = (count - 1) * 0.5
  return Array.from({ length: count }, (_, i) => i).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid) || a - b)
}
const GRID_U_ORDER = centerOutwardOrder(UNDER_GRID_U)
const GRID_V_ORDER = centerOutwardOrder(UNDER_GRID_V)

/**
 * Samples the 5×4 hill-conforming ground grid center-outward using the vehicle's slope and already-sampled
 * inward neighbors to pick each `ground(x, yStart, z)` start height cleanly above steep SF slopes (25–31.5%+)
 * without starting high enough to catch a garage ceiling or bridge deck overhead.
 */
function sampleGroundGrid(
  out: Float32Array,
  ground: (x: number, y: number, z: number) => number,
  mx: number,
  my: number,
  mz: number,
  c: number,
  sn: number,
  hx: number,
  hz: number,
  high: number,
  slope?: readonly [number, number],
): void {
  out.fill(NaN)
  const baseY = my - high * 0.5
  const sx = slope ? Math.max(-0.6, Math.min(0.6, slope[0])) : 0
  const sz = slope ? Math.max(-0.6, Math.min(0.6, slope[1])) : 0
  const stepU = (2 * hx) / (UNDER_GRID_U - 1)
  const stepV = (2 * hz) / (UNDER_GRID_V - 1)
  // Keep start clearance near roofline (~0.75 m above predicted road): clears 31.5%+ grades per grid step
  // even when `slope` is omitted, while staying well below 2.0 m+ garage ceilings and 4.5 m+ bridges.
  const clearance = Math.min(8.5, Math.max(6.8, high * 0.55))
  const midU = (UNDER_GRID_U - 1) * 0.5
  const midV = (UNDER_GRID_V - 1) * 0.5

  for (let oi = 0; oi < GRID_V_ORDER.length; oi++) {
    const iv = GRID_V_ORDER[oi]
    const v = (iv / (UNDER_GRID_V - 1)) * 2 - 1
    const lz = v * hz
    const dvIn = iv < midV ? 1 : iv > midV ? -1 : 0
    for (let oj = 0; oj < GRID_U_ORDER.length; oj++) {
      const iu = GRID_U_ORDER[oj]
      const u = (iu / (UNDER_GRID_U - 1)) * 2 - 1
      const lx = u * hx
      const duIn = iu < midU ? 1 : iu > midU ? -1 : 0

      let predY = baseY + sx * lx + sz * lz
      // Extrapolate from already-sampled inward neighbors along U and V (clamped to realistic max grade).
      if (duIn !== 0) {
        const h1 = out[iv * UNDER_GRID_U + (iu + duIn)]
        if (Number.isFinite(h1)) {
          const iu2 = iu + duIn * 2
          const h2 = iu2 >= 0 && iu2 < UNDER_GRID_U ? out[iv * UNDER_GRID_U + iu2] : NaN
          const maxStep = stepU * 0.45
          const dStep = Number.isFinite(h2)
            ? Math.max(-maxStep, Math.min(maxStep, h1 - h2))
            : Math.max(-maxStep, Math.min(maxStep, -duIn * sx * stepU))
          predY = Math.max(predY, h1 + dStep)
        }
      }
      if (dvIn !== 0) {
        const h1 = out[(iv + dvIn) * UNDER_GRID_U + iu]
        if (Number.isFinite(h1)) {
          const iv2 = iv + dvIn * 2
          const h2 = iv2 >= 0 && iv2 < UNDER_GRID_V ? out[iv2 * UNDER_GRID_U + iu] : NaN
          const maxStep = stepV * 0.45
          const dStep = Number.isFinite(h2)
            ? Math.max(-maxStep, Math.min(maxStep, h1 - h2))
            : Math.max(-maxStep, Math.min(maxStep, -dvIn * sz * stepV))
          predY = Math.max(predY, h1 + dStep)
        }
      }

      const x = mx + c * lx + sn * lz
      const z = mz - sn * lx + c * lz
      const yStart = predY + clearance
      const hit = ground(x, yStart, z)
      // When `world_under` starts inside a solid wall or pole (`y <= solid_top`), it returns `floor(y) + 1 > yStart`.
      // Fall back to the predicted road plane `predY` so the shade never climbs facades/poles or poisons outward extrapolation;
      // normal kerbs (~1.5 cells) and real slopes up to 31.5%+ always return strictly below `yStart`.
      out[iv * UNDER_GRID_U + iu] = hit > yStart - 0.05 ? predY : hit
    }
  }
}

function buildStaticGridIndices(maxShades: number): Uint16Array<ArrayBuffer> {
  const out = new Uint16Array(maxShades * UNDER_GRID_INDICES)
  let ptr = 0
  for (let s = 0; s < maxShades; s++) {
    const base = s * UNDER_GRID_VERTS
    for (let iv = 0; iv < UNDER_GRID_V - 1; iv++) {
      for (let iu = 0; iu < UNDER_GRID_U - 1; iu++) {
        const i00 = base + iv * UNDER_GRID_U + iu
        const i10 = i00 + 1
        const i01 = i00 + UNDER_GRID_U
        const i11 = i01 + 1
        out[ptr++] = i00; out[ptr++] = i10; out[ptr++] = i11
        out[ptr++] = i00; out[ptr++] = i11; out[ptr++] = i01
      }
    }
  }
  return out
}

export async function under(device: GPUDevice, format: GPUTextureFormat, options?: { defer?: boolean; world?: () => UnderWorld | null | undefined }): Promise<Under> {
  const bgl = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
  ] })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const vertexBuffers: GPUVertexBufferLayout[] = [{
    arrayStride: UNDER_VERT_WORDS * 4,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x2' },
      { shaderLocation: 2, offset: 20, format: 'uint32' },
    ],
  }]
  const colorTarget: GPUColorTargetState = { format, blend: { color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }
  let pipeline: GPURenderPipeline | null = null
  let pipelineVel: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (pipeline && pipelineVel) return Promise.resolve()
    return (warming ??= shader(device, 'under', code()).then((module) => {
      const vertexState: GPUVertexState = { module, entryPoint: 'vs', buffers: vertexBuffers }
      return Promise.all([
        createRenderPipelineAsync(device, {
          label: 'under', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module, entryPoint: 'fs', targets: [colorTarget] },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'under-vel', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module, entryPoint: 'fs_vel', targets: [colorTarget, { format: VELOCITY_FORMAT, writeMask: 0 }] },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
      ])
    }).then(
      ([p, pv]) => { pipeline = p; pipelineVel = pv },
      (e) => { warming = null; console.error('under pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  const uniforms = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const corners = device.createBuffer({ size: MOST * UNDER_GRID_VERTS * UNDER_VERT_WORDS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const infoBuf = device.createBuffer({ size: MOST * INFO_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const staticIndices = buildStaticGridIndices(MOST)
  const indexBuf = device.createBuffer({ size: staticIndices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(indexBuf, 0, staticIndices)

  // (Before the march is up, and in a test, there is no world: a dummy whose flags say so.)
  let none: UnderWorld | null = null, noneTex: GPUTexture | null = null, bound: (UnderWorld & { group: GPUBindGroup }) | null = null
  const bindFor = (): GPUBindGroup => {
    const w = options?.world?.() ?? (none ??= (() => {
      noneTex = device.createTexture({ label: 'under-no-sun', size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      return { globals: device.createBuffer({ label: 'under-no-globals', size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM }), sunMap: noneTex.createView({ dimension: '2d-array' }) }
    })())
    if (!bound || bound.globals !== w.globals || bound.sunMap !== w.sunMap) {
      bound = {
        globals: w.globals,
        sunMap: w.sunMap,
        group: device.createBindGroup({
          label: 'under',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: w.globals } },
            { binding: 2, resource: w.sunMap },
            { binding: 3, resource: { buffer: infoBuf } },
          ],
        }),
      }
    }
    return bound.group
  }

  const vertRaw = new ArrayBuffer(MOST * UNDER_GRID_VERTS * UNDER_VERT_WORDS * 4)
  const data = new Float32Array(vertRaw)
  const dataU32 = new Uint32Array(vertRaw)
  const infoData = new Float32Array(MOST * INFO_FLOATS)
  const uData = new Float32Array(16)
  const groundCache = new Map<number, GroundCacheEntry>()
  const scratchHeights = new Float32Array(UNDER_GRID_VERTS)
  const candidates: { s: Shade; dist: number; dark: number; hx: number; hz: number; isScorch: boolean }[] = []
  let frameSeq = 0
  let prepared = 0
  let preparedWriteVel = false
  const stats = { prepared: 0, cacheHits: 0, cacheMisses: 0, groundSamples: 0, prepMs: 0 }

  // Lazily initialized probe pipeline (zero compile cost outside workbench pick).
  let probeBgl1: GPUBindGroupLayout | null = null
  let probePipeColor: GPURenderPipeline | null = null
  const ensureProbe = () => {
    if (probePipeColor) return
    const probeCode = `${code()}
${SHADER_PROBE_STRUCTS_WGSL}
@group(1) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(1) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(1) @binding(2) var probeDepthTex: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
@fragment fn fs_probe(in: Out) -> @location(0) vec4f {
  let slot = findProbeSlot(in.pos.xy);
  if (slot < 0) { discard; }
  let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
  if (in.pos.z < zBuf - max(1e-5, zBuf * 2e-2)) { discard; }
  let c = evalFs(in);
  let i = u32(slot);
  if (probeOut[i].diffuseSource.w < 1.5) {
    probeOut[i].envContact.w *= (1.0 - c.a);
  }
  return vec4f(0.0);
}
`
    const probeMod = device.createShaderModule({ label: 'under-probe', code: probeCode })
    probeBgl1 = device.createBindGroupLayout({
      label: 'under-probe-bgl1',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const probeLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl, probeBgl1] })
    probePipeColor = createRenderPipeline(device, {
      label: 'under-probe',
      layout: probeLayout,
      vertex: { module: probeMod, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: {
        module: probeMod,
        entryPoint: 'fs_probe',
        targets: [{ format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'studio', allowSync: true })
  }

  const self: Under = {
    stats,
    warm,
    prepare(to, view, shades, ground, light, sun, temporal, contactScale = 1.0, scorchScale = 1.0, sunDrawn = false, editSeq = 0, roadEpoch = 0) {
      if (!pipeline || !pipelineVel) { prepared = 0; stats.prepared = 0; void warm(); return false }
      const t0 = performance.now()
      frameSeq++
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      let cacheHits = 0
      let cacheMisses = 0
      let groundSamples = 0

      // Smooth distance fade (75 m -> 110 m) and behind-camera culling before ground sampling.
      candidates.length = 0
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
      for (let i = 0; i < shades.length; i++) {
        const s = shades[i]
        const dx = s.at[0] - ex, dy = s.at[1] - ey, dz = s.at[2] - ez
        const dist = Math.hypot(dx, dy, dz)
        if (dist >= UNDER_FADE_END) continue
        const isScorch = (s.scorch ?? 0) > 0.01
        const pad = isScorch ? 14 : Math.min(REACH, 3 + s.high)
        const hx = s.half[0] + pad, hz = s.half[1] + pad
        const ahead = dx * fx + dy * fy + dz * fz
        if (ahead < -(Math.max(hx, hz) + 14)) continue
        const ft = Math.max(0, Math.min(1, (dist - UNDER_FADE_START) / (UNDER_FADE_END - UNDER_FADE_START)))
        const distFade = 1 - ft * ft * (3 - 2 * ft)
        const rawDark = isScorch
          ? Math.min(0.92, s.scorch! * scorchScale) * Math.max(0, 1 - s.lift / 28)
          : Math.min(1, light * contactScale) * Math.max(0, 1 - s.lift / 20)
        const dark = rawDark * distFade
        if (dark <= 0.01) continue
        candidates.push({ s, dist, dark, hx, hz, isScorch })
      }
      if (candidates.length > MOST) {
        candidates.sort((a, b) => a.dist - b.dist)
        candidates.length = MOST
      }

      let n = 0
      for (let ci = 0; ci < candidates.length; ci++) {
        const { s, dark, hx, hz, isScorch } = candidates[ci]
        const c = Math.cos(s.yaw), sn = Math.sin(s.yaw)
        const [tx, tz] = thrown(isScorch ? 0 : s.high, sun, sunDrawn)
        const mx = s.at[0] + tx, mz = s.at[2] + tz
        const encDark = isScorch ? -dark : dark
        const bx = isScorch ? hx : s.half[0], bz = isScorch ? hz : s.half[1], high = Math.max(1, s.high)
        const liftY = isScorch ? UNDER_LIFT_SCORCH : UNDER_LIFT_CAR

        // Ground height lookup with per-car caching (parked cars hit cache with 0 groundUnder calls;
        // invalidated on move, world edit, or Bay terrain pack load `roadEpoch`).
        let heights: Float32Array
        if (s.cacheKey !== undefined) {
          let entry = groundCache.get(s.cacheKey)
          if (
            entry
            && entry.editSeq === editSeq
            && entry.roadEpoch === roadEpoch
            && Math.abs(entry.mx - mx) < 0.05
            && Math.abs(entry.mz - mz) < 0.05
            && Math.abs(entry.y - s.at[1]) < 0.25
            && Math.abs(entry.yaw - s.yaw) < 0.005
            && Math.abs(entry.hx - hx) < 0.05
            && Math.abs(entry.hz - hz) < 0.05
          ) {
            entry.frame = frameSeq
            heights = entry.heights
            cacheHits++
          } else {
            if (!entry) {
              entry = { mx, mz, y: s.at[1], yaw: s.yaw, hx, hz, editSeq, roadEpoch, frame: frameSeq, heights: new Float32Array(UNDER_GRID_VERTS) }
              groundCache.set(s.cacheKey, entry)
            } else {
              entry.mx = mx; entry.mz = mz; entry.y = s.at[1]; entry.yaw = s.yaw; entry.hx = hx; entry.hz = hz; entry.editSeq = editSeq; entry.roadEpoch = roadEpoch; entry.frame = frameSeq
            }
            heights = entry.heights
            sampleGroundGrid(heights, ground, mx, s.at[1], mz, c, sn, hx, hz, high, s.slope)
            cacheMisses++
            groundSamples += UNDER_GRID_VERTS
          }
        } else {
          heights = scratchHeights
          sampleGroundGrid(heights, ground, mx, s.at[1], mz, c, sn, hx, hz, high, s.slope)
          cacheMisses++
          groundSamples += UNDER_GRID_VERTS
        }

        // Write 5×4 hill-conforming grid vertices for shade `n`.
        let vOff = n * UNDER_GRID_VERTS * UNDER_VERT_WORDS
        let vi = 0
        for (let iv = 0; iv < UNDER_GRID_V; iv++) {
          const v = (iv / (UNDER_GRID_V - 1)) * 2 - 1
          const lz = v * hz
          for (let iu = 0; iu < UNDER_GRID_U; iu++) {
            const u = (iu / (UNDER_GRID_U - 1)) * 2 - 1
            const lx = u * hx
            const x = mx + c * lx + sn * lz
            const z = mz - sn * lx + c * lz
            data[vOff + 0] = x - ex
            data[vOff + 1] = heights[vi++] + liftY - ey
            data[vOff + 2] = z - ez
            data[vOff + 3] = lx
            data[vOff + 4] = lz
            dataU32[vOff + 5] = n
            vOff += UNDER_VERT_WORDS
          }
        }

        // Write per-shade body + up to 4 real tire contact lobes into storage buffer.
        const io = n * INFO_FLOATS
        infoData[io + 0] = bx; infoData[io + 1] = bz; infoData[io + 2] = high; infoData[io + 3] = encDark
        const wheels = !isScorch ? s.wheels : undefined
        const w0 = wheels?.[0], w1 = wheels?.[1], w2 = wheels?.[2], w3 = wheels?.[3]
        infoData[io + 4] = w0 ? w0.lx : 0; infoData[io + 5] = w0 ? w0.lz : 0
        infoData[io + 6] = w1 ? w1.lx : 0; infoData[io + 7] = w1 ? w1.lz : 0
        infoData[io + 8] = w2 ? w2.lx : 0; infoData[io + 9] = w2 ? w2.lz : 0
        infoData[io + 10] = w3 ? w3.lx : 0; infoData[io + 11] = w3 ? w3.lz : 0
        infoData[io + 12] = w0 ? w0.rx : 1; infoData[io + 13] = w0 ? w0.rz : 1
        infoData[io + 14] = w1 ? w1.rx : 1; infoData[io + 15] = w1 ? w1.rz : 1
        infoData[io + 16] = w2 ? w2.rx : 1; infoData[io + 17] = w2 ? w2.rz : 1
        infoData[io + 18] = w3 ? w3.rx : 1; infoData[io + 19] = w3 ? w3.rz : 1
        infoData[io + 20] = w0 ? w0.weight : 0
        infoData[io + 21] = w1 ? w1.weight : 0
        infoData[io + 22] = w2 ? w2.weight : 0
        infoData[io + 23] = w3 ? w3.weight : 0
        n++
      }

      if (groundCache.size > MOST * 3) {
        const expireBefore = frameSeq - 120
        for (const [k, v] of groundCache) if (v.frame < expireBefore) groundCache.delete(k)
      }

      prepared = n
      stats.prepared = n
      stats.cacheHits = cacheHits
      stats.cacheMisses = cacheMisses
      stats.groundSamples = groundSamples
      if (!n) {
        stats.prepMs = performance.now() - t0
        return false
      }
      uData[0] = view.right[0]; uData[1] = view.right[1]; uData[2] = view.right[2]; uData[3] = view.tanHalf
      uData[4] = view.up[0]; uData[5] = view.up[1]; uData[6] = view.up[2]; uData[7] = to.size[0] / to.size[1]
      uData[8] = view.forward[0]; uData[9] = view.forward[1]; uData[10] = view.forward[2]; uData[11] = sunDrawn || sun[1] <= 0.05 ? 0 : 1
      uData[12] = temporal?.ndcJitter[0] ?? 0; uData[13] = temporal?.ndcJitter[1] ?? 0; uData[14] = 0; uData[15] = 0
      device.queue.writeBuffer(uniforms, 0, uData)
      device.queue.writeBuffer(corners, 0, data, 0, n * UNDER_GRID_VERTS * UNDER_VERT_WORDS)
      device.queue.writeBuffer(infoBuf, 0, infoData, 0, n * INFO_FLOATS)
      stats.prepMs = performance.now() - t0
      return true
    },
    record(pass) {
      if (!prepared || !pipeline || !pipelineVel) return
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, bindFor())
      pass.setVertexBuffer(0, corners)
      pass.setIndexBuffer(indexBuf, 'uint16')
      pass.drawIndexed(prepared * UNDER_GRID_INDICES)
    },
    probe(pass, queryBuf, outBuf, depthView) {
      if (!prepared) return
      ensureProbe()
      if (!probeBgl1 || !probePipeColor) return
      const bg1 = device.createBindGroup({
        layout: probeBgl1,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probePipeColor)
      pass.setBindGroup(0, bindFor())
      pass.setBindGroup(1, bg1)
      pass.setVertexBuffer(0, corners)
      pass.setIndexBuffer(indexBuf, 'uint16')
      pass.drawIndexed(prepared * UNDER_GRID_INDICES)
    },
    draw(encoder, to, view, shades, ground, light, sun, sharedPass) {
      if (!self.prepare(to, view, shades, ground, light, sun)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({ label: 'under', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    destroy() {
      try { uniforms.destroy() } catch { /* ignore */ }
      try { corners.destroy() } catch { /* ignore */ }
      try { infoBuf.destroy() } catch { /* ignore */ }
      try { indexBuf.destroy() } catch { /* ignore */ }
      try { none?.globals.destroy(); noneTex?.destroy() } catch { /* ignore */ }
    },
  }
  return self
}
