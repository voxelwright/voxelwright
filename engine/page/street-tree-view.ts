// Instanced PBR GPU renderer for realistic SF street trees, palms, branches, and concrete tree wells (#2647, #2646).
// Synthesizes a deterministic procedural mipmapped PBR texture atlas at init (albedo+alpha & normal+roughness+AO/SSS),
// uploads static leaf-card, arched palm-frond, branched-stem, and concrete-well templates once, streams packed 48-byte
// instances from StreetTrees only when upload revision changes, culls instances on GPU via 6-plane frustum +
// current-frame Reversed-Z Hi-Z occlusion (`cs_cull_trees` -> `drawIndirect`), and draws in specialized prewarmed
// pipelines inside SF's shared reversed-Z overlay pass:
//   1. Opaque settled (`DITHER=0`, zero `discard`, full hardware Early-Z, `cullMode: 'back'`): L0/L1/settled-L2 stems & wells.
//   2. Opaque fading (`DITHER=1`, Bayer fade in outer dissolve band): distant L2 stems past `fadeSafe`.
//   3. Alpha-clipped near/mid foliage (`cullMode: 'none'`, Castano mip coverage, early alpha discard before normRough fetch):
//      L0/L1 canopies, palm fronds & companion L0 scattered well leaves.
//   4. Alpha-clipped far L2 foliage (`TREE_FAR_LOD`, hoisted vertex `sunlit()` + `surfaceSkySH()`, zero normRough/cotangent):
//      distant L2 canopies & palms with Bayer reach dissolve.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { HIZ_OCCLUSION_WGSL, type HiZSnapshot } from './hiz-cull.ts'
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
  LOCAL_DIFFUSE_KNEE,
  LOCAL_DIFFUSE_SLOPE,
  SHADE_EXTRA_WGSL,
  SKY_AERIAL_WGSL,
  SKY_IRRADIANCE_WGSL,
  SURFACE_AIR_WGSL,
  SURFACE_SKY_SH_WGSL,
} from './march-shade-wgsl.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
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

/** Distance cutoffs (cells) from the 5 m tree anchor for LOD selection (#2646). Phone uses L0 + L2 (<= 12 draws). */
export const TREE_LOD_DISTANCES: Record<StreetTreeTier, readonly [number, number]> = {
  desktop: [450, 1000],
  phone: [400, 400],
}

/** Tighter LOD cutoffs (cells) for small sidewalk hedges/shrubs (`form === 7`) sharing broadleaf templates (#2646). */
const HEDGE_LOD_DISTANCES: Record<StreetTreeTier, readonly [number, number]> = {
  desktop: [220, 500],
  phone: [200, 200],
}

/** Safety margin (cells) inside `reach - TREE_FADE` separating settled Early-Z stems (`DITHER=0`) from fading stems (`DITHER=1`). */
export const STEM_FADE_SAFE_MARGIN = 260

const SHRUB_FORM = 7
const VIEW_FLOATS = 40 // 160 bytes (6 vec4f + mat4x4f), then a row for each tree that lies on its body
const UNIFORM_FLOATS = VIEW_FLOATS + MAX_DOWN * POSE_FLOATS
const UNIFORM_BYTES = UNIFORM_FLOATS * 4
const TREE_LOOKS_FLOATS = 258 * 4 // 256 palette vec4f + leavesBase + woodBase
const TREE_LOOKS_BYTES = TREE_LOOKS_FLOATS * 4

// 22 instance buckets:
//   0..4:   opaque settled stems (DITHER=0, zero discard, hardware Early-Z): L0 broadleaf, L0 palm, L1 broadleaf, L1 palm, L2 settled
//   5:      opaque fading L2 stems (DITHER=1, outer dissolve ring; phone routes all L2 stems here to stay <= 12 draws)
//   6..12:  L0 alpha-clipped botanical foliage canopies (broadleaf, plane, ficus, gum, cypress, fan, feather)
//   13..18: L1 alpha-clipped foliage canopies (broadleaf+plane, ficus, gum, cypress, fan, feather)
//   19..21: L2 distant alpha-clipped foliage canopies (hoisted vertex sun/sky lighting + Bayer reach dissolve)
// Plus up to 2 companion L0 scattered well-leaf draws (template 21) reusing compacted L0 stem visible slices.
// Desktop emits <= 24 draws (<= 24 cap); phone emits <= 12 draws (<= 12 cap).
const BUCKET_COUNT = 22
const WELL_LEAF_RANGE_INDEX = 21
const MAX_DRAW_BATCHES = BUCKET_COUNT + 2

// TreeCullUniforms layout (560 bytes, 140 u32/f32 words, strictly 16-byte aligned):
//   0..3:   shiftReach (vec4f: anchor - eye xyz, reach)
//   4..7:   hizInfo (vec4u: width, height, maxMip, enabled)
//   8..11:  counts (vec4u: instanceCount, primaryDrawCount, 0, 0)
//   12..27: vp (mat4x4f: eye-relative reversed-Z viewProjection)
//   28..51: frustumPlanes (array<vec4f, 6>)
//   52..139: buckets (array<vec4u, 22>: instFirst, instEnd, bucketKind, wellDrawSlot)
const CULL_UNIFORM_WORDS = 52 + BUCKET_COUNT * 4
const CULL_UNIFORM_BYTES = CULL_UNIFORM_WORDS * 4
const DRAW_ARGS_BYTES = MAX_DRAW_BATCHES * 16
const NO_WELL_DRAW = 0xffffffff

// Maps each of the 22 instance buckets to its static template range index (0..20).
const BUCKET_TEMPLATE_INDEX = [
  0, 1, 2, 3, 4, 4, // 0..4 settled stems, 5 fading L2 stems (shares template 4)
  5, 6, 7, 8, 9, 10, 11, // 6..12 L0 foliage
  12, 13, 14, 15, 16, 17, // 13..18 L1 foliage
  18, 19, 20, // 19..21 L2 far foliage
] as const

// StreetTrees.groups order:
//   0: broadleaf, 1: plane, 2: ficus, 3: gum, 4: cypress, 5: fan, 6: feather, 7: stem, 8: palmStem
const NEAR_BUCKET_DESKTOP = [6, 7, 8, 9, 10, 11, 12, 0, 1] as const
const MID_BUCKET_DESKTOP = [13, 13, 14, 15, 16, 17, 18, 2, 3] as const
const FAR_BUCKET_DESKTOP = [19, 19, 19, 19, 19, 20, 21, 4, 4] as const

const NEAR_BUCKET_PHONE = [6, 6, 8, 9, 10, 11, 12, 0, 1] as const
const FAR_BUCKET_PHONE = [19, 19, 19, 19, 19, 20, 20, 5, 5] as const

type DrawStage = 'opaque' | 'opaqueFade' | 'foliage' | 'foliageFar'

interface MeshRange {
  readonly firstVertex: number
  readonly vertexCount: number
  readonly opaque: boolean
}

interface DrawBatch {
  stage: DrawStage
  bucketKind: number
  wellDrawSlot: number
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

/** Eye-relative bounding box & sphere for a single packed street-tree instance (matches WGSL `treeInstanceBounds`). */
export interface TreeInstanceBounds {
  readonly center: readonly [number, number, number]
  readonly radius: number
  readonly min: readonly [number, number, number]
  readonly max: readonly [number, number, number]
}

/** CPU Hi-Z depth pyramid snapshot for deterministic frustum + Hi-Z occlusion unit tests. */
export interface CpuHiZPyramid {
  readonly width: number
  readonly height: number
  readonly maxMip: number
  /** Reversed-Z min-depth mips (mip 0 has `width * height` floats, each next mip halves dimensions). */
  readonly mips: readonly Float32Array[]
}

/** Writes the eye-relative infinite reversed-Z view-projection matrix (camera at origin) into `out` (16 floats, zero GC). */
export function writeTreeEyeRelativeVP(
  out: Float32Array,
  offset: number,
  view: Pick<View, 'forward' | 'right' | 'up' | 'tanHalf'>,
  aspect: number,
  near: number,
): void {
  const f = 1 / view.tanHalf
  const sx = f / Math.max(0.25, aspect)
  const rx = view.right[0], ry = view.right[1], rz = view.right[2]
  const ux = view.up[0], uy = view.up[1], uz = view.up[2]
  const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
  out[offset + 0] = rx * sx
  out[offset + 1] = ux * f
  out[offset + 2] = 0
  out[offset + 3] = fx
  out[offset + 4] = ry * sx
  out[offset + 5] = uy * f
  out[offset + 6] = 0
  out[offset + 7] = fy
  out[offset + 8] = rz * sx
  out[offset + 9] = uz * f
  out[offset + 10] = 0
  out[offset + 11] = fz
  out[offset + 12] = 0
  out[offset + 13] = 0
  out[offset + 14] = near
  out[offset + 15] = 0
}

/** Writes 6 inward-pointing unit frustum planes in eye-relative space (`eye = [0, 0, 0]`) into `out` (24 floats, zero GC). */
export function writeTreeEyeRelativeFrustumPlanes(
  out: Float32Array,
  offset: number,
  view: Pick<View, 'forward' | 'right' | 'up' | 'tanHalf'>,
  aspect: number,
  near: number,
  far: number,
): void {
  const ty = view.tanHalf
  const tx = ty * Math.max(0.25, aspect)
  const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
  const rx = view.right[0], ry = view.right[1], rz = view.right[2]
  const ux = view.up[0], uy = view.up[1], uz = view.up[2]
  const putPlane = (slot: number, nx: number, ny: number, nz: number, d: number) => {
    const inv = 1 / (Math.hypot(nx, ny, nz) || 1)
    const o = offset + slot * 4
    out[o + 0] = nx * inv
    out[o + 1] = ny * inv
    out[o + 2] = nz * inv
    out[o + 3] = d * inv
  }
  putPlane(0, rx + tx * fx, ry + tx * fy, rz + tx * fz, 0) // Left
  putPlane(1, -rx + tx * fx, -ry + tx * fy, -rz + tx * fz, 0) // Right
  putPlane(2, ux + ty * fx, uy + ty * fy, uz + ty * fz, 0) // Bottom
  putPlane(3, -ux + ty * fx, -uy + ty * fy, -uz + ty * fz, 0) // Top
  putPlane(4, fx, fy, fz, -near) // Near
  putPlane(5, -fx, -fy, -fz, far) // Far
}

/** Exact CPU mirror of WGSL `treeInstanceBounds` for unit tests and honest diagnostics (#2646). */
export function computeTreeInstanceBoundsCpu(
  inst: {
    readonly x: number
    readonly y: number
    readonly z: number
    readonly ex: number
    readonly ey: number
    readonly ez: number
    readonly clumpMask: number
    readonly meta: number
  },
  bucketKind: number,
  shift: readonly [number, number, number],
  pose?: { readonly at: readonly [number, number, number]; readonly turn: readonly [number, number, number, number] } | null,
): TreeInstanceBounds {
  const part = inst.meta & 255
  const form = (inst.meta >>> 8) & 255
  const posed = (inst.meta & POSED) !== 0
  let minX = 0, minY = 0, minZ = 0, maxX = 0, maxY = 0, maxZ = 0
  if (posed && pose) {
    const [qx, qy, qz, qw] = pose.turn
    const tx = 2 * (qy * inst.z - qz * inst.y)
    const ty = 2 * (qz * inst.x - qx * inst.z)
    const tz = 2 * (qx * inst.y - qy * inst.x)
    const bx = pose.at[0] + inst.x + qw * tx + (qy * tz - qz * ty)
    const by = pose.at[1] + inst.y + qw * ty + (qz * tx - qx * tz)
    const bz = pose.at[2] + inst.z + qw * tz + (qx * ty - qy * tx)
    let r = Math.max(inst.ex, inst.ey, inst.ez)
    if (part === 1) {
      const effR = Math.max(Math.max(inst.ex, 0.05), 2.75) * 1.24
      const lat = Math.max(effR * 14.0, 12.0) + Math.abs(inst.ez)
      r = Math.hypot(lat, Math.max(inst.ey, 0.1) * 1.25) + 6.0
    } else if (part === 3) {
      const palmMinY = Math.max(14.5, Math.max(inst.ex, inst.ez) * 0.66)
      const ex = Math.max(inst.ex, 18.5), ey = Math.max(inst.ey, palmMinY), ez = Math.max(inst.ez, 18.5)
      r = Math.max(Math.max(ex, ez) * 1.25, ey * 1.15) + 8.0
    } else {
      r = Math.max(r, 0.05) * 1.25 + 5.0
    }
    minX = bx - r; minY = by - r; minZ = bz - r
    maxX = bx + r; maxY = by + r; maxZ = bz + r
  } else {
    const bx = inst.x + shift[0]
    const by = inst.y + shift[1]
    const bz = inst.z + shift[2]
    if (part === 1) {
      const rBase = Math.max(inst.ex, 0.05)
      const height = Math.max(inst.ey, 0.1)
      const lean = Math.abs(inst.ez)
      const palmGirth = form === 5 ? 0.88 : form === 6 ? 1.24 : 1.0
      const minTrunkR = form < 5
        ? Math.min(2.75, Math.max(1.40, height * 0.021))
        : Math.min(2.55, Math.max(1.35, height * 0.020))
      const effR = Math.max(rBase, minTrunkR) * palmGirth
      const isNearOrMid = bucketKind <= 3
      const hasBranches = isNearOrMid && form < 5 && height >= 14.0
      const branchR = hasBranches ? effR * 14.0 : effR * 1.8
      const wellR = isNearOrMid ? 12.0 : 0.0
      const rXZ = Math.max(branchR, wellR) + lean + 2.5
      const wellPacked = (inst.clumpMask & 0x80000000) === 0
      const rawLy = (inst.clumpMask << 3) >> 23
      const wellLift = wellPacked ? rawLy / 32 : 0
      const yMin = isNearOrMid ? Math.min(-height * 0.1, wellLift - 10.0) - 1.5 : -height * 0.1 - 1.5
      const yMax = Math.max(height * 1.22, isNearOrMid ? wellLift + 8.5 : 0) + 2.0
      minX = bx - rXZ; minY = by + yMin; minZ = bz - rXZ
      maxX = bx + rXZ; maxY = by + yMax; maxZ = bz + rXZ
    } else if (part === 3) {
      const palmMinY = Math.max(14.5, Math.max(inst.ex, inst.ez) * 0.66)
      const ex = Math.max(inst.ex, 18.5), ey = Math.max(inst.ey, palmMinY), ez = Math.max(inst.ez, 18.5)
      const rXZ = Math.max(ex, ez) * 1.25 + 7.5
      const yDown = ey * 1.05 + 3.0
      const yUp = ey * 1.15 + 2.0
      minX = bx - rXZ; minY = by - yDown; minZ = bz - rXZ
      maxX = bx + rXZ; maxY = by + yUp; maxZ = bz + rXZ
    } else {
      const ex = Math.max(inst.ex, 0.05), ey = Math.max(inst.ey, 0.05), ez = Math.max(inst.ez, 0.05)
      const rXZ = Math.max(ex, ez) + 4.0
      const rY = ey + 2.0
      minX = bx - rXZ; minY = by - rY; minZ = bz - rXZ
      maxX = bx + rXZ; maxY = by + rY; maxZ = bz + rXZ
    }
  }
  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5
  const radius = Math.hypot((maxX - minX) * 0.5, (maxY - minY) * 0.5, (maxZ - minZ) * 0.5)
  return { center: [cx, cy, cz], radius, min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }
}

/** Exact CPU mirror of WGSL `cs_cull_trees` visibility test (clumpMask + 6-plane frustum + conservative Reversed-Z Hi-Z). */
export function testTreeInstanceVisibilityCpu(
  inst: {
    readonly x: number
    readonly y: number
    readonly z: number
    readonly ex: number
    readonly ey: number
    readonly ez: number
    readonly clumpMask: number
    readonly meta: number
  },
  bucketKind: number,
  view: Pick<View, 'eye' | 'forward' | 'right' | 'up' | 'tanHalf'>,
  anchor: readonly [number, number],
  aspect: number,
  reach: number,
  hiz: CpuHiZPyramid | null = null,
  fineScale = 1,
): { readonly visible: boolean; readonly reason: 'visible' | 'torn' | 'frustum' | 'hiz'; readonly bounds: TreeInstanceBounds } {
  const shift: readonly [number, number, number] = [anchor[0] - view.eye[0], -view.eye[1], anchor[1] - view.eye[2]]
  const bounds = computeTreeInstanceBoundsCpu(inst, bucketKind, shift)
  const part = inst.meta & 255
  if (part !== 1 && (inst.clumpMask >>> 0) === 0) {
    return { visible: false, reason: 'torn', bounds }
  }
  const planes = new Float32Array(24)
  writeTreeEyeRelativeFrustumPlanes(planes, 0, view, aspect, NEAR, reach + 100)
  const [cx, cy, cz] = bounds.center
  const [bMinX, bMinY, bMinZ] = bounds.min
  const [bMaxX, bMaxY, bMaxZ] = bounds.max
  for (let i = 0; i < 6; i++) {
    const o = i * 4
    const nx = planes[o], ny = planes[o + 1], nz = planes[o + 2], d = planes[o + 3]
    if (nx * cx + ny * cy + nz * cz + d < -bounds.radius) {
      return { visible: false, reason: 'frustum', bounds }
    }
    const px = nx >= 0 ? bMaxX : bMinX
    const py = ny >= 0 ? bMaxY : bMinY
    const pz = nz >= 0 ? bMaxZ : bMinZ
    if (nx * px + ny * py + nz * pz + d < 0) {
      return { visible: false, reason: 'frustum', bounds }
    }
  }
  const posed = (inst.meta & POSED) !== 0
  if (hiz && !posed && fineScale === 1) {
    const vp = new Float32Array(16)
    writeTreeEyeRelativeVP(vp, 0, view, aspect, NEAR / fineScale)
    let uvMinX = 1e9, uvMinY = 1e9, uvMaxX = -1e9, uvMaxY = -1e9, maxZ = 0
    for (let i = 0; i < 8; i++) {
      const px = (i & 1) ? bMaxX : bMinX
      const py = (i & 2) ? bMaxY : bMinY
      const pz = (i & 4) ? bMaxZ : bMinZ
      const clipX = vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]
      const clipY = vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]
      const clipZ = vp[2] * px + vp[6] * py + vp[10] * pz + vp[14]
      const clipW = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15]
      if (clipW <= NEAR * 1.05) {
        return { visible: true, reason: 'visible', bounds }
      }
      const invW = 1 / clipW
      const ndcX = clipX * invW
      const ndcY = clipY * invW
      const ndcZ = clipZ * invW
      const u = ndcX * 0.5 + 0.5
      const v = 0.5 - ndcY * 0.5
      if (u < uvMinX) uvMinX = u
      if (v < uvMinY) uvMinY = v
      if (u > uvMaxX) uvMaxX = u
      if (v > uvMaxY) uvMaxY = v
      if (ndcZ > maxZ) maxZ = ndcZ
    }
    const cMinX = Math.max(0, Math.min(1, uvMinX))
    const cMinY = Math.max(0, Math.min(1, uvMinY))
    const cMaxX = Math.max(0, Math.min(1, uvMaxX))
    const cMaxY = Math.max(0, Math.min(1, uvMaxY))
    if (cMaxX >= cMinX && cMaxY >= cMinY) {
      const t0x = Math.max(0, Math.min(hiz.width - 1, Math.floor(cMinX * hiz.width) - 1))
      const t0y = Math.max(0, Math.min(hiz.height - 1, Math.floor(cMinY * hiz.height) - 1))
      const t1x = Math.max(0, Math.min(hiz.width - 1, Math.floor(cMaxX * hiz.width) + 1))
      const t1y = Math.max(0, Math.min(hiz.height - 1, Math.floor(cMaxY * hiz.height) + 1))
      const span = Math.max(t1x - t0x + 1, t1y - t0y + 1)
      const mip = span > 1 ? Math.min(hiz.maxMip, Math.ceil(Math.log2(span))) : 0
      const mipW = Math.max(1, hiz.width >> mip)
      const mipH = Math.max(1, hiz.height >> mip)
      const p0x = Math.max(0, Math.min(mipW - 1, t0x >> mip))
      const p0y = Math.max(0, Math.min(mipH - 1, t0y >> mip))
      const p1x = Math.max(0, Math.min(mipW - 1, t1x >> mip))
      const p1y = Math.max(0, Math.min(mipH - 1, t1y >> mip))
      const level = hiz.mips[mip]
      const z00 = level[p0y * mipW + p0x]
      const z10 = level[p0y * mipW + p1x]
      const z01 = level[p1y * mipW + p0x]
      const z11 = level[p1y * mipW + p1x]
      const occMinZ = Math.min(Math.min(z00, z10), Math.min(z01, z11))
      if (maxZ * 1.005 + 1e-5 < occMinZ) {
        return { visible: false, reason: 'hiz', bounds }
      }
    }
  }
  return { visible: true, reason: 'visible', bounds }
}

/** CPU mirror of a single local light for verifying hoisted per-instance irradiance math (#2646). */
export interface CpuLocalLight {
  readonly pos: readonly [number, number, number]
  readonly range: number
  readonly dir: readonly [number, number, number]
  readonly cosOuter: number
  readonly color: readonly [number, number, number]
  readonly invConeSpan: number
  readonly invDHalf2: number
  readonly beamFocus: number
}

/** Packed per-instance L1-directional + 2-point vertical local irradiance (matches WGSL `treeCullLocalIrr`). */
export interface PackedTreeLocalIrr {
  readonly irr: readonly [number, number, number]
  readonly dir: readonly [number, number, number]
  readonly loGain: number
  readonly hiGain: number
}

/** Exact CPU mirror of WGSL `treeCullLocalIrr` (single-pass L1 directional + 2-point vertical local light accumulation). */
export function packTreeLocalIrrCpu(
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  isStem: boolean,
  eye: readonly [number, number, number],
  fineScale: number,
  day: number,
  lights: readonly CpuLocalLight[],
): PackedTreeLocalIrr {
  if (lights.length === 0 || day >= 0.85) {
    return { irr: [0, 0, 0], dir: [0, 0, 0], loGain: 0, hiGain: 0 }
  }
  const midX = eye[0] + ((bMin[0] + bMax[0]) * 0.5) * fineScale
  const midY = eye[1] + ((bMin[1] + bMax[1]) * 0.5) * fineScale
  const midZ = eye[2] + ((bMin[2] + bMax[2]) * 0.5) * fineScale
  const yLo = bMin[1] + (bMax[1] - bMin[1]) * (isStem ? 0.12 : 0.20)
  const yHi = bMin[1] + (bMax[1] - bMin[1]) * (isStem ? 0.88 : 0.80)
  const pLoY = eye[1] + yLo * fineScale
  const pHiY = eye[1] + yHi * fineScale

  let sumR = 0, sumG = 0, sumB = 0
  let dirX = 0, dirY = 0, dirZ = 0
  let lumLo = 0, lumHi = 0
  for (const l of lights) {
    const invRange2 = 1 / Math.max(l.range * l.range, 1e-6)
    const toLoX = l.pos[0] - midX, toLoY = l.pos[1] - pLoY, toLoZ = l.pos[2] - midZ
    const toHiX = l.pos[0] - midX, toHiY = l.pos[1] - pHiY, toHiZ = l.pos[2] - midZ
    const d2Lo = toLoX * toLoX + toLoY * toLoY + toLoZ * toLoZ
    const d2Hi = toHiX * toHiX + toHiY * toHiY + toHiZ * toHiZ
    const norm2Lo = d2Lo * invRange2
    const norm2Hi = d2Hi * invRange2
    if (Math.min(norm2Lo, norm2Hi) >= 1) continue
    let attLo = 0
    if (norm2Lo < 1 && d2Lo > 1e-6) {
      const invD = 1 / Math.sqrt(d2Lo)
      let spot = 1
      if (l.cosOuter > -1.5) {
        const dotNeg = -(toLoX * invD * l.dir[0] + toLoY * invD * l.dir[1] + toLoZ * invD * l.dir[2])
        const k = Math.max(0, Math.min(1, (dotNeg - l.cosOuter) * l.invConeSpan))
        spot = k * k * (3 - 2 * k)
        spot = spot + (spot * (0.38 + 0.62 * spot * spot) - spot) * l.beamFocus
      }
      const win = 1 - norm2Lo * norm2Lo
      attLo = (win * win) / (1 + d2Lo * l.invDHalf2) * spot
    }
    let attHi = 0
    if (norm2Hi < 1 && d2Hi > 1e-6) {
      const invD = 1 / Math.sqrt(d2Hi)
      let spot = 1
      if (l.cosOuter > -1.5) {
        const dotNeg = -(toHiX * invD * l.dir[0] + toHiY * invD * l.dir[1] + toHiZ * invD * l.dir[2])
        const k = Math.max(0, Math.min(1, (dotNeg - l.cosOuter) * l.invConeSpan))
        spot = k * k * (3 - 2 * k)
        spot = spot + (spot * (0.38 + 0.62 * spot * spot) - spot) * l.beamFocus
      }
      const win = 1 - norm2Hi * norm2Hi
      attHi = (win * win) / (1 + d2Hi * l.invDHalf2) * spot
    }
    const attAvg = 0.5 * (attLo + attHi)
    if (attAvg <= 1e-6) continue
    const r = l.color[0] * attAvg, g = l.color[1] * attAvg, b = l.color[2] * attAvg
    const lum = r * 0.2126 + g * 0.7152 + b * 0.0722
    const lColLum = l.color[0] * 0.2126 + l.color[1] * 0.7152 + l.color[2] * 0.0722
    const toMidX = l.pos[0] - midX, toMidY = l.pos[1] - midY, toMidZ = l.pos[2] - midZ
    const d2Mid = toMidX * toMidX + toMidY * toMidY + toMidZ * toMidZ
    const invMid = d2Mid > 1e-6 ? 1 / Math.sqrt(d2Mid) : 0
    const lDirX = d2Mid > 1e-6 ? toMidX * invMid : 0
    const lDirY = d2Mid > 1e-6 ? toMidY * invMid : 1
    const lDirZ = d2Mid > 1e-6 ? toMidZ * invMid : 0
    sumR += r; sumG += g; sumB += b
    dirX += lDirX * lum; dirY += lDirY * lum; dirZ += lDirZ * lum
    lumLo += lColLum * attLo
    lumHi += lColLum * attHi
  }
  const lumTotal = 0.5 * (lumLo + lumHi)
  if (lumTotal <= 1e-6) {
    return { irr: [0, 0, 0], dir: [0, 0, 0], loGain: 0, hiGain: 0 }
  }
  const peak = 0.95 * Math.max(sumR, sumG, sumB)
  const scale = 1 / (1 + Math.max(peak - LOCAL_DIFFUSE_KNEE, 0) * LOCAL_DIFFUSE_SLOPE)
  const invLum = 1 / Math.max(lumTotal, 1e-5)
  return {
    irr: [Math.min(sumR * scale, 65000), Math.min(sumG * scale, 65000), Math.min(sumB * scale, 65000)],
    dir: [
      Math.max(-1, Math.min(1, dirX * invLum)),
      Math.max(-1, Math.min(1, dirY * invLum)),
      Math.max(-1, Math.min(1, dirZ * invLum)),
    ],
    loGain: Math.max(0, Math.min(2, lumLo * invLum)),
    hiGain: Math.max(0, Math.min(2, lumHi * invLum)),
  }
}

/** Exact CPU mirror of WGSL `treeEvalPackedLocalIrr` for unit-testing vertex directional + vertical reconstruction (#2646). */
export function evalTreePackedLocalIrrCpu(
  packed: PackedTreeLocalIrr,
  normal: readonly [number, number, number],
  height01: number,
): readonly [number, number, number] {
  const [dx, dy, dz] = packed.dir
  const dLen = Math.hypot(dx, dy, dz)
  const ndl = dLen > 1e-4 ? Math.max(0, (normal[0] * dx + normal[1] * dy + normal[2] * dz) / dLen) : 0.5
  const wrap = 0.5 + (ndl - 0.5) * dLen
  const h = Math.max(0, Math.min(1, height01))
  const vGain = packed.loGain + (packed.hiGain - packed.loGain) * h
  const k = wrap * vGain
  return [packed.irr[0] * k, packed.irr[1] * k, packed.irr[2] * k]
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
  /** True when the last frame dispatched GPU compute frustum/Hi-Z culling into `drawIndirect`. */
  readonly cullActive: boolean
  /** True when the last frame's GPU cull pass included current-frame Reversed-Z Hi-Z occlusion testing. */
  readonly hizActive: boolean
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
  /** Dispatches single-pass GPU frustum + optional current-frame Hi-Z occlusion culling into indirect draw args. */
  dispatchCull(encoder: GPUCommandEncoder, hiz?: HiZSnapshot | null): boolean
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

const TREE_SHARED_STRUCTS_WGSL = /* wgsl */ `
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

struct TreeInst {
  posYaw: vec4f,
  extents: vec3f,
  clumpMask: u32,
  info: vec4u,
}

fn treeTurned(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`

/** Deterministic GPU compute shader for 6-plane frustum + current-frame Reversed-Z Hi-Z occlusion culling
 *  and per-instance hoisted local-light irradiance packing (#2646). */
export const streetTreeCullWgsl = (): string => /* wgsl */ `
${TREE_SHARED_STRUCTS_WGSL}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
${HIZ_OCCLUSION_WGSL}

struct TreeCullUniforms {
  shiftReach: vec4f,
  hizInfo: vec4u,
  counts: vec4u,
  vp: mat4x4f,
  frustumPlanes: array<vec4f, 6>,
  buckets: array<vec4u, ${BUCKET_COUNT}>,
}

struct TreeDrawArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
}

struct TreeBounds {
  center: vec3f,
  radius: f32,
  bMin: vec3f,
  bMax: vec3f,
}

@group(0) @binding(0) var<uniform> c: TreeCullUniforms;
@group(0) @binding(1) var<uniform> u: TreeUniforms;
@group(0) @binding(2) var<storage, read> instances: array<TreeInst>;
@group(0) @binding(3) var hizTex: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> drawArgs: array<TreeDrawArgs>;
@group(0) @binding(5) var<storage, read_write> visibleIndices: array<u32>;
@group(0) @binding(6) var<storage, read_write> visibleIrradiance: array<vec4u>;
@group(0) @binding(7) var<uniform> g: Globals;
@group(0) @binding(8) var<uniform> localLights: LocalLights;

fn findTreeBucket(idx: u32, bucketCount: u32) -> u32 {
  var lo = 0u;
  var hi = bucketCount - 1u;
  while (lo < hi) {
    let mid = (lo + hi) >> 1u;
    if (idx < c.buckets[mid].y) {
      hi = mid;
    } else {
      lo = mid + 1u;
    }
  }
  return lo;
}

fn treeInstanceBounds(inst: TreeInst, bucketKind: u32, shift: vec3f) -> TreeBounds {
  let part = inst.info.y & 255u;
  let form = (inst.info.y >> 8u) & 255u;
  let posed = (inst.info.y & ${POSED}u) != 0u;
  var bMin = vec3f(0.0);
  var bMax = vec3f(0.0);

  if (posed) {
    let pose = u.poses[min(inst.info.x, ${MAX_DOWN - 1}u)];
    let base = pose.at.xyz + treeTurned(pose.turn, inst.posYaw.xyz);
    var r = max(max(inst.extents.x, inst.extents.y), inst.extents.z);
    if (part == 1u) {
      let effR = max(max(inst.extents.x, 0.05), 2.75) * 1.24;
      let lat = max(effR * 14.0, 12.0) + abs(inst.extents.z);
      r = length(vec2f(lat, max(inst.extents.y, 0.1) * 1.25)) + 6.0;
    } else if (part == 3u) {
      let palmMinY = max(14.5, max(inst.extents.x, inst.extents.z) * 0.66);
      let ext = max(inst.extents, vec3f(18.5, palmMinY, 18.5));
      r = max(max(ext.x, ext.z) * 1.25, ext.y * 1.15) + 8.0;
    } else {
      r = max(r, 0.05) * 1.25 + 5.0;
    }
    bMin = base - vec3f(r);
    bMax = base + vec3f(r);
  } else {
    let base = inst.posYaw.xyz + shift;
    if (part == 1u) {
      let rBase = max(inst.extents.x, 0.05);
      let height = max(inst.extents.y, 0.1);
      let lean = abs(inst.extents.z);
      let palmGirth = select(select(1.0, 1.24, form == 6u), 0.88, form == 5u);
      let minTrunkR = select(clamp(height * 0.020, 1.35, 2.55), clamp(height * 0.021, 1.40, 2.75), form < 5u);
      let effR = max(rBase, minTrunkR) * palmGirth;
      let isNearOrMid = bucketKind <= 3u;
      let hasBranches = isNearOrMid && form < 5u && height >= 14.0;
      let branchR = select(effR * 1.8, effR * 14.0, hasBranches);
      let wellR = select(0.0, 12.0, isNearOrMid);
      let rXZ = max(branchR, wellR) + lean + 2.5;
      let wellPacked = (inst.clumpMask & 0x80000000u) == 0u;
      let rawLy = (i32(inst.clumpMask << 3u)) >> 23;
      let wellLift = select(0.0, f32(rawLy) * (1.0 / 32.0), wellPacked);
      let yMin = select(-height * 0.1 - 1.5, min(-height * 0.1, wellLift - 10.0) - 1.5, isNearOrMid);
      let yMax = max(height * 1.22, select(0.0, wellLift + 8.5, isNearOrMid)) + 2.0;
      bMin = base + vec3f(-rXZ, yMin, -rXZ);
      bMax = base + vec3f(rXZ, yMax, rXZ);
    } else if (part == 3u) {
      let palmMinY = max(14.5, max(inst.extents.x, inst.extents.z) * 0.66);
      let ext = max(inst.extents, vec3f(18.5, palmMinY, 18.5));
      let rXZ = max(ext.x, ext.z) * 1.25 + 7.5;
      let yDown = ext.y * 1.05 + 3.0;
      let yUp = ext.y * 1.15 + 2.0;
      bMin = base + vec3f(-rXZ, -yDown, -rXZ);
      bMax = base + vec3f(rXZ, yUp, rXZ);
    } else {
      let ext = max(inst.extents, vec3f(0.05));
      let rXZ = max(ext.x, ext.z) + 4.0;
      let rY = ext.y + 2.0;
      bMin = base - vec3f(rXZ, rY, rXZ);
      bMax = base + vec3f(rXZ, rY, rXZ);
    }
  }
  let center = (bMin + bMax) * 0.5;
  let radius = length((bMax - bMin) * 0.5);
  return TreeBounds(center, radius, bMin, bMax);
}

// Single-pass per-instance L1-directional + 2-point vertical local irradiance accumulation (#2646).
// Runs once per surviving tree/stem in cs_cull_trees (~200x fewer light loops than per-vertex evaluation),
// packing (irr.rgb, domDir.xyz, loGain, hiGain) into 8 f16 values inside one vec4u (16 B/instance).
fn treeCullLocalIrr(bMin: vec3f, bMax: vec3f, isStem: bool) -> vec4u {
  var packedOut = vec4u(0u);
  if (localLights.info.x > 0u && g.day < 0.85) {
    let pMid = g.eye + ((bMin + bMax) * 0.5) * u.fineScale;
    let gxy = vec2i(floor((pMid.xz - localLights.grid.xy) * localLights.grid.z));
    if (all(gxy >= vec2i(0)) && all(gxy < vec2i(8))) {
      let yLo = mix(bMin.y, bMax.y, select(0.20, 0.12, isStem));
      let yHi = mix(bMin.y, bMax.y, select(0.80, 0.88, isStem));
      let pLo = vec3f(pMid.x, g.eye.y + yLo * u.fineScale, pMid.z);
      let pHi = vec3f(pMid.x, g.eye.y + yHi * u.fineScale, pMid.z);
      let idx = u32(gxy.y * 8 + gxy.x);
      let packed = localLights.cells[idx >> 1u];
      let masks = select(packed.xy, packed.zw, (idx & 1u) != 0u);
      var sumIrr = vec3f(0.0);
      var dirSum = vec3f(0.0);
      var lumLo = 0.0;
      var lumHi = 0.0;
      for (var word = 0u; word < 2u; word++) {
        var mask = select(masks.x, masks.y, word == 1u);
        while (mask != 0u) {
          let l = localLights.items[word * 32u + countTrailingZeros(mask)];
          mask &= mask - 1u;
          let toLo = l.posRange.xyz - pLo;
          let toHi = l.posRange.xyz - pHi;
          let d2Lo = dot(toLo, toLo);
          let d2Hi = dot(toHi, toHi);
          let norm2Lo = d2Lo * l.posRange.w;
          let norm2Hi = d2Hi * l.posRange.w;
          if (min(norm2Lo, norm2Hi) >= 1.0) { continue; }
          var attLo = 0.0;
          if (norm2Lo < 1.0 && d2Lo > 1e-6) {
            let lLo = toLo * inverseSqrt(d2Lo);
            var spotLo = 1.0;
            if (l.dirCone.w > -1.5) {
              let k = clamp((dot(-lLo, l.dirCone.xyz) - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
              spotLo = k * k * (3.0 - 2.0 * k);
              spotLo = mix(spotLo, spotLo * (0.38 + 0.62 * spotLo * spotLo), l.shape.y);
            }
            let winLo = 1.0 - norm2Lo * norm2Lo;
            attLo = (winLo * winLo) / (1.0 + d2Lo * l.shape.x) * spotLo;
          }
          var attHi = 0.0;
          if (norm2Hi < 1.0 && d2Hi > 1e-6) {
            let lHi = toHi * inverseSqrt(d2Hi);
            var spotHi = 1.0;
            if (l.dirCone.w > -1.5) {
              let k = clamp((dot(-lHi, l.dirCone.xyz) - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
              spotHi = k * k * (3.0 - 2.0 * k);
              spotHi = mix(spotHi, spotHi * (0.38 + 0.62 * spotHi * spotHi), l.shape.y);
            }
            let winHi = 1.0 - norm2Hi * norm2Hi;
            attHi = (winHi * winHi) / (1.0 + d2Hi * l.shape.x) * spotHi;
          }
          let attAvg = 0.5 * (attLo + attHi);
          if (attAvg <= 1e-6) { continue; }
          let rgb = l.colSpot.rgb * attAvg;
          let lum = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
          let lColLum = dot(l.colSpot.rgb, vec3f(0.2126, 0.7152, 0.0722));
          let toMid = l.posRange.xyz - pMid;
          let d2Mid = dot(toMid, toMid);
          let lDir = select(vec3f(0.0, 1.0, 0.0), toMid * inverseSqrt(max(d2Mid, 1e-6)), d2Mid > 1e-6);
          sumIrr += rgb;
          dirSum += lDir * lum;
          lumLo += lColLum * attLo;
          lumHi += lColLum * attHi;
        }
      }
      let lumTotal = 0.5 * (lumLo + lumHi);
      if (lumTotal > 1e-6) {
        let peak = 0.95 * max(sumIrr.r, max(sumIrr.g, sumIrr.b));
        let irr = min(
          sumIrr / (1.0 + max(peak - ${LOCAL_DIFFUSE_KNEE.toFixed(2)}, 0.0) * ${LOCAL_DIFFUSE_SLOPE.toFixed(2)}),
          vec3f(65000.0),
        );
        let invLum = 1.0 / max(lumTotal, 1e-5);
        let d = clamp(dirSum * invLum, vec3f(-1.0), vec3f(1.0));
        let loGain = clamp(lumLo * invLum, 0.0, 2.0);
        let hiGain = clamp(lumHi * invLum, 0.0, 2.0);
        packedOut = vec4u(
          pack2x16float(irr.xy),
          pack2x16float(vec2f(irr.z, d.x)),
          pack2x16float(d.yz),
          pack2x16float(vec2f(loGain, hiGain)),
        );
      }
    }
  }
  return packedOut;
}

@compute @workgroup_size(64, 1, 1)
fn cs_cull_trees(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= c.counts.x || c.counts.y == 0u) {
    return;
  }
  let slot = findTreeBucket(idx, c.counts.y);
  let b = c.buckets[slot];
  let inst = instances[idx];
  let part = inst.info.y & 255u;
  if (part != 1u && inst.clumpMask == 0u) {
    return;
  }
  let bounds = treeInstanceBounds(inst, b.z, c.shiftReach.xyz);
  if (!hizTestFrustum6(bounds.center, bounds.radius, bounds.bMin, bounds.bMax, c.frustumPlanes)) {
    return;
  }
  let posed = (inst.info.y & ${POSED}u) != 0u;
  if (c.hizInfo.w != 0u && !posed) {
    if (!hizTestAabbVisible(bounds.bMin, bounds.bMax, c.vp, c.hizInfo.xy, c.hizInfo.z, hizTex)) {
      return;
    }
  }
  let localOut = atomicAdd(&drawArgs[slot].instanceCount, 1u);
  let outIdx = b.x + localOut;
  visibleIndices[outIdx] = idx;
  visibleIrradiance[outIdx] = treeCullLocalIrr(bounds.bMin, bounds.bMax, part == 1u);
  if (b.w != ${NO_WELL_DRAW}u) {
    atomicAdd(&drawArgs[b.w].instanceCount, 1u);
  }
}
`

/** Generates deterministic WGSL after boot selects the sun map size, keeping all local helpers strictly single-exit. */
export const streetTreeWgsl = (): string => /* wgsl */ `
override TREE_FAR_LOD: bool = false;
override TREE_WRITE_VEL: bool = false;

${TREE_SHARED_STRUCTS_WGSL}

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
@group(0) @binding(5) var<storage, read> instances: array<TreeInst>;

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
  @location(3) visIdx: u32,
  @location(4) visIrr: vec4u,
}

struct TreeOut {
  @builtin(position) pos: vec4f,
  @location(0) receiver: vec3f,
  @location(1) normal: vec3f,
  @location(2) albedo: vec3f,
  @location(3) curClip: vec4f,
  @location(4) prevClip: vec4f,
  @location(5) lampSun: vec4f,
  @location(6) uvAoY: vec4f,
  @location(7) farSkySh: vec4f,
  @location(8) @interpolate(flat) metaIds: vec4u,
}

struct TreeVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

const TREE_NEAR: f32 = 1.0;
const TREE_TWO_PI: f32 = 6.28318530718;
const TREE_GUTTER: f32 = ${TREE_ATLAS_GUTTER_FRAC.toFixed(6)};
const TREE_SUN_DAY_MIN: f32 = 0.005;
const TREE_SUN_PEAK_MIN: f32 = 0.002;

fn treeEvalPackedLocalIrr(packed: vec4u, n: vec3f, height01: f32) -> vec3f {
  let p0 = unpack2x16float(packed.x);
  let p1 = unpack2x16float(packed.y);
  let p2 = unpack2x16float(packed.z);
  let p3 = unpack2x16float(packed.w);
  let d = vec3f(p1.y, p2.x, p2.y);
  let dLen = length(d);
  let ndl = select(0.5, max(dot(n, d / max(dLen, 1e-5)), 0.0), dLen > 1e-4);
  let wrap = mix(0.5, ndl, dLen);
  let vGain = mix(p3.x, p3.y, clamp(height01, 0.0, 1.0));
  return vec3f(p0.x, p0.y, p1.x) * (wrap * vGain);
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

fn treeShouldFadeDiscard(worldDist: f32, posXY: vec2f) -> bool {
  let fadeStart = max(u.reach - ${TREE_FADE}.0, 1.0);
  var cut = false;
  if (worldDist > fadeStart) {
    let fadeFrac = clamp((u.reach - worldDist) / ${TREE_FADE}.0, 0.0, 1.0);
    cut = fadeFrac <= 0.001 || treeBayer4x4(posXY) > fadeFrac;
  }
  return cut;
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

@vertex fn vs(in: TreeIn, @builtin(instance_index) ii: u32) -> TreeOut {
  var out: TreeOut;
  let uFlags = u32(u.hasPrevCam + 0.5);
  let hasPrev = (uFlags & 1u) != 0u;
  let useInd = (uFlags & 2u) != 0u;
  let rawIdx = select(ii, in.visIdx, useInd);
  let inst = instances[min(rawIdx, arrayLength(&instances) - 1u)];

  let part = inst.info.y & 255u;
  let form = (inst.info.y >> 8u) & 255u;
  let subKind = u32(in.uvMeta.z + 0.5);
  let aux = in.uvMeta.w;
  let isStem = part == 1u;
  let isWell = subKind >= ${TREE_SUB_KIND.wellSoil}u;
  let posed = (inst.info.y & ${POSED}u) != 0u;
  let planted = (inst.info.y & ${FLAG_PLANTED}u) != 0u;
  let rBase = max(inst.extents.x, 0.05);
  let height = max(inst.extents.y, 0.1);
  // Decode stem sidewalk slope & concrete probe packed in inst.clumpMask (bit 31 == 0 when packed; 0xffffffff = legacy).
  let wellPacked = isStem && ((inst.clumpMask & 0x80000000u) == 0u);
  let rawSx = (i32(inst.clumpMask << 22u)) >> 22;
  let rawSz = (i32(inst.clumpMask << 12u)) >> 22;
  let rawLy = (i32(inst.clumpMask << 3u)) >> 23;
  let wellSlope = select(vec2f(0.0), vec2f(f32(rawSx), f32(rawSz)) * (1.0 / 1024.0), wellPacked);
  let wellLift = select(0.0, f32(rawLy) * (1.0 / 32.0), wellPacked);
  let probedValid = wellPacked && ((inst.clumpMask & (1u << 30u)) != 0u);
  let probedConcrete = wellPacked && ((inst.clumpMask & (1u << 29u)) != 0u);
  // A resident ground probe owns clearance even for a planted tree.
  // Wait for its answer before showing masonry or the leaf scatter.
  let urbanSpecies = form == 1u || form == 2u || form == 5u || form == 6u;
  let onSidewalk = select(planted || urbanSpecies, probedValid && probedConcrete, wellPacked);
  let hasWell = !posed && onSidewalk;
  let isBranch = isStem && !isWell && aux > 0.5;
  let clumpId = u32(in.normClump.w + 0.5) & 31u;
  let alive = (isStem || ((inst.clumpMask & (1u << clumpId)) != 0u)) && (!isWell || hasWell) && (!isBranch || height >= 14.0);

  if (alive) {
    var localPos = in.posAo.xyz;
    let localN = in.normClump.xyz;
    let bed = (inst.info.y >> 16u) & 255u;
    let fittedWell = isWell && wellPacked && bed >= 64u;
    let angle = select(inst.posYaw.w, f32(bed & 63u) / 256.0, fittedWell) * TREE_TWO_PI;
    let cosA = cos(angle);
    let sinA = sin(angle);
    let treeRand = treeHash(inst.info.z);
    let treeVal = treeHash(inst.info.z ^ 0x51f15e5u);

    var rotPos = vec3f(0.0);
    var rotN = vec3f(0.0, 1.0, 0.0);
    if (isWell) {
      // Slope-aligned urban tree well: shear Y along the local sidewalk grade so all 4 curb edges sit 100% flush.
      let effWellR = max(rBase, select(clamp(height * 0.020, 1.35, 2.55), clamp(height * 0.021, 1.40, 2.75), form < 5u));
      let radius = clamp(max(effWellR * 2.5, effWellR + 3.0), 6.2, 8.2);
      let wellHalf = select(radius, select(select(4.4, 6.2, bed >= 128u), 7.8, bed >= 192u), fittedWell);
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
      let lean = inst.extents.z;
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
      let palmMinY = max(14.5, max(inst.extents.x, inst.extents.z) * 0.66);
      let ext = select(max(inst.extents, vec3f(0.05)), max(inst.extents, vec3f(18.5, palmMinY, 18.5)), part == 3u);
      let sp = localPos * ext;
      rotPos = vec3f(sp.x * cosA - sp.z * sinA, sp.y, sp.x * sinA + sp.z * cosA);
      let invN = localN / ext;
      rotN = normalize(vec3f(invN.x * cosA - invN.z * sinA, invN.y, invN.x * sinA + invN.z * cosA));
    }

    let hasField = shadeExtra.windInfo.z > 0.001;
    let curTime = select(u.timeSec, shadeExtra.windState.x, hasField);
    let prevTime = select(u.prevTimeSec, shadeExtra.windState.y, hasField);
    var swayCur = vec3f(0.0);
    if (!isWell) {
      swayCur = treeWindSway(inst.info.z, clumpId, part, subKind, localPos, in.uvMeta.xy, inst.extents, curTime);
    }

    let pose = u.poses[min(inst.info.x, ${MAX_DOWN - 1}u)];
    let placed = inst.posYaw.xyz + rotPos;
    let windTakes = select(1.0, 0.25, posed);
    let baseCur = select(placed + u.shift, pose.at.xyz + treeTurned(pose.turn, placed), posed);
    rotN = select(rotN, treeTurned(pose.turn, rotN), posed);
    let pCur = baseCur + swayCur * windTakes;
    let d = dot(pCur, u.forward);
    let clip = vec4f(
      dot(pCur, u.right) / (u.tanHalf * u.aspect),
      dot(pCur, u.up) / u.tanHalf,
      TREE_NEAR / u.fineScale,
      d,
    );

    out.curClip = clip;
    out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);

    var prevClip = vec4f(0.0);
    if (TREE_WRITE_VEL && hasPrev) {
      var swayPrev = swayCur;
      if (!isWell && abs(curTime - prevTime) >= 1e-6) {
        swayPrev = treeWindSway(inst.info.z, clumpId, part, subKind, localPos, in.uvMeta.xy, inst.extents, prevTime);
      }
      let basePrev = select(placed + u.shift + u.eyeDelta, pose.atWas.xyz + treeTurned(pose.turnWas, placed), posed);
      let pPrev = basePrev + swayPrev * windTakes;
      prevClip = u.prevViewProj * vec4f(pPrev, 1.0);
    }
    out.prevClip = prevClip;
    out.receiver = pCur * u.fineScale;
    out.normal = rotN;

    let baseCol = treeDecodeBaseColor(inst.info.w, isStem && !isWell);
    let clumpRand = treeHash(inst.info.z ^ (clumpId * 0x9e3779b9u));
    if (subKind == ${TREE_SUB_KIND.wellLeaf}u) {
      // Warm autumn ochre / dry olive scattered fallen leaves on the tree-well soil bed.
      let leafBase = treeDecodeBaseColor(inst.info.w, false);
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
    if (useInd) {
      let hFrac = select(
        select(clamp(localPos.y * 0.5 + 0.5, 0.0, 1.0), clamp(localPos.y, 0.0, 1.0), isStem),
        0.0,
        isWell,
      );
      lampIrr = treeEvalPackedLocalIrr(in.visIrr, rotN, hFrac);
    } else if (localLights.info.x > 0u && g.day < 0.85) {
      lampIrr = localIrradiance(g.eye + out.receiver, rotN, 0.95);
    }
    var vSunVis = 1.0;
    var vSkySh = vec4f(0.0);
    if (TREE_FAR_LOD) {
      let sunPeak = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
      if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u && g.day > TREE_SUN_DAY_MIN && sunPeak > TREE_SUN_PEAK_MIN) {
        let s = sunlit(g.eye + out.receiver, rotN, 0u);
        if (s >= 0.0) { vSunVis = s; }
      }
      if (g.day > 0.02) {
        vSkySh = surfaceSkySH(rotN);
      }
    }
    out.lampSun = vec4f(lampIrr, vSunVis);
    out.farSkySh = vSkySh;
    out.uvAoY = vec4f(in.uvMeta.x, in.uvMeta.y, in.posAo.w, localPos.y);
    out.metaIds = vec4u(part, subKind, form, inst.info.z & 0xffffu);
  }

  return out;
}

// Zero-discard Early-Z opaque bark, soil, and concrete tree-well shader (called directly by DITHER=0 fs_opaque*).
fn evalOpaqueTreeColor(in: TreeOut, dPosDx: vec3f, dPosDy: vec3f, dUvDx: vec2f, dUvDy: vec2f) -> vec4f {
  let subKind = in.metaIds.y;
  let form = in.metaIds.z;
  let isBark = subKind == ${TREE_SUB_KIND.bark}u;
  let isConcrete = subKind == ${TREE_SUB_KIND.wellConcrete}u;

  let tileCol = f32(subKind & 3u);
  let tileRow = f32(subKind >> 2u);
  let cellW = 0.25;
  let cellH = 0.5;
  let gx = cellW * TREE_GUTTER;
  let gy = cellH * TREE_GUTTER;
  let innerSpan = vec2f(cellW - 2.0 * gx, cellH - 2.0 * gy);
  let tileOrigin = vec2f(tileCol * cellW + gx, tileRow * cellH + gy);
  let atlasUv = tileOrigin + fract(in.uvAoY.xy) * innerSpan;

  let rawGx = dUvDx * innerSpan;
  let rawGy = dUvDy * innerSpan;
  let maxG = 0.015625;
  let gLen = max(length(rawGx), length(rawGy));
  let gScale = select(1.0, maxG / gLen, gLen > maxG);
  let texAlb = textureSampleGrad(treeAlbedoTex, treeAtlasSampler, atlasUv, rawGx * gScale, rawGy * gScale);
  let texNr = textureSampleGrad(treeNormRoughTex, treeAtlasSampler, atlasUv, rawGx * gScale, rawGy * gScale);

  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let dist = length(ray) * max(in.curClip.w, 0.0) * u.fineScale;

  let texLin = treeSrgbToLinear(texAlb.rgb);
  let nBase = normalize(in.normal);
  let tbn = treeCotangentFrame(nBase, dPosDx, dPosDy, dUvDx, dUvDy);
  let tnXY = texNr.rg * 2.0 - 1.0;

  let rain = clamp(g.weather.x, 0.0, 1.0);
  let wet = smoothstep(0.02, 0.85, rain);

  var n = nBase;
  var albedo = in.albedo;
  var rough = 0.88;
  var ao = clamp(in.uvAoY.z, 0.25, 1.0);
  var specAo = ao;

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
  } else {
    // Rich dark organic tree-well soil + scattered fallen leaf flecks with grounded root-contact AO (never black plate).
    let sTn = normalize(vec3f(tnXY * 0.82, sqrt(max(1.0 - dot(tnXY, tnXY), 0.12))));
    n = normalize(tbn * sTn);
    albedo = texLin * 1.12 * mix(1.0, 0.55, wet);
    rough = mix(clamp(texNr.b, 0.86, 0.95), 0.48, wet);
    ao = clamp(in.uvAoY.z * mix(0.58, 1.0, texNr.a), 0.28, 1.0);
    specAo = mix(ao, 1.0, wet * 0.12);
  }

  let receiver = g.eye + in.receiver;
  let sunPeak = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
  let ndl = max(dot(n, g.sun), 0.0);
  var sunVis = 1.0;
  if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u && g.day > TREE_SUN_DAY_MIN && sunPeak > TREE_SUN_PEAK_MIN && ndl > 0.0) {
    let s = sunlit(receiver, n, 0u);
    if (s >= 0.0) { sunVis = s; }
  }
  let direct = select(0.0, ndl * sunVis, sunPeak > TREE_SUN_PEAK_MIN);

  var shIrr = vec4f(0.0);
  if (g.day > 0.02) { shIrr = surfaceSkySH(n); }
  skyShIrr = shIrr;
  var col = shadePbrAo(albedo, n, rd, g.sun, direct, ao, vec3f(ao), specAo, rough, 0.0, 0.0);
  col += albedo * in.lampSun.xyz * 0.85;

  let uv = ndc * vec2f(0.5, -0.5) + 0.5;
  col = surfaceAir(col, hazeColour(rd), rd, dist, uv);
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

// Near/mid L0 & L1 alpha-clipped botanical foliage + fallen well leaves (early alpha discard before normRough fetch).
fn evalFoliageTreeColor(in: TreeOut, frontFacing: bool) -> vec4f {
  // Compute screen-space derivatives in uniform control flow BEFORE alpha-clip discard.
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);

  let part = in.metaIds.x;
  let subKind = in.metaIds.y;
  let form = in.metaIds.z;
  let isPalm = part == 3u;
  let isWellLeaf = subKind == ${TREE_SUB_KIND.wellLeaf}u;

  let tileIdx = select(subKind, 0u, isWellLeaf);
  let tileCol = f32(tileIdx & 3u);
  let tileRow = f32(tileIdx >> 2u);
  let cellW = 0.25;
  let cellH = 0.5;
  let gx = cellW * TREE_GUTTER;
  let gy = cellH * TREE_GUTTER;
  let innerSpan = vec2f(cellW - 2.0 * gx, cellH - 2.0 * gy);
  let tileOrigin = vec2f(tileCol * cellW + gx, tileRow * cellH + gy);
  let atlasUv = tileOrigin + clamp(in.uvAoY.xy, vec2f(0.0), vec2f(1.0)) * innerSpan;

  let rawGx = dUvDx * innerSpan;
  let rawGy = dUvDy * innerSpan;
  let maxG = 0.03125;
  let gLen = max(length(rawGx), length(rawGy));
  let gScale = select(1.0, maxG / gLen, gLen > maxG);
  let gradX = rawGx * gScale;
  let gradY = rawGy * gScale;
  let texAlb = textureSampleGrad(treeAlbedoTex, treeAtlasSampler, atlasUv, gradX, gradY);

  // Alpha-clipped botanical foliage cards & fallen well leaves (discard before normRough texture fetch & lighting).
  if (texAlb.a < ${TREE_ALPHA_CUTOFF.toFixed(2)}) { discard; }

  let texNr = textureSampleGrad(treeNormRoughTex, treeAtlasSampler, atlasUv, gradX, gradY);

  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let dist = length(ray) * max(in.curClip.w, 0.0) * u.fineScale;

  let texLin = treeSrgbToLinear(texAlb.rgb);
  let nBase = normalize(in.normal);
  let tbn = treeCotangentFrame(nBase, dPosDx, dPosDy, dUvDx, dUvDy);
  let tnXY = texNr.rg * 2.0 - 1.0;

  let rain = clamp(g.weather.x, 0.0, 1.0);
  let wet = smoothstep(0.02, 0.85, rain);
  let flipSign = select(-1.0, 1.0, frontFacing);

  var n = nBase;
  var albedo = in.albedo;
  var rough = 0.62;
  var ao = clamp(in.uvAoY.z, 0.25, 1.0);
  var specAo = ao;
  var translucency = 0.0;

  if (isWellLeaf) {
    let lTn = normalize(vec3f(tnXY * (0.20 * flipSign), 1.0));
    n = normalize(tbn * lTn);
    albedo = in.albedo * (texLin * 1.25) * mix(1.0, 0.76, wet);
    rough = mix(0.68, 0.44, wet);
    ao = clamp(in.uvAoY.z * 0.88, 0.38, 0.94);
    specAo = ao * 0.80;
  } else {
    // Botanical double-sided fine-leaf cards & palm fronds (zero painted brown twigs):
    // Keep volumetric spherical crown normal dominant so wet & dry foliage NEVER blows out flat card planes!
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
  let sunPeak = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
  let rawNdl = dot(n, g.sun);
  let ndl = max(rawNdl, 0.0);
  // Soft wrap-diffuse on botanical foliage keeps shadowed undersides rich deep green instead of crushing black.
  let wrapNdl = clamp((rawNdl + 0.26) / 1.26, 0.0, 1.0);
  let needSun = select(ndl > 0.0, wrapNdl > 0.0 || g.day > 0.02, !isWellLeaf);
  var sunVis = 1.0;
  if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u && g.day > TREE_SUN_DAY_MIN && sunPeak > TREE_SUN_PEAK_MIN && needSun) {
    let s = sunlit(receiver, n, 0u);
    if (s >= 0.0) { sunVis = s; }
  }
  let direct = select(0.0, select(ndl, mix(ndl, wrapNdl, 0.50), !isWellLeaf) * sunVis, sunPeak > TREE_SUN_PEAK_MIN);

  var shIrr = vec4f(0.0);
  if (g.day > 0.02) { shIrr = surfaceSkySH(n); }
  skyShIrr = shIrr;
  // Shade wet foliage with smooth spherical crown normal so GGX highlights wrap organically across the crown (zero white card blobs).
  let nShade = select(n, normalize(mix(nBase, n, 0.35)), !isWellLeaf && wet > 0.05);
  var col = shadePbrAo(albedo, nShade, rd, g.sun, direct, ao, vec3f(ao), specAo, rough, 0.0, 0.0);

  if (!isWellLeaf) {
    // Subtle multi-scatter canopy fill lifts shaded undersides into rich deep botanical green rather than black.
    let scatterWrap = clamp((dot(nBase, g.sun) + 0.45) / 1.45, 0.0, 1.0);
    col += albedo * (g.lightFill.rgb * 0.14 + g.lightSun.rgb * (0.08 * scatterWrap * sunVis) * g.day) * ao;

    // Restrained satin rain sheen on upward-facing outer leaf clusters (capped <= 0.04, strictly spherical crown normal).
    if (wet > 0.001) {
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
      let lampGlint = min(in.lampSun.xyz * (0.02 + 0.05 * fres) * skyExposure, vec3f(0.05));
      col += (skyGlint + lampGlint) * wet * specAo;
    }

    // Warm golden-green backlit subsurface translucency & sunlit outer-leaf rim glow.
    if (g.day > 0.02) {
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
  }

  let lampScale = select(${LEAF_LAMP.toFixed(2)}, 0.85, isWellLeaf);
  col += albedo * in.lampSun.xyz * lampScale;

  let nightAmt = nightT2();
  if (!isWellLeaf && nightAmt > 0.001) {
    let standIn = smoothstep(580.0, 1200.0, dist);
    col += leafNight(albedo, n, receiver, standIn) * clamp(nightAmt * 1.4, 0.0, 1.0) * 0.55;
  }

  let uv = ndc * vec2f(0.5, -0.5) + 0.5;
  col = surfaceAir(col, hazeColour(rd), rd, dist, uv);
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

// Far L2 alpha-clipped foliage shader (#2646): uses vertex-hoisted sunlit() + surfaceSkySH(), skips normRough & cotangent.
fn evalFarFoliageTreeColor(in: TreeOut) -> vec4f {
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);

  let part = in.metaIds.x;
  let subKind = in.metaIds.y;
  let form = in.metaIds.z;
  let isPalm = part == 3u;

  let tileCol = f32(subKind & 3u);
  let tileRow = f32(subKind >> 2u);
  let cellW = 0.25;
  let cellH = 0.5;
  let gx = cellW * TREE_GUTTER;
  let gy = cellH * TREE_GUTTER;
  let innerSpan = vec2f(cellW - 2.0 * gx, cellH - 2.0 * gy);
  let tileOrigin = vec2f(tileCol * cellW + gx, tileRow * cellH + gy);
  let atlasUv = tileOrigin + clamp(in.uvAoY.xy, vec2f(0.0), vec2f(1.0)) * innerSpan;

  let rawGx = dUvDx * innerSpan;
  let rawGy = dUvDy * innerSpan;
  let maxG = 0.03125;
  let gLen = max(length(rawGx), length(rawGy));
  let gScale = select(1.0, maxG / gLen, gLen > maxG);
  let texAlb = textureSampleGrad(treeAlbedoTex, treeAtlasSampler, atlasUv, rawGx * gScale, rawGy * gScale);

  if (texAlb.a < ${TREE_ALPHA_CUTOFF.toFixed(2)}) { discard; }

  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let worldDist = length(ray) * max(in.curClip.w, 0.0);
  if (treeShouldFadeDiscard(worldDist, in.pos.xy)) { discard; }
  let dist = worldDist * u.fineScale;

  let texLin = treeSrgbToLinear(texAlb.rgb);
  let n = normalize(in.normal);
  let rain = clamp(g.weather.x, 0.0, 1.0);
  let wet = smoothstep(0.02, 0.85, rain);

  let albedo = in.albedo * (texLin * 1.14) * mix(1.0, 0.84, wet);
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
  let rough = mix(dryLeafR, wetLeafR, wet);
  let crownGrad = mix(0.78, 1.0, smoothstep(-0.85, 0.85, in.uvAoY.w));
  let ao = clamp(in.uvAoY.z * crownGrad, 0.44, 1.0);
  let specAo = ao * mix(0.88, 0.70, wet);
  let translucency = select(0.75, 0.70, isPalm) * select(1.0, 0.58, form == 4u);

  let sunPeak = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
  let sunVis = in.lampSun.w;
  let rawNdl = dot(n, g.sun);
  let ndl = max(rawNdl, 0.0);
  let wrapNdl = clamp((rawNdl + 0.26) / 1.26, 0.0, 1.0);
  let direct = select(0.0, mix(ndl, wrapNdl, 0.50) * sunVis, sunPeak > TREE_SUN_PEAK_MIN);

  skyShIrr = in.farSkySh;
  var col = shadePbrAo(albedo, n, rd, g.sun, direct, ao, vec3f(ao), specAo, rough, 0.0, 0.0);

  let scatterWrap = clamp((rawNdl + 0.45) / 1.45, 0.0, 1.0);
  col += albedo * (g.lightFill.rgb * 0.14 + g.lightSun.rgb * (0.08 * scatterWrap * sunVis) * g.day) * ao;

  if (wet > 0.001) {
    let ndv = max(dot(n, -rd), 0.05);
    let omNdv = 1.0 - ndv;
    let omNdv2 = omNdv * omNdv;
    let fres = min(0.04 + 0.96 * (omNdv2 * omNdv2 * omNdv), 0.35);
    let refl = reflect(rd, n);
    let skyExposure = smoothstep(0.08, 0.75, n.y) * smoothstep(0.45, 0.95, in.uvAoY.z);
    let skyUp = smoothstep(0.0, 0.85, refl.y);
    let wetSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
    let rawSkyGlint = mix(g.lightFill.rgb, wetSky, 0.40) * skyUp * skyExposure * (0.015 + 0.055 * fres) * select(1.0, 1.10, isPalm);
    let skyGlint = min(rawSkyGlint, vec3f(0.04));
    let lampGlint = min(in.lampSun.xyz * (0.02 + 0.05 * fres) * skyExposure, vec3f(0.05));
    col += (skyGlint + lampGlint) * wet * specAo;
  }

  if (g.day > 0.02) {
    let vds = clamp(dot(rd, g.sun), 0.0, 1.0);
    let backTrans = (vds * vds * sqrt(vds)) * 0.78 + max(dot(-n, g.sun), 0.0) * 0.42;
    let rimEdge = pow(1.0 - max(dot(n, -rd), 0.0), 1.6) * 0.32 * clamp(rawNdl + 0.5, 0.0, 1.0);
    let backEdge = 0.42 + 0.58 * smoothstep(0.44, 0.94, in.uvAoY.z);
    let sssTint = mix(vec3f(1.52, 1.58, 0.44), vec3f(1.32, 1.42, 0.58), shadeExtra.skyReflect.z);
    let sunTop = smoothstep(-0.30, 0.80, in.uvAoY.w) * (0.42 + 0.58 * smoothstep(0.44, 0.94, in.uvAoY.z));
    let warmBounce = direct * sunTop * (1.0 - 0.55 * wet) * 0.42 * translucency;
    let warmTint = vec3f(1.36, 1.42, 0.48);
    col += g.lightSun.rgb * albedo * (sssTint * (backTrans + rimEdge) * backEdge * sunVis * translucency * 0.95 + warmTint * warmBounce) * g.day;
  }

  col += albedo * in.lampSun.xyz * ${LEAF_LAMP.toFixed(2)};

  let nightAmt = nightT2();
  if (nightAmt > 0.001) {
    let standIn = smoothstep(580.0, 1200.0, dist);
    col += leafNight(albedo, n, g.eye + in.receiver, standIn) * clamp(nightAmt * 1.4, 0.0, 1.0) * 0.55;
  }

  let uv = ndc * vec2f(0.5, -0.5) + 0.5;
  col = surfaceAir(col, hazeColour(rd), rd, dist, uv);
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

fn evalTreeVelocity(in: TreeOut) -> vec2f {
  var vel = vec2f(0.0);
  if ((u32(u.hasPrevCam + 0.5) & 1u) != 0u) {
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

@fragment fn fs_opaque(in: TreeOut) -> @location(0) vec4f {
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);
  return evalOpaqueTreeColor(in, dPosDx, dPosDy, dUvDx, dUvDy);
}

@fragment fn fs_opaque_vel(in: TreeOut) -> TreeVelOut {
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);
  let col = evalOpaqueTreeColor(in, dPosDx, dPosDy, dUvDx, dUvDy);
  return TreeVelOut(col, evalTreeVelocity(in));
}

@fragment fn fs_opaque_fade(in: TreeOut) -> @location(0) vec4f {
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);
  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let worldDist = length(ray) * max(in.curClip.w, 0.0);
  if (treeShouldFadeDiscard(worldDist, in.pos.xy)) { discard; }
  return evalOpaqueTreeColor(in, dPosDx, dPosDy, dUvDx, dUvDy);
}

@fragment fn fs_opaque_fade_vel(in: TreeOut) -> TreeVelOut {
  let dPosDx = dpdx(in.receiver);
  let dPosDy = dpdy(in.receiver);
  let dUvDx = dpdx(in.uvAoY.xy);
  let dUvDy = dpdy(in.uvAoY.xy);
  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let worldDist = length(ray) * max(in.curClip.w, 0.0);
  if (treeShouldFadeDiscard(worldDist, in.pos.xy)) { discard; }
  let col = evalOpaqueTreeColor(in, dPosDx, dPosDy, dUvDx, dUvDy);
  return TreeVelOut(col, evalTreeVelocity(in));
}

@fragment fn fs_foliage(in: TreeOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  return evalFoliageTreeColor(in, ff);
}

@fragment fn fs_foliage_vel(in: TreeOut, @builtin(front_facing) ff: bool) -> TreeVelOut {
  let col = evalFoliageTreeColor(in, ff);
  return TreeVelOut(col, evalTreeVelocity(in));
}

@fragment fn fs_foliage_far(in: TreeOut) -> @location(0) vec4f {
  return evalFarFoliageTreeColor(in);
}

@fragment fn fs_foliage_far_vel(in: TreeOut) -> TreeVelOut {
  let col = evalFarFoliageTreeColor(in);
  return TreeVelOut(col, evalTreeVelocity(in));
}
`

interface TreePipelines {
  readonly bgl0: GPUBindGroupLayout
  readonly bgl1: GPUBindGroupLayout
  readonly cullBgl: GPUBindGroupLayout
  readonly opaque: GPURenderPipeline
  readonly opaqueVel: GPURenderPipeline
  readonly opaqueFade: GPURenderPipeline
  readonly opaqueFadeVel: GPURenderPipeline
  readonly foliage: GPURenderPipeline
  readonly foliageVel: GPURenderPipeline
  readonly foliageFar: GPURenderPipeline
  readonly foliageFarVel: GPURenderPipeline
  readonly cull: GPUComputePipeline | null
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
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const [module, cullModule] = await Promise.all([
    shader(device, 'street-trees', streetTreeWgsl()),
    hasCompute ? shader(device, 'street-trees-cull', streetTreeCullWgsl()) : Promise.resolve(null),
  ])
  const bgl0 = device.createBindGroupLayout({
    label: 'street-trees-own',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const bgl1 = device.createBindGroupLayout({
    label: 'street-trees-world',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 6, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const cullBgl = device.createBindGroupLayout({
    label: 'street-trees-cull',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: CULL_UNIFORM_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: UNIFORM_BYTES } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'street-trees', bindGroupLayouts: [bgl0, bgl1] })
  const cullLayout = device.createPipelineLayout({ label: 'street-trees-cull', bindGroupLayouts: [cullBgl] })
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
      arrayStride: 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 3, offset: 0, format: 'uint32' },
      ],
    },
    {
      arrayStride: 16,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 4, offset: 0, format: 'uint32x4' },
      ],
    },
  ]
  const depthStencil: GPUDepthStencilState = {
    format: DEPTH,
    depthWriteEnabled: true,
    depthCompare: 'greater',
  }
  const [
    opaque,
    opaqueVel,
    opaqueFade,
    opaqueFadeVel,
    foliage,
    foliageVel,
    foliageFar,
    foliageFarVel,
    cull,
  ] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 0 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque-vel',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 1 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque-fade',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 0 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque_fade', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-opaque-fade-vel',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 1 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_opaque_fade_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 0 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage-vel',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 0, TREE_WRITE_VEL: 1 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage-far',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 1, TREE_WRITE_VEL: 0 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage_far', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'street-trees-foliage-far-vel',
      layout,
      vertex: { module, entryPoint: 'vs', constants: { TREE_FAR_LOD: 1, TREE_WRITE_VEL: 1 }, buffers: vertexBuffers },
      fragment: { module, entryPoint: 'fs_foliage_far_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      depthStencil,
    }, { warmPhase: 'first5m' }),
    cullModule
      ? createComputePipelineAsync(device, {
          label: 'street-trees-cull',
          layout: cullLayout,
          compute: { module: cullModule, entryPoint: 'cs_cull_trees' },
        }, { warmPhase: 'first5m' })
      : Promise.resolve(null),
  ])
  return {
    bgl0,
    bgl1,
    cullBgl,
    opaque,
    opaqueVel,
    opaqueFade,
    opaqueFadeVel,
    foliage,
    foliageVel,
    foliageFar,
    foliageFarVel,
    cull,
  }
}

/** Compiles all street-tree render + compute culling pipelines once per `(device, format)` in `first5m`. */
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
  const [nearDist, midDist] = TREE_LOD_DISTANCES[tier]
  const nearD2 = nearDist * nearDist
  const midD2 = midDist * midDist
  const [hedgeNearDist, hedgeMidDist] = HEDGE_LOD_DISTANCES[tier]
  const hedgeNearD2 = hedgeNearDist * hedgeNearDist
  const hedgeMidD2 = hedgeMidDist * hedgeMidDist
  const fadeSafeDist = Math.max(midDist, budget.reach - TREE_FADE - STEM_FADE_SAFE_MARGIN)
  const fadeSafeD2 = fadeSafeDist * fadeSafeDist
  const nearBuckets = isPhone ? NEAR_BUCKET_PHONE : NEAR_BUCKET_DESKTOP
  const midBuckets = isPhone ? FAR_BUCKET_PHONE : MID_BUCKET_DESKTOP
  const farBuckets = isPhone ? FAR_BUCKET_PHONE : FAR_BUCKET_DESKTOP

  const {
    bgl0,
    bgl1,
    cullBgl,
    opaque,
    opaqueVel,
    opaqueFade,
    opaqueFadeVel,
    foliage,
    foliageVel,
    foliageFar,
    foliageFarVel,
    cull: cullPipe,
  } = await treePipelinesFor(device, format)
  const templates = buildStreetTreeTemplates()
  const atlas = createStreetTreeAtlas(device, tier)

  const meshBytes = templates.words.byteLength
  const instanceBytes = maxInstances * INSTANCE_WORDS * 4
  const visibleIndexBytes = maxInstances * 4
  const visibleIrradianceBytes = maxInstances * 16
  const uniformBytes = UNIFORM_BYTES + TREE_LOOKS_BYTES + CULL_UNIFORM_BYTES
  const indirectBytes = DRAW_ARGS_BYTES * 2
  const totalBufferBytes = meshBytes + instanceBytes + visibleIndexBytes + visibleIrradianceBytes + uniformBytes + indirectBytes

  const meshBuffer = device.createBuffer({
    label: 'street-trees-mesh',
    size: meshBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(meshBuffer, 0, templates.words)

  const instanceBuffer = device.createBuffer({
    label: 'street-trees-inst',
    size: instanceBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const visibleIndicesBuffer = device.createBuffer({
    label: 'street-trees-vis-idx',
    size: visibleIndexBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const visibleIrradianceBuffer = device.createBuffer({
    label: 'street-trees-vis-irr',
    size: visibleIrradianceBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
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

  const cullUniformBuffer = device.createBuffer({
    label: 'street-trees-cull-u',
    size: CULL_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  const drawArgsBuffer = device.createBuffer({
    label: 'street-trees-draw-args',
    size: DRAW_ARGS_BYTES,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const resetArgsBuffer = device.createBuffer({
    label: 'street-trees-reset-args',
    size: DRAW_ARGS_BYTES,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })

  // 1x1 zero-filled r32float fallback Hi-Z view when Hi-Z is inactive (depth 0 = sky -> never falsely occludes).
  const dummyHizTex = device.createTexture({
    label: 'street-trees-dummy-hiz',
    size: [1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummyHizTex }, new Float32Array([0]), { bytesPerRow: 4 }, [1, 1])
  const dummyHizView = dummyHizTex.createView()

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
      { binding: 5, resource: { buffer: instanceBuffer } },
    ],
  })

  let cachedCullBg: GPUBindGroup | null = null
  let cachedCullHizView: GPUTextureView | null = null
  let cachedCullGlobals: GPUBuffer | null = null
  let cachedCullLocalLights: GPUBuffer | null = null
  const cullGroupFor = (hizView: GPUTextureView, globals: GPUBuffer, localLightsBuf: GPUBuffer): GPUBindGroup => {
    if (
      !cachedCullBg ||
      cachedCullHizView !== hizView ||
      cachedCullGlobals !== globals ||
      cachedCullLocalLights !== localLightsBuf
    ) {
      cachedCullHizView = hizView
      cachedCullGlobals = globals
      cachedCullLocalLights = localLightsBuf
      cachedCullBg = device.createBindGroup({
        label: 'street-trees-cull-bg',
        layout: cullBgl,
        entries: [
          { binding: 0, resource: { buffer: cullUniformBuffer } },
          { binding: 1, resource: { buffer: uniformBuffer } },
          { binding: 2, resource: { buffer: instanceBuffer } },
          { binding: 3, resource: hizView },
          { binding: 4, resource: { buffer: drawArgsBuffer } },
          { binding: 5, resource: { buffer: visibleIndicesBuffer } },
          { binding: 6, resource: { buffer: visibleIrradianceBuffer } },
          { binding: 7, resource: { buffer: globals } },
          { binding: 8, resource: { buffer: localLightsBuf } },
        ],
      })
    }
    return cachedCullBg
  }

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
  const bucketPrimarySlot = new Int32Array(BUCKET_COUNT)
  const resetArgsU32 = new Uint32Array(MAX_DRAW_BATCHES * 4)
  const draws: DrawBatch[] = Array.from({ length: MAX_DRAW_BATCHES }, () => ({
    stage: 'foliage',
    bucketKind: 0,
    wellDrawSlot: NO_WELL_DRAW,
    vertexFirst: 0,
    vertexCount: 0,
    instanceFirst: 0,
    instanceCount: 0,
  }))
  const uData = new Float32Array(UNIFORM_FLOATS)
  const cullUAb = new ArrayBuffer(CULL_UNIFORM_BYTES)
  const cullUF32 = new Float32Array(cullUAb)
  const cullUU32 = new Uint32Array(cullUAb)
  const cullFlagF32 = new Float32Array(1)
  const prevCamZero: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamZero,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }

  let destroyed = false
  let uploadedTrees: StreetTrees | null = null
  let uploadedRevision = -1
  let uploadedCount = 0
  let activeDrawCount = 0
  let activePrimaryDraws = 0
  let activeOpaqueSettledDraws = 0
  let activeOpaqueDraws = 0
  let activeNearMidFoliageEnd = 0
  let activeVertices = 0
  let instanceUploads = 0
  let lastSeconds = NaN
  let preparedWorldGroup: GPUBindGroup | null = null
  let preparedGlobals: GPUBuffer | null = null
  let preparedLocalLights: GPUBuffer | null = null
  let preparedWriteVel = false
  let preparedHasPrevCam = false
  let preparedFineScale = 1
  let cullDispatched = false
  let hizActive = false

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
    get cullActive() { return cullDispatched },
    get hizActive() { return hizActive },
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

  const stageOfBucket = (b: number): DrawStage =>
    b <= 4 ? 'opaque' : b === 5 ? 'opaqueFade' : b <= 18 ? 'foliage' : 'foliageFar'

  const uploadInstances = (trees: StreetTrees, revision: number): void => {
    const count = Math.min(trees.count, maxInstances)
    bucketCounts.fill(0)
    bucketPrimarySlot.fill(-1)
    const f = trees.floats
    const u = trees.uints
    const groups = trees.groups
    for (let gi = 0; gi < groups.length; gi++) {
      const grp = groups[gi]
      const end = Math.min(grp.first + grp.count, count)
      const bNear = nearBuckets[gi]
      const bMid = midBuckets[gi]
      const bFar = farBuckets[gi]
      const isStemGroup = gi === 7 || gi === 8
      for (let slot = grp.first; slot < end; slot++) {
        const j = slot * INSTANCE_WORDS
        const meta = u[j + 9]
        const lies = meta & POSED ? trees.poseAt(u[j + 8]) : null
        const dx = lies ? lies[0] - trees.anchorX : f[j]
        const dz = lies ? lies[2] - trees.anchorZ : f[j + 2]
        const d2 = dx * dx + dz * dz
        const isShrub = gi === 0 && ((meta >>> 8) & 255) === SHRUB_FORM
        const limNear2 = isShrub ? hedgeNearD2 : nearD2
        const limMid2 = isShrub ? hedgeMidD2 : midD2
        let bucket = d2 <= limNear2 ? bNear : d2 <= limMid2 ? bMid : bFar
        // Desktop L2 stems split into settled Early-Z (bucket 4, DITHER=0) vs fading outer ring (bucket 5, DITHER=1).
        if (!isPhone && isStemGroup && bucket === 4 && !lies && d2 > fadeSafeD2) {
          bucket = 5
        }
        instanceBuckets[slot] = bucket
        bucketCounts[bucket]++
      }
    }

    let running = 0
    let drawIdx = 0
    let opaqueSettledCount = 0
    let opaqueTotalCount = 0
    let nearMidFoliageEnd = 0
    let verts = 0
    // Emit primary buckets in front-to-back stage order:
    //   0..4:   opaque settled (Early-Z, DITHER=0)
    //   5:      opaque fading (DITHER=1)
    //   6..18:  near/mid L0 & L1 alpha-clipped foliage
    //   19..21: far L2 alpha-clipped foliage
    for (let b = 0; b < BUCKET_COUNT; b++) {
      const n = bucketCounts[b]
      bucketOffsets[b] = running
      bucketCursor[b] = running
      if (n > 0) {
        const range = templates.ranges[BUCKET_TEMPLATE_INDEX[b]]
        const stage = stageOfBucket(b)
        const slotIdx = drawIdx++
        bucketPrimarySlot[b] = slotIdx
        const batch = draws[slotIdx]
        batch.stage = stage
        batch.bucketKind = b
        batch.wellDrawSlot = NO_WELL_DRAW
        batch.vertexFirst = range.firstVertex
        batch.vertexCount = range.vertexCount
        batch.instanceFirst = running
        batch.instanceCount = n
        if (stage === 'opaque') {
          opaqueSettledCount++
          opaqueTotalCount++
        } else if (stage === 'opaqueFade') {
          opaqueTotalCount++
        }
        if (b <= 18) nearMidFoliageEnd = drawIdx
        verts += range.vertexCount * n
        running += n
      }
    }
    const primaryCount = drawIdx

    // Companion alpha-clipped scattered fallen well-leaf draws for L0 stems (broadleaf on all tiers, palms on desktop).
    // Each companion draw reuses its parent L0 stem bucket's compacted `visibleIndices` slice.
    const wellLeafRange = templates.ranges[WELL_LEAF_RANGE_INDEX]
    const wellLeafStemBuckets = isPhone ? [0] : [0, 1]
    for (const sb of wellLeafStemBuckets) {
      const n = bucketCounts[sb]
      if (n > 0) {
        const slotIdx = drawIdx++
        const parentSlot = bucketPrimarySlot[sb]
        if (parentSlot >= 0) draws[parentSlot].wellDrawSlot = slotIdx
        const batch = draws[slotIdx]
        batch.stage = 'foliage'
        batch.bucketKind = WELL_LEAF_RANGE_INDEX
        batch.wellDrawSlot = NO_WELL_DRAW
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

    for (let i = 0; i < drawIdx; i++) {
      const d = draws[i]
      const o = i * 4
      resetArgsU32[o + 0] = d.vertexCount
      resetArgsU32[o + 1] = 0
      resetArgsU32[o + 2] = d.vertexFirst
      // Keep firstInstance = 0 in drawIndirect (baseline WebGPU without `indirect-first-instance`);
      // each draw binds `visibleIndicesBuffer` at byte offset `d.instanceFirst * 4` on vertex slot 1.
      resetArgsU32[o + 3] = 0
    }

    unveilDropped(trees, count)
    if (count > 0) {
      device.queue.writeBuffer(instanceBuffer, 0, staging, 0, count * INSTANCE_WORDS)
      if (drawIdx > 0) {
        device.queue.writeBuffer(resetArgsBuffer, 0, resetArgsU32, 0, drawIdx * 4)
      }
      instanceUploads++
    }
    // Critical veil invariant (Slice A5): only mark uploaded AFTER queue.writeBuffer completes.
    uploadedTrees = trees
    uploadedRevision = revision
    uploadedCount = count
    activeDrawCount = drawIdx
    activePrimaryDraws = primaryCount
    activeOpaqueSettledDraws = opaqueSettledCount
    activeOpaqueDraws = opaqueTotalCount
    activeNearMidFoliageEnd = Math.max(opaqueTotalCount, nearMidFoliageEnd)
    activeVertices = verts
    trees.markUploaded(revision)
    veilUploaded(trees, count)
  }

  return {
    stats,
    prepare(to, view, trees, world, seconds, temporal) {
      cullDispatched = false
      hizActive = false
      if (destroyed) return false
      veil.setOrigin(view.eye[0], view.eye[2])
      const revision = trees.pack()
      if (trees !== uploadedTrees || revision !== uploadedRevision) {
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
      const aspect = to.size[0] / Math.max(1, to.size[1])
      const fineScale = world.fineScale ?? 1
      const shiftX = trees.anchorX - view.eye[0]
      const shiftY = -view.eye[1]
      const shiftZ = trees.anchorZ - view.eye[2]

      // Subtract camera eye from tree anchor in f64 on CPU so GPU receives eye-relative f32.
      uData[0] = shiftX
      uData[1] = shiftY
      uData[2] = shiftZ
      uData[3] = view.tanHalf
      uData[4] = view.right[0]
      uData[5] = view.right[1]
      uData[6] = view.right[2]
      uData[7] = aspect
      uData[8] = view.up[0]
      uData[9] = view.up[1]
      uData[10] = view.up[2]
      uData[11] = fineScale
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

      // Stage frustum + eye-relative VP + active bucket spans for `dispatchCull` (zero allocations).
      cullUF32[0] = shiftX
      cullUF32[1] = shiftY
      cullUF32[2] = shiftZ
      cullUF32[3] = trees.budget.reach
      cullUU32[8] = uploadedCount >>> 0
      cullUU32[9] = activePrimaryDraws >>> 0
      cullUU32[10] = 0
      cullUU32[11] = 0
      writeTreeEyeRelativeVP(cullUF32, 12, view, aspect, NEAR / fineScale)
      writeTreeEyeRelativeFrustumPlanes(cullUF32, 28, view, aspect, NEAR, trees.budget.reach + 100)
      for (let i = 0; i < activePrimaryDraws; i++) {
        const d = draws[i]
        const o = 52 + i * 4
        cullUU32[o + 0] = d.instanceFirst >>> 0
        cullUU32[o + 1] = (d.instanceFirst + d.instanceCount) >>> 0
        cullUU32[o + 2] = d.bucketKind >>> 0
        cullUU32[o + 3] = d.wellDrawSlot >>> 0
      }

      const lying = trees.writePoses(uData, VIEW_FLOATS, view.eye, prevView?.eye ?? null)
      device.queue.writeBuffer(uniformBuffer, 0, uData, 0, VIEW_FLOATS + lying * POSE_FLOATS)
      preparedWorldGroup = worldGroupFor(world)
      preparedGlobals = world.globals
      preparedLocalLights = world.localLights.buffer
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      preparedHasPrevCam = hasPrevCam
      preparedFineScale = fineScale
      return true
    },
    dispatchCull(encoder, hiz = null) {
      if (
        destroyed ||
        !cullPipe ||
        uploadedCount <= 0 ||
        activePrimaryDraws <= 0 ||
        !preparedWorldGroup ||
        !preparedGlobals ||
        !preparedLocalLights
      ) {
        cullDispatched = false
        hizActive = false
        return false
      }
      const useHiZ = Boolean(hiz && preparedFineScale === 1)
      if (useHiZ && hiz) {
        cullUU32[4] = hiz.width >>> 0
        cullUU32[5] = hiz.height >>> 0
        cullUU32[6] = hiz.maxMip >>> 0
        cullUU32[7] = 1
      } else {
        cullUU32[4] = 1
        cullUU32[5] = 1
        cullUU32[6] = 0
        cullUU32[7] = 0
      }
      device.queue.writeBuffer(cullUniformBuffer, 0, cullUU32, 0, 52 + activePrimaryDraws * 4)
      // Enable indirect index & hoisted per-instance irradiance lookup (bit 1 of u.hasPrevCam).
      cullFlagF32[0] = (preparedHasPrevCam ? 1 : 0) | 2
      device.queue.writeBuffer(uniformBuffer, 19 * 4, cullFlagF32)

      encoder.copyBufferToBuffer(resetArgsBuffer, 0, drawArgsBuffer, 0, activeDrawCount * 16)
      const pass = encoder.beginComputePass({ label: 'street-trees-gpu-cull' })
      pass.setPipeline(cullPipe)
      pass.setBindGroup(0, cullGroupFor(useHiZ && hiz ? hiz.view : dummyHizView, preparedGlobals, preparedLocalLights))
      pass.dispatchWorkgroups((uploadedCount + 63) >>> 6, 1, 1)
      pass.end()
      cullDispatched = true
      hizActive = useHiZ
      return true
    },
    record(pass) {
      if (destroyed || activeDrawCount <= 0 || !preparedWorldGroup) return
      const useInd = cullDispatched
      pass.setBindGroup(0, ownBindGroup)
      pass.setBindGroup(1, preparedWorldGroup)
      pass.setVertexBuffer(0, meshBuffer)
      if (!useInd) {
        pass.setVertexBuffer(1, visibleIndicesBuffer)
        pass.setVertexBuffer(2, visibleIrradianceBuffer)
      }

      const emit = (idx: number) => {
        const d = draws[idx]
        if (useInd) {
          pass.setVertexBuffer(1, visibleIndicesBuffer, d.instanceFirst * 4, d.instanceCount * 4)
          pass.setVertexBuffer(2, visibleIrradianceBuffer, d.instanceFirst * 16, d.instanceCount * 16)
          pass.drawIndirect(drawArgsBuffer, idx * 16)
        } else {
          pass.draw(d.vertexCount, d.instanceCount, d.vertexFirst, d.instanceFirst)
        }
      }

      // 1. Opaque settled trunks, branches & concrete tree wells (DITHER=0, zero discard, full hardware Early-Z).
      if (activeOpaqueSettledDraws > 0) {
        pass.setPipeline(preparedWriteVel ? opaqueVel : opaque)
        for (let i = 0; i < activeOpaqueSettledDraws; i++) emit(i)
      }
      // 2. Opaque fading distant L2 stems (DITHER=1, outer dissolve ring).
      if (activeOpaqueDraws > activeOpaqueSettledDraws) {
        pass.setPipeline(preparedWriteVel ? opaqueFadeVel : opaqueFade)
        for (let i = activeOpaqueSettledDraws; i < activeOpaqueDraws; i++) emit(i)
      }
      // 3. Double-sided alpha-clipped near/mid L0 & L1 canopies + companion L0 scattered well leaves.
      const hasNearMidFoliage = activeNearMidFoliageEnd > activeOpaqueDraws
      const hasWellLeaves = activeDrawCount > activePrimaryDraws
      if (hasNearMidFoliage || hasWellLeaves) {
        pass.setPipeline(preparedWriteVel ? foliageVel : foliage)
        for (let i = activeOpaqueDraws; i < activeNearMidFoliageEnd; i++) emit(i)
        for (let i = activePrimaryDraws; i < activeDrawCount; i++) emit(i)
      }
      // 4. Double-sided alpha-clipped far L2 canopies (hoisted vertex sun/sky lighting + Bayer reach dissolve).
      if (activePrimaryDraws > activeNearMidFoliageEnd) {
        pass.setPipeline(preparedWriteVel ? foliageFarVel : foliageFar)
        for (let i = activeNearMidFoliageEnd; i < activePrimaryDraws; i++) emit(i)
      }
    },
    warmDraw(encoder, ctx, world) {
      if (destroyed) return false
      const wGroup = worldGroupFor(world)
      if (cullPipe && typeof encoder.beginComputePass === 'function') {
        const cPass = encoder.beginComputePass({ label: 'warmup-street-trees-cull' })
        cPass.setPipeline(cullPipe)
        cPass.setBindGroup(0, cullGroupFor(dummyHizView, world.globals, world.localLights.buffer))
        cPass.dispatchWorkgroups(1, 1, 1)
        cPass.end()
      }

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
      velPass.setVertexBuffer(1, visibleIndicesBuffer)
      velPass.setVertexBuffer(2, visibleIrradianceBuffer)
      velPass.setPipeline(opaqueVel)
      velPass.draw(3, 1)
      velPass.setPipeline(opaqueFadeVel)
      velPass.draw(3, 1)
      velPass.setPipeline(foliageVel)
      velPass.draw(3, 1)
      velPass.setPipeline(foliageFarVel)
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
      colPass.setVertexBuffer(1, visibleIndicesBuffer)
      colPass.setVertexBuffer(2, visibleIrradianceBuffer)
      colPass.setPipeline(opaque)
      colPass.draw(3, 1)
      colPass.setPipeline(opaqueFade)
      colPass.draw(3, 1)
      colPass.setPipeline(foliage)
      colPass.draw(3, 1)
      colPass.setPipeline(foliageFar)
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
          if (!isStem && staging[j + 7] === 0) continue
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
      uploadedTrees = null
      uploadedRevision = -1
      activeDrawCount = 0
      activePrimaryDraws = 0
      activeOpaqueSettledDraws = 0
      activeOpaqueDraws = 0
      activeNearMidFoliageEnd = 0
      uploadedCount = 0
      activeVertices = 0
      cullDispatched = false
      hizActive = false
      preparedWorldGroup = null
      preparedGlobals = null
      preparedLocalLights = null
      boundWorld = null
      cachedCullBg = null
      cachedCullHizView = null
      cachedCullGlobals = null
      cachedCullLocalLights = null
      veiledWorld?.setTreeVeil(null)
      veiledWorld = null
      stamped.clear()
      veil.destroy()
      atlas.destroy()
      dummyHizTex.destroy()
      meshBuffer.destroy()
      instanceBuffer.destroy()
      visibleIndicesBuffer.destroy()
      visibleIrradianceBuffer.destroy()
      uniformBuffer.destroy()
      looksBuffer.destroy()
      cullUniformBuffer.destroy()
      drawArgsBuffer.destroy()
      resetArgsBuffer.destroy()
    },
  }
}

export const STREET_TREE_UNIFORM_BYTES = {
  own: UNIFORM_BYTES,
  looks: TREE_LOOKS_BYTES,
  cull: CULL_UNIFORM_BYTES,
  globals: GLOBALS_BYTES,
  shadeExtra: SHADE_EXTRA_BYTES,
  localLights: LIGHTS_BYTES,
} as const
