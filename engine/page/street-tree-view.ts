// Instanced GPU renderer for opaque faceted SF street trees, palms, and stems (#2647, Slice A4).
// Uploads static shared templates (lobeMesh, palmMesh, stemMesh across L0/L1/L2) once at init,
// streams packed 48-byte instances from StreetTrees only when upload revision changes, and draws
// inside SF's shared reversed-Z overlay pass with TAA velocity, sun-map shadows, sky SH, aerial
// haze/fog, 32-bit clump tear masking, and subtle wind sway. Strictly opaque (zero alpha-test).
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
  lobeMesh,
  palmMesh,
  stemMesh,
  VERTEX_WORDS,
  type LobeForm,
  type PalmForm,
  type TreeLod,
  type TreeMesh,
} from './street-tree-mesh.ts'
import { MAX_DOWN } from './fallen-trees.ts'
import {
  DOWN_SLOT,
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

/** Plaster & Chrome dry/wet vegetation surface finish parameters shared by WGSL and CPU tests (#2647, Slice A9). */
export const STREET_TREE_FINISH = {
  dryRough: { broadleaf: 0.65, palm: 0.55, bark: 0.88 },
  wetRough: { broadleaf: 0.42, palm: 0.36, bark: 0.52 },
  wetDarken: { leaf: 0.88, bark: 0.65 },
  wetWindDamp: 0.85,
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

// 20 unique (template, LOD) buckets matching StreetTrees.groups order:
//   0: broadleaf, 1: plane, 2: ficus, 3: gum, 4: cypress, 5: fan, 6: feather, 7: stem, 8: palmStem
// Plane shares broadleaf's L0/L1 mesh; all five lobe forms share L2; both stems share L2.
// Desktop emits <= 20 draws (L0: 8, L1: 8, L2: 4); phone emits <= 12 draws (L0: 8, L2: 4).
const BUCKET_COUNT = 20
const NEAR_BUCKET = [0, 0, 1, 2, 3, 4, 5, 6, 7] as const
const MID_BUCKET = [8, 8, 9, 10, 11, 12, 13, 14, 15] as const
const FAR_BUCKET = [16, 16, 16, 16, 16, 17, 18, 19, 19] as const

interface MeshRange {
  readonly firstVertex: number
  readonly vertexCount: number
}

interface DrawBatch {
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
  | { kind: 'lobe'; form: LobeForm; lod: TreeLod }
  | { kind: 'palm'; form: PalmForm; lod: TreeLod }
  | { kind: 'stem'; form: LobeForm | PalmForm; lod: TreeLod }
)[] = [
  // LOD 0 (0..7)
  { kind: 'lobe', form: 'broadleaf', lod: 0 },
  { kind: 'lobe', form: 'ficus', lod: 0 },
  { kind: 'lobe', form: 'gum', lod: 0 },
  { kind: 'lobe', form: 'cypress', lod: 0 },
  { kind: 'palm', form: 'fan', lod: 0 },
  { kind: 'palm', form: 'feather', lod: 0 },
  { kind: 'stem', form: 'broadleaf', lod: 0 },
  { kind: 'stem', form: 'fan', lod: 0 },
  // LOD 1 (8..15)
  { kind: 'lobe', form: 'broadleaf', lod: 1 },
  { kind: 'lobe', form: 'ficus', lod: 1 },
  { kind: 'lobe', form: 'gum', lod: 1 },
  { kind: 'lobe', form: 'cypress', lod: 1 },
  { kind: 'palm', form: 'fan', lod: 1 },
  { kind: 'palm', form: 'feather', lod: 1 },
  { kind: 'stem', form: 'broadleaf', lod: 1 },
  { kind: 'stem', form: 'fan', lod: 1 },
  // LOD 2 (16..19)
  { kind: 'lobe', form: 'broadleaf', lod: 2 },
  { kind: 'palm', form: 'fan', lod: 2 },
  { kind: 'palm', form: 'feather', lod: 2 },
  { kind: 'stem', form: 'broadleaf', lod: 2 },
]

let cachedTemplates: PackedTemplates | null = null

/** Builds and caches the compact concatenated static vertex buffer for all 20 (template, LOD) buckets. */
export function buildStreetTreeTemplates(): PackedTemplates {
  if (cachedTemplates) return cachedTemplates
  const meshes: TreeMesh[] = BUCKET_SPECS.map((spec) =>
    spec.kind === 'lobe'
      ? lobeMesh(spec.form, spec.lod)
      : spec.kind === 'palm'
        ? palmMesh(spec.form, spec.lod)
        : stemMesh(spec.form, spec.lod),
  )
  let totalWords = 0
  for (let i = 0; i < meshes.length; i++) totalWords += meshes[i].length
  const words = new Float32Array(totalWords)
  const ranges: MeshRange[] = []
  let offsetWords = 0
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i]
    words.set(m, offsetWords)
    ranges.push({ firstVertex: offsetWords / VERTEX_WORDS, vertexCount: m.length / VERTEX_WORDS })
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

/** Generates deterministic WGSL after boot selects the sun map size, keeping all local helpers single-exit. */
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
  @location(2) posYaw: vec4f,
  @location(3) extents: vec3f,
  @location(4) clumpMask: u32,
  @location(5) info: vec4u,
}

struct TreeOut {
  @builtin(position) pos: vec4f,
  @location(0) receiver: vec3f,
  @location(1) normal: vec3f,
  @location(2) albedo: vec3f,
  @location(3) curClip: vec4f,
  @location(4) prevClip: vec4f,
  @location(5) lamp: vec3f,
  @location(6) localAo: f32,
  @location(7) localY: f32,
  @location(8) @interpolate(flat) partKind: u32,
}

struct TreeVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

const TREE_NEAR: f32 = 1.0;
const TREE_TWO_PI: f32 = 6.28318530718;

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

fn treeWindSway(seed: u32, clumpId: u32, part: u32, localPos: vec3f, ext: vec3f, t: f32) -> vec3f {
  let rawDir = shadeExtra.windInfo.xy;
  let dirLen2 = dot(rawDir, rawDir);
  let windDir = select(vec2f(0.84, 0.54), rawDir * inverseSqrt(max(dirLen2, 1e-6)), dirLen2 > 1e-4);
  let crossDir = vec2f(-windDir.y, windDir.x);
  let fieldSpd = shadeExtra.windInfo.z * 0.14 + shadeExtra.windState.z * 0.45 + shadeExtra.windInfo.w * 0.25;
  let speed = clamp(0.18 + fieldSpd, 0.0, 2.2);
  let seedPhase = treeHash(seed) * TREE_TWO_PI;
  let freq = 1.15 + 0.45 * min(speed, 1.4);
  // Broadleaf lobes (part == 2u) and stems (part == 1u) share vertices across clump IDs; drive their
  // wind phase purely from continuous localPos + instance seed (never clumpId) so wind never tears seams.
  // Disconnected palm fronds (part == 3u) keep per-frond clumpId phase around the anchored bud.
  let posWave = seedPhase + dot(localPos, vec3f(2.1, 1.7, 2.5));
  let frondPhase = treeHash(seed ^ (clumpId * 0x45d9f3bu)) * TREE_TWO_PI;
  let phase = select(posWave, frondPhase, part == 3u);
  let gust = sin(t * freq + seedPhase) * 0.65 + sin(t * (freq * 1.93) + phase) * 0.35;
  let flutter = sin(t * (freq * 2.71) + phase * 1.7 + localPos.y * 2.1);

  var weight = 0.0;
  var flutterAmt = 0.0;
  if (part == 1u) {
    // Stems stay strictly anchored at y=0; palm shafts flex very subtly near their top.
    let h = clamp(localPos.y, 0.0, 1.0);
    let palmFlex = select(0.025, 0.16, ext.z > 0.05);
    weight = h * h * palmFlex * clamp(ext.y * 0.012, 0.3, 1.5);
  } else if (part == 3u) {
    // Palm fronds stay anchored at the bud (0,0,0) and flex smoothly toward outer frond tips.
    let tip = clamp(length(localPos.xz), 0.0, 1.35);
    weight = tip * tip * clamp(ext.x * 0.022, 0.35, 1.35);
    flutterAmt = tip * 0.24;
  } else {
    // Broadleaf crown lobes sway gently weighted by height and outer tuft radius.
    let h = clamp(localPos.y * 0.5 + 0.5, 0.0, 1.0);
    let outer = 0.35 + 0.65 * clamp(length(localPos.xz), 0.0, 1.0);
    weight = (0.28 + 0.72 * h) * outer * clamp(max(ext.x, ext.y) * 0.014, 0.3, 1.2);
    flutterAmt = outer * 0.14;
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
  let isStem = part == 1u;
  let clumpId = u32(in.normClump.w + 0.5) & 31u;
  let alive = isStem || ((in.clumpMask & (1u << clumpId)) != 0u);

  if (alive) {
    let localPos = in.posAo.xyz;
    let localN = in.normClump.xyz;
    let angle = in.posYaw.w * TREE_TWO_PI;
    let cosA = cos(angle);
    let sinA = sin(angle);

    var rotPos = vec3f(0.0);
    var rotN = vec3f(0.0, 1.0, 0.0);
    if (isStem) {
      let rBase = max(in.extents.x, 0.05);
      let height = max(in.extents.y, 0.1);
      let lean = in.extents.z;
      let sx = localPos.x * rBase;
      let sy = localPos.y * height;
      let sz = localPos.z * rBase;
      let uY = clamp(localPos.y, 0.0, 1.0);
      let leanOff = lean * uY * uY;
      rotPos = vec3f(sx * cosA - sz * sinA + cosA * leanOff, sy, sx * sinA + sz * cosA + sinA * leanOff);
      let invN = vec3f(localN.x / rBase, localN.y / height, localN.z / rBase);
      let rnX = invN.x * cosA - invN.z * sinA;
      let rnZ = invN.x * sinA + invN.z * cosA;
      let slope = (2.0 * lean * uY) / height;
      rotN = normalize(vec3f(rnX, invN.y - slope * (rnX * cosA + rnZ * sinA), rnZ));
    } else {
      let ext = max(in.extents, vec3f(0.05));
      let sp = localPos * ext;
      rotPos = vec3f(sp.x * cosA - sp.z * sinA, sp.y, sp.x * sinA + sp.z * cosA);
      let invN = localN / ext;
      rotN = normalize(vec3f(invN.x * cosA - invN.z * sinA, invN.y, invN.x * sinA + invN.z * cosA));
    }

    let hasField = shadeExtra.windInfo.z > 0.001;
    let curTime = select(u.timeSec, shadeExtra.windState.x, hasField);
    let prevTime = select(u.prevTimeSec, shadeExtra.windState.y, hasField);
    let swayCur = treeWindSway(in.info.z, clumpId, part, localPos, in.extents, curTime);
    let swayPrev = treeWindSway(in.info.z, clumpId, part, localPos, in.extents, prevTime);

    // A tree that lies is placed from its body's middle and goes with it; on the ground the wind has less of it.
    let posed = (in.info.y & ${POSED}u) != 0u;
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

    let baseCol = treeDecodeBaseColor(in.info.w, isStem);
    let clumpRand = treeHash(in.info.z ^ (clumpId * 0x9e3779b9u));
    let treeRand = treeHash(in.info.z);
    if (isStem) {
      let rootShade = mix(0.76, 1.0, smoothstep(0.0, 0.25, localPos.y));
      out.albedo = baseCol * ((0.90 + 0.18 * treeRand) * rootShade);
    } else {
      let crownH = clamp(localPos.y * 0.5 + 0.5, 0.0, 1.0);
      let outerTuft = smoothstep(0.55, 0.98, length(localPos)) * crownH;
      let chloroShift = mix(vec3f(0.90, 0.95, 0.89), vec3f(1.10, 1.07, 0.88), crownH);
      let oliveSun = mix(vec3f(1.0), vec3f(1.08, 1.05, 0.86), outerTuft * (0.4 + 0.6 * clumpRand));
      let tuftLum = 0.88 + 0.26 * clumpRand;
      out.albedo = baseCol * chloroShift * oliveSun * tuftLum;
    }

    var lampIrr = vec3f(0.0);
    if (localLights.info.x > 0u && g.day < 0.85) {
      lampIrr = localIrradiance(g.eye + out.receiver, rotN, 0.95);
    }
    out.lamp = lampIrr;
    out.localAo = in.posAo.w;
    out.localY = localPos.y;
    out.partKind = part;
  }

  return out;
}

fn evalTreeColor(in: TreeOut) -> vec4f {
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

  let isStem = in.partKind == 1u;
  let isPalm = in.partKind == 3u;
  let n = normalize(in.normal);
  let receiver = g.eye + in.receiver;

  var sunVis = 1.0;
  let ndl = max(dot(n, g.sun), 0.0);
  if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u) {
    let s = sunlit(receiver, n, 0u);
    if (s >= 0.0) { sunVis = s; }
  }
  let direct = ndl * sunVis;

  skyShIrr = surfaceSkySH(n);
  let rain = clamp(g.weather.x, 0.0, 1.0);
  let wet = smoothstep(0.02, 0.85, rain);
  let dryRough = select(select(0.65, 0.55, isPalm), 0.88, isStem);
  let wetRough = select(select(0.42, 0.36, isPalm), 0.52, isStem);
  let rough = mix(dryRough, wetRough, wet);
  let wetDarken = mix(1.0, select(0.88, 0.65, isStem), wet);
  let albedo = in.albedo * wetDarken;
  let crownGrad = select(mix(0.62, 1.0, smoothstep(-0.85, 0.85, in.localY)), 1.0, isStem);
  let ao = select(clamp(in.localAo * crownGrad, 0.48, 1.0), clamp(in.localAo, 0.55, 1.0), isStem);
  let specAo = select(mix(ao, 1.0, wet * 0.18), ao, isStem);
  var col = shadePbrAo(albedo, n, rd, g.sun, direct, ao, vec3f(ao), specAo, rough, 0.0, 0.0);

  if (!isStem && wet > 0.001) {
    let ndv = max(dot(n, -rd), 0.001);
    let omNdv = 1.0 - ndv;
    let omNdv2 = omNdv * omNdv;
    let fres = 0.04 + 0.96 * (omNdv2 * omNdv2 * omNdv);
    let refl = reflect(rd, n);
    let skyUp = smoothstep(-0.35, 0.85, refl.y);
    let wetSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
    let skyGlint = mix(g.lightFill.rgb, wetSky, 0.45) * skyUp * (0.05 + 0.09 * fres) * select(1.0, 1.15, isPalm);
    let lampGlint = in.lamp * (0.03 + 0.08 * fres);
    col += (skyGlint + lampGlint) * wet * specAo;
  }

  if (!isStem && g.day > 0.02) {
    let vds = clamp(dot(rd, g.sun), 0.0, 1.0);
    let viewBack = vds * vds * vds;
    let backEdge = 0.25 + 0.75 * smoothstep(0.35, 0.95, in.localAo);
    let backLobe = viewBack * 0.85 + 0.16 * max(-dot(n, g.sun), 0.0);
    let sssTint = mix(vec3f(1.32, 1.56, 0.42), vec3f(1.18, 1.34, 0.66), shadeExtra.skyReflect.z);
    let sunTop = smoothstep(-0.35, 0.85, in.localY) * (0.35 + 0.65 * smoothstep(0.35, 0.95, in.localAo));
    let warmBounce = direct * sunTop * (1.0 - 0.55 * wet) * 0.36;
    let warmTint = vec3f(1.24, 1.32, 0.58);
    col += g.lightSun.rgb * albedo * (sssTint * backLobe * backEdge * sunVis * 0.34 + warmTint * warmBounce) * g.day;
  }

  let lampScale = select(${LEAF_LAMP.toFixed(2)}, 0.85, isStem);
  col += albedo * in.lamp * lampScale;

  let nightAmt = nightT2();
  if (!isStem && nightAmt > 0.001) {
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

@fragment fn fs(in: TreeOut) -> @location(0) vec4f {
  return evalTreeColor(in);
}

@fragment fn fs_vel(in: TreeOut) -> TreeVelOut {
  let col = evalTreeColor(in);
  return TreeVelOut(col, evalTreeVelocity(in));
}
`

interface TreePipelines {
  readonly bgl0: GPUBindGroupLayout
  readonly bgl1: GPUBindGroupLayout
  readonly pipeline: GPURenderPipeline
  readonly pipelineVel: GPURenderPipeline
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
      ],
    },
    {
      arrayStride: INSTANCE_WORDS * 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 2, offset: 0, format: 'float32x4' },
        { shaderLocation: 3, offset: 16, format: 'float32x3' },
        { shaderLocation: 4, offset: 28, format: 'uint32' },
        { shaderLocation: 5, offset: 32, format: 'uint32x4' },
      ],
    },
  ]
  const [pipeline, pipelineVel] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'street-trees',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-vel',
      layout,
      vertex: { module, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
  ])
  return { bgl0, bgl1, pipeline, pipelineVel }
}

/** Compiles both street-tree pipelines once per `(device, format)` without allocating geometry or instance buffers. */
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
  const budget = TREE_BUDGETS[tier]
  const maxInstances = budget.instances
  const [nearDist, midDist] = LOD_DISTANCES[tier]
  const nearD2 = nearDist * nearDist
  const midD2 = midDist * midDist

  const { bgl0, bgl1, pipeline, pipelineVel } = await treePipelinesFor(device, format)
  const templates = buildStreetTreeTemplates()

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
    ],
  })

  const veil = createTreeVeil(device, { tier, reach: budget.reach - TREE_FADE })
  // What each tile's veil was made of: its records, and which of them were in the instances uploaded.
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
  const draws: DrawBatch[] = Array.from({ length: BUCKET_COUNT }, () => ({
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
  }

  /** Which of a tile's records are in the pack being uploaded. A slot kept from an earlier pack may hold another's. */
  const drawnOf = (trees: StreetTrees, words: Int32Array, slots: Int32Array, count: number): Uint8Array => {
    const drawn = new Uint8Array(words.length / TREE_STRIDE), u = trees.uints
    for (let r = 0; r < drawn.length; r++) {
      const slot = r < slots.length ? slots[r] : -1
      // Of a tree that is down no leaf is left where it stood, though the picture may hold some for a few frames more.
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
  /** Before the upload: lifts the veil from every crown this pack leaves out. */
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
  /** After it: veils the crowns `markUploaded` says are drawn. */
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
      const bNear = NEAR_BUCKET[gi]
      const bMid = MID_BUCKET[gi]
      const bFar = FAR_BUCKET[gi]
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
    let verts = 0
    for (let b = 0; b < BUCKET_COUNT; b++) {
      const n = bucketCounts[b]
      bucketOffsets[b] = running
      bucketCursor[b] = running
      if (n > 0) {
        const range = templates.ranges[b]
        const batch = draws[drawIdx++]
        batch.vertexFirst = range.firstVertex
        batch.vertexCount = range.vertexCount
        batch.instanceFirst = running
        batch.instanceCount = n
        verts += range.vertexCount * n
        running += n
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
      // The march was recorded before this and is submitted with it. If it cannot pass the leaves this time, it draws
      // the voxel crowns, and the meshes wait a frame.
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
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, ownBindGroup)
      pass.setBindGroup(1, preparedWorldGroup)
      pass.setVertexBuffer(0, meshBuffer)
      pass.setVertexBuffer(1, instanceBuffer)
      for (let i = 0; i < activeDrawCount; i++) {
        const d = draws[i]
        pass.draw(d.vertexCount, d.instanceCount, d.vertexFirst, d.instanceFirst)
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
      velPass.setPipeline(pipelineVel)
      velPass.setBindGroup(0, ownBindGroup)
      velPass.setBindGroup(1, wGroup)
      velPass.setVertexBuffer(0, meshBuffer)
      velPass.setVertexBuffer(1, instanceBuffer)
      velPass.draw(3, 1)
      velPass.end()
      const colPass = encoder.beginRenderPass({
        label: 'warmup-street-trees',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      colPass.setPipeline(pipeline)
      colPass.setBindGroup(0, ownBindGroup)
      colPass.setBindGroup(1, wGroup)
      colPass.setVertexBuffer(0, meshBuffer)
      colPass.setVertexBuffer(1, instanceBuffer)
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
            rad = Math.hypot(stagingF32[j + 4] + Math.abs(stagingF32[j + 6]), halfH)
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
      uploadedCount = 0
      activeVertices = 0
      preparedWorldGroup = null
      boundWorld = null
      veiledWorld?.setTreeVeil(null)
      veiledWorld = null
      stamped.clear()
      veil.destroy()
      meshBuffer.destroy()
      instanceBuffer.destroy()
      uniformBuffer.destroy()
      looksBuffer.destroy()
    },
  }
}

// Keep unused-import-free references to shared uniform size constants for downstream sanity checks.
export const STREET_TREE_UNIFORM_BYTES = {
  own: UNIFORM_BYTES,
  looks: TREE_LOOKS_BYTES,
  globals: GLOBALS_BYTES,
  shadeExtra: SHADE_EXTRA_BYTES,
  localLights: LIGHTS_BYTES,
} as const
