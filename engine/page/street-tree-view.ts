// Instanced PBR GPU renderer for realistic SF street trees, palms, branches, and concrete tree wells (#2647).
// Synthesizes a deterministic procedural mipmapped PBR texture atlas at init (albedo+alpha & normal+roughness+AO/SSS),
// uploads static leaf-card, arched palm-frond, branched-stem, and concrete-well templates once, streams packed 48-byte
// instances from StreetTrees only when upload revision changes, and draws in two prewarmed pipelines inside SF's shared
// reversed-Z overlay pass:
//   1. Opaque pipeline (cullMode: 'back', Early-Z): S-curved trunks, recursive 2-level branches, concrete tree wells & soil.
//   2. Alpha-clipped foliage pipeline (cullMode: 'none', Castano mip coverage): double-sided leaf-sprig cards, palm fronds & fallen well leaves.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsDiffuse } from './lights.ts'
import {
  AIR,
  FOG,
  GLOBALS,
  GLOBALS_BYTES,
  LEAF_NIGHT,
  LIGHT,
  NOISE,
  SHADE_EXTRA_BYTES,
  SHADOWS,
  VELOCITY_FORMAT,
  materials,
  palette,
  sunlitText,
  type Marcher,
  type OverlayTemporal,
  type View,
} from './march.ts'
import { LEAF_LAMP } from './march/materials.ts'
import {
  SHADE_EXTRA_WGSL,
  SKY_AERIAL_WGSL,
  SKY_IRRADIANCE_WGSL,
  SURFACE_AIR_WGSL,
  SURFACE_SKY_SH_WGSL,
} from './march-shade-wgsl.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import {
  createStreetTreeAtlas,
  TREE_ALPHA_CUTOFF,
  TREE_ATLAS_GUTTER_FRAC,
} from './street-tree-atlas.ts'
import {
  lobeMesh,
  palmMesh,
  stemMesh,
  TREE_SUB_KIND,
  VERTEX_WORDS,
  wellLeafMesh,
  type LobeForm,
  type PalmForm,
  type TreeLod,
  type TreeMesh,
} from './street-tree-mesh.ts'
import { MAX_DOWN } from './fallen-trees.ts'
import {
  DOWN_SLOT,
  FLAG_PLANTED,
  INSTANCE_WORDS,
  POSE_FLOATS,
  POSED,
  TREE_BUDGETS,
  TREE_FADE,
  TREE_STRIDE,
  type StreetTrees,
} from './street-trees.ts'
import { createTreeVeil, treeVeilColumns } from './tree-veil.ts'

export type StreetTreeTier = keyof typeof TREE_BUDGETS

/** Hard GPU draw-call and buffer memory budgets enforced by CPU regression tests (#2647). */
export const TREE_VIEW_BUDGETS = {
  desktop: { maxDraws: 24, maxBufferBytes: 3_000_000 },
  phone: { maxDraws: 12, maxBufferBytes: 800_000 },
} as const

/** PBR dry/wet vegetation, bark, soil, and concrete-well surface finish parameters shared by WGSL and CPU tests (#2647). */
export const STREET_TREE_FINISH = {
  dryRough: {
    broadleaf: 0.62,
    ficus: 0.50,
    gum: 0.64,
    cypress: 0.76,
    palm: 0.54,
    bark: 0.88,
    soil: 0.90,
    concrete: 0.80,
  },
  wetRough: {
    broadleaf: 0.46,
    ficus: 0.42,
    gum: 0.48,
    cypress: 0.54,
    palm: 0.44,
    bark: 0.46,
    soil: 0.48,
    concrete: 0.42,
  },
  wetDarken: { leaf: 0.84, bark: 0.62, soil: 0.55, concrete: 0.68 },
  wetWindDamp: 0.85,
  alphaCutoff: TREE_ALPHA_CUTOFF,
} as const

/** Distance cutoffs (cells) from the 5 m tree anchor for LOD selection. Phone uses L0 + L2 (<= 12 draws). */
const LOD_DISTANCES: Record<StreetTreeTier, readonly [number, number]> = {
  desktop: [700, 1500],
  phone: [450, 450],
}

const VIEW_FLOATS = 40 // 160 bytes (6 vec4f + mat4x4f), then a row for each tree that lies on its body
const UNIFORM_FLOATS = VIEW_FLOATS + MAX_DOWN * POSE_FLOATS
const UNIFORM_BYTES = UNIFORM_FLOATS * 4
const TREE_LOOKS_FLOATS = 258 * 4 // 256 palette vec4f + leavesBase + woodBase
const TREE_LOOKS_BYTES = TREE_LOOKS_FLOATS * 4

// 21 instance buckets (5 opaque stem buckets first, then 16 alpha-clipped foliage buckets) + 1 companion
// L0 scattered well-leaf range (index 21) reusing the L0 stem instance slice.
// StreetTrees.groups order:
//   0: broadleaf, 1: plane, 2: ficus, 3: gum, 4: cypress, 5: fan, 6: feather, 7: stem, 8: palmStem
// Desktop emits <= 23 draws (<= 24 cap); phone emits <= 12 draws (<= 12 cap).
const BUCKET_COUNT = 21
const WELL_LEAF_RANGE_INDEX = 21
const MAX_DRAW_BATCHES = BUCKET_COUNT + 2

const NEAR_BUCKET_DESKTOP = [5, 6, 7, 8, 9, 10, 11, 0, 1] as const
const MID_BUCKET_DESKTOP = [12, 12, 13, 14, 15, 16, 17, 2, 3] as const
const FAR_BUCKET_DESKTOP = [18, 18, 18, 18, 18, 19, 20, 4, 4] as const

const NEAR_BUCKET_PHONE = [5, 5, 7, 8, 9, 10, 11, 0, 1] as const
const FAR_BUCKET_PHONE = [18, 18, 18, 18, 18, 19, 19, 4, 4] as const

interface MeshRange {
  readonly firstVertex: number
  readonly vertexCount: number
  readonly opaque: boolean
}

interface DrawBatch {
  opaque: boolean
  vertexFirst: number
  vertexCount: number
  instanceFirst: number
  instanceCount: number
}

interface PackedTemplates {
  readonly words: Float32Array<ArrayBuffer>
  readonly ranges: readonly MeshRange[]
}

const BUCKET_SPECS: readonly (
  | { kind: 'stem'; form: LobeForm | PalmForm; lod: TreeLod; opaque: true }
  | { kind: 'lobe'; form: LobeForm; lod: TreeLod; opaque: false }
  | { kind: 'palm'; form: PalmForm; lod: TreeLod; opaque: false }
  | { kind: 'wellLeaves'; opaque: false }
)[] = [
  // Opaque stems + recursive branches + concrete tree wells (0..4)
  { kind: 'stem', form: 'broadleaf', lod: 0, opaque: true },
  { kind: 'stem', form: 'fan', lod: 0, opaque: true },
  { kind: 'stem', form: 'broadleaf', lod: 1, opaque: true },
  { kind: 'stem', form: 'fan', lod: 1, opaque: true },
  { kind: 'stem', form: 'broadleaf', lod: 2, opaque: true },
  // L0 alpha-clipped botanical foliage canopies (5..11)
  { kind: 'lobe', form: 'broadleaf', lod: 0, opaque: false },
  { kind: 'lobe', form: 'plane', lod: 0, opaque: false },
  { kind: 'lobe', form: 'ficus', lod: 0, opaque: false },
  { kind: 'lobe', form: 'gum', lod: 0, opaque: false },
  { kind: 'lobe', form: 'cypress', lod: 0, opaque: false },
  { kind: 'palm', form: 'fan', lod: 0, opaque: false },
  { kind: 'palm', form: 'feather', lod: 0, opaque: false },
  // L1 alpha-clipped foliage canopies (12..17)
  { kind: 'lobe', form: 'broadleaf', lod: 1, opaque: false },
  { kind: 'lobe', form: 'ficus', lod: 1, opaque: false },
  { kind: 'lobe', form: 'gum', lod: 1, opaque: false },
  { kind: 'lobe', form: 'cypress', lod: 1, opaque: false },
  { kind: 'palm', form: 'fan', lod: 1, opaque: false },
  { kind: 'palm', form: 'feather', lod: 1, opaque: false },
  // L2 distant alpha-clipped foliage canopies (18..20)
  { kind: 'lobe', form: 'broadleaf', lod: 2, opaque: false },
  { kind: 'palm', form: 'fan', lod: 2, opaque: false },
  { kind: 'palm', form: 'feather', lod: 2, opaque: false },
  // Companion alpha-clipped scattered fallen leaves for L0 concrete tree wells (21)
  { kind: 'wellLeaves', opaque: false },
]

let cachedTemplates: PackedTemplates | null = null

/** Builds and caches the compact concatenated static vertex buffer for all 22 template ranges. */
export function buildStreetTreeTemplates(): PackedTemplates {
  if (cachedTemplates) return cachedTemplates
  const meshes: TreeMesh[] = BUCKET_SPECS.map((spec) =>
    spec.kind === 'lobe'
      ? lobeMesh(spec.form, spec.lod)
      : spec.kind === 'palm'
        ? palmMesh(spec.form, spec.lod)
        : spec.kind === 'stem'
          ? stemMesh(spec.form, spec.lod)
          : wellLeafMesh(),
  )
  let totalWords = 0
  for (let i = 0; i < meshes.length; i++) totalWords += meshes[i].length
  const words = new Float32Array(totalWords)
  const ranges: MeshRange[] = []
  let offsetWords = 0
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i]
    words.set(m, offsetWords)
    ranges.push({
      firstVertex: offsetWords / VERTEX_WORDS,
      vertexCount: m.length / VERTEX_WORDS,
      opaque: BUCKET_SPECS[i].opaque,
    })
    offsetWords += m.length
  }
  cachedTemplates = { words, ranges }
  return cachedTemplates
}

/** Shared marcher atmosphere & lighting resources bound at `@group(1)`. */
export type StreetTreeWorld = Pick<
  Marcher,
  'globals' | 'shadeExtra' | 'skySh' | 'aerialView' | 'sun' | 'localLights' | 'fineScale' | 'setTreeVeil'
>

export interface StreetTreeViewStats {
  readonly tier: StreetTreeTier
  readonly drawn: number
  readonly draws: number
  readonly vertices: number
  readonly instanceUploads: number
  readonly meshBytes: number
  readonly instanceBytes: number
  readonly uniformBytes: number
  readonly totalBufferBytes: number
  /** The veil's texture (tree-veil.ts), beside the buffers. */
  readonly veilBytes: number
  /** Combined mipmapped GPU byte size of both procedural PBR atlas textures (albedo + normal/roughness). */
  readonly atlasBytes: number
}

export interface StreetTreeView {
  readonly stats: StreetTreeViewStats
  prepare(
    to: Target,
    view: View,
    trees: StreetTrees,
    world: StreetTreeWorld,
    seconds: number,
    temporal?: OverlayTemporal,
  ): boolean
  record(pass: GPURenderPassEncoder): void
  warmDraw(
    encoder: GPUCommandEncoder,
    ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView },
    world: StreetTreeWorld,
  ): boolean
  /** Exact frustum-culled triangle count for uploaded instances in the given camera view (zero per-frame cost; diagnostic only). */
  inViewTriangles(view: View, trees: StreetTrees, aspect: number): number
  destroy(): void
}

/** Generates deterministic WGSL after boot selects the sun map size, keeping all local helpers strictly single-exit. */
export const streetTreeWgsl = (): string => /* wgsl */ `
struct TreePose {
  at: vec4f,
  turn: vec4f,
  atWas: vec4f,
  turnWas: vec4f,
}

struct TreeUniforms {
  shift: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, fineScale: f32,
  forward: vec3f, reach: f32,
  eyeDelta: vec3f, hasPrevCam: f32,
  jitterX: f32, jitterY: f32, timeSec: f32, prevTimeSec: f32,
  prevViewProj: mat4x4f,
  poses: array<TreePose, ${MAX_DOWN}>,
}

struct TreeLooks {
  palette: array<vec4f, 256>,
  leavesBase: vec4f,
  woodBase: vec4f,
}

@group(0) @binding(0) var<uniform> u: TreeUniforms;
@group(0) @binding(1) var<uniform> treeLooks: TreeLooks;
@group(0) @binding(2) var treeAlbedoTex: texture_2d<f32>;
@group(0) @binding(3) var treeNormRoughTex: texture_2d<f32>;
@group(0) @binding(4) var treeAtlasSampler: sampler;

${GLOBALS}
${SHADE_EXTRA_WGSL}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(2) var skyAerialTex: texture_3d<f32>;
@group(1) @binding(3) var skyClampSampler: sampler;
@group(1) @binding(4) var sunMap: texture_2d_array<f32>;
@group(1) @binding(5) var<uniform> skySh: array<vec4f, 9>;
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(6) var<uniform> localLights: LocalLights;
${localLightsDiffuse()}
${LIGHT}
${SKY_IRRADIANCE_WGSL}
${SURFACE_SKY_SH_WGSL}
${sunlitText(false)}
${NOISE}
${AIR}
${FOG}
${SKY_AERIAL_WGSL}
${SURFACE_AIR_WGSL}
${LEAF_NIGHT}

struct TreeIn {
  @location(0) posAo: vec4f,
  @location(1) normClump: vec4f,
  @location(2) uvMeta: vec4f,
  @location(3) posYaw: vec4f,
  @location(4) extents: vec3f,
  @location(5) clumpMask: u32,
  @location(6) info: vec4u,
}

struct TreeOut {
  @builtin(position) pos: vec4f,
  @location(0) receiver: vec3f,
  @location(1) normal: vec3f,
  @location(2) albedo: vec3f,
  @location(3) curClip: vec4f,
  @location(4) prevClip: vec4f,
  @location(5) lamp: vec3f,
  @location(6) uvAoY: vec4f,
  @location(7) cardRand: vec2f,
  @location(8) @interpolate(flat) metaIds: vec4u,
}

struct TreeVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

const TREE_NEAR: f32 = 1.0;
const TREE_TWO_PI: f32 = 6.28318530718;
const TREE_GUTTER: f32 = ${TREE_ATLAS_GUTTER_FRAC.toFixed(6)};

fn treeTurned(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

fn treeHash(seed: u32) -> f32 {
  var h = seed ^ 0x9e3779b9u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) * (1.0 / 16777216.0);
}

fn treeSrgbToLinear(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(2.2));
}

fn treeBayer4x4(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  let idx = (p.y << 2u) | p.x;
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[idx] + 0.5) * (1.0 / 16.0);
}

fn treeDecodeBaseColor(kinds: u32, isStem: bool) -> vec3f {
  let kindWord = select(kinds & 0xffffu, (kinds >> 16u) & 0xffffu, isStem);
  let ci = (kindWord >> 8u) & 255u;
  let fallback = select(treeLooks.leavesBase.rgb, treeLooks.woodBase.rgb, isStem);
  return select(fallback, treeLooks.palette[ci].rgb, ci != 0u);
}

fn treeCotangentFrame(n: vec3f, dPosDx: vec3f, dPosDy: vec3f, dUvDx: vec2f, dUvDy: vec2f) -> mat3x3f {
  let dp2perp = cross(dPosDy, n);
  let dp1perp = cross(n, dPosDx);
  let t = dp2perp * dUvDx.x + dp1perp * dUvDy.x;
  let b = dp2perp * dUvDx.y + dp1perp * dUvDy.y;
  let invMax = inverseSqrt(max(max(dot(t, t), dot(b, b)), 1e-8));
  return mat3x3f(t * invMax, b * invMax, n);
}

fn treeWindSway(seed: u32, clumpId: u32, part: u32, subKind: u32, localPos: vec3f, uv: vec2f, ext: vec3f, t: f32) -> vec3f {
  let rawDir = shadeExtra.windInfo.xy;
  let dirLen2 = dot(rawDir, rawDir);
  let windDir = select(vec2f(0.84, 0.54), rawDir * inverseSqrt(max(dirLen2, 1e-6)), dirLen2 > 1e-4);
  let crossDir = vec2f(-windDir.y, windDir.x);
  let fieldSpd = shadeExtra.windInfo.z * 0.14 + shadeExtra.windState.z * 0.45 + shadeExtra.windInfo.w * 0.25;
  let speed = clamp(0.18 + fieldSpd, 0.0, 2.2);
  let seedPhase = treeHash(seed) * TREE_TWO_PI;
  let freq = 1.15 + 0.45 * min(speed, 1.4);
  // Broadleaf leaf-card crowns (part == 2u) and stems (part == 1u) drive macro sway from continuous
  // localPos + instance seed (never clumpId) so connected stems/boughs stay seamless; disconnected palm fronds
  // (part == 3u) keep per-frond clumpId phase around the anchored crown bud.
  let posWave = seedPhase + dot(localPos, vec3f(2.1, 1.7, 2.5));
  let frondPhase = treeHash(seed ^ (clumpId * 0x45d9f3bu)) * TREE_TWO_PI;
  let phase = select(posWave, frondPhase, part == 3u);
  let gust = sin(t * freq + seedPhase) * 0.65 + sin(t * (freq * 1.93) + phase) * 0.35;
  let flutter = sin(t * (freq * 2.85) + phase * 1.7 + localPos.y * 2.4 + uv.x * 1.9);
  let tipWeight = smoothstep(0.12, 1.0, uv.y);

  var weight = 0.0;
  var flutterAmt = 0.0;
  if (subKind >= ${TREE_SUB_KIND.wellSoil}u) {
    // Concrete tree wells, recessed soil, and fallen well leaves stay 100% static.
    weight = 0.0;
    flutterAmt = 0.0;
  } else if (part == 1u) {
    // Trunks and recursive boughs stay strictly anchored at y <= 0 and flex smoothly upward.
    let h = clamp(localPos.y, 0.0, 1.15);
    let palmFlex = select(0.028, 0.16, ext.z > 0.05);
    weight = h * h * palmFlex * clamp(ext.y * 0.012, 0.3, 1.5);
  } else if (part == 3u) {
    // Palm fronds stay anchored at the bud (0,0,0) and flex smoothly toward outer leaflet tips.
    let tip = clamp(length(localPos.xz), 0.0, 1.35);
    weight = tip * tip * clamp(ext.x * 0.022, 0.35, 1.35);
    flutterAmt = tip * (0.14 + 0.16 * tipWeight);
  } else {
    // Broadleaf leaf cards sway smoothly with the crown wave plus delicate outer leaf-tip breeze flutter.
    let h = clamp(localPos.y * 0.5 + 0.5, 0.0, 1.0);
    let outer = 0.35 + 0.65 * clamp(length(localPos.xz), 0.0, 1.0);
    weight = (0.28 + 0.72 * h) * outer * clamp(max(ext.x, ext.y) * 0.014, 0.3, 1.2);
    flutterAmt = outer * (0.06 + 0.16 * tipWeight);
  }

  let rainDamp = mix(1.0, 0.85, clamp(g.weather.x, 0.0, 1.0));
  let amp = weight * speed * rainDamp;
  let flutterScale = flutterAmt * speed * rainDamp;
  let dxz = windDir * (gust * amp) + crossDir * (flutter * flutterScale);
  let dy = select(0.0, -abs(gust) * amp * 0.22 + flutter * flutterScale * 0.28, part == 3u);
  return vec3f(dxz.x, dy, dxz.y);
}

@vertex fn vs(in: TreeIn) -> TreeOut {
  var out: TreeOut;
  let part = in.info.y & 255u;
  let form = (in.info.y >> 8u) & 255u;
  let subKind = u32(in.uvMeta.z + 0.5);
  let aux = in.uvMeta.w;
  let isStem = part == 1u;
  let isWell = subKind >= ${TREE_SUB_KIND.wellSoil}u;
  let posed = (in.info.y & ${POSED}u) != 0u;
  let planted = (in.info.y & ${FLAG_PLANTED}u) != 0u;
  let rBase = max(in.extents.x, 0.05);
  let height = max(in.extents.y, 0.1);
  // Decode stem sidewalk slope & concrete probe packed in in.clumpMask (bit 31 == 0 when packed; 0xffffffff = legacy).
  let wellPacked = isStem && ((in.clumpMask & 0x80000000u) == 0u);
  let rawSx = (i32(in.clumpMask << 22u)) >> 22;
  let rawSz = (i32(in.clumpMask << 12u)) >> 22;
  let rawLy = (i32(in.clumpMask << 3u)) >> 23;
  let wellSlope = select(vec2f(0.0), vec2f(f32(rawSx), f32(rawSz)) * (1.0 / 1024.0), wellPacked);
  let wellLift = select(0.0, f32(rawLy) * (1.0 / 32.0), wellPacked);
  let probedValid = wellPacked && ((in.clumpMask & (1u << 30u)) != 0u);
  let probedConcrete = wellPacked && ((in.clumpMask & (1u << 29u)) != 0u);
  // Every FLAG_PLANTED tree and every sidewalk/plaza-concrete street tree gets a slope-aligned recessed concrete
  // tree well (never disabled by height/radius caps), while unplanted grass/earth park & hillside trees keep natural roots.
  let urbanSpecies = form == 1u || form == 2u || form == 5u || form == 6u;
  let onSidewalk = select(planted || urbanSpecies, planted || probedConcrete, probedValid);
  let hasWell = !posed && onSidewalk;
  let isBranch = isStem && !isWell && aux > 0.5;
  let clumpId = u32(in.normClump.w + 0.5) & 31u;
  let alive = (isStem || ((in.clumpMask & (1u << clumpId)) != 0u)) && (!isWell || hasWell) && (!isBranch || height >= 14.0);

  if (alive) {
    var localPos = in.posAo.xyz;
    let localN = in.normClump.xyz;
    let angle = in.posYaw.w * TREE_TWO_PI;
    let cosA = cos(angle);
    let sinA = sin(angle);
    let treeRand = treeHash(in.info.z);
    let treeVal = treeHash(in.info.z ^ 0x51f15e5u);

    var rotPos = vec3f(0.0);
    var rotN = vec3f(0.0, 1.0, 0.0);
    if (isWell) {
      // Slope-aligned urban tree well: shear Y along the local sidewalk grade so all 4 curb edges sit 100% flush.
      let effWellR = max(rBase, select(clamp(height * 0.020, 1.35, 2.55), clamp(height * 0.021, 1.40, 2.75), form < 5u));
      let wellHalf = clamp(max(effWellR * 2.5, effWellR + 3.0), 6.2, 8.2);
      let sx = localPos.x * wellHalf;
      let sz = localPos.z * wellHalf;
      let wx = sx * cosA - sz * sinA;
      let wz = sx * sinA + sz * cosA;
      let slopeLift = wx * wellSlope.x + wz * wellSlope.y + wellLift;
      rotPos = vec3f(wx, localPos.y + slopeLift, wz);
      let rnx = localN.x * cosA - localN.z * sinA;
      let rnz = localN.x * sinA + localN.z * cosA;
      let tiltedN = vec3f(rnx - localN.y * wellSlope.x, localN.y, rnz - localN.y * wellSlope.y);
      rotN = normalize(tiltedN);
    } else if (isStem) {
      // Species-distinct trunk girth & lower visible recursive scaffold branching across all 7 real SF species:
      //   0 broadleaf: balanced urban | 1 plane: wide architectural | 2 ficus: gnarled spreading
      //   3 gum: tall open-then-weeping | 4 cypress: windswept horizontal | 5 fan: slender | 6 feather: stout
      let palmGirth = select(select(1.0, 1.24, form == 6u), 0.88, form == 5u);
      var branchSpread = 1.0;
      var branchRise = 1.0;
      var branchDroop = 0.0;
      var windDrift = 0.0;
      if (isBranch) {
        let radialDist = length(localPos.xz);
        let outBlend = smoothstep(0.55, 2.35, radialDist);
        if (form == 1u) {
          branchSpread = 1.28;
          branchRise = 0.92;
        } else if (form == 2u) {
          branchSpread = 1.14;
          branchRise = 0.80;
          let gnarl = sin(localPos.y * 10.0 + treeRand * TREE_TWO_PI) * 0.26 * outBlend;
          localPos.x += gnarl;
          localPos.z -= gnarl * 0.7;
        } else if (form == 3u) {
          branchSpread = 1.08;
          branchRise = 1.16;
          // Continuous radial droop along outer eucalyptus boughs and twigs (zero crack at branch forks).
          branchDroop = -0.018 * max(radialDist - 2.6, 0.0);
        } else if (form == 4u) {
          branchSpread = 1.32;
          branchRise = 0.66;
          windDrift = 0.95 * outBlend * clamp(localPos.y - 0.42, 0.0, 0.65);
        }
        let yDelta = localPos.y - 0.44;
        localPos = vec3f(
          localPos.x * branchSpread + windDrift,
          0.44 + yDelta * branchRise + branchDroop,
          localPos.z * branchSpread,
        );
      }
      // Realistic urban street-tree girth floor: prevents Embarcadero toothpicks without bloating tall Clay St trunks (<=0.275 m radius).
      let minTrunkR = select(clamp(height * 0.020, 1.35, 2.55), clamp(height * 0.021, 1.40, 2.75), form < 5u);
      let effR = max(rBase, minTrunkR) * palmGirth;
      let lean = in.extents.z;
      let sx = localPos.x * effR;
      let sy = localPos.y * height;
      let sz = localPos.z * effR;
      let uY = clamp(localPos.y, 0.0, 1.0);
      let leanOff = lean * uY * uY;
      rotPos = vec3f(sx * cosA - sz * sinA + cosA * leanOff, sy, sx * sinA + sz * cosA + sinA * leanOff);
      let invN = vec3f(localN.x / effR, localN.y / height, localN.z / effR);
      let rnX = invN.x * cosA - invN.z * sinA;
      let rnZ = invN.x * sinA + invN.z * cosA;
      let slope = (2.0 * lean * uY) / height;
      rotN = normalize(vec3f(rnX, invN.y - slope * (rnX * cosA + rnZ * sinA), rnZ));
    } else {
      let palmMinY = max(14.5, max(in.extents.x, in.extents.z) * 0.66);
      let ext = select(max(in.extents, vec3f(0.05)), max(in.extents, vec3f(18.5, palmMinY, 18.5)), part == 3u);
      let sp = localPos * ext;
      rotPos = vec3f(sp.x * cosA - sp.z * sinA, sp.y, sp.x * sinA + sp.z * cosA);
      let invN = localN / ext;
      rotN = normalize(vec3f(invN.x * cosA - invN.z * sinA, invN.y, invN.x * sinA + invN.z * cosA));
    }

    let hasField = shadeExtra.windInfo.z > 0.001;
    let curTime = select(u.timeSec, shadeExtra.windState.x, hasField);
    let prevTime = select(u.prevTimeSec, shadeExtra.windState.y, hasField);
    let swayCur = treeWindSway(in.info.z, clumpId, part, subKind, localPos, in.uvMeta.xy, in.extents, curTime);
    let swayPrev = treeWindSway(in.info.z, clumpId, part, subKind, localPos, in.uvMeta.xy, in.extents, prevTime);

    let pose = u.poses[min(in.info.x, ${MAX_DOWN - 1}u)];
    let placed = in.posYaw.xyz + rotPos;
    let windTakes = select(1.0, 0.25, posed);
    let baseCur = select(placed + u.shift, pose.at.xyz + treeTurned(pose.turn, placed), posed);
    let basePrev = select(placed + u.shift + u.eyeDelta, pose.atWas.xyz + treeTurned(pose.turnWas, placed), posed);
    rotN = select(rotN, treeTurned(pose.turn, rotN), posed);
    let pCur = baseCur + swayCur * windTakes;
    let pPrev = basePrev + swayPrev * windTakes;
    let d = dot(pCur, u.forward);
    let clip = vec4f(
      dot(pCur, u.right) / (u.tanHalf * u.aspect),
      dot(pCur, u.up) / u.tanHalf,
      TREE_NEAR / u.fineScale,
      d,
    );

    out.curClip = clip;
    out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);
    out.prevClip = u.prevViewProj * vec4f(pPrev, 1.0);
    out.receiver = pCur * u.fineScale;
    out.normal = rotN;

    let baseCol = treeDecodeBaseColor(in.info.w, isStem && !isWell);
    let clumpRand = treeHash(in.info.z ^ (clumpId * 0x9e3779b9u));
    if (subKind == ${TREE_SUB_KIND.wellLeaf}u) {
      // Warm autumn ochre / dry olive scattered fallen leaves on the tree-well soil bed.
      let leafBase = treeDecodeBaseColor(in.info.w, false);
      let dryOchre = vec3f(0.28, 0.17, 0.055);
      let dryOlive = mix(leafBase * 0.72, vec3f(0.16, 0.19, 0.065), 0.55);
      out.albedo = mix(dryOchre, dryOlive, aux);
    } else if (isWell) {
      out.albedo = vec3f(1.0);
    } else if (isStem) {
      let rootShade = mix(0.68, 1.0, smoothstep(-0.04, 0.24, localPos.y));
      out.albedo = baseCol * ((0.90 + 0.18 * treeRand) * rootShade);
    } else {
      // Naturalistic SF urban botanical greens (deep forest / olive / sage — never harsh neon lime)
      // with rich neighbour-to-neighbour tree hue & luminance variety across the same street.
      let crownH = clamp(localPos.y * 0.5 + 0.5, 0.0, 1.0);
      let outerTuft = smoothstep(0.42, 0.94, length(localPos)) * crownH;
      let sfNatural = vec3f(0.84, 0.90, 0.78);
      let warmOlive = vec3f(1.06, 0.96, 0.80);
      let deepForest = vec3f(0.82, 0.94, 0.84);
      let coolSage = vec3f(0.84, 0.95, 0.98);
      let treeHue = select(
        mix(warmOlive, deepForest, treeRand * 2.0),
        mix(deepForest, coolSage, (treeRand - 0.5) * 2.0),
        treeRand > 0.5,
      );
      let treeValue = 0.84 + 0.30 * treeVal;
      var speciesTint = vec3f(1.0);
      if (form == 1u) {
        speciesTint = vec3f(1.02, 1.01, 0.88); // London plane: warm naturalistic sycamore olive-green
      } else if (form == 2u) {
        speciesTint = vec3f(0.80, 0.93, 0.80); // Ficus: lush deep glossy emerald
      } else if (form == 3u) {
        speciesTint = vec3f(0.84, 0.97, 1.08); // Eucalyptus: silvery coastal blue-green sage
      } else if (form == 4u) {
        speciesTint = vec3f(0.72, 0.87, 0.85); // Monterey cypress: dark coastal blue-green
      } else if (form == 5u) {
        speciesTint = vec3f(1.04, 1.00, 0.84); // Fan palm: sun-warm olive fronds
      } else if (form == 6u) {
        speciesTint = vec3f(0.90, 1.02, 0.84); // Feather date palm: rich botanical emerald
      }
      let chloroShift = mix(vec3f(0.88, 0.94, 0.89), vec3f(1.08, 1.04, 0.86), crownH);
      let oliveSun = mix(vec3f(1.0), vec3f(1.07, 1.03, 0.84), outerTuft * (0.4 + 0.6 * clumpRand));
      let tuftLum = 0.88 + 0.24 * mix(clumpRand, aux, 0.55);
      let rawLeafAlbedo = baseCol * sfNatural * treeHue * treeValue * speciesTint * chloroShift * oliveSun * tuftLum;
      // Gently desaturate (~12% broadleaf, ~7% palm) toward authentic dusty SF olive/forest/sage greens.
      let leafLuma = dot(rawLeafAlbedo, vec3f(0.2126, 0.7152, 0.0722));
      out.albedo = mix(rawLeafAlbedo, vec3f(leafLuma), select(0.12, 0.07, part == 3u));
    }

    var lampIrr = vec3f(0.0);
    if (localLights.info.x > 0u && g.day < 0.85) {
      lampIrr = localIrradiance(g.eye + out.receiver, rotN, 0.95);
    }
    out.lamp = lampIrr;
    out.uvAoY = vec4f(in.uvMeta.x, in.uvMeta.y, in.posAo.w, localPos.y);
    out.cardRand = vec2f(treeRand, aux);
    out.metaIds = vec4u(part, subKind, form, in.info.z & 0xffffu);
  }

  return out;
}

fn evalTreeColor(in: TreeOut, frontFacing: bool, alphaClip: bool) -> vec4f {
  // Compute screen-space derivatives in uniform control flow BEFORE any conditional branch or discard.
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);

  let part = in.metaIds.x;
  let subKind = in.metaIds.y;
  let form = in.metaIds.z;
  let isStem = part == 1u;
  let isPalm = part == 3u;
  let isBark = subKind == ${TREE_SUB_KIND.bark}u;
  let isSoil = subKind == ${TREE_SUB_KIND.wellSoil}u;
  let isConcrete = subKind == ${TREE_SUB_KIND.wellConcrete}u;
  let isWellLeaf = subKind == ${TREE_SUB_KIND.wellLeaf}u;
  let isFoliage = subKind <= ${TREE_SUB_KIND.leafPalm}u || isWellLeaf;
  let isTiled = isBark || isSoil || isConcrete;

  // Map subKind (0..8) into the 4x2 atlas with exact 1/16 gutter protection and capped mip gradients so tiles never bleed.
  let tileIdx = select(subKind, 0u, isWellLeaf);
  let tileCol = f32(tileIdx & 3u);
  let tileRow = f32(tileIdx >> 2u);
  let cellW = 0.25;
  let cellH = 0.5;
  let gx = cellW * TREE_GUTTER;
  let gy = cellH * TREE_GUTTER;
  let innerSpan = vec2f(cellW - 2.0 * gx, cellH - 2.0 * gy);
  let tileOrigin = vec2f(tileCol * cellW + gx, tileRow * cellH + gy);
  let localUv = select(clamp(in.uvAoY.xy, vec2f(0.0), vec2f(1.0)), fract(in.uvAoY.xy), isTiled);
  let atlasUv = tileOrigin + localUv * innerSpan;

  let rawGx = dUvDx * innerSpan;
  let rawGy = dUvDy * innerSpan;
  let maxG = select(0.03125, 0.015625, isTiled);
  let gLen = max(length(rawGx), length(rawGy));
  let gScale = select(1.0, maxG / gLen, gLen > maxG);
  let texAlb = textureSampleGrad(treeAlbedoTex, treeAtlasSampler, atlasUv, rawGx * gScale, rawGy * gScale);
  let texNr = textureSampleGrad(treeNormRoughTex, treeAtlasSampler, atlasUv, rawGx * gScale, rawGy * gScale);

  // Alpha-clipped botanical foliage cards & fallen well leaves (coverage-preserving mips keep distant crowns full).
  if (alphaClip && texAlb.a < ${TREE_ALPHA_CUTOFF.toFixed(2)}) { discard; }

  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let worldDist = length(ray) * max(in.curClip.w, 0.0);
  let dist = worldDist * u.fineScale;
  let fadeStart = max(u.reach - ${TREE_FADE}.0, 1.0);
  if (worldDist > fadeStart) {
    let fadeFrac = clamp((u.reach - worldDist) / ${TREE_FADE}.0, 0.0, 1.0);
    if (fadeFrac <= 0.001 || treeBayer4x4(in.pos.xy) > fadeFrac) { discard; }
  }

  let texLin = treeSrgbToLinear(texAlb.rgb);
  let nBase = normalize(in.normal);
  let tbn = treeCotangentFrame(nBase, dPosDx, dPosDy, dUvDx, dUvDy);
  let tnXY = texNr.rg * 2.0 - 1.0;

  let rain = clamp(g.weather.x, 0.0, 1.0);
  let wet = smoothstep(0.02, 0.85, rain);

  var n = nBase;
  var albedo = in.albedo;
  var rough = 0.62;
  var ao = clamp(in.uvAoY.z, 0.25, 1.0);
  var specAo = ao;
  var translucency = 0.0;

  if (isBark) {
    // Species-authentic SF bark albedo, mottling/peeling/rings/diamonds, and normal-map relief.
    var barkMod = vec3f(1.0, 0.97, 0.93);
    var normStr = 1.0;
    var dryR = clamp(texNr.b, 0.78, 0.95);
    let seedShift = f32(in.metaIds.w) * 0.013;
    if (form == 1u) {
      // London plane: pale mottled olive-tan / cream exfoliating sycamore bark patches
      let patchWave = sin(in.uvAoY.x * 7.5 + seedShift) * cos(in.uvAoY.y * 4.2 - seedShift * 1.7)
        + 0.5 * sin(in.uvAoY.x * 13.0 - in.uvAoY.y * 6.5 + seedShift);
      let mottle = smoothstep(-0.25, 0.55, patchWave);
      barkMod = mix(vec3f(0.84, 0.88, 0.72), vec3f(1.56, 1.48, 1.26), mottle);
      dryR = mix(0.86, 0.74, mottle);
      normStr = mix(0.85, 0.52, mottle);
    } else if (form == 2u) {
      // Ficus: smooth warm grey bark
      barkMod = vec3f(1.18, 1.15, 1.10);
      dryR = 0.78;
      normStr = 0.55;
    } else if (form == 3u) {
      // Eucalyptus: pale silvery-cream & warm cinnamon peeling bark ribbons
      let strip = smoothstep(-0.15, 0.55, sin(in.uvAoY.x * 14.0 + sin(in.uvAoY.y * 2.6 + seedShift) * 1.8));
      barkMod = mix(vec3f(1.18, 0.92, 0.70), vec3f(1.68, 1.62, 1.48), strip);
      dryR = mix(0.82, 0.72, strip);
      normStr = 0.65;
    } else if (form == 4u) {
      // Monterey cypress: dark weathered coastal deeply fissured bark
      barkMod = vec3f(0.66, 0.63, 0.60);
      dryR = 0.93;
      normStr = 1.22;
    } else if (form == 5u) {
      // Fan palm: slender horizontal growth-ringed warm grey-tan trunk
      let ring = 0.84 + 0.18 * sin(in.uvAoY.y * 26.0 + seedShift);
      barkMod = vec3f(1.12, 1.05, 0.94) * ring;
      dryR = 0.88;
      normStr = 0.90;
    } else if (form == 6u) {
      // Feather Canary Island date palm: stouter diamond leaf-scar boot lattice
      let d1 = abs(fract(in.uvAoY.x * 4.5 + in.uvAoY.y * 2.8) - 0.5);
      let d2 = abs(fract(in.uvAoY.x * 4.5 - in.uvAoY.y * 2.8) - 0.5);
      let diam = smoothstep(0.16, 0.62, d1 + d2);
      barkMod = vec3f(0.96, 0.88, 0.76) * mix(0.68, 1.18, diam);
      dryR = 0.90;
      normStr = 1.18;
    }
    let bTn = normalize(vec3f(tnXY * normStr, sqrt(max(1.0 - dot(tnXY, tnXY), 0.08))));
    n = normalize(tbn * bTn);
    albedo = in.albedo * (texLin * 1.32) * barkMod * mix(1.0, 0.62, wet);
    rough = mix(dryR, 0.46, wet);
    ao = clamp(in.uvAoY.z * mix(0.48, 1.0, texNr.a), 0.20, 1.0);
    specAo = ao;
  } else if (isConcrete) {
    // Light weathered SF sidewalk concrete tree-well curb matching urban pavement PBR (~0.58-0.65 sRGB dry).
    let cTn = normalize(vec3f(tnXY * 0.68, sqrt(max(1.0 - dot(tnXY, tnXY), 0.12))));
    n = normalize(tbn * cTn);
    albedo = texLin * 1.06 * mix(1.0, 0.68, wet);
    rough = mix(clamp(texNr.b, 0.76, 0.86), 0.42, wet);
    ao = clamp(in.uvAoY.z * mix(0.78, 1.0, texNr.a), 0.42, 1.0);
    specAo = mix(ao, 1.0, wet * 0.18);
  } else if (isSoil) {
    // Rich dark organic tree-well soil + scattered fallen leaf flecks with grounded root-contact AO (never black plate).
    let sTn = normalize(vec3f(tnXY * 0.82, sqrt(max(1.0 - dot(tnXY, tnXY), 0.12))));
    n = normalize(tbn * sTn);
    albedo = texLin * 1.12 * mix(1.0, 0.55, wet);
    rough = mix(clamp(texNr.b, 0.86, 0.95), 0.48, wet);
    ao = clamp(in.uvAoY.z * mix(0.58, 1.0, texNr.a), 0.28, 1.0);
    specAo = mix(ao, 1.0, wet * 0.12);
  } else if (isWellLeaf) {
    // Scattered alpha-clipped fallen leaves resting on the recessed soil pan.
    let flipSign = select(-1.0, 1.0, frontFacing);
    let lTn = normalize(vec3f(tnXY * (0.20 * flipSign), 1.0));
    n = normalize(tbn * lTn);
    albedo = in.albedo * (texLin * 1.25) * mix(1.0, 0.76, wet);
    rough = mix(0.68, 0.44, wet);
    ao = clamp(in.uvAoY.z * 0.88, 0.38, 0.94);
    specAo = ao * 0.80;
  } else {
    // Botanical double-sided fine-leaf cards & palm fronds (zero painted brown twigs):
    // Keep volumetric spherical crown normal dominant so wet & dry foliage NEVER blows out flat card planes!
    let flipSign = select(-1.0, 1.0, frontFacing);
    let leafTn = normalize(vec3f(tnXY * (0.14 * flipSign), 1.0));
    let nDetail = normalize(tbn * leafTn);
    n = normalize(mix(nBase, nDetail, 0.55));
    albedo = in.albedo * (texLin * 1.14) * mix(1.0, 0.84, wet);
    var dryLeafR = select(0.62, 0.54, isPalm);
    var wetLeafR = select(0.46, 0.44, isPalm);
    if (form == 2u) {
      dryLeafR = 0.50;
      wetLeafR = 0.42;
    } else if (form == 3u) {
      dryLeafR = 0.64;
      wetLeafR = 0.48;
    } else if (form == 4u) {
      dryLeafR = 0.76;
      wetLeafR = 0.54;
    }
    let texRoughBias = clamp(texNr.b, 0.42, 0.90) - 0.60;
    rough = mix(clamp(dryLeafR + texRoughBias * 0.30, 0.46, 0.88), wetLeafR, wet);
    let crownGrad = mix(0.78, 1.0, smoothstep(-0.85, 0.85, in.uvAoY.w));
    ao = clamp(in.uvAoY.z * crownGrad, 0.44, 1.0);
    // Keep rain-wet underside foliage strictly shaded (never lift dark underside specAo into chalky slate-grey).
    specAo = ao * mix(0.88, 0.70, wet);
    translucency = texNr.a * select(1.0, 0.58, form == 4u);
  }

  let receiver = g.eye + in.receiver;
  var sunVis = 1.0;
  let rawNdl = dot(n, g.sun);
  let ndl = max(rawNdl, 0.0);
  if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u) {
    let s = sunlit(receiver, n, 0u);
    if (s >= 0.0) { sunVis = s; }
  }
  // Soft wrap-diffuse on botanical foliage keeps shadowed undersides rich deep green instead of crushing black.
  let wrapNdl = clamp((rawNdl + 0.26) / 1.26, 0.0, 1.0);
  let direct = select(ndl, mix(ndl, wrapNdl, 0.50), isFoliage && !isWellLeaf) * sunVis;

  skyShIrr = surfaceSkySH(n);
  // Shade wet foliage with smooth spherical crown normal so GGX highlights wrap organically across the crown (zero white card blobs).
  let nShade = select(n, normalize(mix(nBase, n, 0.35)), isFoliage && !isWellLeaf && wet > 0.05);
  var col = shadePbrAo(albedo, nShade, rd, g.sun, direct, ao, vec3f(ao), specAo, rough, 0.0, 0.0);

  // Subtle multi-scatter canopy fill lifts shaded undersides into rich deep botanical green rather than black.
  if (isFoliage && !isWellLeaf) {
    let scatterWrap = clamp((dot(nBase, g.sun) + 0.45) / 1.45, 0.0, 1.0);
    col += albedo * (g.lightFill.rgb * 0.14 + g.lightSun.rgb * (0.08 * scatterWrap * sunVis) * g.day) * ao;
  }

  // Restrained satin rain sheen on upward-facing outer leaf clusters (capped <= 0.04, strictly spherical crown normal).
  if (isFoliage && !isWellLeaf && wet > 0.001) {
    let nCrown = normalize(mix(nBase, n, 0.30));
    let ndv = max(dot(nCrown, -rd), 0.05);
    let omNdv = 1.0 - ndv;
    let omNdv2 = omNdv * omNdv;
    let fres = min(0.04 + 0.96 * (omNdv2 * omNdv2 * omNdv), 0.35);
    let refl = reflect(rd, nCrown);
    let skyExposure = smoothstep(0.08, 0.75, nCrown.y) * smoothstep(0.45, 0.95, in.uvAoY.z);
    let skyUp = smoothstep(0.0, 0.85, refl.y);
    let wetSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
    let rawSkyGlint = mix(g.lightFill.rgb, wetSky, 0.40) * skyUp * skyExposure * (0.015 + 0.055 * fres) * select(1.0, 1.10, isPalm);
    let skyGlint = min(rawSkyGlint, vec3f(0.04));
    let lampGlint = min(in.lamp * (0.02 + 0.05 * fres) * skyExposure, vec3f(0.05));
    col += (skyGlint + lampGlint) * wet * specAo;
  }

  // Warm golden-green backlit subsurface translucency & sunlit outer-leaf rim glow.
  if (isFoliage && !isWellLeaf && g.day > 0.02) {
    let vds = clamp(dot(rd, g.sun), 0.0, 1.0);
    let backTrans = (vds * vds * sqrt(vds)) * 0.78 + max(dot(-nBase, g.sun), 0.0) * 0.42;
    let rimEdge = pow(1.0 - max(dot(nBase, -rd), 0.0), 1.6) * 0.32 * clamp(dot(nBase, g.sun) + 0.5, 0.0, 1.0);
    let backEdge = 0.42 + 0.58 * smoothstep(0.44, 0.94, in.uvAoY.z);
    let sssTint = mix(vec3f(1.52, 1.58, 0.44), vec3f(1.32, 1.42, 0.58), shadeExtra.skyReflect.z);
    let sunTop = smoothstep(-0.30, 0.80, in.uvAoY.w) * (0.42 + 0.58 * smoothstep(0.44, 0.94, in.uvAoY.z));
    let warmBounce = direct * sunTop * (1.0 - 0.55 * wet) * 0.42 * translucency;
    let warmTint = vec3f(1.36, 1.42, 0.48);
    col += g.lightSun.rgb * albedo * (sssTint * (backTrans + rimEdge) * backEdge * sunVis * translucency * 0.95 + warmTint * warmBounce) * g.day;
  }

  let lampScale = select(${LEAF_LAMP.toFixed(2)}, 0.85, !isFoliage || isWellLeaf);
  col += albedo * in.lamp * lampScale;

  let nightAmt = nightT2();
  if (isFoliage && !isWellLeaf && nightAmt > 0.001) {
    let standIn = smoothstep(580.0, 1200.0, dist);
    col += leafNight(albedo, n, receiver, standIn) * clamp(nightAmt * 1.4, 0.0, 1.0) * 0.55;
  }

  let uv = ndc * vec2f(0.5, -0.5) + 0.5;
  col = surfaceAir(col, hazeColour(rd), rd, dist, uv);
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

fn evalTreeVelocity(in: TreeOut) -> vec2f {
  var vel = vec2f(0.0);
  if (u.hasPrevCam >= 0.5) {
    if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) {
      vel = vec2f(2.0, 2.0);
    } else {
      let curNdc = in.curClip.xy / in.curClip.w;
      let prevNdc = in.prevClip.xy / in.prevClip.w;
      let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
      let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      vel = prevUV - curUV;
    }
  }
  return vel;
}

@fragment fn fs_opaque(in: TreeOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  return evalTreeColor(in, ff, false);
}

@fragment fn fs_opaque_vel(in: TreeOut, @builtin(front_facing) ff: bool) -> TreeVelOut {
  let col = evalTreeColor(in, ff, false);
  return TreeVelOut(col, evalTreeVelocity(in));
}

@fragment fn fs_foliage(in: TreeOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  return evalTreeColor(in, ff, true);
}

@fragment fn fs_foliage_vel(in: TreeOut, @builtin(front_facing) ff: bool) -> TreeVelOut {
  let col = evalTreeColor(in, ff, true);
  return TreeVelOut(col, evalTreeVelocity(in));
}
`

interface TreePipelines {
  readonly bgl0: GPUBindGroupLayout
  readonly bgl1: GPUBindGroupLayout
  readonly opaque: GPURenderPipeline
  readonly opaqueVel: GPURenderPipeline
  readonly foliage: GPURenderPipeline
  readonly foliageVel: GPURenderPipeline
}

const treePipelineMemo = new WeakMap<GPUDevice, Map<string, Promise<TreePipelines>>>()

function treePipelinesFor(device: GPUDevice, format: GPUTextureFormat): Promise<TreePipelines> {
  let byFormat = treePipelineMemo.get(device)
  if (!byFormat) {
    byFormat = new Map()
    treePipelineMemo.set(device, byFormat)
  }
  let made = byFormat.get(format)
  if (!made) {
    made = buildTreePipelines(device, format)
    byFormat.set(format, made)
    made.catch(() => { if (byFormat.get(format) === made) byFormat.delete(format) })
  }
  return made
}

async function buildTreePipelines(device: GPUDevice, format: GPUTextureFormat): Promise<TreePipelines> {
  const module = await shader(device, 'street-trees', streetTreeWgsl())
  const bgl0 = device.createBindGroupLayout({
    label: 'street-trees-own',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  const bgl1 = device.createBindGroupLayout({
    label: 'street-trees-world',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 6, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'street-trees', bindGroupLayouts: [bgl0, bgl1] })
  const vertexBuffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: VERTEX_WORDS * 4,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x4' },
        { shaderLocation: 1, offset: 16, format: 'float32x4' },
        { shaderLocation: 2, offset: 32, format: 'float32x4' },
      ],
    },
    {
      arrayStride: INSTANCE_WORDS * 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 3, offset: 0, format: 'float32x4' },
        { shaderLocation: 4, offset: 16, format: 'float32x3' },
        { shaderLocation: 5, offset: 28, format: 'uint32' },
        { shaderLocation: 6, offset: 32, format: 'uint32x4' },
      ],
    },
  ]
  const depthStencil: GPUDepthStencilState = {
    format: DEPTH,
    depthWriteEnabled: true,
    depthCompare: 'greater',
  }
  const [opaque, opaqueVel, foliage, foliageVel] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque-vel',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage-vel',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
  ])
  return { bgl0, bgl1, opaque, opaqueVel, foliage, foliageVel }
}

/** Compiles all four street-tree pipelines (opaque + alpha-clipped foliage, color + TAA velocity) once per `(device, format)`. */
export async function warmStreetTreePipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  await treePipelinesFor(device, format)
}

function buildTreeLooksData(): Float32Array<ArrayBuffer> {
  const out = new Float32Array(TREE_LOOKS_FLOATS)
  const pal = palette()
  const mats = materials()
  out.set(pal, 0)
  // LEAVES = material 13, WOOD = material 10 (march/materials.ts, 8 floats per row).
  out[256 * 4 + 0] = mats[13 * 8 + 0]
  out[256 * 4 + 1] = mats[13 * 8 + 1]
  out[256 * 4 + 2] = mats[13 * 8 + 2]
  out[256 * 4 + 3] = 1
  out[257 * 4 + 0] = mats[10 * 8 + 0]
  out[257 * 4 + 1] = mats[10 * 8 + 1]
  out[257 * 4 + 2] = mats[10 * 8 + 2]
  out[257 * 4 + 3] = 1
  return out
}

export async function createStreetTreeView(
  device: GPUDevice,
  format: GPUTextureFormat,
  options?: { readonly tier?: StreetTreeTier },
): Promise<StreetTreeView> {
  const tier: StreetTreeTier = options?.tier ?? 'desktop'
  const isPhone = tier === 'phone'
  const budget = TREE_BUDGETS[tier]
  const maxInstances = budget.instances
  const [nearDist, midDist] = LOD_DISTANCES[tier]
  const nearD2 = nearDist * nearDist
  const midD2 = midDist * midDist
  const nearBuckets = isPhone ? NEAR_BUCKET_PHONE : NEAR_BUCKET_DESKTOP
  const midBuckets = isPhone ? FAR_BUCKET_PHONE : MID_BUCKET_DESKTOP
  const farBuckets = isPhone ? FAR_BUCKET_PHONE : FAR_BUCKET_DESKTOP

  const { bgl0, bgl1, opaque, opaqueVel, foliage, foliageVel } = await treePipelinesFor(device, format)
  const templates = buildStreetTreeTemplates()
  const atlas = createStreetTreeAtlas(device, tier)

  const meshBytes = templates.words.byteLength
  const instanceBytes = maxInstances * INSTANCE_WORDS * 4
  const uniformBytes = UNIFORM_BYTES + TREE_LOOKS_BYTES
  const totalBufferBytes = meshBytes + instanceBytes + uniformBytes

  const meshBuffer = device.createBuffer({
    label: 'street-trees-mesh',
    size: meshBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(meshBuffer, 0, templates.words)

  const instanceBuffer = device.createBuffer({
    label: 'street-trees-inst',
    size: instanceBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })

  const uniformBuffer = device.createBuffer({
    label: 'street-trees-u',
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  const looksBuffer = device.createBuffer({
    label: 'street-trees-looks',
    size: TREE_LOOKS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(looksBuffer, 0, buildTreeLooksData())

  const skyClampSampler = device.createSampler({
    label: 'street-trees-aerial',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  const ownBindGroup = device.createBindGroup({
    label: 'street-trees-own',
    layout: bgl0,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: looksBuffer } },
      { binding: 2, resource: atlas.albedoView },
      { binding: 3, resource: atlas.normRoughView },
      { binding: 4, resource: atlas.sampler },
    ],
  })

  const veil = createTreeVeil(device, { tier, reach: budget.reach - TREE_FADE })
  const stamped = new Map<string, { words: Int32Array; slots: Int32Array; drawn: Uint8Array }>()
  let veiledWorld: StreetTreeWorld | null = null

  let boundWorld: {
    globals: GPUBuffer
    shadeExtra: GPUBuffer
    aerialView: GPUTextureView
    sunAll: GPUTextureView
    skySh: GPUBuffer
    localLights: GPUBuffer
    group: GPUBindGroup
  } | null = null

  const worldGroupFor = (world: StreetTreeWorld): GPUBindGroup => {
    const sunAll = world.sun.all
    const localBuf = world.localLights.buffer
    if (
      !boundWorld ||
      boundWorld.globals !== world.globals ||
      boundWorld.shadeExtra !== world.shadeExtra ||
      boundWorld.aerialView !== world.aerialView ||
      boundWorld.sunAll !== sunAll ||
      boundWorld.skySh !== world.skySh ||
      boundWorld.localLights !== localBuf
    ) {
      boundWorld = {
        globals: world.globals,
        shadeExtra: world.shadeExtra,
        aerialView: world.aerialView,
        sunAll,
        skySh: world.skySh,
        localLights: localBuf,
        group: device.createBindGroup({
          label: 'street-trees-world',
          layout: bgl1,
          entries: [
            { binding: 0, resource: { buffer: world.globals } },
            { binding: 1, resource: { buffer: world.shadeExtra } },
            { binding: 2, resource: world.aerialView },
            { binding: 3, resource: skyClampSampler },
            { binding: 4, resource: sunAll },
            { binding: 5, resource: { buffer: world.skySh } },
            { binding: 6, resource: { buffer: localBuf } },
          ],
        }),
      }
    }
    return boundWorld.group
  }

  // Pre-allocated CPU scratch buffers for zero per-frame heap allocations.
  const staging = new Uint32Array(maxInstances * INSTANCE_WORDS)
  const stagingF32 = new Float32Array(staging.buffer)
  const instanceBuckets = new Uint8Array(maxInstances)
  const bucketCounts = new Uint32Array(BUCKET_COUNT)
  const bucketOffsets = new Uint32Array(BUCKET_COUNT)
  const bucketCursor = new Uint32Array(BUCKET_COUNT)
  const draws: DrawBatch[] = Array.from({ length: MAX_DRAW_BATCHES }, () => ({
    opaque: false,
    vertexFirst: 0,
    vertexCount: 0,
    instanceFirst: 0,
    instanceCount: 0,
  }))
  const uData = new Float32Array(UNIFORM_FLOATS)
  const prevCamZero: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamZero,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }

  let destroyed = false
  let uploadedRevision = -1
  let uploadedCount = 0
  let activeDrawCount = 0
  let activeOpaqueDraws = 0
  let activeVertices = 0
  let instanceUploads = 0
  let lastSeconds = NaN
  let preparedWorldGroup: GPUBindGroup | null = null
  let preparedWriteVel = false

  const stats: StreetTreeViewStats = {
    get tier() { return tier },
    get drawn() { return uploadedCount },
    get draws() { return activeDrawCount },
    get vertices() { return activeVertices },
    get instanceUploads() { return instanceUploads },
    meshBytes,
    instanceBytes,
    uniformBytes,
    totalBufferBytes,
    veilBytes: veil.bytes,
    atlasBytes: atlas.bytes,
  }

  const drawnOf = (trees: StreetTrees, words: Int32Array, slots: Int32Array, count: number): Uint8Array => {
    const drawn = new Uint8Array(words.length / TREE_STRIDE), u = trees.uints
    for (let r = 0; r < drawn.length; r++) {
      const slot = r < slots.length ? slots[r] : -1
      if (slot === DOWN_SLOT) drawn[r] = 1
      if (slot < 0 || slot >= count) continue
      const j = slot * INSTANCE_WORDS, i = r * TREE_STRIDE
      if (u[j + 8] === words[i] >>> 0 && u[j + 9] === words[i + 1] >>> 0 && u[j + 10] === words[i + 9] >>> 0) drawn[r] = 1
    }
    return drawn
  }
  const stamp = (key: string, words: Int32Array, slots: Int32Array, drawn: Uint8Array) => {
    const columns = treeVeilColumns(words, drawn)
    if (columns) veil.stampTile(key, columns)
    else veil.clearTile(key)
    stamped.set(key, { words, slots, drawn })
  }
  const unveilDropped = (trees: StreetTrees, count: number) => {
    for (const [key, tile] of stamped) {
      const now = drawnOf(trees, tile.words, tile.slots, count)
      let kept = 0, lost = 0
      for (let r = 0; r < now.length; r++) {
        if (!tile.drawn[r]) now[r] = 0
        else if (now[r]) kept++
        else lost++
      }
      if (kept === 0) {
        veil.clearTile(key)
        stamped.delete(key)
      } else if (lost > 0) stamp(key, tile.words, tile.slots, now)
    }
    veil.upload(device.queue)
  }
  const veilUploaded = (trees: StreetTrees, count: number) => {
    for (const [key, tile] of trees.readyTiles) {
      const was = stamped.get(key), drawn = drawnOf(trees, tile.words, tile.slots, count)
      if (was && was.words === tile.words && was.slots === tile.slots && was.drawn.every((d, r) => d === drawn[r])) continue
      stamp(key, tile.words, tile.slots, drawn)
    }
  }

  const uploadInstances = (trees: StreetTrees, revision: number): void => {
    const count = Math.min(trees.count, maxInstances)
    bucketCounts.fill(0)
    const f = trees.floats
    const u = trees.uints
    const groups = trees.groups
    for (let gi = 0; gi < groups.length; gi++) {
      const grp = groups[gi]
      const end = Math.min(grp.first + grp.count, count)
      const bNear = nearBuckets[gi]
      const bMid = midBuckets[gi]
      const bFar = farBuckets[gi]
      for (let slot = grp.first; slot < end; slot++) {
        const j = slot * INSTANCE_WORDS
        const lies = u[j + 9] & POSED ? trees.poseAt(u[j + 8]) : null
        const dx = lies ? lies[0] - trees.anchorX : f[j]
        const dz = lies ? lies[2] - trees.anchorZ : f[j + 2]
        const d2 = dx * dx + dz * dz
        const bucket = d2 <= nearD2 ? bNear : d2 <= midD2 ? bMid : bFar
        instanceBuckets[slot] = bucket
        bucketCounts[bucket]++
      }
    }

    let running = 0
    let drawIdx = 0
    let opaqueCount = 0
    let verts = 0
    // Buckets 0..4 are opaque (trunks, branches, concrete wells), buckets 5..20 are alpha-clipped foliage.
    for (let b = 0; b < BUCKET_COUNT; b++) {
      const n = bucketCounts[b]
      bucketOffsets[b] = running
      bucketCursor[b] = running
      if (n > 0) {
        const range = templates.ranges[b]
        const batch = draws[drawIdx++]
        batch.opaque = range.opaque
        batch.vertexFirst = range.firstVertex
        batch.vertexCount = range.vertexCount
        batch.instanceFirst = running
        batch.instanceCount = n
        if (range.opaque) opaqueCount++
        verts += range.vertexCount * n
        running += n
      }
    }

    // Companion alpha-clipped scattered fallen well-leaf draws for L0 stems (broadleaf on all tiers, palms on desktop).
    const wellLeafRange = templates.ranges[WELL_LEAF_RANGE_INDEX]
    const wellLeafStemBuckets = isPhone ? [0] : [0, 1]
    for (const sb of wellLeafStemBuckets) {
      const n = bucketCounts[sb]
      if (n > 0) {
        const batch = draws[drawIdx++]
        batch.opaque = false
        batch.vertexFirst = wellLeafRange.firstVertex
        batch.vertexCount = wellLeafRange.vertexCount
        batch.instanceFirst = bucketOffsets[sb]
        batch.instanceCount = n
        verts += wellLeafRange.vertexCount * n
      }
    }

    for (let slot = 0; slot < count; slot++) {
      const b = instanceBuckets[slot]
      const dst = bucketCursor[b]++ * INSTANCE_WORDS
      const src = slot * INSTANCE_WORDS
      staging[dst + 0] = u[src + 0]
      staging[dst + 1] = u[src + 1]
      staging[dst + 2] = u[src + 2]
      staging[dst + 3] = u[src + 3]
      staging[dst + 4] = u[src + 4]
      staging[dst + 5] = u[src + 5]
      staging[dst + 6] = u[src + 6]
      staging[dst + 7] = u[src + 7]
      staging[dst + 8] = u[src + 8]
      staging[dst + 9] = u[src + 9]
      staging[dst + 10] = u[src + 10]
      staging[dst + 11] = u[src + 11]
    }

    unveilDropped(trees, count)
    if (count > 0) {
      device.queue.writeBuffer(instanceBuffer, 0, staging, 0, count * INSTANCE_WORDS)
      instanceUploads++
    }
    // Critical veil invariant (Slice A5): only mark uploaded AFTER queue.writeBuffer completes.
    uploadedRevision = revision
    uploadedCount = count
    activeDrawCount = drawIdx
    activeOpaqueDraws = opaqueCount
    activeVertices = verts
    trees.markUploaded(revision)
    veilUploaded(trees, count)
  }

  return {
    stats,
    prepare(to, view, trees, world, seconds, temporal) {
      if (destroyed) return false
      veil.setOrigin(view.eye[0], view.eye[2])
      const revision = trees.pack()
      if (revision !== uploadedRevision) {
        uploadInstances(trees, revision)
      }
      if (uploadedCount <= 0 || activeDrawCount <= 0) {
        preparedWorldGroup = null
        return false
      }
      if (veiledWorld !== world) {
        veiledWorld?.setTreeVeil(null)
        veiledWorld = world
      }
      if (!world.setTreeVeil(veil)) {
        preparedWorldGroup = null
        return false
      }

      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      const prevTimeSec = hasPrevCam && Number.isFinite(lastSeconds) ? lastSeconds : seconds
      lastSeconds = seconds

      // Subtract camera eye from tree anchor in f64 on CPU so GPU receives eye-relative f32.
      uData[0] = trees.anchorX - view.eye[0]
      uData[1] = -view.eye[1]
      uData[2] = trees.anchorZ - view.eye[2]
      uData[3] = view.tanHalf
      uData[4] = view.right[0]
      uData[5] = view.right[1]
      uData[6] = view.right[2]
      uData[7] = to.size[0] / Math.max(1, to.size[1])
      uData[8] = view.up[0]
      uData[9] = view.up[1]
      uData[10] = view.up[2]
      uData[11] = world.fineScale ?? 1
      uData[12] = view.forward[0]
      uData[13] = view.forward[1]
      uData[14] = view.forward[2]
      uData[15] = trees.budget.reach
      if (hasPrevCam) {
        uData[16] = view.eye[0] - prevView.eye[0]
        uData[17] = view.eye[1] - prevView.eye[1]
        uData[18] = view.eye[2] - prevView.eye[2]
        uData[19] = 1
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        uData.set(viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR), 24)
      } else {
        uData[16] = 0
        uData[17] = 0
        uData[18] = 0
        uData[19] = 0
        uData.fill(0, 24, 40)
      }
      uData[20] = temporal?.ndcJitter[0] ?? 0
      uData[21] = temporal?.ndcJitter[1] ?? 0
      uData[22] = seconds
      uData[23] = prevTimeSec

      const lying = trees.writePoses(uData, VIEW_FLOATS, view.eye, prevView?.eye ?? null)
      device.queue.writeBuffer(uniformBuffer, 0, uData, 0, VIEW_FLOATS + lying * POSE_FLOATS)
      preparedWorldGroup = worldGroupFor(world)
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      return true
    },
    record(pass) {
      if (destroyed || activeDrawCount <= 0 || !preparedWorldGroup) return
      pass.setBindGroup(0, ownBindGroup)
      pass.setBindGroup(1, preparedWorldGroup)
      pass.setVertexBuffer(0, meshBuffer)
      pass.setVertexBuffer(1, instanceBuffer)
      // 1. Opaque trunks, recursive branches & concrete tree wells (Early-Z, back-face culled).
      if (activeOpaqueDraws > 0) {
        pass.setPipeline(preparedWriteVel ? opaqueVel : opaque)
        for (let i = 0; i < activeOpaqueDraws; i++) {
          const d = draws[i]
          pass.draw(d.vertexCount, d.instanceCount, d.vertexFirst, d.instanceFirst)
        }
      }
      // 2. Double-sided alpha-clipped botanical leaf-card crowns, palm fronds & scattered fallen well leaves.
      if (activeDrawCount > activeOpaqueDraws) {
        pass.setPipeline(preparedWriteVel ? foliageVel : foliage)
        for (let i = activeOpaqueDraws; i < activeDrawCount; i++) {
          const d = draws[i]
          pass.draw(d.vertexCount, d.instanceCount, d.vertexFirst, d.instanceFirst)
        }
      }
    },
    warmDraw(encoder, ctx, world) {
      if (destroyed) return false
      const wGroup = worldGroupFor(world)
      const velPass = encoder.beginRenderPass({
        label: 'warmup-street-trees-vel',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      velPass.setBindGroup(0, ownBindGroup)
      velPass.setBindGroup(1, wGroup)
      velPass.setVertexBuffer(0, meshBuffer)
      velPass.setVertexBuffer(1, instanceBuffer)
      velPass.setPipeline(opaqueVel)
      velPass.draw(3, 1)
      velPass.setPipeline(foliageVel)
      velPass.draw(3, 1)
      velPass.end()

      const colPass = encoder.beginRenderPass({
        label: 'warmup-street-trees',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      colPass.setBindGroup(0, ownBindGroup)
      colPass.setBindGroup(1, wGroup)
      colPass.setVertexBuffer(0, meshBuffer)
      colPass.setVertexBuffer(1, instanceBuffer)
      colPass.setPipeline(opaque)
      colPass.draw(3, 1)
      colPass.setPipeline(foliage)
      colPass.draw(3, 1)
      colPass.end()
      return true
    },
    inViewTriangles(view, trees, aspect) {
      if (destroyed || activeDrawCount <= 0 || uploadedCount <= 0) return 0
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
      const rxv = view.right[0], ryv = view.right[1], rzv = view.right[2]
      const ux = view.up[0], uy = view.up[1], uz = view.up[2]
      const tanY = view.tanHalf
      const tanX = tanY * Math.max(0.25, aspect)
      const secX = Math.hypot(1, tanX)
      const secY = Math.hypot(1, tanY)
      const shiftX = trees.anchorX - view.eye[0]
      const shiftY = -view.eye[1]
      const shiftZ = trees.anchorZ - view.eye[2]
      const reach = trees.budget.reach
      let tris = 0
      for (let di = 0; di < activeDrawCount; di++) {
        const batch = draws[di]
        const batchTris = batch.vertexCount / 3
        const end = batch.instanceFirst + batch.instanceCount
        for (let inst = batch.instanceFirst; inst < end; inst++) {
          const j = inst * INSTANCE_WORDS
          const meta = staging[j + 9]
          const isStem = (meta & 255) === 1
          let px: number, py: number, pz: number
          if ((meta & POSED) !== 0) {
            const pose = trees.poseAt(staging[j + 8])
            if (!pose) continue
            px = pose[0] - view.eye[0]
            py = pose[1] - view.eye[1]
            pz = pose[2] - view.eye[2]
          } else {
            px = stagingF32[j] + shiftX
            py = stagingF32[j + 1] + shiftY
            pz = stagingF32[j + 2] + shiftZ
          }
          let rad: number
          if (isStem) {
            const halfH = stagingF32[j + 5] * 0.5
            py += halfH
            const lateral = Math.max(stagingF32[j + 4] * 6.5, 8.0) + Math.abs(stagingF32[j + 6])
            rad = Math.hypot(lateral, halfH + 4.0)
          } else {
            rad = Math.max(stagingF32[j + 4], stagingF32[j + 5], stagingF32[j + 6]) * 1.25
          }
          const fwd = px * fx + py * fy + pz * fz
          if (fwd + rad < 1 || fwd - rad > reach) continue
          const rightProj = px * rxv + py * ryv + pz * rzv
          if (Math.abs(rightProj) > fwd * tanX + rad * secX) continue
          const upProj = px * ux + py * uy + pz * uz
          if (Math.abs(upProj) > fwd * tanY + rad * secY) continue
          tris += batchTris
        }
      }
      return Math.round(tris)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      activeDrawCount = 0
      activeOpaqueDraws = 0
      uploadedCount = 0
      activeVertices = 0
      preparedWorldGroup = null
      boundWorld = null
      veiledWorld?.setTreeVeil(null)
      veiledWorld = null
      stamped.clear()
      veil.destroy()
      atlas.destroy()
      meshBuffer.destroy()
      instanceBuffer.destroy()
      uniformBuffer.destroy()
      looksBuffer.destroy()
    },
  }
}

export const STREET_TREE_UNIFORM_BYTES = {
  own: UNIFORM_BYTES,
  looks: TREE_LOOKS_BYTES,
  globals: GLOBALS_BYTES,
  shadeExtra: SHADE_EXTRA_BYTES,
  localLights: LIGHTS_BYTES,
} as const
