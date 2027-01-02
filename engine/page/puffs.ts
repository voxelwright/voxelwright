import type { PreparedSmoke, SmokeRegion } from './paged-effects.ts'
// Fire, smoke and dust (#151, #166, #165): soft volumetric billows that face the eye, depth-faded
// smoothly against scene geometry (no hard billboard intersection lines), lit by directional world
// shadows (sunMap) and dynamic local lights (fires, explosions, street lamps, car headlights).
// When a voxel solidity sampler is attached (`setSolidSampler`), an internal 32^3 Eulerian
// `SmokeGrid` advects buoyant indoor smoke beneath solid ceilings and vents it through openings.
import { DEPTH, FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, SUNLIT, type Marcher, type OverlayTemporal, type View } from './march.ts'
import { LIGHT_EXTRA, LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsEval, type LocalLightSink } from './lights.ts'
import { crashOpening } from './crash-opening.ts'
import type { Piece } from './pieces.ts'
import { CRASH_IMPACT_FLOATS, CRASH_IMPACT_LANES, ENGINE_FIRE, crashGridShown, crashPointCpu, impactSeverity, type CrashGridShown, type DeformState } from './crash-field.ts'
import { SmokeGrid, SMOKE_CELL_SIZE, SMOKE_GRID_SIZE, type SmokeBounds, type SolidBoxSampler, type SolidSampler } from './smoke-grid.ts'
import type { HeroHeat } from './heat-field.ts'
import { createBillows, NOTED, SMALL_SMOKE_FORMAT, SMALL_SMOKE_NOTES, viewShare, type Billows } from './billows.ts'
import { ventFace } from './vent-face.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

export { SmokeGrid, SMOKE_CELL_SIZE, type SmokeBounds, type SolidBoxSampler, type SolidSampler }
export type { Billows }

type Point = [number, number, number]
function rotate(point: Point, rotation: Piece['rot'], inverse = false): Point {
  const [x, y, z, w] = rotation, [px, py, pz] = point
  const tx = 2 * (y * pz - z * py), ty = 2 * (z * px - x * pz), tz = 2 * (x * py - y * px)
  const spin = inverse ? -w : w
  return [px + spin * tx + y * tz - z * ty, py + spin * ty + z * tx - x * tz, pz + spin * tz + x * ty - y * tx]
}
const vents = new WeakMap<Piece, { state: DeformState; revision: number; grid: CrashGridShown | undefined; faces: Uint32Array; offset: Point; rest: Point }>()
/** Find the grille, lamp or trim face nearest the front impact, then carry it with the car. */
export function engineVent(piece: Piece, bonnet: readonly [number, number, number]): readonly [number, number, number] {
  const state = piece.deform
  if (!state?.impactCount || !piece.cell) return bonnet
  const { faces, size, com } = piece.born
  let vent = vents.get(piece)
  const grid = crashGridShown(state)
  if (vent?.state !== state || vent.revision !== state.revision || vent.grid !== grid || vent.faces !== faces) {
    const toBonnet: Point = [bonnet[0] - piece.pos[0], bonnet[1] - piece.pos[1], bonnet[2] - piece.pos[2]]
    const hood = rotate(toBonnet, piece.rot, true).map((v, i) => com[i] + v / piece.cell)
    const front = state.front < 2 ? 0 : 2, across = 2 - front
    const sign = state.front % 2 === 0 ? 1 : -1, nose = sign > 0 ? size[front] : 0
    let beside = hood[across], deepest = -1
    const impacts = state.impacts, count = state.impactCount
    if (impacts) for (let i = 0; i < count; i++) {
      const o = i * CRASH_IMPACT_FLOATS
      if (sign * (impacts[o + front] - size[front] / 2) > 0) {
        const sev = impactSeverity(impacts[o + CRASH_IMPACT_LANES.closingSpeed], impacts[o + CRASH_IMPACT_LANES.impulse])
        if (sev > deepest) {
          beside = impacts[o + across]
          deepest = sev
        }
      }
    }
    // A part without an opaque nose face vents over the front edge of its bounds.
    const edge: Point = [size[0] / 2, size[1], size[2] / 2]
    edge[front] = nose
    edge[across] = Math.max(0, Math.min(size[across], beside))
    // (The look's nose faces are listed once a look, not looked for among all its faces at every dent, #958.)
    const face = ventFace(faces, size, front, sign, beside, hood[1], piece.cell, edge)
    // The flame, the missing outer skin and the recessed walls use the same mouth.
    const large = state.hoodDamage >= 0.7, prior = piece.opening
    const sameMouth = prior && prior.axis === front && prior.sign === sign && prior.large === large &&
      prior.face.every((v, i) => v === face[i]) && prior.cabin.every((v, i) => v === state.cabin[i])
    if (piece.skin && !sameMouth) {
      piece.opening = crashOpening(piece.skin, size, piece.cell, face, front, sign, large, state.cabin)
    }
    const normal: Point = [0, 0, 0], offset: Point = [0, 0, 0]
    normal[front] = sign
    const root = piece.opening?.root
    const bent = crashPointCpu(state, root ?? face, normal)
    for (let i = 0; i < 3; i++) offset[i] = (bent.pos[i] - com[i]) * piece.cell + (root ? 0 : bent.norm[i] * 0.16)
    vent = { state, revision: state.revision, grid, faces, offset, rest: [...(root ?? face)] }
    vents.set(piece, vent)
  }
  const offset = rotate(vent.offset, piece.rot)
  return [piece.pos[0] + offset[0], piece.pos[1] + offset[1], piece.pos[2] + offset[2]]
}
/** Original-rest counterpart to the world-space vent, for thermal deposition. */
export function engineVentRest(piece: Piece, bonnet: readonly [number,number,number], origin: readonly [number, number, number], scale = 1): Point {
  engineVent(piece,bonnet)
  const rest = piece.cell && piece.deform?.impactCount ? vents.get(piece)?.rest : undefined
  const fallback = rotate([bonnet[0]-piece.pos[0],bonnet[1]-piece.pos[1],bonnet[2]-piece.pos[2]],piece.rot,true)
  const p = rest ?? fallback.map((v,i) => piece.born.com[i]+v/(piece.cell || 1))
  return [origin[0]+p[0]*scale,origin[1]+p[1]*scale,origin[2]+p[2]*scale]
}

export interface EngineVentHeat {
  readonly field: HeroHeat
  /** The same car's coarse far skin (`heroLod1`), scorched alongside so it matches at racing distance. */
  readonly mirror?: HeroHeat
  readonly rest: readonly [number,number,number]
  readonly bodyLength: number
}

/** World horizontal outward direction of a damaged vehicle's nose so steam and smoke clear the hood from every heading (#92). */
export function engineOut(piece: Piece): readonly [number, number, number] | undefined {
  const state = piece.deform
  if (!state) return undefined
  const local: Point = state.front === 0 ? [1, 0, 0] : state.front === 1 ? [-1, 0, 0] : state.front === 2 ? [0, 0, 1] : [0, 0, -1]
  const w = rotate(local, piece.rot)
  const len = Math.hypot(w[0], w[2])
  return len > 1e-4 ? [w[0] / len, 0, w[2] / len] : undefined
}

/**
 * C1-continuous soft-particle depth-fade curve (cubic Hermite S-curve, #1566):
 * vanishes with zero slope at `deltaZ = 0` (`f(0) = 0, f'(0+) = 0`) to eliminate hard billboard
 * intersection seams against walls, floors, and cover while remaining strictly monotonic on `[0, fadeDist]`.
 */
export function evalSoftDepthFade(deltaZ: number, fadeDist: number): number {
  if (!(deltaZ > 0) || !(fadeDist > 0) || !Number.isFinite(deltaZ) || !Number.isFinite(fadeDist)) return 0
  const t = Math.min(1, deltaZ / Math.max(fadeDist, 1e-4))
  return t * t * (3 - 2 * t)
}

/** A struck car's steam and smoke is gone within this many cells of the eye, and whole from the second on. The camera
 * behind a driven car is 6 m back, so the plume over its bonnet stays whole while what blows past the lens goes. */
const LENS_GONE = 12, LENS_WHOLE = 45

/** A broken wall's dust is gone when the eye touches it, and whole from this many cells off: the eye runs through it, and it is to be seen from there. With
 * less cover than `FAINT` left (or a fifth of its own, if that is less) it is not drawn. */
const BESIDE = 4, FAINT = 0.14

/** How much of a struck car's plume is left `gap` cells from the eye, 0 to 1 (#2504). */
export function lensClear(gap: number): number {
  return evalSoftDepthFade(gap - LENS_GONE, LENS_WHOLE - LENS_GONE)
}

/** The chest and head of someone on foot: from and to how far over their soles, and half as wide, in cells. */
const CHEST = 9, HEAD = 20, SHOULDER = 2.8

/**
 * How much of a broken wall's puff is left, 0 to 1, so that it does not stand before the chest and head of the runner the eye
 * follows: none when they are well inside its disc, all when they are past its rim. `right`, `up` and `deep` are the puff's
 * middle as the eye has it, the next three the runner's soles; behind them it may stand as it likes.
 */
export function besideRunner(right: number, up: number, deep: number, soleRight: number, soleUp: number, soleDeep: number, size: number): number {
  if (!(deep > 0) || !(soleDeep > 1) || deep >= soleDeep) return 1
  const k = deep / soleDeep, middle = (CHEST + HEAD) / 2, half = (HEAD - CHEST) / 2
  const off = Math.hypot(Math.max(0, Math.abs(right - soleRight * k) - SHOULDER * k), Math.max(0, Math.abs(up - (soleUp + middle) * k) - half * k)) / Math.max(size, 1e-3)
  return evalSoftDepthFade(off - 0.45, 0.33) ** 2
}

/** Added to the seed of a broken wall's puff, which the shader gives a body of its own: none of what it makes of a seed reads this bit. */
export const WALL_DUST = 65536
const MOST = 3072
/** Maximum advected smoke-grid cells rendered per frame alongside particle puffs. */
const GRID_PUFFS_MAX = 384
/** A puff that lives longer than this many seconds is one of the first KEPT. */
const LASTS = 8, KEPT = 384
/** Below this heat the shader gives a puff with cover no glow: it is smoke, and the air's, no longer the engine's. */
const GLOWS = 0.08
// The same one-draw lifetime as the vent flames, but a facing quad like
// other exhaust particles. Negative flame phases are always <= -1.
const ATTACHED_JET = -0.5
/** An attached jet this near (cells) a nozzle whose plume is drawn elsewhere is left out (#2095). Wide enough for
 * last step's jet, which a car at 200 km/h has left 10 to 40 cells behind. */
const JET_COVERED = 64
/** How far (cells) a fire nobody names may move in a frame and still be the same fire: 20 m/s at 10 frames a second. */
const FIRE_REACH = 30
/** Where a burning engine is this frame; its glowing puffs go with it (#1296). `lit` is the step it was first seen, `fed` the last it burned. */
interface FireSeat { readonly car: object | undefined; readonly lit: number; x: number; y: number; z: number; fed: number }
/** Numbers a puff as the GPU is told it: where (finest cells from the anchor) and how big; its colour and how much it covers; how hot, its own number, how far through its life. */
const EACH = 12

/** Random squares a side of the texture the smoke's lumps are read from (a power of two: seeds are masked by it, and it repeats). */
const LUMPS = 128

const CODE = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, resX: f32,
  forward: vec3f, resY: f32,
  sun: vec3f, day: f32,
  hasWorld: u32, smokeGain: f32, flameGain: f32, step: u32,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var lumps: texture_2d<f32>;
@group(0) @binding(3) var between: sampler;
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
${SUNLIT}
${localLightsEval()}

// Procedural town street lamps (matching pieces.ts / march.ts 1280x800 block grid) so town night smoke catches lamp glow.
// The pool is the world's (march-shade.ts): squared, so smoke mid-block is as dark as the street under it (#255: summed
// straight, it glowed amber between the lamps). Smoke scatters light every way, so it takes what faces the lamps, not
// what faces up.
fn puffTownLamps(at: vec3f, n: vec3f) -> f32 {
  let worldXZ = at.xz + vec2f(g.fog.w, g.fogTint.a);
  let out = (floor(worldXZ / vec2f(1280.0, 800.0)) + 0.5) * vec2f(1280.0, 800.0) - vec2f(700.0, 4070.0);
  if (dot(out, out) >= 35000.0 * 35000.0) { return 0.0; }
  let block = worldXZ - floor(worldXZ / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
  var pool = 0.0;
  var aim = 0.0;
  for (var k = 0; k < 9; k++) {
    let lamp = array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
    var to = lamp - block;
    to -= round(to / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
    let each = 1.0 / (1.0 + dot(to, to) / 6400.0);
    pool += each;
    aim += each * (0.35 + 0.65 * max(dot(n, normalize(vec3f(to.x, 60.0, to.y))), 0.0));
  }
  return min(pool * pool, 1.2) * aim / max(pool, 0.0001);
}

// Forward-scattering silver-lining & internal volumetric multiple-scattering glow from nearby local lights
// (crimson car taillights, warm streetlights, headlights, fires, #1567). Summed at a puff's corners (#1878); the pixel
// weighs the sums by its own rim and thickness (smokeScatter).
struct Scatter { wrap: vec3f, rim: vec3f, glow: vec3f }
fn evalSmokeScatter(p: vec3f, n: vec3f, rd: vec3f) -> Scatter {
  var sum = Scatter(vec3f(0.0), vec3f(0.0), vec3f(0.0));
  if (localLights.info.x == 0u) { return sum; }
  let masks = localLightMask(p);
  for (var word = 0u; word < 2u; word++) {
    var mask = select(masks.x, masks.y, word == 1u);
    let baseIdx = word * 32u;
    while (mask != 0u) {
      let bit = countTrailingZeros(mask);
      mask &= mask - 1u;
      let l = localLights.items[baseIdx + bit];
      let toL = l.posRange.xyz - p;
      let d2 = dot(toL, toL);
      let norm2 = d2 * l.posRange.w;
      if (norm2 >= 1.0) { continue; }
      let invD = inverseSqrt(max(d2, 9.0));
      let L = toL * invD;
      var spot = 1.0;
      if (l.dirCone.w > -1.5) {
        let cosA = dot(-L, l.dirCone.xyz);
        if (cosA <= l.dirCone.w) { continue; }
        let uCone = clamp((cosA - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
        let cone = uCone * uCone * (3.0 - 2.0 * uCone);
        spot = mix(cone, cone * (0.38 + 0.62 * cone * cone), l.shape.y);
      }
      let win = 1.0 - norm2 * norm2;
      let att = (win * win) / (1.0 + d2 * l.shape.x);
      let rad = l.colSpot.rgb * (att * spot);
      // Soft spherical wrap illumination + forward-scattering backlit rim + internal Beer-Lambert multi-scatter glow.
      let wrapNdl = clamp((dot(n, L) + 0.52) / 1.52, 0.0, 1.0);
      let fwd = pow(max(dot(rd, L), 0.0), 2.2);
      // Chromatic saturation lift lets red taillights and warm streetlights glow vividly inside dense white/grey drift smoke.
      let lMax = max(rad.r, max(rad.g, rad.b));
      let lMin = min(rad.r, min(rad.g, rad.b));
      let sat = (lMax - lMin) / max(lMax, 1e-4);
      let nearGlow = (1.0 - smoothstep(0.0, 0.65, norm2)) * (0.45 + 0.75 * sat);
      sum.wrap += rad * (wrapNdl * 0.28);
      sum.rim += rad * (0.28 + 0.85 * fwd);
      sum.glow += rad * (nearGlow * 0.42);
    }
  }
  return sum;
}
fn smokeScatter(wrap: vec3f, rim: vec3f, glow: vec3f, roundZ: f32, body: f32, billow: f32) -> vec3f {
  let rimEdge = pow(1.0 - max(roundZ, 0.0), 1.65) * (0.45 + 0.55 * (1.0 - body * 0.42));
  // Optically translucent internal cloud thickness: peaks where smoke billows are dense yet backlit from inside.
  let internalTrans = (0.38 + 0.62 * roundZ) * (0.48 + 0.52 * billow) * exp(-body * 0.55);
  let sum = wrap + rim * rimEdge + glow * internalTrans;
  let peak = max(sum.r, max(sum.g, sum.b));
  return sum / (1.0 + max(peak - 0.55, 0.0) * 0.85);
}
// Chromaticity-preserving C1 soft-shoulder on local-light smoke radiance (knee 0.34 -> ceiling ~0.78 linear)
// so dense brake-lit night drift plumes preserve volumetric billow folds instead of flat R=255 clipping (#2096).
fn puffLocalSoftCap(rgb: vec3f) -> vec3f {
  let c = max(rgb, vec3f(0.0));
  let peak = max(c.r, max(c.g, c.b));
  let scale = select(1.0, (0.34 + 0.44 * (1.0 - exp(-(peak - 0.34) * 2.27))) / max(peak, 1e-4), peak > 0.34);
  return c * scale;
}

// How far out from a puff's middle its light is read, in radii: on the disc, where the smoke is.
const LIT_AT = 0.6;
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) colour: vec4f,
  @location(2) @interpolate(flat) more: vec4f,
  @location(3) seen: vec3f,
  @location(4) @interpolate(flat) radius: f32,
  // The light on it, read at its corners (#1878). Sun: each corner's shadow, eased between them by the pixel.
  @location(5) @interpolate(flat) sunAt: vec4f,
  @location(6) lit: vec3f,
  @location(7) wrap: vec3f,
  @location(8) rim: vec3f,
  @location(9) glow: vec3f,
  @location(10) @interpolate(flat) tint: vec3f,
  @location(11) @interpolate(flat) base: vec4f,
}
// A puff's own colour in linear light, and how pale it is (steam and dust scatter, oil smoke does not).
fn puffBase(colour: vec3f) -> vec3f { return pow(max(colour, vec3f(0.0)), vec3f(2.2)); }
fn puffPale(colour: vec3f) -> f32 { return smoothstep(0.42, 0.82, dot(colour, vec3f(0.333))); }
const NEAR = ${NEAR.toFixed(1)};
const FAR = ${FAR.toFixed(1)};
@vertex fn vs(@builtin(vertex_index) v: u32, @location(0) at: vec4f, @location(1) colour: vec4f, @location(2) more: vec4f) -> Out {
  let corner = vec2f(f32(v & 1u), f32((v >> 1u) & 1u)) * 2.0 - 1.0;
  var world = at.xyz - u.eye + (u.right * corner.x + u.up * corner.y) * at.w;
  if (more.w < 0.0) {
    // Engine fire grows from the vent along world up, anchored at the bottom of the quad.
    world = at.xyz - u.eye + u.right * corner.x * at.w + vec3f(0.0, (corner.y + 1.0) * at.w * 0.98, 0.0);
  }
  let d = dot(world, u.forward);
  var out: Out;
  out.pos = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR, d);
  out.uv = corner;
  out.colour = colour;
  out.more = more;
  out.seen = world;
  out.radius = at.w;
  // The player can stand inside a blast's smoke, where a dozen puffs each cover the whole picture: the sun's shadow
  // and the lamps, read at every pixel of every one, took 100 ms of a frame on integrated graphics (#1878). Light
  // changes slowly across a puff, so its corners read it, each as the round puff faces there.
  out.sunAt = vec4f(1.0);
  out.base = vec4f(puffBase(colour.rgb), puffPale(colour.rgb));
  if (more.w < 0.0 || u.hasWorld == 0u || d + at.w <= NEAR) { return out; }
  let facing = sqrt(1.0 - 2.0 * LIT_AT * LIT_AT);
  let middle = at.xyz - u.forward * (facing * at.w * 0.45);
  if (g.levels > 0u) {
    for (var c = 0u; c < 4u; c++) {
      let k = (vec2f(f32(c & 1u), f32(c >> 1u)) * 2.0 - 1.0) * (LIT_AT * at.w);
      let sunny = sunlit(middle + u.right * k.x + u.up * k.y, u.sun, 0u);
      out.sunAt[c] = select(1.0, sunny, sunny >= 0.0);
    }
  }
  let p = middle + (u.right * corner.x + u.up * corner.y) * (LIT_AT * at.w);
  let n = normalize((u.right * corner.x + u.up * corner.y) * LIT_AT - u.forward * facing);
  let rd = normalize(p - u.eye);
  let localAlbedo = mix(out.base.rgb, vec3f(0.14), 0.14);
  if (localLights.info.x > 0u) {
    // Keep daytime dark oil soot reading as authentic charcoal-black smoke rather than glowing orange-peach fog.
    let much = mix(0.28, 1.0, smoothstep(0.15, 0.75, 1.0 - u.day)) * (1.0 - smoothstep(0.25, 0.85, more.x));
    let s = evalSmokeScatter(p, n, rd);
    let tint = mix(localAlbedo, vec3f(0.36), 0.26 * out.base.a);
    out.lit = evalLocalLights(p, n, rd, localAlbedo, 0.95, 0.0, 0.0) * much;
    out.wrap = s.wrap;
    out.rim = s.rim;
    out.glow = s.glow;
    out.tint = tint * much;
  }
  if (g.weather.z > 0.0) { out.lit += localAlbedo * vec3f(1.0, 0.78, 0.48) * puffTownLamps(p, n) * g.weather.z * 0.95; }
  return out;
}
fn lump(c: vec2i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
// Lumps with soft sides: four fields of random squares kept in a texture (LUMPS a side, one a channel), eased between
// by the sampler. Hashed here instead, they were most of what a pixel of smoke ran (#1878).
fn clouds(p: vec2f, off: vec2f) -> vec4f {
  let c = floor(p);
  let f = p - c;
  return textureSampleLevel(lumps, between, (c + f * f * (3.0 - 2.0 * f) + off + 0.5) / ${LUMPS}.0, 0.0);
}
fn billowAt(uv: vec2f, drift: vec2f, seed: u32) -> f32 {
  let off = vec2f(f32((seed * 73u) & ${LUMPS - 1}u), f32(((seed * 151u) >> 8u) & ${LUMPS - 1}u));
  let w = clouds(uv * 2.1 + drift, off).xy;
  let warp = (w - 0.5) * 0.58;
  let p2 = (uv + warp) * 3.9 + drift * 1.55;
  let rot = vec2f(uv.x * 0.8 - uv.y * 0.6, uv.x * 0.6 + uv.y * 0.8);
  let p3 = rot * 7.8 + warp * 1.9 - drift * 1.2;
  return w.x * 0.46 + clouds(p2, off).z * 0.35 + clouds(p3, off).w * 0.19;
}
// C1-smooth cubic Hermite soft-particle depth fade matching evalSoftDepthFade on CPU (#1566).
fn puffSoftDepthFade(deltaZ: f32, fadeDist: f32) -> f32 {
  let t = saturate(deltaZ / max(fadeDist, 1e-4));
  return t * t * (3.0 - 2.0 * t);
}

// Normalized Henyey-Greenstein forward-scattering phase lobe in [0, 1] for sunlit & local-lit combat dust/smoke (#1566).
fn puffForwardPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * clamp(cosTheta, -1.0, 1.0), 0.08);
  let hg = (1.0 - g2) / (denom * sqrt(denom));
  let peak = (1.0 + g) / max((1.0 - g) * (1.0 - g), 0.08);
  return clamp(hg / max(peak, 1e-4), 0.0, 1.0);
}

struct PuffShade {
  colour: vec4f,
  reactive: f32,
}

fn evalPuffFs(in: Out) -> PuffShade {
  // Manual scene depth comparison + soft-particle fade (reads to.depth without depth-attachment conflict).
  let maxCoord = vec2i(max(i32(u.resX) - 1, 0), max(i32(u.resY) - 1, 0));
  // (Drawn small, the depth bound here is the small one, pixel for pixel.)
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  let sceneLinearZ = select(FAR, min(NEAR / max(sceneD, 1e-7), FAR), sceneD > 0.0);
  let fragLinearZ = dot(in.seen, u.forward);
  if (fragLinearZ <= NEAR) { discard; }

  let heat = in.more.x;
  let age = in.more.z;
  let seed = u32(in.more.y);
  if (in.more.w < 0.0) {
    if (fragLinearZ >= sceneLinearZ) { discard; }
    // Turbulent multi-octave FBM rising engine fire (replaces smooth sine-wave teardrops, #584):
    // domain-warped flickering flame tongues with ragged tips, blackbody gold->orange->crimson gradient & rising embers.
    let height = in.uv.y * 0.5 + 0.5;
    let phase = -in.more.w;
    let scroll = vec2f(f32(seed & 31u) * 0.37, -phase * 0.92);
    let n1 = billowAt(vec2f(in.uv.x * 1.45, height * 1.65), scroll, seed);
    let n2 = billowAt(vec2f(in.uv.x * 2.85 + (n1 - 0.5) * 0.85, height * 3.10), scroll * 1.45 + vec2f(4.3, 1.9), seed + 13u);
    let turb = n1 * 0.62 + n2 * 0.38;
    let sway = (turb - 0.5) * (0.28 + 0.58 * height) + 0.09 * sin(phase * 1.3 + height * 5.0) * height;
    let baseCone = mix(0.82, 0.14, pow(height, 0.78)) * smoothstep(0.0, 0.12, height);
    let radial = abs(in.uv.x - sway) / max(baseCone, 0.04);
    let lickMask = (1.0 - smoothstep(0.18, 1.05, radial + (0.52 - turb) * 0.92)) * (1.0 - smoothstep(0.62, 1.0, height + (0.48 - n2) * 0.45));
    // Rising incandescent ember sparks drifting above the turbulent flame tips
    let emberUv = vec2f(in.uv.x * 7.5, height * 8.5 - phase * 2.4);
    let eCell = vec2i(floor(emberUv));
    let eFrac = fract(emberUv) - 0.5;
    let eRand = lump(eCell, seed + 41u);
    let ember = select(0.0, (1.0 - smoothstep(0.04, 0.24, length(eFrac))) * smoothstep(0.25, 0.65, height) * (1.0 - smoothstep(0.75, 1.0, height)), eRand > 0.945 && abs(in.uv.x) < 0.72);
    let fireDensity = max(lickMask, ember);
    if (fireDensity <= 0.008) { discard; }
    let temp = clamp(lickMask * (1.28 - height * 0.88) + (n2 - 0.38) * 0.45 + ember * 0.85, 0.0, 1.0);
    let tipCol = vec3f(1.55, 0.075, 0.004);
    let midCol = vec3f(3.85, 0.88, 0.045);
    let coreCol = vec3f(6.4, 3.6, 0.95);
    let colour = mix(mix(tipCol, midCol, smoothstep(0.14, 0.54, temp)), coreCol, smoothstep(0.56, 0.94, temp));
    let flameFade = saturate((sceneLinearZ - fragLinearZ) / max(in.radius * 0.45, 0.5));
    let flameReact = clamp((fireDensity * 0.95 + ember * 0.85) * flameFade * u.flameGain, 0.0, 0.96);
    return PuffShade(vec4f(colour * (fireDensity * flameFade * u.flameGain), clamp((lickMask * 0.68 + ember * 0.35) * u.flameGain, 0.0, 0.84) * flameFade), flameReact);
  }
  // A puff is a sculpted curling billow lit with warm sunlight on its sunward folds, world sun-map
  // shadow reception, cool sky fill in shadowed undersides, and nearby local fire/lamp lights.
  let r = length(in.uv);
  if (r >= 1.0) { discard; }
  // Volumetric spherical front-hemisphere soft-particle fade (#347): large blast/fire clouds extend
  // forward by their front hemisphere so debris standing inside the cloud fades smoothly instead of
  // punching a razor-sharp flat-plane cutout, while small puffs (<= 0.25 m, e.g. car hood steam/smoke)
  // keep strict center-plane clipping so smoke never bleeds across foreground metal.
  let sphereZ = sqrt(max(1.0 - r * r, 0.0));
  let volBlend = smoothstep(2.5, 8.0, in.radius);
  let frontSpan = min(in.radius * sphereZ * 0.72, 75.0) * volBlend;
  let frontZ = max(NEAR, fragLinearZ - frontSpan);
  if (frontZ >= sceneLinearZ) { discard; }
  let drift = vec2f(f32(seed & 15u), age * 2.4 + f32((seed >> 4u) & 15u));
  let billow = billowAt(in.uv, drift, seed);
  // (A broken wall's small jets: fuller for their pixels and thinning over nearly all of the radius, so that many
  // of them make one cloud and no rim of one shows in it.)
  let body = select((1.0 - smoothstep(0.24, 0.88, r + (billow - 0.5) * 1.12)) * pow(max(1.0 - r, 0.0), 1.22),
    (1.0 - smoothstep(0.0, 1.16, r + (billow - 0.5) * 1.28)) * (1.0 - smoothstep(0.66, 1.0, r)), in.more.y >= ${WALL_DUST}.0);
  if (body <= 0.004) { discard; }
  // Soft-particle C1-smooth depth fade proportional to puff radius eliminates hard wall/sidewalk billboard cuts
  // while capping back fadeDist so huge lingering clouds stay visible near walls (#1566).
  let fadeDist = clamp(in.radius * 1.4, 1.2, 18.0) + frontSpan;
  let softFade = puffSoftDepthFade(sceneLinearZ - frontZ, fadeDist);
  if (softFade <= 0.002) { discard; }
  // The smoke a blast leaves comes late (more.w): it shows as the ball of fire goes out, not in front of it.
  let fade = smoothstep(in.more.w, in.more.w + 0.06, age) * (1.0 - smoothstep(0.55, 1.0, age));
  // While it burns it is fire and not smoke: its smoke shows as it cools.
  let cover = clamp(in.colour.a * body * fade * (1.0 - 0.92 * smoothstep(0.05, 0.6, heat)) * softFade * u.smokeGain, 0.0, 1.0);
  // Directional billow self-shadowing: sample slightly toward the sun in screen space so each lobe
  // has a bright sunlit crest and a cool shadowed underside matching the world's daylight.
  let round = vec3f(in.uv.x, in.uv.y, sphereZ);
  let towards = vec3f(dot(u.sun, u.right), dot(u.sun, u.up), -dot(u.sun, u.forward));
  let sunStep = normalize(towards.xy + vec2f(0.001, 0.001)) * 0.14;
  let billowSun = billowAt(in.uv + sunStep, drift, seed);
  let foldRelief = clamp((billow - billowSun) * 2.2, -0.45, 0.65);
  let sunFace = clamp(dot(round, towards) * 0.65 + 0.35 + foldRelief * 0.55, 0.0, 1.25);
  let topLight = 0.5 + 0.5 * round.y;
  let rim = pow(1.0 - max(round.z, 0.0), 2.2) * (0.25 + 0.55 * max(dot(towards, vec3f(0.0, 0.0, 1.0)), 0.0));
  let rd = normalize(in.seen);
  var worldSun = 1.0;
  var sunRadiance = vec3f(1.35, 1.25, 1.08) * mix(0.04, 1.0, u.day);
  var skyAmbient = mix(vec3f(0.05, 0.07, 0.12), vec3f(0.14, 0.20, 0.30), topLight) * mix(0.04, 1.0, u.day);
  if (u.hasWorld != 0u && g.levels > 0u) {
    let across = in.uv * 0.5 + 0.5;
    worldSun = mix(mix(in.sunAt.x, in.sunAt.y, across.x), mix(in.sunAt.z, in.sunAt.w, across.x), across.y);
    sunRadiance = g.lightSun.rgb * 1.85;
    let fillDown = vec3f(0.10, 0.10, 0.105) * g.lightFill.a;
    skyAmbient = mix(fillDown, g.lightFill.rgb * 0.95, topLight);
  }
  // Pale steam & combat dust scatter light forward (Henyey-Greenstein backlit silver lining); dark oil smoke keeps deep shadowed undersides.
  let baseCol = in.base.rgb;
  let scatter = in.base.a;
  let sunCos = dot(rd, u.sun);
  let fwdPhase = puffForwardPhase(sunCos, 0.56);
  let thinEdge = (1.0 - clamp(body * 0.85, 0.0, 0.85)) * pow(1.0 - max(round.z, 0.0), 1.45);
  let sunFwdScatter = fwdPhase * (0.22 + 0.78 * thinEdge) * (0.35 + 0.65 * scatter);
  // Pale smoke in a street's shade is lit by the sky alone, from above: its folds and undersides keep their form (#2573).
  let skyFold = mix(1.0, (0.58 + 0.42 * topLight) * (0.70 + 0.52 * smoothstep(0.28, 0.72, billow)), scatter);
  let shadowTint = mix(skyAmbient, max(skyAmbient * 1.45, vec3f(0.28, 0.32, 0.38) * mix(0.06, 1.0, u.day)), scatter * 0.65) * skyFold;
  let sunTint = sunRadiance * (sunFace * 0.85 + rim * 0.28 + sunFwdScatter * 0.62) * worldSun;
  var smoke = baseCol * (shadowTint + sunTint);
  // Warm local light reception on smoke from nearby fires, blasts, street lamps, and car headlights (the corners'),
  // modulated by billow density/curvature and soft-shouldered so heavy crimson brake light retains 3D folds (#2096).
  let localBillow = (0.48 + 0.52 * billow) * (0.65 + 0.35 * round.z);
  smoke += puffLocalSoftCap(in.lit * localBillow + smokeScatter(in.wrap, in.rim, in.glow, round.z, body, billow) * in.tint);
  // Keep non-emissive smoke below aggressive bloom threshold so bright steam never blooms into a glowing orb.
  smoke = min(smoke, vec3f(1.75));
  // Fire in linear HDR: deep red-orange skirts climbing into incandescent gold-white cores that bloom smoothly under AgX.
  // Emitting fire puffs with non-zero cover (in.colour.a > 0.01) also carry optical thickness (fireOpac) so overlapping
  // flames in a crater converge by emission-absorption instead of stacking additively into a flat white-yellow washout.
  let core = body * body;
  let hot = clamp(heat * (0.5 + core * 0.95), 0.0, 1.0);
  let warm = mix(mix(vec3f(1.2, 0.045, 0.002), vec3f(3.2, 0.62, 0.02), smoothstep(0.06, 0.42, hot)), vec3f(5.8, 2.9, 0.42), smoothstep(0.48, 0.96, hot));
  let coolFlame = mix(mix(vec3f(0.06, 0.45, 4.2), vec3f(0.55, 2.6, 7.2), smoothstep(0.06, 0.36, hot)), vec3f(7.0, 8.8, 10.5), smoothstep(0.42, 0.92, hot));
  let isBlue = step(0.5, in.colour.b - in.colour.r) * step(in.colour.a, 0.05);
  let flame = mix(warm, coolFlame, isBlue);
  let pureJet = step(in.colour.a, 0.02) * smoothstep(0.5, 0.9, heat);
  let hasBody = step(0.01, in.colour.a);
  let fireOpac = hasBody * in.colour.a * body * fade * softFade * 0.72 * smoothstep(0.08, 0.50, heat);
  let outAlpha = clamp(cover + fireOpac, 0.0, 0.88);
  // A covered puff emits in proportion to its optical thickness; dense stacks converge to flame colour.
  let additive = body * fade * softFade * (0.95 + pureJet * 0.85);
  let glow = flame * smoothstep(0.0, 0.22, heat) * (0.35 + billow * 1.15) * mix(additive, fireOpac, hasBody) * u.flameGain;
  let emitLuma = dot(max(glow, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let emitReact = clamp(emitLuma / (0.35 + emitLuma), 0.0, 0.95);
  let smokeReact = clamp(outAlpha * 1.15, 0.0, 0.92);
  let reactive = max(smokeReact, emitReact);
  return PuffShade(vec4f(smoke * cover + glow, outAlpha), reactive);
}

${NOTED}
@fragment fn fs_small(in: Out) -> SmallOut {
  let s = evalPuffFs(in);
  return noted(dot(in.seen, u.forward), in.radius * 0.5 * smoothstep(2.5, 8.0, in.radius), s.colour, s.reactive);
}
struct PuffReactOut {
  @location(0) colour: vec4f,
  @location(1) reactive: vec4f,
}
@fragment fn fs(in: Out) -> @location(0) vec4f { return evalPuffFs(in).colour; }
@fragment fn fs_react(in: Out) -> PuffReactOut {
  let s = evalPuffFs(in);
  return PuffReactOut(s.colour, vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`

/**
 * Puts smoke drawn at a half or a quarter of the picture's size back over it (#1878). Each pixel takes the four small
 * pixels round it, the ones at its own depth before the others. The small picture goes by the furthest thing in each
 * block, so its smoke is whole behind anything thinner than a block (a post, a rail, whichever way it runs), and the
 * pixels of that thin thing leave out what the small picture's notes say is behind them.
 */
const SPREAD = /* wgsl */ `
// (The smoke's own uniforms, U above: the picture's size is the w of the third and fourth, the step the last word.)
@group(0) @binding(0) var<uniform> u: array<vec4f, 6>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(1) @binding(0) var small: texture_2d<f32>;
@group(1) @binding(1) var smallDepth: texture_depth_2d;
@group(1) @binding(2) var nearness: texture_2d<f32>;
@group(1) @binding(3) var reactive: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  return vec4f(f32(v & 1u) * 4.0 - 1.0, f32(v >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
fn farOf(d: f32) -> f32 {
  return select(${FAR.toFixed(1)}, min(${NEAR.toFixed(1)} / max(d, 1e-7), ${FAR.toFixed(1)}), d > 0.0);
}
struct Smoke { colour: vec4f, reactive: f32 }
fn spread(pos: vec2f) -> Smoke {
  let z = farOf(textureLoad(depthTex, vec2i(pos), 0));
  let step = i32(bitcast<u32>(u[5].w));
  let at = pos / f32(step) - 0.5;
  let low = floor(at);
  let f = at - low;
  // The last small pixel whose middle is in the picture, so was drawn. (The textures may be larger than the picture in
  // them, when the resolution is dynamic, and a step need not divide it.)
  let most = max((2 * vec2i(i32(u[2].w), i32(u[3].w)) + step - 1) / (2 * step) - 1, vec2i(0));
  let mine = 64.0 / max(z, 1.0);
  var sum = vec4f(0.0);
  var react = 0.0;
  var total = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1u);
    let h = clamp(vec2i(low) + o, vec2i(0), most);
    let smoke = textureLoad(small, h, 0);
    let there = farOf(textureLoad(smallDepth, h, 0));
    let w2 = select(1.0 - f, f, o == vec2i(1));
    let w = w2.x * w2.y / (0.02 + abs(there - z) / min(there, z)) + 1e-5;
    // Nearer than the small pixel went by: only the smoke in front of this one is over it.
    let q = textureLoad(nearness, h, 0).xy / max(smoke.a, 1e-4);
    let deep = 1.7 * sqrt(max(q.y - q.x * q.x, 0.0)) + 0.1 * q.x + 1e-5;
    let over = mix(1.0, smoothstep(mine - deep, mine + deep, q.x), select(0.0, smoothstep(0.05, 0.3, there / z - 1.0), smoke.a > 1e-3));
    sum += smoke * w * over;
    react += textureLoad(reactive, h, 0).r * w * over;
    total += w;
  }
  return Smoke(sum / total, react / total);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f { return spread(pos.xy).colour; }
// The scene's depth at the small picture's size, which the billows, the puffs and spread all go by: the furthest of each block.
// (The colours too, though none is written: WebKit refuses a pipeline whose shader leaves out a target it was given.)
struct Shrunk { @builtin(frag_depth) depth: f32, @location(0) colour: vec4f, @location(1) nearness: vec4f, @location(2) reactive: vec4f }
@fragment fn shrink(@builtin(position) pos: vec4f) -> Shrunk {
  let step = i32(bitcast<u32>(u[5].w));
  let px = vec2i(pos.xy);
  let deepest = vec2i(i32(u[2].w), i32(u[3].w)) - 1;
  var furthest = 1.0;
  for (var y = 0; y < step; y++) {
    for (var x = 0; x < step; x++) {
      furthest = min(furthest, textureLoad(depthTex, min(px * step + vec2i(x, y), deepest), 0));
    }
  }
  return Shrunk(furthest, vec4f(0.0), vec4f(0.0), vec4f(0.0));
}
struct Both { @location(0) colour: vec4f, @location(1) reactive: vec4f }
@fragment fn fs_react(@builtin(position) pos: vec4f) -> Both {
  let s = spread(pos.xy);
  return Both(s.colour, vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`
/**
 * How much smaller than the picture smoke is drawn, by how many times over it covers it: at and over each first number,
 * until it is down to the second (two, so that it does not go to and fro). A wheel's smoke or a burning car seen from
 * outside stays whole; in the middle of a blast's smoke, where a quarter serves, there is no edge of it in view.
 */
const SMALLER = [[1.5, 1, 2], [12, 8, 4]] as const

const LUMPS_TEXELS = (() => {
  const texels = new Uint8Array(LUMPS * LUMPS * 4)
  let h = 0x9e3779b9
  for (let i = 0; i < texels.length; i++) {
    h ^= h << 13; h ^= h >>> 17; h ^= h << 5
    texels[i] = h >>> 24
  }
  return texels
})()

export interface Puffs {
  /** A blast `radius` cells across at `at` (the world's finest cells): a flash, a ball of fire, the smoke it leaves. */
  blast(at: readonly [number, number, number], radius: number, prepared?: PreparedSmoke): void
  /** Feeds only the 32³ Eulerian smoke grid for a blast whose obstacle mask arrived asynchronously (#2855). */
  blastGrid?(at: readonly [number, number, number], radius: number, prepared: PreparedSmoke): void
  blastRegion(at: readonly [number, number, number]): SmokeRegion | undefined
  /** Dust thrown up where something came down: `count` puffs of a colour (as the screen shows it) round `at`, spreading `radius` cells. */
  dust(at: readonly [number, number, number], radius: number, count: number, colour: readonly [number, number, number]): void
  /** Soft depth-faded forward-scattering combat dust/smoke puff kicked up by a bullet impact (#1566). */
  combatImpactDust(at: readonly [number, number, number], normal: readonly [number, number, number], material?: number | string, caliber?: number): void
  /** One frame of a ball of fire in flight (a spell, #246): a white-hot heart, and flames and a little smoke left behind it. */
  ball(at: readonly [number, number, number], radius: number, dt: number): void
  /** A flash of a spell's own cool light, with no fire and no smoke. */
  glint(at: readonly [number, number, number], radius: number): void
  /** A burning cell, for one frame of `dt` seconds: flames, and now and then smoke. */
  flame(at: readonly [number, number, number], dt: number): void
  /** A place where falling water lands, for one frame of `dt` seconds: now and then mist. */
  spray(at: readonly [number, number, number], dt: number): void
  /** Steam off a fire that water or rain put out (#414): `amount` pale puffs that rise, swell and thin out in a few seconds. */
  steam(at: readonly [number, number, number], amount: number): void
  /**
   * Paint off a spray gun (#711, #733: a garage's respray), in a colour as the screen shows it: a fine puff thrown
   * along `vel` (cells a second) in the gun's jet, or with `cloud` a soft mist off the panel it lands on. Both settle
   * within a second where they are made, with no wind to carry them: the mist stays round the car in a closed bay.
   */
  paint(at: readonly [number, number, number], vel: readonly [number, number, number], colour: readonly [number, number, number], cloud?: boolean): void
  /**
   * One puff of a broken wall's dust, sent off at `vel` (cells a second) and slowed by the air, `drag` of its speed a second
   * (4.5 if left out; #2969). It thins over nearly all of its radius, so that many small ones make one cloud. `size` is its first radius in cells, `grow` how much that gains a second, `life` its seconds (it thins from
   * just past half of them) and `cover` how much it hides at its thickest: over 1 it gets a rim to see. `ahead` starts it so many seconds old, as a puff shows nothing at its very first; so old it is in the first frame that shows it, however slow that frame was. No wind: it is as
   * often inside a building.
   */
  roll(at: readonly [number, number, number], vel: readonly [number, number, number], colour: readonly [number, number, number], size: number, grow: number, life: number, cover: number, ahead?: number, drag?: number): void
  /** Whom `roll` leaves seen: asked each frame for the soles of the runner the eye follows, or null for nobody. Set once; `clear` leaves it. */
  keepSeen(soles: () => ArrayLike<number> | null): void
  /** Tire smoke, dirt dust or wet road spray kicked up behind a sliding wheel (intensity 0 to 1; optional 4th colour component scales opacity/size for translucent wet spray). */
  tireSmoke(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number, colour?: readonly [number, number, number] | readonly [number, number, number, number]): void
  /** Exhaust puff, backfire flame flash on upshift / overrun, or blue-white nitrous boost flame burst. */
  exhaust(at: readonly [number, number, number], dir: readonly [number, number, number], pop?: boolean, boost?: boolean): void
  /** The nozzles whose boost flame another pass draws from the next `prepare()` on (null: none). Their jets are not
   * drawn here; a jet elsewhere still is. */
  coverBoostJets(nozzles: readonly (readonly [number, number, number])[] | null): void
  /** A crash (#37): a little road dust and grit knocked up where two things met, `strength` 0 to 1; gone in two seconds. */
  crash(at: readonly [number, number, number], strength: number): void
  /** A struck engine under a vehicle's bonnet (#37, #92, #584), for one frame of `dt` seconds: white radiator steam in Stage 1 (`0.25 <= level < 0.52`), dark-grey oil smoke with warm wisps in Stage 2 (`0.52 <= level < 0.78`), and roaring orange engine-bay fire + thick dark soot + firelight in Stage 3 (`level >= 0.78`). `out` is the nose's outward world direction (optional; works for stationary charred hulks when omitted). Everything that glows goes with the engine while it does, and its smoke is left in the air (#1296): `car` names which engine this is from frame to frame; without it, the nearest fire of the frame before is taken for it. A fire not fed for a step stops glowing. */
  engine(at: readonly [number, number, number], level: number, dt: number, out?: readonly [number, number, number], thermal?: EngineVentHeat, car?: object): void
  /** Incandescent molten sparks and heat glow for lightsaber cuts, parry clashes, and plasma slag (#166). */
  emitMoltenSparks(at: readonly [number, number, number], count?: number, dir?: readonly [number, number, number], colour?: readonly [number, number, number]): void
  /** Attaches (or clears) a voxel solidity sampler (and optional bulk box sampler) to drive room-colliding 32^3 volumetric smoke advection (#166). */
  setSolidSampler(isSolid: SolidSampler | null, boxSampler?: SolidBoxSampler | null): void
  /** Resamples obstacle cells in the volumetric smoke grid (e.g. after a blast opens a wall or window). */
  refreshSmokeSolids(bounds?: SmokeBounds): void
  /** Direct access to the internal 32^3 `SmokeGrid` when a solid sampler is attached (null otherwise). */
  readonly smokeGrid: SmokeGrid | null
  /** Solid toroidal-roll explosion billows & close-range 3D flame tongues renderer (#226). */
  readonly billows: Billows
  /** Enables or disables solid explosion billows & 3D flame tongues (defaults to true unless `?billows=0`). */
  billowsEnabled: boolean
  /** Live workbench gain multipliers (default 1.0 = neutral). */
  smokeGain: number
  flameGain: number
  /** Free the half-resolution smoke composite and references to the old scene depth. */
  releaseScreenTargets?(): void
  /** Sets absolute simulation clock in seconds for Time Rewind (`age = clock - born`), rewinding both billows and puffs. */
  destroy?(): void
  setClock(t: number): void
  /** Drops blasts, flame sites and puffs born after `t` seconds (called when Time Rewind lets go). */
  pruneAfter(t: number): void
  /** Clears all live puffs, explosion billows, flame sites and smoke-grid density (e.g. on reset or realm leave). */
  clear(): void
  /** Sets the current world time-scale (0 when frozen, < 1 in slow motion) so spawners called with raw frame dt scale cleanly. */
  setRate(rate: number): void
  /** Current simulation clock in seconds. */
  readonly clock: number
  step(dt: number): void
  /** True when the most recent `prepare()` drew billows/tongues into `reactiveView`. */
  readonly billowsWroteReactive: boolean
  /** Uploads instance/uniform data and draws solid billows; returns true when billboard puffs are ready for `record(pass)`. */
  prepare(encoder: GPUCommandEncoder, to: Target, view: View, velocityView?: GPUTextureView | null, temporal?: OverlayTemporal, reactiveView?: GPUTextureView | null, reactiveClear?: boolean): boolean
  /** Records prepared billboard puffs into an active colour-only (or colour + reactive) render pass (viewport/scissor already set). */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, velocityView?: GPUTextureView | null, temporal?: OverlayTemporal, reactiveView?: GPUTextureView | null, reactiveClear?: boolean): void
  /** Where the light comes from and how much of the day it is: smoke is lit by it. */
  light(sun: readonly number[], day: number): void
  /** Emits flickering warm firelight from active blasts, burning buildings, crash engine flames, and fireballs. */
  lights(sink: LocalLightSink): void
  readonly live: number
  /** How many times over the smoke of the last `prepare()` covered the picture, and how much smaller than the picture that had it drawn: 1, 2 or 4 (#1878). */
  readonly cover: { layers: number; step: number }
  warm?(): Promise<void>
  /** Exercises full, reactive, shrink, half, and spread pipelines on hidden warmup targets with zero persistent state (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly reactiveView: GPUTextureView
      readonly width: number
      readonly height: number
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
  ): boolean
}

/** Zero-allocation iterative descending quicksort + insertion sort on `idx[0..count)` keyed by `keys[idx[k]]`. */
function sortDescByKey(idx: Uint16Array, keys: Float32Array, count: number): void {
  if (count <= 1) return
  if (count <= 24) {
    for (let i = 1; i < count; i++) {
      const v = idx[i], kv = keys[v]
      let j = i - 1
      while (j >= 0 && keys[idx[j]] < kv) { idx[j + 1] = idx[j]; j-- }
      idx[j + 1] = v
    }
    return
  }
  const stackLo = sortStackLo, stackHi = sortStackHi
  let sp = 0
  stackLo[0] = 0; stackHi[0] = count - 1; sp = 1
  while (sp > 0) {
    sp--
    let lo = stackLo[sp], hi = stackHi[sp]
    while (hi - lo > 16) {
      const mid = (lo + hi) >>> 1
      let a = idx[lo], b = idx[mid], c = idx[hi]
      let ka = keys[a], kb = keys[b], kc = keys[c]
      if (ka < kb) { const t = a; a = b; b = t; const tk = ka; ka = kb; kb = tk }
      if (kb < kc) {
        const t = b; b = c; c = t; const tk = kb; kb = kc; kc = tk
        if (ka < kb) { const t2 = a; a = b; b = t2; const tk2 = ka; ka = kb; kb = tk2 }
      }
      idx[lo] = a; idx[mid] = b; idx[hi] = c
      const pivot = kb
      let i = lo, j = hi
      for (;;) {
        while (keys[idx[++i]] > pivot) {}
        while (keys[idx[--j]] < pivot) {}
        if (i >= j) break
        const t = idx[i]; idx[i] = idx[j]; idx[j] = t
      }
      if (j - lo < hi - j) {
        if (j + 1 < hi) { stackLo[sp] = j + 1; stackHi[sp] = hi; sp++ }
        hi = j
      } else {
        if (lo < j) { stackLo[sp] = lo; stackHi[sp] = j; sp++ }
        lo = j + 1
      }
    }
    for (let i = lo + 1; i <= hi; i++) {
      const v = idx[i], kv = keys[v]
      let j = i - 1
      while (j >= lo && keys[idx[j]] < kv) { idx[j + 1] = idx[j]; j-- }
      idx[j + 1] = v
    }
  }
}
const sortStackLo = new Int32Array(64)
const sortStackHi = new Int32Array(64)

export async function puffs(device: GPUDevice, format: GPUTextureFormat, march?: Marcher, options?: { defer?: boolean }): Promise<Puffs> {
  const defer = Boolean(options?.defer)
  const billowsInst = await createBillows(device, format, { defer })
  let billowsEnabled = new URLSearchParams(globalThis.location?.search ?? '').get('billows') !== '0'
  let smokeGain = 1.0
  let flameGain = 1.0
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const ownLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ],
  })
  const worldLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: {} },
      { binding: 1, visibility: both, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: both, buffer: {} },
    ],
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [ownLayout, worldLayout] })
  const halfLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} }, { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } }, { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} }, { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} }] })
  const spreadLayout = device.createPipelineLayout({ bindGroupLayouts: [ownLayout, halfLayout] })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const reactiveBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }
  let pipeline: GPURenderPipeline | null = null
  let pipelineReact: GPURenderPipeline | null = null
  let halfPipeline: GPURenderPipeline | null = null
  let spreadPipeline: GPURenderPipeline | null = null
  let spreadReact: GPURenderPipeline | null = null
  let shrinkPipeline: GPURenderPipeline | null = null
  let lastBillowsWroteReactive = false
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (pipeline && pipelineReact && halfPipeline && spreadPipeline && spreadReact && shrinkPipeline) return billowsInst.warm?.() ?? Promise.resolve()
    return (warming ??= Promise.all([
      shader(device, 'puffs', CODE).then((module) => {
        const vertex: GPUVertexState = {
          module,
          entryPoint: 'vs',
          buffers: [{ arrayStride: EACH * 4, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }, { shaderLocation: 1, offset: 16, format: 'float32x4' }, { shaderLocation: 2, offset: 32, format: 'float32x4' }] }],
        }
        return Promise.all([
          createRenderPipelineAsync(device, {
            label: 'puffs', layout,
            vertex,
            fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: blend, alpha: blend } }] },
            primitive: { topology: 'triangle-strip', cullMode: 'none' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'puffs-react', layout,
            vertex,
            fragment: {
              module,
              entryPoint: 'fs_react',
              targets: [
                { format, blend: { color: blend, alpha: blend } },
                { format: REACTIVE_FORMAT, blend: { color: reactiveBlend, alpha: reactiveBlend } },
              ],
            },
            primitive: { topology: 'triangle-strip', cullMode: 'none' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'puffs-half', layout,
            vertex,
            fragment: { module, entryPoint: 'fs_small', targets: [{ format: SMALL_SMOKE_FORMAT, blend: { color: blend, alpha: blend } }, ...SMALL_SMOKE_NOTES] },
            primitive: { topology: 'triangle-strip', cullMode: 'none' },
          }, { warmPhase: 'first5m' }),
        ])
      }),
      shader(device, 'puffs-spread', SPREAD).then((module) => Promise.all([
        createRenderPipelineAsync(device, {
          label: 'puffs-spread', layout: spreadLayout,
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: blend, alpha: blend } }] },
          primitive: { topology: 'triangle-list' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'puffs-spread-react', layout: spreadLayout,
          vertex: { module, entryPoint: 'vs' },
          fragment: {
            module,
            entryPoint: 'fs_react',
            targets: [
              { format, blend: { color: blend, alpha: blend } },
              { format: REACTIVE_FORMAT, blend: { color: reactiveBlend, alpha: reactiveBlend } },
            ],
          },
          primitive: { topology: 'triangle-list' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'puffs-shrink', layout: device.createPipelineLayout({ bindGroupLayouts: [ownLayout] }),
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'shrink', targets: [SMALL_SMOKE_FORMAT, ...SMALL_SMOKE_NOTES.map((x) => x.format)].map((format) => ({ format, writeMask: 0 })) },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
        }, { warmPhase: 'first5m' }),
      ])),
      billowsInst.warm?.() ?? Promise.resolve(),
    ]).then(
      ([[p, pr, ph], [sp, spr, sh]]) => { pipeline = p; pipelineReact = pr; halfPipeline = ph; spreadPipeline = sp; spreadReact = spr; shrinkPipeline = sh },
      (e) => { warming = null; console.error('puffs pipeline failed', e) },
    ))
  }
  if (!defer) await warm()
  const uniforms = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const instances = device.createBuffer({ label: 'puff instances', size: MOST * EACH * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const lumps = device.createTexture({ label: 'puff lumps', size: [LUMPS, LUMPS], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: lumps }, LUMPS_TEXELS, { bytesPerRow: LUMPS * 4 }, [LUMPS, LUMPS])
  const lumpsView = lumps.createView(), between = device.createSampler({ label: 'puff lumps', magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' })
  // Fallback world lighting group for standalone tests without a bound Marcher.
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyLights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const fallbackWorldBind = device.createBindGroup({
    layout: worldLayout,
    entries: [
      { binding: 0, resource: { buffer: dummyGlobals } },
      { binding: 1, resource: dummySun.createView({ dimension: '2d-array' }) },
      { binding: 2, resource: { buffer: dummyLights } },
    ],
  })
  const ownGroup = (depth: GPUTextureView) => device.createBindGroup({
    layout: ownLayout,
    entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: depth }, { binding: 2, resource: lumpsView }, { binding: 3, resource: between }],
  })
  let ownBind: { depth: GPUTextureView; group: GPUBindGroup } | null = null
  const ownFor = (depth: GPUTextureView) => {
    if (ownBind?.depth !== depth) ownBind = { depth, group: ownGroup(depth) }
    return ownBind.group
  }
  /** The smoke's small picture and the scene's depth at its size: made the first time smoke fills the view, and again when the scene's own size changes. */
  let small: { tex: GPUTexture; view: GPUTextureView; notes: GPUTexture[]; notesViews: GPUTextureView[]; deep: GPUTexture; deepView: GPUTextureView; own: GPUBindGroup; group: GPUBindGroup; width: number; height: number } | null = null
  const releaseSmall = () => {
    small?.tex.destroy()
    for (const t of small?.notes ?? []) t.destroy()
    small?.deep.destroy()
    small = null
  }
  const smallFor = (to: Target) => {
    const size = to.allocSize ?? to.size, width = Math.ceil(size[0] / 2), height = Math.ceil(size[1] / 2)
    if (!small || small.width !== width || small.height !== height) {
      releaseSmall()
      const tex = device.createTexture({ label: 'puffs small', size: [width, height], format: SMALL_SMOKE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const notes = SMALL_SMOKE_NOTES.map(({ format }) => device.createTexture({ label: 'puffs small notes', size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }))
      const deep = device.createTexture({ label: 'puffs small depth', size: [width, height], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const view = tex.createView(), notesViews = notes.map((t) => t.createView()), deepView = deep.createView()
      small = { tex, view, notes, notesViews, deep, deepView, width, height, own: ownGroup(deepView), group: device.createBindGroup({ layout: halfLayout, entries: [{ binding: 0, resource: view }, { binding: 1, resource: deepView }, ...notesViews.map((resource, i) => ({ binding: 2 + i, resource }))] }) }
    }
    return small
  }
  /** How many times over `n` packed puffs cover the picture. */
  const layersOf = (n: number, view: View, size: readonly [number, number], ax: number, ay: number, az: number): number => {
    const { eye } = view, aspect = size[0] / size[1]
    let sum = 0
    for (let k = 0; k < n; k++) {
      const o = k * EACH
      sum += viewShare(view, aspect, packed[o] + ax - eye[0], packed[o + 1] + ay - eye[1], packed[o + 2] + az - eye[2], packed[o + 3])
    }
    return sum
  }
  let worldBind: { march: Marcher; group: GPUBindGroup } | null = null
  const worldFor = () => {
    const active = march ?? (globalThis as { engine?: { march?: Marcher } }).engine?.march
    if (!active) return { group: fallbackWorldBind, hasWorld: 0 }
    if (worldBind?.march !== active) {
      worldBind = {
        march: active,
        group: device.createBindGroup({
          layout: worldLayout,
          entries: [
            { binding: 0, resource: { buffer: active.globals } },
            { binding: 1, resource: active.sun.all },
            { binding: 2, resource: { buffer: active.localLights.buffer } },
          ],
        }),
      }
    }
    return { group: worldBind.group, hasWorld: 1 }
  }
  const uBlock = new ArrayBuffer(96), uF32 = new Float32Array(uBlock), uU32 = new Uint32Array(uBlock)
  // Where each puff started (`p0`, `v0`, `size0`, `heat0`, `born`) and its current pose at `clock` (`p`, `size`, `heat`, `life`).
  // Analytic evaluation from `age = clock - born` keeps puffs frame-rate independent and reversible under Time Rewind.
  const p = new Float64Array(MOST * 3), p0 = new Float64Array(MOST * 3), v0 = new Float32Array(MOST * 3)
  const size = new Float32Array(MOST), size0 = new Float32Array(MOST), grow = new Float32Array(MOST), life = new Float32Array(MOST), span = new Float32Array(MOST)
  const heat = new Float32Array(MOST), heat0 = new Float32Array(MOST), cool = new Float32Array(MOST), rise = new Float32Array(MOST), drag = new Float32Array(MOST)
  const born = new Float64Array(MOST)
  const tone = new Float32Array(MOST * 4), seed = new Float32Array(MOST), late = new Float32Array(MOST), wind = new Float32Array(MOST)
  // 1: off a struck engine, so it clears as it nears the eye (`lensClear`). 2: a broken wall's (`roll`), which does so only close by.
  const offEngine = new Uint8Array(MOST)
  /** How much each puff covers as the eye sees it, worked out once a frame. */
  const seen = new Float32Array(MOST)
  /** The batch a broken wall's puff is of: the world tells of a break between two frames, and the clock goes on before the next is drawn. `undrawn`: no frame has shown the newest batch yet. */
  const batchOf = new Uint32Array(MOST)
  let batch = 1, undrawn = false
  // The engine fire a glowing puff rides, and where that fire was when the puff started.
  const rides = new Array<FireSeat | null>(MOST).fill(null), rodeFrom = new Float64Array(MOST * 3)
  const fires: FireSeat[] = []
  let steps = 0
  const packed = new Float32Array(MOST * EACH)
  const order = new Uint16Array(MOST), far = new Float32Array(MOST)
  // Scratch storage for sorting regular puffs + advected grid cells together back-to-front.
  const gridX = new Float64Array(GRID_PUFFS_MAX), gridY = new Float64Array(GRID_PUFFS_MAX), gridZ = new Float64Array(GRID_PUFFS_MAX)
  const gridSize = new Float32Array(GRID_PUFFS_MAX), gridDens = new Float32Array(GRID_PUFFS_MAX)
  const gridHeat = new Float32Array(GRID_PUFFS_MAX), gridSeed = new Float32Array(GRID_PUFFS_MAX)
  const allOrder = new Uint16Array(MOST), allFar = new Float32Array(MOST)

  let next = 0, lasting = 0, live = 0, flamePhase = 0, smokeAcc = 0, worldRate = 1, evaluatedClock = NaN, dirty = false
  let sun: readonly number[] = [0.52, 0.62, 0.59], sunLength = Math.hypot(sun[0], sun[1], sun[2]), day = 1
  let solidSampler: SolidSampler | null = null
  let solidBoxSampler: SolidBoxSampler | null = null
  let grid: SmokeGrid | null = null
  const GRID_SPAN = SMOKE_GRID_SIZE * SMOKE_CELL_SIZE
  const GRID_HALF = GRID_SPAN >> 1
  const GRID_MARGIN = SMOKE_CELL_SIZE * 2
  const MAX_GRID_VIEW_DIST = 480
  const CLEAR_GRID_VIEW_DIST = 640
  const lastEye = new Float64Array(3)
  let hasEye = false
  let recenterEpoch = 0
  let lastRecenterEpoch = -1

  const rnd = (lo: number, hi: number) => lo + Math.random() * (hi - lo)
  const cellSeed = (wx: number, wy: number, wz: number): number => {
    const cx = Math.floor(wx / SMOKE_CELL_SIZE) | 0
    const cy = Math.floor(wy / SMOKE_CELL_SIZE) | 0
    const cz = Math.floor(wz / SMOKE_CELL_SIZE) | 0
    const h = Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)
    return (h >>> 0) & 65535
  }
  let gridSolidsStale = false
  const gridContains = (at: readonly number[]) => grid?.isInitialized &&
    at[0] >= grid.originX + GRID_MARGIN && at[0] < grid.originX + GRID_SPAN - GRID_MARGIN &&
    at[1] >= grid.originY + GRID_MARGIN && at[1] < grid.originY + GRID_SPAN - GRID_MARGIN &&
    at[2] >= grid.originZ + GRID_MARGIN && at[2] < grid.originZ + GRID_SPAN - GRID_MARGIN
  const feedGrid = (at: readonly [number, number, number], density: number, temp: number, vy = 0, forceClaim = false, prepared?: PreparedSmoke) => {
    if (!grid || !solidSampler) return
    if (
      hasEye &&
      (Math.abs(at[0] - lastEye[0]) > MAX_GRID_VIEW_DIST ||
        Math.abs(at[1] - lastEye[1]) > MAX_GRID_VIEW_DIST ||
        Math.abs(at[2] - lastEye[2]) > MAX_GRID_VIEW_DIST)
    ) {
      return
    }
    if (prepared?.smoke && prepared.region) {
      const { origin: [ox, oy, oz], side, step } = prepared.region, mask = prepared.smoke
      // The worker sampled cell centres in x + N * (z + N * y) order.
      // A shifted volume must keep its existing velocities and density.
      const sample: SolidBoxSampler = (x, y, z, _, nx, ny, nz, dst) => {
        const base = ((x - ox) / step | 0) + side * (((z - oz) / step | 0) + side * ((y - oy) / step | 0))
        for (let iy = 0, to = 0; iy < ny; iy++) for (let iz = 0; iz < nz; iz++) {
          const src = base + side * (iz + side * iy)
          dst.set(mask.subarray(src, src + nx), to)
          to += nx
        }
      }
      const initialized = grid.isInitialized
      grid.recenter(ox + GRID_HALF, oy + GRID_HALF, oz + GRID_HALF, solidSampler, sample)
      if (initialized) grid.refreshSolids(solidSampler, undefined, sample)
      gridSolidsStale = false
      lastRecenterEpoch = recenterEpoch
      grid.inject(at[0], at[1], at[2], density, temp, 0, vy, 0)
      return
    }
    const inside = gridContains(at)
    const box = solidBoxSampler ?? undefined
    if (!grid.isInitialized || (!inside && (grid.activeCount === 0 || forceClaim))) {
      if (!grid.isInitialized || lastRecenterEpoch !== recenterEpoch) {
        const wasInit = grid.isInitialized
        const prevOx = grid.originX, prevOy = grid.originY, prevOz = grid.originZ
        lastRecenterEpoch = recenterEpoch
        grid.recenter(at[0], at[1], at[2], solidSampler, box)
        if (gridSolidsStale) {
          if (wasInit && grid.originX === prevOx && grid.originY === prevOy && grid.originZ === prevOz) {
            grid.refreshSolids(solidSampler, undefined, box)
          }
          gridSolidsStale = false
        }
      }
    } else if (gridSolidsStale) {
      grid.refreshSolids(solidSampler, undefined, box)
      gridSolidsStale = false
    }
    grid.inject(at[0], at[1], at[2], density, temp, 0, vy, 0)
  }

  /** The engine fire burning at `at` this frame: `car`'s, or failing a name the nearest one of the frame before. */
  const fireAt = (at: readonly [number, number, number], car: object | undefined): FireSeat => {
    let found: FireSeat | undefined, nearest = FIRE_REACH
    for (const fire of fires) {
      if (fire.car !== car) continue
      if (car) { found = fire; break }
      const d = Math.hypot(at[0] - fire.x, at[1] - fire.y, at[2] - fire.z)
      // One already fed this frame is another engine's, unless this is the very same spot again.
      if (d < nearest && (fire.fed !== steps || d < 0.5)) { found = fire; nearest = d }
    }
    if (!found) fires.push(found = { car, lit: steps, x: 0, y: 0, z: 0, fed: steps })
    found.x = at[0]; found.y = at[1]; found.z = at[2]; found.fed = steps
    dirty = true
    return found
  }
  /** Puts out what still glows on a fire (repaired, garaged, gone): none of it stays burning where the car was. */
  const putOut = (fire: FireSeat) => {
    for (let i = 0; i < MOST; i++) if (rides[i] === fire) { rides[i] = null; span[i] = 0; life[i] = 0 }
  }
  /**
   * Ends a fire nobody fed this step. One first seen this step where it was is the same engine under a new name (a
   * finer look worn, another part now the hottest, a car become a wreck), and takes its flames over.
   */
  const lose = (fire: FireSeat) => {
    let heir: FireSeat | undefined, nearest = FIRE_REACH
    for (const next of fires) {
      if (next.lit !== steps) continue
      const d = Math.hypot(next.x - fire.x, next.y - fire.y, next.z - fire.z)
      if (d < nearest) { heir = next; nearest = d }
    }
    if (!heir) return putOut(fire)
    for (let i = 0; i < MOST; i++) if (rides[i] === fire) rides[i] = heir
  }

  /** One puff. `out` is how fast it leaves `at`, in a direction of its own. */
  const puff = (at: readonly [number, number, number], spread: number, out: number, up: number, o: { size: number; grow: number; life: number; heat: number; cool: number; rise: number; drag: number; colour: readonly [number, number, number]; cover: number; /** How far through its life it has come before it shows at all. */ late?: number; /** How strongly world wind pushes this puff (default 1). */ wind?: number; /** Initial horizontal drift added to velocity. */ drift?: readonly [number, number, number]; /** The engine fire it goes with for as long as it glows. */ fire?: FireSeat; /** Off a struck engine: it clears as it nears the eye. */ offEngine?: boolean; /** Off a broken wall: it clears only close by the eye. */ nearBy?: boolean; /** So many seconds old at its start, to show at once. */ ahead?: number }) => {
    // What lasts has places of its own: a street on fire makes hundreds of flames a second, and they would take the
    // place of the smoke and dust over it within seconds.
    const i = o.life > LASTS ? lasting++ % KEPT : KEPT + (next++ % (MOST - KEPT))
    let dx = 0, dy = 0, dz = 0
    do { dx = Math.random() * 2 - 1; dy = Math.random() * 2 - 1; dz = Math.random() * 2 - 1 } while (dx * dx + dy * dy + dz * dz > 1)
    p0[i * 3] = p[i * 3] = at[0] + dx * spread
    p0[i * 3 + 1] = p[i * 3 + 1] = at[1] + dy * spread
    p0[i * 3 + 2] = p[i * 3 + 2] = at[2] + dz * spread
    v0[i * 3] = dx * out + (o.drift?.[0] ?? 0)
    v0[i * 3 + 1] = dy * out + up + (o.drift?.[1] ?? 0)
    v0[i * 3 + 2] = dz * out + (o.drift?.[2] ?? 0)
    size0[i] = size[i] = o.size; grow[i] = o.grow; span[i] = o.life; life[i] = o.life - (o.ahead ?? 0)
    heat0[i] = heat[i] = o.heat; cool[i] = o.cool; rise[i] = o.rise; drag[i] = o.drag
    born[i] = billowsInst.clock - (o.ahead ?? 0)
    tone.set([o.colour[0], o.colour[1], o.colour[2], o.cover], i * 4)
    seed[i] = Math.floor(Math.random() * 65536) + (o.nearBy ? WALL_DUST : 0)
    late[i] = o.late ?? 0
    wind[i] = o.wind ?? 1
    rides[i] = o.fire ?? null
    offEngine[i] = o.offEngine ? 1 : o.nearBy ? 2 : 0
    if (o.nearBy) { batchOf[i] = batch; undrawn = true }
    if (o.fire) { rodeFrom[i * 3] = o.fire.x; rodeFrom[i * 3 + 1] = o.fire.y; rodeFrom[i * 3 + 2] = o.fire.z }
    dirty = true
  }
  let runner: (() => ArrayLike<number> | null) | null = null
  /** Whether the eye follows a runner this frame, and where their soles are as it has them: to the right, up and deep. */
  let follows = false, soleRight = 0, soleUp = 0, soleDeep = 0
  const findRunner = (view: View) => {
    const at = runner?.() ?? null, { eye, right, up, forward } = view
    follows = at !== null
    if (!at) return
    const x = at[0] - eye[0], y = at[1] - eye[1], z = at[2] - eye[2]
    soleRight = right[0] * x + right[1] * y + right[2] * z
    soleUp = up[0] * x + up[1] * y + up[2] * z
    soleDeep = forward[0] * x + forward[1] * y + forward[2] * z
  }
  /** Its cover as the eye sees it: the car's own plume is not drawn across the lens. */
  const coverSeen = (i: number, view: View): number => {
    const cover = tone[i * 4 + 3]
    if (!offEngine[i]) return cover
    const { eye, right, up, forward } = view, x = p[i * 3] - eye[0], y = p[i * 3 + 1] - eye[1], z = p[i * 3 + 2] - eye[2], gap = Math.hypot(x, y, z)
    if (offEngine[i] !== 2) return cover * lensClear(gap - size[i] * 0.5)
    const near = cover * evalSoftDepthFade(gap - size[i], BESIDE)
    if (!follows || !(near > 0)) return near
    return near * besideRunner(right[0] * x + right[1] * y + right[2] * z, up[0] * x + up[1] * y + up[2] * z, forward[0] * x + forward[1] * y + forward[2] * z, soleRight, soleUp, soleDeep, size[i])
  }
  const TWO_HUNDRED_PI = 200 * Math.PI
  const syncPuffs = (clock: number, tickAttached: boolean) => {
    flamePhase = (((clock * 11) % TWO_HUNDRED_PI) + TWO_HUNDRED_PI) % TWO_HUNDRED_PI
    live = 0
    for (let i = 0; i < MOST; i++) {
      if (span[i] <= 0) continue
      // An attached flame lives for this draw only, including at a paused simulation rate.
      if (late[i] < 0) {
        if (tickAttached) life[i]--
        if (life[i] > 0) live++
        else span[i] = 0
        continue
      }
      const age = clock - born[i]
      if (age < 0 || age >= span[i]) { life[i] = 0; continue }
      life[i] = span[i] - age
      live++
      const d = drag[i], x = d * age
      let k1: number, k2: number
      if (x < 1e-4) {
        k1 = age * (1 - x * (0.5 - x / 6))
        k2 = age * age * (0.5 - x * (1 / 6 - x / 24))
      } else {
        const e = Math.exp(-x)
        k1 = (1 - e) / d
        k2 = (age - k1) / d
      }
      const j = i * 3
      p[j] = p0[j] + v0[j] * k1 + 6 * wind[i] * k2
      p[j + 1] = p0[j + 1] + v0[j + 1] * k1 + rise[i] * k2
      p[j + 2] = p0[j + 2] + v0[j + 2] * k1
      size[i] = Math.max(0.05, size0[i] + grow[i] * age)
      heat[i] = Math.max(0, heat0[i] - cool[i] * age)
      const fire = rides[i]
      if (fire) {
        const dx = fire.x - rodeFrom[j], dy = fire.y - rodeFrom[j + 1], dz = fire.z - rodeFrom[j + 2]
        p[j] += dx; p[j + 1] += dy; p[j + 2] += dz
        // Cooled to smoke: it is left in the air where it has got to, and the car drives out from under it.
        // (Its heat goes too: Time Rewind would otherwise light it again there, with no car under it.)
        if (heat[i] <= GLOWS) { p0[j] += dx; p0[j + 1] += dy; p0[j + 2] += dz; heat0[i] = heat[i] = 0; rides[i] = null }
      }
    }
    evaluatedClock = clock
    dirty = false
  }
  const fireX = new Float64Array(6), fireY = new Float64Array(6), fireZ = new Float64Array(6)
  const fireW = new Float32Array(6), fireHeat = new Float32Array(6), fireSize = new Float32Array(6)
  let preparedCount = 0, layers = 0, step = 1, smallDrawn = false
  let coveredNozzles: readonly (readonly [number, number, number])[] | null = null
  const jetCovered = (i: number) => {
    if (late[i] !== ATTACHED_JET || !coveredNozzles) return false
    for (const n of coveredNozzles) {
      if ((p[i * 3] - n[0]) ** 2 + (p[i * 3 + 1] - n[1]) ** 2 + (p[i * 3 + 2] - n[2]) ** 2 < JET_COVERED * JET_COVERED) return true
    }
    return false
  }
  let preparedOwnBind: GPUBindGroup | null = null
  let preparedWorldBind: GPUBindGroup | null = null
  const self: Puffs = {
    warm,
    get live() { return live + (grid ? grid.activeCount : 0) },
    get cover() { return { layers, step } },
    get smokeGrid() { return grid },
    get billows() { return billowsInst },
    get billowsEnabled() { return billowsEnabled },
    set billowsEnabled(on: boolean) { billowsEnabled = on },
    get smokeGain() { return smokeGain },
    set smokeGain(v: number) { smokeGain = Number.isFinite(v) ? Math.max(0, v) : 1.0 },
    get flameGain() { return flameGain },
    set flameGain(v: number) { flameGain = Number.isFinite(v) ? Math.max(0, v) : 1.0 },
    get clock() { return billowsInst.clock },
    setClock(t) {
      if (!Number.isFinite(t)) return
      billowsInst.setClock(t)
      if (dirty || Math.abs(t - evaluatedClock) > 1e-12) syncPuffs(t, false)
    },
    pruneAfter(t) {
      if (!Number.isFinite(t)) return
      billowsInst.pruneAfter(t)
      // The cars are back where they were: their fires start over from there.
      for (const fire of fires) putOut(fire)
      fires.length = 0
      for (let i = 0; i < MOST; i++) {
        if (span[i] > 0 && late[i] >= 0 && born[i] > t) {
          span[i] = 0
          life[i] = 0
        }
      }
      dirty = true
      syncPuffs(billowsInst.clock, false)
    },
    clear() {
      span.fill(0)
      life.fill(0)
      rides.fill(null)
      fires.length = 0
      live = 0
      next = 0
      lasting = 0
      smokeAcc = 0
      dirty = false
      layers = 0
      step = 1
      evaluatedClock = billowsInst.clock
      billowsInst.clear()
      if (grid) {
        grid.clear()
        if (grid.isInitialized) gridSolidsStale = true
      }
    },
    setRate(r) {
      worldRate = Number.isFinite(r) && r > 0 ? r : 0
    },
    setSolidSampler(isSolid, boxSampler) {
      solidSampler = isSolid
      solidBoxSampler = isSolid ? (boxSampler ?? null) : null
      if (isSolid) {
        if (!grid) grid = new SmokeGrid()
      } else {
        grid = null
      }
    },
    refreshSmokeSolids(bounds) {
      if (grid && solidSampler && grid.isInitialized) {
        if (grid.activeCount > 0) grid.refreshSolids(solidSampler, bounds, solidBoxSampler ?? undefined)
        else gridSolidsStale = true
      }
    },
    light(from, isDay) { sun = from; sunLength = Math.hypot(sun[0], sun[1], sun[2]); day = isDay },
    lights(sink) {
      if (dirty) syncPuffs(billowsInst.clock, false)
      if (!live) return
      let nc = 0
      for (let i = 0; i < MOST; i++) {
        if (life[i] <= 0) continue
        const h = heat[i]
        if (h < 0.16) continue
        const px = p[i * 3], py = p[i * 3 + 1], pz = p[i * 3 + 2]
        const s = size[i]
        const w = h * Math.max(s, 1.5)
        let merged = false
        for (let c = 0; c < nc; c++) {
          const inv = 1 / fireW[c]
          const dx = px - fireX[c] * inv, dy = py - fireY[c] * inv, dz = pz - fireZ[c] * inv
          if (dx * dx + dy * dy + dz * dz < 1600) {
            fireX[c] += px * w; fireY[c] += py * w; fireZ[c] += pz * w
            fireW[c] += w
            if (h > fireHeat[c]) fireHeat[c] = h
            if (s > fireSize[c]) fireSize[c] = s
            merged = true
            break
          }
        }
        if (!merged && nc < 6) {
          fireX[nc] = px * w; fireY[nc] = py * w; fireZ[nc] = pz * w
          fireW[nc] = w; fireHeat[nc] = h; fireSize[nc] = s
          nc++
        }
      }
      if (!nc) return
      const flicker = 0.88 + 0.16 * Math.sin(flamePhase * 1.7)
      // Keep midday firelight a subtle warm edge glint on charred metal so bright sun doesn't paint fenders flat orange;
      // at dusk and night (sink.dark -> 1), ramp up to full roaring firelight.
      const dayScale = 0.20 + 0.80 * Math.min(1, sink.dark * 1.4)
      for (let c = 0; c < nc; c++) {
        const inv = 1 / fireW[c]
        const h = fireHeat[c]
        const s = fireSize[c]
        // Keep localized car engine fires warm right inside the bay/bumper instead of flooding daytime asphalt/cabins orange.
        const isCarFire = s < 9.5
        const sizeScale = isCarFire ? Math.min(0.68, 0.24 + s * 0.06) : Math.min(1.55, 0.70 + s * 0.08)
        const power = Math.min(5.2, (1.0 + h * 2.6) * sizeScale) * flicker * dayScale
        const range = isCarFire ? Math.min(64, Math.max(30, 24 + s * 5)) : Math.min(260, Math.max(95, 75 + s * 10))
        const dHalf = isCarFire ? 6.5 : range * 0.28
        sink.addPoint(
          fireX[c] * inv, fireY[c] * inv + 1.4, fireZ[c] * inv,
          1.0 * power, (0.36 + 0.32 * h) * power, (0.06 + 0.20 * h * h) * power,
          range, dHalf, 1.05, 110 + h * 60, LIGHT_EXTRA,
        )
      }
    },
    blastRegion(at) {
      if (!grid || !solidSampler) return
      const snap = (v: number) => Math.floor((v - GRID_HALF) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
      const origin: [number, number, number] = gridContains(at)
        ? [grid.originX, grid.originY, grid.originZ] : [snap(at[0]), snap(at[1]), snap(at[2])]
      return { origin, side: SMOKE_GRID_SIZE, step: SMOKE_CELL_SIZE }
    },
    blast(at, r, prepared) {
      // The flash: one puff of light, gone in a tenth of a second (primary flash peaks early, visual-effects Rule 10).
      puff(at, 0, 0, 0, { size: r * 2.2, grow: r * 4.5, life: 0.12, heat: 1, cool: 0, rise: 0, drag: 0, colour: [0, 0, 0], cover: 0 })
      if (billowsEnabled) {
        // 3D toroidal billows (`billowsInst`) own the sculpted fireball: do not stack ~20 additive 9-HDR billboard
        // fire puffs over them (which washed out both the billow folds and foreground debris cubes into flat white-yellow).
        // Keep two modest dark-soot ember puffs inside the heart so `smoke.lights()` still casts warm blast light onto the street.
        for (let k = 2; k > 0; k--) {
          puff(at, r * 0.2, rnd(4, 14), 16, { size: r * rnd(0.26, 0.38), grow: r * 0.35, life: rnd(0.85, 1.15), heat: 0.42, cool: rnd(0.36, 0.48), rise: 40, drag: 3, colour: [0.08, 0.075, 0.07], cover: 0.55 })
        }
      } else {
        // Fallback billboard fireball when 3D billows are disabled (`?billows=0`): keep heat cooling quickly so overlapping
        // additive puffs show dark soot folds instead of clipping the whole core flat white-yellow.
        puff(at, 0, 0, 0, { size: r * 3.6, grow: r * 1.2, life: 0.55, heat: 0.11, cool: 0.2, rise: 0, drag: 0, colour: [0, 0, 0], cover: 0 })
        for (let k = 2; k > 0; k--) puff(at, r * 0.2, rnd(5, 18), 18, { size: r * rnd(0.32, 0.46), grow: r * 0.55, life: rnd(0.95, 1.3), heat: 0.78, cool: rnd(0.75, 0.95), rise: 50, drag: 3, colour: [0.1, 0.095, 0.09], cover: 0.6 })
        for (let k = Math.min(10, Math.max(5, Math.round(r * 0.55))); k > 0; k--) {
          puff(at, r * 0.5, r * rnd(2, 5.5), r * 2, { size: r * rnd(0.42, 0.8), grow: r * 1.0, life: rnd(1.1, 1.7), heat: rnd(0.48, 0.65), cool: rnd(0.58, 0.78), rise: 68, drag: 3.2, colour: [0.1, 0.095, 0.09], cover: 0.72 })
        }
        for (let k = Math.min(8, Math.max(4, Math.round(r * 0.4))); k > 0; k--) {
          puff(at, r * 0.4, r * rnd(6, 11), r * 2.5, { size: r * rnd(0.18, 0.32), grow: r * 0.45, life: rnd(0.4, 0.7), heat: 0.7, cool: rnd(1.0, 1.4), rise: 40, drag: 3.6, colour: [0.09, 0.085, 0.08], cover: 0.35 })
        }
      }
      // The smoke it leaves: grey, slow, rising for seconds.
      // Dark at first and thick, a column that stands for some seconds.
      for (let k = Math.min(18, Math.max(7, Math.round(r * 0.8))); k > 0; k--) {
        const grey = rnd(0.16, 0.42)
        puff(at, r * 0.7, rnd(8, 30), rnd(15, 45), { size: r * rnd(0.6, 1.1), grow: r * 0.6, life: rnd(3.5, 7.5), heat: 0, cool: 0, rise: 24, drag: 1.1, colour: [grey, grey, grey * 1.04], cover: 0.62, late: 0.16 })
      }
      // And the air it leaves: the dust of what it broke, wide and thin, that hangs over the place for a minute
      // and more. It is heavy in the air (the wind moves it a metre in ten seconds): lighter, it had left the
      // street it was made in before anyone looked. Two a blast, however big: they are wide, and wide things drawn over one another cost.
      if (r >= 12) for (let k = 2; k > 0; k--) {
        const pale = rnd(0.36, 0.48)
        puff(at, r * 1.2, rnd(4, 14), rnd(4, 10), { size: r * rnd(2.2, 3.0), grow: r * 0.12, life: rnd(70, 110), heat: 0, cool: 0, rise: 4, drag: 6, colour: [pale * 0.96, pale * 0.97, pale], cover: 0.16 })
      }
      if (!prepared?.deferSmoke) feedGrid(at, Math.min(2.4, 0.75 + r * 0.08), 2.2, 18, true, prepared)
      billowsInst.spawnBlast(at, r)
    },
    blastGrid(at, r, prepared) {
      feedGrid(at, Math.min(2.4, 0.75 + r * 0.08), 2.2, 18, true, prepared)
    },
    dust(at, radius, count, colour) {
      // Thrown out along the ground more than up, and slow to clear: it hangs over where a thing came down for
      // some seconds after all is still.
      for (let k = count; k > 0; k--) {
        puff(at, radius * 0.7, rnd(10, 34), rnd(1, 7), { size: rnd(5, 11) + radius * 0.45, grow: rnd(5, 11), life: rnd(4, 9), heat: 0, cool: 0, rise: 2, drag: 1.7, colour, cover: 0.36 })
      }
    },
    combatImpactDust(at, normal, material, caliber = 1) {
      if (worldRate <= 0) return
      const cal = Math.max(0, Math.min(2, Number.isFinite(caliber) ? caliber : 1))
      const mat = typeof material === 'number' ? (material & 15) : material
      if (mat === 5 || mat === 'water' || mat === 13 || mat === 'leaves') return
      let colour: readonly [number, number, number] = [0.76, 0.73, 0.68]
      let cover = 0.46
      let count = cal >= 2 ? 4 : cal === 0 ? 2 : 3
      if (mat === 8 || mat === 'brick') {
        colour = [0.72, 0.46, 0.34]
        cover = 0.50
      } else if (mat === 10 || mat === 'wood') {
        colour = [0.74, 0.58, 0.38]
        cover = 0.40
      } else if (mat === 12 || mat === 'steel') {
        colour = [0.52, 0.54, 0.58]
        cover = 0.28
        count = Math.max(2, count - 1)
      } else if (mat === 11 || mat === 'glass') {
        colour = [0.88, 0.92, 0.96]
        cover = 0.32
      }
      const nx = Number.isFinite(normal[0]) ? normal[0] : 0
      const ny = Number.isFinite(normal[1]) ? normal[1] : 1
      const nz = Number.isFinite(normal[2]) ? normal[2] : 0
      const origin: readonly [number, number, number] = [at[0] + nx * 0.8, at[1] + ny * 0.8, at[2] + nz * 0.8]
      const scale = 0.75 + cal * 0.32
      for (let k = 0; k < count; k++) {
        const jet = rnd(8, 22) * scale
        puff(origin, 0.65 * scale, rnd(3, 9) * scale, rnd(2, 6), {
          size: rnd(1.4, 2.6) * scale,
          grow: rnd(2.8, 4.8) * scale,
          life: rnd(0.85, 1.55) + cal * 0.25,
          heat: 0,
          cool: 0,
          rise: 4.5,
          drag: 3.1,
          colour,
          cover,
          wind: 0.65,
          drift: [nx * jet, ny * jet + 2.5, nz * jet],
        })
      }
    },
    ball(at, r, dt) {
      if (!(dt > 0)) return
      puff(at, r * 0.15, 0, 0, { size: r * 0.8, grow: -r * 2, life: 0.1, heat: 0.8, cool: 0, rise: 0, drag: 0, colour: [0, 0, 0], cover: 0 })
      if (Math.random() < dt * 90) puff(at, r * 0.45, rnd(2, 9), rnd(0, 8), { size: r * rnd(0.7, 1.2), grow: r * 1.4, life: rnd(0.25, 0.5), heat: 0.82, cool: rnd(1.1, 1.7), rise: 30, drag: 2.5, colour: [0.1, 0.09, 0.08], cover: 0.3 })
      if (Math.random() < dt * 14) { const grey = rnd(0.2, 0.34); puff(at, r * 0.5, rnd(2, 6), rnd(4, 12), { size: r * rnd(0.9, 1.5), grow: r * 1.2, life: rnd(1.2, 2.4), heat: 0, cool: 0, rise: 16, drag: 1.2, colour: [grey, grey, grey], cover: 0.32, late: 0.1 }) }
    },
    glint(at, r) {
      puff(at, 0, 0, 0, { size: r * 2, grow: r * 9, life: 0.22, heat: 0.5, cool: 2, rise: 0, drag: 0, colour: [0, 0, 0], cover: 0 })
    },
    flame(at, dt) {
      if (!(dt > 0)) return
      // Not white-hot: with the fire's colours as a blast's are, a burning crown at heat 1 was a white blob.
      // Keep rate and heat bounded so dozens of burning crater cells do not stack into an overblown white column.
      if (Math.random() < dt * 5) puff(at, 0.8, rnd(1, 5), rnd(18, 40), { size: rnd(1.3, 2.6), grow: rnd(0.8, 2.2), life: rnd(0.32, 0.6), heat: 0.44, cool: rnd(0.9, 1.45), rise: 55, drag: 1.6, colour: [0.05, 0.045, 0.04], cover: 0.36 })
      if (Math.random() < dt * 1.2) {
        const grey = rnd(0.2, 0.36)
        puff(at, 1.5, rnd(2, 8), rnd(25, 45), { size: rnd(3, 6), grow: rnd(3, 6), life: rnd(3, 6), heat: 0, cool: 0, rise: 30, drag: 0.9, colour: [grey, grey, grey], cover: 0.42 })
      }
      // Now and then a big dark billow that climbs high: a house on fire stands under a column of smoke.
      if (Math.random() < dt * 0.22) {
        const grey = rnd(0.17, 0.32)
        puff(at, 3, rnd(2, 8), rnd(30, 50), { size: rnd(10, 16), grow: rnd(5, 8), life: rnd(10, 18), heat: 0, cool: 0, rise: 26, drag: 0.7, colour: [grey, grey, grey * 1.03], cover: 0.44 })
      }
      // And its light on what is near: a dull glow round it, added to the picture.
      if (Math.random() < dt * 0.1) puff(at, 1, 0, 0, { size: rnd(14, 22), grow: 0, life: rnd(0.6, 1.0), heat: 0.11, cool: 0, rise: 0, drag: 0, colour: [0, 0, 0], cover: 0 })
      feedGrid(at, dt * 1.6, 1.5, 10)
      billowsInst.addFlame(at)
    },
    spray(at, dt) {
      if (!(dt > 0)) return
      if (Math.random() < dt * 0.9) puff(at, 3, rnd(8, 22), rnd(6, 16), { size: rnd(6, 11), grow: rnd(6, 10), life: rnd(0.9, 1.8), heat: 0, cool: 0, rise: 3, drag: 1.6, colour: [0.86, 0.9, 0.94], cover: 0.3 })
    },
    steam(at, amount) {
      // Rises faster than the mist off falling water and lasts longer; pale, never dark, and gone well before smoke is.
      for (let k = Math.min(Math.max(1, Math.round(amount)), 8); k > 0; k--) {
        puff(at, 1.2, rnd(1, 4), rnd(14, 24), { size: rnd(2.5, 4.5), grow: rnd(3, 6), life: rnd(1.6, 3.2), heat: 0, cool: 0, rise: 18, drag: 1.1, colour: [0.88, 0.9, 0.92], cover: 0.28 })
      }
    },
    paint(at, vel, colour, cloud = false) {
      if (worldRate <= 0) return
      if (cloud) puff(at, 1.5, rnd(1, 3), rnd(0, 2), { size: rnd(2, 3), grow: rnd(2.5, 4), life: rnd(0.55, 0.85), heat: 0, cool: 0, rise: 1, drag: 3, colour, cover: 0.24, wind: 0 })
      else puff(at, 0.3, 0, 0, { size: rnd(0.6, 1), grow: rnd(2.5, 4), life: rnd(0.28, 0.45), heat: 0, cool: 0, rise: 0.5, drag: 4, colour, cover: 0.42, wind: 0, drift: [vel[0] * 0.3, vel[1] * 0.3, vel[2] * 0.3] })
    },
    roll(at, vel, colour, size, grow, life, cover, ahead = 0, drag = 4.5) {
      if (worldRate <= 0) return
      puff(at, 0.5, 2, 0, { size: size * rnd(0.85, 1.15), grow, life, heat: 0, cool: 0, rise: 1, drag, colour, cover, wind: 0, drift: vel, nearBy: true, ahead })
      // (To be drawn this very frame, though nothing else may be in the air.)
      if (ahead > 0) live = Math.max(live, 1)
    },
    keepSeen(soles) { runner = soles },
    tireSmoke(at, vel, intensity, colour = [0.84, 0.86, 0.9]) {
      if (worldRate <= 0) return
      const k = Math.max(0, Math.min(1, intensity))
      if (k <= 0.02) return
      const alphaScale = colour.length >= 4 && Number.isFinite(colour[3]) ? Math.max(0, Math.min(1, colour[3]!)) : 1
      const geomScale = 0.7 + 0.3 * alphaScale
      const i = KEPT + (next++ % (MOST - KEPT))
      const dx = (Math.random() - 0.5) * 1.8, dy = 0.25 + Math.random() * 0.55, dz = (Math.random() - 0.5) * 1.8
      p0[i * 3] = p[i * 3] = at[0] + dx; p0[i * 3 + 1] = p[i * 3 + 1] = at[1] + dy; p0[i * 3 + 2] = p[i * 3 + 2] = at[2] + dz
      v0[i * 3] = vel[0] * 0.28 + (Math.random() - 0.5) * 8.5
      v0[i * 3 + 1] = 2.6 + 5.2 * k + Math.random() * 3.2
      v0[i * 3 + 2] = vel[2] * 0.28 + (Math.random() - 0.5) * 8.5
      // A cloud is a few thick lumps in a lot of thin haze: alike, the puffs added up to one flat white disc (#2573).
      const lumpy = Math.random(), thick = lumpy > 0.72
      const grey = thick ? 0.94 + 0.1 * Math.random() : 0.80 + 0.14 * Math.random()
      size0[i] = size[i] = (2.1 + 2.5 * k + Math.random() * 1.2) * geomScale * (thick ? 0.8 : 1.1)
      grow[i] = (6.2 + 5.5 * k) * geomScale * (thick ? 0.8 : 1.1)
      life[i] = span[i] = (0.85 + 0.95 * k + Math.random() * 0.45) * geomScale
      heat0[i] = heat[i] = 0; cool[i] = 0; rise[i] = 3.4 + 2.8 * k; drag[i] = 2.4
      born[i] = billowsInst.clock
      tone.set([colour[0] * grey, colour[1] * grey, colour[2] * grey, (0.28 + 0.36 * k) * alphaScale * (thick ? 2.1 : 0.55)], i * 4)
      seed[i] = Math.floor(Math.random() * 65536)
      late[i] = 0
      wind[i] = 1
      rides[i] = null
      offEngine[i] = 0
      dirty = true
    },
    coverBoostJets(nozzles) { coveredNozzles = nozzles },
    exhaust(at, dir, pop = false, boost = false) {
      if (worldRate <= 0) return
      if (boost) {
        // The jet stays with the nozzle. One taper per pipe, refreshed at
        // draw rate, so it is continuous through changes of speed and yaw.
        const length = 6.9 + 0.85 * Math.sin(flamePhase * 3)
        for (let k = 0; k < 8; k++) {
          const i = KEPT + (next++ % (MOST - KEPT))
          const t = k / 7, step = 0.2 + length * t
          for (let d = 0; d < 3; d++) p[i * 3 + d] = at[d] + dir[d] * step
          size[i] = 1.6 - t * t * 0.95
          life[i] = span[i] = 2
          heat[i] = 0.95 - 0.68 * t
          tone[i * 4] = 0.08; tone[i * 4 + 1] = 0.68; tone[i * 4 + 2] = 1; tone[i * 4 + 3] = 0
          seed[i] = k * 2971
          late[i] = ATTACHED_JET
          rides[i] = null
          offEngine[i] = 0
        }
        dirty = true
        return
      }
      if (pop) {
        // Crisp 3-stage fiery orange-yellow-white exhaust flame tongue (upshift, launch, overrun pop).
        for (let k = 0; k < 3; k++) {
          const i = KEPT + (next++ % (MOST - KEPT))
          const step = k * 0.9
          p0[i * 3] = p[i * 3] = at[0] + dir[0] * step; p0[i * 3 + 1] = p[i * 3 + 1] = at[1] + dir[1] * step; p0[i * 3 + 2] = p[i * 3 + 2] = at[2] + dir[2] * step
          v0[i * 3] = dir[0] * (24 + k * 12) + (Math.random() - 0.5) * 1.4
          v0[i * 3 + 1] = dir[1] * (24 + k * 12) + 0.5
          v0[i * 3 + 2] = dir[2] * (24 + k * 12) + (Math.random() - 0.5) * 1.4
          size0[i] = size[i] = k === 0 ? 0.95 : k === 1 ? 1.18 : 0.90
          grow[i] = 1.6 + k * 0.8
          life[i] = span[i] = 0.11 + k * 0.024
          heat0[i] = heat[i] = k === 0 ? 1.0 : k === 1 ? 0.88 : 0.68
          cool[i] = 5.0; rise[i] = 1.8; drag[i] = 5.6
          born[i] = billowsInst.clock
          tone.set([1.0, 0.5, 0.08, 0.0], i * 4)
          seed[i] = Math.floor(Math.random() * 65536)
          late[i] = 0
          wind[i] = 1
          rides[i] = null
          offEngine[i] = 0
        }
      }
      const j = KEPT + (next++ % (MOST - KEPT))
      p0[j * 3] = p[j * 3] = at[0]; p0[j * 3 + 1] = p[j * 3 + 1] = at[1]; p0[j * 3 + 2] = p[j * 3 + 2] = at[2]
      v0[j * 3] = dir[0] * 18 + (Math.random() - 0.5) * 3.5; v0[j * 3 + 1] = dir[1] * 18 + 3.2; v0[j * 3 + 2] = dir[2] * 18 + (Math.random() - 0.5) * 3.5
      size0[j] = size[j] = 1.45; grow[j] = 4.2; life[j] = span[j] = pop ? 0.48 : 0.38
      heat0[j] = heat[j] = 0; cool[j] = 0; rise[j] = 6.5; drag[j] = 3.2
      born[j] = billowsInst.clock
      tone.set([0.28, 0.29, 0.32, pop ? 0.26 : 0.18], j * 4)
      seed[j] = Math.floor(Math.random() * 65536)
      late[j] = pop ? 0.22 : 0
      wind[j] = 1
      rides[j] = null
      offEngine[j] = 0
      dirty = true
    },
    crash(at, strength) {
      for (let k = Math.round(3 + strength * 4); k > 0; k--) {
        const pale = rnd(0.54, 0.68)
        puff(at, 1.6, rnd(10, 24) * (0.5 + strength), rnd(3, 9), { size: rnd(1.3, 2.5), grow: rnd(2.8, 4.6), life: rnd(1.0, 1.8), heat: 0, cool: 0, rise: 4, drag: 2.6, colour: [pale, pale * 0.97, pale * 0.92], cover: 0.36 })
      }
    },
    engine(at, level, dt, out, thermal, car) {
      if (!Number.isFinite(level) || level < 0.25) return
      // Before the frozen-world return: a fire follows its car even then, and is not put out for missing a step.
      const fire = level >= ENGINE_FIRE ? fireAt(at, car) : undefined
      const wdt = Number.isFinite(dt) && dt > 0 ? dt * worldRate : 0
      if (wdt <= 0) return
      const ox = out && Number.isFinite(out[0]) ? out[0] : 0
      const oz = out && Number.isFinite(out[2]) ? out[2] : 0
      const hasOut = out !== undefined && (ox !== 0 || oz !== 0)
      const forward = (speed: number): readonly [number, number, number] => [ox * speed, 0, oz * speed]

      // Stage 1 (0.25 <= level < 0.52): bright sunlit white radiator steam curling steeply upward from the buckled hood/cowl seam.
      if (level < 0.52) {
        const frac = Math.max(0, Math.min(1, (level - 0.25) / 0.27))
        const origin: readonly [number, number, number] = hasOut
          ? [at[0] + ox * 0.55 + (Math.random() - 0.5) * 0.70, at[1] + 0.85, at[2] + oz * 0.55 + (Math.random() - 0.5) * 0.70]
          : at
        if (Math.random() < wdt * (42 + 18 * frac)) {
          puff(origin, 0.45, rnd(1.4, 3.0), rnd(11, 16), {
            size: rnd(1.05, 1.70), grow: rnd(2.2, 3.3), life: rnd(1.35, 1.95),
            heat: 0, cool: 0, rise: 18 + 4 * frac, drag: 1.5,
            colour: [0.995, 0.998, 1.0],
            cover: 0.74 + 0.18 * frac, offEngine: true, late: 0.06, wind: 0.24, drift: forward(rnd(0.20, 0.55)),
          })
        }
        return
      }

      // Stage 2 (0.52 <= level < 0.78): dark-grey oil & coolant smoke with warmer wisps, no open flame yet.
      if (level < ENGINE_FIRE) {
        const frac = Math.max(0, Math.min(1, (level - 0.52) / 0.26))
        const smokeAt: readonly [number, number, number] = [at[0] + ox * 1.45, at[1] + 0.85, at[2] + oz * 1.45]
        if (Math.random() < wdt * (8 + 5 * frac)) {
          const wisp = rnd(0.68, 0.82)
          puff(smokeAt, 0.7, rnd(2.2, 4.8), rnd(6, 11), {
            size: rnd(0.95, 1.45), grow: rnd(2.8, 4.0), life: rnd(1.2, 1.8),
            heat: 0, cool: 0, rise: 10, drag: 1.6,
            colour: [Math.min(0.96, wisp * 1.06), wisp * 0.98, wisp * 0.88],
            cover: 0.22 + 0.05 * frac, offEngine: true, late: 0.04, wind: 0.72, drift: forward(rnd(3.0, 4.8)),
          })
        }
        smokeAcc = Math.min(smokeAcc + wdt, 0.24)
        while (smokeAcc >= 0.08) {
          smokeAcc -= 0.08
          const grey = Math.max(0.22, rnd(0.28, 0.42) - 0.06 * frac)
          puff(smokeAt, 0.7, rnd(2.2, 5.0), rnd(6, 11), {
            size: rnd(1.1, 1.8), grow: rnd(3.2, 4.6), life: rnd(1.5, 2.2),
            heat: 0, cool: 0, rise: 10, drag: 1.6,
            colour: [grey, grey * 0.99, grey * 1.02],
            // Shown only once it has lifted off the bonnet (#584): born on the lip, it read as soot on the paint.
            cover: 0.28 + 0.10 * frac, offEngine: true, late: 0.12, wind: 0.72, drift: forward(rnd(3.0, 4.8)),
          })
        }
        return
      }

      // Stage 3 (level >= 0.78): roaring multi-tongue engine-bay fire + layered, billowing volumetric charcoal smoke
      // with fire-underlit lower billows grading smoothly into softer translucent upper smoke and bright rising embers.
      const s3 = Math.max(0, Math.min(1, (level - ENGINE_FIRE) / (1 - ENGINE_FIRE)))
      if (thermal) {
        // (A fire burns on: its heat is laid a slab of the car's volume a frame, `HeroHeat.burn`.)
        thermal.field.burn(thermal.rest,thermal.bodyLength*.18,wdt,.85+.15*s3)
        thermal.mirror?.burn(thermal.rest,thermal.bodyLength*.18,wdt,.85+.15*s3)
      }
      const rx = hasOut ? -oz : 0.85, rz = hasOut ? ox : 0.45
      const curl = Math.sin(flamePhase * 0.45) * 2.2
      const smokeDrift: readonly [number, number, number] = [
        rx * (2.2 + curl * 0.65) + ox * 1.4,
        0,
        rz * (2.2 + curl * 0.65) + oz * 1.4,
      ]
      const smokeAt: readonly [number, number, number] = [
        at[0] + ox * 0.45 + (Math.random() - 0.5) * 2.4,
        at[1] + 0.95,
        at[2] + oz * 0.45 + (Math.random() - 0.5) * 2.4,
      ]
      if (Math.random() < wdt * 14) {
        // Outer curling translucent charcoal wisps widen the plume silhouette organically.
        const wisp = rnd(0.11, 0.20)
        puff(smokeAt, 1.35, rnd(2.8, 5.6), rnd(9, 14), {
          size: rnd(2.5, 3.8), grow: rnd(4.6, 6.8), life: rnd(2.1, 3.3),
          heat: 0, cool: 0, rise: 12.5, drag: 1.55,
          colour: [wisp * 1.04, wisp * 1.00, wisp * 0.96],
          cover: 0.32 + 0.07 * s3, offEngine: true, late: 0.0, wind: 0.78, drift: smokeDrift,
        })
      }
      if (Math.random() < wdt * (20 + 10 * s3)) {
        // Warm fire-underlit lower smoke billows grading smoothly into dark charcoal smoke above.
        const warmBase = rnd(0.18, 0.28)
        const glowAt: readonly [number, number, number] = [
          at[0] + ox * 0.25 + (Math.random() - 0.5) * 2.1,
          at[1] + 0.75,
          at[2] + oz * 0.25 + (Math.random() - 0.5) * 2.1,
        ]
        puff(glowAt, 0.85, rnd(1.8, 4.0), rnd(9, 15), {
          size: rnd(2.1, 3.2), grow: rnd(3.4, 5.2), life: rnd(1.3, 2.0),
          heat: 0.46 + 0.16 * s3, cool: 0.88, rise: 13.0, drag: 1.6,
          colour: [warmBase * 1.12, warmBase * 0.94, warmBase * 0.82],
          cover: 0.25 + 0.08 * s3, offEngine: true, late: 0.0, wind: 0.65, drift: smokeDrift, fire,
        })
      }
      if (Math.random() < wdt * (26 + 18 * s3)) {
        // Bright incandescent rising embers drifting up through the smoke column.
        const emberAt: readonly [number, number, number] = [
          at[0] + ox * 0.35 + (Math.random() - 0.5) * 2.6,
          at[1] + 0.55,
          at[2] + oz * 0.35 + (Math.random() - 0.5) * 2.6,
        ]
        puff(emberAt, 0.85, rnd(2.2, 5.4), rnd(15, 26), {
          size: rnd(0.38, 0.82), grow: rnd(-0.2, 0.35), life: rnd(0.50, 1.05),
          heat: 0.92 + 0.08 * s3, cool: 1.05, rise: 30, drag: 1.65,
          colour: [0.24, 0.12, 0.04], cover: 0.05, offEngine: true, late: 0.0, wind: 0.58, drift: smokeDrift, fire,
        })
      }
      smokeAcc = Math.min(smokeAcc + wdt, 0.28)
      while (smokeAcc >= 0.048) {
        smokeAcc -= 0.048
        const soot = rnd(0.09, 0.17)
        puff([
          at[0] + ox * 0.35 + (Math.random() - 0.5) * 2.2,
          at[1] + 1.15,
          at[2] + oz * 0.35 + (Math.random() - 0.5) * 2.2,
        ], 1.35, rnd(2.4, 5.0), rnd(10, 15), {
          size: rnd(2.5, 3.7), grow: rnd(4.6, 6.6), life: rnd(2.3, 3.5),
          heat: 0, cool: 0, rise: 13.5, drag: 1.5,
          colour: [soot * 1.04, soot * 1.00, soot * 0.98],
          cover: 0.34 + 0.07 * s3, offEngine: true, late: 0.0, wind: 0.74, drift: smokeDrift,
        })
      }
      if (Math.random() < wdt * (5 + 3 * s3)) {
        // Upper layer: the column cools into broad, paler grey smoke above the charcoal core, so the plume reads in layers.
        const ash = rnd(0.27, 0.36)
        puff([
          at[0] + ox * 0.2 + (Math.random() - 0.5) * 3.0,
          at[1] + 3.2,
          at[2] + oz * 0.2 + (Math.random() - 0.5) * 3.0,
        ], 1.6, rnd(2.0, 4.2), rnd(8, 12), {
          size: rnd(3.4, 4.6), grow: rnd(5.8, 7.8), life: rnd(3.0, 4.2),
          heat: 0, cool: 0, rise: 12, drag: 1.45,
          colour: [ash * 1.02, ash, ash * 0.97],
          cover: 0.20 + 0.05 * s3, offEngine: true, late: 0.12, wind: 0.86, drift: smokeDrift,
        })
      }
      // Redraw 6 asymmetrically positioned, varied-height flickering flame tongues rooted in the open engine bay
      // (`cover: 0.24, heat >= 0.82` on the primary tongue drives `lights()` firelight), bridging smoothly into the underlit billows.
      puff([at[0], at[1] - 0.10, at[2]], 0, 0, 0, {
        size: 4.35 + 0.65 * s3 + 0.48 * Math.sin(flamePhase), grow: 0, life: 2,
        heat: 0.92 + 0.08 * s3, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.24, offEngine: true, late: -1 - flamePhase,
      })
      puff([at[0] - rx * 1.65 + ox * 0.50, at[1] + 0.15, at[2] - rz * 1.65 + oz * 0.50], 0, 0, 0, {
        size: 3.70 + 0.50 * s3 + 0.42 * Math.sin(flamePhase * 1.25 + 1.7), grow: 0, life: 2,
        heat: 0.82, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.18, offEngine: true, late: -1 - flamePhase * 1.15 - 1.3,
      })
      puff([at[0] + rx * 1.55 - ox * 0.30, at[1] + 0.35, at[2] + rz * 1.55 - oz * 0.30], 0, 0, 0, {
        size: 3.30 + 0.48 * s3 + 0.38 * Math.sin(flamePhase * 0.95 + 3.1), grow: 0, life: 2,
        heat: 0.80, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.18, offEngine: true, late: -1 - flamePhase * 0.95 - 2.6,
      })
      puff([at[0] - ox * 0.65 - rx * 0.55, at[1] + 0.70, at[2] - oz * 0.65 - rz * 0.55], 0, 0, 0, {
        size: 3.10 + 0.45 * s3 + 0.40 * Math.cos(flamePhase * 1.4 + 0.8), grow: 0, life: 2,
        heat: 0.95 + 0.05 * s3, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.20, offEngine: true, late: -1 - flamePhase * 1.35 - 0.7,
      })
      puff([at[0] + ox * 0.75 + rx * 0.70, at[1] + 0.05, at[2] + oz * 0.75 + rz * 0.70], 0, 0, 0, {
        size: 2.65 + 0.38 * s3 + 0.34 * Math.sin(flamePhase * 1.65 + 2.2), grow: 0, life: 2,
        heat: 0.88, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.16, offEngine: true, late: -1 - flamePhase * 1.55 - 1.9,
      })
      puff([at[0] + rx * 0.25 + ox * 0.15, at[1] + 1.15, at[2] + rz * 0.25 + oz * 0.15], 0, 0, 0, {
        size: 2.45 + 0.42 * s3 + 0.45 * Math.sin(flamePhase * 1.8 + 4.1), grow: 0, life: 2,
        heat: 0.86 + 0.10 * s3, cool: 0, rise: 0, drag: 0,
        colour: [0.06, 0.05, 0.04], cover: 0.16, offEngine: true, late: -1 - flamePhase * 1.7 - 3.2,
      })
      if (Math.random() < wdt * (22 + 14 * s3)) {
        const lickAt: readonly [number, number, number] = [
          at[0] + (Math.random() - 0.5) * 2.4,
          at[1] + rnd(-0.10, 0.65),
          at[2] + (Math.random() - 0.5) * 2.4,
        ]
        puff(lickAt, 0.45, rnd(1.5, 3.4), rnd(12, 19), {
          size: rnd(1.1, 2.05), grow: rnd(-0.5, 0.45), life: rnd(0.26, 0.52),
          heat: rnd(0.84, 1.0), cool: 2.4, rise: 25, drag: 1.65,
          colour: [0.08, 0.05, 0.04], cover: 0.12, offEngine: true, late: 0.0, wind: 0.55, drift: smokeDrift, fire,
        })
      }
    },
    emitMoltenSparks(at, count = 14, dir, colour) {
      // Intense white-hot clash/cut core glow (pure emissive, triggers bloom).
      const plasmaTone: readonly [number, number, number] = colour ?? [1.0, 0.56, 0.14]
      puff(at, 0.15, 0, 0, { size: rnd(2.2, 3.6), grow: rnd(6, 10), life: 0.14, heat: 1.0, cool: 4.5, rise: 0, drag: 0, colour: plasmaTone, cover: 0 })
      const hasDir = !!dir && Math.hypot(dir[0], dir[1], dir[2]) > 1e-4
      const dLen = hasDir ? Math.hypot(dir[0], dir[1], dir[2]) : 1
      const dx0 = hasDir ? dir[0] / dLen : 0
      const dy0 = hasDir ? dir[1] / dLen : 0.4
      const dz0 = hasDir ? dir[2] / dLen : 0
      const n = Math.max(1, Math.min(48, Math.round(count)))
      for (let k = 0; k < n; k++) {
        const speed = rnd(24, 68)
        const drift: readonly [number, number, number] = hasDir
          ? [dx0 * speed, dy0 * speed, dz0 * speed]
          : [0, rnd(8, 22), 0]
        puff(at, 0.45, hasDir ? speed * 0.55 : speed, hasDir ? 4 : 14, {
          size: rnd(0.55, 1.15),
          grow: -rnd(0.6, 1.2),
          life: rnd(0.18, 0.52),
          heat: rnd(0.82, 1.0),
          cool: rnd(1.5, 2.8),
          rise: -48,
          drag: rnd(1.4, 2.6),
          colour: plasmaTone,
          cover: 0,
          wind: 0.15,
          drift,
        })
      }
      // Faint hot vapour wisp from the cut/clash into the smoke grid when attached.
      feedGrid(at, 0.14, 1.1, 8)
    },
    step(dt) {
      const h = Number.isFinite(dt) && dt > 0 ? dt : 0
      recenterEpoch++
      if (grid && solidSampler && h > 0) grid.step(h, 6, 0)
      const was = billowsInst.clock
      billowsInst.step(h)
      // A broken wall's dust is as old in the first frame that shows it as it was made, however long that frame took: after
      // a slow one its short puffs would be seen only as they fade.
      if (undrawn && h > 0) {
        const on = billowsInst.clock - was
        for (let i = 0; i < MOST; i++) if (offEngine[i] === 2 && batchOf[i] === batch) born[i] += on
        undrawn = false
        batch++
      }
      if (h > 0) {
        for (let k = fires.length - 1; k >= 0; k--) {
          if (fires[k].fed === steps) continue
          lose(fires[k])
          fires.splice(k, 1)
          dirty = true
        }
        steps++
      }
      syncPuffs(billowsInst.clock, h > 0)
    },
    get billowsWroteReactive() { return lastBillowsWroteReactive },
    prepare(encoder, to, view, velocityView = null, temporal, reactiveView = null, reactiveClear = false) {
      preparedCount = 0
      lastBillowsWroteReactive = false
      if (dirty) syncPuffs(billowsInst.clock, false)
      lastEye[0] = view.eye[0]; lastEye[1] = view.eye[1]; lastEye[2] = view.eye[2]
      hasEye = true
      smallDrawn = false
      const billowing = billowsEnabled && billowsInst.hasWork(view.eye)
      if (grid && grid.isInitialized && grid.activeCount > 0) {
        const cx = grid.originX + GRID_HALF, cy = grid.originY + GRID_HALF, cz = grid.originZ + GRID_HALF
        if (
          Math.abs(view.eye[0] - cx) > CLEAR_GRID_VIEW_DIST ||
          Math.abs(view.eye[1] - cy) > CLEAR_GRID_VIEW_DIST ||
          Math.abs(view.eye[2] - cz) > CLEAR_GRID_VIEW_DIST
        ) {
          grid.clear()
        }
      }
      const gridActive = !!grid && grid.activeCount > 0
      if (!live && !gridActive && !billowing) { step = 1; layers = 0; return false }
      const ax = Math.floor(view.eye[0] / 64) * 64
      const ay = Math.floor(view.eye[1] / 64) * 64
      const az = Math.floor(view.eye[2] / 64) * 64
      // The furthest first: each covers what is behind it.
      let n = 0
      findRunner(view)
      if (undrawn) { undrawn = false; batch++ }
      for (let i = 0; i < MOST; i++) {
        if (life[i] <= 0 || jetCovered(i)) continue
        // (Next to nothing is left of it, by the eye or before the runner, and its pixels would be paid for all the same.)
        const cover = seen[i] = coverSeen(i, view)
        if (offEngine[i] === 2 && cover * (1 - evalSoftDepthFade(1 - life[i] / span[i] - 0.55, 0.45)) < Math.min(FAINT, tone[i * 4 + 3] * 0.2)) continue
        far[i] = (p[i * 3] - view.eye[0]) * view.forward[0] + (p[i * 3 + 1] - view.eye[1]) * view.forward[1] + (p[i * 3 + 2] - view.eye[2]) * view.forward[2]
        order[n++] = i
      }

      if (!gridActive) {
        sortDescByKey(order, far, n)
        for (let k = 0; k < n; k++) {
          const i = order[k], o = k * EACH
          packed[o] = p[i * 3] - ax; packed[o + 1] = p[i * 3 + 1] - ay; packed[o + 2] = p[i * 3 + 2] - az; packed[o + 3] = size[i]
          packed[o + 4] = tone[i * 4]; packed[o + 5] = tone[i * 4 + 1]; packed[o + 6] = tone[i * 4 + 2]; packed[o + 7] = seen[i]
          packed[o + 8] = heat[i]; packed[o + 9] = seed[i]; packed[o + 10] = 1 - life[i] / span[i]; packed[o + 11] = late[i] === ATTACHED_JET ? 0 : late[i]
        }
        device.queue.writeBuffer(instances, 0, packed, 0, n * EACH)
      } else {
        const room = Math.min(GRID_PUFFS_MAX, MOST - n)
        const samples = room > 0 ? grid!.samplePuffs(room) : []
        const gCount = samples.length
        for (let k = 0; k < n; k++) {
          const i = order[k]
          allOrder[k] = i
          allFar[k] = far[i]
        }
        const jitter = 0.35 * SMOKE_CELL_SIZE
        const jFrac = (h: number) => ((h & 1023) / 511.5) - 1
        for (let g = 0; g < gCount; g++) {
          const s = samples[g]
          const seed0 = cellSeed(s.x, s.y, s.z)
          const jx = s.x + jitter * jFrac(seed0)
          const jy = s.y + jitter * jFrac(Math.imul(seed0, 2654435761) >>> 16)
          const jz = s.z + jitter * jFrac(Math.imul(seed0 ^ 0x9e37, 2246822519) >>> 16)
          gridX[g] = jx; gridY[g] = jy; gridZ[g] = jz
          gridSize[g] = s.size * (1.1 + 0.18 * ((seed0 & 31) / 31)); gridDens[g] = s.density
          gridHeat[g] = Math.min(0.85, Math.max(0, (s.temp - 0.55) * 0.48))
          gridSeed[g] = seed0
          const slot = n + g
          allOrder[slot] = MOST + g
          allFar[slot] = (jx - view.eye[0]) * view.forward[0] + (jy - view.eye[1]) * view.forward[1] + (jz - view.eye[2]) * view.forward[2]
        }
        const total = n + gCount
        // Pack index array 0..total-1 sorted back-to-front by allFar.
        for (let k = 0; k < total; k++) order[k] = k
        sortDescByKey(order, allFar, total)
        for (let k = 0; k < total; k++) {
          const tag = allOrder[order[k]]
          const o = k * EACH
          if (tag < MOST) {
            const i = tag
            packed[o] = p[i * 3] - ax; packed[o + 1] = p[i * 3 + 1] - ay; packed[o + 2] = p[i * 3 + 2] - az; packed[o + 3] = size[i]
            packed[o + 4] = tone[i * 4]; packed[o + 5] = tone[i * 4 + 1]; packed[o + 6] = tone[i * 4 + 2]; packed[o + 7] = seen[i]
            packed[o + 8] = heat[i]; packed[o + 9] = seed[i]; packed[o + 10] = 1 - life[i] / span[i]; packed[o + 11] = late[i] === ATTACHED_JET ? 0 : late[i]
          } else {
            const g = tag - MOST
            const dens = gridDens[g]
            const grey = Math.max(0.14, 0.24 - Math.min(0.10, dens * 0.06))
            packed[o] = gridX[g] - ax; packed[o + 1] = gridY[g] - ay; packed[o + 2] = gridZ[g] - az; packed[o + 3] = gridSize[g]
            packed[o + 4] = grey; packed[o + 5] = grey; packed[o + 6] = grey * 1.02; packed[o + 7] = Math.min(0.32, dens * 0.24)
            packed[o + 8] = gridHeat[g]; packed[o + 9] = gridSeed[g]; packed[o + 10] = 0.28; packed[o + 11] = 0
          }
        }
        n = total
        device.queue.writeBuffer(instances, 0, packed, 0, n * EACH)
      }

      const ready = pipeline && pipelineReact && halfPipeline && spreadPipeline && spreadReact && shrinkPipeline
      if (!ready) void warm()
      layers = layersOf(n, view, to.size, ax, ay, az) + (billowing ? billowsInst.cover(view, to.size[0] / to.size[1]) : 0)
      const was = step
      step = 1
      if (ready) for (const [from, until, smaller] of SMALLER) if (layers > (was >= smaller ? until : from)) step = smaller
      const { group: wGroup, hasWorld } = worldFor()
      uF32[0] = view.eye[0] - ax; uF32[1] = view.eye[1] - ay; uF32[2] = view.eye[2] - az; uF32[3] = view.tanHalf
      uF32[4] = view.right[0]; uF32[5] = view.right[1]; uF32[6] = view.right[2]; uF32[7] = to.size[0] / to.size[1]
      uF32[8] = view.up[0]; uF32[9] = view.up[1]; uF32[10] = view.up[2]; uF32[11] = to.size[0]
      uF32[12] = view.forward[0]; uF32[13] = view.forward[1]; uF32[14] = view.forward[2]; uF32[15] = to.size[1]
      uF32[16] = sun[0] / sunLength; uF32[17] = sun[1] / sunLength; uF32[18] = sun[2] / sunLength; uF32[19] = day
      uU32[20] = hasWorld; uF32[21] = smokeGain; uF32[22] = flameGain; uU32[23] = step
      device.queue.writeBuffer(uniforms, 0, uBlock)
      preparedOwnBind = ownFor(to.depth)
      preparedWorldBind = wGroup
      const width = to.size[0] / step, height = to.size[1] / step
      // The small picture emptied, and the scene's depth at its size beside it.
      const openSmall = () => {
        const into = smallFor(to)
        smallDrawn = true
        const pass = encoder.beginRenderPass({
          label: 'puffs',
          colorAttachments: [into.view, ...into.notesViews].map((view) => ({ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } })),
          depthStencilAttachment: { view: into.deepView, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        })
        pass.setViewport(0, 0, width, height, 0, 1)
        pass.setPipeline(shrinkPipeline!)
        pass.setBindGroup(0, preparedOwnBind)
        pass.draw(3)
        pass.end()
        return { color: into.view, notes: into.notesViews, depth: into.deepView, width, height }
      }
      // Depth-tested explosion billows & close-range 3D flame tongues render before the puffs.
      if (billowing) lastBillowsWroteReactive = billowsInst.draw(encoder, to, view, sun, day, velocityView, temporal, reactiveView, reactiveClear, step > 1 ? openSmall : null)
      if (!ready) return false
      preparedCount = n
      if (step > 1 && n) {
        if (!smallDrawn) openSmall()
        const { view: into, notesViews, own } = smallFor(to)
        const pass = encoder.beginRenderPass({ label: 'puffs', colorAttachments: [into, ...notesViews].map((view) => ({ view, loadOp: 'load', storeOp: 'store' })) })
        pass.setViewport(0, 0, width, height, 0, 1)
        pass.setPipeline(halfPipeline!)
        pass.setBindGroup(0, own)
        pass.setBindGroup(1, preparedWorldBind)
        pass.setVertexBuffer(0, instances)
        pass.draw(4, n)
        pass.end()
      }
      return n > 0 || smallDrawn
    },
    record(pass, withReactive = false) {
      if (smallDrawn && small && preparedOwnBind) {
        pass.setPipeline((withReactive ? spreadReact : spreadPipeline)!)
        pass.setBindGroup(0, preparedOwnBind)
        pass.setBindGroup(1, small.group)
        pass.draw(3)
        return
      }
      const pipe = withReactive ? pipelineReact : pipeline
      if (!preparedCount || !pipe || !preparedOwnBind || !preparedWorldBind) return
      pass.setPipeline(pipe)
      pass.setBindGroup(0, preparedOwnBind)
      pass.setBindGroup(1, preparedWorldBind)
      pass.setVertexBuffer(0, instances)
      pass.draw(4, preparedCount)
    },
    draw(encoder, to, view, velocityView = null, temporal, reactiveView = null, reactiveClear = false) {
      if (!self.prepare(encoder, to, view, velocityView, temporal, reactiveView, reactiveClear)) return
      const useReact = Boolean(reactiveView && pipelineReact)
      // No depthStencilAttachment: to.depth is bound as texture_depth_2d for soft-particle fade.
      const colorAttachments: GPURenderPassColorAttachment[] = useReact
        ? [
            { view: to.color, loadOp: 'load', storeOp: 'store' },
            { view: reactiveView!, loadOp: (reactiveClear && !lastBillowsWroteReactive) ? 'clear' : 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          ]
        : [{ view: to.color, loadOp: 'load', storeOp: 'store' }]
      const pass = encoder.beginRenderPass({ label: 'puffs', colorAttachments })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass, useReact)
      pass.end()
    },
    releaseScreenTargets() {
      smallDrawn = false
      preparedOwnBind = null
      ownBind = null
      releaseSmall()
    },
    warmDraw(encoder, ctx) {
      if (!pipeline || !pipelineReact || !halfPipeline || !spreadPipeline || !spreadReact || !shrinkPipeline) return false
      const halfW = Math.max(1, Math.ceil(ctx.width / 2))
      const halfH = Math.max(1, Math.ceil(ctx.height / 2))
      const tmpSmallTex = device.createTexture({
        label: 'warmup-puffs-small',
        size: [halfW, halfH],
        format: SMALL_SMOKE_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
      const tmpNotes = SMALL_SMOKE_NOTES.map(({ format: f }, idx) => device.createTexture({
        label: `warmup-puffs-notes-${idx}`,
        size: [halfW, halfH],
        format: f,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      }))
      const tmpDeep = device.createTexture({
        label: 'warmup-puffs-depth',
        size: [halfW, halfH],
        format: DEPTH,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
      ctx.deferDestroy(tmpSmallTex)
      for (const t of tmpNotes) ctx.deferDestroy(t)
      ctx.deferDestroy(tmpDeep)
      const tmpSmallView = tmpSmallTex.createView()
      const tmpNotesViews = tmpNotes.map((t) => t.createView())
      const tmpDeepView = tmpDeep.createView()
      const tmpFullOwn = ownGroup(ctx.depthView)
      const tmpHalfOwn = ownGroup(tmpDeepView)
      const tmpHalfGroup = device.createBindGroup({
        layout: halfLayout,
        entries: [
          { binding: 0, resource: tmpSmallView },
          { binding: 1, resource: tmpDeepView },
          ...tmpNotesViews.map((resource, i) => ({ binding: 2 + i, resource })),
        ],
      })
      const { group: wGroup, hasWorld } = worldFor()
      uF32[0] = 0; uF32[1] = 0; uF32[2] = 0; uF32[3] = 1
      uF32[4] = 1; uF32[5] = 0; uF32[6] = 0; uF32[7] = ctx.width / Math.max(1, ctx.height)
      uF32[8] = 0; uF32[9] = 1; uF32[10] = 0; uF32[11] = ctx.width
      uF32[12] = 0; uF32[13] = 0; uF32[14] = -1; uF32[15] = ctx.height
      uF32[16] = 0; uF32[17] = 1; uF32[18] = 0; uF32[19] = 1
      uU32[20] = hasWorld; uF32[21] = smokeGain; uF32[22] = flameGain; uU32[23] = 2
      device.queue.writeBuffer(uniforms, 0, uBlock)

      const shrinkPass = encoder.beginRenderPass({
        label: 'warmup-puffs-shrink',
        colorAttachments: [tmpSmallView, ...tmpNotesViews].map((view) => ({ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } })),
        depthStencilAttachment: { view: tmpDeepView, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      shrinkPass.setPipeline(shrinkPipeline)
      shrinkPass.setBindGroup(0, tmpFullOwn)
      shrinkPass.draw(3)
      shrinkPass.end()

      const halfPass = encoder.beginRenderPass({
        label: 'warmup-puffs-half',
        colorAttachments: [tmpSmallView, ...tmpNotesViews].map((view) => ({ view, loadOp: 'load', storeOp: 'store' })),
      })
      halfPass.setPipeline(halfPipeline)
      halfPass.setBindGroup(0, tmpHalfOwn)
      halfPass.setBindGroup(1, wGroup)
      halfPass.setVertexBuffer(0, instances)
      halfPass.draw(4, 1)
      halfPass.end()

      const reactPass = encoder.beginRenderPass({
        label: 'warmup-puffs-react',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.reactiveView, loadOp: 'load', storeOp: 'store' },
        ],
      })
      reactPass.setPipeline(pipelineReact)
      reactPass.setBindGroup(0, tmpFullOwn)
      reactPass.setBindGroup(1, wGroup)
      reactPass.setVertexBuffer(0, instances)
      reactPass.draw(4, 1)
      reactPass.setPipeline(spreadReact)
      reactPass.setBindGroup(0, tmpFullOwn)
      reactPass.setBindGroup(1, tmpHalfGroup)
      reactPass.draw(3)
      reactPass.end()

      const fullPass = encoder.beginRenderPass({
        label: 'warmup-puffs-full',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
      })
      fullPass.setPipeline(pipeline)
      fullPass.setBindGroup(0, tmpFullOwn)
      fullPass.setBindGroup(1, wGroup)
      fullPass.setVertexBuffer(0, instances)
      fullPass.draw(4, 1)
      fullPass.setPipeline(spreadPipeline)
      fullPass.setBindGroup(0, tmpFullOwn)
      fullPass.setBindGroup(1, tmpHalfGroup)
      fullPass.draw(3)
      fullPass.end()
      return true
    },
    destroy() {
      try { billowsInst.dispose() } catch { /* ignore */ }
      grid?.clear()
      for (const b of [uniforms, instances, dummyGlobals, dummyLights]) {
        try { b.destroy() } catch { /* ignore */ }
      }
      releaseSmall()
      for (const t of [dummySun, lumps]) {
        try { t?.destroy() } catch { /* ignore */ }
      }
    },
  }
  return self
}
