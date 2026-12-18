// Camera-centered toroidal 2D ground-trail render target (#1559).
//
// Maintains a rolling 64 m x 64 m (`640 x 640` cells) RGBA16F surface-trail texture around the camera
// with toroidal texel addressing matching `engine/page/grass.ts`:
//   - Desktop / High / Med: `2048 x 2048` (`3.125 cm/texel`, 0.3125 cells/texel)
//   - Mobile / Low (`phone` or `fastShade`): `1024 x 1024` (`6.25 cm/texel`, 0.625 cells/texel)
//
// Channels (`rgba16float`):
//   - R: soft-ground indentation depth (`0..1`, `max` blended)
//   - G: surface wetness (`0..1`, `max` blended; dries smoothly over time)
//   - B: surface stain (`> 0` mud/dirt via `max`, `< 0` combat blood via `min` on BLUE writeMask)
//   - A: epoch-relative stamp timestamp in `[1, 240]` s (`max` blended; sampled with `textureGather(3)`
//        in `march-shade.ts` so bilinear edge filtering never ages fresh print rims)
//
// Zero GPU passes run when the camera stays within its current texel and no actors stamp.
import { shader } from '../probe/gpu.ts'
import { createRenderPipelineAsync, registerWarmDraw } from './pipeline-registry.ts'

/** World span covered by the rolling toroidal trail window in 10 cm cells (64 m x 64 m). */
export const GROUND_TRAIL_SPAN_CELLS = 640
/** Desktop / High / Med texture dimension (64 m / 2048 = 3.125 cm/texel). */
export const GROUND_TRAIL_HIGH_DIM = 2048
/** Mobile / Low texture dimension (64 m / 1024 = 6.25 cm/texel). */
export const GROUND_TRAIL_LOW_DIM = 1024

/** Timing constants shared between CPU epoch accounting, WGSL shaders, and tests (seconds). */
export const TRAIL_WET_HOLD_SEC = 4.0
export const TRAIL_WET_DRY_SEC = 24.0
export const TRAIL_STAIN_HOLD_SEC = 18.0
export const TRAIL_STAIN_FADE_SEC = 55.0
export const TRAIL_INDENT_HOLD_SEC = 45.0
export const TRAIL_INDENT_FADE_SEC = 75.0
export const TRAIL_EPOCH_START = 1.0
export const TRAIL_EPOCH_REBASE_AT = 240.0
export const TRAIL_EPOCH_SHIFT = 120.0

/** Maximum queued stamps per frame (expanded across toroidal seams into up to 2x instances). */
const MAX_STAMPS = 512
const MAX_INSTANCES = MAX_STAMPS * 2
const INST_FLOATS = 12 // 3 x vec4f = 48 bytes
const INST_BYTES = INST_FLOATS * 4
const MAX_ACTORS = 64
const MAX_WHEELS = 48
const MAX_BLOOD_ZONES = 32

/** Voxel material IDs (engine/core/src/kinds.rs). */
const MAT_EARTH = 1
const MAT_ROCK = 2
const MAT_GRASS = 3
const MAT_SAND = 4
const MAT_WATER = 5
const MAT_ASPHALT = 6
const MAT_CONCRETE = 7
const MAT_BRICK = 8
const MAT_PLASTER = 9
const MAT_WOOD = 10
const MAT_STEEL = 12
const MAT_ROOFING = 14

export type TrailShapeKind = 'footL' | 'footR' | 'tire' | 'splat' | 'skid'

const SHAPE_CODE: Record<TrailShapeKind, number> = {
  footL: 0,
  footR: 1,
  tire: 2,
  splat: 3,
  skid: 4,
}
const SHAPE_TIRE_START = 5

/** Number of horizontal bands for low-VRAM rolling channel-decay purge (2048x128 = 2 MB scratch). */
const DECAY_BANDS = 16
/** Interval between sweeping one 1/16th band when active stamps exist (~2.88 s full-texture sweep). */
const DECAY_STEP_SEC = 0.18

export interface GroundTrailStampInput {
  /** World X position in 10 cm cells. */
  x: number
  /** World Z position in 10 cm cells. */
  z: number
  /** Half-width across the local right axis (cells). */
  halfWidth: number
  /** Half-length along the heading axis (cells). */
  halfLength: number
  /** Heading yaw in radians (`sin(yaw), -cos(yaw)` or direction vector angle: forward = (cos(angle), sin(angle)) in XZ). */
  dirX: number
  dirZ: number
  /** Procedural SDF silhouette. */
  shape: TrailShapeKind
  /** Soft-ground indentation depth (`0..1`). */
  indent?: number
  /** Surface wetness (`0..1`). */
  wet?: number
  /** Mud/dirt stain intensity (`0..1`). */
  mud?: number
  /** Combat blood stain intensity (`0..1`). */
  blood?: number
  /** Deterministic per-stamp noise seed (`0..1`). */
  seed?: number
}

export interface CharacterStepInput {
  /** Stable actor key (e.g. `'player'` or NPC seed). */
  actorId: string | number
  /** World position in 10 cm cells (`[x, y, z]`). */
  at: readonly [number, number, number]
  /** Facing yaw in radians (`0` = north `-Z`, `PI/2` = east `+X`, matching `person.ts` & `residents.ts`). */
  yaw: number
  /** Underlying voxel kind (`kind & 15` = material, `(kind >> 8) & 255` = palette colour). */
  kind: number
  /** Movement speed in cells/s. */
  speed?: number
  /** Current rain intensity (`0..1`). */
  rain?: number
  /** True when landing from a jump/fall (stamps both boots deeper). */
  landing?: boolean
  /** Optional explicit override for standing in a wet puddle (`0..1`). */
  puddleWet?: number
  /** Optional sea level in cells (default 0; feet near shoreline soak). */
  seaLevel?: number
}

export interface WheelTrailInput {
  /** Stable wheel key (e.g. `vehicleId * 8 + wheelIdx`). */
  wheelKey: number
  /** World wheel contact point in 10 cm cells. */
  at: readonly [number, number, number]
  /** Underlying voxel kind (`kind & 15` = material). */
  kind: number
  /** Current rain intensity (`0..1`). */
  rain?: number
  /** Tire width in cells (default 2.6 = 26 cm). */
  width?: number
  /** Tire slip ratio (`0..1`) for deeper ruts / wider skid smears. */
  slip?: number
  /** True when the wheel is airborne or detached (lifts the continuous ribbon). */
  airborne?: boolean
  /** Optional sea level in cells (default 0). */
  seaLevel?: number
}

export interface GroundTrailShaderParams {
  /** `originRelX`, `originRelZ` (anchor-relative cells), `wrapUvX`, `wrapUvZ` (`[0, 1)`). */
  readonly originRelX: number
  readonly originRelZ: number
  readonly wrapUvX: number
  readonly wrapUvZ: number
  /** `1` when active & initialized, `0` otherwise. */
  readonly active: number
  /** `1 / dim` (UV step per texel for finite-difference normal derivation). */
  readonly invDim: number
  /** Current epoch timestamp in seconds (`[1, 240]`). */
  readonly trailTime: number
  /** Snow micro-crystal sparkle strength (`0..1`, suppressed inside compressed prints). */
  readonly snowSparkle: number
}

export interface GroundTrailStats {
  readonly dim: number
  readonly cellsPerTexel: number
  readonly spanCells: number
  readonly originTx: number
  readonly originTz: number
  readonly trailTime: number
  readonly initialized: boolean
  readonly queuedStamps: number
  readonly lastFrameStamps: number
  readonly lastFramePasses: number
  readonly totalPasses: number
  readonly totalStamps: number
  readonly skippedIdleFrames: number
  readonly trackedActors: number
  readonly trackedWheels: number
  readonly bloodZones: number
}

export interface GroundTrails {
  readonly texture: GPUTexture
  readonly textureView: GPUTextureView
  readonly sampler: GPUSampler
  readonly dim: number
  readonly cellsPerTexel: number
  readonly spanCells: number
  /** Low-level stamp enqueue (used directly by gameplay hooks and GPU tests). */
  stamp(input: GroundTrailStampInput): void
  /** Advances a character's footstep carry state (wet/mud/blood) and enqueues footprints. */
  stepCharacter(input: CharacterStepInput): {
    stamped: boolean
    wetCarry: number
    mudCarry: number
    bloodCarry: number
    indent: number
    footSide: -1 | 1
  }
  /** Advances a vehicle wheel's carry state and enqueues continuous tire ruts / fading tracks. */
  stepWheel(input: WheelTrailInput): {
    stamped: boolean
    wetCarry: number
    mudCarry: number
    bloodCarry: number
    indent: number
  }
  /** Lifts a wheel ribbon so the next contact starts a fresh segment. */
  liftWheel(wheelKey?: number): void
  /** Stamps a combat blood/stain splash and registers a carry pool for nearby footsteps/wheels. */
  stampCombatStain(at: readonly [number, number, number], radiusCells?: number, strength?: number): void
  /** Advances clock, shifts toroidal window, clears newly exposed strips, and renders pending stamps. Skips GPU pass when idle. */
  update(encoder: GPUCommandEncoder, eye: readonly [number, number, number], dt: number): boolean
  /** Returns anchor-relative uniform values for `ShadeExtra` (zero-allocation scratch return). */
  shaderParams(anchor: readonly [number, number, number]): GroundTrailShaderParams
  /** Clears all trails and actor/wheel carry state (e.g. realm reset or teleport). */
  clear(): void
  /** Re-allocates the toroidal render target when switching quality presets (e.g. Desktop 2048 <-> Low 1024). */
  setResolution(dim: number): boolean
  /** Enables or disables trail sampling without destroying GPU resources. */
  setEnabled(on: boolean): void
  readonly enabled: boolean
  /** Temporarily suppresses sampling (e.g. indoors, podium, or `?off=trails`) without overriding `enabled`. */
  setSuppressed(hidden: boolean): void
  /** Explicitly overrides the trail clock for deterministic decay testing. */
  advanceClock(seconds: number): void
  stats(): GroundTrailStats
  destroy(): void
}

const TRAIL_CLEAR_WGSL = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs_clear() -> @location(0) vec4f {
  return vec4f(0.0, 0.0, 0.0, 0.0);
}
@fragment fn fs_rebase_sub() -> @location(0) vec4f {
  return vec4f(0.0, 0.0, 0.0, ${TRAIL_EPOCH_SHIFT.toFixed(1)});
}
@fragment fn fs_rebase_clamp() -> @location(0) vec4f {
  return vec4f(0.0, 0.0, 0.0, 0.0);
}
`

const TRAIL_DECAY_WGSL = /* wgsl */ `
struct DecayU {
  trailTime: f32,
  bandMask: u32,
  pad0: u32,
  pad1: u32,
}
@group(0) @binding(0) var<uniform> u: DecayU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs_decay(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let lx = i32(pos.x);
  let ly = i32(pos.y) & i32(u.bandMask);
  let t = textureLoad(srcTex, vec2i(lx, ly), 0);
  if (t.a <= 0.001) { return vec4f(0.0); }
  let age = max(0.0, u.trailTime - t.a);
  let r = select(t.r, 0.0, age >= ${(TRAIL_INDENT_FADE_SEC + 0.5).toFixed(1)});
  let g = select(t.g, 0.0, age >= ${(TRAIL_WET_DRY_SEC + 0.5).toFixed(1)});
  let b = select(t.b, 0.0, age >= ${(TRAIL_STAIN_FADE_SEC + 0.5).toFixed(1)});
  let a = select(t.a, 0.0, r == 0.0 && g == 0.0 && b == 0.0);
  return vec4f(r, g, b, a);
}
`

const TRAIL_STAMP_WGSL = /* wgsl */ `
struct StampU {
  invDim: f32,
  cellsPerTexel: f32,
  pad1: f32,
  pad2: f32,
}
@group(0) @binding(0) var<uniform> u: StampU;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f,     // [-1, 1] quad space (x = across, y = along heading)
  @location(1) channels: vec4f,  // indent, wet, stain, stampTime
  @location(2) shapeInfo: vec3f, // shapeKind, seed/arcStart, halfLCells
}

const QUAD = array<vec2f, 6>(
  vec2f(-1.0, -1.0), vec2f( 1.0, -1.0), vec2f( 1.0,  1.0),
  vec2f(-1.0, -1.0), vec2f( 1.0,  1.0), vec2f(-1.0,  1.0),
);

@vertex fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) rect: vec4f,      // centerUx, centerUz, halfW (texels), halfL (texels)
  @location(1) dirShape: vec4f,  // dirX, dirZ (unit heading), shapeKind, seed
  @location(2) channels: vec4f,  // indent, wet, stain, stampTime
) -> VOut {
  let q = QUAD[vi];
  let fwd = dirShape.xy;
  let right = vec2f(-fwd.y, fwd.x);
  let texPos = rect.xy + right * (q.x * rect.z) + fwd * (q.y * rect.w);
  let uv = texPos * u.invDim;
  // WebGPU texture coordinates: UV (0, 0) is top-left, NDC (-1, +1).
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  var out: VOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.local = q;
  out.channels = channels;
  out.shapeInfo = vec3f(dirShape.z, dirShape.w, rect.w * u.cellsPerTexel);
  return out;
}

fn sHash(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

// Evaluates crisp anatomical shoe/boot silhouette, continuous world-arc tire tread, or organic splat in [-1, 1]^2.
fn evalStampShape(qIn: vec2f, kindF: f32, seed: f32, halfLCells: f32) -> vec2f {
  // Returns vec2f(silhouetteMask, depthProfile) both in [0, 1].
  let kind = i32(round(kindF));
  if (kind == 0 || kind == 1) {
    // Boot / sneaker footprint: y in [-1, 1] (heel at -0.56, forefoot ball at +0.34, toe at +0.86).
    // Mirror X for left (0) vs right (1) so the medial arch curves inward naturally.
    let mirror = select(1.0, -1.0, kind == 0);
    let q = vec2f(qIn.x * mirror, qIn.y);
    // Forefoot + toe pad (wider rounded oval, slightly biased outward on lateral side).
    let toeP = vec2f((q.x - 0.05 * smoothstep(-0.1, 0.8, q.y)) / 0.66, (q.y - 0.36) / 0.54);
    let toeD = length(toeP);
    let toe = 1.0 - smoothstep(0.76, 1.0, toeD);
    // Heel pad (compact rounded block at back of shoe, distinct gap across instep).
    let heelP = vec2f((q.x + 0.04) / 0.50, (q.y + 0.62) / 0.31);
    let heelD = length(heelP);
    let heel = 1.0 - smoothstep(0.74, 1.0, heelD);
    // Narrow lateral instep bridge leaving a crisp medial arch cutout on q.x < 0.
    let archCenter = 0.20;
    let archX = (q.x - archCenter) / 0.24;
    let archY = (q.y + 0.16) / 0.32;
    let arch = (1.0 - smoothstep(0.62, 1.0, length(vec2f(archX, archY)))) * 0.44;
    let sole = clamp(max(max(toe, heel), arch), 0.0, 1.0);
    // Subtle outsole tread bars so close-up sand/snow/sidewalk prints read as real footwear.
    let lugWave = 0.86 + 0.14 * sin(q.y * 28.0 + seed * 6.283);
    let depthWeight = clamp(max(toe * 1.0, heel * 0.96) + arch * 0.32, 0.0, 1.0);
    let mask = sole * mix(0.90, lugWave, smoothstep(0.15, 0.6, sole));
    return vec2f(mask, depthWeight * lugWave);
  }
  if (kind == 2 || kind == 4 || kind == 5) {
    // Continuous world-arc tire rut / tread ribbon (kind 2 = rolling tire, 4 = wider drift smear, 5 = soft touchdown start).
    let ax = abs(qIn.x);
    let edgeX = 1.0 - smoothstep(0.66, 1.0, ax);
    // Flat interior plateau along Y so overlapping consecutive segments merge seamlessly with zero beading;
    // soft start-cap taper on touchdown (kind == 5) removes harsh blunt end rings.
    var edgeY = 1.0 - smoothstep(0.86, 1.0, abs(qIn.y));
    if (kind == 5) {
      edgeY *= smoothstep(-1.0, -0.25, qIn.y);
    }
    // World-locked arc phase in cells (seed carries segment start arc distance) so tread never jumps across joints.
    let alongCells = seed + (qIn.y * 0.5 + 0.5) * max(halfLCells * 2.0, 0.5);
    // Distinct center channel + twin shoulder ribs + continuous chevron tread blocks.
    let twinGroove = 0.68 + 0.32 * cos(qIn.x * 15.708);
    let chevron = 0.86 + 0.14 * cos(alongCells * 4.4 + ax * 3.2);
    let rib = select(twinGroove * chevron, 0.84 + 0.16 * cos(qIn.x * 9.42), kind == 4);
    let mask = edgeX * edgeY * rib;
    let depthP = edgeX * edgeY * (0.74 + 0.26 * twinGroove);
    return vec2f(mask, depthP);
  }
  // Kind 3: Radial landing / combat splatter with organic lobed breakup.
  let r = length(qIn);
  let ang = atan2(qIn.y, qIn.x);
  let lobe = 0.72 + 0.18 * sin(ang * 5.0 + seed * 19.3) + 0.10 * cos(ang * 9.0 - seed * 31.7);
  let m = 1.0 - smoothstep(lobe * 0.55, lobe, r);
  let drop = smoothstep(0.35, 0.05, abs(r - lobe * 0.88)) * smoothstep(0.55, 0.88, sHash(vec2f(floor(ang * 3.0), seed * 17.0)));
  let mask = clamp(m + drop * 0.55, 0.0, 1.0);
  return vec2f(mask, m);
}

@fragment fn fs_max(in: VOut) -> @location(0) vec4f {
  let s = evalStampShape(in.local, in.shapeInfo.x, in.shapeInfo.y, in.shapeInfo.z);
  let mask = s.x;
  if (mask <= 0.004) { discard; }
  let indent = in.channels.x * s.y;
  let wet = in.channels.y * mask;
  // Positive B writes mud via max-blend; when no mud is stamped, emit -10.0 so existing negative blood stays untouched.
  let mud = select(-10.0, in.channels.z * mask, in.channels.z > 0.001);
  return vec4f(indent, wet, mud, in.channels.w);
}

@fragment fn fs_blood(in: VOut) -> @location(0) vec4f {
  let s = evalStampShape(in.local, in.shapeInfo.x, in.shapeInfo.y, in.shapeInfo.z);
  let mask = s.x;
  if (mask <= 0.004 || in.channels.z >= -0.001) { discard; }
  // Negative B writes blood via min-blend on GPUColorWrite.BLUE only (leaves R, G, A intact).
  return vec4f(0.0, 0.0, in.channels.z * mask, 0.0);
}
`

interface ActorCarryState {
  footSide: -1 | 1
  wetCarry: number
  mudCarry: number
  bloodCarry: number
  lastTime: number
}

interface WheelCarryState {
  prevX: number
  prevY: number
  prevZ: number
  hasPrev: boolean
  arcDist: number
  segCount: number
  wetCarry: number
  mudCarry: number
  bloodCarry: number
  lastTime: number
}

interface BloodZone {
  x: number
  z: number
  radiusSq: number
  strength: number
  born: number
}

interface ClearRect {
  x: number
  y: number
  w: number
  h: number
}

function isSoftMaterial(mat: number, colorIdx: number): boolean {
  return mat === MAT_SAND || mat === MAT_EARTH || mat === MAT_GRASS || (mat === MAT_ROOFING && colorIdx === 1)
}

function isHardMaterial(mat: number): boolean {
  return (
    mat === MAT_ASPHALT ||
    mat === MAT_CONCRETE ||
    mat === MAT_ROCK ||
    mat === MAT_BRICK ||
    mat === MAT_PLASTER ||
    mat === MAT_WOOD ||
    mat === MAT_STEEL
  )
}

/** Deterministic world-space puddle heuristic matching `march-trace.ts` `evalWetPuddle` scale so wet puddles soak boots/tires even under light rain. */
function estimatePuddleAt(wx: number, wz: number, rain: number, mat: number): number {
  if (rain <= 0.05) return 0
  if (mat === MAT_WATER) return 1
  const a = Math.sin(wx * 0.023 + 1.3) * Math.cos(wz * 0.023 - 0.7) * 0.5 + 0.5
  const b = Math.sin(wx * 0.071 - 2.1) * Math.sin(wz * 0.071 + 0.9) * 0.5 + 0.5
  const field = a * 0.68 + b * 0.32
  const thresh = 0.52 - 0.16 * rain
  return field >= thresh ? Math.min(1, rain * 1.15) : rain * 0.72
}

/** Splits a wrapped `[start, start + count)` range modulo `dim` into 1 or 2 non-wrapping spans inside `[0, dim)`. */
function pushWrappedSpans(start: number, count: number, dim: number, out: [number, number][]): void {
  out.length = 0
  if (count <= 0) return
  if (count >= dim) {
    out.push([0, dim])
    return
  }
  const mask = dim - 1
  const s = start & mask
  const first = Math.min(count, dim - s)
  out.push([s, first])
  const rem = count - first
  if (rem > 0) out.push([0, rem])
}

export interface GroundTrailOptions {
  /** Initial texture dimension (must be power of two, e.g. 2048 desktop / 1024 low). */
  dim?: number
  /** Initial enabled state (default true). */
  enabled?: boolean
}

export async function createGroundTrails(device: GPUDevice, options?: GroundTrailOptions): Promise<GroundTrails> {
  const clampDim = (d: number): number => {
    const rounded = d <= GROUND_TRAIL_LOW_DIM ? GROUND_TRAIL_LOW_DIM : GROUND_TRAIL_HIGH_DIM
    return Math.min(rounded, device.limits.maxTextureDimension2D || GROUND_TRAIL_HIGH_DIM)
  }

  let dim = clampDim(options?.dim ?? GROUND_TRAIL_HIGH_DIM)
  let cellsPerTexel = GROUND_TRAIL_SPAN_CELLS / dim
  let enabled = options?.enabled !== false
  let suppressed = false

  const [clearMod, decayMod, stampMod] = await Promise.all([
    shader(device, 'ground-trails-clear', TRAIL_CLEAR_WGSL),
    shader(device, 'ground-trails-decay', TRAIL_DECAY_WGSL),
    shader(device, 'ground-trails-stamp', TRAIL_STAMP_WGSL),
  ])

  const stampBgl = device.createBindGroupLayout({
    label: 'ground-trails-stamp-bgl',
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }],
  })
  const decayBgl = device.createBindGroupLayout({
    label: 'ground-trails-decay-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  const stampPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [stampBgl] })
  const decayPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [decayBgl] })
  const clearPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [] })

  const instBufferLayout: GPUVertexBufferLayout = {
    arrayStride: INST_BYTES,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' },
      { shaderLocation: 1, offset: 16, format: 'float32x4' },
      { shaderLocation: 2, offset: 32, format: 'float32x4' },
    ],
  }

  const [clearPipe, rebaseSubPipe, rebaseClampPipe, decayPipe, stampMaxPipe, stampBloodPipe] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'ground-trails-clear-pipe',
      layout: clearPipeLayout,
      vertex: { module: clearMod, entryPoint: 'vs' },
      fragment: { module: clearMod, entryPoint: 'fs_clear', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'ground-trails-rebase-sub',
      layout: clearPipeLayout,
      vertex: { module: clearMod, entryPoint: 'vs' },
      fragment: {
        module: clearMod,
        entryPoint: 'fs_rebase_sub',
        targets: [{
          format: 'rgba16float',
          writeMask: GPUColorWrite.ALPHA,
          blend: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'zero' },
            alpha: { operation: 'reverse-subtract', srcFactor: 'one', dstFactor: 'one' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'ground-trails-rebase-clamp',
      layout: clearPipeLayout,
      vertex: { module: clearMod, entryPoint: 'vs' },
      fragment: {
        module: clearMod,
        entryPoint: 'fs_rebase_clamp',
        targets: [{
          format: 'rgba16float',
          writeMask: GPUColorWrite.ALPHA,
          blend: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'zero' },
            alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'ground-trails-decay-purge',
      layout: decayPipeLayout,
      vertex: { module: decayMod, entryPoint: 'vs' },
      fragment: {
        module: decayMod,
        entryPoint: 'fs_decay',
        targets: [{ format: 'rgba16float' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'ground-trails-stamp-max',
      layout: stampPipeLayout,
      vertex: { module: stampMod, entryPoint: 'vs', buffers: [instBufferLayout] },
      fragment: {
        module: stampMod,
        entryPoint: 'fs_max',
        targets: [{
          format: 'rgba16float',
          blend: {
            color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'ground-trails-stamp-blood',
      layout: stampPipeLayout,
      vertex: { module: stampMod, entryPoint: 'vs', buffers: [instBufferLayout] },
      fragment: {
        module: stampMod,
        entryPoint: 'fs_blood',
        targets: [{
          format: 'rgba16float',
          writeMask: GPUColorWrite.BLUE,
          blend: {
            color: { operation: 'min', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'idle', minTier: 'med' }),
  ])

  const makeTrailTexture = (d: number) => {
    const tex = device.createTexture({
      label: `ground-trails-${d}`,
      size: [d, d],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    return { tex, view: tex.createView({ label: `ground-trails-${d}-view` }) }
  }
  const makeDecayBand = (d: number) => {
    const bandH = d / DECAY_BANDS
    const tex = device.createTexture({
      label: `ground-trails-decay-band-${d}x${bandH}`,
      size: [d, bandH],
      format: 'rgba16float',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    })
    return { tex, view: tex.createView({ label: `ground-trails-decay-band-${d}-view` }), bandH }
  }

  let { tex: trailTex, view: trailView } = makeTrailTexture(dim)
  let decayBand = makeDecayBand(dim)

  const sampler = device.createSampler({
    label: 'ground-trails-repeat-linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
  })

  const stampUniformBuf = device.createBuffer({
    label: 'ground-trails-u',
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const stampUniformData = new Float32Array(new ArrayBuffer(16))
  const uploadDimUniform = () => {
    stampUniformData[0] = 1 / dim
    stampUniformData[1] = cellsPerTexel
    stampUniformData[2] = 0
    stampUniformData[3] = 0
    device.queue.writeBuffer(stampUniformBuf, 0, stampUniformData)
  }
  uploadDimUniform()

  const decayUniformBuf = device.createBuffer({
    label: 'ground-trails-decay-u',
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const decayUniformRaw = new ArrayBuffer(16)
  const decayUniformF32 = new Float32Array(decayUniformRaw)
  const decayUniformU32 = new Uint32Array(decayUniformRaw)
  const makeDecayBg = (view: GPUTextureView) => device.createBindGroup({
    label: 'ground-trails-decay-bg',
    layout: decayBgl,
    entries: [
      { binding: 0, resource: { buffer: decayUniformBuf } },
      { binding: 1, resource: view },
    ],
  })
  let decayBg = makeDecayBg(decayBand.view)

  const stampBg = device.createBindGroup({
    label: 'ground-trails-stamp-bg',
    layout: stampBgl,
    entries: [{ binding: 0, resource: { buffer: stampUniformBuf } }],
  })

  const maxInstBuf = device.createBuffer({
    label: 'ground-trails-inst-max',
    size: MAX_INSTANCES * INST_BYTES,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const bloodInstBuf = device.createBuffer({
    label: 'ground-trails-inst-blood',
    size: MAX_INSTANCES * INST_BYTES,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const maxInstCpu = new Float32Array(new ArrayBuffer(MAX_INSTANCES * INST_BYTES))
  const bloodInstCpu = new Float32Array(new ArrayBuffer(MAX_INSTANCES * INST_BYTES))

  // Pre-allocated CPU stamp queue (zero per-frame heap allocations).
  interface QueuedStamp {
    x: number
    z: number
    halfWidth: number
    halfLength: number
    dirX: number
    dirZ: number
    shapeCode: number
    indent: number
    wet: number
    stain: number
    seed: number
  }
  const queue: QueuedStamp[] = Array.from({ length: MAX_STAMPS }, () => ({
    x: 0, z: 0, halfWidth: 1, halfLength: 1, dirX: 0, dirZ: -1, shapeCode: 0, indent: 0, wet: 0, stain: 0, seed: 0,
  }))
  let queueCount = 0

  let initialized = false
  let needsFullClear = true
  let originTx = 0
  let originTz = 0
  let trailTime = TRAIL_EPOCH_START
  let lastStampTime = -1e9
  let decayAccum = 0
  let decayBandCursor = 0
  let decaySweptSinceExpire = DECAY_BANDS
  let seedSeq = 0

  let lastFrameStamps = 0
  let lastFramePasses = 0
  let totalPasses = 0
  let totalStamps = 0
  let skippedIdleFrames = 0

  const actors = new Map<string | number, ActorCarryState>()
  const wheels = new Map<number, WheelCarryState>()
  const bloodZones: BloodZone[] = []

  // Scratch buffers for toroidal strip clearing, zero-alloc step returns, & shader params.
  const xSpansScratch: [number, number][] = []
  const zSpansScratch: [number, number][] = []
  const clearRectsScratch: ClearRect[] = []
  const charStepResultScratch = {
    stamped: false,
    wetCarry: 0,
    mudCarry: 0,
    bloodCarry: 0,
    indent: 0,
    footSide: -1 as -1 | 1,
  }
  const wheelStepResultScratch = {
    stamped: false,
    wetCarry: 0,
    mudCarry: 0,
    bloodCarry: 0,
    indent: 0,
  }
  const paramsScratch = {
    originRelX: 0,
    originRelZ: 0,
    wrapUvX: 0,
    wrapUvZ: 0,
    active: 0,
    invDim: 1 / dim,
    trailTime: TRAIL_EPOCH_START,
    snowSparkle: 1,
  }

  const nextSeed = (): number => {
    seedSeq = (seedSeq + 1) & 1023
    return (seedSeq * 0.61803398875) % 1
  }

  const enqueue = (
    x: number,
    z: number,
    halfWidth: number,
    halfLength: number,
    dirX: number,
    dirZ: number,
    shapeCode: number,
    indent: number,
    wet: number,
    stain: number,
    seed: number,
  ) => {
    if (!enabled) return
    if (queueCount >= MAX_STAMPS) return
    if (indent <= 0.002 && wet <= 0.002 && Math.abs(stain) <= 0.002) return
    const len = Math.hypot(dirX, dirZ)
    const fx = len > 1e-5 ? dirX / len : 0
    const fz = len > 1e-5 ? dirZ / len : -1
    const q = queue[queueCount++]
    q.x = x
    q.z = z
    q.halfWidth = Math.max(0.25, halfWidth)
    q.halfLength = Math.max(0.25, halfLength)
    q.dirX = fx
    q.dirZ = fz
    q.shapeCode = shapeCode
    q.indent = Math.max(0, Math.min(1, indent))
    q.wet = Math.max(0, Math.min(1, wet))
    q.stain = Math.max(-1, Math.min(1, stain))
    q.seed = seed
  }

  const sampleBloodZone = (wx: number, wz: number): number => {
    let best = 0
    for (let i = bloodZones.length - 1; i >= 0; i--) {
      const bz = bloodZones[i]
      const age = trailTime - bz.born
      if (age < 0 || age > TRAIL_STAIN_FADE_SEC) {
        bloodZones.splice(i, 1)
        continue
      }
      const dx = wx - bz.x
      const dz = wz - bz.z
      const d2 = dx * dx + dz * dz
      if (d2 <= bz.radiusSq) {
        const falloff = 1 - Math.sqrt(d2 / Math.max(bz.radiusSq, 1))
        const ageFade = 1 - Math.max(0, (age - TRAIL_STAIN_HOLD_SEC) / (TRAIL_STAIN_FADE_SEC - TRAIL_STAIN_HOLD_SEC))
        const v = bz.strength * (0.45 + 0.55 * falloff) * ageFade
        if (v > best) best = v
      }
    }
    return best
  }

  const getActorState = (actorId: string | number): ActorCarryState => {
    let st = actors.get(actorId)
    if (!st) {
      if (actors.size >= MAX_ACTORS) {
        let oldestKey: string | number | undefined
        let oldestT = Infinity
        for (const [k, v] of actors) {
          if (v.lastTime < oldestT) { oldestT = v.lastTime; oldestKey = k }
        }
        if (oldestKey !== undefined) actors.delete(oldestKey)
      }
      st = { footSide: -1, wetCarry: 0, mudCarry: 0, bloodCarry: 0, lastTime: trailTime }
      actors.set(actorId, st)
    }
    st.lastTime = trailTime
    return st
  }

  const getWheelState = (wheelKey: number): WheelCarryState => {
    let st = wheels.get(wheelKey)
    if (!st) {
      if (wheels.size >= MAX_WHEELS) {
        let oldestKey: number | undefined
        let oldestT = Infinity
        for (const [k, v] of wheels) {
          if (v.lastTime < oldestT) { oldestT = v.lastTime; oldestKey = k }
        }
        if (oldestKey !== undefined) wheels.delete(oldestKey)
      }
      st = { prevX: 0, prevY: 0, prevZ: 0, hasPrev: false, arcDist: 0, segCount: 0, wetCarry: 0, mudCarry: 0, bloodCarry: 0, lastTime: trailTime }
      wheels.set(wheelKey, st)
    }
    st.lastTime = trailTime
    return st
  }

  const self: GroundTrails = {
    get texture() { return trailTex },
    get textureView() { return trailView },
    sampler,
    get dim() { return dim },
    get cellsPerTexel() { return cellsPerTexel },
    spanCells: GROUND_TRAIL_SPAN_CELLS,
    get enabled() { return enabled },
    setEnabled(on: boolean) {
      enabled = Boolean(on)
    },
    setSuppressed(hidden: boolean) {
      suppressed = Boolean(hidden)
    },
    stamp(input) {
      const blood = Math.max(0, Math.min(1, input.blood ?? 0))
      const mud = Math.max(0, Math.min(1, input.mud ?? 0))
      const stain = blood > 0.002 ? -blood : mud
      enqueue(
        input.x,
        input.z,
        input.halfWidth,
        input.halfLength,
        input.dirX,
        input.dirZ,
        SHAPE_CODE[input.shape],
        input.indent ?? 0,
        input.wet ?? 0,
        stain,
        input.seed ?? nextSeed(),
      )
    },
    stepCharacter(input) {
      const st = getActorState(input.actorId)
      const mat = input.kind & 15
      const ci = (input.kind >> 8) & 255
      const rain = Math.max(0, Math.min(1, input.rain ?? 0))
      const speed = Math.max(0, input.speed ?? 18)
      const sea = input.seaLevel ?? 0
      const wx = input.at[0]
      const wy = input.at[1]
      const wz = input.at[2]

      // Forward direction for yaw (0 = north -Z, PI/2 = east +X) and right axis.
      const fwdX = Math.sin(input.yaw)
      const fwdZ = -Math.cos(input.yaw)
      const rightX = Math.cos(input.yaw)
      const rightZ = Math.sin(input.yaw)

      const puddle = input.puddleWet !== undefined ? input.puddleWet : estimatePuddleAt(wx, wz, rain, mat)
      const nearWater = mat === MAT_WATER || wy <= sea + 1.8
      const soft = isSoftMaterial(mat, ci)
      const hard = isHardMaterial(mat)

      // Recharge shoe wetness, mud, and combat blood when stepping through sources.
      if (nearWater || puddle > 0.35) {
        st.wetCarry = Math.max(st.wetCarry, nearWater ? 1.0 : Math.min(1.0, 0.55 + puddle * 0.45))
      }
      if (mat === MAT_EARTH) {
        st.mudCarry = Math.max(st.mudCarry, rain > 0.1 || nearWater ? 0.96 : 0.62)
      } else if ((mat === MAT_GRASS || mat === MAT_SAND) && (rain > 0.15 || nearWater)) {
        st.mudCarry = Math.max(st.mudCarry, 0.52)
      }
      const bloodHere = sampleBloodZone(wx, wz)
      if (bloodHere > 0.05) {
        st.bloodCarry = Math.max(st.bloodCarry, Math.min(1.0, bloodHere * 1.15))
        st.wetCarry = Math.max(st.wetCarry, bloodHere * 0.65)
      }

      const side = st.footSide
      st.footSide = side === -1 ? 1 : -1

      const indentAmt = soft
        ? (input.landing ? 0.98 : Math.min(0.95, 0.64 + Math.min(1, speed / 45) * 0.24)) * (mat === MAT_GRASS ? 0.55 : 1.0)
        : 0
      const wetAmt = nearWater ? 0 : st.wetCarry
      const bloodAmt = st.bloodCarry
      const mudAmt = bloodAmt > 0.05 ? 0 : (mat === MAT_EARTH ? st.mudCarry * 0.45 : st.mudCarry)

      let stamped = false
      if (indentAmt > 0.01 || wetAmt > 0.03 || mudAmt > 0.03 || bloodAmt > 0.03) {
        if (input.landing) {
          // Stamp both boots side by side on landing.
          for (let s = -1; s <= 1; s += 2) {
            const ox = rightX * (s * 1.35)
            const oz = rightZ * (s * 1.35)
            enqueue(
              wx + ox, wz + oz,
              0.82, 1.72,
              fwdX, fwdZ,
              s < 0 ? SHAPE_CODE.footL : SHAPE_CODE.footR,
              indentAmt,
              wetAmt,
              bloodAmt > 0.03 ? -bloodAmt : mudAmt,
              nextSeed(),
            )
          }
        } else {
          // Alternate left/right boot laterally by ~11 cm from body center.
          const ox = rightX * (side * 1.15)
          const oz = rightZ * (side * 1.15)
          enqueue(
            wx + ox, wz + oz,
            0.74, 1.62,
            fwdX, fwdZ,
            side < 0 ? SHAPE_CODE.footL : SHAPE_CODE.footR,
            indentAmt,
            wetAmt,
            bloodAmt > 0.03 ? -bloodAmt : mudAmt,
            nextSeed(),
          )
        }
        stamped = true
      }

      // Step-by-step fading on dry/clean surfaces so prints visibly diminish over ~6-8 steps.
      const onDryClean = (hard || mat === MAT_SAND) && !nearWater && puddle <= 0.35
      if (onDryClean) {
        st.wetCarry = st.wetCarry > 0.05 ? Math.max(0, st.wetCarry * 0.78 - 0.04) : 0
      } else if (!nearWater && rain <= 0.05) {
        st.wetCarry = Math.max(0, st.wetCarry * 0.85 - 0.03)
      }
      if (mat !== MAT_EARTH) {
        st.mudCarry = st.mudCarry > 0.04 ? Math.max(0, st.mudCarry * 0.74 - 0.045) : 0
      }
      if (bloodHere <= 0.05) {
        st.bloodCarry = st.bloodCarry > 0.04 ? Math.max(0, st.bloodCarry * 0.76 - 0.04) : 0
      }

      charStepResultScratch.stamped = stamped
      charStepResultScratch.wetCarry = st.wetCarry
      charStepResultScratch.mudCarry = st.mudCarry
      charStepResultScratch.bloodCarry = st.bloodCarry
      charStepResultScratch.indent = indentAmt
      charStepResultScratch.footSide = side
      return charStepResultScratch
    },
    stepWheel(input) {
      const st = getWheelState(input.wheelKey)
      if (input.airborne) {
        st.hasPrev = false
        st.segCount = 0
        wheelStepResultScratch.stamped = false
        wheelStepResultScratch.wetCarry = st.wetCarry
        wheelStepResultScratch.mudCarry = st.mudCarry
        wheelStepResultScratch.bloodCarry = st.bloodCarry
        wheelStepResultScratch.indent = 0
        return wheelStepResultScratch
      }
      const wx = input.at[0]
      const wy = input.at[1]
      const wz = input.at[2]
      const mat = input.kind & 15
      const ci = (input.kind >> 8) & 255
      const rain = Math.max(0, Math.min(1, input.rain ?? 0))
      const slip = Math.max(0, Math.min(1, input.slip ?? 0))
      const sea = input.seaLevel ?? 0
      const width = input.width ?? 2.6

      if (!st.hasPrev) {
        st.prevX = wx; st.prevY = wy; st.prevZ = wz; st.hasPrev = true; st.segCount = 0
        wheelStepResultScratch.stamped = false
        wheelStepResultScratch.wetCarry = st.wetCarry
        wheelStepResultScratch.mudCarry = st.mudCarry
        wheelStepResultScratch.bloodCarry = st.bloodCarry
        wheelStepResultScratch.indent = 0
        return wheelStepResultScratch
      }

      const dx = wx - st.prevX
      const dz = wz - st.prevZ
      const dist = Math.hypot(dx, dz)
      // Skip tiny jitter (< 8 cm) so stationary cars enqueue zero stamps and allow GPU pass skip.
      if (dist < 0.8) {
        wheelStepResultScratch.stamped = false
        wheelStepResultScratch.wetCarry = st.wetCarry
        wheelStepResultScratch.mudCarry = st.mudCarry
        wheelStepResultScratch.bloodCarry = st.bloodCarry
        wheelStepResultScratch.indent = 0
        return wheelStepResultScratch
      }
      // Teleport / respawn jump guard (> 4.5 m in one step resets ribbon).
      if (dist > 45) {
        st.prevX = wx; st.prevY = wy; st.prevZ = wz; st.segCount = 0
        wheelStepResultScratch.stamped = false
        wheelStepResultScratch.wetCarry = st.wetCarry
        wheelStepResultScratch.mudCarry = st.mudCarry
        wheelStepResultScratch.bloodCarry = st.bloodCarry
        wheelStepResultScratch.indent = 0
        return wheelStepResultScratch
      }

      const puddle = estimatePuddleAt(wx, wz, rain, mat)
      const nearWater = mat === MAT_WATER || wy <= sea + 2.2
      const soft = isSoftMaterial(mat, ci)

      if (nearWater || puddle > 0.32) {
        st.wetCarry = Math.max(st.wetCarry, nearWater ? 1.0 : Math.min(1.0, 0.55 + puddle * 0.45))
      }
      if (mat === MAT_EARTH) {
        st.mudCarry = Math.max(st.mudCarry, rain > 0.1 || nearWater ? 0.96 : 0.68)
      } else if ((mat === MAT_GRASS || mat === MAT_SAND) && (rain > 0.15 || nearWater)) {
        st.mudCarry = Math.max(st.mudCarry, 0.55)
      }
      const bloodHere = sampleBloodZone(wx, wz)
      if (bloodHere > 0.05) {
        st.bloodCarry = Math.max(st.bloodCarry, Math.min(1.0, bloodHere))
        st.wetCarry = Math.max(st.wetCarry, bloodHere * 0.6)
      }

      const indentAmt = soft
        ? Math.min(1.0, (0.72 + slip * 0.28) * (mat === MAT_GRASS ? 0.60 : 1.0))
        : 0
      const wetAmt = nearWater ? 0 : st.wetCarry
      const bloodAmt = st.bloodCarry
      const mudAmt = bloodAmt > 0.05 ? 0 : (mat === MAT_EARTH ? st.mudCarry * 0.5 : st.mudCarry)

      let stamped = false
      const startArc = st.arcDist
      st.arcDist = (st.arcDist + dist) % 256
      if (indentAmt > 0.01 || wetAmt > 0.03 || mudAmt > 0.03 || bloodAmt > 0.03) {
        const midX = (st.prevX + wx) * 0.5
        const midZ = (st.prevZ + wz) * 0.5
        const halfW = width * (0.5 + slip * 0.18)
        // Slight length overlap (+0.65 cells) with flat plateau guarantees continuous unbroken tire ruts on curves.
        const halfL = dist * 0.5 + 0.65
        const isStart = st.segCount === 0
        st.segCount++
        enqueue(
          midX, midZ,
          halfW, halfL,
          dx / dist, dz / dist,
          slip > 0.35 ? SHAPE_CODE.skid : (isStart ? SHAPE_TIRE_START : SHAPE_CODE.tire),
          indentAmt,
          wetAmt,
          bloodAmt > 0.03 ? -bloodAmt : mudAmt,
          startArc,
        )
        stamped = true
      } else {
        st.segCount = 0
      }

      // Distance-based exponential decay when rolling on dry/clean surfaces (~11 m wet fade, ~9 m mud fade).
      if (!nearWater && puddle <= 0.32) {
        st.wetCarry *= Math.exp(-dist / 105)
        if (st.wetCarry < 0.03) st.wetCarry = 0
      }
      if (mat !== MAT_EARTH) {
        st.mudCarry *= Math.exp(-dist / 85)
        if (st.mudCarry < 0.03) st.mudCarry = 0
      }
      if (bloodHere <= 0.05) {
        st.bloodCarry *= Math.exp(-dist / 85)
        if (st.bloodCarry < 0.03) st.bloodCarry = 0
      }

      st.prevX = wx; st.prevY = wy; st.prevZ = wz
      wheelStepResultScratch.stamped = stamped
      wheelStepResultScratch.wetCarry = st.wetCarry
      wheelStepResultScratch.mudCarry = st.mudCarry
      wheelStepResultScratch.bloodCarry = st.bloodCarry
      wheelStepResultScratch.indent = indentAmt
      return wheelStepResultScratch
    },
    liftWheel(wheelKey) {
      if (wheelKey === undefined) {
        for (const st of wheels.values()) { st.hasPrev = false; st.segCount = 0 }
      } else {
        const st = wheels.get(wheelKey)
        if (st) { st.hasPrev = false; st.segCount = 0 }
      }
    },
    stampCombatStain(at, radiusCells = 3.8, strength = 0.88) {
      if (!enabled) return
      const r = Math.max(1.2, Math.min(14, radiusCells))
      const s = Math.max(0.1, Math.min(1.0, strength))
      enqueue(at[0], at[2], r, r, 1, 0, SHAPE_CODE.splat, 0, s * 0.65, -s, nextSeed())
      // Register carry pool so stepping/driving through the stain tracks fading prints outward.
      const zone: BloodZone = { x: at[0], z: at[2], radiusSq: (r * 1.35) * (r * 1.35), strength: s, born: trailTime }
      if (bloodZones.length >= MAX_BLOOD_ZONES) bloodZones.shift()
      bloodZones.push(zone)
    },
    advanceClock(seconds: number) {
      if (Number.isFinite(seconds) && seconds > 0) {
        trailTime += seconds
        if (lastStampTime > -1e8) decayAccum += seconds
      }
    },
    update(encoder, eye, dt) {
      lastFrameStamps = 0
      lastFramePasses = 0
      if (!enabled) {
        queueCount = 0
        skippedIdleFrames++
        return false
      }

      const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0
      trailTime += safeDt
      if (lastStampTime > -1e8 && safeDt > 0) {
        decayAccum += safeDt
      }

      // Target toroidal origin centered on camera eye in f64 (matching grass.ts discipline).
      const targetTx = Math.floor(eye[0] / cellsPerTexel) - (dim >> 1)
      const targetTz = Math.floor(eye[2] / cellsPerTexel) - (dim >> 1)

      let doFullClear = needsFullClear
      clearRectsScratch.length = 0

      if (!initialized) {
        originTx = targetTx
        originTz = targetTz
        initialized = true
        doFullClear = true
      } else {
        const dx = targetTx - originTx
        const dz = targetTz - originTz
        if (Math.abs(dx) >= dim || Math.abs(dz) >= dim) {
          originTx = targetTx
          originTz = targetTz
          doFullClear = true
        } else if (dx !== 0 || dz !== 0) {
          if (dx !== 0) {
            const xStart = dx > 0 ? originTx + dim : targetTx
            const xCount = Math.abs(dx)
            pushWrappedSpans(xStart, xCount, dim, xSpansScratch)
            for (let i = 0; i < xSpansScratch.length; i++) {
              const [sx, sw] = xSpansScratch[i]
              clearRectsScratch.push({ x: sx, y: 0, w: sw, h: dim })
            }
          }
          if (dz !== 0) {
            const zStart = dz > 0 ? originTz + dim : targetTz
            const zCount = Math.abs(dz)
            pushWrappedSpans(zStart, zCount, dim, zSpansScratch)
            for (let i = 0; i < zSpansScratch.length; i++) {
              const [sz, sh] = zSpansScratch[i]
              clearRectsScratch.push({ x: 0, y: sz, w: dim, h: sh })
            }
          }
          originTx = targetTx
          originTz = targetTz
        }
      }

      // Epoch management:
      // 1. If every stamp in the buffer has already decayed past TRAIL_INDENT_FADE_SEC, clear & reset epoch cleanly.
      // 2. Otherwise, once trailTime reaches TRAIL_EPOCH_REBASE_AT (240 s), shift timestamps down by 120 s in-place
      //    so f16 precision stays <= 0.125 s indefinitely.
      let doRebase = false
      if (!doFullClear && queueCount === 0 && trailTime >= TRAIL_EPOCH_REBASE_AT && trailTime - lastStampTime > TRAIL_INDENT_FADE_SEC + 2) {
        doFullClear = true
        trailTime = TRAIL_EPOCH_START
        lastStampTime = -1e9
      } else if (!doFullClear && trailTime >= TRAIL_EPOCH_REBASE_AT) {
        doRebase = true
        trailTime -= TRAIL_EPOCH_SHIFT
        lastStampTime = Math.max(-1e9, lastStampTime - TRAIL_EPOCH_SHIFT)
        for (let i = bloodZones.length - 1; i >= 0; i--) {
          bloodZones[i].born -= TRAIL_EPOCH_SHIFT
        }
        for (const st of actors.values()) st.lastTime = Math.max(0, st.lastTime - TRAIL_EPOCH_SHIFT)
        for (const st of wheels.values()) st.lastTime = Math.max(0, st.lastTime - TRAIL_EPOCH_SHIFT)
      }
      if (doFullClear) {
        clearRectsScratch.length = 0
        decayAccum = 0
        decayBandCursor = 0
        decaySweptSinceExpire = DECAY_BANDS
        if (trailTime >= TRAIL_EPOCH_REBASE_AT) {
          trailTime = TRAIL_EPOCH_START
          lastStampTime = -1e9
        }
      }

      // Rolling 1/16-band channel decay purge: zeroes individually expired channels (G > 24.5 s, B > 55.5 s,
      // R > 75.5 s) before any later overlapping stamp can refresh the shared A timestamp.
      let bandsToSweep = 0
      if (!doFullClear && lastStampTime > -1e8 && decayAccum >= DECAY_STEP_SEC) {
        bandsToSweep = Math.min(DECAY_BANDS, Math.floor(decayAccum / DECAY_STEP_SEC))
        decayAccum = bandsToSweep === DECAY_BANDS ? 0 : (decayAccum - bandsToSweep * DECAY_STEP_SEC)
        if (trailTime - lastStampTime > TRAIL_INDENT_FADE_SEC + 2) {
          decaySweptSinceExpire += bandsToSweep
          if (decaySweptSinceExpire >= DECAY_BANDS) {
            lastStampTime = -1e9
            decayAccum = 0
          }
        } else {
          decaySweptSinceExpire = 0
        }
      }

      // Pack queued stamps into toroidal instance buffers (wrapping any quad straddling the 0/dim seam).
      let maxCount = 0
      let bloodCount = 0
      const mask = dim - 1
      const invCell = 1 / cellsPerTexel
      const originCellX = originTx * cellsPerTexel
      const originCellZ = originTz * cellsPerTexel
      const spanCells = GROUND_TRAIL_SPAN_CELLS

      for (let i = 0; i < queueCount; i++) {
        const s = queue[i]
        // Reject stamps overhanging the 64 m x 64 m window edge so they never wrap onto the far side.
        const pad = Math.hypot(s.halfWidth, s.halfLength) + cellsPerTexel
        const lxCells = s.x - originCellX
        const lzCells = s.z - originCellZ
        if (lxCells < pad || lxCells > spanCells - pad || lzCells < pad || lzCells > spanCells - pad) continue

        const hwTex = s.halfWidth * invCell
        const hlTex = s.halfLength * invCell
        const padTex = Math.hypot(hwTex, hlTex) + 1.0
        const txF = s.x * invCell
        const tzF = s.z * invCell
        const txFloor = Math.floor(txF)
        const tzFloor = Math.floor(tzF)
        const ux = (txFloor & mask) + (txF - txFloor)
        const uz = (tzFloor & mask) + (tzF - tzFloor)

        // Emit primary copy + up to 3 toroidal wrap ghosts if the stamp crosses the texture edge.
        const xOff0 = ux < padTex ? dim : (ux > dim - padTex ? -dim : 0)
        const zOff0 = uz < padTex ? dim : (uz > dim - padTex ? -dim : 0)
        const emit = (cx: number, cz: number) => {
          if (maxCount < MAX_INSTANCES) {
            const o = maxCount * INST_FLOATS
            maxInstCpu[o + 0] = cx
            maxInstCpu[o + 1] = cz
            maxInstCpu[o + 2] = hwTex
            maxInstCpu[o + 3] = hlTex
            maxInstCpu[o + 4] = s.dirX
            maxInstCpu[o + 5] = s.dirZ
            maxInstCpu[o + 6] = s.shapeCode
            maxInstCpu[o + 7] = s.seed
            maxInstCpu[o + 8] = s.indent
            maxInstCpu[o + 9] = s.wet
            maxInstCpu[o + 10] = s.stain > 0 ? s.stain : 0
            maxInstCpu[o + 11] = trailTime
            maxCount++
          }
          if (s.stain < -0.001 && bloodCount < MAX_INSTANCES) {
            const o = bloodCount * INST_FLOATS
            bloodInstCpu[o + 0] = cx
            bloodInstCpu[o + 1] = cz
            bloodInstCpu[o + 2] = hwTex
            bloodInstCpu[o + 3] = hlTex
            bloodInstCpu[o + 4] = s.dirX
            bloodInstCpu[o + 5] = s.dirZ
            bloodInstCpu[o + 6] = s.shapeCode
            bloodInstCpu[o + 7] = s.seed
            bloodInstCpu[o + 8] = 0
            bloodInstCpu[o + 9] = 0
            bloodInstCpu[o + 10] = s.stain
            bloodInstCpu[o + 11] = trailTime
            bloodCount++
          }
        }
        emit(ux, uz)
        if (xOff0 !== 0) emit(ux + xOff0, uz)
        if (zOff0 !== 0) emit(ux, uz + zOff0)
        if (xOff0 !== 0 && zOff0 !== 0) emit(ux + xOff0, uz + zOff0)
      }
      queueCount = 0

      if (maxCount > 0) {
        lastStampTime = trailTime
        decaySweptSinceExpire = 0
      }

      // Skip GPU render pass completely when nothing moved, no stamps arrived, and no decay band is due (0.00 ms idle).
      if (!doFullClear && !doRebase && clearRectsScratch.length === 0 && bandsToSweep === 0 && maxCount === 0 && bloodCount === 0) {
        skippedIdleFrames++
        return false
      }

      if (maxCount > 0) {
        device.queue.writeBuffer(maxInstBuf, 0, maxInstCpu.buffer, 0, maxCount * INST_BYTES)
      }
      if (bloodCount > 0) {
        device.queue.writeBuffer(bloodInstBuf, 0, bloodInstCpu.buffer, 0, bloodCount * INST_BYTES)
      }

      let passesThisFrame = 0
      const needPrep = doFullClear || doRebase || clearRectsScratch.length > 0
      const needStamps = maxCount > 0 || bloodCount > 0

      // Fast path (no decay bands due): combine clear/rebase/strip-clears + stamps in ONE render pass.
      if (bandsToSweep === 0) {
        const pass = encoder.beginRenderPass({
          label: 'ground-trails-update',
          colorAttachments: [{
            view: trailView,
            loadOp: doFullClear ? 'clear' : 'load',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            storeOp: 'store',
          }],
        })
        pass.setViewport(0, 0, dim, dim, 0, 1)
        if (doRebase) {
          pass.setScissorRect(0, 0, dim, dim)
          pass.setPipeline(rebaseSubPipe)
          pass.draw(3)
          pass.setPipeline(rebaseClampPipe)
          pass.draw(3)
        }
        if (clearRectsScratch.length > 0) {
          pass.setPipeline(clearPipe)
          for (let i = 0; i < clearRectsScratch.length; i++) {
            const r = clearRectsScratch[i]
            pass.setScissorRect(r.x, r.y, r.w, r.h)
            pass.draw(3)
          }
        }
        if (maxCount > 0) {
          pass.setScissorRect(0, 0, dim, dim)
          pass.setPipeline(stampMaxPipe)
          pass.setBindGroup(0, stampBg)
          pass.setVertexBuffer(0, maxInstBuf, 0, maxCount * INST_BYTES)
          pass.draw(6, maxCount)
        }
        if (bloodCount > 0) {
          pass.setScissorRect(0, 0, dim, dim)
          pass.setPipeline(stampBloodPipe)
          pass.setBindGroup(0, stampBg)
          pass.setVertexBuffer(0, bloodInstBuf, 0, bloodCount * INST_BYTES)
          pass.draw(6, bloodCount)
        }
        pass.end()
        passesThisFrame = 1
      } else {
        // 1. Rebase / strip-clear first so decay reads valid rebased timestamps.
        if (needPrep) {
          const prep = encoder.beginRenderPass({
            label: 'ground-trails-prep',
            colorAttachments: [{
              view: trailView,
              loadOp: doFullClear ? 'clear' : 'load',
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              storeOp: 'store',
            }],
          })
          prep.setViewport(0, 0, dim, dim, 0, 1)
          if (doRebase) {
            prep.setScissorRect(0, 0, dim, dim)
            prep.setPipeline(rebaseSubPipe)
            prep.draw(3)
            prep.setPipeline(rebaseClampPipe)
            prep.draw(3)
          }
          if (clearRectsScratch.length > 0) {
            prep.setPipeline(clearPipe)
            for (let i = 0; i < clearRectsScratch.length; i++) {
              const r = clearRectsScratch[i]
              prep.setScissorRect(r.x, r.y, r.w, r.h)
              prep.draw(3)
            }
          }
          prep.end()
          passesThisFrame++
        }

        // 2. Sweep `bandsToSweep` bands (dim x bandH = 2 MB scratch) to zero expired channels cleanly.
        decayUniformF32[0] = trailTime
        decayUniformU32[1] = decayBand.bandH - 1
        decayUniformU32[2] = 0
        decayUniformU32[3] = 0
        device.queue.writeBuffer(decayUniformBuf, 0, decayUniformRaw)
        for (let b = 0; b < bandsToSweep; b++) {
          const bandIdx = decayBandCursor
          decayBandCursor = (decayBandCursor + 1) & (DECAY_BANDS - 1)
          const bandY = bandIdx * decayBand.bandH
          encoder.copyTextureToTexture(
            { texture: trailTex, origin: { x: 0, y: bandY, z: 0 } },
            { texture: decayBand.tex, origin: { x: 0, y: 0, z: 0 } },
            { width: dim, height: decayBand.bandH, depthOrArrayLayers: 1 },
          )
          const dp = encoder.beginRenderPass({
            label: 'ground-trails-decay',
            colorAttachments: [{
              view: trailView,
              loadOp: 'load',
              storeOp: 'store',
            }],
          })
          dp.setViewport(0, bandY, dim, decayBand.bandH, 0, 1)
          dp.setScissorRect(0, bandY, dim, decayBand.bandH)
          dp.setPipeline(decayPipe)
          dp.setBindGroup(0, decayBg)
          dp.draw(3)
          dp.end()
          passesThisFrame++
        }

        // 3. Apply new stamps on top of purged channels so old expired marks never resurrect.
        if (needStamps) {
          const sp = encoder.beginRenderPass({
            label: 'ground-trails-stamps',
            colorAttachments: [{
              view: trailView,
              loadOp: 'load',
              storeOp: 'store',
            }],
          })
          sp.setViewport(0, 0, dim, dim, 0, 1)
          sp.setScissorRect(0, 0, dim, dim)
          if (maxCount > 0) {
            sp.setPipeline(stampMaxPipe)
            sp.setBindGroup(0, stampBg)
            sp.setVertexBuffer(0, maxInstBuf, 0, maxCount * INST_BYTES)
            sp.draw(6, maxCount)
          }
          if (bloodCount > 0) {
            sp.setPipeline(stampBloodPipe)
            sp.setBindGroup(0, stampBg)
            sp.setVertexBuffer(0, bloodInstBuf, 0, bloodCount * INST_BYTES)
            sp.draw(6, bloodCount)
          }
          sp.end()
          passesThisFrame++
        }
      }

      needsFullClear = false
      lastFrameStamps = maxCount
      lastFramePasses = passesThisFrame
      totalPasses += passesThisFrame
      totalStamps += maxCount
      return true
    },
    shaderParams(anchor) {
      if (!enabled || suppressed || !initialized) {
        paramsScratch.originRelX = 0
        paramsScratch.originRelZ = 0
        paramsScratch.wrapUvX = 0
        paramsScratch.wrapUvZ = 0
        paramsScratch.active = 0
        paramsScratch.invDim = 1 / dim
        paramsScratch.trailTime = trailTime
        paramsScratch.snowSparkle = 1
        return paramsScratch
      }
      // Compute anchor-relative origin and exact toroidal wrap offset in f64 on CPU (zero SF f32 drift).
      paramsScratch.originRelX = originTx * cellsPerTexel - anchor[0]
      paramsScratch.originRelZ = originTz * cellsPerTexel - anchor[2]
      paramsScratch.wrapUvX = (originTx & (dim - 1)) / dim
      paramsScratch.wrapUvZ = (originTz & (dim - 1)) / dim
      paramsScratch.active = 1
      paramsScratch.invDim = 1 / dim
      paramsScratch.trailTime = trailTime
      paramsScratch.snowSparkle = 1
      return paramsScratch
    },
    clear() {
      needsFullClear = true
      queueCount = 0
      actors.clear()
      wheels.clear()
      bloodZones.length = 0
      trailTime = TRAIL_EPOCH_START
      lastStampTime = -1e9
      decayAccum = 0
      decayBandCursor = 0
      decaySweptSinceExpire = DECAY_BANDS
    },
    setResolution(nextDim: number) {
      const target = clampDim(nextDim)
      if (target === dim) return false
      const prev = trailTex
      const prevBand = decayBand.tex
      dim = target
      cellsPerTexel = GROUND_TRAIL_SPAN_CELLS / dim
      const created = makeTrailTexture(dim)
      trailTex = created.tex
      trailView = created.view
      decayBand = makeDecayBand(dim)
      decayBg = makeDecayBg(decayBand.view)
      prev.destroy()
      prevBand.destroy()
      uploadDimUniform()
      initialized = false
      needsFullClear = true
      queueCount = 0
      lastStampTime = -1e9
      decayAccum = 0
      decayBandCursor = 0
      decaySweptSinceExpire = DECAY_BANDS
      return true
    },
    stats(): GroundTrailStats {
      return {
        dim,
        cellsPerTexel,
        spanCells: GROUND_TRAIL_SPAN_CELLS,
        originTx,
        originTz,
        trailTime,
        initialized,
        queuedStamps: queueCount,
        lastFrameStamps,
        lastFramePasses,
        totalPasses,
        totalStamps,
        skippedIdleFrames,
        trackedActors: actors.size,
        trackedWheels: wheels.size,
        bloodZones: bloodZones.length,
      }
    },
    destroy() {
      trailTex.destroy()
      decayBand.tex.destroy()
      stampUniformBuf.destroy()
      decayUniformBuf.destroy()
      maxInstBuf.destroy()
      bloodInstBuf.destroy()
      actors.clear()
      wheels.clear()
      bloodZones.length = 0
    },
  }

  // No instances: every pipeline binds on the trail target and none of its texels change.
  registerWarmDraw(device, 'trails', (ctx) => {
    const pass = ctx.encoder.beginRenderPass({ label: 'warmup-ground-trails', colorAttachments: [{ view: trailView, loadOp: 'load', storeOp: 'store' }] })
    for (const pipe of [clearPipe, rebaseSubPipe, rebaseClampPipe]) {
      pass.setPipeline(pipe)
      pass.draw(3, 0)
    }
    pass.setPipeline(decayPipe)
    pass.setBindGroup(0, decayBg)
    pass.draw(3, 0)
    for (const [pipe, instances] of [[stampMaxPipe, maxInstBuf], [stampBloodPipe, bloodInstBuf]] as const) {
      pass.setPipeline(pipe)
      pass.setBindGroup(0, stampBg)
      pass.setVertexBuffer(0, instances)
      pass.draw(6, 0)
    }
    pass.end()
    return true
  })

  return self
}
