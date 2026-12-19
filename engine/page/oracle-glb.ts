// Diff oracle, page side (#696). Dev-only: main.ts imports it by a joined string from `engine.oracle()` on a
// `?stage=workbench` page, so the player build never reaches it.
//
// It draws the raw source GLB (an ORC1 pack from engine/sf/oracle-diff.mjs: the bake's own posed vertices, source
// normals, UVs, u32 indices, a wheel flag and the 4K base colour with mips) and the baked hero (through the hero
// renderer's own `role`, `material` and `normal` debug views) with one camera: the main view's `viewProjection`, the
// same 64-cell origin and the hero instance's `worldMat`, with no jitter. Each draws into its own float targets and
// depth; the planes are read back, packed and posted to serve.mjs (`/workbench/oracle/capture`).
import type { HeroInstance, HeroRenderer, ShaderDebugView } from './hero-mesh.ts'
import { heroInstance, heroSubMeshInstances } from './hero-vehicle.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT, type OverlayTemporal, type View } from './march.ts'
import type { Piece } from './pieces.ts'
import { VEHICLE_LAMP_GLOW_WGSL } from './lights.ts'
import { CRASH_SHADING_WGSL } from './crash-field.ts'
import { HUSK_MIN_ROUGHNESS, HUSK_PBR_WGSL, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START } from './husk-materials.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from './workbench-knobs.ts'
import { createNormalOctGpu, NORMAL_OCT_WGSL, normalSourceSize } from './normal-oct.ts'
import { DEPTH, FAR, NEAR, viewProjection, type Offscreen } from '../probe/gpu.ts'
import { createRenderPipeline } from './pipeline-registry.ts'

export interface OracleHost {
  readonly device: GPUDevice
  renderer(): Promise<HeroRenderer>
  heroes(): readonly Piece[]
  view(): View
  size(): readonly [number, number]
  tubeLights(): GPUBuffer
  knobs(): GPUBuffer
}
export interface OracleCaptureOptions {
  /** Supersampling: the capture is `ss` times the canvas size on each axis. */
  readonly ss?: number
  readonly name: string
  readonly upload?: string
  /** The exterior HMS1 sidecar's URL: drawn once more for its per-pixel tags. */
  readonly heroMesh?: string
}
export interface OracleCaptureResult {
  readonly name: string
  readonly path: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly ms: number
}
export interface SourceDisplayInput {
  readonly width: number
  readonly height: number
  readonly format: GPUTextureFormat
  readonly view: View
  readonly prevView?: View
  readonly prevAspect?: number
  readonly ndcJitter: readonly [number, number]
  readonly writeVelocity: boolean
  readonly cameraCut: boolean
  readonly main: boolean
  readonly reflected: boolean
  /** The staged hero car, if there is one: a pass that draws without it (`standalone`) stands where it is told. */
  readonly piece?: Piece
  readonly sun: readonly [number, number, number, number]
  readonly sunColour: readonly [number, number, number, number]
  readonly ambient: readonly [number, number, number, number]
  readonly clipBelowY: number
  readonly tubeLights: GPUBuffer
  readonly knobs: GPUBuffer
  /** The pass's target and temporal state, for a view that draws the engine's wheels itself (#961). */
  readonly target?: Offscreen
  readonly temporal?: OverlayTemporal
  /** The podium floor in world cells (the stage centre's height). */
  readonly floorY?: number
  /** Active shader debug view (`beauty`, `role`, ...); when `role`, `husk-view.ts` renders flat role colours. */
  readonly debug?: ShaderDebugView
}
export interface SourceDisplayPass {
  readonly active: boolean
  /** Draws where the stage says without a baked hero car staged beside it (a mesh pack on its own, #961). */
  readonly standalone?: boolean
  /** The loaded pack has no wheels of its own (a reduced copy, #947): the engine's wheels stay drawn beside it. */
  readonly bodyOnly: boolean
  prepare(input: SourceDisplayInput): boolean
  record(pass: GPURenderPassEncoder): void
  recordAux(pass: GPURenderPassEncoder): void
  /** Blended parts (a multi-part pack's glass, #961), recorded last in the same pass, after everything opaque. */
  recordGlass?(pass: GPURenderPassEncoder): void
  unload?(): void
}
export type NormalMapMode = 'on' | 'off' | 'flip-green'
/** A pack with no wheel triangles is a body only (a reduced copy, #947), so the engine's wheels stay drawn beside it. */
export const packIsBodyOnly = (header: Readonly<Record<string, unknown>>): boolean => Number(header.wheelTriangles) === 0
export interface DiffOracle extends SourceDisplayPass {
  load(url: string): Promise<{ vertexCount: number; indexCount: number; texture: readonly [number, number]; mips: number; normalMapped: boolean }>
  capture(opts: OracleCaptureOptions): Promise<OracleCaptureResult>
  setDisplay(on: boolean): void
  /** Debug A/B for a reduced copy (#947): the map as baked, off (vertex normals), or with green flipped. */
  setNormalMap(mode: NormalMapMode): void
  isDisplayed(): boolean
  unload(): void
}

/** `display` DEBUG 1 colours in hero-mesh.ts, by layer. */
const ROLE_COLOURS = [[.85, .21, .24], [.08, .65, .76], [.23, .37, .71], [.54, .57, .65], [1, .67, .13], [.38, .24, .16], [.84, .18, .50], [.34, .32, .30]] as const
const VERTEX_FLOATS = 9
const COLOUR = 'rgba16float' as const

const RAW_WGSL = /* wgsl */ `
struct U { vp: mat4x4f, world: mat4x4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var albedoTex: texture_2d<f32>;
@group(0) @binding(2) var albedoSampler: sampler;
struct V { @builtin(position) clip: vec4f, @location(0) n: vec3f, @location(1) uv: vec2f, @location(2) wheel: f32 }
@vertex fn vs(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) wheel: f32) -> V {
  var o: V;
  o.clip = u.vp * (u.world * vec4f(p, 1.0));
  o.n = (u.world * vec4f(n, 0.0)).xyz;
  o.uv = uv;
  o.wheel = wheel;
  return o;
}
struct F { @location(0) albedo: vec4f, @location(1) normal: vec4f }
@fragment fn fs(i: V, @builtin(front_facing) front: bool) -> F {
  var o: F;
  o.albedo = vec4f(textureSample(albedoTex, albedoSampler, i.uv).rgb, 1.0);
  o.normal = vec4f(normalize(i.n) * select(-1.0, 1.0, front), i.wheel);
  return o;
}`
const RESOLVE_WGSL = /* wgsl */ `
@group(0) @binding(0) var depthTex: texture_depth_2d;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return vec4f(textureLoad(depthTex, vec2i(p.xy), 0), 0.0, 0.0, 1.0);
}`

// The exterior HMS1 itself, drawn for its per-vertex tags (layer, flags, subrole, part): what the role view cannot say.
const TAG_WGSL = /* wgsl */ `
struct U { vp: mat4x4f, world: mat4x4f }
@group(0) @binding(0) var<uniform> u: U;
struct V { @builtin(position) clip: vec4f, @location(0) @interpolate(flat) tags: vec4u }
@vertex fn vs(@location(0) p: vec4f, @location(1) tags: vec4u) -> V {
  var o: V;
  o.clip = u.vp * (u.world * vec4f(p.xyz, 1.0));
  o.tags = tags;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4u { return i.tags; }`

/** Floats in the lit shader's uniform (`LitU`). */
export const LIT_WORDS = 92

/** Shared by the source view, kept mesh view and street instances. */
export function writeLitSampling(words: Float32Array, input: Pick<SourceDisplayInput, 'ndcJitter' | 'temporal'>): void {
  words[64] = input.ndcJitter[0]
  words[65] = input.ndcJitter[1]
  words[66] = Math.log2(input.temporal?.textureScale ?? 1)
  words[67] = 0
}

/**
 * The lit shader's world-light hooks where there is no world (the source view): the sun unshadowed, no local lights.
 * A pass with a world (husk-view.ts `HUSK_WORLD_WGSL`) defines them from the engine's own sun maps and local lights.
 */
export const LIT_NO_WORLD_WGSL = /* wgsl */ `
fn litSunSeen(p: vec3f, n: vec3f) -> f32 { return 1.0; }
fn litAmbient(n: vec3f, v: vec3f, direct: f32, l: vec3f, fallback: vec3f) -> vec3f { return fallback; }
fn litLocal(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32, coat: f32) -> vec3f { return vec3f(0.0); }
fn litMask(uv: vec2f) -> vec4f { return vec4f(0.0); }
fn litMaterial(uv: vec2f) -> vec4f { return vec4f(1.0, u.clipState.y, 0.0, u.clipState.z); }
fn litPaintMask(paint: f32, parts: f32) -> f32 { return paint * (1.0 - parts); }
fn litPaintCoverage(paintMask: f32) -> f32 { return smoothstep(0.5, 0.65, paintMask); }
fn litEnv(n: vec3f, v: vec3f, r: vec3f, l: vec3f, solar: vec3f, amb: vec3f, rough: f32, coatR: f32, localY: f32) -> LitEnvResult {
  let ground = 0.058 * (amb + solar * max(l.y, 0.0) / PI);
  let hemiRefl = mix(ground, amb * 1.4, smoothstep(0.0, 0.4, r.y));
  return LitEnvResult(amb, hemiRefl, hemiRefl, 1.0, 1.0);
}
fn litRetro(p: vec3f, n: vec3f, rd: vec3f, baseCol: vec3f, reflMask: f32) -> vec3f { return vec3f(0.0); }
fn litNightWeight() -> f32 {
  let sunLum = dot(u.sunColour.rgb * u.sun.w, vec3f(0.2126, 0.7152, 0.0722));
  return 1.0 - smoothstep(0.05, 0.35, sunLum);
}
fn litOccStatus(restPos: vec3f, n: vec3f, inst: u32) -> u32 { return 1u; }
fn litOccRimDist(restPos: vec3f, n: vec3f, inst: u32, status: u32) -> vec4f { return vec4f(0.0, 1.0, 0.0, 1.0); }
`

/**
 * Where the lit shader reads a car's pose, lamps, per-instance paint override, and mesh-damage state (#961, #1141).
 * The source view draws one car from the uniform; the street's mesh cars draw every car of a model and level in one
 * call, each reading its own record from a storage buffer by `instance_index` (group 0, binding 7).
 */
export const LIT_ONE_CAR_WGSL = /* wgsl */ `
fn resolveCarIdx(i: u32) -> u32 { return i; }
fn resolveGlassTint(i: u32, fallback: vec4f) -> vec4f { return fallback; }
fn carWorld(i: u32) -> mat4x4f { return u.world; }
fn carPrevWorld(i: u32) -> mat4x4f { return u.prevWorld; }
fn carLamps(i: u32) -> vec4f { return vec4f(u.material.zw, 0.0, 0.0); }
fn carReverse(i: u32) -> f32 { return 0.0; }
fn carLedPhase(i: u32) -> f32 { return 0.0; }
fn carRefLum(i: u32) -> f32 { return 0.0; }
fn carHasOcc(i: u32) -> f32 { return 0.0; }
fn carPaint(i: u32) -> vec4f { return vec4f(0.0); }
fn carFinish(i: u32) -> vec4f { return vec4f(0.0); }
fn carSurface(i: u32) -> vec4f { return vec4f(0.0); }
fn carDamage(i: u32) -> vec4f { return vec4f(0.0); }
fn carBoxOffset(i: u32) -> vec4f { return vec4f(0.0); }
fn carPlane(i: u32, k: i32) -> vec4f { return vec4f(0.0); }
fn carOccOrigin(i: u32) -> vec4f { return vec4f(0.0, 0.0, 0.0, 0.25); }
fn carHasDeform(i: u32) -> bool { return false; }
fn carCrashDetail(i: u32) -> f32 { return 1.0; }
fn carTrim(i: u32) -> u32 { return 0u; }
fn carCrashBend(p: vec3f, n: vec3f, i: u32) -> DeformResult { return DeformResult(p, n, 0.0, 0.0); }
`
export const CAR_REC_STRUCT_WGSL = /* wgsl */ `
struct CarRec {
  world: mat4x4f,
  prevWorld: mat4x4f,
  lamps: vec4f, // head (0..2), brake (0..1.5), reverse (0..1), hasOcc
  paint: vec4f,
  finish: vec4f,
  damage: vec4f,
  boxOffset: vec4f,
  planes: array<vec4f, 4>,
  occOrigin: vec4f,
  crashInfo: vec4f, // texel, enabled, detail, upholstery index
  surface: vec4f, // exhaust heat, speed / 120 km/h, grime, rain
  strobe: vec4f, // red and blue warning lamps (0..1; -1 fitted but dark; 0 none fitted), packed brake-ramp/LED phase, paint refLum
}
`
export const LIT_INSTANCED_WGSL = /* wgsl */ `
override USE_INDIRECT_IDS: bool = false;
${CAR_REC_STRUCT_WGSL}
struct HuskMaterialRec {
  tint: vec4f,
  params: vec4f, // x: roughScale, y: metalScale, z: coatScale, w: useStorageTint
}
@group(0) @binding(7) var<storage, read> cars: array<CarRec>;
@group(0) @binding(10) var crashGrid: texture_3d<f32>;
@group(0) @binding(11) var crashSampler: sampler;
@group(0) @binding(12) var<storage, read> visibleCarIds: array<vec2u>;
@group(0) @binding(13) var<storage, read> huskMaterials: array<HuskMaterialRec>;
fn resolveCarIdx(i: u32) -> u32 {
  if (USE_INDIRECT_IDS) { return visibleCarIds[i].x; }
  return i;
}
fn resolveGlassTint(i: u32, fallback: vec4f) -> vec4f {
  if (!USE_INDIRECT_IDS) { return fallback; }
  let mat = huskMaterials[visibleCarIds[i].y];
  return select(fallback, mat.tint, mat.params.w > 0.5);
}
fn carWorld(i: u32) -> mat4x4f { return cars[resolveCarIdx(i)].world; }
fn carPrevWorld(i: u32) -> mat4x4f { return cars[resolveCarIdx(i)].prevWorld; }
fn carLamps(i: u32) -> vec4f {
  let c = resolveCarIdx(i);
  return vec4f(cars[c].lamps.xy, cars[c].strobe.xy);
}
fn carReverse(i: u32) -> f32 { return cars[resolveCarIdx(i)].lamps.z; }
fn carLedPhase(i: u32) -> f32 { return cars[resolveCarIdx(i)].strobe.z; }
fn carRefLum(i: u32) -> f32 { return cars[resolveCarIdx(i)].strobe.w; }
fn carHasOcc(i: u32) -> f32 { return cars[resolveCarIdx(i)].lamps.w; }
fn carPaint(i: u32) -> vec4f { return cars[resolveCarIdx(i)].paint; }
fn carFinish(i: u32) -> vec4f { return cars[resolveCarIdx(i)].finish; }
fn carDamage(i: u32) -> vec4f { return cars[resolveCarIdx(i)].damage; }
fn carSurface(i: u32) -> vec4f { return cars[resolveCarIdx(i)].surface; }
fn carBoxOffset(i: u32) -> vec4f { return cars[resolveCarIdx(i)].boxOffset; }
fn carPlane(i: u32, k: i32) -> vec4f { return cars[resolveCarIdx(i)].planes[k]; }
fn carOccOrigin(i: u32) -> vec4f { return cars[resolveCarIdx(i)].occOrigin; }
fn carHasDeform(i: u32) -> bool { return cars[resolveCarIdx(i)].crashInfo.y > 0.5 && textureDimensions(crashGrid).x > 1u; }
fn carCrashDetail(i: u32) -> f32 { return cars[resolveCarIdx(i)].crashInfo.z; }
fn carTrim(i: u32) -> u32 { return u32(cars[resolveCarIdx(i)].crashInfo.w); }
fn carCrashAt(q: vec3f, texel: f32) -> vec4f {
  let dim = vec3f(textureDimensions(crashGrid));
  return textureSampleLevel(crashGrid, crashSampler, q / (dim * texel), 0.0);
}
fn carCrashBend(p: vec3f, n: vec3f, i: u32) -> DeformResult {
  let texel = cars[resolveCarIdx(i)].crashInfo.x;
  let here = carCrashAt(p, texel);
  let h = max(texel * 0.5, 0.5);
  let dx = (carCrashAt(p + vec3f(h, 0.0, 0.0), texel).xyz - carCrashAt(p - vec3f(h, 0.0, 0.0), texel).xyz) / (2.0 * h);
  let dy = (carCrashAt(p + vec3f(0.0, h, 0.0), texel).xyz - carCrashAt(p - vec3f(0.0, h, 0.0), texel).xyz) / (2.0 * h);
  let dz = (carCrashAt(p + vec3f(0.0, 0.0, h), texel).xyz - carCrashAt(p - vec3f(0.0, 0.0, h), texel).xyz) / (2.0 * h);
  let fx = vec3f(1.0, 0.0, 0.0) + dx;
  let fy = vec3f(0.0, 1.0, 0.0) + dy;
  let fz = vec3f(0.0, 0.0, 1.0) + dz;
  let cof = mat3x3f(cross(fy, fz), cross(fz, fx), cross(fx, fy));
  let raw = cof * n;
  let norm = select(n, normalize(raw), dot(raw, raw) > 1e-8);
  let strain = clamp(here.w, 0.0, 1.0);
  return DeformResult(p + here.xyz, norm, strain, strain);
}
`
/** Floats in one car's record (`CarRec`): matrices, lamps/occ, paint, finish, damage, boxOffset, 4 planes, occOrigin, crashInfo, surface (#1564) and strobe (#1972). */
export const CAR_REC_SURFACE_OFFSET = 76
export const CAR_REC_STROBE_OFFSET = 80
export const CAR_REC_WORDS = CAR_REC_STROBE_OFFSET + 4
export const CAR_REC_DAMAGE_OFFSET = 44
export const CAR_REC_BOX_OFFSET = 48
export const CAR_REC_PLANES_OFFSET = 52
export const CAR_REC_OCC_OFFSET = 68
export const CAR_REC_CRASH_OFFSET = 72

export const litWgsl = (instanced: boolean, preview = false) => /* wgsl */ `
const PI = 3.14159265;
const HUSK_MIN_ROUGH = ${HUSK_MIN_ROUGHNESS};
override ROLE_DEBUG: bool = false;
${TUBE_LIGHTS_STRUCT}
${TUBE_LIGHTS_EVAL_WGSL}
${WORKBENCH_KNOBS_STRUCT}
${VEHICLE_LAMP_GLOW_WGSL}
${HUSK_PBR_WGSL}
${CRASH_SHADING_WGSL}
${NORMAL_OCT_WGSL}

struct LitU {
  vp: mat4x4f,
  world: mat4x4f,
  prevVP: mat4x4f,
  prevWorld: mat4x4f,
  jitter: vec2f, albedoBias: f32, viewPad: f32,
  eye: vec4f,
  sun: vec4f,
  sunColour: vec4f,
  ambient: vec4f,
  clipState: vec4f,
  // x: 1 when the pack carries a tangent-space normal map and per-vertex frames and it is on (#947); y: green's sign;
  // z, w: the car's head lamps (0..2) and brake (0..1.5), as a piece's \`lamps\` says (#961; 0 where nothing drives them).
  material: vec4f,
}

@group(0) @binding(0) var<uniform> u: LitU;
@group(0) @binding(1) var albedoTex: texture_2d<f32>;
@group(0) @binding(2) var albedoSampler: sampler;
@group(0) @binding(3) var<uniform> tubeLights: TubeLights;
@group(0) @binding(4) var<uniform> knobs: WorkbenchKnobs;
// Tangent-space normal as octahedral (u, v) in rg16float (#976, page/normal-oct.ts), glTF convention (+Y image-up);
// a 1x1 (0, 0) texel, the flat normal, when the pack has none.
@group(0) @binding(5) var normalTex: texture_2d<f32>;
${instanced ? LIT_INSTANCED_WGSL : LIT_ONE_CAR_WGSL}

struct LitV {
  @builtin(position) position: vec4f,
  @location(0) world: vec3f,
  @location(1) worldNormal: vec3f,
  @location(2) uv: vec2f,
  @location(3) current: vec4f,
  @location(4) previous: vec4f,
  // x: wheel/cabin kind (0 paint, 1 wheel, 2 cabin, 3 glass, 4–6 upholstery), y: deform scuff (0..1), z: deform crease (0..1).
  @location(5) wheelScuff: vec3f,
  @location(6) worldT: vec3f,
  @location(7) worldB: vec3f,
  @location(8) worldN: vec3f,
  // This car's head lamps (0..2), brake (0..1.5) and red and blue strobes: flat, as they are read in the fragment stage.
  @location(9) @interpolate(flat) lamps: vec4f,
  // Local pack-space position (fine cells, y=0 tyre floor): drives chassis height AO and body-locked flake hash.
  @location(10) localPos: vec3f,
  // Per-instance paint tint (rgb linear colour, a weight; a=0 preserves baked livery) and finish override.
  @location(11) @interpolate(flat) paintTint: vec4f,
  @location(12) @interpolate(flat) paintFinish: vec4f,
  // Instance index (for carRefLum, carDamage, carPlane, carOccOrigin) — keeps inter-stage count <= 15 (< 16 limit).
  @location(13) @interpolate(flat) instIdx: u32,
  // Rest fine-cell coordinates (0..size*4): drives Cleave planes, coarse 10 cm occupancy, and damage noise.
  @location(14) restPos: vec3f,
}

fn litVertex(inst: u32, p: vec3f, n: vec3f, uv: vec2f, wheel: f32, t: vec3f, b: vec3f, fn_: vec3f) -> LitV {
  let boxOff = carBoxOffset(inst);
  let restP = p + boxOff.xyz;
  var pOut = p;
  var nOut = n;
  var tOut = t;
  var bOut = b;
  var fnOut = fn_;
  var scuff = 0.0;
  var crease = 0.0;
  if (carHasDeform(inst)) {
    let bent = carCrashBend(restP, n, inst);
    pOut = bent.pos - boxOff.xyz;
    nOut = bent.norm;
    scuff = bent.scuff;
    crease = bent.crease;
    // Transport tangent frame (T, B, N) to follow the deformed surface normal so normal-mapped dents light accurately (#1141).
    if (dot(fn_, fn_) > 1e-6) {
      let fnBent = fn_ + (nOut - n);
      let fnLen = length(fnBent);
      if (fnLen > 1e-5) {
        fnOut = fnBent / fnLen;
        let tProj = t - fnOut * dot(t, fnOut);
        let tLen = length(tProj);
        if (tLen > 1e-5) {
          tOut = tProj / tLen;
          let bSign = select(-1.0, 1.0, dot(cross(fnOut, tOut), b) >= 0.0);
          bOut = cross(fnOut, tOut) * bSign;
        }
      }
    }
  }
  let m = carWorld(inst);
  let world = m * vec4f(pOut, 1.0);
  let cur = u.vp * world;
  var prev = vec4f(0.0);
  if (u.eye.w > 0.5) {
    prev = u.prevVP * (carPrevWorld(inst) * vec4f(pOut, 1.0));
  }
  let clip = vec4f(cur.xy - u.jitter * cur.w, cur.zw);
  // The piece's world matrix is a rotation and translation (cells are cubes), so frame axes carry like directions.
  // Cloth and leather reuse the unused paint varying on cabin vertices.
  var tint = carPaint(inst);
  if (wheel > 3.5) {
    let trim = upholstery(carTrim(inst));
    let scale = select(select(0.42, 0.68, wheel > 5.5), 1.0, wheel < 4.5);
    tint = vec4f(trim.rgb * scale, trim.w);
  }
  return LitV(clip, world.xyz, (m * vec4f(nOut, 0.0)).xyz, uv, cur, prev, vec3f(wheel, scuff, crease),
    (m * vec4f(tOut, 0.0)).xyz, (m * vec4f(bOut, 0.0)).xyz, (m * vec4f(fnOut, 0.0)).xyz, carLamps(inst),
    pOut, tint, carFinish(inst), inst, restP);
}

@vertex fn vs(
  @builtin(instance_index) inst: u32,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) uv: vec2f,
  @location(3) wheel: f32,
) -> LitV {
  return litVertex(inst, p, n, uv, wheel, vec3f(0.0), vec3f(0.0), vec3f(0.0));
}

// Reduced copies (#947): T, B (image-up) and N per vertex, already carried into the posed frame by the pack.
@vertex fn vs_nm(
  @builtin(instance_index) inst: u32,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) uv: vec2f,
  @location(3) wheel: f32,
  @location(4) t: vec3f,
  @location(5) b: vec3f,
  @location(6) fn_: vec3f,
) -> LitV {
  return litVertex(inst, p, n, uv, wheel, t, b, fn_);
}

fn schlickF(c: f32, f0: vec3f) -> vec3f {
  let x = 1.0 - clamp(c, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (vec3f(1.0) - f0) * (x2 * x2 * x);
}

// Lagarde roughness-aware IBL Fresnel (matches march.ts:665): prevents rough matte trim from glowing at grazing angles.
fn schlickRoughF(c: f32, f0: vec3f, rough: f32) -> vec3f {
  let x = 1.0 - clamp(c, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (max(vec3f(1.0 - rough), f0) - f0) * (x2 * x2 * x);
}

fn ggxSpec(rough: f32, nv: f32, nl: f32, nh: f32) -> f32 {
  let a = rough * rough;
  let a2 = a * a;
  let nh2 = nh * nh;
  let d = (1.0 - nh2) + a2 * nh2;
  let gV = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gL = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return a2 / (PI * d * d) * 0.5 / max(gV + gL, 1e-5);
}

// The glass, lamp lenses and reflectors the car's mask map marks (#961, a hook: R glass, G head lamp, B tail lamp, A
// reflector; zero where there is no map): smooth and clear-coated, glass dark as the panes' tint.
const MASK_GLASS_TINT = vec3f(0.02, 0.025, 0.03);
// Dual-layer ruby-bezel + incandescent LED filament palette (#2096): calibrated to AgX/GT7 so brake = 1.5 stays deep saturated ruby (no pink-white washout).
const TAIL_RUBY_BEZEL_COL = vec3f(1.0, 0.002, 0.0005);
const TAIL_FILAMENT_CORE_COL = vec3f(1.0, 0.052, 0.0005);
const REVERSE_LAMP_COL = vec3f(0.96, 0.98, 1.04);
// A police car's warning lamps (#1972): the mask map marks them as head lamp and tail lamp at once. Only a car that has
// them (a strobe level other than 0) reads the mark so, and every other car keeps its lamps as they were.
const MASK_STROBE_GAIN = 9.0;
fn litStrobeGlow(lens: vec3f, levels: vec2f) -> vec3f {
  // The lens says which side of the bar it is on: blue lenses follow the blue pulse, red and amber ones the red.
  let level = max(select(levels.x, levels.y, lens.b > lens.r), 0.0);
  let pigment = lens / max(max(lens.r, max(lens.g, lens.b)), .02);
  return pigment * pigment * (level * MASK_STROBE_GAIN);
}
// Headlamps and police strobes; animated dual-layer ruby LED taillights and reverse lamps run in litTailOptics (#2096).
fn litLampGlow(mask: vec4f, lamps: vec4f, lens: vec3f) -> vec3f {
  if (max(mask.g, mask.b) < .01) { return vec3f(0.0); }
  if (any(lamps.zw != vec2f(0.0)) && min(mask.g, mask.b) > .22) {
    return litStrobeGlow(lens, lamps.zw) * smoothstep(.22, .85, min(mask.g, mask.b));
  }
  if (lamps.x <= .01) { return vec3f(0.0); }
  let head = max(lamps.x, 0.0);
  // The key covers a housing, including the dark projector. Use the photographed lens for transmission.
  // A bilinear sample spilling onto the body cannot light the bumper.
  let clear = min(lens.r, min(lens.g, lens.b));
  let beam = smoothstep(.22, .85, mask.g) * (.035 + .965 * smoothstep(.06, .72, clear));
  return headLampGlow(head) * beam;
}

// Dual-layer ruby-bezel + incandescent filament LED taillights, smooth brake-flash ramp, idle blade sheen, and pure-white reverse glow (#2096).
fn litTailOptics(in: LitV, mask: vec4f, lamps: vec4f, lens: vec3f, nv: f32) -> vec3f {
  if (mask.b < .01) { return vec3f(0.0); }
  if (any(lamps.zw != vec2f(0.0)) && min(mask.g, mask.b) > .22) { return vec3f(0.0); }
  let head = max(lamps.x, 0.0);
  let rawBrake = max(lamps.y, 0.0);
  let revAmt = clamp(carReverse(in.instIdx), 0.0, 1.5);
  let packedLamp = carLedPhase(in.instIdx);
  let hasAnim = packedLamp > 0.0;
  let brakeRamp = select(rawBrake, floor(packedLamp) * 0.001, hasAnim);
  let ledPhase = select(0.0, fract(packedLamp), hasAnim);
  if (max(head, max(rawBrake, max(brakeRamp, revAmt))) <= 0.01) { return vec3f(0.0); }

  let tailHousing = smoothstep(.22, .85, mask.b);
  let clear = min(lens.r, min(lens.g, lens.b));
  let red = max(lens.r - max(lens.g, lens.b), 0.0);
  let boxOff = carBoxOffset(in.instIdx);
  let halfW = select(36.0, boxOff.z, boxOff.z > 4.0);
  let latFrac = clamp(abs(in.localPos.z) / max(halfW, 1.0), 0.0, 1.0);

  var revMask = 0.0;
  var revGlow = vec3f(0.0);
  if (revAmt > 0.05) {
    let revClear = smoothstep(0.05, 0.28, clear) * (1.0 - smoothstep(0.04, 0.20, red));
    let innerStrip = smoothstep(0.76, 0.40, latFrac) * (1.0 - smoothstep(0.06, 0.24, clear));
    revMask = tailHousing * clamp(max(revClear, innerStrip * 0.72), 0.0, 1.0);
    let revCore = 0.72 + 0.28 * pow(clamp(nv, 0.0, 1.0), 1.2);
    revGlow = REVERSE_LAMP_COL * (revAmt * 5.2 * revCore * revMask);
  }

  let tailTrans = tailHousing * (.005 + .995 * smoothstep(.013, .32, red)) * (1.0 - revMask * 0.85);
  var tailCol = vec3f(0.0);
  if (tailTrans > 0.001 && max(head, max(rawBrake, brakeRamp)) > 0.01) {
    let effBrake = clamp(brakeRamp, 0.0, 1.5);
    let brakeEdge = clamp((rawBrake - brakeRamp) * 1.4, 0.0, 0.35);
    let brakeNorm = clamp(effBrake / 1.5, 0.0, 1.0);
    let bladeWave = 0.5 + 0.5 * cos(in.localPos.y * 1.45);
    let microTick = 0.86 + 0.14 * cos(in.localPos.z * 2.1);
    let bladeRib = smoothstep(0.32, 0.86, bladeWave) * microTick;
    let axial = pow(clamp(nv, 0.0, 1.0), 1.35);
    let lensHot = smoothstep(0.08, 0.42, red);
    let filamentCore = clamp(bladeRib * (0.45 + 0.55 * axial) * (0.55 + 0.45 * lensHot), 0.0, 1.0);
    let idleSheen = 1.0 + (0.065 * sin(ledPhase * 6.2831853 + in.localPos.z * 0.24) * min(head, 1.0) * (1.0 - brakeNorm));
    let bezelPower = max(min(head, 1.0) * 0.55 * idleSheen, effBrake * 1.15 + brakeEdge * 0.32);
    let corePower = max(min(head, 1.0) * 1.15 * idleSheen, effBrake * 1.95 + brakeEdge * 0.68);
    let bezelCol = TAIL_RUBY_BEZEL_COL * bezelPower;
    let coreCol = TAIL_FILAMENT_CORE_COL * corePower;
    tailCol = mix(bezelCol, coreCol, filamentCore * (0.42 + 0.40 * brakeNorm)) * tailTrans;
  }
  return tailCol + revGlow;
}

// Analytic near-field crimson own-body wrap bounce illuminating rear bumper valance, diffuser fins, plate recess and chrome exhaust bezels at night (#2096).
fn litTailOwnBounce(
  in: LitV,
  mask: vec4f,
  baseCol: vec3f,
  n: vec3f,
  v: vec3f,
  panelN: vec3f,
  model: mat4x4f,
  metal: f32,
  rough: f32,
  coat: f32,
  studio: f32,
  nightW: f32,
) -> vec3f {
  let gate = nightW * smoothstep(0.11, 0.45, studio);
  if (gate <= 0.01) { return vec3f(0.0); }
  let wheel = in.wheelScuff.x;
  if (wheel > 0.5 || mask.r > 0.45 || mask.b > 0.65) { return vec3f(0.0); }

  let head = max(in.lamps.x, 0.0);
  let rawBrake = max(in.lamps.y, 0.0);
  let revAmt = clamp(carReverse(in.instIdx), 0.0, 1.5);
  let packedLamp = carLedPhase(in.instIdx);
  let effBrake = select(rawBrake, floor(packedLamp) * 0.001, packedLamp > 0.0);
  let tailDrive = clamp(min(head, 1.0) * 0.36 + effBrake * 0.78, 0.0, 1.5);
  if (max(tailDrive, revAmt) <= 0.02) { return vec3f(0.0); }

  let boxOff = carBoxOffset(in.instIdx);
  let halfL = select(84.0, boxOff.x, boxOff.x > 10.0);
  let halfW = select(36.0, boxOff.z, boxOff.z > 4.0);
  let distFromRear = max(in.localPos.x + halfL, 0.0);
  let rearProx = 1.0 - smoothstep(4.0, 26.0, distFromRear);
  if (rearProx <= 0.001) { return vec3f(0.0); }

  let heightEnv = smoothstep(2.0, 9.0, in.localPos.y) * (1.0 - smoothstep(34.0, 48.0, in.localPos.y));
  let rearOnly = smoothstep(0.25, -0.12, panelN.x);
  let wrapFace = clamp(max(-panelN.x, 0.0) * 0.85 + max(panelN.y, 0.0) * 0.62 + abs(panelN.z) * 0.28, 0.0, 1.0);
  let bodyMask = (1.0 - smoothstep(0.20, 0.65, mask.b)) * (1.0 - mask.r);
  let latFrac = clamp(abs(in.localPos.z) / max(halfW, 1.0), 0.0, 1.0);
  let latProfile = 0.58 + 0.42 * smoothstep(0.18, 0.85, latFrac);
  let weight = gate * rearProx * heightEnv * rearOnly * wrapFace * bodyMask * latProfile;
  if (weight <= 0.001) { return vec3f(0.0); }

  let localBounceL = normalize(vec3f(-0.32, 0.86, select(-0.26, 0.26, in.localPos.z < 0.0)));
  let worldBounceRaw = (model * vec4f(localBounceL, 0.0)).xyz;
  let worldBounceL = worldBounceRaw * inverseSqrt(max(dot(worldBounceRaw, worldBounceRaw), 1e-8));
  let hBounceRaw = v + worldBounceL;
  let hBounce = hBounceRaw * inverseSqrt(max(dot(hBounceRaw, hBounceRaw), 1e-8));
  let nhB = clamp(dot(n, hBounce), 0.0, 1.0);
  let nvB = clamp(dot(n, v), 0.001, 1.0);
  let nlB = clamp(dot(n, worldBounceL) * 0.5 + 0.5, 0.0, 1.0);
  let specR = clamp(mix(rough, 0.24, max(coat, metal)), 0.16, 0.72);
  let specPow = exp2(mix(6.0, 2.2, specR));
  let specLobe = pow(nhB, specPow) * (0.25 + 0.75 * nlB);
  let chromeRim = metal * (1.0 - smoothstep(22.0, 32.0, in.localPos.y)) * 0.65;
  let coatRim = coat * (0.12 + 0.48 * pow(1.0 - nvB, 2.0));
  let crimsonCol = vec3f(1.0, 0.025, 0.008);
  let diffTerm = baseCol * (1.0 - metal) * (0.34 * tailDrive);
  let specTerm = mix(vec3f(1.0), baseCol, metal) * (specLobe * (coatRim + chromeRim) * 0.45 * tailDrive);
  var bounce = crimsonCol * (diffTerm + specTerm) * weight;

  if (revAmt > 0.05) {
    let centerWrap = 1.0 - smoothstep(0.35, 0.85, latFrac);
    let revWeight = weight * centerWrap * revAmt * 0.18;
    bounce += REVERSE_LAMP_COL * (baseCol * (1.0 - metal) * 0.55 + vec3f(specLobe * (coatRim + chromeRim) * 0.4)) * revWeight;
  }
  return bounce;
}

// Shared base albedo resolution for both litShade and fs_aux so TAA demodulation matches lit shading on
// painted panels, wheels, cabin, and masked glass identically.
fn litBaseAlbedo(in: LitV, mask: vec4f, mat: vec4f) -> vec3f {
  let smooth_ = max(mask.r, max(max(mask.g, mask.b), mask.a));
  let wheel = in.wheelScuff.x;
  let isWheel = wheel > 0.5 && wheel < 1.5;
  let isCabin = wheel > 1.5;
  let paintMask = select(litPaintMask(mat.r, smooth_), 0.0, isWheel || isCabin);
  let rawAlbedo = textureSampleBias(albedoTex, albedoSampler, in.uv, u.albedoBias).rgb;
  if (wheel > 3.5 && in.paintTint.w > 0.0) { return in.paintTint.rgb; }
  let tinted = huskPaintTintAt(rawAlbedo, litPaintCoverage(paintMask), in.paintTint, carRefLum(in.instIdx));
  return mix(tinted, MASK_GLASS_TINT, mask.r);
}

fn litShade(in: LitV, front: bool, rimStatus: u32) -> vec3f {
  let mask = litMask(in.uv);
  let mat = litMaterial(in.uv);
  let localFw = max(length(dpdx(in.restPos)),length(dpdy(in.restPos)));
  let smooth_ = max(mask.r, max(max(mask.g, mask.b), mask.a));
  // The vertex's ninth float: 1 an ORC1 wheel; 2 a multi-part pack's cabin (#961: its own colour, rougher, no coat).
  let wheel = in.wheelScuff.x;
  let isWheel = wheel > 0.5 && wheel < 1.5;
  let isCabin = wheel > 1.5;
  let paintMask = select(litPaintMask(mat.r, smooth_), 0.0, isWheel || isCabin);
  ${preview ? `let surface = workbenchSurface(in, mask, mat);
  var baseCol0 = surface.albedo;` : 'var baseCol0 = litBaseAlbedo(in, mask, mat);'}
  // Every layer below (diffuse, base specular, coat, softboxes, tubes) reads this one normal, so with a normal map the
  // coat follows the baked surface rather than the low mesh's triangle-sized kinks.
  // Average the subpixel normal field under the clear lacquer. Trim, glass and lamp optics retain their own detail.
  let tn = nrmOctFiltered(normalTex, in.uv, paintMask * mat.a * 0.85) * vec3f(1.0, u.material.y, 1.0);
  if (ROLE_DEBUG) {
    var roleCol = vec3f(0.23, 0.37, 0.71);
    if (mat.b >= 0.5) { roleCol = vec3f(0.54, 0.57, 0.65); }
    if (paintMask >= 0.5) { roleCol = vec3f(0.85, 0.21, 0.24); }
    if (isWheel) { roleCol = vec3f(0.34, 0.32, 0.30); }
    if (isCabin) { roleCol = vec3f(0.38, 0.24, 0.16); }
    if (max(mask.g, max(mask.b, mask.a)) > 0.2) { roleCol = vec3f(1.0, 0.67, 0.13); }
    if (mask.r >= 0.5) { roleCol = vec3f(0.08, 0.65, 0.76); }
    return roleCol;
  }
  let mapped = tn.x * in.worldT + tn.y * in.worldB + tn.z * in.worldN;
  let useMap = u.material.x > 0.5 && dot(mapped, mapped) > 1e-12;
  let nSrc = select(in.worldNormal, mapped, useMap);
  let nLen = length(nSrc);
  let nRaw = select(vec3f(0.0, 1.0, 0.0), nSrc / max(nLen, 1e-6), nLen > 1e-6);
  var n = nRaw * select(-1.0, 1.0, front);
  // Integrate the reflected strip over a pixel on curved lacquer. Measure before rain, damage
  // and detail branches so the derivatives have uniform control flow. Keep glass and trim sharp.
  let dxN = dpdx(n);
  let dyN = dpdy(n);
  let coatVariance = min(0.0012, (dot(dxN, dxN) + dot(dyN, dyN)) / 12.0);
  let v = normalize(u.eye.xyz - in.world);
  let l = u.sun.xyz;
  // The world's shadow on this point (a hook: the source view has no world, the street's mesh car reads the sun's maps).
  let sunSeen = litSunSeen(in.world, normalize(in.worldNormal) * select(-1.0, 1.0, front));

  // Per-pixel PBR material (litMaterial: R paintMask, G rough, B metal, A coat) + optional per-instance finish override.
  let finishOn = in.paintFinish.w > 0.5 && paintMask > 0.5;
  let rawRough = select(${preview ? 'surface.roughness' : 'mat.g'}, in.paintFinish.x, finishOn);
  let rawMetal = select(mat.b, in.paintFinish.y, finishOn);
  let rawCoat = select(mat.a, in.paintFinish.z, finishOn);
  let pearl = finishOn && in.paintFinish.w >= 3.0;
  let flakeGain = select(0.0, clamp(in.paintFinish.w - select(1.0,3.0,pearl), 0.0, 1.0), finishOn);
  let motion = carSurface(in.instIdx);
  let model = carWorld(in.instIdx);
  let panelN = (vec4f(nRaw,0) * model).xyz;
  let panel = panelUV(in.restPos, panelN);

  var rough = mix(select(select(clamp(rawRough * knobs.paint0.x + knobs.paint0.y, HUSK_MIN_ROUGH, 0.98), 0.92, isWheel), 0.62, isCabin), 0.05, smooth_);
  if (wheel > 3.5 && in.paintTint.w > 0.0) { rough = in.paintTint.w; }
  var metal = select(clamp(rawMetal * knobs.paint1.x, 0.0, 1.0) * (1.0 - smooth_), 0.0, isWheel || isCabin);
  var coat = mix(select(clamp(rawCoat * knobs.paint0.z, 0.0, 1.0), 0.0, isWheel || isCabin), 1.0, smooth_);
  let coatR = mix(clamp(select(u.clipState.w, knobs.paint0.w, knobs.paint0.w >= 0.0), HUSK_MIN_ROUGH, 0.98), HUSK_MIN_ROUGH, smooth_);
  let dielectricCoat = vec3f(0.04);

  // Unified HSK1 crash damage shading (#1141, #1146): scuff/crease primer & bare steel, glass cracks, charring,
  // dark primed steel interior backfaces on opened shells, and distance-driven torn-metal/charred carved rims.
  let dmg = carDamage(in.instIdx);
  let scuffAmt = max(in.wheelScuff.y, dmg.y * 0.35);
  let creaseAmt = in.wheelScuff.z;
  let openedBack = !front && !isCabin && !isWheel && mask.r < 0.5 && (carHasOcc(in.instIdx) > 0.5 || dmg.w > 0.5);
  if (openedBack) {
    let grain = deformNoise(in.restPos * 0.45);
    baseCol0 = mix(vec3f(0.075, 0.078, 0.084), vec3f(0.105, 0.108, 0.115), grain);
    rough = 0.64;
    metal = 0.32;
    coat = 0.0;
  } else if ((scuffAmt > 0.02 || creaseAmt > 0.02) && paintMask > 0.1) {
    let dp = deformPaintSeen(baseCol0, scuffAmt, creaseAmt, in.restPos * 0.12, carCrashDetail(in.instIdx));
    baseCol0 = mix(baseCol0, dp.albedo, paintMask);
    rough = clamp(rough + dp.roughBoost * paintMask, HUSK_MIN_ROUGH, 0.98);
    coat *= mix(1.0, dp.clearcoatKeep, paintMask);
  }
  if (front && localFw < .5 && (paintMask > .5 || mask.r > .5)) {
    var slope = lacquerSlope(panel,localFw) * paintMask * coat * 0.16;
    if (motion.w > .001) { slope += rainSlope(panel,localFw,motion.y,motion.w); }
    n = panelTilt(n,panelN,model,slope);
  }
  if (front && motion.z > .001 && paintMask > .5) {
    let dirt = roadDirt(in.restPos,carBoxOffset(in.instIdx).xyz*2.0,motion.z);
    baseCol0 = mix(baseCol0,vec3f(.12,.092,.062),dirt);
    rough = mix(rough,.86,dirt);
    coat *= 1.0 - dirt;
  }
  // Pack coordinates run from the rear toward +X. Restrict heat tint to low, unpainted metal.
  if (motion.x > .001 && metal > .5 && paintMask < .1 && smooth_ < .1 && in.restPos.y < 20.0) {
    let rear = in.restPos.x / max(2.0 * carBoxOffset(in.instIdx).x,1.0);
    if (rear < .085) { baseCol0 *= fn_temper(motion.x * (1.0 - 5.0 * rear)); }
  }
  if (mask.r > 0.5 && dmg.z > 0.01) {
    let crack = deformGlass(dmg.z, max(scuffAmt, dmg.z), in.restPos * 0.25);
    n = panelTilt(n,panelN,model,fractureSlope(panel,crack));
    baseCol0 = mix(baseCol0, vec3f(0.78, 0.82, 0.86), crack * 0.85);
    rough = clamp(rough + crack * 0.52, HUSK_MIN_ROUGH, 0.92);
    coat *= (1.0 - crack * 0.75);
  }
  if (dmg.x > 0.01) {
    let sootN = deformNoise(in.restPos * 0.18);
    let sootCol = mix(vec3f(0.028, 0.030, 0.034), vec3f(0.095, 0.098, 0.105), sootN);
    baseCol0 = mix(baseCol0, sootCol, dmg.x);
    rough = mix(rough, 0.86, dmg.x);
    metal = mix(metal, 0.18, dmg.x);
    coat *= (1.0 - dmg.x);
  }
  var rimAo = 1.0;
  if ((rimStatus & 2u) != 0u && mask.r < 0.5) {
    let restN = normalize((vec4f(in.worldNormal, 0.0) * carWorld(in.instIdx)).xyz);
    let rim = litOccRimDist(in.restPos, restN, in.instIdx, rimStatus);
    let dRaw = rim.w;
    if (dRaw < 0.995) {
      let nCoarse = deformNoise(in.restPos * 0.72);
      let nFine = deformNoise(in.restPos * 2.15 + vec3f(7.3, 3.1, 11.7));
      let ripNoise = ((nCoarse - 0.5) * 0.16 + (nFine - 0.5) * 0.08) * smoothstep(0.96, 0.15, dRaw);
      let d = max(dRaw + ripNoise, 0.0);
      let lipW = 1.0 - smoothstep(0.05, 0.20, d);
      let charW = (1.0 - smoothstep(0.24, 0.74, d)) * (0.84 + 0.16 * nCoarse);
      let haloW = (1.0 - smoothstep(0.45, 0.98, d)) * (0.55 + 0.45 * nCoarse);
      let coatKill = clamp(max(max(lipW, charW), haloW * 0.75), 0.0, 1.0);
      let soot = mix(vec3f(0.032, 0.034, 0.038), vec3f(0.115, 0.120, 0.130), nCoarse * 0.65 + nFine * 0.35);
      let lipCol = mix(vec3f(0.30, 0.32, 0.35), vec3f(0.50, 0.53, 0.57), nFine);
      baseCol0 = mix(baseCol0, soot, clamp(charW + haloW * 0.32, 0.0, 1.0));
      baseCol0 = peeledEdge(baseCol0,lipCol,d,lipW);
      rough = mix(mix(rough, mix(0.76, 0.90, 1.0 - nCoarse), clamp(charW + haloW * 0.40, 0.0, 1.0)), mix(0.36, 0.50, nCoarse), lipW);
      metal = mix(mix(metal, mix(0.18, 0.44, nFine), charW), 0.82, lipW);
      coat *= (1.0 - coatKill);
      rimAo = 1.0 - 0.36 * charW - 0.10 * haloW;
      if (lipW > 0.01) {
        let holeWorldRaw = (carWorld(in.instIdx) * vec4f(rim.xyz, 0.0)).xyz;
        let holeTan = holeWorldRaw - n * dot(holeWorldRaw, n);
        let hLen = length(holeTan);
        if (hLen > 1e-4) {
          n = normalize(n + (holeTan / hLen) * (lipW * 0.68 * (0.75 + 0.5 * nFine)));
        }
      }
    }
  }
  let h0 = v + l;
  let h = h0 * inverseSqrt(max(dot(h0, h0), 1e-12));
  let nl = max(dot(n, l), 0.0);
  let nv = max(dot(n, v), 0.001);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = max(dot(v, h), 0.0);

  // Calibrated automotive metallic view-angle flop + true metallic Fresnel F0 = mix(0.04, baseCol, metal).
  var baseCol = huskMetallicFlop(baseCol0, nv, metal, ${preview ? 'select(paintMask, 0.0, surface.recoloured)' : 'paintMask'}, flakeGain);
  if (pearl && !openedBack${preview ? ' && !surface.recoloured' : ''}) { baseCol = fn_pearl(baseCol,min(nv,1.0),coat); }
  // The headlamp projector changes with view angle. Add it to the finish
  // only, so lamp transmission reads the lens pigment through wear and soot.
  if (mask.g > .01 && localFw < 2.0) {
    let ray = (vec4f(v,0) * model).zy / max(length(model[0].xyz) * abs(dot(n,v)),.08);
    let reflector = lampReturn(panel * .28,ray,localFw * .28);
    baseCol += reflector * coat * mask.g * vec3f(.24,.26,.28);
  }
  let f0 = mix(dielectricCoat, baseCol, metal);

  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.90;
  let anchorP = in.world;
  let solar = u.sunColour.rgb * u.sun.w * knobs.lighting0.y * PI;
  let sunIrrad = solar * studio * sunSeen;
  let reflectionDir = reflect(-v, n);

  let coatV = schlickF(nv, dielectricCoat).r * coat;
  let exitT = 1.0 - coatV;
  let entryTDiff = 1.0 - coat * schlickF(0.7, dielectricCoat).r;
  let coatTransSpec = exitT * exitT;
  let coatTransDiff = exitT * entryTDiff;
  let baseF = schlickRoughF(nv, f0, rough);

  var directDiff = vec3f(0.0);
  var directBaseSpec = vec3f(0.0);
  var directCoat = vec3f(0.0);
  if (nl > 0.0 && any(sunIrrad > vec3f(0.0))) {
    let sunF = schlickF(vh, f0);
    let tDir = (1.0 - coat * schlickF(nv, dielectricCoat).r) * (1.0 - coat * schlickF(nl, dielectricCoat).r);
    let baseGgx = ggxSpec(rough, nv, nl, nh);
    let coatGgx = ggxSpec(coatR, nv, nl, nh);
    directDiff = tDir * (1.0 - sunF) * (1.0 - metal) * baseCol * (nl / PI) * sunIrrad;
    let flakeGlint = flakeSun(panel,localFw,nh,max(metal*.55,flakeGain) * step(.5,paintMask) * coat);
    directBaseSpec = tDir * (sunF * baseGgx + mix(baseCol,vec3f(1.0),.48) * flakeGlint) * nl * sunIrrad;
    directCoat = coat * schlickF(vh, dielectricCoat) * coatGgx * nl * sunIrrad;
  }

  // The light from all about (a hook: the source view has the overlay's flat ambient, the street's mesh car the world's).
  let amb = litAmbient(n, v, nl * sunSeen, l, u.ambient.rgb) * knobs.lighting0.z * studio;
  let reflectGain = knobs.paint1.y;
  let environmentGain = knobs.lamps0.w;
  var fill = amb;
  var sky = amb * environmentGain * studio;
  var skyCoat = amb * environmentGain * studio;
  if (tubeLights.header.w > 1.2) {
    sky = evalZebraDome(reflectionDir, rough * rough) * environmentGain;
    skyCoat = evalZebraDome(reflectionDir, coatR * coatR) * environmentGain;
  } else if (tubeLights.header.y > 0.15) {
    let sbGain = environmentGain * knobs.lighting0.w;
    // Bare metal has no diffuse lobe. Include the room bounce between the bright panels.
    sky += (evalStudioSoftboxes(anchorP, reflectionDir, rough) + vec3f(0.085 * metal * (1.0 - paintMask))) * sbGain;
    skyCoat += evalStudioSoftboxes(anchorP, reflectionDir, coatR) * sbGain;
  } else if (studio > 0.11) {
    // Street / outdoor environment hook: real envProbeTex cubemap + sky SH irradiance + chassis/specular AO.
    let envHit = litEnv(n, v, reflectionDir, l, solar, amb, rough, coatR, in.localPos.y);
    fill = envHit.fill;
    sky = envHit.skyBase * envHit.specAO * environmentGain * studio;
    skyCoat = envHit.skyCoat * envHit.coatAO * environmentGain * studio;
  }

  let nightW = litNightWeight();
  if (studio > 0.11 && nightW > 0.001) {
    // Deepen painted dark-core lacquer at night while keeping clearcoat reflections crisp and daytime unchanged (#2096).
    fill *= mix(1.0, 1.0 - 0.18 * paintMask * coat, nightW);
  }
  let exposure = u.ambient.w * knobs.lighting0.x;
  let diffuse = (directDiff + baseCol * (1.0 - metal) * fill * rimAo * (1.0 - baseF) * coatTransDiff) * exposure;
  var env = (directBaseSpec + sky * rimAo * baseF * coatTransSpec) * reflectGain * exposure;
  env += evalTubeLights(anchorP, n, -v, baseCol, rough, metal, 0.0, 0.0)
    * coatTransDiff * knobs.lighting0.w * 0.32 * exposure;
  var coatTerm = vec3f(0.0);
  if (coat > 0.001) {
    let width = sqrt(0.013 * 0.013 + paintMask * (coatVariance + 0.00021));
    let studioCoat = evalTubeReflection(anchorP, n, -v, coatV * sqrt(0.013 / width), width) * knobs.lighting0.w;
    coatTerm = (directCoat + skyCoat * coatV + studioCoat) * reflectGain * exposure;
  }
  // Retro-reflection on mask.a reflectors under nearby headlights / view-aligned lights.
  let retroLit = litRetro(anchorP, n, -v, baseCol0, mask.a) * exposure;
  // Analytic near-field crimson own-body wrap bounce from active tail/brake/reverse lamps onto rear valance, diffuser, plate recess & chrome bezels (#2096).
  env += litTailOwnBounce(in, mask, baseCol, n, v, panelN, model, metal, rough, coat, studio, nightW) * exposure;
  // Dual-layer animated ruby LED taillights & pure-white reverse lamp glow (#2096).
  let tailOptics = litTailOptics(in, mask, in.lamps, baseCol0, nv) * exposure;
  // The world's local lights (street lamps, shop fronts, other cars' lamps): scale diffuse albedo by (1 - metal)
  // so metallic paint and bare chrome do not receive bogus Lambertian diffuse while keeping clearcoat/specular glints.
  let localLit = litLocal(anchorP, n, -v, baseCol * (1.0 - metal), rough, coat) * exposure + tailOptics;
  return diffuse + coatTerm + env + localLit + retroLit + litLampGlow(mask, in.lamps, baseCol0) * exposure;
}

fn litMotion(in: LitV) -> vec2f {
  if (u.eye.w < 0.5 || min(in.previous.w, in.current.w) <= 0.0001) { return vec2f(0.0); }
  return (in.previous.xy / in.previous.w - in.current.xy / in.current.w) * vec2f(0.5, -0.5);
}

struct LitVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

fn litCarveStatus(in: LitV) -> u32 {
  if (in.world.y < u.clipState.x) { return 0u; }
  let pc = i32(carDamage(in.instIdx).w + 0.5);
  for (var k = 0; k < pc; k++) {
    if (dot(carPlane(in.instIdx, k), vec4f(in.restPos, 1.0)) < -0.0001) { return 0u; }
  }
  // Transform world normal back to pack/rest space (transpose of uniform-scaled rotation matrix) before nudging rest coords.
  let restN = normalize((vec4f(in.worldNormal, 0.0) * carWorld(in.instIdx)).xyz);
  return litOccStatus(in.restPos, restN, in.instIdx);
}

// #1141: Early-Z-preserving entry points for intact & crumpled HSK1 cars (zero discard, zero 3D occupancy fetch).
@fragment fn fs_lit_solid(in: LitV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return vec4f(litShade(in, front, 0u), 1.0);
}

@fragment fn fs_lit_vel_solid(in: LitV, @builtin(front_facing) front: bool) -> LitVelOut {
  return LitVelOut(vec4f(litShade(in, front, 0u), 1.0), litMotion(in));
}

// Carved/cleaved/reflected entry points with clip plane, analytic Cleave planes, coarse 10 cm occupancy culling, and camera-near dither fade.
@fragment fn fs_lit(in: LitV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let status = litCarveStatus(in);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - u.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  return vec4f(litShade(in, front, status), 1.0);
}

@fragment fn fs_lit_vel(in: LitV, @builtin(front_facing) front: bool) -> LitVelOut {
  let status = litCarveStatus(in);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - u.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  return LitVelOut(vec4f(litShade(in, front, status), 1.0), litMotion(in));
}

fn litCarvedRimAlbedo(in: LitV, baseCol: vec3f, rimStatus: u32, isGlass: bool) -> vec3f {
  if ((rimStatus & 2u) == 0u || isGlass) { return baseCol; }
  let restN = normalize((vec4f(in.worldNormal, 0.0) * carWorld(in.instIdx)).xyz);
  let rim = litOccRimDist(in.restPos, restN, in.instIdx, rimStatus);
  let dRaw = rim.w;
  if (dRaw >= 0.995) { return baseCol; }
  let nCoarse = deformNoise(in.restPos * 0.72);
  let nFine = deformNoise(in.restPos * 2.15 + vec3f(7.3, 3.1, 11.7));
  let ripNoise = ((nCoarse - 0.5) * 0.16 + (nFine - 0.5) * 0.08) * smoothstep(0.96, 0.15, dRaw);
  let d = max(dRaw + ripNoise, 0.0);
  let lipW = 1.0 - smoothstep(0.05, 0.20, d);
  let charW = (1.0 - smoothstep(0.24, 0.74, d)) * (0.84 + 0.16 * nCoarse);
  let haloW = (1.0 - smoothstep(0.45, 0.98, d)) * (0.55 + 0.45 * nCoarse);
  let soot = mix(vec3f(0.032, 0.034, 0.038), vec3f(0.115, 0.120, 0.130), nCoarse * 0.65 + nFine * 0.35);
  let lipCol = mix(vec3f(0.30, 0.32, 0.35), vec3f(0.50, 0.53, 0.57), nFine);
  var col = mix(baseCol, soot, clamp(charW + haloW * 0.32, 0.0, 1.0));
  col = peeledEdge(col,lipCol,d,lipW);
  return col;
}

@fragment fn fs_aux(in: LitV) -> @location(0) vec4f {
  let albedo = ${preview ? 'workbenchSurface(in, litMask(in.uv), litMaterial(in.uv)).albedo' : 'litBaseAlbedo(in, litMask(in.uv), litMaterial(in.uv))'};
  return vec4f(clamp(albedo, vec3f(0.25), vec3f(1.0)), 0.0);
}

@fragment fn fs_aux_carved(in: LitV) -> @location(0) vec4f {
  let status = litCarveStatus(in);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - u.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  let mask = litMask(in.uv);
  let baseAlbedo = litBaseAlbedo(in, mask, litMaterial(in.uv));
  let albedo = litCarvedRimAlbedo(in, baseAlbedo, status, mask.r >= 0.5);
  return vec4f(clamp(albedo, vec3f(0.25), vec3f(1.0)), 0.0);
}
`
export const LIT_WGSL = litWgsl(false)
/** The same shader reading each car from the storage buffer (husk-street.ts, husk-view.ts). */
export const LIT_INSTANCED_SHADER_WGSL = litWgsl(true)

const litVpViewScratch = new Float32Array(16)
const litVpProjScratch = new Float32Array(16)
export function writeLitViewProj(out: Float32Array, eye: readonly [number, number, number], c: View, aspect: number, near: number, _far: number): Float32Array {
  const f = 1 / c.tanHalf
  const bx = -c.forward[0], by = -c.forward[1], bz = -c.forward[2]
  const rx = c.right[0], ry = c.right[1], rz = c.right[2]
  const ux = c.up[0], uy = c.up[1], uz = c.up[2]
  const ex = eye[0], ey = eye[1], ez = eye[2]
  litVpViewScratch[0] = rx; litVpViewScratch[1] = ux; litVpViewScratch[2] = bx; litVpViewScratch[3] = 0
  litVpViewScratch[4] = ry; litVpViewScratch[5] = uy; litVpViewScratch[6] = by; litVpViewScratch[7] = 0
  litVpViewScratch[8] = rz; litVpViewScratch[9] = uz; litVpViewScratch[10] = bz; litVpViewScratch[11] = 0
  litVpViewScratch[12] = -(rx * ex + ry * ey + rz * ez)
  litVpViewScratch[13] = -(ux * ex + uy * ey + uz * ez)
  litVpViewScratch[14] = -(bx * ex + by * ey + bz * ez)
  litVpViewScratch[15] = 1
  litVpProjScratch[0] = f / aspect; litVpProjScratch[1] = 0; litVpProjScratch[2] = 0; litVpProjScratch[3] = 0
  litVpProjScratch[4] = 0; litVpProjScratch[5] = f; litVpProjScratch[6] = 0; litVpProjScratch[7] = 0
  litVpProjScratch[8] = 0; litVpProjScratch[9] = 0; litVpProjScratch[10] = 0; litVpProjScratch[11] = -1
  litVpProjScratch[12] = 0; litVpProjScratch[13] = 0; litVpProjScratch[14] = near; litVpProjScratch[15] = 0
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += litVpProjScratch[k * 4 + row] * litVpViewScratch[col * 4 + k]
      out[col * 4 + row] = sum
    }
  }
  return out
}

function writePieceWorldMat(out: Float32Array, piece: Piece, ox: number, oy: number, oz: number): Float32Array {
  const [x, y, z, w] = piece.rot
  const s = piece.cell
  const ax = (1 - 2 * (y * y + z * z)) * s, ay = 2 * (x * y + w * z) * s, az = 2 * (x * z - w * y) * s
  const bx = 2 * (x * y - w * z) * s, by = (1 - 2 * (x * x + z * z)) * s, bz = 2 * (y * z + w * x) * s
  const cx = 2 * (x * z + w * y) * s, cy = 2 * (y * z - w * x) * s, cz = (1 - 2 * (x * x + y * y)) * s
  const crop = piece.texOffset
  const tx = piece.born.com[0] + (crop ? crop[0] : 0)
  const ty = piece.born.com[1] + (crop ? crop[1] : 0)
  const tz = piece.born.com[2] + (crop ? crop[2] : 0)
  out[0] = ax; out[1] = ay; out[2] = az; out[3] = 0
  out[4] = bx; out[5] = by; out[6] = bz; out[7] = 0
  out[8] = cx; out[9] = cy; out[10] = cz; out[11] = 0
  out[12] = piece.pos[0] - ox - (ax * tx + bx * ty + cx * tz)
  out[13] = piece.pos[1] - oy - (ay * tx + by * ty + cy * tz)
  out[14] = piece.pos[2] - oz - (az * tx + bz * ty + cz * tz)
  out[15] = 1
  return out
}

const HALF = (() => {
  const t = new Float32Array(65536)
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023
    t[h] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)
  }
  return t
})()
const SRGB = (() => {
  const t = new Uint8Array(4096)
  for (let i = 0; i < 4096; i++) {
    const c = i / 4095
    t[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
  }
  return t
})()
const toSrgb8 = (linear: number) => SRGB[Math.max(0, Math.min(4095, Math.round(linear * 4095)))]
const toSnorm8 = (x: number) => Math.max(-127, Math.min(127, Math.round(x * 127)))

export function readContainer(buf: ArrayBuffer, magic: string) {
  const bytes = new Uint8Array(buf)
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== magic) throw new Error(`not an ${magic} container`)
  const headLen = new DataView(buf).getUint32(4, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLen))) as { sections: Record<string, [number, number]> } & Record<string, unknown>
  const section = (name: string) => {
    const s = header.sections[name]
    if (!s) throw new Error(`${magic} has no ${name} section`)
    return new Uint8Array(buf, 8 + headLen + s[0], s[1])
  }
  return { header, section }
}

function writeContainer(magic: string, header: Record<string, unknown>, sections: Record<string, ArrayBufferView>): Uint8Array<ArrayBuffer> {
  let at = 0
  const placed: Record<string, [number, number]> = {}
  for (const [name, view] of Object.entries(sections)) { placed[name] = [at, view.byteLength]; at += Math.ceil(view.byteLength / 4) * 4 }
  const json = new TextEncoder().encode(JSON.stringify({ ...header, sections: placed }))
  const headLen = Math.ceil(json.length / 4) * 4
  const out = new Uint8Array(8 + headLen + at)
  out.set(new TextEncoder().encode(magic), 0)
  new DataView(out.buffer).setUint32(4, headLen, true)
  out.set(json, 8)
  out.fill(0x20, 8 + json.length, 8 + headLen)
  for (const [name, view] of Object.entries(sections)) out.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), 8 + headLen + placed[name][0])
  return out
}

interface Loaded {
  vertex: GPUBuffer
  index: GPUBuffer
  indexCount: number
  texture: GPUTexture
  textureView: GPUTextureView
  /** T, B, N per vertex (9 floats) and the tangent-space normal map, for a reduced copy (#947); null for the source. */
  frame: GPUBuffer | null
  normalTexture: GPUTexture | null
  normalView: GPUTextureView
  bind: GPUBindGroup
  uniform: GPUBuffer
  /** The pack's header says it holds no wheel triangles (a reduced copy is the body only). */
  bodyOnly: boolean
}

interface LitSlot {
  uniform: GPUBuffer
  group: GPUBindGroup | null
  textureView: GPUTextureView | null
  tubeLights: GPUBuffer | null
  knobs: GPUBuffer | null
}

interface LitGpu {
  bindLayout: GPUBindGroupLayout
  pipelineLayout: GPUPipelineLayout
  module: GPUShaderModule
  vertexState: GPUVertexState
  vertexStateNm: GPUVertexState
  pipelines: Map<string, GPURenderPipeline>
  auxPipeline: GPURenderPipeline
  slots: readonly [LitSlot, LitSlot]
}

export function createDiffOracle(host: OracleHost): DiffOracle {
  const { device } = host
  let loaded: Loaded | null = null
  const rawModule = device.createShaderModule({ label: 'oracle-raw', code: RAW_WGSL })
  const rawPipeline = createRenderPipeline(device, {
    label: 'oracle-raw', layout: 'auto',
    vertex: { module: rawModule, entryPoint: 'vs', buffers: [{ arrayStride: VERTEX_FLOATS * 4, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' }, { shaderLocation: 3, offset: 32, format: 'float32' },
    ] }] },
    fragment: { module: rawModule, entryPoint: 'fs', targets: [{ format: COLOUR }, { format: COLOUR }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  }, { warmPhase: 'studio', allowSync: true })
  const resolveModule = device.createShaderModule({ label: 'oracle-depth-resolve', code: RESOLVE_WGSL })
  const resolvePipeline = createRenderPipeline(device, {
    label: 'oracle-depth-resolve', layout: 'auto',
    vertex: { module: resolveModule, entryPoint: 'vs' },
    fragment: { module: resolveModule, entryPoint: 'fs', targets: [{ format: 'r32float' }] },
    primitive: { topology: 'triangle-list' },
  }, { warmPhase: 'studio', allowSync: true })
  const tagModule = device.createShaderModule({ label: 'oracle-tags', code: TAG_WGSL })
  const tagPipeline = createRenderPipeline(device, {
    label: 'oracle-tags', layout: 'auto',
    vertex: { module: tagModule, entryPoint: 'vs', buffers: [{ arrayStride: 20, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float16x4' }, { shaderLocation: 1, offset: 16, format: 'uint8x4' },
    ] }] },
    fragment: { module: tagModule, entryPoint: 'fs', targets: [{ format: 'rgba8uint' }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  }, { warmPhase: 'studio', allowSync: true })
  let tagMesh: { url: string; vertex: GPUBuffer; index: GPUBuffer; count: number } | null = null
  async function heroTagMesh(url: string) {
    if (tagMesh?.url === url) return tagMesh
    const res = await fetch(url)
    if (!res.ok) throw new Error(`hero mesh fetch failed (${res.status}): ${url}`)
    const buf = await res.arrayBuffer(), word = (at: number) => new DataView(buf).getUint32(at, true)
    if (word(0) !== 0x31534d48) throw new Error(`not an HMS1 payload: ${url}`)
    const vertexCount = word(8), indexCount = word(12), rangeCount = word(16)
    const vertexOffset = 32 + rangeCount * 16, indexOffset = vertexOffset + vertexCount * 20
    const indices = new Uint16Array(Math.ceil(indexCount / 2) * 2)
    indices.set(new Uint16Array(buf.slice(indexOffset, indexOffset + indexCount * 2)))
    tagMesh?.vertex.destroy(); tagMesh?.index.destroy()
    const vertex = device.createBuffer({ label: 'oracle-tag-vertex', size: vertexCount * 20, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(vertex, 0, buf, vertexOffset, vertexCount * 20)
    const index = device.createBuffer({ label: 'oracle-tag-index', size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(index, 0, indices)
    tagMesh = { url, vertex, index, count: indexCount }
    return tagMesh
  }
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16 })

  let displayOn = false
  let normalMapMode: NormalMapMode = 'on'
  let litGpu: LitGpu | null = null
  let activeSlot: LitSlot | null = null
  let activePipeline: GPURenderPipeline | null = null
  let hasPrevPose = false
  const litWords = new Float32Array(LIT_WORDS)
  // The source carries no normal map: one flat texel stands in, so the shader samples unconditionally.
  const normalGpu = createNormalOctGpu(device)
  const flatNormalView = normalGpu.flat('oracle-flat-normal').createView()
  const vpScratch = new Float32Array(16)
  const prevVpScratch = new Float32Array(16)
  const worldScratch = new Float32Array(16)
  const prevWorldScratch = new Float32Array(16)
  const prevOriginScratch: [number, number, number] = [0, 0, 0]
  const localEyeScratch: [number, number, number] = [0, 0, 0]
  const prevLocalEyeScratch: [number, number, number] = [0, 0, 0]

  const ensureLitGpu = (): LitGpu => {
    if (litGpu) return litGpu
    const bindLayout = device.createBindGroupLayout({
      label: 'oracle-lit-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    })
    const pipelineLayout = device.createPipelineLayout({ label: 'oracle-lit-layout', bindGroupLayouts: [bindLayout] })
    const module = device.createShaderModule({ label: 'oracle-lit', code: LIT_WGSL + LIT_NO_WORLD_WGSL })
    const packLayout: GPUVertexBufferLayout = {
      arrayStride: VERTEX_FLOATS * 4,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32' },
      ],
    }
    const vertexState: GPUVertexState = { module, entryPoint: 'vs', buffers: [packLayout] }
    const vertexStateNm: GPUVertexState = {
      module,
      entryPoint: 'vs_nm',
      buffers: [packLayout, {
        arrayStride: 36,
        attributes: [
          { shaderLocation: 4, offset: 0, format: 'float32x3' },
          { shaderLocation: 5, offset: 12, format: 'float32x3' },
          { shaderLocation: 6, offset: 24, format: 'float32x3' },
        ],
      }],
    }
    const auxPipeline = createRenderPipeline(device, {
      label: 'oracle-lit-aux',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs_aux', targets: [{ format: VIS_NORMAL_FORMAT }] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
    }, { warmPhase: 'studio', allowSync: true })
    const makeSlot = (name: string): LitSlot => ({
      uniform: device.createBuffer({ label: `oracle-lit-u-${name}`, size: litWords.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      group: null,
      textureView: null,
      tubeLights: null,
      knobs: null,
    })
    litGpu = { bindLayout, pipelineLayout, module, vertexState, vertexStateNm, pipelines: new Map(), auxPipeline, slots: [makeSlot('main'), makeSlot('refl')] }
    return litGpu
  }

  const litPipelineFor = (gpuState: LitGpu, format: GPUTextureFormat, writeVelocity: boolean, normalMapped: boolean): GPURenderPipeline => {
    const key = `${format}:${writeVelocity ? 1 : 0}:${normalMapped ? 'nm' : 'vn'}`
    let pipe = gpuState.pipelines.get(key)
    if (pipe) return pipe
    pipe = createRenderPipeline(device, {
      label: `oracle-lit-${key}`,
      layout: gpuState.pipelineLayout,
      vertex: normalMapped ? gpuState.vertexStateNm : gpuState.vertexState,
      fragment: {
        module: gpuState.module,
        entryPoint: writeVelocity ? 'fs_lit_vel' : 'fs_lit',
        targets: writeVelocity ? [{ format }, { format: VELOCITY_FORMAT }] : [{ format }],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'studio', allowSync: true })
    gpuState.pipelines.set(key, pipe)
    return pipe
  }

  function unload() {
    hasPrevPose = false
    activeSlot = null
    activePipeline = null
    if (litGpu) {
      litGpu.slots[0].group = null; litGpu.slots[0].textureView = null
      litGpu.slots[1].group = null; litGpu.slots[1].textureView = null
    }
    if (!loaded) return
    loaded.vertex.destroy(); loaded.index.destroy(); loaded.texture.destroy(); loaded.uniform.destroy()
    loaded.frame?.destroy(); loaded.normalTexture?.destroy()
    loaded = null
  }

  async function load(url: string) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`oracle pack fetch failed (${res.status}): ${url}`)
    const { header, section } = readContainer(await res.arrayBuffer(), 'ORC1')
    const vertexBytes = section('vertex'), indexBytes = section('index'), png = section('png')
    const vertexCount = Number(header.vertexCount), indexCount = Number(header.indexCount)
    if (vertexBytes.byteLength !== vertexCount * VERTEX_FLOATS * 4 || indexBytes.byteLength !== indexCount * 4) throw new Error('oracle pack sections do not match its header')
    // A reduced copy (#947) adds its tangent frames and normal map; both or neither.
    const hasFrame = 'frame' in header.sections, hasNormalPng = 'normalPng' in header.sections
    if (hasFrame !== hasNormalPng) throw new Error('oracle pack has a tangent frame without a normal map, or the reverse')
    const frameBytes = hasFrame ? section('frame') : null
    if (frameBytes && frameBytes.byteLength !== vertexCount * 36) throw new Error('oracle pack frame section does not match its header')
    unload()
    device.pushErrorScope('validation')
    const vertex = device.createBuffer({ label: 'oracle-vertex', size: vertexBytes.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(vertex, 0, vertexBytes)
    const index = device.createBuffer({ label: 'oracle-index', size: indexBytes.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(index, 0, indexBytes)
    // Mips by the browser's own high-quality resize: no shader of ours, and minified albedo never aliases. Base colour
    // is sRGB (decoded by the texture format). The normal map (8-bit RGB PNG) goes the street's way (page/normal-oct.ts):
    // octahedral rg16float, its mips built on the GPU, so the lit shader has one decode.
    const mippedTexture = async (bytes: Uint8Array, label: string, format: GPUTextureFormat) => {
      const full = await createImageBitmap(new Blob([bytes.slice()], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      const mips = Math.floor(Math.log2(Math.max(full.width, full.height))) + 1
      const tex = device.createTexture({ label, size: [full.width, full.height], format, mipLevelCount: mips,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
      for (let level = 0; level < mips; level++) {
        const w = Math.max(1, full.width >> level), h = Math.max(1, full.height >> level)
        const bitmap = level === 0 ? full : await createImageBitmap(full, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
        device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex, mipLevel: level }, [w, h])
        if (level > 0) bitmap.close()
      }
      const dims = [full.width, full.height] as const
      full.close()
      return { tex, mips, dims }
    }
    let texture: GPUTexture | null = null, frame: GPUBuffer | null = null, normalTexture: GPUTexture | null = null, uniform: GPUBuffer | null = null
    let up: { step(n: number): boolean; cancel(): void } | null = null
    let size: readonly [number, number] = [0, 0], mips = 0
    try {
      const albedo = await mippedTexture(png, 'oracle-albedo', 'rgba8unorm-srgb')
      texture = albedo.tex; mips = albedo.mips; size = albedo.dims
      if (frameBytes) {
        frame = device.createBuffer({ label: 'oracle-frame', size: frameBytes.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(frame, 0, frameBytes)
        const source = { kind: 'png', bytes: section('normalPng') } as const, { width, height } = normalSourceSize(source)
        normalTexture = normalGpu.texture('oracle-normal', width, height)
        up = await normalGpu.begin(normalTexture, source)
        while (up.step(Infinity));
        up = null
      }
      uniform = device.createBuffer({ label: 'oracle-uniform', size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const textureView = texture.createView()
      const bind = device.createBindGroup({ layout: rawPipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: textureView }, { binding: 2, resource: sampler },
      ] })
      const error = await device.popErrorScope()
      if (error) throw new Error(`oracle load: ${error.message}`)
      loaded = { vertex, index, indexCount, texture, textureView, bind, uniform, frame, normalTexture, normalView: normalTexture?.createView() ?? flatNormalView, bodyOnly: packIsBodyOnly(header) }
      hasPrevPose = false
      return { vertexCount, indexCount, texture: size, mips, normalMapped: frame !== null }
    } catch (e) {
      up?.cancel()
      vertex.destroy(); index.destroy(); texture?.destroy(); frame?.destroy(); normalTexture?.destroy(); uniform?.destroy()
      // Balance the validation scope if we failed before popErrorScope() ran above.
      if (!(e instanceof Error && e.message.startsWith('oracle load:'))) await device.popErrorScope().catch(() => {})
      throw e
    }
  }

  async function capture(opts: OracleCaptureOptions): Promise<OracleCaptureResult> {
    const t0 = performance.now()
    if (!loaded) throw new Error('no oracle pack loaded: call load(url) first')
    if (!/^[\w.-]{1,96}$/.test(opts.name)) throw new Error(`bad capture name "${opts.name}"`)
    const piece = host.heroes()[0]
    if (!piece) throw new Error('no hero car on the stage to compare')
    const ss = Math.max(1, Math.min(4, Math.round(opts.ss ?? 1)))
    const [cw, ch] = host.size()
    const W = cw * ss, H = ch * ss
    // The main frame's camera (main.ts prepareHero): its origin snapping, view-projection and the full LOD0 skin.
    const v = host.view()
    const origin: [number, number, number] = [Math.floor(v.eye[0] / 64) * 64, Math.floor(v.eye[1] / 64) * 64, Math.floor(v.eye[2] / 64) * 64]
    const local: View = { ...v, eye: [v.eye[0] - origin[0], v.eye[1] - origin[1], v.eye[2] - origin[2]] }
    const vp = viewProjection(local, cw / ch, NEAR, FAR)
    const parent = heroInstance(piece, origin)
    if (!parent) throw new Error('the staged piece has no hero skin')
    const instances: HeroInstance[] = [parent, ...heroSubMeshInstances(piece, origin, { eye: v.eye, cameraDistCells: 0 })]
      .map((instance) => ({ ...instance, opaqueGlass: true }))
    const renderer = await host.renderer()
    const tags = opts.heroMesh ? await heroTagMesh(opts.heroMesh) : null
    const worldMat = Float32Array.from(parent.worldMat)

    const textures: GPUTexture[] = [], buffers: GPUBuffer[] = []
    const tex = (label: string, format: GPUTextureFormat, usage: number) => {
      const t = device.createTexture({ label, size: [W, H], format, usage })
      textures.push(t)
      return t
    }
    const RT = GPUTextureUsage.RENDER_ATTACHMENT
    const rowBytes = (bpp: number) => Math.ceil(W * bpp / 256) * 256
    const readback = (encoder: GPUCommandEncoder, texture: GPUTexture, bpp: number) => {
      const buffer = device.createBuffer({ label: `${texture.label}-read`, size: rowBytes(bpp) * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      buffers.push(buffer)
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: rowBytes(bpp), rowsPerImage: H }, [W, H])
      return buffer
    }
    const resolveDepth = (encoder: GPUCommandEncoder, depth: GPUTexture, label: string) => {
      const out = tex(label, 'r32float', RT | GPUTextureUsage.COPY_SRC)
      const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view: out.createView(), clearValue: [1, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }] })
      pass.setPipeline(resolvePipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: resolvePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: depth.createView() }] }))
      pass.draw(3)
      pass.end()
      return readback(encoder, out, 4)
    }

    device.pushErrorScope('validation')
    let bakedReads: GPUBuffer[] = [], bakedDepthRead: GPUBuffer | null = null
    try {
      // The bake: three debug views, each its own frame on the hero renderer (not the main one: history stays put).
      for (const debug of ['role', 'material', 'normal'] as const satisfies readonly ShaderDebugView[]) {
        const colour = tex(`oracle-baked-${debug}`, COLOUR, RT | GPUTextureUsage.COPY_SRC)
        const depth = tex(`oracle-baked-depth-${debug}`, DEPTH, RT | GPUTextureUsage.TEXTURE_BINDING)
        const frame = renderer.prepare({
          vp, eye: local.eye, origin, sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1], ambient: [1, 1, 1, 1],
          tubeAnchor: [0, 0, 0], tubeLights: host.tubeLights(), knobs: host.knobs(),
        }, { width: W, height: H, format: COLOUR }, { ndcJitter: [0, 0], writeVelocity: false, cameraCut: true, main: false }, instances, debug)
        const encoder = device.createCommandEncoder({ label: `oracle-baked-${debug}` })
        const pass = encoder.beginRenderPass({ label: `oracle-baked-${debug}`,
          colorAttachments: [{ view: colour.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        pass.setViewport(0, 0, W, H, 0, 1)
        try { frame.recordOpaque(pass) } catch (error) { pass.end(); frame.discard(); throw error }
        pass.end()
        bakedReads.push(readback(encoder, colour, 8))
        if (debug === 'role') bakedDepthRead = resolveDepth(encoder, depth, 'oracle-baked-depth')
        device.queue.submit([encoder.finish()])
        frame.submitted()
      }

      // The source: albedo and normal (+ wheel flag) together, depth32float.
      const words = new Float32Array(32)
      words.set(vp, 0)
      words.set(worldMat, 16)
      device.queue.writeBuffer(loaded.uniform, 0, words)
      const albedo = tex('oracle-raw-albedo', COLOUR, RT | GPUTextureUsage.COPY_SRC)
      const normal = tex('oracle-raw-normal', COLOUR, RT | GPUTextureUsage.COPY_SRC)
      const rawDepth = tex('oracle-raw-depth', 'depth32float', RT | GPUTextureUsage.TEXTURE_BINDING)
      const encoder = device.createCommandEncoder({ label: 'oracle-raw' })
      const pass = encoder.beginRenderPass({ label: 'oracle-raw',
        colorAttachments: [albedo, normal].map((t) => ({ view: t.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear' as const, storeOp: 'store' as const })),
        depthStencilAttachment: { view: rawDepth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, W, H, 0, 1)
      pass.setPipeline(rawPipeline)
      pass.setBindGroup(0, loaded.bind)
      pass.setVertexBuffer(0, loaded.vertex)
      pass.setIndexBuffer(loaded.index, 'uint32')
      pass.drawIndexed(loaded.indexCount)
      pass.end()
      const rawAlbedoRead = readback(encoder, albedo, 8), rawNormalRead = readback(encoder, normal, 8)
      const rawDepthRead = resolveDepth(encoder, rawDepth, 'oracle-raw-depth-r32')
      let tagRead: GPUBuffer | null = null
      if (tags) {
        const tagTex = tex('oracle-tags', 'rgba8uint', RT | GPUTextureUsage.COPY_SRC)
        const tagDepth = tex('oracle-tags-depth', 'depth32float', RT)
        const tpass = encoder.beginRenderPass({ label: 'oracle-tags',
          colorAttachments: [{ view: tagTex.createView(), clearValue: [255, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: tagDepth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        tpass.setViewport(0, 0, W, H, 0, 1)
        tpass.setPipeline(tagPipeline)
        tpass.setBindGroup(0, device.createBindGroup({ layout: tagPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: loaded.uniform } }] }))
        tpass.setVertexBuffer(0, tags.vertex)
        tpass.setIndexBuffer(tags.index, 'uint16')
        tpass.drawIndexed(tags.count)
        tpass.end()
        tagRead = readback(encoder, tagTex, 4)
      }
      device.queue.submit([encoder.finish()])
      const error = await device.popErrorScope()
      if (error) throw new Error(`oracle capture: ${error.message}`)

      const all = [...bakedReads, bakedDepthRead!, rawAlbedoRead, rawNormalRead, rawDepthRead, ...(tagRead ? [tagRead] : [])]
      await Promise.all(all.map((b) => b.mapAsync(GPUMapMode.READ)))
      const N = W * H
      const halves = (b: GPUBuffer) => new Uint16Array(b.getMappedRange())
      const floats = (b: GPUBuffer) => new Float32Array(b.getMappedRange())
      const [role, material, bakedNormalH] = bakedReads.map(halves)
      const rawA = halves(rawAlbedoRead), rawN = halves(rawNormalRead)
      const bD = floats(bakedDepthRead!), rD = floats(rawDepthRead)
      const planes = {
        bakedLayer: new Uint8Array(N), bakedAlbedo: new Uint8Array(N * 3), bakedNormal: new Int8Array(N * 3), bakedDepth: new Float32Array(N),
        rawAlbedo: new Uint8Array(N * 3), rawNormal: new Int8Array(N * 3), rawWheel: new Uint8Array(N), rawDepth: new Float32Array(N),
        bakedTags: new Uint8Array(N * 4).fill(255),
      }
      if (tagRead) {
        const t = new Uint8Array(tagRead.getMappedRange()), row = rowBytes(4)
        for (let y = 0; y < H; y++) planes.bakedTags.set(t.subarray(y * row, y * row + W * 4), y * W * 4)
      }
      const rowH = rowBytes(8) / 2, rowF = rowBytes(4) / 4
      const roleCounts = new Array<number>(9).fill(0)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const p = y * W + x, h = y * rowH + x * 4, f = y * rowF + x
        let layer = 255
        if (HALF[role[h + 3]] > .5) {
          const r = HALF[role[h]], g = HALF[role[h + 1]], b = HALF[role[h + 2]]
          let best = Infinity
          for (let k = 0; k < ROLE_COLOURS.length; k++) {
            const c = ROLE_COLOURS[k], d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2
            if (d < best) { best = d; layer = k }
          }
          if (best > 4e-3) layer = 254
        }
        planes.bakedLayer[p] = layer
        roleCounts[layer === 255 ? 8 : Math.min(layer, 7)]++
        for (let c = 0; c < 3; c++) {
          planes.bakedAlbedo[p * 3 + c] = toSrgb8(HALF[material[h + c]])
          planes.bakedNormal[p * 3 + c] = toSnorm8(HALF[bakedNormalH[h + c]] * 2 - 1)
          planes.rawAlbedo[p * 3 + c] = toSrgb8(HALF[rawA[h + c]])
          planes.rawNormal[p * 3 + c] = toSnorm8(HALF[rawN[h + c]])
        }
        planes.rawWheel[p] = HALF[rawN[h + 3]] > .5 ? 1 : 0
        planes.bakedDepth[p] = bD[f]
        planes.rawDepth[p] = rD[f]
      }
      const header = {
        version: 1, width: W, height: H, ss, canvas: [cw, ch], vp: Array.from(vp), worldMat: Array.from(worldMat),
        origin, eye: [...local.eye], near: NEAR, far: FAR, reversedZ: true, cellScale: Math.hypot(worldMat[0], worldMat[1], worldMat[2]),
        roleCounts, at: new Date().toISOString(),
      }
      const body = writeContainer('ORCC', header, planes)
      const CHUNK = 8 << 20
      let kept = { path: '', bytes: 0 }
      for (let at = 0; at < body.byteLength; at += CHUNK) {
        const last = at + CHUNK >= body.byteLength
        const res = await fetch(`${opts.upload ?? '/workbench/oracle/capture'}?name=${encodeURIComponent(opts.name)}&offset=${at}${last ? '&last=1' : ''}`,
          { method: 'POST', body: body.subarray(at, Math.min(body.byteLength, at + CHUNK)) })
        if (!res.ok) throw new Error(`oracle capture upload failed at ${at} (${res.status}): ${await res.text()}`)
        kept = await res.json() as { path: string; bytes: number }
      }
      return { name: opts.name, path: kept.path, bytes: kept.bytes, width: W, height: H, ms: Math.round(performance.now() - t0) }
    } catch (error) {
      await device.popErrorScope().catch(() => null)
      throw error
    } finally {
      for (const b of buffers) { try { b.unmap() } catch { /* not mapped */ } b.destroy() }
      for (const t of textures) t.destroy()
    }
  }

  function setDisplay(on: boolean) {
    displayOn = on
    if (!on) hasPrevPose = false
  }

  function isDisplayed() {
    return displayOn
  }

  function prepare(input: SourceDisplayInput): boolean {
    if (!displayOn || !loaded) return false
    const gpuState = ensureLitGpu()
    const slot = gpuState.slots[input.reflected ? 1 : 0]
    if (!slot.group || slot.textureView !== loaded.textureView || slot.tubeLights !== input.tubeLights || slot.knobs !== input.knobs) {
      slot.group = device.createBindGroup({
        layout: gpuState.bindLayout,
        entries: [
          { binding: 0, resource: { buffer: slot.uniform } },
          { binding: 1, resource: loaded.textureView },
          { binding: 2, resource: sampler },
          { binding: 3, resource: { buffer: input.tubeLights } },
          { binding: 4, resource: { buffer: input.knobs } },
          { binding: 5, resource: loaded.normalView },
        ],
      })
      slot.textureView = loaded.textureView
      slot.tubeLights = input.tubeLights
      slot.knobs = input.knobs
    }
    const v = input.view
    const ox = Math.floor(v.eye[0] / 64) * 64
    const oy = Math.floor(v.eye[1] / 64) * 64
    const oz = Math.floor(v.eye[2] / 64) * 64
    localEyeScratch[0] = v.eye[0] - ox
    localEyeScratch[1] = v.eye[1] - oy
    localEyeScratch[2] = v.eye[2] - oz
    const aspect = input.width / input.height
    writeLitViewProj(vpScratch, localEyeScratch, v, aspect, NEAR, FAR)
    if (!input.piece) return false
    writePieceWorldMat(worldScratch, input.piece, ox, oy, oz)

    const usePrev = input.main && !input.cameraCut && hasPrevPose && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      prevLocalEyeScratch[0] = pv.eye[0] - ox
      prevLocalEyeScratch[1] = pv.eye[1] - oy
      prevLocalEyeScratch[2] = pv.eye[2] - oz
      writeLitViewProj(prevVpScratch, prevLocalEyeScratch, pv, input.prevAspect ?? aspect, NEAR, FAR)
      prevWorldScratch[12] += prevOriginScratch[0] - ox
      prevWorldScratch[13] += prevOriginScratch[1] - oy
      prevWorldScratch[14] += prevOriginScratch[2] - oz
      prevOriginScratch[0] = ox; prevOriginScratch[1] = oy; prevOriginScratch[2] = oz
    } else {
      prevVpScratch.set(vpScratch)
      prevWorldScratch.set(worldScratch)
    }

    litWords.set(vpScratch, 0)
    litWords.set(worldScratch, 16)
    litWords.set(prevVpScratch, 32)
    litWords.set(prevWorldScratch, 48)
    writeLitSampling(litWords, input)
    litWords[68] = localEyeScratch[0]; litWords[69] = localEyeScratch[1]; litWords[70] = localEyeScratch[2]
    litWords[71] = usePrev ? 1 : 0
    litWords[72] = input.sun[0]; litWords[73] = input.sun[1]; litWords[74] = input.sun[2]; litWords[75] = input.sun[3]
    litWords[76] = input.sunColour[0]; litWords[77] = input.sunColour[1]; litWords[78] = input.sunColour[2]; litWords[79] = input.sunColour[3]
    litWords[80] = input.ambient[0]; litWords[81] = input.ambient[1]; litWords[82] = input.ambient[2]; litWords[83] = input.ambient[3]
    litWords[84] = input.clipBelowY; litWords[85] = 0.35; litWords[86] = 1.0; litWords[87] = 0.04
    litWords[88] = loaded.frame && normalMapMode !== 'off' ? 1 : 0
    litWords[89] = normalMapMode === 'flip-green' ? -1 : 1
    device.queue.writeBuffer(slot.uniform, 0, litWords)

    if (input.main) {
      prevWorldScratch.set(worldScratch)
      prevOriginScratch[0] = ox; prevOriginScratch[1] = oy; prevOriginScratch[2] = oz
      hasPrevPose = true
    }

    activeSlot = slot
    activePipeline = litPipelineFor(gpuState, input.format, input.writeVelocity, loaded.frame !== null)
    return true
  }

  function record(pass: GPURenderPassEncoder) {
    if (!loaded || !activeSlot?.group || !activePipeline) return
    pass.setPipeline(activePipeline)
    pass.setBindGroup(0, activeSlot.group)
    pass.setVertexBuffer(0, loaded.vertex)
    if (loaded.frame) pass.setVertexBuffer(1, loaded.frame)
    pass.setIndexBuffer(loaded.index, 'uint32')
    pass.drawIndexed(loaded.indexCount)
  }

  function recordAux(pass: GPURenderPassEncoder) {
    if (!loaded || !litGpu || !litGpu.slots[0].group) return
    pass.setPipeline(litGpu.auxPipeline)
    pass.setBindGroup(0, litGpu.slots[0].group)
    pass.setVertexBuffer(0, loaded.vertex)
    pass.setIndexBuffer(loaded.index, 'uint32')
    pass.drawIndexed(loaded.indexCount)
  }

  return {
    get active() { return displayOn && loaded !== null },
    get bodyOnly() { return loaded?.bodyOnly ?? false },
    load,
    capture,
    setDisplay,
    setNormalMap(mode: NormalMapMode) { normalMapMode = mode },
    isDisplayed,
    prepare,
    record,
    recordAux,
    unload,
  }
}
