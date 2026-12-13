// WebGPU Skinned Animated Character Renderer (`CHR1` + direct `.glb`), built for both player characters and NPCs.
//
// Zero-cost when unused: allocates no GPU buffers, textures, or pipelines until a character model is loaded.
// Renders up to `MAX_CHAR_INSTANCES` (96) concurrent skinned characters in the shared TBDR overlay pass using
// Voxelwright's exact world lighting (`march.ts` `SUNLIT` & `LIGHT`, `lights.ts` `evalLocalLights`, the voxel GI's
// radiance cache through a per-body ambient probe (`recordGiProbe`, #1066), `people.ts` night visibility fill where GI
// is off, behind-glass `panes` attenuation), per-vertex skeletal TAA velocity (`prevJoints` + `prevModel`), and TSR
// albedo demodulation (`recordAux`).
import { DEPTH, FAR, NEAR, shader, viewProjection, type Offscreen } from '../probe/gpu.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT, type Marcher, type OverlayTemporal, type View } from './march.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import {
  CHR_STATIC_FLOATS,
  DEFAULT_CHARACTER_HEIGHT_CELLS,
  MAX_SKIN_JOINTS,
  parseCharacterAuto,
  type CanonicalClipKey,
  type CharacterAsset,
  type CharacterMaterial,
  type CharacterPrimitive,
} from './character-format.ts'
import {
  braceDriverArm,
  cacheSupportSkin,
  createAnimInstance,
  crowdVariety,
  hasGroundChangedForLod,
  hasPendingTeleport,
  stepCharacterAnim,
  stepCharacterRootOnly,
  type CharacterAnimInstance,
  type CharacterClipOverride,
  type CharacterPoseResult,
} from './character-anim.ts'
import { PEOPLE_LAMPLIGHT_WGSL, isTownEye, type Person } from './people.ts'
import { CAMERA_NEAR_DITHER_WGSL, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START } from './husk-materials.ts'
import { DYN_SHADOW_STRUCTS_WGSL, DYNAMIC_SHADOW_WGSL, dynamicShadowBindings } from './march-shade-wgsl.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { GI_SPECULAR_WGSL, giSpecularBindings, type VoxelGIPass } from './gi.ts'
import { NAMED } from './moves.ts'
import { chance } from './residents.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS, type SfSpecialistSkin } from './sf-resident-roster.ts'
import { ACTION_CLIPS, BORROWED_CLIPS, borrowClips, canBorrow, handsInSkin } from './character-borrow.ts'
import { ragdollRigFor } from './character-ragdoll.ts'
import { DEVICE } from './bay.ts'
import { CHARACTER_LIGHTING, eyeCentres, skinLut } from './character-lighting.ts'
import { mulMat4Into } from './character-ik.ts'
import { releaseBuffer } from './wasm.ts'
import { createComputePipelineAsync, createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/** Maximum decoded character texture dimension on phones (512 px = 2.8 MB RGBA8+mips vs 11.2 MB at 1024 px, #544). */
export const PHONE_MAX_CHAR_TEX = 512
/** Maximum resident GPU character models kept on phones before LRU eviction of idle skins (#544). */
export const PHONE_MAX_CHAR_MODELS = 8
/** Frames a character model must be un-drawn before idle LRU eviction on phone (~1 s at 60 fps). */
const IDLE_EVICT_FRAMES = 60
/** Frames an evicted resident skin waits before reloading, avoiding boundary reload/evict thrash (#544). */
const EVICT_COOLDOWN_FRAMES = 300

/** Maximum concurrent skinned characters drawn in one frame (player + multiplayer + NPCs). */
export const MAX_CHAR_INSTANCES = 96
/**
 * Farthest a person with a character is drawn (world cells; 1200 = 120 m). A person with a character is never drawn
 * as the voxel figure (#1097): past the draw radius they are not drawn at all, faded out over its last `FADE_BAND`.
 */
export const MAX_SKINNED_NPC_DIST = 1200
/** Slots reserved for the local player (`p.own`) so nearby/distant NPCs can never crowd out the player avatar. */
const RESERVED_OWN_SLOTS = 2
/** Maximum non-player slots available including the 8 spare headroom slots used for graceful crowd fade-outs (#1497). */
export const MAX_NPC_SLOTS = MAX_CHAR_INSTANCES - RESERVED_OWN_SLOTS
/**
 * Non-player characters drawn at most: the nearest this many, by last frame's distances. The slots between this and
 * `MAX_NPC_SLOTS` absorb incoming people and graceful shrink fade-outs so distant NPCs never pop out abruptly.
 */
export const NPC_DRAW_BUDGET = MAX_NPC_SLOTS - 8
/** A body that would stand less than this share of the picture's height is not drawn (1/90: 12 pixels of 1080). */
const MIN_BODY_SHARE = 1 / 90
/** The outer share of the draw radius over which a body dithers out (fully drawn inside 85% of it). */
const FADE_BAND = 0.15
/** The draw radius never shrinks below this (cells; 100 = 10 m): within it only the slots limit who is drawn. */
const MIN_DRAW_RADIUS = 100
/** How fast the draw radius may grow, cells a second. */
const RADIUS_GROWTH = 80
/** Exponential shrink rate (1/s) when `NPC_DRAW_BUDGET` tightens so distant NPCs glide smoothly across `FADE_BAND` (#1497). */
export const RADIUS_SHRINK_FRAC = 2.2
/** Minimum shrink speed (cells/s) while converging toward a tighter crowd budget. */
export const RADIUS_SHRINK_MIN = 60
/** Small deadband (fraction of `drawRadius`) suppressing single-frame radius chatter at steady crowd edges. */
const RADIUS_HYST_FRAC = 0.015
/** Skeletal animation & mesh LOD distances (world cells: 24 m for LOD 1, 50 m for LOD 2) with 3 m hysteresis (#1497). */
export const CHAR_LOD1_DIST = 240
export const CHAR_LOD2_DIST = 500
export const CHAR_LOD_HYST = 30
/** Minimum triangle count required before building a reduced LOD 2 skeletal index buffer. */
const LOD_MIN_TRIANGLES = 400

export type CharacterLodTier = 0 | 1 | 2

export interface SkeletalMeshLod {
  readonly indices: Uint32Array<ArrayBuffer>
  readonly primitives: readonly CharacterPrimitive[]
  readonly triangleCount: number
}

/** Selects skeletal animation & mesh LOD tier with hysteresis; the local player (`own`) always stays at LOD 0. */
export function selectCharacterLod(distCells: number, prevLod: CharacterLodTier, own: boolean): CharacterLodTier {
  if (own) return 0
  if (prevLod === 0) {
    if (distCells >= CHAR_LOD2_DIST + CHAR_LOD_HYST) return 2
    if (distCells >= CHAR_LOD1_DIST + CHAR_LOD_HYST) return 1
    return 0
  }
  if (prevLod === 1) {
    if (distCells < CHAR_LOD1_DIST - CHAR_LOD_HYST) return 0
    if (distCells >= CHAR_LOD2_DIST + CHAR_LOD_HYST) return 2
    return 1
  }
  if (distCells < CHAR_LOD1_DIST - CHAR_LOD_HYST) return 0
  if (distCells < CHAR_LOD2_DIST - CHAR_LOD_HYST) return 1
  return 2
}

/**
 * Advances the crowd draw radius smoothly for one frame (#1097, #1497):
 * shrinks smoothly toward `NPC_DRAW_BUDGET` so distant NPCs dither cleanly through `FADE_BAND` (1 -> 0)
 * instead of abruptly popping out, while enforcing `MAX_NPC_SLOTS` immediately on bursts so nearer NPCs
 * are never displaced by farther ones (`farthestDrawn < nearestLeftOut`).
 *
 * @param currentRadius Current draw cutoff distance (world cells; 10 cells = 1 m).
 * @param wanted Scratch array of candidate NPC distances from the camera (world cells).
 * @param wantedCount Number of populated entries in `wanted` (count).
 * @param tanHalf `tan(fovY / 2)` of the active camera projection (dimensionless).
 * @param dt Elapsed frame time (seconds; do NOT pass milliseconds — controls exponential damping and growth/s).
 * @returns Next frame's draw cutoff distance (world cells).
 */
export function stepCrowdDrawRadius(
  currentRadius: number,
  wanted: Float32Array,
  wantedCount: number,
  tanHalf: number,
  dt: number,
): number {
  const viewCap = Math.min(
    MAX_SKINNED_NPC_DIST,
    DEFAULT_CHARACTER_HEIGHT_CELLS / (2 * Math.max(0.05, tanHalf) * MIN_BODY_SHARE),
  )
  let softTarget = viewCap
  let hardCap = viewCap

  if (wantedCount > NPC_DRAW_BUDGET) {
    const near = wanted.subarray(0, wantedCount).sort()
    let softCut = NPC_DRAW_BUDGET
    while (softCut < wantedCount && near[softCut] <= near[NPC_DRAW_BUDGET - 1]) softCut++
    if (softCut < wantedCount) softTarget = Math.min(softTarget, near[softCut])

    if (wantedCount > MAX_NPC_SLOTS) {
      // Cut AT `near[MAX_NPC_SLOTS]` without skipping tied distances: if a tied group straddles MAX_NPC_SLOTS,
      // excluding that tied distance ensures nearer NPCs always claim slots ahead of farther tied ones.
      hardCap = Math.min(hardCap, near[MAX_NPC_SLOTS])
    }
  }

  const projCap = Math.max(MIN_DRAW_RADIUS, viewCap)
  softTarget = Math.max(MIN_DRAW_RADIUS, softTarget)
  hardCap = Math.max(MIN_DRAW_RADIUS, hardCap)

  const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0
  if (softTarget < currentRadius) {
    if (hardCap >= currentRadius && currentRadius - softTarget <= currentRadius * RADIUS_HYST_FRAC) {
      // Always honor a tighter projection cutoff (`projCap`, e.g. widened FOV) outside the crowd deadband.
      return Math.min(currentRadius, projCap)
    }
    const expStep = currentRadius * (1 - Math.exp(-RADIUS_SHRINK_FRAC * safeDt))
    const step = Math.max(RADIUS_SHRINK_MIN * safeDt, expStep)
    const damped = Math.max(softTarget, currentRadius - step)
    return Math.min(damped, hardCap, projCap)
  }
  return Math.min(softTarget, hardCap, projCap, currentRadius + RADIUS_GROWTH * safeDt)
}

/** Work budgets for upload-time LOD clustering so malformed/overlapping packs decline cleanly without stalling. */
const MAX_LOD_WORK_VERTS = 120_000
const MAX_LOD_WORK_INDICES = 300_000
const MAX_LOD_PRIMITIVES = 256

/**
 * Builds a real reduced-triangle skeletal LOD index buffer sharing the asset's existing vertex/skin buffers (#1497).
 * Clusters vertices strictly within identical `(dominantJoint, materialIndex, uvTile, quantizedUV, spatialCell)`
 * buckets so skeletal joint boundaries, material seams, and UV tile boundaries stay intact with zero extra vertex VRAM.
 */
export function buildSkeletalLodIndices(asset: CharacterAsset): SkeletalMeshLod | null {
  const nVerts = asset.vertexCount
  const nTris = asset.triangleCount
  if (
    !Number.isSafeInteger(nVerts) ||
    !Number.isSafeInteger(nTris) ||
    nTris < LOD_MIN_TRIANGLES ||
    nVerts < 100 ||
    nVerts > MAX_LOD_WORK_VERTS ||
    asset.primitives.length === 0 ||
    asset.primitives.length > MAX_LOD_PRIMITIVES ||
    asset.staticVertices.length < nVerts * CHR_STATIC_FLOATS
  ) {
    return null
  }
  const src = asset.indices
  let totalPrimIndices = 0
  for (let pi = 0; pi < asset.primitives.length; pi++) {
    const prim = asset.primitives[pi]
    if (
      !Number.isSafeInteger(prim.firstIndex) ||
      !Number.isSafeInteger(prim.indexCount) ||
      !Number.isSafeInteger(prim.materialIndex) ||
      prim.firstIndex < 0 ||
      prim.indexCount < 0 ||
      prim.firstIndex + prim.indexCount > src.length
    ) {
      return null
    }
    totalPrimIndices += prim.indexCount
    if (totalPrimIndices > MAX_LOD_WORK_INDICES) return null
  }
  const effectiveSourceTris = Math.min(nTris, (totalPrimIndices / 3) | 0)
  if (effectiveSourceTris < LOD_MIN_TRIANGLES) return null

  const verts = asset.staticVertices
  const joints = asset.skinJoints
  const weights = asset.skinWeights

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  const domJoint = new Uint8Array(nVerts)
  // Lossless per-vertex material ownership (-1 = unused, -2 = multi-material boundary un-welded, >= 0 = exact materialIndex).
  const vertMat = new Int32Array(nVerts).fill(-1)
  for (let pi = 0; pi < asset.primitives.length; pi++) {
    const prim = asset.primitives[pi]
    const matIdx = prim.materialIndex
    const end = prim.firstIndex + prim.indexCount
    for (let i = prim.firstIndex; i < end; i++) {
      const v = src[i]
      if (v >= nVerts) continue
      const cur = vertMat[v]
      if (cur === -1) vertMat[v] = matIdx
      else if (cur !== matIdx) vertMat[v] = -2
    }
  }
  for (let v = 0; v < nVerts; v++) {
    const o = v * CHR_STATIC_FLOATS
    const x = verts[o], y = verts[o + 1], z = verts[o + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    const s = v * 4
    let bestK = s
    if (weights[s + 1] > weights[bestK]) bestK = s + 1
    if (weights[s + 2] > weights[bestK]) bestK = s + 2
    if (weights[s + 3] > weights[bestK]) bestK = s + 3
    domJoint[v] = joints[bestK] & 0x7f
  }
  const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-4)

  const clusterAt = (gridSteps: number): SkeletalMeshLod | null => {
    const invCell = gridSteps / span
    const remap = new Uint32Array(nVerts)
    const buckets = new Map<number, number>()
    // Lossless secondary map used only when UVs lie outside [0, 1] (multi-tile textures) or materialIndex >= 128.
    let extBuckets: Map<string, number> | null = null
    const cellMax = Math.min(127, Math.max(1, gridSteps))

    for (let v = 0; v < nVerts; v++) {
      const mat = vertMat[v]
      // Keep multi-material boundary vertices (and unused vertices) strictly un-welded.
      if (mat < 0) {
        remap[v] = v
        continue
      }
      const o = v * CHR_STATIC_FLOATS
      const ix = Math.min(cellMax, Math.max(0, Math.floor((verts[o] - minX) * invCell)))
      const iy = Math.min(cellMax, Math.max(0, Math.floor((verts[o + 1] - minY) * invCell)))
      const iz = Math.min(cellMax, Math.max(0, Math.floor((verts[o + 2] - minZ) * invCell)))
      const rawU = verts[o + 10]
      const rawV = verts[o + 11]
      if (!Number.isFinite(rawU) || !Number.isFinite(rawV)) {
        remap[v] = v
        continue
      }
      if (rawU >= 0 && rawU <= 1 && rawV >= 0 && rawV <= 1 && mat < 128) {
        // Fast numeric path: preserves UV 0 vs 1 seam boundaries (`0 -> 0`, `1 -> 15`) with zero string allocation.
        const iu = Math.min(15, Math.max(0, Math.floor(rawU * 15.9999)))
        const iv = Math.min(15, Math.max(0, Math.floor(rawV * 15.9999)))
        // 43-bit collision-free integer key (7+7+7 spatial + 7 bone + 7 mat + 4+4 UV <= 53-bit exact safe int).
        const key =
          (((((ix * 128 + iy) * 128 + iz) * 128 + domJoint[v]) * 128 + mat) * 16 + iu) * 16 + iv
        const hit = buckets.get(key)
        if (hit !== undefined) {
          remap[v] = hit
        } else {
          buckets.set(key, v)
          remap[v] = v
        }
      } else {
        // Lossless per-tile + within-tile quantized UV & full material index key: never merges across tile boundaries
        // (e.g. U=1.999 vs U=2.0, or U=0 vs U=2) or material indices >= 128 (e.g. 0 vs 128).
        const tileU = Math.floor(rawU)
        const tileV = Math.floor(rawV)
        const fracU = Math.min(15, Math.max(0, Math.floor((rawU - tileU) * 15.9999)))
        const fracV = Math.min(15, Math.max(0, Math.floor((rawV - tileV) * 15.9999)))
        const skey = `${ix},${iy},${iz},${domJoint[v]},${mat},${tileU}:${fracU},${tileV}:${fracV}`
        if (!extBuckets) extBuckets = new Map()
        const hit = extBuckets.get(skey)
        if (hit !== undefined) {
          remap[v] = hit
        } else {
          extBuckets.set(skey, v)
          remap[v] = v
        }
      }
    }

    // Size output buffer to the summed primitive ranges (not `src.length`) so overlapping ranges can never overflow.
    const out = new Uint32Array(totalPrimIndices)
    const primitives: CharacterPrimitive[] = []
    let cursor = 0
    for (let pi = 0; pi < asset.primitives.length; pi++) {
      const prim = asset.primitives[pi]
      const firstIndex = cursor
      const end = prim.firstIndex + prim.indexCount
      for (let i = prim.firstIndex; i + 2 < end; i += 3) {
        const va = src[i], vb = src[i + 1], vc = src[i + 2]
        if (va >= nVerts || vb >= nVerts || vc >= nVerts) return null
        const a = remap[va]
        const b = remap[vb]
        const c = remap[vc]
        if (a === b || b === c || a === c) continue
        if (cursor + 3 > out.length) return null
        out[cursor++] = a
        out[cursor++] = b
        out[cursor++] = c
      }
      const indexCount = cursor - firstIndex
      if (indexCount > 0) {
        primitives.push({ firstIndex, indexCount, materialIndex: prim.materialIndex })
      }
    }
    const indices = out.slice(0, cursor)
    for (let pi = 0; pi < primitives.length; pi++) {
      const p = primitives[pi]
      if (p.firstIndex < 0 || p.indexCount < 0 || p.firstIndex + p.indexCount > indices.length) return null
    }
    return { indices, primitives, triangleCount: (cursor / 3) | 0 }
  }

  let best = clusterAt(32)
  if (!best) return null
  if (best.triangleCount > effectiveSourceTris * 0.68) {
    const coarser = clusterAt(22)
    if (coarser && coarser.triangleCount >= effectiveSourceTris * 0.22 && coarser.triangleCount < best.triangleCount) best = coarser
  } else if (best.triangleCount < effectiveSourceTris * 0.25) {
    const finer = clusterAt(48)
    if (finer && finer.triangleCount <= effectiveSourceTris * 0.85 && finer.triangleCount > best.triangleCount) best = finer
  }
  if (
    best.triangleCount >= effectiveSourceTris * 0.88 ||
    best.triangleCount < 60 ||
    best.primitives.length === 0 ||
    best.indices.length < best.triangleCount * 3
  ) {
    return null
  }
  return best
}
/** Maximum joint matrices in the shared per-frame GPU skinning palette (64 chars x 64 joints avg, grows if needed). */
const INIT_JOINT_CAPACITY = 2048
/** Floats per `CharInstance` in the GPU storage buffer (model 16 + prevModel 16 + meta 4 + fade 4 = 40 floats = 160 bytes). */
const INSTANCE_FLOATS = 40
/** Floats per `CharFrameU` uniform (vp 16 + prevVp 16 + eye/hasPrev 4 + jitter/res 4 + block/lamps/pad 4 + anchor/dynOn 4 + gi 4 = 52 floats = 208 bytes). */
const FRAME_UNIFORM_FLOATS = 52
/** Float index of `FrameU.dynOn`: 1 once this frame's dynamic sun shadow map holds this frame's casters (#1066). */
const FRAME_DYN_ON = 47
/** Float index of `FrameU.giOn` (then `giGain`): 1 once this frame's GI probes are written (`recordGiProbe`, #1066). */
const FRAME_GI_ON = 48
/**
 * Skinned people take their ambient light from the voxel GI's radiance cache (#1066), through one ambient cube per body
 * that `recordGiProbe` traces after the march's GI inject. `?charGi=0` keeps the scene-wide fill and the strong night
 * fill, for before/after frames.
 */
const CHAR_GI_DEFAULT = typeof location === 'undefined' || new URLSearchParams(location.search).get('charGi') !== '0'
/**
 * What the march multiplies its GI irradiance by (`march.ts` `ShadeExtra.moonshotInfo.z`, `extra.giGain ?? 0.87`). That
 * literal has no exported owner and `march.ts` belongs to another lane, so this copy must change with it.
 */
export const CHAR_GI_GAIN = 0.87
/** Faces of a body's ambient cube: +x, -x, +y, -y, +z, -z. */
export const GI_PROBE_FACES = 6
/**
 * How high above the feet a body's ambient probe sits (cells): the waist of a 17.6-cell person, so the -y face sees
 * the ground it stands on and the +y face the sky or awning over it.
 */
export const GI_PROBE_HEIGHT = 9
/** Each face is five cones: the axis and four tilted 45 degrees from it, each this tangent of a half-angle (30 deg). */
export const GI_PROBE_CONE_TAN = 0.577
/**
 * Skinned people cast their own bodies into the dynamic sun shadow cascades and receive them (#1066), in place of
 * the two boxes `people.ts` casts for a voxel figure. `?charShadows=0` keeps the boxes and the static-map-only
 * receiver, for before/after frames and for the detectors in `test/character-shadow.mjs`.
 */
const SKINNED_SHADOWS_DEFAULT = typeof location === 'undefined' || new URLSearchParams(location.search).get('charShadows') !== '0'
/** `?charDebug=ao` draws only the characters' ambient occlusion term (white = open, black = enclosed). */
const DEBUG_AO = typeof location !== 'undefined' && new URLSearchParams(location.search).get('charDebug') === 'ao'
/** How far a body reaches sideways from the line through its feet (cells): an arm held out, a step. */
const CASTER_REACH = 12
/** How high a body reaches above its feet (cells): 17.6 standing, a raised hand or a jump above that. */
const CASTER_HEIGHT = 21

/**
 * Which dynamic shadow cascades a skinned body must be drawn into (bit 0: cascade 0, bit 1: cascade 1). `feet0` and
 * `feet1` are the body's feet relative to each cascade's snapped origin (cells), `u` and `v` the light basis
 * `dynamic-shadows.ts` builds, `radii` the cascades' half-sizes and `alone0` the half-size within which a receiver
 * reads cascade 0 alone (`DynamicShadowStats.cascade0Alone`).
 *
 * A caster darkens only receivers at its own light-space (u, v), so the body is the light-space footprint of the
 * segment from its feet to `CASTER_HEIGHT` above them, widened by `CASTER_REACH`. It goes into cascade 0 when that
 * footprint touches cascade 0's square, and into cascade 1 unless it lies wholly where cascade 0 answers alone.
 */
export function shadowCascadeMask(
  feet0: readonly [number, number, number],
  feet1: readonly [number, number, number],
  u: readonly [number, number, number],
  v: readonly [number, number, number],
  radii: readonly [number, number],
  alone0: number,
): number {
  // u is horizontal, so a vertical body keeps one u and spans v from its feet to its head.
  const span = (f: readonly [number, number, number]): [number, number] => {
    const du = Math.abs(f[0] * u[0] + f[2] * u[2])
    const v0 = f[0] * v[0] + f[1] * v[1] + f[2] * v[2], v1 = v0 + CASTER_HEIGHT * v[1]
    const near = v0 * v1 <= 0 ? 0 : Math.min(Math.abs(v0), Math.abs(v1))
    return [Math.max(du, near), Math.max(du, Math.abs(v0), Math.abs(v1))]
  }
  const [near0, far0] = span(feet0)
  const [near1] = span(feet1)
  let mask = 0
  if (near0 <= radii[0] + CASTER_REACH) mask |= 1
  if (near1 <= radii[1] + CASTER_REACH && !((mask & 1) && far0 + CASTER_REACH <= alone0)) mask |= 2
  return mask
}
/** Floats per MatU (12 material + 16 bind transform + 4 eye landmarks). */
const MAT_UNIFORM_FLOATS = 32

const CHAR_INST_WGSL = /* wgsl */ `
struct CharInst {
  model: mat4x4f,
  prevModel: mat4x4f,
  jointOffset: u32,
  jointCount: u32,
  feetY: f32,
  // 1 when the model carries a baked per-vertex ambient occlusion (#1066), else the height ramp stands in for it
  hasAo: f32,
  // How much of the body is drawn: 1 whole, falling to 0 over the outer band of the draw radius (#1097), dithered
  fade: f32,
  turn: f32, wear: f32, exposure: f32,
}
`

const CHAR_COMMON_WGSL = /* wgsl */ `
struct FrameU {
  vp: mat4x4f,
  prevVp: mat4x4f,
  eye: vec3f, hasPrevCam: f32,
  ndcJitter: vec2f, res: vec2f,
  block: vec2f, lamps: f32,
  // 1: draw only the ambient occlusion term (?charDebug=ao), to look at the bake on its own
  debugAo: f32,
  // xyz: the anchor that every position here is relative to (absolute cells), w: dynamic sun shadow map is live
  anchor: vec3f, dynOn: f32,
  // x: this frame's GI ambient probes are live (1) or not (0), y: the march's GI gain, z: phone or minimum quality
  giOn: f32, giGain: f32, low: f32, _gi1: f32,
}
${CHAR_INST_WGSL}
${CAMERA_NEAR_DITHER_WGSL}
// Screen-door dither for a fading body: delegates to shared temporally-stable blue-noise IGN (#1557).
fn fadeDither(pix: vec2f) -> f32 {
  return blueNoiseDither(pix);
}
@group(0) @binding(0) var<uniform> u: FrameU;
@group(0) @binding(1) var<storage, read> instances: array<CharInst>;
@group(0) @binding(2) var<storage, read> currJoints: array<mat4x4f>;
@group(0) @binding(3) var<storage, read> prevJoints: array<mat4x4f>;

fn skinMatrix(base: u32, jCount: u32, j: vec4<u32>, w: vec4f, usePrev: bool) -> mat4x4f {
  let wSum = w.x + w.y + w.z + w.w;
  if (wSum < 0.0001 || jCount == 0u) {
    return mat4x4f(vec4f(1, 0, 0, 0), vec4f(0, 1, 0, 0), vec4f(0, 0, 1, 0), vec4f(0, 0, 0, 1));
  }
  let inv = 1.0 / wSum;
  let wn = w * inv;
  let maxJ = jCount - 1u;
  let j0 = base + min(j.x, maxJ);
  let j1 = base + min(j.y, maxJ);
  let j2 = base + min(j.z, maxJ);
  let j3 = base + min(j.w, maxJ);
  if (usePrev) {
    return prevJoints[j0] * wn.x + prevJoints[j1] * wn.y + prevJoints[j2] * wn.z + prevJoints[j3] * wn.w;
  }
  return currJoints[j0] * wn.x + currJoints[j1] * wn.y + currJoints[j2] * wn.z + currJoints[j3] * wn.w;
}
`

/**
 * Depth-only skinned caster into one dynamic sun shadow cascade (#1066): the same joint palette as the colour pass,
 * projected the way `dynamic-shadows.ts` projects its boxes. `sel.delta` is the people anchor minus the cascade's
 * snapped origin, subtracted in f64 on the CPU so no absolute coordinate reaches f32.
 */
export const CHAR_SHADOW_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${DYN_SHADOW_STRUCTS_WGSL}
struct ShadowSel { delta: vec4f }
@group(1) @binding(0) var<uniform> dynShadow: DynShadowUniforms;
@group(1) @binding(1) var<uniform> sel: ShadowSel;

@vertex fn vs_shadow(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f,
  @location(4) joints: vec4<u32>,
  @location(5) weights: vec4f,
) -> @builtin(position) vec4f {
  let inst = instances[instIdx];
  let sm = skinMatrix(inst.jointOffset, inst.jointCount, joints, weights, false);
  let worldP = (inst.model * vec4f((sm * vec4f(p, 1.0)).xyz, 1.0)).xyz;
  let c = dynShadow.cascades[u32(sel.delta.w)];
  let rel = worldP + sel.delta.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = max((c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w, 0.0);
  return vec4f(ndcX, ndcY, depth, 1.0);
}
`

/**
 * One ambient cube per drawn body from the voxel GI's radiance cache (#1066): six faces, each the cosine-weighted mean
 * of five cones through the cascades (`GI_SPECULAR_WGSL` `giSpecCone`), so a face holds what `giTex` holds for a wall
 * facing that way (irradiance over pi). Probe positions are absolute cells in f32, as `giSpecCone` keeps its cascade
 * origins: in San Francisco that is 0.06 cells of error against 8-cell voxels, which trilinear filtering hides.
 * Fixed cone directions and no history: instance slots are reassigned every frame, so a blend would bleed between
 * people, and the filtered cascades already change smoothly as a body walks through them.
 */
export const CHAR_GI_PROBE_WGSL = /* wgsl */ `
${CHAR_INST_WGSL}
struct ProbeU {
  // xyz: the anchor instance positions are relative to (absolute cells), w: bodies to probe
  anchor: vec3f, count: u32,
}
@group(0) @binding(0) var<uniform> pu: ProbeU;
@group(0) @binding(1) var<storage, read> instances: array<CharInst>;
@group(0) @binding(2) var<storage, read_write> probes: array<vec4f>;
${giSpecularBindings(1, 0)}
${GI_SPECULAR_WGSL}

fn probeAxis(face: u32) -> vec3f {
  let s = select(-1.0, 1.0, (face & 1u) == 0u);
  if (face < 2u) { return vec3f(s, 0.0, 0.0); }
  if (face < 4u) { return vec3f(0.0, s, 0.0); }
  return vec3f(0.0, 0.0, s);
}

@compute @workgroup_size(64) fn cs_probe(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= pu.count * ${GI_PROBE_FACES}u) { return; }
  let inst = instances[idx / ${GI_PROBE_FACES}u];
  let axis = probeAxis(idx % ${GI_PROBE_FACES}u);
  let at = vec3f(inst.model[3].x, inst.feetY + ${GI_PROBE_HEIGHT.toFixed(1)}, inst.model[3].z) + pu.anchor;
  let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(axis.y) > 0.5);
  let t = normalize(cross(helper, axis));
  let b = cross(axis, t);
  let centre = giSpecCone(at, axis, ${GI_PROBE_CONE_TAN}, 0.5);
  var sum = centre.rgb;
  var weight = 1.0;
  let tilt = 0.70710678;
  for (var k = 0u; k < 4u; k++) {
    let ang = f32(k) * 1.57079633;
    let dir = normalize(axis * tilt + (t * cos(ang) + b * sin(ang)) * tilt);
    sum += giSpecCone(at, dir, ${GI_PROBE_CONE_TAN}, 0.5).rgb * tilt;
    weight += tilt;
  }
  let mean = sum / weight;
  // NaN fails the comparison and becomes 0, as in sampleSpecularGI.
  probes[idx] = vec4f(min(select(vec3f(0.0), mean, mean >= vec3f(0.0)), vec3f(60000.0)), centre.a);
}
`

// Three tightly packed records per vertex, shared by vertex and compute
// skinning. Keep position and history in f32 for subpixel TAA velocity.
const SKIN_VERTEX = /* wgsl */ `
struct Posed { p: vec4f, prev: vec4f, tangent: vec4f }
fn poseVertex(inst: CharInst, p: vec3f, n: vec3f, t: vec3f, j: vec4u, w: vec4f) -> Posed {
  let sm = skinMatrix(inst.jointOffset, inst.jointCount, j, w, false);
  let prev = skinMatrix(inst.jointOffset, inst.jointCount, j, w, true);
  let normal = (sm * vec4f(n, 0.0)).xyz;
  return Posed(vec4f((sm * vec4f(p, 1.0)).xyz, normal.x),
    vec4f((prev * vec4f(p, 1.0)).xyz, normal.y), vec4f((sm * vec4f(t, 0.0)).xyz, normal.z));
}
`

export const CHAR_COMPUTE_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${SKIN_VERTEX}
@group(1) @binding(0) var<storage, read> mesh: array<vec4f>;
@group(1) @binding(1) var<storage, read> skin: array<vec4u>;
@group(1) @binding(2) var<storage, read> jobs: array<vec2u>;
@group(2) @binding(0) var<storage, read_write> posed: array<Posed>;

@compute @workgroup_size(64) fn cs_skin(@builtin(global_invocation_id) id: vec3u) {
  let v = id.x;
  if (v >= arrayLength(&skin)) { return; }
  let job = jobs[id.y];
  let a = mesh[3u*v];
  let b = mesh[3u*v+1u];
  let c = mesh[3u*v+2u];
  let s = skin[v];
  let j = vec4u(s.x & 65535u, s.x >> 16u, s.y & 65535u, s.y >> 16u);
  let w = vec4f(unpack2x16unorm(s.z), unpack2x16unorm(s.w));
  posed[job.y + v] = poseVertex(instances[job.x], a.xyz, vec3f(a.w, b.xy), vec3f(b.zw, c.x), j, w);
}
`

export const CHAR_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${SKIN_VERTEX}
struct MatU {
  baseColor: vec4f,
  emissive: vec3f, metallic: f32,
  roughness: f32, alphaCutoff: f32, hasNormalMap: f32, isMask: f32,
  bindModel: mat4x4f,
  eyes: vec4f,
}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var panes: texture_2d<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;
${dynamicShadowBindings(1, 4)}
@group(1) @binding(7) var<storage, read> giProbes: array<vec4f>;
${DYNAMIC_SHADOW_WGSL}
${SUNLIT}
${LIGHT}
${localLightsEval()}

@group(2) @binding(0) var<uniform> mat: MatU;
@group(2) @binding(1) var baseTex: texture_2d<f32>;
@group(2) @binding(2) var normalTex: texture_2d<f32>;
@group(2) @binding(3) var mrTex: texture_2d<f32>;
@group(2) @binding(4) var texSampler: sampler;

@group(1) @binding(8) var skinTable: texture_2d<f32>;
${CHARACTER_LIGHTING}

const NIGHT_FILL = vec3f(0.62, 0.64, 0.74);
const NIGHT_EDGE = vec3f(0.040, 0.048, 0.066);

struct VertOut {
  @builtin(position) pos: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) worldNrm: vec3f,
  @location(2) worldTan: vec4f,
  @location(3) uv: vec2f,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
  @location(6) @interpolate(flat) slot: u32,
  @location(7) surface: vec4f,
  @location(8) bindPos: vec3f,
}

@vertex fn vs(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) t: vec4f,
  @location(3) uv: vec2f,
  @location(4) joints: vec4<u32>,
  @location(5) weights: vec4f,
  @location(6) aoIn: vec4f,
) -> VertOut {
  return projectVertex(instIdx, p, t.w, uv, aoIn, poseVertex(instances[instIdx], p, n, t.xyz, joints, weights));
}

@vertex fn vs_cached(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f, @location(2) t: vec4f, @location(3) uv: vec2f,
  @location(4) local: vec4f, @location(5) prev: vec4f, @location(6) aoIn: vec4f, @location(7) tangent: vec4f,
) -> VertOut {
  return projectVertex(instIdx, p, t.w, uv, aoIn, Posed(local, prev, tangent));
}

fn projectVertex(instIdx: u32, p: vec3f, signT: f32, uv: vec2f, aoIn: vec4f, pose: Posed) -> VertOut {
  let inst = instances[instIdx];
  let worldP = (inst.model * vec4f(pose.p.xyz, 1.0)).xyz;
  let prevWorldP = (inst.prevModel * vec4f(pose.prev.xyz, 1.0)).xyz;
  let worldN = (inst.model * vec4f(pose.p.w, pose.prev.w, pose.tangent.w, 0.0)).xyz;
  let worldT = (inst.model * vec4f(pose.tangent.xyz, 0.0)).xyz;

  let currClip = u.vp * vec4f(worldP, 1.0);
  let prevClip = u.prevVp * vec4f(prevWorldP, 1.0);

  var out: VertOut;
  out.pos = vec4f(currClip.x - u.ndcJitter.x * currClip.w, currClip.y - u.ndcJitter.y * currClip.w, currClip.z, currClip.w);
  out.worldPos = worldP;
  out.worldNrm = worldN;
  out.worldTan = vec4f(worldT, signT);
  out.uv = uv;
  out.currClip = currClip;
  out.prevClip = prevClip;
  out.surface = aoIn;
  out.slot = instIdx;
  out.bindPos = (mat.bindModel * vec4f(p, 1.0)).xyz;
  return out;
}

${PEOPLE_LAMPLIGHT_WGSL}

// The centre ray of the upward ambient probe already measures sky
// visibility. Use it for untagged roofs, including above the local player.
fn characterRain(in: VertOut) -> f32 {
  var wet = saturate(g.weather.y) * instances[in.slot].exposure;
  if (u.giOn > 0.5 && wet > 0.0) {
    wet *= smoothstep(0.22, 0.78, giProbes[in.slot * ${GI_PROBE_FACES}u + 2u].a);
  }
  return wet;
}

fn evalCharacter(in: VertOut, front: bool) -> vec4f {
  // Sample all textures in uniform control flow before any discard or per-fragment branch (WGSL uniformity).
  let baseSample = textureSample(baseTex, texSampler, in.uv) * mat.baseColor;
  let mrSample = textureSample(mrTex, texSampler, in.uv);
  let nrmSample = textureSample(normalTex, texSampler, in.uv);
  let uvWidth = fwidth(in.uv);
  let bindWidth = fwidth(in.bindPos);
  // The screen Y axis points down. Recover the posed triangle plane before any discard.
  let plane = cross(dpdy(in.worldPos), dpdx(in.worldPos));
  let faceN = plane * inverseSqrt(max(dot(plane, plane), 1e-24));
  if (mat.isMask > 0.5 && baseSample.a < mat.alphaCutoff) { discard; }
  let seen = in.worldPos - u.eye;
  let dist = max(length(seen), 0.001);
  let effFade = instances[in.slot].fade * cameraNearDitherFade(dist, ${CHAR_NEAR_FADE_END.toFixed(1)}, ${CHAR_NEAR_FADE_START.toFixed(1)});
  if (effFade < 1.0 && effFade <= blueNoiseDither(in.pos.xy)) { discard; }
  var rough = clamp(mrSample.g * mat.roughness, 0.08, 0.98);
  let metal = clamp(mrSample.b * mat.metallic, 0.0, 1.0);
  var albedo = baseSample.rgb * (1.0 - metal * 0.45);

  let rd = seen / dist;
  let low = u.low > 0.75;
  let lod = characterLod(dist, u.low);
  let rain = characterRain(in);

  var n = normalize(in.worldNrm) * select(-1.0, 1.0, front);
  if (mat.hasNormalMap > 0.5) {
    let tLen = length(in.worldTan.xyz);
    if (tLen > 0.0001) {
      let tVec = normalize(in.worldTan.xyz - n * dot(in.worldTan.xyz, n));
      let bVec = cross(n, tVec) * in.worldTan.w;
      let ts = nrmSample.xyz * 2.0 - 1.0;
      n = normalize(tVec * ts.x + bVec * ts.y + n * max(ts.z, 0.05));
    }
  }

  // The generated characters arrive as one painted material, with no roughness map.
  // Keep authored PBR materials untouched. Bound the colour cues by the rig so a
  // tan coat never shades as skin and dark trousers do not take a hair highlight.
  var skin = 0.0;
  var hair = 0.0;
  let painted = in.surface.w;
  if (painted > 0.5) {
    let peak = max(albedo.r, max(albedo.g, albedo.b));
    let chroma = (peak - min(albedo.r, min(albedo.g, albedo.b))) / max(peak, 0.01);
    let warm = smoothstep(0.02, 0.28, (albedo.r - albedo.b) / max(peak, 0.01));
    skin = in.surface.y * warm * smoothstep(0.018, 0.095, peak);
    hair = in.surface.z * (1.0 - smoothstep(0.03, 0.14, peak)) * (1.0 - skin);
    let satin = smoothstep(0.38, 0.82, chroma) * smoothstep(0.055, 0.32, peak);
    rough = mix(mix(mix(0.81, 0.56, satin), 0.68, skin), 0.52, hair);

    // Keep broad folds planar, easing back on faces and at a distance. A surviving
    // vertex can carry a source normal well outside the simplified triangle.
    let near = 1.0 - smoothstep(28.0, 90.0, dist);
    let repair = 1.0 - smoothstep(-0.3, 0.5, dot(n, faceN));
    let weight = mix(0.24, 0.83, repair) * (1.0 - 0.76 * skin) * near;
    n = normalize(mix(n, faceN, weight));
    let grey = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
    albedo = max(vec3f(0.0), mix(vec3f(grey), albedo, 1.0 + 0.23 * satin * (1.0 - skin)));
  }

  let nl = dot(n, g.sun);
  let nv = saturate(dot(n, -rd));
  var visibility = 0.0;
  if (nl > 0.0 || (skin * lod.x > 0.0 && nl > -0.95)) {
    visibility = 1.0;
    let sunny = sunlit(in.worldPos, n, 0u);
    if (sunny >= 0.0) { visibility = sunny; }
    // Moving things (cars, other people, this body's own limbs) from the dynamic cascades (#1066). The normal
    // offset uses the interpolated surface normal, not the normal map's, so the bias follows the real surface.
    if (u.dynOn > 0.5 && visibility > 0.0) {
      let geomN = normalize(in.worldNrm) * select(-1.0, 1.0, front);
      // Absolute cells, as dynamic-shadows.ts keeps its cascade origins (f32 spacing is 0.06 cells at SF's far corner,
      // 0.3 of an Ultra texel). If those origins become anchor-relative, pass in.worldPos alone.
      visibility *= sampleDynamicSunShadow(in.worldPos + u.anchor, geomN);
    }
  }
  let direct = max(nl, 0.0) * visibility;
  var sheen = 0.0;
  var eye = vec3f(0.0);
  if (painted > 0.5) {
    let cloth = 1.0 - saturate(in.surface.y);
    var pattern = 0.0;
    var nh = 0.0;
    var th = 0.0;
    if (lod.x > 0.0) {
      let sum = g.sun - rd;
      let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
      nh = saturate(dot(n, h));
      if (cloth > 0.0) {
        pattern = lod.x * textile(in.uv, uvWidth, in.bindPos.y, bindWidth.y, instances[in.slot].wear, low);
      }
      if (hair > 0.0) {
        let strand = cross(n, in.worldTan.xyz);
        th = dot(strand, h) * inverseSqrt(max(dot(strand, strand), 1e-6));
      }
      if (in.surface.z > 0.5 && mat.eyes.z > 0.0) {
        eye = cornea(in.bindPos, n, h, -rd, visibility, max(bindWidth.x, bindWidth.y)) * lod.x;
      }
    }
    let surface = character_eval(CharacterIn(albedo, rough, cloth, instances[in.slot].turn, instances[in.slot].wear,
      pattern, in.bindPos.y, rain, lod.x, nh, nv, saturate(nl), th, hair * (1.0 - eye.x)), CharacterParams());
    albedo = max(surface.albedo, vec3f(0.0));
    rough = mix(surface.roughness, 0.26, eye.x);
    sheen = surface.sheen;
  }
  // Ambient occlusion: the pack's bind-pose bake (armpits, collars, under brims, between the legs), with only a small
  // darkening where the feet meet the ground; a model without the bake keeps the old height ramp.
  let aboveFeet = in.worldPos.y - instances[in.slot].feetY;
  var open = clamp(0.65 + 0.025 * aboveFeet + 0.2 * n.y, 0.48, 1.0);
  if (instances[in.slot].hasAo > 0.5) {
    open = clamp(in.surface.x, 0.0, 1.0) * mix(0.75, 1.0, smoothstep(0.0, 3.0, aboveFeet));
  }
  // Scaled into the picture's exposure so 1 reads light grey and the folds read dark, not all clipped to white.
  if (u.debugAo > 0.5) { return vec4f(vec3f(open * 0.22), 1.0); }
  // Ambient light from the world's voxel GI at this body (#1066): its ambient cube, blended by the normal, goes through
  // the march's own rule (giOverride in ambientLight: the GI replaces sky, bounce and room light, floored by nightFill
  // and GI_FLOOR; giOpenness dims the sky reflection under cover), in the march's units and gain.
  if (u.giOn > 0.5) {
    let pb = in.slot * ${GI_PROBE_FACES}u;
    let nn = n * n;
    let cube = nn.x * select(giProbes[pb + 1u].rgb, giProbes[pb].rgb, n.x >= 0.0)
      + nn.y * select(giProbes[pb + 3u].rgb, giProbes[pb + 2u].rgb, n.y >= 0.0)
      + nn.z * select(giProbes[pb + 5u].rgb, giProbes[pb + 4u].rgb, n.z >= 0.0);
    giOverride = vec4f(min(max(cube, vec3f(0.0)) * u.giGain, vec3f(60000.0)), 1.0);
  }
  // Fade to diffuse direct + the same ambient cube. Keep the exposure,
  // shadow and GI conventions of the full BRDF on both sides of the blend.
  let gain = 1.0 - painted * (0.41 + 0.17 * skin) * g.day;
  let key = direct * gain;
  let exposure = giOpenness(g.lightFill.rgb, nv);
  let crowd = lod.y * painted;
  var col = vec3f(0.0);
  if (crowd < 1.0) {
    col = shade(albedo, n, rd, g.sun, key, open * (1.0 - 0.44 * eye.y), rough, 0.0);
  }
  if (crowd > 0.0) {
    let ambient = ambientLight(n, nv, g.sun, key).irrad;
    let diffuse = albedo * (ambient * open + g.lightSun.rgb * key * 3.6 * (0.75 + 0.25 * open));
    col = mix(col, diffuse, crowd);
  }
  col += albedo * vec3f(0.21, 0.18, 0.16) * skin * g.day * open * exposure * (1.0 - direct);
  if (lod.x > 0.0 && painted > 0.5) {
    if (skin > 0.0 && visibility > 0.0) {
      col += albedo * skinDiffusion(nl) * g.lightSun.rgb * (3.6 * gain * skin * lod.x * visibility * open);
    }
    col += g.lightSun.rgb * (sheen * visibility * open);
    col += g.lightFill.rgb * (eye.z * exposure * open);
  }
  giOverride = vec4f(0.0);

  // Add material emissive if present
  col += mat.emissive * 1.5;

  // Town street-lamp pools at night (matching people.ts)
  if (g.weather.z > 0.0 && u.lamps > 0.0) {
    let field = lampField(in.worldPos, n, instances[in.slot].feetY);
    let pool = min(field.w, 1.3);
    let lamp = mix(pool * 1.5, pool * (0.42 + 0.68 * pool) * open * (1.0 - 0.65 * u.giOn), painted);
    // A warm reflection follows the nearest lamps over the shoulders as the
    // body turns. The squared falloff keeps distant lamps out of the highlight.
    let energy = length(field.xyz);
    let sum = field.xyz / max(energy, 1e-5) - rd;
    let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
    let wet = rain * (1.0 - 0.6 * skin);
    let highlight = pow(saturate(dot(n, h)), 22.0 - 9.0 * wet) * min(energy, 1.0);
    // Light reflected up from the wet pavement reaches the undersides of
    // cuffs and the chin. Keep its falloff tied to the actual lamp pool.
    let reflected = wet * painted * pool * open * g.weather.z * smoothstep(0.65, 1.5, 1.0 - n.y);
    col += vec3f(1.0, 0.62, 0.36) * (albedo * 0.48 + vec3f(0.045)) * reflected;
    col += vec3f(1.0, 0.68, 0.38) * highlight * (1.0 + 2.0 * wet) * (1.0 - rough) * open * painted * g.weather.z;
    col += albedo * vec3f(1.0, 0.78, 0.48) * lamp * g.weather.z;
    col += albedo * vec3f(0.9, 0.8, 0.7) * 0.06 * g.weather.z;
  }

  // Night visibility fill + rim (matching people.ts so player & NPCs read clearly at night). Where the GI ambient is
  // live the fill is gone: it was ten times the world's nightFill on top of it, so a body glowed against a black wall
  // and read the same under a lamp as under neon (#1066). The faint rim stays for the silhouette.
  let night = 1.0 - smoothstep(0.1, 0.5, g.day);
  if (night > 0.0) {
    let toEye = saturate(dot(n, -rd));
    let bright = max(albedo.r, max(albedo.g, albedo.b));
    col += albedo / (1.0 + 3.0 * bright) * NIGHT_FILL * (1.0 - 0.18 * painted) * (0.4 + 0.6 * toEye) * open * night * (1.0 - u.giOn);
    col += (NIGHT_EDGE + albedo / (1.0 + 3.0 * bright) * 0.25) * pow(1.0 - toEye, 2.0 + painted * 0.5) * (0.6 + 0.4 * max(n.y, 0.0)) * night;
  }

  if (localLights.info.x > 0u) {
    col += evalLocalLights(in.worldPos, n, rd, albedo, rough, 0.0, 0.0);
  }

  // Sky sheen on fibres and hair. A narrow grazing band picks out folds against
  // the street. Keep it off undersides and out of occluded creases.
  if (painted > 0.5) {
    let edge = 1.0 - saturate(dot(n, -rd));
    let wetEdge = night * rain;
    let sheen = edge * (edge + wetEdge) * smoothstep(-0.45, 0.65, n.y) * open * exposure;
    let sky = mix(vec3f(0.23, 0.42, 0.88), g.lightFill.rgb, g.day);
    col += sky * sheen * (1.0 - rough + 0.35 * wetEdge) * (1.0 - 0.6 * skin);
  }

  // Behind-glass attenuation (storefront windows, vehicle glass)
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  col = max(col, vec3f(0.0)) * select(vec3f(1.0), pane.rgb, pane.a > 0.0 && dist > pane.a);
  return vec4f(col, 1.0);
}

struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

@fragment fn fs(in: VertOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return evalCharacter(in, front);
}

@fragment fn fs_vel(in: VertOut, @builtin(front_facing) front: bool) -> VelOut {
  let colour = evalCharacter(in, front);
  var vel = vec2f(0.0);
  if (u.hasPrevCam >= 0.5 && min(in.prevClip.w, in.currClip.w) > 0.0001) {
    vel = (in.prevClip.xy / in.prevClip.w - in.currClip.xy / in.currClip.w) * vec2f(0.5, -0.5);
  }
  return VelOut(colour, vel);
}

@fragment fn fs_aux(in: VertOut) -> @location(0) vec4f {
  let baseSample = textureSample(baseTex, texSampler, in.uv) * mat.baseColor;
  if (mat.isMask > 0.5 && baseSample.a < mat.alphaCutoff) { discard; }
  let camDist = length(in.worldPos - u.eye);
  let effFade = instances[in.slot].fade * cameraNearDitherFade(camDist, ${CHAR_NEAR_FADE_END.toFixed(1)}, ${CHAR_NEAR_FADE_START.toFixed(1)});
  if (effFade < 1.0 && effFade <= blueNoiseDither(in.pos.xy)) { discard; }
  // Demodulate against the same low-frequency pigment as the colour pass.
  var base = baseSample.rgb;
  if (in.surface.w > 0.5) {
    base = character_eval(CharacterIn(base, 1.0, 1.0 - saturate(in.surface.y), instances[in.slot].turn, instances[in.slot].wear,
      0.0, in.bindPos.y, characterRain(in), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), CharacterParams()).albedo;
  }
  return vec4f(clamp(base, vec3f(0.25), vec3f(1.0)), 0.0);
}
`

interface GpuMaterial {
  readonly uniform: GPUBuffer
  readonly group: GPUBindGroup
  readonly doubleSided: boolean
}

interface GpuCharacterModel {
  batch?: { count: number; slots: Uint32Array<ArrayBuffer>; buffer: GPUBuffer; group: GPUBindGroup }
  readonly id: string
  /** Replaced (same skeleton, more clips) as clips it lacks are baked from donor packs, one a frame (#1059). */
  asset: CharacterAsset
  /** Whether the pack carried baked per-vertex AO (`aoBuf` holds it; CPU `asset.ao` is shed post-upload, #544). */
  readonly hasAo: boolean
  /** Last `frameNo` this model was drawn or uploaded (drives phone LRU eviction of idle character skins, #544). */
  lastUsedFrame: number
  /** How many donor packs its borrowing last planned against, and the slots still to bake. */
  borrowFor: number
  needsActions: boolean
  borrowKeys: CanonicalClipKey[]
  supplement?: AbortController
  supplementWarning?: string
  readonly staticBuf: GPUBuffer
  readonly skinBuf: GPUBuffer
  readonly indexBuf: GPUBuffer
  /** Optional reduced-triangle LOD 2 index buffer sharing `staticBuf`/`skinBuf`/`aoBuf` (#1497). */
  lodIndexBuf: GPUBuffer | null
  lodPrimitives: readonly CharacterPrimitive[] | null
  lodTriangleCount: number
  /** Baked ambient occlusion (x, 255 if absent) and material masks, `unorm8x4` per vertex. */
  readonly aoBuf: GPUBuffer
  readonly textures: GPUTexture[]
  readonly materials: GpuMaterial[]
  readonly uploadMs: number
  readonly bytes: number
}

interface QueuedDraw {
  vertexBase: number
  readonly model: GpuCharacterModel
  readonly slot: number
  readonly seed: number
  readonly own: boolean
  readonly lod: CharacterLodTier
  readonly pose: CharacterPoseResult
}

export interface CharacterModelInfo {
  readonly id: string
  readonly name: string
  readonly source: string
  readonly vertices: number
  readonly triangles: number
  readonly joints: number
  readonly clips: readonly string[]
  readonly clipAliases: CharacterAsset['clipAliases']
  readonly bytes: number
  readonly uploadMs: number
  readonly heightCells: number
}

export interface CharacterRendererStats {
  readonly loadedModels: readonly CharacterModelInfo[]
  readonly playerAvatar: string | null
  readonly npcDefaultAvatar: string | null
  readonly npcAssignments: number
  readonly drawnInstances: number
  readonly drawnTriangles: number
  /** Skinned bodies drawn into the dynamic sun shadow map this frame (0 with `?charShadows=0`). */
  readonly shadowCasters: number
  /** Skinned bodies lit by their own GI ambient probe this frame (0 where GI did not run, or with `?charGi=0`). */
  readonly giProbed: number
  readonly activePlayerClip: string | null
  readonly activePlayerUpperClip: string | null
  readonly activePlayerTime: number
  readonly override: CharacterClipOverride | null
  readonly lastError: string | null
  /**
   * Last frame's declined claims for people who have a character (the player, the city's roster) by reason (#1059):
   * each is a person not drawn this frame (#1097: never the voxel figure instead). `far` and `slots` are budget, the
   * rest are faults to remove.
   */
  readonly declined: Readonly<Record<string, number>>
  /** This frame's draw radius for non-player characters (cells): the least of the range, the size on screen and the crowd budget. */
  readonly drawRadius: number
  /** Last frame: the farthest non-player character drawn, and the nearest one with a character left out for range or slots (cells, -1 for none). */
  readonly farthestDrawn: number
  readonly nearestLeftOut: number
}

/** How `claim` places a person this frame: drawn skinned, not drawn at all (they have a character), or the voxel figure (they have none). */
export type CharacterPlacement = 'skinned' | 'hidden' | 'figure'

export interface CharacterRenderer {
  /** Resolves the avatar id that should draw this `Person`, or `null` to keep the procedural voxel figure. */
  avatarFor(p: Person): string | null
  /** Loads (or returns cached) a character model from a URL (`.chr` or `.glb`) or manifest name. Pass `{ force: true }` to bypass cache on re-import. */
  load(nameOrUrl: string, opts?: { force?: boolean }): Promise<CharacterModelInfo>
  /** Loads a character model directly from raw bytes (`.chr` or `.glb`), e.g. from drag-and-drop. */
  loadBuffer(id: string, buffer: ArrayBuffer, source?: string): Promise<CharacterModelInfo>
  /** Sets the local player's avatar (pass `null` to return to the voxel figure). */
  setPlayerAvatar(nameOrUrl: string | null, opts?: { force?: boolean }): Promise<CharacterModelInfo | null>
  /** Sets an optional default avatar for all NPCs (pass `null` to revert NPCs to voxel figures). */
  setNpcDefaultAvatar(nameOrUrl: string | null, opts?: { force?: boolean }): Promise<CharacterModelInfo | null>
  /** Assigns a specific loaded avatar id to a single NPC seed (`null` clears). */
  setNpcAvatar(seed: number, avatarId: string | null): void
  /** Assigns the city's resident roster. Models load when the camera gets close enough to use them. */
  setResidentRoster(slugs: readonly string[], specialists?: readonly SfSpecialistSkin[]): void
  /** Forces/previews a specific animation clip on the player (or `null` for automatic gameplay locomotion). */
  setClipOverride(override: CharacterClipOverride | null): void
  /** Holds one NPC (by seed) in a clip, as `setClipOverride` does the player (`null` returns it to its own locomotion). */
  setNpcClip(seed: number, override: CharacterClipOverride | null): void
  /**
   * Begins collecting skinned persons for the current frame (called by `people.ts` at start of `prepare`); `tanHalf` is
   * the view's, which sets how far a body stays big enough on screen to draw.
   */
  beginFrame(anchor: readonly [number, number, number], seconds: number, tanHalf?: number): void
  /**
   * Places a `Person` for this frame (`distCells` = distance from camera eye). Someone with a character is drawn skinned
   * or, past the draw radius or the crowd budget, not at all: never as the voxel figure (#1097). Only someone with no
   * character, or under an open canopy (`skinnedDeclineReason`), is left to `figure()`.
   */
  claim(p: Person, distCells?: number): CharacterPlacement
  /** Uploads instance & joint palettes for all claimed characters and prepares pipelines. */
  prepare(to: Offscreen, view: View, temporal?: OverlayTemporal): boolean
  /** Records skinned character draws into the shared TBDR overlay render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Records albedo-demodulation aux pass for TSR (`march.surfaceAuxView`). */
  recordAux(pass: GPURenderPassEncoder): void
  /** Whether skinned people cast their own bodies into the dynamic sun shadow map (`?charShadows=0` turns it off). */
  readonly castsOwnShadows: boolean
  /**
   * Readies this frame's skinned casters for `shadows`' cascades (after `shadows.updateView`, before `render`).
   * Returns true when there is anything to draw with `recordShadow`.
   */
  castShadows(shadows: DynamicShadows): boolean
  /** Draws this frame's skinned bodies, depth only, into one cascade pass of the dynamic sun shadow map. */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /** Says whether this frame's dynamic sun shadow map was drawn (so the colour pass samples it, never a stale one). */
  setDynamicShadowLive(live: boolean): void
  /**
   * Traces this frame's bodies' ambient probes through the voxel GI's radiance cache (#1066). Call after the march's
   * GI inject and before the overlay pass, with the GI pass only when it ran this frame (`march.giRan`); with `null`
   * the bodies keep the scene-wide ambient and night fill. The probe pipeline is built on first use.
   */
  recordGiProbe(encoder: GPUCommandEncoder, gi: VoxelGIPass | null): void
  /** Sets the active Track C character PBR LOD tier (`'low' | 'med' | 'high'`, #1600). */
  setPbrLod(lod: 'low' | 'med' | 'high'): void
  /** Current status & diagnostics. */
  stats(): CharacterRendererStats
  /** The animation state drawn for a person (by seed) last frame, for Studio and check probes that measure the drawn joints (#1059); read only. */
  animOf(seed: number): Readonly<CharacterAnimInstance> | undefined
  /** Unloads a cached character model by id (or all models if omitted). */
  unload(id?: string): void
  /** Releases all GPU buffers, textures, and cached character models for device teardown/recovery. */
  destroy?(): void
}

/** Resolves a short character name (`style-c`) to `/characters/style-c.chr`, preserving full/relative URLs. */
export function resolveCharacterUrl(nameOrUrl: string): { id: string; url: string } {
  const trimmed = nameOrUrl.trim()
  if (!trimmed) throw new Error('empty character name or URL')
  if (/^(https?:|blob:|data:|\/|\.\/)/i.test(trimmed)) {
    const clean = trimmed.split('?')[0].split('/').pop() ?? 'character'
    const id = clean.replace(/\.(chr|glb)$/i, '') || 'character'
    return { id, url: trimmed }
  }
  const hasExt = /\.(chr|glb)$/i.test(trimmed)
  const id = trimmed.replace(/\.(chr|glb)$/i, '')
  if (!/^[a-z0-9._-]{1,80}$/i.test(id) || id.includes('..')) throw new Error(`invalid character id "${nameOrUrl}"`)
  return { id, url: `/characters/${hasExt ? trimmed : `${id}.chr`}` }
}

/**
 * Parses a character query parameter (`?avatar=<slug>` or `?npcAvatar=<slug>`).
 * Strictly restricts URL query parameters to safe local character slugs (resolving only to `/characters/<slug>.chr`)
 * so untrusted shared links cannot force the tab to fetch arbitrary external URLs or `data:` payloads.
 * Explicit `engine.avatar.use(url)` calls remain unrestricted for local/developer workflows.
 */
export function avatarParam(query: URLSearchParams, paramName = 'avatar'): string | null {
  const raw = query.get(paramName)?.trim() ?? ''
  if (!raw || raw === '0' || raw === 'false') return null
  const clean = raw.replace(/\.(chr|glb)$/i, '')
  if (!/^[a-z0-9._-]{1,80}$/i.test(clean) || clean.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes(':')) {
    return null
  }
  return raw
}

/**
 * Why a `Person` cannot be drawn skinned, or `null` when it can (#1059). The ragdoll drives the skeleton
 * (`character-ragdoll.ts`); reading or filming plays the pack's phone clip (lent by `character-borrow.ts` where the pack
 * has none); an umbrella is not drawn on a skinned body, which is better than a crowd that turns to voxels in the rain.
 * Only an open parachute canopy is left to `figure()`: a body falling with no canopy drawn would read as a fall.
 */
export function skinnedDeclineReason(p: Person): string | null {
  if ((p.canopy ?? 0) > 0.05) return 'canopy'
  return null
}

/** Returns true when a `Person` is eligible for skinned rendering (`skinnedDeclineReason` is `null`). */
export function canClaimSkinnedPerson(p: Person): boolean {
  return skinnedDeclineReason(p) === null
}

interface CharGpuState {
  bgl0: GPUBindGroupLayout
  bgl1: GPUBindGroupLayout
  bgl2: GPUBindGroupLayout
  layout: GPUPipelineLayout
  module: GPUShaderModule
  sampler: GPUSampler
  skinTable: GPUTexture
  whiteTex: GPUTexture
  whiteView: GPUTextureView
  flatNormalTex: GPUTexture
  flatNormalView: GPUTextureView
  frameUniform: GPUBuffer
  shadowSel: readonly [GPUBuffer, GPUBuffer]
  shadowBgl: GPUBindGroupLayout
  shadowPipeline: GPURenderPipeline
  instanceBuf: GPUBuffer
  currJointsBuf: GPUBuffer
  prevJointsBuf: GPUBuffer
  jointCapacity: number
  group0: GPUBindGroup
  pipelines: Map<string, GPURenderPipeline>
  /** One ambient cube (`GI_PROBE_FACES` x `vec4f`) per instance slot, written by `cs_probe`, read by the colour pass. */
  giProbeBuf: GPUBuffer
}

/** Reuse the spare bytes of the AO stream for exposed skin, head and painted-material masks. */
export function characterSurface(asset: CharacterAsset): Uint8Array<ArrayBuffer> {
  const surface = new Uint8Array(asset.vertexCount * 4)
  const [mat] = asset.materials
  const painted = asset.materials.length === 1 && mat.name?.startsWith('tripo_material_') &&
    mat.baseColorImage >= 0 && mat.metallicRoughnessImage < 0 && mat.roughnessFactor === 1 && mat.metallicFactor === 0
  const region = new Uint8Array(asset.jointNodes.length)
  if (painted) {
    const { head, leftHand, rightHand } = asset.bones
    for (let j = 0; j < region.length; j++) {
      let node = asset.jointNodes[j]
      for (let depth = 0; node >= 0 && depth < asset.nodes.length; depth++) {
        if (node === head) { region[j] = 2; break }
        if (node === leftHand || node === rightHand || /neck$/i.test(asset.nodes[node].name)) { region[j] = 1; break }
        node = asset.nodes[node].parent
      }
    }
  }
  // Short sleeves and shorts on the painted packs. The cuff cuts are in
  // bind cells so a wave, crouch or fall never moves cloth over exposed skin.
  const short = asset.name === 'resident-08-ocean-beach-surfer' || asset.name === 'resident-13-pier39-tourist'
  const cuff = asset.name === 'resident-01-tech-founder' ? 10.45 : asset.name === 'npc-s05-street-chef' ? 9.9
    : asset.name === 'resident-06-mission-muralist' || asset.name === 'npc-s04-coffee-barista' ? 12.15 : 0
  const bind = new Float32Array(16)
  mulMat4Into(asset.rootNorm, 0, asset.bindMeshMatrix, 0, bind, 0)
  for (let v = 0; v < asset.vertexCount; v++) {
    const i = v * 4
    surface[i] = asset.ao?.[v] ?? 255
    if (!painted) continue
    let exposed = 0, head = 0
    for (let k = i; k < i + 4; k++) {
      const part = region[asset.skinJoints[k]]
      if (part) exposed += asset.skinWeights[k]
      if (part === 2) head += asset.skinWeights[k]
    }
    if (short || cuff || asset.name === 'resident-03-marina-runner') {
      const o = v * CHR_STATIC_FLOATS, verts = asset.staticVertices
      const x = Math.abs(bind[0] * verts[o] + bind[4] * verts[o + 1] + bind[8] * verts[o + 2] + bind[12])
      const y = bind[1] * verts[o] + bind[5] * verts[o + 1] + bind[9] * verts[o + 2] + bind[13]
      if ((short && y < 5.85 && y > 0.95) || (cuff && x > 1.89 && y < cuff && y > 7.0)
        || (asset.name === 'resident-03-marina-runner' && y > 10.0 && y < 10.95 && x < 1.6)) exposed = 65535
    }
    surface[i + 1] = Math.round(exposed / 257)
    surface[i + 2] = Math.round(head / 257)
    surface[i + 3] = 255
  }
  return surface
}

export interface CharacterRendererOptions {
  /** Maximum cached GPU character models before evicting idle non-pinned skins (defaults to `PHONE_MAX_CHAR_MODELS` on phone, `Infinity` on desktop). */
  readonly maxModels?: number
  /** Opt in on desktop when the colour and TSR passes can reuse the same dense crowd. */
  readonly computeSkinning?: boolean
  /** Maximum base texture side in pixels (defaults to `PHONE_MAX_CHAR_TEX` on phone, `Infinity` on desktop). */
  readonly maxTextureSide?: number
}

export function createCharacterRenderer(
  device: GPUDevice,
  march: Marcher,
  rendererOpts?: CharacterRendererOptions,
): CharacterRenderer {
  const models = new Map<string, GpuCharacterModel>()
  const loading = new Map<string, Promise<CharacterModelInfo>>()
  const animInstances = new Map<number, CharacterAnimInstance>()
  const npcMap = new Map<number, string>()
  const npcClips = new Map<number, CharacterClipOverride>()
  const failedResidentLoads = new Set<string>()
  const evictedUntil = new Map<string, number>()
  let residentRoster: readonly string[] = []
  let specialistRoster = new Set<SfSpecialistSkin>()
  const maxModelsCap = () => rendererOpts?.maxModels ?? (DEVICE === 'phone' ? PHONE_MAX_CHAR_MODELS : Infinity)
  const maxTexSide = () => rendererOpts?.maxTextureSide ?? (DEVICE === 'phone' ? PHONE_MAX_CHAR_TEX : Infinity)

  let playerAvatarId: string | null = null
  let npcDefaultId: string | null = null
  let clipOverride: CharacterClipOverride | null = null
  let lastError: string | null = null
  let declining: Record<string, number> = {}
  let declined: Record<string, number> = {}

  // Lazily initialized GPU resources (zero allocation until the first character model is loaded!)
  let gpu: CharGpuState | null = null
  let gpuInitPromise: Promise<CharGpuState> | null = null

  let worldGroupCache: { panes: GPUTextureView; dyn: ReturnType<Marcher['dynShadowSource']>; group: GPUBindGroup } | null = null
  let shadowGroupCache: { uniform: GPUBuffer; groups: readonly [GPUBindGroup, GPUBindGroup] } | null = null
  /** The GI probe pass, built on first use (`recordGiProbe`): null until then, and null for good if it failed to build. */
  let giProbe: {
    readonly pipeline: GPUComputePipeline
    readonly uniform: GPUBuffer
    readonly group0: GPUBindGroup
    readonly bgl1: GPUBindGroupLayout
  } | null = null
  let giProbeBuilding = false
  /** Bind groups over the GI pass's cascades, by view set: `inject` swaps between two sets, and a new pass clears them. */
  let giCascadeGroups: { pass: VoxelGIPass; byViews: Map<GPUTextureView, GPUBindGroup> } | null = null
  const giProbeUniformRaw = new ArrayBuffer(16)
  const giProbeUniformF32 = new Float32Array(giProbeUniformRaw)
  const giProbeUniformU32 = new Uint32Array(giProbeUniformRaw)
  let giProbedCount = 0
  const giProbesOn = CHAR_GI_DEFAULT
  const castsOwnShadows = SKINNED_SHADOWS_DEFAULT
  /** Per queued draw, which cascades it is drawn into (bit 0: cascade 0, bit 1: cascade 1). */
  const shadowCascades = new Uint8Array(MAX_CHAR_INSTANCES)
  const feet0: [number, number, number] = [0, 0, 0], feet1: [number, number, number] = [0, 0, 0]
  const basisU: [number, number, number] = [1, 0, 0], basisV: [number, number, number] = [0, 1, 0]
  const shadowSelData = new Float32Array(4)
  let shadowCasterCount = 0

  let pbrLodOverride: 'low' | 'med' | 'high' | null = null
  const frameUniformData = new Float32Array(FRAME_UNIFORM_FLOATS)
  const instanceData = new Float32Array(MAX_CHAR_INSTANCES * INSTANCE_FLOATS)
  const instanceDataU32 = new Uint32Array(instanceData.buffer)
  let currJointData = new Float32Array(INIT_JOINT_CAPACITY * 16)
  let prevJointData = new Float32Array(INIT_JOINT_CAPACITY * 16)

  const anchorScratch: [number, number, number] = [0, 0, 0]
  const localEyeScratch: [number, number, number] = [0, 0, 0]
  const prevEyeScratch: [number, number, number] = [0, 0, 0]
  const camWrap = {
    eye: localEyeScratch,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }
  const prevCamWrap = {
    eye: prevEyeScratch,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }

  let frameNo = 0
  let frameSeconds = 0
  // The crowd budget (#1097): last frame's distances of the non-player characters that wanted drawing, and the radius
  // inside which the nearest `NPC_DRAW_BUDGET` of them fit.
  const wanted = new Float32Array(1024)
  let wantedCount = 0
  let drawRadius = MAX_SKINNED_NPC_DIST
  let radiusSeconds = -1
  let farthestDrawn = -1, nearestLeftOut = -1, farthestDrawing = -1, nearestLeavingOut = -1
  let jointCursor = 0
  let npcQueuedCount = 0
  const queued: QueuedDraw[] = []
  let brace: { player: CharacterAnimInstance; driver: number; offset: number; weight: number } | undefined
  const useCompute = rendererOpts?.computeSkinning ?? (typeof location !== 'undefined' && new URLSearchParams(location.search).get('charCompute') === '1')
  let skinPipeline: GPUComputePipeline | undefined
  let cache: { buffer: GPUBuffer; group: GPUBindGroup } | undefined
  let cached = false
  let preparedFormat: GPUTextureFormat | null = null
  let preparedWriteVel = false
  let preparedPanes: GPUTextureView | null = null
  let lastPlayerClip: string | null = null
  let lastPlayerUpperClip: string | null = null
  let lastPlayerTime = 0
  let lastDrawnTris = 0

  async function ensureGpu(): Promise<CharGpuState> {
    if (gpu) return gpu
    if (gpuInitPromise) return gpuInitPromise
    gpuInitPromise = (async (): Promise<CharGpuState> => {
      const bgl0 = device.createBindGroupLayout({
        label: 'char-bgl0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        ],
      })
      const bgl1 = device.createBindGroupLayout({
        label: 'char-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
          { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
          { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        ],
      })
      const bgl2 = device.createBindGroupLayout({
        label: 'char-bgl2',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        ],
      })
      const layout = device.createPipelineLayout({ label: 'char-layout', bindGroupLayouts: [bgl0, bgl1, bgl2] })
      const module = await shader(device, 'characters', CHAR_WGSL)
      if (useCompute && DEVICE !== 'phone') {
        const inputs = device.createBindGroupLayout({ entries: [0, 1, 2].map(binding => ({
          binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' as const },
        })) })
        const output = device.createBindGroupLayout({ entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ] })
        skinPipeline = await createComputePipelineAsync(device, {
          label: 'char-skin',
          layout: device.createPipelineLayout({ bindGroupLayouts: [bgl0, inputs, output] }),
          compute: { module: await shader(device, 'char-skin', CHAR_COMPUTE_WGSL), entryPoint: 'cs_skin' },
        }, { warmPhase: 'first5m' })
      }
      const shadowBgl = device.createBindGroupLayout({
        label: 'char-shadow-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        ],
      })
      const shadowModule = await shader(device, 'character-shadows', CHAR_SHADOW_WGSL)
      // Depth-only, both faces (open cloth, hair cards), with the same raster bias as the dynamic map's box casters.
      const shadowPipeline = await createRenderPipelineAsync(device, {
        label: 'char-shadow-caster',
        layout: device.createPipelineLayout({ label: 'char-shadow-layout', bindGroupLayouts: [bgl0, shadowBgl] }),
        vertex: {
          module: shadowModule,
          entryPoint: 'vs_shadow',
          buffers: [
            { arrayStride: CHR_STATIC_FLOATS * 4, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
            {
              arrayStride: 16,
              attributes: [
                { shaderLocation: 4, offset: 0, format: 'uint16x4' },
                { shaderLocation: 5, offset: 8, format: 'unorm16x4' },
              ],
            },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 1, depthBiasSlopeScale: 1.5 },
      }, { warmPhase: 'first5m' })
      const shadowSel = [0, 1].map((c) => device.createBuffer({
        label: `char-shadow-sel-${c}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })) as unknown as readonly [GPUBuffer, GPUBuffer]
      const sampler = device.createSampler({
        label: 'char-sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 8,
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      })
      const whiteTex = device.createTexture({
        label: 'char-white',
        size: [1, 1],
        format: 'rgba8unorm-srgb',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture({ texture: whiteTex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
      const flatNormalTex = device.createTexture({
        label: 'char-flat-nrm',
        size: [1, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture({ texture: flatNormalTex }, new Uint8Array([128, 128, 255, 255]), { bytesPerRow: 4 }, [1, 1])
      const frameUniform = device.createBuffer({
        label: 'char-frame-u',
        size: FRAME_UNIFORM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
      const instanceBuf = device.createBuffer({
        label: 'char-instances',
        size: MAX_CHAR_INSTANCES * INSTANCE_FLOATS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      const currJointsBuf = device.createBuffer({
        label: 'char-curr-joints',
        size: INIT_JOINT_CAPACITY * 64,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      const prevJointsBuf = device.createBuffer({
        label: 'char-prev-joints',
        size: INIT_JOINT_CAPACITY * 64,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      const giProbeBuf = device.createBuffer({
        label: 'char-gi-probes',
        size: MAX_CHAR_INSTANCES * GI_PROBE_FACES * 16,
        usage: GPUBufferUsage.STORAGE,
      })
      const group0 = device.createBindGroup({
        label: 'char-bg0',
        layout: bgl0,
        entries: [
          { binding: 0, resource: { buffer: frameUniform } },
          { binding: 1, resource: { buffer: instanceBuf } },
          { binding: 2, resource: { buffer: currJointsBuf } },
          { binding: 3, resource: { buffer: prevJointsBuf } },
        ],
      })
      const state: CharGpuState = {
        bgl0, bgl1, bgl2, layout, module, sampler,
        skinTable: skinLut(device), whiteTex, whiteView: whiteTex.createView(),
        flatNormalTex, flatNormalView: flatNormalTex.createView(),
        frameUniform, shadowSel, shadowBgl, shadowPipeline, instanceBuf, currJointsBuf, prevJointsBuf, giProbeBuf,
        jointCapacity: INIT_JOINT_CAPACITY,
        group0,
        pipelines: new Map(),
      }
      gpu = state
      return state
    })()
    return gpuInitPromise
  }

  function ensureJointCapacity(g: CharGpuState, needed: number): void {
    if (needed <= g.jointCapacity) return
    const nextCap = Math.min(MAX_CHAR_INSTANCES * MAX_SKIN_JOINTS, Math.max(needed, g.jointCapacity * 2))
    g.currJointsBuf.destroy()
    g.prevJointsBuf.destroy()
    g.currJointsBuf = device.createBuffer({ label: 'char-curr-joints', size: nextCap * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    g.prevJointsBuf = device.createBuffer({ label: 'char-prev-joints', size: nextCap * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    g.jointCapacity = nextCap
    g.group0 = device.createBindGroup({
      label: 'char-bg0',
      layout: g.bgl0,
      entries: [
        { binding: 0, resource: { buffer: g.frameUniform } },
        { binding: 1, resource: { buffer: g.instanceBuf } },
        { binding: 2, resource: { buffer: g.currJointsBuf } },
        { binding: 3, resource: { buffer: g.prevJointsBuf } },
      ],
    })
    const nextCurr = new Float32Array(nextCap * 16)
    nextCurr.set(currJointData)
    currJointData = nextCurr
    const nextPrev = new Float32Array(nextCap * 16)
    nextPrev.set(prevJointData)
    prevJointData = nextPrev
  }

  // Run after palette upload, once per distinct mesh. The optional cache
  // is bounded even for imported assets. Small crowds and oversized inputs
  // stay on the ordinary vertex path. Shadows precede this pass.
  function recordSkinning(encoder: GPUCommandEncoder, g: CharGpuState, pipe: GPUComputePipeline): void {
    let vertices = 0
    for (const q of queued) {
      q.vertexBase = vertices
      vertices += q.model.asset.vertexCount
    }
    const bytes = vertices * 48
    if (!bytes || bytes > 32 * 1024 * 1024) return
    if (!cache || cache.buffer.size < bytes) {
      cache?.buffer.destroy()
      const buffer = device.createBuffer({
        label: 'char-posed', size: 2 ** Math.ceil(Math.log2(bytes)), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
      })
      cache = { buffer, group: device.createBindGroup({
        layout: pipe.getBindGroupLayout(2), entries: [{ binding: 0, resource: { buffer } }],
      }) }
    }
    for (const q of queued) {
      const m = q.model
      if (!m.batch) {
        const slots = new Uint32Array(MAX_CHAR_INSTANCES * 2)
        const buffer = device.createBuffer({ label: 'char-jobs', size: slots.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        const group = device.createBindGroup({
          layout: pipe.getBindGroupLayout(1),
          entries: [m.staticBuf, m.skinBuf, buffer].map((buf, binding) => ({ binding, resource: { buffer: buf } })),
        })
        m.batch = { count: 0, slots, buffer, group }
      }
      const i = m.batch.count++ * 2
      m.batch.slots[i] = q.slot
      m.batch.slots[i + 1] = q.vertexBase
    }
    const pass = encoder.beginComputePass({ label: 'char-skin' })
    pass.setPipeline(pipe)
    pass.setBindGroup(0, g.group0)
    pass.setBindGroup(2, cache.group)
    for (const q of queued) {
      const b = q.model.batch!
      if (!b.count) continue
      device.queue.writeBuffer(b.buffer, 0, b.slots, 0, b.count * 2)
      pass.setBindGroup(1, b.group)
      pass.dispatchWorkgroups(Math.ceil(q.model.asset.vertexCount / 64), b.count)
      b.count = 0
    }
    pass.end()
    cached = true
  }

  function pipelineFor(
    g: CharGpuState,
    kind: 'lit' | 'vel' | 'aux',
    fmt: GPUTextureFormat,
    doubleSided: boolean,
  ): GPURenderPipeline {
    const key = `${cached ? 'cache:' : ''}${kind}:${fmt}:${doubleSided ? 1 : 0}`
    let p = g.pipelines.get(key)
    if (p) return p
    const vertex: GPUVertexState = {
      module: g.module,
      entryPoint: cached ? 'vs_cached' : 'vs',
      buffers: [
        {
          arrayStride: CHR_STATIC_FLOATS * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'float32x4' },
            { shaderLocation: 3, offset: 40, format: 'float32x2' },
          ],
        },
        cached ? {
          arrayStride: 48,
          attributes: [
            { shaderLocation: 4, offset: 0, format: 'float32x4' },
            { shaderLocation: 5, offset: 16, format: 'float32x4' },
            { shaderLocation: 7, offset: 32, format: 'float32x4' },
          ],
        } : {
          arrayStride: 16,
          attributes: [
            { shaderLocation: 4, offset: 0, format: 'uint16x4' },
            { shaderLocation: 5, offset: 8, format: 'unorm16x4' },
          ],
        },
        { arrayStride: 4, attributes: [{ shaderLocation: 6, offset: 0, format: 'unorm8x4' }] },
      ],
    }
    const targets: GPUColorTargetState[] =
      kind === 'aux'
        ? [{ format: VIS_NORMAL_FORMAT }]
        : kind === 'vel'
          ? [{ format: fmt }, { format: VELOCITY_FORMAT }]
          : [{ format: fmt }]
    p = createRenderPipeline(device, {
      label: `char-${key}`,
      layout: g.layout,
      vertex,
      fragment: {
        module: g.module,
        entryPoint: kind === 'aux' ? 'fs_aux' : kind === 'vel' ? 'fs_vel' : 'fs',
        targets,
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: doubleSided ? 'none' : 'back' },
      depthStencil: { format: DEPTH, depthWriteEnabled: kind !== 'aux', depthCompare: kind === 'aux' ? 'greater-equal' : 'greater' },
    }, { warmPhase: 'first5m', allowSync: true })
    g.pipelines.set(key, p)
    return p
  }

  /** Builds the GI probe compute pass once; on failure GI ambient stays off and the error is kept in `lastError`. */
  async function buildGiProbe(g: CharGpuState): Promise<void> {
    giProbeBuilding = true
    try {
      const bgl0 = device.createBindGroupLayout({
        label: 'char-gi-probe-bgl0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      const bgl1 = device.createBindGroupLayout({
        label: 'char-gi-probe-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        ],
      })
      const module = await shader(device, 'character-gi-probe', CHAR_GI_PROBE_WGSL)
      const pipeline = await createComputePipelineAsync(device, {
        label: 'char-gi-probe',
        layout: device.createPipelineLayout({ label: 'char-gi-probe-layout', bindGroupLayouts: [bgl0, bgl1] }),
        compute: { module, entryPoint: 'cs_probe' },
      }, { warmPhase: 'first5m' })
      const uniform = device.createBuffer({ label: 'char-gi-probe-u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const group0 = device.createBindGroup({
        label: 'char-gi-probe-bg0',
        layout: bgl0,
        entries: [
          { binding: 0, resource: { buffer: uniform } },
          { binding: 1, resource: { buffer: g.instanceBuf } },
          { binding: 2, resource: { buffer: g.giProbeBuf } },
        ],
      })
      giProbe = { pipeline, uniform, group0, bgl1 }
    } catch (err) {
      lastError = `GI probe: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  function worldGroupFor(g: CharGpuState, panes: GPUTextureView): GPUBindGroup {
    // The dynamic shadow map is made lazily and replaced when the quality changes: key on it too.
    const dyn = march.dynShadowSource()
    if (worldGroupCache?.panes !== panes || worldGroupCache.dyn !== dyn) {
      worldGroupCache = {
        panes,
        dyn,
        group: device.createBindGroup({
          label: 'char-bg1',
          layout: g.bgl1,
          entries: [
            { binding: 0, resource: { buffer: march.globals } },
            { binding: 1, resource: march.sun.all },
            { binding: 2, resource: panes },
            { binding: 3, resource: { buffer: march.localLights.buffer } },
            { binding: 4, resource: { buffer: dyn.uniform } },
            { binding: 5, resource: dyn.view },
            { binding: 6, resource: dyn.sampler },
            { binding: 7, resource: { buffer: g.giProbeBuf } },
            { binding: 8, resource: g.skinTable.createView() },
          ],
        }),
      }
    }
    return worldGroupCache.group
  }

  function shadowGroupsFor(g: CharGpuState, shadows: DynamicShadows): readonly [GPUBindGroup, GPUBindGroup] {
    if (shadowGroupCache?.uniform !== shadows.uniformBuffer) {
      const make = (c: 0 | 1) => device.createBindGroup({
        label: `char-shadow-bg-${c}`,
        layout: g.shadowBgl,
        entries: [
          { binding: 0, resource: { buffer: shadows.uniformBuffer } },
          { binding: 1, resource: { buffer: g.shadowSel[c] } },
        ],
      })
      shadowGroupCache = { uniform: shadows.uniformBuffer, groups: [make(0), make(1)] }
    }
    return shadowGroupCache.groups
  }

  async function decodeMippedBitmaps(
    bytes: Uint8Array<ArrayBuffer>,
    mimeType: string,
    maxSide: number,
  ): Promise<{ width: number; height: number; bitmaps: ImageBitmap[] }> {
    const raw = await createImageBitmap(new Blob([bytes], { type: mimeType || 'image/png' }), {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    })
    let full = raw
    if (Number.isFinite(maxSide) && Math.max(raw.width, raw.height) > maxSide) {
      const scale = maxSide / Math.max(raw.width, raw.height)
      const w = Math.max(1, Math.round(raw.width * scale))
      const h = Math.max(1, Math.round(raw.height * scale))
      try {
        full = await createImageBitmap(raw, {
          resizeWidth: w,
          resizeHeight: h,
          resizeQuality: 'high',
          colorSpaceConversion: 'none',
          premultiplyAlpha: 'none',
        })
      } finally {
        raw.close()
      }
    }
    const bitmaps: ImageBitmap[] = [full]
    try {
      const mips = Math.floor(Math.log2(Math.max(full.width, full.height))) + 1
      for (let level = 1; level < mips; level++) {
        const w = Math.max(1, full.width >> level)
        const h = Math.max(1, full.height >> level)
        const bmp = await createImageBitmap(full, {
          resizeWidth: w,
          resizeHeight: h,
          resizeQuality: 'high',
          colorSpaceConversion: 'none',
          premultiplyAlpha: 'none',
        })
        bitmaps.push(bmp)
      }
      return { width: full.width, height: full.height, bitmaps }
    } catch (e) {
      for (const b of bitmaps) b.close()
      throw e
    }
  }

  function uploadMippedBitmaps(decoded: { width: number; height: number; bitmaps: ImageBitmap[] }, label: string, fmt: GPUTextureFormat): GPUTexture {
    const tex = device.createTexture({
      label,
      size: [decoded.width, decoded.height],
      format: fmt,
      mipLevelCount: decoded.bitmaps.length,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    for (let level = 0; level < decoded.bitmaps.length; level++) {
      const bmp = decoded.bitmaps[level]
      device.queue.copyExternalImageToTexture({ source: bmp }, { texture: tex, mipLevel: level }, [bmp.width, bmp.height])
    }
    return tex
  }

  function modelInfo(m: GpuCharacterModel): CharacterModelInfo {
    return {
      id: m.id,
      name: m.asset.name,
      source: m.asset.source,
      vertices: m.asset.vertexCount,
      triangles: m.asset.triangleCount,
      joints: m.asset.jointNodes.length,
      clips: m.asset.clips.map((c) => c.name),
      clipAliases: m.asset.clipAliases,
      bytes: m.bytes,
      uploadMs: m.uploadMs,
      heightCells: m.asset.bounds.heightCells,
    }
  }

  function destroyModel(m: GpuCharacterModel): void {
    m.supplement?.abort()
    m.staticBuf.destroy()
    m.skinBuf.destroy()
    m.batch?.buffer.destroy()
    m.indexBuf.destroy()
    m.lodIndexBuf?.destroy()
    m.aoBuf.destroy()
    for (const t of m.textures) t.destroy()
    for (const mat of m.materials) mat.uniform.destroy()
  }

  function isPinnedModel(id: string, protectId?: string): boolean {
    if (id === protectId || id === playerAvatarId || id === npcDefaultId) return true
    if (donorSlugs().includes(id)) return true
    for (const assigned of npcMap.values()) if (assigned === id) return true
    return false
  }

  /** Evicts least-recently-used idle non-pinned character GPU models when over `maxModelsCap()` (phones, #544). */
  function evictIdleModels(protectId?: string): void {
    const cap = maxModelsCap()
    if (!Number.isFinite(cap) || models.size <= cap) return
    const hardOver = protectId !== undefined && models.size > cap + 2
    while (models.size > cap) {
      let victim: GpuCharacterModel | null = null
      for (const m of models.values()) {
        if (isPinnedModel(m.id, protectId)) continue
        const idle = frameNo - m.lastUsedFrame
        if (idle < IDLE_EVICT_FRAMES && !(hardOver && m.lastUsedFrame < frameNo)) continue
        if (!victim || m.lastUsedFrame < victim.lastUsedFrame) victim = m
      }
      if (!victim) break
      destroyModel(victim)
      models.delete(victim.id)
      evictedUntil.set(victim.id, frameNo + EVICT_COOLDOWN_FRAMES)
      for (const [seed, ai] of animInstances) {
        if (ai.asset === victim.asset || ai.asset.nodes === victim.asset.nodes) animInstances.delete(seed)
      }
    }
  }

  /** Sheds already-uploaded CPU geometry and encoded image buffers from `asset` so JS heap only keeps skeleton/clips (#544). */
  function shedUploadedCpuBuffers(asset: CharacterAsset, keepSource?: ArrayBuffer): CharacterAsset {
    // Warm `handsInSkin` cache (keyed on `asset.nodes`) before dropping `staticVertices`/`skinJoints`/`skinWeights`.
    handsInSkin(asset)
    cacheSupportSkin(asset)
    const keepBufs = new Set<ArrayBufferLike>([
      asset.inverseBindMatrices.buffer,
      asset.rootNorm.buffer,
      asset.bindMeshMatrix.buffer,
      asset.jointNodes.buffer,
    ])
    if (keepSource) keepBufs.add(keepSource)
    for (const clip of asset.clips) {
      for (const ch of clip.channels) {
        keepBufs.add(ch.times.buffer)
        keepBufs.add(ch.values.buffer)
      }
    }
    const toDrop = new Set<ArrayBuffer>()
    const queueDrop = (buf: ArrayBuffer | undefined) => {
      if (buf && buf.byteLength > 0 && !keepBufs.has(buf)) toDrop.add(buf)
    }
    queueDrop(asset.staticVertices.buffer)
    queueDrop(asset.skinJoints.buffer)
    queueDrop(asset.skinWeights.buffer)
    queueDrop(asset.indices.buffer)
    queueDrop(asset.ao?.buffer)
    for (const img of asset.images) queueDrop(img.bytes.buffer)
    for (const buf of toDrop) releaseBuffer(buf)
    return {
      ...asset,
      staticVertices: new Float32Array(0),
      skinJoints: new Uint16Array(0),
      skinWeights: new Uint16Array(0),
      indices: new Uint32Array(0),
      ao: undefined,
      images: [],
    }
  }

  async function uploadAsset(id: string, asset: CharacterAsset, bytes: number, keepSource?: ArrayBuffer): Promise<CharacterModelInfo> {
    const t0 = performance.now()
    const g = await ensureGpu()
    const hasAo = Boolean(asset.ao)
    const texCap = maxTexSide()

    // Interleave skin joints (u16x4) + skin weights (unorm16x4) into one 16-byte/vert GPU buffer
    const skinInterleaved = new Uint16Array(asset.vertexCount * 8)
    for (let v = 0; v < asset.vertexCount; v++) {
      const src = v * 4, dst = v * 8
      skinInterleaved[dst + 0] = asset.skinJoints[src + 0]
      skinInterleaved[dst + 1] = asset.skinJoints[src + 1]
      skinInterleaved[dst + 2] = asset.skinJoints[src + 2]
      skinInterleaved[dst + 3] = asset.skinJoints[src + 3]
      skinInterleaved[dst + 4] = asset.skinWeights[src + 0]
      skinInterleaved[dst + 5] = asset.skinWeights[src + 1]
      skinInterleaved[dst + 6] = asset.skinWeights[src + 2]
      skinInterleaved[dst + 7] = asset.skinWeights[src + 3]
    }

    // Decode all referenced images into ImageBitmaps BEFORE opening a WebGPU validation scope,
    // so decode failures never leave an unpopped error scope or leaked GPU buffers.
    const neededImageSlots = new Map<string, { imgIdx: number; srgb: boolean }>()
    for (let mi = 0; mi < asset.materials.length; mi++) {
      const m = asset.materials[mi]
      const queueImg = (imgIdx: number, srgb: boolean) => {
        if (imgIdx < 0 || imgIdx >= asset.images.length) return
        if (!asset.images[imgIdx].bytes.byteLength) return
        neededImageSlots.set(`${srgb ? 's' : 'l'}:${imgIdx}`, { imgIdx, srgb })
      }
      queueImg(m.baseColorImage, true)
      queueImg(m.normalImage, false)
      queueImg(m.metallicRoughnessImage, false)
    }
    const decodedImages = new Map<string, { width: number; height: number; bitmaps: ImageBitmap[] }>()
    const closeAllBitmaps = () => {
      for (const dec of decodedImages.values()) for (const b of dec.bitmaps) b.close()
      decodedImages.clear()
    }
    try {
      for (const [key, spec] of neededImageSlots) {
        const img = asset.images[spec.imgIdx]
        decodedImages.set(key, await decodeMippedBitmaps(img.bytes, img.mimeType, texCap))
      }
    } catch (e) {
      closeAllBitmaps()
      throw e
    }

    const createdBuffers: GPUBuffer[] = []
    const createdTextures: GPUTexture[] = []
    let scopeOpen = false
    let staticBuf: GPUBuffer
    let skinBuf: GPUBuffer
    let indexBuf: GPUBuffer
    let lodIndexBuf: GPUBuffer | null = null
    let meshLod: SkeletalMeshLod | null = null
    let aoBuf: GPUBuffer
    const textures: GPUTexture[] = []
    const materials: GpuMaterial[] = []

    try {
      device.pushErrorScope('validation')
      scopeOpen = true

      staticBuf = device.createBuffer({
        label: `char-static-${id}`,
        size: Math.max(4, asset.staticVertices.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | (skinPipeline ? GPUBufferUsage.STORAGE : 0),
      })
      createdBuffers.push(staticBuf)
      device.queue.writeBuffer(staticBuf, 0, asset.staticVertices)

      skinBuf = device.createBuffer({
        label: `char-skin-${id}`,
        size: Math.max(4, skinInterleaved.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | (skinPipeline ? GPUBufferUsage.STORAGE : 0),
      })
      createdBuffers.push(skinBuf)
      device.queue.writeBuffer(skinBuf, 0, skinInterleaved)

      const aoBytes = characterSurface(asset)
      aoBuf = device.createBuffer({
        label: `char-ao-${id}`,
        size: Math.max(4, aoBytes.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      })
      createdBuffers.push(aoBuf)
      device.queue.writeBuffer(aoBuf, 0, aoBytes)
      releaseBuffer(aoBytes.buffer)

      indexBuf = device.createBuffer({
        label: `char-idx-${id}`,
        size: Math.max(4, asset.indices.byteLength),
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      })
      createdBuffers.push(indexBuf)
      device.queue.writeBuffer(indexBuf, 0, asset.indices)

      const imgViews = new Map<string, GPUTextureView>()
      for (const [key, spec] of neededImageSlots) {
        const dec = decodedImages.get(key)
        if (!dec) continue
        const tex = uploadMippedBitmaps(dec, `char-tex-${id}-${spec.imgIdx}`, spec.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm')
        createdTextures.push(tex)
        textures.push(tex)
        imgViews.set(key, tex.createView())
      }

      for (let mi = 0; mi < asset.materials.length; mi++) {
        const m: CharacterMaterial = asset.materials[mi]
        const baseView = imgViews.get(`s:${m.baseColorImage}`) ?? g.whiteView
        const nrmView = imgViews.get(`l:${m.normalImage}`) ?? g.flatNormalView
        const mrView = imgViews.get(`l:${m.metallicRoughnessImage}`) ?? g.whiteView
        const hasNormal = m.normalImage >= 0 && m.normalImage < asset.images.length && asset.images[m.normalImage].bytes.byteLength > 0

        const uniform = device.createBuffer({
          label: `char-mat-${id}-${mi}`,
          size: MAT_UNIFORM_FLOATS * 4,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        })
        createdBuffers.push(uniform)
        const words = new Float32Array(MAT_UNIFORM_FLOATS)
        words.set([
          m.baseColorFactor[0], m.baseColorFactor[1], m.baseColorFactor[2], m.baseColorFactor[3],
          m.emissiveFactor[0], m.emissiveFactor[1], m.emissiveFactor[2], m.metallicFactor,
          m.roughnessFactor, m.alphaCutoff, hasNormal ? 1 : 0, m.alphaMode === 'MASK' ? 1 : 0,
        ])
        mulMat4Into(asset.rootNorm, 0, asset.bindMeshMatrix, 0, words, 12)
        words.set(eyeCentres(asset.name), 28)
        device.queue.writeBuffer(uniform, 0, words)

        const group = device.createBindGroup({
          label: `char-mat-bg-${id}-${mi}`,
          layout: g.bgl2,
          entries: [
            { binding: 0, resource: { buffer: uniform } },
            { binding: 1, resource: baseView },
            { binding: 2, resource: nrmView },
            { binding: 3, resource: mrView },
            { binding: 4, resource: g.sampler },
          ],
        })
        materials.push({ uniform, group, doubleSided: m.doubleSided })
      }

      // Pop the validation scope synchronously BEFORE awaiting queue completion so concurrent desktop imports
      // never cross-pop each other's device error scopes (`hero-mesh.ts` convention).
      scopeOpen = false
      const errPromise = device.popErrorScope()
      await device.queue.onSubmittedWorkDone()
      const err = await errPromise
      if (err) throw new Error(`character GPU upload failed (${id}): ${err.message}`)
    } catch (e) {
      if (scopeOpen) {
        scopeOpen = false
        try { await device.popErrorScope() } catch { /* device already lost */ }
      }
      for (const b of createdBuffers) b.destroy()
      for (const t of createdTextures) t.destroy()
      throw e
    } finally {
      closeAllBitmaps()
    }

    // Build candidate LOD indices while CPU buffers are still present (errors isolated to fallback to full mesh).
    let candidateLod: SkeletalMeshLod | null = null
    try {
      candidateLod = buildSkeletalLodIndices(asset)
    } catch {
      candidateLod = null
    }

    const prev = models.get(id)
    if (prev) {
      destroyModel(prev)
      for (const [seed, ai] of animInstances) {
        if (ai.asset === prev.asset) animInstances.delete(seed)
      }
    }

    const slimAsset = shedUploadedCpuBuffers(asset, keepSource)
    const loaded: GpuCharacterModel = {
      id,
      asset: slimAsset,
      hasAo,
      lastUsedFrame: frameNo,
      staticBuf,
      skinBuf,
      indexBuf,
      lodIndexBuf: null,
      lodPrimitives: null,
      lodTriangleCount: slimAsset.triangleCount,
      aoBuf,
      textures,
      materials,
      uploadMs: Math.round(performance.now() - t0),
      bytes,
      borrowFor: 0,
      needsActions: false,
      borrowKeys: [],
    }
    models.set(id, loaded)
    if (donorSlugs().includes(id)) invalidateBorrowPlans()
    evictedUntil.delete(id)
    evictIdleModels(id)
    lastError = null
    // Publish the usable full-mesh rig immediately; attach optional LOD asynchronously only if `loaded` is still
    // the resident model for `id` (never clobbering a newer replacement or an unload).
    if (candidateLod) {
      let lodScopeOpen = false
      let candidateBuf: GPUBuffer | null = null
      let lodErrPromise: Promise<GPUError | null> | null = null
      try {
        device.pushErrorScope('validation')
        lodScopeOpen = true
        candidateBuf = device.createBuffer({
          label: `char-idx-lod2-${id}`,
          size: Math.max(4, candidateLod.indices.byteLength),
          usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        })
        device.queue.writeBuffer(candidateBuf, 0, candidateLod.indices)
        lodScopeOpen = false
        lodErrPromise = device.popErrorScope()
      } catch {
        if (lodScopeOpen) {
          try { void device.popErrorScope().catch(() => {}) } catch { /* device already lost */ }
        }
        if (candidateBuf) { candidateBuf.destroy(); candidateBuf = null }
        lodErrPromise = null
      }
      if (candidateBuf && lodErrPromise) {
        const buf = candidateBuf
        const lod = candidateLod
        void Promise.all([device.queue.onSubmittedWorkDone(), lodErrPromise]).then(
          ([, lodErr]) => {
            if (lodErr || models.get(id) !== loaded) {
              buf.destroy()
              return
            }
            loaded.lodIndexBuf = buf
            loaded.lodPrimitives = lod.primitives
            loaded.lodTriangleCount = lod.triangleCount
          },
          () => { buf.destroy() },
        )
      }
    }
    // Publish the usable rig first. A slow optional response must never
    // hold the phone upload queue or a dropped avatar's equip operation.
    if (id === SF_PLAYER_SKIN) void completeDonor(loaded)
    return modelInfo(loaded)
  }

  async function loadBuffer(id: string, buffer: ArrayBuffer, source?: string): Promise<CharacterModelInfo> {
    try {
      const asset = parseCharacterAuto(buffer, { name: id, source: source ?? id })
      return await uploadAsset(id, asset, buffer.byteLength, buffer)
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      throw e
    }
  }

  /** Serializes phone `.chr` fetches/decodes/uploads so concurrent resident loads never stack 20-40 MB in `jsPageBacking` (#544). */
  let phoneCharBusy = false
  const phoneWaiters = new Set<() => void>()
  async function withPhoneCharLoadSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (DEVICE !== 'phone') return fn()
    if (phoneCharBusy) {
      // A cancelled decode must leave the queue entirely. A chained promise
      // behind a stalled fetch would retain the old model via its callback.
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          phoneWaiters.delete(resume)
          reject(signal?.reason)
        }
        const resume = () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        }
        phoneWaiters.add(resume)
        signal?.addEventListener('abort', cancel, { once: true })
      })
    } else phoneCharBusy = true
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      const next = phoneWaiters.values().next().value
      if (next) { phoneWaiters.delete(next); next() }
      else phoneCharBusy = false
    }
  }

  function invalidateBorrowPlans(): void {
    // A replacement or a late loan changes the available takes even
    // though the number of loaded donors stays the same.
    for (const model of models.values()) model.borrowFor = 0
  }

  async function completeDonor(model: GpuCharacterModel): Promise<void> {
    const { bones, clipAliases } = model.asset
    if (bones.leftFoot < 0 || bones.rightFoot < 0) return
    const missing = BORROWED_CLIPS.filter(k => k !== 'phoneRead' && k !== 'sit' && k !== 'briskWalk' && clipAliases[k] === undefined)
    if (!missing.length) return
    const url = `/characters/${SF_PLAYER_SKIN}.chr?shipped=1`
    const stop = new AbortController()
    model.supplement = stop
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
      const res = await fetch(url, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = await res.arrayBuffer()
      // A resident fetch may hold the phone slot indefinitely. Detach the
      // queued bytes on replacement even if its turn never arrives.
      const discard = () => releaseBuffer(buf)
      signal.addEventListener('abort', discard, { once: true })
      try {
        // Only the decode needs a slot. Check identity again after waiting
        // and append to the current asset so intervening loans survive.
        await withPhoneCharLoadSlot(async () => {
          if (models.get(model.id) !== model) return
          const donor = parseCharacterAuto(buf, { name: SF_PLAYER_SKIN, source: url })
          const ready = borrowClips(model.asset, [donor], missing)
          if (ready !== model.asset) {
            model.asset = ready
            invalidateBorrowPlans()
          }
          const absent = missing.filter(key => ready.clipAliases[key] === undefined)
          if (absent.length) throw new Error(`missing after retargeting: ${absent.join(', ')}`)
        }, signal)
      } finally {
        signal.removeEventListener('abort', discard)
        discard()
      }
    } catch (e) {
      if (!stop.signal.aborted && models.get(model.id) === model) {
        model.supplementWarning = `supplementing player clips: ${e instanceof Error ? e.message : String(e)}`
      }
    } finally { model.supplement = undefined }
  }

  async function load(nameOrUrl: string, opts?: { force?: boolean }): Promise<CharacterModelInfo> {
    const { id, url } = resolveCharacterUrl(nameOrUrl)
    const force = Boolean(opts?.force) || /[?&]v=/.test(url)
    if (!force) {
      const cached = models.get(id)
      if (cached) return modelInfo(cached)
      const inflight = loading.get(id)
      if (inflight) return inflight
    }
    const fetchUrl = force && !/[?&]v=/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}` : url
    let job!: Promise<CharacterModelInfo>
    job = withPhoneCharLoadSlot(async () => {
      try {
        if (!force) {
          const cached = models.get(id)
          if (cached) return modelInfo(cached)
        }
        const res = await fetch(fetchUrl, force ? { cache: 'no-store' } : undefined)
        if (!res.ok) throw new Error(`character fetch failed (${res.status}): ${url}`)
        const buf = await res.arrayBuffer()
        const asset = parseCharacterAuto(buf, { name: id, source: url })
        const byteLength = buf.byteLength
        releaseBuffer(buf)
        return await uploadAsset(id, asset, byteLength)
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        throw e
      } finally {
        if (loading.get(id) === job) loading.delete(id)
      }
    })
    loading.set(id, job)
    return job
  }

  function sfAvatar(p: Person): string | undefined {
    // A specialist whose skin is not on this roster wears a resident's (#1097: never the voxel figure).
    if (p.sfSpecialist && specialistRoster.has(p.sfSpecialist)) return p.sfSpecialist
    // Everyone else in the city wears a resident by their number (#1059): not only those the street flags, but the
    // hangout regulars, rule actors and remote people, who were left as voxel figures.
    if (p.own || residentRoster.length === 0) return undefined
    return residentRoster[Math.floor(chance(p.seed, 1037) * residentRoster.length)]
  }

  /** Packs that lend clips to the city's people (#1059): the player's (combat, lying, driving), the courier's (phone),
   * and the first resident's (sitting). */
  function donorSlugs(): string[] {
    const out: string[] = [SF_PLAYER_SKIN]
    if (specialistRoster.has(SF_SPECIALIST_SKINS.courier)) out.push(SF_SPECIALIST_SKINS.courier)
    if (residentRoster.length) out.push(residentRoster[0])
    return out
  }
  const failedDonors = new Set<string>()

  /** Bakes at most one lent clip a frame (1 to 3 ms; a whole pack at once is 7 to 17 ms, a visible hitch). */
  function stepBorrow(): void {
    if (!residentRoster.length && !specialistRoster.size && models.size <= 1) {
      // A standalone prop or partial rig cannot play full-body donor clips.
      const bones = playerAvatarId && playerAvatarId !== SF_PLAYER_SKIN && models.get(playerAvatarId)?.asset.bones
      if (!bones || bones.hips < 0 || bones.leftFoot < 0 || bones.rightFoot < 0) return
    }
    const slugs = donorSlugs()
    const donors: CharacterAsset[] = []
    for (const slug of slugs) {
      const m = models.get(slug)
      if (m) donors.push(m.asset)
      else if (!loading.has(slug) && !failedDonors.has(slug)) void load(slug).catch(() => { failedDonors.add(slug) })
    }
    if (!donors.length) return
    let next: GpuCharacterModel | undefined
    for (const m of models.values()) {
      // The default skin borrows only while someone else is the player (it lacks `sit`, which others lend it).
      if (m.id === SF_PLAYER_SKIN && playerAvatarId === SF_PLAYER_SKIN) continue
      if (m.borrowFor !== donors.length) {
        m.borrowFor = donors.length
        m.borrowKeys = BORROWED_CLIPS.filter((k) => m.asset.clipAliases[k] === undefined &&
          (m.needsActions || !ACTION_CLIPS.includes(k)))
      }
      if (!m.borrowKeys.length) continue
      // Service the player and active combatants first, still only one bake a frame.
      if (m.id === playerAvatarId) { next = m; break }
      if (!next || (m.needsActions && !next.needsActions)) next = m
    }
    const key = next?.borrowKeys.shift()
    if (!next || key === undefined) return
    try {
      next.asset = borrowClips(next.asset, donors, [key])
    } catch (e) {
      lastError = `lending ${key} to ${next.id}: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  /**
   * The skin a person wears by name: a remote player's own (`avatar`), else their resident or specialist by number. One
   * that failed to load passes them on to the next roster skin that has not (#1097), so they are not left undrawn for good.
   */
  /** A skin that is loaded is worn, whatever an earlier attempt to load it did; one that failed or is cooling down after eviction is not. */
  function usable(slug: string): boolean {
    if (models.has(slug)) return true
    if (failedResidentLoads.has(slug)) return false
    return (evictedUntil.get(slug) ?? 0) <= frameNo
  }

  function skinFor(p: Person): string | undefined {
    if (p.avatar && usable(p.avatar)) return p.avatar
    const own = sfAvatar(p)
    if (own && usable(own)) return own
    if (!own && !p.avatar) return undefined
    // A roster skin already loaded first, so they are drawn now; else the first that may still load.
    for (const slug of residentRoster) if (models.has(slug)) return slug
    for (const slug of residentRoster) if (!failedResidentLoads.has(slug)) return slug
    return undefined
  }

  function avatarFor(p: Person): string | null {
    if (!p.avatar) {
      if (p.own) return playerAvatarId && models.has(playerAvatarId) ? playerAvatarId : null
      const assigned = npcMap.get(p.seed)
      if (assigned && models.has(assigned)) return assigned
      if (npcDefaultId && models.has(npcDefaultId)) return npcDefaultId
    }
    const skin = skinFor(p)
    return skin && models.has(skin) ? skin : null
  }

  return {
    avatarFor,
    load,
    loadBuffer,
    async setPlayerAvatar(nameOrUrl, opts) {
      if (!nameOrUrl) {
        playerAvatarId = null
        lastPlayerClip = null
        lastPlayerUpperClip = null
        return null
      }
      const { id } = resolveCharacterUrl(nameOrUrl)
      const info = await load(nameOrUrl, opts)
      playerAvatarId = id
      const m = models.get(id)
      if (m && !m.needsActions) { m.needsActions = true; m.borrowFor = 0 }
      return info
    },
    async setNpcDefaultAvatar(nameOrUrl, opts) {
      if (!nameOrUrl) {
        npcDefaultId = null
        return null
      }
      const { id } = resolveCharacterUrl(nameOrUrl)
      const info = await load(nameOrUrl, opts)
      npcDefaultId = id
      return info
    },
    setNpcAvatar(seed, avatarId) {
      if (!avatarId) npcMap.delete(seed)
      else npcMap.set(seed, avatarId)
    },
    setResidentRoster(slugs, specialists = []) {
      residentRoster = slugs
      specialistRoster = new Set(specialists)
      failedResidentLoads.clear()
      evictedUntil.clear()
    },
    setClipOverride(override) {
      clipOverride = override?.clip ? { ...override } : null
    },
    setNpcClip(seed, override) {
      if (override?.clip) npcClips.set(seed, { ...override })
      else npcClips.delete(seed)
    },
    beginFrame(anchor, seconds, tanHalf = 0.5774) {
      declined = declining
      declining = {}
      farthestDrawn = farthestDrawing; nearestLeftOut = nearestLeavingOut
      farthestDrawing = -1; nearestLeavingOut = -1
      const dt = radiusSeconds >= 0 ? Math.max(0, Math.min(0.1, seconds - radiusSeconds)) : 0
      radiusSeconds = seconds
      drawRadius = stepCrowdDrawRadius(drawRadius, wanted, wantedCount, tanHalf, dt)
      wantedCount = 0
      frameNo++
      evictIdleModels()
      stepBorrow()
      frameSeconds = seconds
      anchorScratch[0] = anchor[0]
      anchorScratch[1] = anchor[1]
      anchorScratch[2] = anchor[2]
      cached = false
      queued.length = 0
      npcQueuedCount = 0
      brace = undefined
      jointCursor = 0
      lastDrawnTris = 0
    },
    claim(p, distCells = 0) {
      if (!gpu && residentRoster.length === 0 && specialistRoster.size === 0 && !p.avatar) return 'figure'
      // Who has a character: they are drawn skinned or not at all, never as the voxel figure (#1097).
      // (By what they were given, not by what has loaded: someone whose every skin failed stays undrawn, not voxel.)
      const wears = Boolean(p.own && !p.avatar ? playerAvatarId : p.avatar || npcMap.has(p.seed) || npcDefaultId || sfAvatar(p))
      const decline = (why: string): CharacterPlacement => {
        if (!wears) return 'figure'
        declining[why] = (declining[why] ?? 0) + 1
        return 'hidden'
      }
      const why = skinnedDeclineReason(p)
      // An open canopy is drawn by `figure()` with its body: a falling body with no canopy drawn would read as a fall.
      if (why) {
        decline(why)
        return 'figure'
      }
      if (!p.own) {
        // Only someone with a skin that is loaded or may still load asks for a place in the budget, chosen as `avatarFor`
        // chooses (an explicit `avatar` passes over the NPC assignment and default): one whose every skin failed is left
        // out (`wears`) without pulling the radius in on those who can be drawn.
        if (wears && wantedCount < wanted.length && (!p.avatar && (npcMap.has(p.seed) || npcDefaultId) || skinFor(p))) wanted[wantedCount++] = distCells
        const leftOut = distCells >= drawRadius ? 'far' : (npcQueuedCount >= MAX_NPC_SLOTS || queued.length >= MAX_CHAR_INSTANCES) ? 'slots' : null
        if (leftOut) {
          if (wears && (nearestLeavingOut < 0 || distCells < nearestLeavingOut)) nearestLeavingOut = distCells
          return decline(leftOut)
        }
      } else if (queued.length >= MAX_CHAR_INSTANCES) {
        return decline('slots')
      }
      const id = avatarFor(p)
      if (!id) {
        // A remote player's character (presence.ts sets `avatar`) or a resident's skin loads the first time it is wanted.
        const want = p.own ? undefined : skinFor(p)
        if (want && loading.size === 0 && !failedResidentLoads.has(want)) {
          void load(want).catch(() => { failedResidentLoads.add(want) })
        }
        return decline('loading')
      }
      if (!gpu) return decline('loading')
      const model = models.get(id)
      if (!model) return decline('loading')
      model.lastUsedFrame = frameNo
      if (p.weaponAnim && !model.needsActions) { model.needsActions = true; model.borrowFor = 0 }
      if (p.ragdollPose?.limbs?.length && !ragdollRigFor(model.asset)) return decline('ragdoll-rig')
      if (!p.own) {
        const clips = model.asset.clipAliases
        if (p.inCar && clips.drive === undefined) return decline('clip-drive')
        if (p.move?.move === NAMED.sit && clips.sit === undefined) return decline('clip-sit')
        // A rig that can never wear the phone clip stays skinned, standing idle; one still waiting for it does not.
        if (((p.reading ?? 0) > 0.05 || (p.filming ?? 0) > 0.05) && clips.phoneRead === undefined && canBorrow(model.asset, 'phoneRead')) return decline('clip-phone')
        // A displaced driver without the prone take can still show the
        // available hit or idle clip until the recovery finishes.
        if ((p.down ?? 0) > 0.35 && p.struck?.pronePhase === undefined && clips.getUpProne === undefined && clips.fall === undefined) return decline('clip-down')
      }
      let inst = animInstances.get(p.seed)
      // The pack was lent more clips: same skeleton, so keep playing where it was.
      if (inst && inst.asset !== model.asset && inst.asset.nodes === model.asset.nodes) inst.asset = model.asset
      if (!inst || inst.asset !== model.asset) {
        inst = createAnimInstance(model.asset, crowdVariety(p.seed, id, p.own))
        animInstances.set(p.seed, inst)
      } else if (inst.seenFrame !== frameNo - 1) {
        // Back after a gap (out of view, out of reach, left out of the budget): start clean rather than blend from,
        // or draw motion vectors against, a pose from seconds ago.
        inst.hasPrevPose = false
        inst.hasOut = false
        inst.lastFullSeconds = -1
        inst.snapElapsed = inst.snapDuration
        inst.modelBlendElapsed = inst.modelBlendDuration
      }
      const jCount = Math.max(1, model.asset.jointNodes.length)
      if (jointCursor + jCount > MAX_CHAR_INSTANCES * MAX_SKIN_JOINTS) return decline('joints')
      ensureJointCapacity(gpu, jointCursor + jCount)

      const lod = selectCharacterLod(distCells, inst.lodTier, Boolean(p.own))
      inst.lodTier = lod
      const activeOverride = p.own ? clipOverride : npcClips.get(p.seed) ?? null
      const needsFullEval =
        lod === 0 ||
        !inst.hasPrevPose ||
        activeOverride !== null ||
        inst.ragdollOn ||
        Boolean(p.inCar) !== inst.wasInCar ||
        hasPendingTeleport(inst, p) ||
        Boolean(p.ragdollPose?.limbs?.length || p.carEntry || p.vaulting || p.gettingUp || p.struck || (p.down ?? 0) > 0.05) ||
        Boolean(p.weaponAnim && p.weaponAnim.fireAge >= 0 && p.weaponAnim.fireAge < 0.75) ||
        inst.inertializer.active ||
        inst.inertializer.pending ||
        inst.modelBlendElapsed < inst.modelBlendDuration ||
        inst.upperBlendElapsed < inst.upperBlendDuration ||
        (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) ||
        (lod === 1 && hasGroundChangedForLod(inst, p)) ||
        (lod === 1 ? ((frameNo + p.seed) & 1) === 0 : ((frameNo + p.seed) & 3) === 0)

      const pose = needsFullEval
        ? stepCharacterAnim(inst, p, anchorScratch, frameSeconds, activeOverride, lod)
        : stepCharacterRootOnly(inst, p, anchorScratch, frameSeconds)
      inst.seenFrame = frameNo

      const slot = queued.length
      const io = slot * INSTANCE_FLOATS
      instanceData.set(inst.model, io)
      instanceData.set(inst.prevModel, io + 16)
      instanceDataU32[io + 32] = jointCursor
      instanceDataU32[io + 33] = jCount
      instanceData[io + 34] = (p.ragdollPose?.feetPos[1] ?? p.at[1]) - anchorScratch[1]
      instanceData[io + 35] = model.hasAo ? 1 : 0
      // Fully drawn inside the band, dithered out across it: the player is never faded.
      instanceData[io + 36] = p.own ? 1 : Math.max(0, Math.min(1, (drawRadius - distCells) / (FADE_BAND * drawRadius)))
      // Preserve chosen player skins and recognisable work uniforms. Use
      // identity rather than draw order, including when crowd slots change.
      const vary = !p.own && !p.avatar && !p.sfSpecialist && !model.asset.name.startsWith('npc-s')
      instanceData[io + 37] = vary ? (chance(p.seed, 1565) - 0.5) * 0.88 : 0
      instanceData[io + 38] = vary ? chance(p.seed, 1566) : 0
      // Street pedestrians carry the result of their overhead awning probe.
      const sheltered = (p as Person & { sheltered?: boolean }).sheltered
      instanceData[io + 39] = p.umbrella || p.inCar || sheltered ? 0 : 1
      if (!p.own && distCells > farthestDrawing) farthestDrawing = distCells

      if (p.own && p.carEntry?.brace && !clipOverride) {
        brace = { player: inst, driver: p.carEntry.brace.seed, offset: jointCursor * 16, weight: p.carEntry.brace.weight }
      }
      currJointData.set(inst.currJoints, jointCursor * 16)
      prevJointData.set(inst.prevJoints, jointCursor * 16)
      jointCursor += jCount

      queued.push({ vertexBase: 0, model, slot, seed: p.seed, own: Boolean(p.own), lod, pose })
      if (!p.own) npcQueuedCount++
      lastDrawnTris += lod >= 2 && model.lodIndexBuf ? model.lodTriangleCount : model.asset.triangleCount
      if (p.own) {
        lastPlayerClip = pose.activeClipName
        lastPlayerUpperClip = pose.upperClipName
        lastPlayerTime = pose.activeTime
      }
      return 'skinned'
    },
    prepare(to, view, temporal) {
      if (!gpu || queued.length === 0) return false
      // claim() can see the members of a pair in either order. Only bind
      // to this frame's driver, never a pose left over from a previous draw.
      if (brace) {
        const driver = animInstances.get(brace.driver)
        if (driver?.seenFrame === frameNo && driver !== brace.player) {
          braceDriverArm(brace.player, driver, brace.weight)
          currJointData.set(brace.player.currJoints, brace.offset)
        }
        brace = undefined
      }
      // Evict stale animation instances not seen recently
      if (animInstances.size > MAX_CHAR_INSTANCES * 2) {
        for (const [seed, ai] of animInstances) {
          if (ai.seenFrame < frameNo - 60) animInstances.delete(seed)
        }
      }
      const aspect = to.size[0] / Math.max(1, to.size[1])
      localEyeScratch[0] = view.eye[0] - anchorScratch[0]
      localEyeScratch[1] = view.eye[1] - anchorScratch[1]
      localEyeScratch[2] = view.eye[2] - anchorScratch[2]
      camWrap.forward = view.forward
      camWrap.right = view.right
      camWrap.up = view.up
      camWrap.tanHalf = view.tanHalf
      const vp = viewProjection(camWrap, aspect, NEAR, FAR)

      const prevView = temporal?.prevView ?? null
      const hasPrev = prevView !== null
      let prevVp: Float32Array
      if (hasPrev && prevView) {
        prevEyeScratch[0] = prevView.eye[0] - anchorScratch[0]
        prevEyeScratch[1] = prevView.eye[1] - anchorScratch[1]
        prevEyeScratch[2] = prevView.eye[2] - anchorScratch[2]
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        prevVp = viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR)
      } else {
        prevVp = vp
      }

      const wrap = (v: number, by: number) => ((v % by) + by) % by
      const town = isTownEye(view.eye[0], view.eye[2])

      frameUniformData.set(vp, 0)
      frameUniformData.set(prevVp, 16)
      frameUniformData[32] = localEyeScratch[0]
      frameUniformData[33] = localEyeScratch[1]
      frameUniformData[34] = localEyeScratch[2]
      frameUniformData[35] = hasPrev ? 1 : 0
      frameUniformData[36] = temporal?.ndcJitter[0] ?? 0
      frameUniformData[37] = temporal?.ndcJitter[1] ?? 0
      frameUniformData[38] = to.size[0]
      frameUniformData[39] = to.size[1]
      frameUniformData[40] = wrap(anchorScratch[0], 1280)
      frameUniformData[41] = wrap(anchorScratch[2], 800)
      frameUniformData[42] = town ? 1 : 0
      frameUniformData[43] = DEBUG_AO ? 1 : 0
      frameUniformData[44] = anchorScratch[0]
      frameUniformData[45] = anchorScratch[1]
      frameUniformData[46] = anchorScratch[2]
      // Off until this frame's cascades are drawn: `setDynamicShadowLive` turns it on after `shadows.render`.
      frameUniformData[FRAME_DYN_ON] = 0
      // Off until this frame's probes are traced: `recordGiProbe` turns it on after the march's GI inject.
      frameUniformData[FRAME_GI_ON] = 0
      frameUniformData[FRAME_GI_ON + 1] = CHAR_GI_GAIN
      const pbrLodNow = pbrLodOverride ?? (DEVICE === 'phone' || march.fastShade ? 'low' : 'high')
      frameUniformData[FRAME_GI_ON + 2] = pbrLodNow === 'low' ? 1 : pbrLodNow === 'med' ? 0.5 : 0
      giProbedCount = 0

      device.queue.writeBuffer(gpu.frameUniform, 0, frameUniformData)
      device.queue.writeBuffer(gpu.instanceBuf, 0, instanceData, 0, queued.length * INSTANCE_FLOATS)
      if (jointCursor > 0) {
        device.queue.writeBuffer(gpu.currJointsBuf, 0, currJointData, 0, jointCursor * 16)
        device.queue.writeBuffer(gpu.prevJointsBuf, 0, prevJointData, 0, jointCursor * 16)
      }

      preparedFormat = to.format
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      preparedPanes = march.panes(to.allocSize ?? to.size)
      return true
    },
    record(pass) {
      if (!gpu || !queued.length || !preparedFormat || !preparedPanes) return
      const kind = preparedWriteVel ? 'vel' : 'lit'
      pass.setBindGroup(0, gpu.group0)
      pass.setBindGroup(1, worldGroupFor(gpu, preparedPanes))
      let lastPipe: GPURenderPipeline | null = null
      let lastModel: GpuCharacterModel | null = null
      let lastIndexBuf: GPUBuffer | null = null
      for (let i = 0; i < queued.length; i++) {
        const q = queued[i]
        const m = q.model
        const useLod = q.lod >= 2 && m.lodIndexBuf !== null && m.lodPrimitives !== null
        const idxBuf = useLod ? m.lodIndexBuf! : m.indexBuf
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          if (!cached) pass.setVertexBuffer(1, m.skinBuf)
          pass.setVertexBuffer(2, m.aoBuf)
          lastModel = m
        }
        if (cached) pass.setVertexBuffer(1, cache!.buffer, q.vertexBase * 48)
        if (idxBuf !== lastIndexBuf) {
          pass.setIndexBuffer(idxBuf, 'uint32')
          lastIndexBuf = idxBuf
        }
        const prims = useLod ? m.lodPrimitives! : m.asset.primitives
        for (let pi = 0; pi < prims.length; pi++) {
          const prim = prims[pi]
          const mat = m.materials[prim.materialIndex] ?? m.materials[0]
          const pipe = pipelineFor(gpu, kind, preparedFormat, mat.doubleSided)
          if (pipe !== lastPipe) {
            pass.setPipeline(pipe)
            lastPipe = pipe
          }
          pass.setBindGroup(2, mat.group)
          pass.drawIndexed(prim.indexCount, 1, prim.firstIndex, 0, q.slot)
        }
      }
    },
    recordAux(pass) {
      if (!gpu || !queued.length || !preparedPanes) return
      pass.setBindGroup(0, gpu.group0)
      pass.setBindGroup(1, worldGroupFor(gpu, preparedPanes))
      let lastPipe: GPURenderPipeline | null = null
      let lastModel: GpuCharacterModel | null = null
      let lastIndexBuf: GPUBuffer | null = null
      for (let i = 0; i < queued.length; i++) {
        const q = queued[i]
        const m = q.model
        const useLod = q.lod >= 2 && m.lodIndexBuf !== null && m.lodPrimitives !== null
        const idxBuf = useLod ? m.lodIndexBuf! : m.indexBuf
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          if (!cached) pass.setVertexBuffer(1, m.skinBuf)
          pass.setVertexBuffer(2, m.aoBuf)
          lastModel = m
        }
        if (cached) pass.setVertexBuffer(1, cache!.buffer, q.vertexBase * 48)
        if (idxBuf !== lastIndexBuf) {
          pass.setIndexBuffer(idxBuf, 'uint32')
          lastIndexBuf = idxBuf
        }
        const prims = useLod ? m.lodPrimitives! : m.asset.primitives
        for (let pi = 0; pi < prims.length; pi++) {
          const prim = prims[pi]
          const mat = m.materials[prim.materialIndex] ?? m.materials[0]
          const pipe = pipelineFor(gpu, 'aux', VIS_NORMAL_FORMAT, mat.doubleSided)
          if (pipe !== lastPipe) {
            pass.setPipeline(pipe)
            lastPipe = pipe
          }
          pass.setBindGroup(2, mat.group)
          pass.drawIndexed(prim.indexCount, 1, prim.firstIndex, 0, q.slot)
        }
      }
    },
    animOf(seed) {
      return animInstances.get(seed)
    },
    castsOwnShadows,
    castShadows(shadows) {
      shadowCasterCount = 0
      if (!castsOwnShadows || !gpu || !queued.length || !preparedFormat) return false
      const st = shadows.stats()
      const [sx, sy, sz] = st.sunDir
      // The light basis `dynamic-shadows.ts` builds (u across, v up the map), to place each body in each cascade.
      const across = Math.hypot(sz, sx)
      const ux = across > 1e-4 ? sz / across : 1, uz = across > 1e-4 ? -sx / across : 0
      const vx = sy * uz, vy = sz * ux - sx * uz, vz = -sy * ux
      for (let c = 0; c < 2; c++) {
        const o = st.snappedOrigins[c]
        shadowSelData[0] = anchorScratch[0] - o[0]
        shadowSelData[1] = anchorScratch[1] - o[1]
        shadowSelData[2] = anchorScratch[2] - o[2]
        shadowSelData[3] = c
        device.queue.writeBuffer(gpu.shadowSel[c], 0, shadowSelData)
      }
      basisU[0] = ux; basisU[2] = uz
      basisV[0] = vx; basisV[1] = vy; basisV[2] = vz
      const o0 = st.snappedOrigins[0], o1 = st.snappedOrigins[1]
      for (let i = 0; i < queued.length; i++) {
        const io = queued[i].slot * INSTANCE_FLOATS
        const fx = anchorScratch[0] + instanceData[io + 12], fy = anchorScratch[1] + instanceData[io + 13], fz = anchorScratch[2] + instanceData[io + 14]
        feet0[0] = fx - o0[0]; feet0[1] = fy - o0[1]; feet0[2] = fz - o0[2]
        feet1[0] = fx - o1[0]; feet1[1] = fy - o1[1]; feet1[2] = fz - o1[2]
        // A body more than half faded out (#1097) or in far LOD 2 (#1497) casts no dynamic sun shadow.
        const mask =
          queued[i].lod >= 2 || instanceData[io + 36] < 0.5
            ? 0
            : shadowCascadeMask(feet0, feet1, basisU, basisV, st.cascadeRadii, st.cascade0Alone)
        shadowCascades[i] = mask
        if (mask) shadowCasterCount++
      }
      if (shadowCasterCount) shadowGroupsFor(gpu, shadows)
      return shadowCasterCount > 0
    },
    recordShadow(pass, cascade) {
      if (!gpu || !shadowCasterCount || !shadowGroupCache) return
      const bit = cascade === 0 ? 1 : 2
      pass.setPipeline(gpu.shadowPipeline)
      pass.setBindGroup(0, gpu.group0)
      pass.setBindGroup(1, shadowGroupCache.groups[cascade])
      let lastModel: GpuCharacterModel | null = null
      for (let i = 0; i < queued.length; i++) {
        if (!(shadowCascades[i] & bit)) continue
        const q = queued[i]
        const m = q.model
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          pass.setVertexBuffer(1, m.skinBuf)
          pass.setIndexBuffer(m.indexBuf, 'uint32')
          lastModel = m
        }
        for (let pi = 0; pi < m.asset.primitives.length; pi++) {
          const prim = m.asset.primitives[pi]
          // The depth-only pass has no alpha test, so a cut-out or see-through primitive (hair cards, lace) would
          // cast its whole quad; it casts nothing instead. Every shipped pack is opaque.
          if ((m.asset.materials[prim.materialIndex] ?? m.asset.materials[0])?.alphaMode !== 'OPAQUE') continue
          pass.drawIndexed(prim.indexCount, 1, prim.firstIndex, 0, q.slot)
        }
      }
    },
    setDynamicShadowLive(live) {
      if (!gpu || !queued.length) return
      // With `?charShadows=0` the map holds each skinned person's box, which would shadow the body inside it.
      frameUniformData[FRAME_DYN_ON] = live && castsOwnShadows ? 1 : 0
      device.queue.writeBuffer(gpu.frameUniform, FRAME_DYN_ON * 4, frameUniformData, FRAME_DYN_ON, 1)
    },
    recordGiProbe(encoder, gi) {
      if (!gpu || !queued.length || !preparedFormat) return
      const g = gpu
      if (skinPipeline && queued.length >= 32 && !march.fastShade) recordSkinning(encoder, g, skinPipeline)
      let live = false
      if (gi && giProbesOn) {
        if (!giProbe && !giProbeBuilding) void buildGiProbe(g)
        if (giProbe) {
          const views = gi.cascadeViews
          if (giCascadeGroups?.pass !== gi) giCascadeGroups = { pass: gi, byViews: new Map() }
          let group1 = giCascadeGroups.byViews.get(views[0])
          if (!group1) {
            group1 = device.createBindGroup({
              label: 'char-gi-probe-bg1',
              layout: giProbe.bgl1,
              entries: [
                { binding: 0, resource: views[0] },
                { binding: 1, resource: views[1] },
                { binding: 2, resource: views[2] },
                { binding: 3, resource: gi.cascadeSampler },
                { binding: 4, resource: { buffer: gi.specularParams } },
              ],
            })
            giCascadeGroups.byViews.set(views[0], group1)
          }
          giProbeUniformF32[0] = anchorScratch[0]
          giProbeUniformF32[1] = anchorScratch[1]
          giProbeUniformF32[2] = anchorScratch[2]
          giProbeUniformU32[3] = queued.length
          device.queue.writeBuffer(giProbe.uniform, 0, giProbeUniformRaw)
          const pass = encoder.beginComputePass({ label: 'char-gi-probe' })
          pass.setPipeline(giProbe.pipeline)
          pass.setBindGroup(0, giProbe.group0)
          pass.setBindGroup(1, group1)
          pass.dispatchWorkgroups(Math.ceil((queued.length * GI_PROBE_FACES) / 64))
          pass.end()
          live = true
          giProbedCount = queued.length
        }
      }
      frameUniformData[FRAME_GI_ON] = live ? 1 : 0
      device.queue.writeBuffer(g.frameUniform, FRAME_GI_ON * 4, frameUniformData, FRAME_GI_ON, 1)
    },
    setPbrLod(lod) { pbrLodOverride = lod },
    stats() {
      return {
        loadedModels: [...models.values()].map(modelInfo),
        playerAvatar: playerAvatarId,
        npcDefaultAvatar: npcDefaultId,
        npcAssignments: npcMap.size,
        drawnInstances: queued.length,
        drawnTriangles: lastDrawnTris,
        shadowCasters: shadowCasterCount,
        giProbed: giProbedCount,
        activePlayerClip: lastPlayerClip,
        activePlayerUpperClip: lastPlayerUpperClip,
        activePlayerTime: +lastPlayerTime.toFixed(3),
        override: clipOverride,
        lastError: lastError ?? models.get(SF_PLAYER_SKIN)?.supplementWarning ?? null,
        declined: { ...declined },
        drawRadius,
        farthestDrawn,
        nearestLeftOut,
      }
    },
    unload(id) {
      if (id !== undefined) {
        const m = models.get(id)
        if (!m) return
        destroyModel(m)
        models.delete(id)
        if (playerAvatarId === id) playerAvatarId = null
        if (npcDefaultId === id) npcDefaultId = null
        for (const [seed, aid] of npcMap) if (aid === id) npcMap.delete(seed)
        for (const [seed, ai] of animInstances) if (ai.asset === m.asset) animInstances.delete(seed)
      } else {
        for (const m of models.values()) destroyModel(m)
        models.clear()
        animInstances.clear()
        npcMap.clear()
        evictedUntil.clear()
        playerAvatarId = null
        npcDefaultId = null
      }
    },
    destroy() {
      for (const m of models.values()) destroyModel(m)
      models.clear()
      loading.clear()
      animInstances.clear()
      npcMap.clear()
      npcClips.clear()
      evictedUntil.clear()
      playerAvatarId = null
      npcDefaultId = null
      worldGroupCache = null
      shadowGroupCache = null
      giCascadeGroups = null
      if (giProbe) {
        giProbe.uniform.destroy()
        giProbe = null
      }
      cache?.buffer.destroy()
      cache = undefined
      skinPipeline = undefined
      if (gpu) {
        gpu.skinTable.destroy()
        gpu.whiteTex.destroy()
        gpu.flatNormalTex.destroy()
        gpu.frameUniform.destroy()
        gpu.shadowSel[0].destroy()
        gpu.shadowSel[1].destroy()
        gpu.instanceBuf.destroy()
        gpu.currJointsBuf.destroy()
        gpu.prevJointsBuf.destroy()
        gpu.giProbeBuf.destroy()
        gpu.pipelines.clear()
        gpu = null
      }
      gpuInitPromise = null
    },
  }
}
