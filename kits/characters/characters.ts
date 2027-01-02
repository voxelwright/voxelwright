// WebGPU Skinned Animated Character Renderer (`CHR1` + direct `.glb`), built for both player characters and NPCs.
//
// Zero-cost when unused: allocates no GPU buffers, textures, or pipelines until a character model is loaded.
// Renders up to `MAX_CHAR_INSTANCES` (96) concurrent skinned characters in the shared TBDR overlay pass using
// Voxelwright's exact world lighting (`march.ts` `SUNLIT` & `LIGHT`, `lights.ts` `evalLocalLights`, the voxel GI's
// radiance cache through a per-body ambient probe (`recordGiProbe`, #1066), `people.ts` night visibility fill where GI
// is off, behind-glass `panes` attenuation), per-vertex skeletal TAA velocity (`prevJoints` + `prevModel`), and TSR
// albedo demodulation (`recordAux`).
import { DEPTH, FAR, NEAR, shader, viewProjection, type Offscreen } from '../../engine/probe/gpu.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT, type Marcher, type OverlayTemporal, type View } from '../../engine/page/march.ts'
import {
  CHR_STATIC_FLOATS,
  DEFAULT_CHARACTER_HEIGHT_CELLS,
  MAX_SKIN_JOINTS,
  parseCharacterAuto,
  type CanonicalClipKey,
  type CharacterAsset,
  type CharacterMaterial,
  type CharacterPrimitive,
} from '../../engine/page/character-format.ts'
import {
  braceDriverArm,
  cacheSupportSkin,
  createAnimInstance,
  crowdVariety,
  drawnBodyOf,
  drawnJointsOf,
  hasGroundChangedForLod,
  hasPendingTeleport,
  stepCharacterAnim,
  stepCharacterRootOnly,
  type CharacterAnimInstance,
  type CharacterClipOverride,
  type CharacterPoseResult,
} from './character-anim.ts'
import { ghostPhase, IN_CAR } from '../../engine/page/ghost-look.ts'
import { isTownEye, type Person } from '../../engine/page/people.ts'
import type { DynamicShadows } from '../../engine/page/dynamic-shadows.ts'
import { type VoxelGIPass } from '../../engine/page/gi.ts'
import { frameTurns } from '../../engine/page/turns.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { learnEmotes, type Emote } from '../../engine/page/emotes.ts'
import { learnClips } from '../../engine/page/moves.ts'
import { chance } from '../../engine/page/residents.ts'
import { SF_PLAYER_SKIN, sfDonorSkins, SF_SPECIALIST_SKINS, type SfSpecialistSkin } from '../../engine/page/sf-resident-roster.ts'
import { followerRig, poseFollowers, type FollowerRig } from '../../engine/page/character-followers.ts'
import { legsOf } from './character-legs.ts'
import { ACTION_CLIPS, askClip, BORROWED_CLIPS, borrowClips, canBorrow, clipAsks, donorsChanged, handsInSkin, MIRRORED_CLIPS, stepLoans, type ClipAsks } from './character-borrow.ts'
import { ragdollRigFor } from './character-ragdoll.ts'
import { DEVICE } from '../../engine/page/bay.ts'
import { CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START, OWN_NEAR_FADE } from '../../engine/page/husk-materials.ts'
import { eyeCentres, skinLut } from '../../engine/page/character-lighting.ts'
import { mulMat4Into } from './character-ik.ts'
import { limbFormOf, writeLimbs, type LimbForm } from './character-limbs.ts'
import { takesOf } from './character-takes.ts'
import { sampleShoeContacts } from './shoe-contacts.ts'
import { motionWear } from './motion-wear.ts'
import { nearBoxesOf, pictureCorner, stepNearEye } from './near-eye.ts'
import { releaseBuffer } from '../../engine/page/wasm.ts'
import { getTextureCompressor } from '../../engine/page/tex-compress.ts'
import { mipPicture, type MipPicture } from '../../engine/page/mip-pictures.ts'
import { createComputePipelineAsync, createRenderPipeline, createRenderPipelineAsync } from '../../engine/page/pipeline-registry.ts'
import { GI_PROBE_FACES, CHAR_SHADOW_WGSL, CHAR_GI_PROBE_WGSL, CHAR_COMPUTE_WGSL, CHAR_WGSL } from './characters-wgsl.ts'
export { GI_PROBE_CONE_TAN, GI_PROBE_HEIGHT, GI_PROBE_FACES, CHAR_SHADOW_WGSL, CHAR_GI_PROBE_WGSL, CHAR_COMPUTE_WGSL, CHAR_WGSL } from './characters-wgsl.ts'

/** Maximum decoded character texture dimension on phones (512 px = 2.8 MB RGBA8+mips vs 11.2 MB at 1024 px, #544). */
export const PHONE_MAX_CHAR_TEX = 512
/** Uncompressed GPU buffer+texture budget (bytes) for cached phone character models, keeping total character VRAM <= 35 MB even with a pinned animated backup (#544, #3286). */
const PHONE_MAX_CHAR_VRAM_BYTES = 32 * 1024 * 1024
/** Frames a character model must be un-drawn before idle LRU eviction on phone (~1 s at 60 fps). */
const IDLE_EVICT_FRAMES = 60
/** Frames an evicted resident skin waits before reloading, avoiding boundary reload/evict thrash (#544). */
const EVICT_COOLDOWN_FRAMES = 300
/** Frames a body someone at a page chose (`Person.avatar`) is kept after they were last in sight (~20 s): looking back at a friend finds them in it (#2447). */
const CHOSEN_KEPT_FRAMES = 1200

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
/** Floats per `CharInstance` in the GPU storage buffer (model 16 + prevModel 16 + meta 4 + fade 4 + ghost 4 = 44 floats = 176 bytes). */
const INSTANCE_FLOATS = 44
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
/** Floats per MatU (12 material + 16 bind transform + 4 eye landmarks + 4 of map flags). */
const MAT_UNIFORM_FLOATS = 36

interface GpuMaterial {
  readonly uniform: GPUBuffer
  readonly group: GPUBindGroup
  readonly doubleSided: boolean
}

/** One index list over a model's vertices, and what it draws. */
interface MeshLevel {
  readonly buf: GPUBuffer
  readonly primitives: readonly CharacterPrimitive[]
  readonly triangleCount: number
}

/** The mesh a body is drawn with at a tier: the pack's own levels, or the one built at load, or the full mesh. */
function meshAt(m: GpuCharacterModel, lod: CharacterLodTier): MeshLevel {
  if (lod > 0 && m.levels.length) return m.levels[Math.min(lod, m.levels.length) - 1]
  if (lod >= 2 && m.lodIndexBuf && m.lodPrimitives) return { buf: m.lodIndexBuf, primitives: m.lodPrimitives, triangleCount: m.lodTriangleCount }
  return { buf: m.indexBuf, primitives: m.asset.primitives, triangleCount: m.asset.triangleCount }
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
  /** Clips people on this rig were told to play by name and it lacks (#1968). */
  readonly asks: ClipAsks
  supplement?: AbortController
  supplementWarning?: string
  readonly staticBuf: GPUBuffer
  readonly skinBuf: GPUBuffer
  readonly indexBuf: GPUBuffer
  /** Optional reduced-triangle LOD 2 index buffer sharing `staticBuf`/`skinBuf`/`aoBuf` (#1497). */
  lodIndexBuf: GPUBuffer | null
  lodPrimitives: readonly CharacterPrimitive[] | null
  lodTriangleCount: number
  /** A pack's own lighter levels, nearest first (#2498): drawn at tiers 1 and 2 and into the sun's shadow. Empty on packs without. */
  readonly levels: readonly MeshLevel[]
  /** The pack says what each vertex is made of (#2498), so its surfaces answer for the sun themselves (`selfLit`): the body as rods. */
  readonly limbs: LimbForm | null
  readonly selfLit: boolean
  /** How the pack's extra finger joints follow the shared rig's (#2498). */
  readonly followers: FollowerRig | null
  /** Baked ambient occlusion (x, 255 if absent) and material masks, `unorm8x4` per vertex. */
  readonly aoBuf: GPUBuffer
  readonly textures: GPUTexture[]
  readonly materials: GpuMaterial[]
  readonly uploadMs: number
  readonly bytes: number
  readonly gpuBytes: number
}

interface QueuedDraw {
  vertexBase: number
  readonly model: GpuCharacterModel
  readonly slot: number
  readonly seed: number
  readonly own: boolean
  readonly lod: CharacterLodTier
  readonly pose: CharacterPoseResult
  /** How far they are from the eye, for the order ghosts are drawn in (cells). */
  readonly far: number
  /** Inside an enclosed car with its doors shut, at any distance, or settling into its seat. Someone on an open one is not. */
  readonly hidden: boolean
}

const NO_TAKES = {}
import {
  CHAR_FETCH_MAX_TOTAL_MS,
  CHAR_FETCH_STALL_TIMEOUT_MS,
  DEFAULT_CHAR_FETCH_TIMEOUT_MS,
  PHONE_MAX_CHAR_MODELS,
  SELF_LIT_FLOATS,
  type CharacterLoadOptions,
  type CharacterModelInfo,
  type CharacterRendererStats,
  type CharacterPlacement,
  type CharacterRenderer as Renderer,
} from '../../engine/page/character-renderer.ts'
export { CHAR_FETCH_MAX_TOTAL_MS, CHAR_FETCH_STALL_TIMEOUT_MS, DEFAULT_CHAR_FETCH_TIMEOUT_MS, PHONE_MAX_CHAR_MODELS }
export type { CharacterModelInfo, CharacterRendererStats, CharacterPlacement }
export interface CharacterRenderer extends Renderer {
  animOf(seed: number): Readonly<CharacterAnimInstance> | undefined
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

interface CharBase {
  readonly bgl0: GPUBindGroupLayout
  readonly bgl1: GPUBindGroupLayout
  readonly bgl2: GPUBindGroupLayout
  readonly layout: GPUPipelineLayout
  readonly module: GPUShaderModule
}

/**
 * The layouts and shader module every character pipeline is made against, once a device (#1878). Both the kit's first
 * draw and `warmCharacterPipelines` use them, so a pipeline warmed behind the loader is the one the kit draws with.
 */
const charBaseMemo = new WeakMap<GPUDevice, Promise<CharBase>>()
const charBaseResolved = new WeakMap<GPUDevice, CharBase>()

function charBaseFor(device: GPUDevice): Promise<CharBase> {
  let made = charBaseMemo.get(device)
  if (!made) {
    const building = buildCharBase(device).then((base) => {
      charBaseResolved.set(device, base)
      return base
    })
    made = building
    charBaseMemo.set(device, building)
    // A failed build is forgotten so the next caller can try again.
    building.catch(() => { if (charBaseMemo.get(device) === building) charBaseMemo.delete(device) })
  }
  return made
}

async function buildCharBase(device: GPUDevice): Promise<CharBase> {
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
  return { bgl0, bgl1, bgl2, layout, module }
}

/** Character pipelines made so far on a device, keyed `[cache:]kind:format:doubleSided`; they outlive any one kit. */
const charPipelineMemo = new WeakMap<GPUDevice, Map<string, GPURenderPipeline>>()

function charPipelinesFor(device: GPUDevice): Map<string, GPURenderPipeline> {
  let map = charPipelineMemo.get(device)
  if (!map) { map = new Map(); charPipelineMemo.set(device, map) }
  return map
}

/** How a body is drawn: `under` and `ghost` are the two draws of one in passive mode (ghost-look.ts), with a velocity target or without. */
type CharKind = 'lit' | 'vel' | 'aux' | 'under-lit' | 'under-vel' | 'ghost-lit' | 'ghost-vel'
const charPipelineKey = (kind: CharKind, fmt: GPUTextureFormat, doubleSided: boolean, cached: boolean) =>
  `${cached ? 'cache:' : ''}${kind}:${fmt}:${doubleSided ? 1 : 0}`

function charPipelineDescriptor(
  base: Pick<CharBase, 'layout' | 'module'>,
  kind: CharKind,
  fmt: GPUTextureFormat,
  doubleSided: boolean,
  cached: boolean,
): GPURenderPipelineDescriptor {
  const vertex: GPUVertexState = {
    module: base.module,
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
  const under = kind.startsWith('under'), ghost = kind.startsWith('ghost')
  const colour: GPUColorTargetState = under ? { format: fmt, writeMask: 0 } : ghost ? { format: fmt, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } } : { format: fmt }
  const targets: GPUColorTargetState[] =
    kind === 'aux'
      ? [{ format: VIS_NORMAL_FORMAT }]
      : under || ghost
        ? kind.endsWith('vel') ? [colour, { format: VELOCITY_FORMAT, ...(under ? { writeMask: 0 } : {}) }] : [colour]
      : kind === 'vel'
        ? [{ format: fmt }, { format: VELOCITY_FORMAT }]
        : [{ format: fmt }]
  return {
    label: `char-${charPipelineKey(kind, fmt, doubleSided, cached)}`,
    layout: base.layout,
    vertex,
    fragment: {
      module: base.module,
      entryPoint: under ? 'fs_under' : kind === 'ghost-vel' ? 'fs_ghost_vel' : ghost ? 'fs_ghost' : kind === 'aux' ? 'fs_aux' : kind === 'vel' ? 'fs_vel' : 'fs',
      targets,
    },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: doubleSided ? 'none' : 'back' },
    depthStencil: { format: DEPTH, depthWriteEnabled: kind !== 'aux' && !ghost, depthCompare: kind === 'aux' || ghost ? 'greater-equal' : 'greater' },
  }
}

/**
 * Compiles the character GI ambient-probe compute pipeline (`char-gi-probe`) and its bind-group layouts once per
 * device (#2017). Warmed behind the loader for GI-capable sessions and reused by `recordGiProbe` so the first visible
 * character triggers zero late compiles.
 */
interface CharGiProbeBase {
  readonly bgl0: GPUBindGroupLayout
  readonly bgl1: GPUBindGroupLayout
  readonly pipeline: GPUComputePipeline
}

const charGiProbeMemo = new WeakMap<GPUDevice, Promise<CharGiProbeBase>>()
const charGiProbeResolved = new WeakMap<GPUDevice, CharGiProbeBase>()

function charGiProbeFor(device: GPUDevice): Promise<CharGiProbeBase> {
  let made = charGiProbeMemo.get(device)
  if (!made) {
    const building = buildCharGiProbeBase(device).then((base) => {
      charGiProbeResolved.set(device, base)
      return base
    })
    made = building
    charGiProbeMemo.set(device, building)
    // A failed build is forgotten so the next caller can try again.
    building.catch(() => { if (charGiProbeMemo.get(device) === building) charGiProbeMemo.delete(device) })
  }
  return made
}

async function buildCharGiProbeBase(device: GPUDevice): Promise<CharGiProbeBase> {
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
  return { bgl0, bgl1, pipeline }
}

/**
 * Prewarms the `char-gi-probe` compute pipeline once per device with zero buffer or texture allocations (#2017).
 * Call only for GI-capable sessions; GI-disabled sessions do zero compile work.
 */
export async function warmCharacterGiProbe(device: GPUDevice): Promise<void> {
  await charGiProbeFor(device)
}

/**
 * Compiles the character draw pipelines (lit, velocity and normal-aux, single and double sided) for a scene format and
 * nothing else: no instance, joint or probe buffers and no textures, so a phone holds the pipeline objects alone (#1878).
 * Without it each first showed up in play as a `char-lit` or `char-vel` late compile. `skinCache` also warms the variants
 * drawn once the compute skinning cache is on (desktop with compute); a phone never uses them. `giProbe` also warms
 * `char-gi-probe` for GI-capable sessions so the first visible character triggers zero late compiles (#2017).
 */
export async function warmCharacterPipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  opts: { readonly skinCache: boolean; readonly giProbe?: boolean },
): Promise<void> {
  const base = await charBaseFor(device)
  const made = charPipelinesFor(device)
  const jobs: Promise<void>[] = []
  for (const cached of opts.skinCache ? [false, true] : [false]) {
    for (const [kind, fmt] of [['lit', format], ['vel', format], ['aux', VIS_NORMAL_FORMAT]] as const) {
      for (const doubleSided of [false, true]) {
        const key = charPipelineKey(kind, fmt, doubleSided, cached)
        if (made.has(key)) continue
        jobs.push(createRenderPipelineAsync(device, charPipelineDescriptor(base, kind, fmt, doubleSided, cached), { warmPhase: 'first5m' })
          .then((pipe) => { if (!made.has(key)) made.set(key, pipe) }))
      }
    }
  }
  if (opts.giProbe && CHAR_GI_DEFAULT && typeof device.createComputePipelineAsync === 'function') {
    jobs.push(warmCharacterGiProbe(device))
  }
  await Promise.all(jobs)
}

/**
 * Exercises already-compiled `char-vel:*` and `char-lit:*` pipelines for `format` on a hidden warmup target
 * using tiny temporary buffers/1x1 textures registered with `ctx.deferDestroy` (zero persistent GPU memory, #1658, #1924).
 */
export function warmDrawCharacterPipelines(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  format: GPUTextureFormat,
  march: Marcher,
  ctx: {
    readonly colorView: GPUTextureView
    readonly velocityView: GPUTextureView
    readonly depthView: GPUTextureView
    readonly deferDestroy: (resource: { destroy(): void }) => void
  },
): boolean {
  const base = charBaseResolved.get(device)
  const made = charPipelineMemo.get(device)
  if (!base || !made || made.size === 0) return false
  const velPipes: GPURenderPipeline[] = []
  const litPipes: GPURenderPipeline[] = []
  const cachedVelPipes: GPURenderPipeline[] = []
  const cachedLitPipes: GPURenderPipeline[] = []
  for (const doubleSided of [false, true]) {
    const pv = made.get(charPipelineKey('vel', format, doubleSided, false))
    if (pv) velPipes.push(pv)
    const pl = made.get(charPipelineKey('lit', format, doubleSided, false))
    if (pl) litPipes.push(pl)
    const cpv = made.get(charPipelineKey('vel', format, doubleSided, true))
    if (cpv) cachedVelPipes.push(cpv)
    const cpl = made.get(charPipelineKey('lit', format, doubleSided, true))
    if (cpl) cachedLitPipes.push(cpl)
  }
  if (velPipes.length === 0 && litPipes.length === 0 && cachedVelPipes.length === 0 && cachedLitPipes.length === 0) return false
  const frameBuf = device.createBuffer({ label: 'warmup-char-frame', size: FRAME_UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM })
  const instBuf = device.createBuffer({ label: 'warmup-char-inst', size: INSTANCE_FLOATS * 4, usage: GPUBufferUsage.STORAGE })
  const jointBuf = device.createBuffer({ label: 'warmup-char-joints', size: 64, usage: GPUBufferUsage.STORAGE })
  const giBuf = device.createBuffer({ label: 'warmup-char-gi', size: 6 * 16, usage: GPUBufferUsage.STORAGE })
  const matBuf = device.createBuffer({ label: 'warmup-char-mat', size: MAT_UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM })
  const vbo0 = device.createBuffer({ label: 'warmup-char-v0', size: 3 * CHR_STATIC_FLOATS * 4, usage: GPUBufferUsage.VERTEX })
  const vbo1 = device.createBuffer({ label: 'warmup-char-v1', size: 3 * 16, usage: GPUBufferUsage.VERTEX })
  const vbo1Cached = (cachedVelPipes.length > 0 || cachedLitPipes.length > 0)
    ? device.createBuffer({ label: 'warmup-char-v1-cached', size: 3 * 48, usage: GPUBufferUsage.VERTEX })
    : null
  const vbo2 = device.createBuffer({ label: 'warmup-char-v2', size: 3 * 4, usage: GPUBufferUsage.VERTEX })
  const panesTex = device.createTexture({ label: 'warmup-char-panes', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const tex2d = device.createTexture({ label: 'warmup-char-tex', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  ctx.deferDestroy(frameBuf)
  ctx.deferDestroy(instBuf)
  ctx.deferDestroy(jointBuf)
  ctx.deferDestroy(giBuf)
  ctx.deferDestroy(matBuf)
  ctx.deferDestroy(vbo0)
  ctx.deferDestroy(vbo1)
  if (vbo1Cached) ctx.deferDestroy(vbo1Cached)
  ctx.deferDestroy(vbo2)
  ctx.deferDestroy(panesTex)
  ctx.deferDestroy(tex2d)
  const tex2dView = tex2d.createView()
  const dyn = march.dynShadowSource()
  const bg0 = device.createBindGroup({
    label: 'warmup-char-bg0',
    layout: base.bgl0,
    entries: [
      { binding: 0, resource: { buffer: frameBuf } },
      { binding: 1, resource: { buffer: instBuf } },
      { binding: 2, resource: { buffer: jointBuf } },
      { binding: 3, resource: { buffer: jointBuf } },
    ],
  })
  const bg1 = device.createBindGroup({
    label: 'warmup-char-bg1',
    layout: base.bgl1,
    entries: [
      { binding: 0, resource: { buffer: march.globals } },
      { binding: 1, resource: march.sun.all },
      { binding: 2, resource: panesTex.createView() },
      { binding: 3, resource: { buffer: march.localLights.buffer } },
      { binding: 4, resource: { buffer: dyn.uniform } },
      { binding: 5, resource: dyn.view },
      { binding: 6, resource: dyn.sampler },
      { binding: 7, resource: { buffer: giBuf } },
      { binding: 8, resource: tex2dView },
    ],
  })
  const bg2 = device.createBindGroup({
    label: 'warmup-char-bg2',
    layout: base.bgl2,
    entries: [
      { binding: 0, resource: { buffer: matBuf } },
      { binding: 1, resource: tex2dView },
      { binding: 2, resource: tex2dView },
      { binding: 3, resource: tex2dView },
      { binding: 4, resource: samp },
    ],
  })
  const drawBatch = (
    label: string,
    batch: readonly GPURenderPipeline[],
    slot1: GPUBuffer,
    colorAttachments: GPURenderPassColorAttachment[],
  ) => {
    const pass = encoder.beginRenderPass({
      label,
      colorAttachments,
      depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
    })
    pass.setBindGroup(0, bg0)
    pass.setBindGroup(1, bg1)
    pass.setBindGroup(2, bg2)
    pass.setVertexBuffer(0, vbo0)
    pass.setVertexBuffer(1, slot1)
    pass.setVertexBuffer(2, vbo2)
    for (let i = 0; i < batch.length; i++) {
      pass.setPipeline(batch[i])
      pass.draw(3, 1)
    }
    pass.end()
  }
  if (velPipes.length > 0) {
    drawBatch('warmup-char-vel', velPipes, vbo1, [
      { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
      { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
    ])
  }
  if (litPipes.length > 0) {
    drawBatch('warmup-char-lit', litPipes, vbo1, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }])
  }
  if (vbo1Cached && cachedVelPipes.length > 0) {
    drawBatch('warmup-char-cache-vel', cachedVelPipes, vbo1Cached, [
      { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
      { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
    ])
  }
  if (vbo1Cached && cachedLitPipes.length > 0) {
    drawBatch('warmup-char-cache-lit', cachedLitPipes, vbo1Cached, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }])
  }
  return true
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
  /** The same for cut-out materials (hair cards, lace): it reads the picture's coverage, so it casts strands and not cards (#2498). */
  shadowCutPipeline: GPURenderPipeline
  instanceBuf: GPUBuffer
  currJointsBuf: GPUBuffer
  prevJointsBuf: GPUBuffer
  jointCapacity: number
  group0: GPUBindGroup
  pipelines: Map<string, GPURenderPipeline>
  /** One ambient cube (`GI_PROBE_FACES` x `vec4f`) per instance slot, written by `cs_probe`, read by the colour pass. */
  giProbeBuf: GPUBuffer
}

/** What a material casts in the sun: its whole form, the shape cut out by its picture (hair cards, lace), or nothing (see-through). */
export function shadowOf(alphaMode: CharacterMaterial['alphaMode'] | undefined): 'whole' | 'cut' | 'none' {
  return alphaMode === 'OPAQUE' ? 'whole' : alphaMode === 'MASK' ? 'cut' : 'none'
}

/** The pictures a pack's materials use, each once, and whether only parts worn under another use it. */
export function neededImages(asset: Pick<CharacterAsset, 'materials' | 'images' | 'slots'>): Map<string, { imgIdx: number; srgb: boolean; under: boolean }> {
  const needed = new Map<string, { imgIdx: number; srgb: boolean; under: boolean }>()
  const underneath = new Set(asset.slots?.filter((s) => s.slot === 'under').map((s) => s.materialIndex))
  for (const s of asset.slots ?? []) if (s.slot !== 'under') underneath.delete(s.materialIndex)
  asset.materials.forEach((m, mi) => {
    for (const [imgIdx, srgb] of [[m.baseColorImage, true], [m.normalImage, false], [m.metallicRoughnessImage, false]] as const) {
      if (!asset.images[imgIdx]?.bytes.byteLength) continue
      // A picture two parts share is as large as the one on top needs it, whichever comes first.
      const key = `${srgb ? 's' : 'l'}:${imgIdx}`
      needed.set(key, { imgIdx, srgb, under: underneath.has(mi) && (needed.get(key)?.under ?? true) })
    }
  })
  return needed
}

/** A pack drawn from one of its own lighter levels: that level is the whole mesh, and vertices it does not use are gone (#2498). */
export function lighterMesh(asset: CharacterAsset, level = 0): CharacterAsset {
  const from = asset.levels?.[level]
  if (!from) return asset
  const to = new Int32Array(asset.vertexCount).fill(-1)
  let n = 0
  const moved = (from: Uint32Array): Uint32Array<ArrayBuffer> => {
    const out = new Uint32Array(from.length)
    for (let i = 0; i < out.length; i++) {
      const v = from[i]
      if (to[v] < 0) to[v] = n++
      out[i] = to[v]
    }
    return out
  }
  const indices = moved(from.indices), levels = asset.levels!.slice(level + 1).map((l) => ({ ...l, indices: moved(l.indices) }))
  const pick = <T extends Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint8Array<ArrayBuffer>>(a: T, wide: number, out: T): T => {
    for (let v = 0; v < to.length; v++) if (to[v] >= 0) for (let k = 0; k < wide; k++) out[to[v] * wide + k] = a[v * wide + k]
    return out
  }
  return {
    ...asset, indices, primitives: from.primitives, triangleCount: from.triangleCount, levels, vertexCount: n,
    ...(asset.slots ? { slots: asset.slots.map((s) => ({ ...s, spans: s.spans.slice(level + 1) })) } : {}),
    staticVertices: pick(asset.staticVertices, CHR_STATIC_FLOATS, new Float32Array(n * CHR_STATIC_FLOATS)),
    skinJoints: pick(asset.skinJoints, 4, new Uint16Array(n * 4)),
    skinWeights: pick(asset.skinWeights, 4, new Uint16Array(n * 4)),
    ...(asset.ao ? { ao: pick(asset.ao, 1, new Uint8Array(n)) } : {}),
    ...(asset.materialIds ? { materialIds: pick(asset.materialIds, 1, new Uint8Array(n)) } : {}),
  }
}

/** The AO stream's spare bytes: exposed skin, head and painted masks for a painted pack, a surface id for one that has them. */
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
    // A pack that names its surfaces (#2498) has the id in the second byte; the painted masks stay empty for it.
    if (asset.materialIds) { surface[i + 1] = asset.materialIds[v]; continue }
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
  /** Loads that hold the phone fetch slot (default `'full'` mode); `'decode-only'` background player fetches must not block `claim()` resident streaming (#3286). */
  const blockingLoads = new Set<string>()
  /** Active per-fetch AbortControllers aborted immediately on `destroy()` (e.g. `rebindGpu()` mid-slow-download, #3286). */
  const activeFetches = new Set<AbortController>()
  /** Last `performance.now()` timestamp when response headers or a non-empty chunk arrived for an in-flight load (#3286). */
  const lastProgressById = new Map<string, number>()
  let destroyed = false
  const animInstances = new Map<number, CharacterAnimInstance>()
  const npcMap = new Map<number, string>()
  const npcClips = new Map<number, CharacterClipOverride>()
  const failedResidentLoads = new Set<string>()
  const evictedUntil = new Map<string, number>()
  /** The bodies people at other pages wear (`Person.avatar`), and the last frame someone in one was in sight. */
  const chosen = new Map<string, number>()
  let residentRoster: readonly string[] = []
  let specialistRoster = new Set<SfSpecialistSkin>()
  const maxModelsCap = () => rendererOpts?.maxModels ?? (DEVICE === 'phone' ? PHONE_MAX_CHAR_MODELS : Infinity)
  const maxTexSide = () => rendererOpts?.maxTextureSide ?? (DEVICE === 'phone' ? PHONE_MAX_CHAR_TEX : Infinity)

  let playerAvatarId: string | null = null
  let backupAvatarId: string | null = null
  let fetchTimeoutMs = CHAR_FETCH_STALL_TIMEOUT_MS
  let playerEquip = 0
  let npcDefaultId: string | null = null
  let ownSeed = NaN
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
  const ghostsAsked = new Set<string>()
  let brace: { player: CharacterAnimInstance; driver: number; offset: number; weight: number } | undefined
  const useCompute = rendererOpts?.computeSkinning ?? (typeof location !== 'undefined' && new URLSearchParams(location.search).get('charCompute') === '1')
  let skinPipeline: GPUComputePipeline | undefined
  let cache: { buffer: GPUBuffer; group: GPUBindGroup } | undefined
  let cached = false
  let preparedFormat: GPUTextureFormat | null = null
  let preparedWriteVel = false
  let preparedPanes: GPUTextureView | null = null
  let lastPlayerClip: string | null = null
  /** The player's own figure as it was drawn last, and in which frame. */
  let playerInst: CharacterAnimInstance | null = null, playerDrawn = -1
  let lastPlayerUpperClip: string | null = null
  let lastPlayerTime = 0
  let lastDrawnTris = 0

  async function ensureGpu(): Promise<CharGpuState> {
    if (gpu) return gpu
    if (gpuInitPromise) return gpuInitPromise
    gpuInitPromise = (async (): Promise<CharGpuState> => {
      const { bgl0, bgl1, bgl2, layout, module } = await charBaseFor(device)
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
      const shadowCaster = (cut: boolean) => createRenderPipelineAsync(device, {
        label: cut ? 'char-shadow-cut' : 'char-shadow-caster',
        layout: device.createPipelineLayout({ label: `char-shadow-layout${cut ? '-cut' : ''}`, bindGroupLayouts: cut ? [bgl0, shadowBgl, bgl2] : [bgl0, shadowBgl] }),
        vertex: {
          module: shadowModule,
          entryPoint: cut ? 'vs_shadow_cut' : 'vs_shadow',
          buffers: [
            {
              arrayStride: CHR_STATIC_FLOATS * 4,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                ...(cut ? [{ shaderLocation: 3, offset: 40, format: 'float32x2' as const }] : []),
              ],
            },
            {
              arrayStride: 16,
              attributes: [
                { shaderLocation: 4, offset: 0, format: 'uint16x4' },
                { shaderLocation: 5, offset: 8, format: 'unorm16x4' },
              ],
            },
          ],
        },
        ...(cut ? { fragment: { module: shadowModule, entryPoint: 'fs_shadow_cut', targets: [] } } : {}),
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 1, depthBiasSlopeScale: 1.5 },
      }, { warmPhase: 'first5m' })
      const [shadowPipeline, shadowCutPipeline] = await Promise.all([shadowCaster(false), shadowCaster(true)])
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
        frameUniform, shadowSel, shadowBgl, shadowPipeline, shadowCutPipeline, instanceBuf, currJointsBuf, prevJointsBuf, giProbeBuf,
        jointCapacity: INIT_JOINT_CAPACITY,
        group0,
        pipelines: charPipelinesFor(device),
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
    kind: CharKind,
    fmt: GPUTextureFormat,
    doubleSided: boolean,
  ): GPURenderPipeline {
    const key = charPipelineKey(kind, fmt, doubleSided, cached)
    let p = g.pipelines.get(key)
    if (p) return p
    p = createRenderPipeline(device, charPipelineDescriptor(g, kind, fmt, doubleSided, cached), { warmPhase: 'first5m', allowSync: true })
    g.pipelines.set(key, p)
    return p
  }

  // Someone in a car is behind its doors, whose contacts are the car's.
  const answersForSun = (q: QueuedDraw): boolean => q.model.selfLit && q.far >= 0
  const showsInPicture = (q: QueuedDraw): boolean => !q.hidden
  const rodShift: [number, number, number] = [0, 0, 0]
  /** The rods of this frame's bodies that `wanted` names, nearest first, as `CharacterRenderer.selfLit` lays them out. */
  function rodsOf(eye: readonly number[], out: Float32Array, wanted: (q: QueuedDraw) => boolean): number {
    const room = Math.floor(out.length / SELF_LIT_FLOATS), shift = rodShift
    for (let k = 0; k < 3; k++) shift[k] = anchorScratch[k] - eye[k]
    let n = 0
    for (const q of queued) {
      const form = q.model.limbs
      if (!form || q.lod >= 2 || !wanted(q)) continue
      const inst = animInstances.get(q.seed)
      if (!inst || inst.asset.nodes !== q.model.asset.nodes) continue
      const io = q.slot * INSTANCE_FLOATS
      const d = Math.hypot(instanceData[io + 12] + shift[0], instanceData[io + 13] + shift[1], instanceData[io + 14] + shift[2])
      // Kept nearest first: whoever is further than all of a full list is left out.
      let at = n
      while (at > 0) {
        const o = (at - 1) * SELF_LIT_FLOATS
        if (Math.hypot(out[o], out[o + 1], out[o + 2]) <= d) break
        if (at < room) out.copyWithin(o + SELF_LIT_FLOATS, o, o + SELF_LIT_FLOATS)
        at--
      }
      if (at >= room) continue
      writeLimbs(form, inst.worldMats, instanceData, io, shift, out, at * SELF_LIT_FLOATS)
      if (n < room) n++
    }
    return n
  }

  /**
   * Whether a ghost can be blended this frame: its pipelines are made when the first one is near, off the page's thread,
   * and until then it is drawn by the pattern (ghost-look.ts).
   */
  function ghostReady(g: CharGpuState, q: QueuedDraw, fmt: GPUTextureFormat, vel: boolean): boolean {
    let ready = true
    for (const doubleSided of new Set(q.model.materials.map((m) => m.doubleSided)))
      for (const onCache of skinPipeline ? [false, true] : [false])
        for (const kind of vel ? ['under-vel', 'ghost-vel'] as const : ['under-lit', 'ghost-lit'] as const) {
          const key = charPipelineKey(kind, fmt, doubleSided, onCache)
          if (g.pipelines.has(key)) continue
          ready = false
          if (ghostsAsked.has(key)) continue
          ghostsAsked.add(key)
          createRenderPipelineAsync(device, charPipelineDescriptor(g, kind, fmt, doubleSided, onCache), { warmPhase: 'first5m' }).then((p) => { g.pipelines.set(key, p) }, (e) => { lastError = `ghost: ${e instanceof Error ? e.message : String(e)}` })
        }
    return ready
  }

  function drawBody(pass: GPURenderPassEncoder, g: CharGpuState, q: QueuedDraw, kind: CharKind, fmt: GPUTextureFormat): void {
    const m = q.model, mesh = meshAt(m, q.lod)
    pass.setVertexBuffer(0, m.staticBuf)
    if (cached) pass.setVertexBuffer(1, cache!.buffer, q.vertexBase * 48)
    else pass.setVertexBuffer(1, m.skinBuf)
    pass.setVertexBuffer(2, m.aoBuf)
    pass.setIndexBuffer(mesh.buf, 'uint32')
    for (const prim of mesh.primitives) {
      const mat = m.materials[prim.materialIndex] ?? m.materials[0]
      pass.setPipeline(pipelineFor(g, kind, fmt, mat.doubleSided))
      pass.setBindGroup(2, mat.group)
      pass.drawIndexed(prim.indexCount, 1, prim.firstIndex, 0, q.slot)
    }
  }

  function attachGiProbe(g: CharGpuState, base: CharGiProbeBase): void {
    if (giProbe || gpu !== g) return
    const uniform = device.createBuffer({ label: 'char-gi-probe-u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const group0 = device.createBindGroup({
      label: 'char-gi-probe-bg0',
      layout: base.bgl0,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: g.instanceBuf } },
        { binding: 2, resource: { buffer: g.giProbeBuf } },
      ],
    })
    giProbe = { pipeline: base.pipeline, uniform, group0, bgl1: base.bgl1 }
  }

  /** Builds or attaches the GI probe compute pass once; on failure GI ambient stays off and the error is kept in `lastError`. */
  async function buildGiProbe(g: CharGpuState): Promise<void> {
    giProbeBuilding = true
    try {
      const base = await charGiProbeFor(device)
      attachGiProbe(g, base)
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

  function uploadMippedBitmaps(decoded: MipPicture, label: string, fmt: GPUTextureFormat): GPUTexture {
    const srgb = fmt === 'rgba8unorm-srgb'
    const compressor = getTextureCompressor(device)
    const spec = compressor.choose(decoded.width, decoded.height, srgb, srgb ? 'albedo' : 'detail')
    const tex = device.createTexture({
      label,
      size: [spec.width, spec.height],
      format: spec.format,
      mipLevelCount: Math.min(decoded.bitmaps.length, spec.mipLevelCount),
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (spec.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
    })
    if (spec.compressed) {
      compressor.encodeMipChain(decoded.bitmaps, tex, { ...spec, mipLevelCount: Math.min(decoded.bitmaps.length, spec.mipLevelCount) })
    } else {
      for (let level = 0; level < decoded.bitmaps.length; level++) {
        const bmp = decoded.bitmaps[level]
        device.queue.copyExternalImageToTexture({ source: bmp }, { texture: tex, mipLevel: level }, [bmp.width, bmp.height])
      }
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
    for (const l of m.levels) l.buf.destroy()
    m.aoBuf.destroy()
    for (const t of m.textures) t.destroy()
    for (const mat of m.materials) mat.uniform.destroy()
  }

  function isPinnedModel(id: string, protectId?: string): boolean {
    if (id === protectId || id === playerAvatarId || id === backupAvatarId || id === npcDefaultId) return true
    if (donorSlugs().includes(id)) return true
    for (const assigned of npcMap.values()) if (assigned === id) return true
    return frameNo - (chosen.get(id) ?? -Infinity) < CHOSEN_KEPT_FRAMES
  }

  /** Evicts least-recently-used idle non-pinned character GPU models when over `maxModelsCap()` or phone VRAM budget (#544, #3286). */
  function evictIdleModels(protectId?: string): void {
    const cap = maxModelsCap()
    if (!Number.isFinite(cap)) return
    const vramCap = PHONE_MAX_CHAR_VRAM_BYTES
    const totalGpuBytes = (): number => {
      let sum = 0
      for (const m of models.values()) sum += m.gpuBytes
      return sum
    }
    if (models.size <= cap && totalGpuBytes() <= vramCap) return
    const hardOver = protectId !== undefined && models.size > cap + 2
    while (models.size > cap || totalGpuBytes() > vramCap) {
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
    nearBoxesOf(asset)
    legsOf(asset, 1)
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
    queueDrop(asset.materialIds?.buffer)
    for (const l of asset.levels ?? []) queueDrop(l.indices.buffer)
    for (const img of asset.images) queueDrop(img.bytes.buffer)
    for (const buf of toDrop) releaseBuffer(buf)
    return {
      ...asset,
      staticVertices: new Float32Array(0),
      skinJoints: new Uint16Array(0),
      skinWeights: new Uint16Array(0),
      indices: new Uint32Array(0),
      ao: undefined,
      materialIds: undefined,
      levels: undefined,
      images: [],
    }
  }

  async function uploadAsset(id: string, asset: CharacterAsset, bytes: number, keepSource?: ArrayBuffer): Promise<CharacterModelInfo> {
    const t0 = performance.now()
    const g = await ensureGpu()
    const texCap = maxTexSide()
    // A phone's nearest body is the pack's second level: 25,000 triangles of the new player's 90,000 (#2498).
    if (Number.isFinite(texCap)) asset = lighterMesh(asset)
    const hasAo = Boolean(asset.ao)
    // Without materials of its own a pack needs its rods only for the box around it: a part of its vertices says that.
    const limbs = limbFormOf(asset, asset.materialIds ? Infinity : 1200)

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

    // Collect unique texture slots; decode, upload (ASTC/BC7), and immediately close each image's
    // ImageBitmap mip chain one at a time so ImageIO never holds all decoded materials simultaneously (#1613).
    const neededImageSlots = neededImages(asset)

    const createdBuffers: GPUBuffer[] = []
    const createdTextures: GPUTexture[] = []
    let uploadedTexBytes = 0
    const imgViews = new Map<string, GPUTextureView>()
    const textures: GPUTexture[] = []
    let scopeOpen = false
    let staticBuf: GPUBuffer
    let skinBuf: GPUBuffer
    let indexBuf: GPUBuffer
    // (Refused here, a pack leaves the body that is worn, and nothing on the card.)
    const followers = followerRig(asset)
    let lodIndexBuf: GPUBuffer | null = null
    let meshLod: SkeletalMeshLod | null = null
    let aoBuf: GPUBuffer
    const levels: MeshLevel[] = []
    const materials: GpuMaterial[] = []

    try {
      for (const [key, spec] of neededImageSlots) {
        const img = asset.images[spec.imgIdx]
        // Where textures are capped (phones), a body in several sets of them keeps its colours at the cap and takes
        // its folds and gloss at half of it: fifteen maps would otherwise cost five times a painted pack's (#2498).
        // What is worn under something else shows a collar's worth of itself, and takes half of either.
        const side = texCap / (asset.materials.length > 1 && !spec.srgb ? 2 : 1) / (spec.under ? 2 : 1)
        const dec = await mipPicture({ bytes: img.bytes, mimeType: img.mimeType, maxSide: side })
        try {
          const tex = uploadMippedBitmaps(dec, `char-tex-${id}-${spec.imgIdx}`, spec.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm')
          for (let lvl = 0; lvl < dec.bitmaps.length; lvl++) {
            uploadedTexBytes += Math.max(1, dec.width >> lvl) * Math.max(1, dec.height >> lvl) * 4
          }
          createdTextures.push(tex)
          textures.push(tex)
          imgViews.set(key, tex.createView())
        } finally {
          for (const b of dec.bitmaps) b.close()
        }
      }
      if (neededImageSlots.size > 0) getTextureCompressor(device).trim()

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
      releaseBuffer(skinInterleaved.buffer)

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
      for (const [i, l] of (asset.levels ?? []).entries()) {
        const buf = device.createBuffer({ label: `char-idx-level${i + 1}-${id}`, size: Math.max(4, l.indices.byteLength), usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
        createdBuffers.push(buf)
        device.queue.writeBuffer(buf, 0, l.indices)
        levels.push({ buf, primitives: l.primitives, triangleCount: l.triangleCount })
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
        // The map's red channel is occlusion only where the pack says so: in other files it holds anything (#2498).
        words[32] = m.occlusionImage !== undefined && m.occlusionImage >= 0 && m.occlusionImage === m.metallicRoughnessImage ? 1 : 0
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
      releaseBuffer(skinInterleaved.buffer)
      if (scopeOpen) {
        scopeOpen = false
        try { await device.popErrorScope() } catch { /* device already lost */ }
      }
      for (const b of createdBuffers) b.destroy()
      for (const t of createdTextures) t.destroy()
      throw e
    }

    // Build candidate LOD indices while CPU buffers are still present (errors isolated to fallback to full mesh).
    let candidateLod: SkeletalMeshLod | null = null
    try {
      candidateLod = asset.levels?.length ? null : buildSkeletalLodIndices(asset)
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

    const uploadedBufBytes = createdBuffers.reduce((sum, b) => sum + (b.size ?? 0), 0)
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
      levels,
      limbs,
      selfLit: Boolean(asset.materialIds),
      followers,
      aoBuf,
      textures,
      materials,
      uploadMs: Math.round(performance.now() - t0),
      bytes,
      gpuBytes: uploadedBufBytes + uploadedTexBytes,
      borrowFor: 0,
      needsActions: false,
      borrowKeys: [],
      asks: clipAsks(),
    }
    models.set(id, loaded)
    if (donorSlugs().includes(id)) invalidateBorrowPlans()
    learnDonor(id, asset)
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
    donorsChanged(models.values())
  }

  async function completeDonor(model: GpuCharacterModel): Promise<void> {
    const { bones, clipAliases } = model.asset
    if (bones.leftFoot < 0 || bones.rightFoot < 0) return
    const missing = BORROWED_CLIPS.filter(k => k !== 'phoneRead' && k !== 'sit' && k !== 'briskWalk' && !MIRRORED_CLIPS[k] && clipAliases[k] === undefined)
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

  async function load(nameOrUrl: string, opts?: CharacterLoadOptions): Promise<CharacterModelInfo> {
    if (destroyed) throw new DOMException('character renderer destroyed', 'AbortError')
    const { id, url } = resolveCharacterUrl(nameOrUrl)
    const force = Boolean(opts?.force) || /[?&]v=/.test(url)
    const extSignal = opts?.signal

    if (!force) {
      const cached = models.get(id)
      if (cached) return modelInfo(cached)
      const inflight = loading.get(id)
      if (inflight) {
        if (!extSignal) return inflight
        return new Promise<CharacterModelInfo>((resolve, reject) => {
          if (extSignal.aborted) { reject(extSignal.reason); return }
          const onAbort = () => reject(extSignal.reason)
          extSignal.addEventListener('abort', onAbort, { once: true })
          inflight.then(
            (val) => { extSignal.removeEventListener('abort', onAbort); resolve(val) },
            (err) => { extSignal.removeEventListener('abort', onAbort); reject(err) },
          )
        })
      }
    }

    const fetchUrl = force && !/[?&]v=/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}` : url
    const decodeOnly = opts?.slotMode === 'decode-only'
    const stallTimeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : fetchTimeoutMs
    const maxTotalMs = opts?.maxTotalMs !== undefined && Number.isFinite(opts.maxTotalMs) && opts.maxTotalMs > 0
      ? opts.maxTotalMs
      : Math.max(CHAR_FETCH_MAX_TOTAL_MS, stallTimeoutMs)

    const fetchCtrl = new AbortController()
    activeFetches.add(fetchCtrl)
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
    }
    const armStallTimer = () => {
      clearStallTimer()
      if (fetchCtrl.signal.aborted) return
      stallTimer = setTimeout(() => {
        stallTimer = null
        fetchCtrl.abort(new DOMException(`character fetch timed out after ${stallTimeoutMs} ms: ${url}`, 'TimeoutError'))
      }, stallTimeoutMs)
    }
    const recordProgress = () => {
      lastProgressById.set(id, performance.now())
    }

    const makeFetchSignal = (): AbortSignal => {
      const fetchSignals: AbortSignal[] = [fetchCtrl.signal]
      if (extSignal) fetchSignals.push(extSignal)
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        // Generous outer safety cap across fetch+read so an adversarial trickle cannot hang forever
        // while healthy 1.6 Mbps links finish cleanly in ~56 s (#3252, #3286).
        fetchSignals.push(AbortSignal.timeout(maxTotalMs))
      }
      return fetchSignals.length === 1 ? fetchSignals[0] : AbortSignal.any(fetchSignals)
    }

    const fetchPackBuffer = async (fetchSignal: AbortSignal): Promise<ArrayBuffer> => {
      armStallTimer()
      try {
        const res = await fetch(fetchUrl, { signal: fetchSignal, cache: force ? 'no-store' : 'default' })
        if (!res.ok) throw new Error(`character fetch failed (${res.status}): ${url}`)
        // Headers arrived: mark progress and reset inactivity stall timer (#3286).
        recordProgress()
        armStallTimer()
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader()
          const onAbort = () => { void reader.cancel(fetchSignal.reason).catch(() => {}) }
          if (fetchSignal.aborted) {
            onAbort()
            throw fetchSignal.reason
          }
          fetchSignal.addEventListener('abort', onAbort, { once: true })
          try {
            const chunks: Uint8Array[] = []
            let totalBytes = 0
            for (;;) {
              fetchSignal.throwIfAborted()
              const { done, value } = await reader.read()
              fetchSignal.throwIfAborted()
              if (done) break
              if (value && value.byteLength > 0) {
                chunks.push(value)
                totalBytes += value.byteLength
                recordProgress()
                armStallTimer()
              }
            }
            fetchSignal.throwIfAborted()
            if (
              chunks.length === 1 &&
              chunks[0].byteOffset === 0 &&
              chunks[0].byteLength === chunks[0].buffer.byteLength &&
              chunks[0].buffer instanceof ArrayBuffer
            ) {
              return chunks[0].buffer
            }
            const merged = new Uint8Array(totalBytes)
            let offset = 0
            for (let i = 0; i < chunks.length; i++) {
              merged.set(chunks[i], offset)
              offset += chunks[i].byteLength
            }
            return merged.buffer
          } finally {
            fetchSignal.removeEventListener('abort', onAbort)
            try { reader.releaseLock() } catch { /* already released */ }
          }
        }
        const buf = await res.arrayBuffer()
        fetchCtrl.signal.throwIfAborted()
        extSignal?.throwIfAborted()
        recordProgress()
        return buf
      } finally {
        clearStallTimer()
      }
    }

    const parseAndUpload = async (buf: ArrayBuffer): Promise<CharacterModelInfo> => {
      if (destroyed) {
        releaseBuffer(buf)
        throw new DOMException('character renderer destroyed', 'AbortError')
      }
      recordProgress()
      const asset = parseCharacterAuto(buf, { name: id, source: url })
      const byteLength = buf.byteLength
      releaseBuffer(buf)
      const uploaded = await uploadAsset(id, asset, byteLength)
      failedDonors.delete(id)
      return uploaded
    }

    let job!: Promise<CharacterModelInfo>
    const runLoad = async (): Promise<CharacterModelInfo> => {
      const slotSignal = extSignal ? AbortSignal.any([fetchCtrl.signal, extSignal]) : fetchCtrl.signal
      if (decodeOnly) {
        const fetchSignal = makeFetchSignal()
        const buf = await fetchPackBuffer(fetchSignal)
        const discard = () => releaseBuffer(buf)
        fetchSignal.addEventListener('abort', discard, { once: true })
        try {
          return await withPhoneCharLoadSlot(async () => {
            if (destroyed) { discard(); throw new DOMException('character renderer destroyed', 'AbortError') }
            if (!force) {
              const cached = models.get(id)
              if (cached) { discard(); return modelInfo(cached) }
            }
            return await parseAndUpload(buf)
          }, fetchSignal)
        } finally {
          fetchSignal.removeEventListener('abort', discard)
          discard()
        }
      }
      return await withPhoneCharLoadSlot(async () => {
        if (destroyed) throw new DOMException('character renderer destroyed', 'AbortError')
        if (!force) {
          const cached = models.get(id)
          if (cached) return modelInfo(cached)
        }
        const buf = await fetchPackBuffer(makeFetchSignal())
        return await parseAndUpload(buf)
      }, slotSignal)
    }
    if (!decodeOnly) blockingLoads.add(id)
    job = runLoad().catch((e: unknown) => {
      if (donorSlugs().includes(id)) failedDonors.add(id)
      lastError = e instanceof Error ? e.message : String(e)
      throw e
    }).finally(() => {
      clearStallTimer()
      activeFetches.delete(fetchCtrl)
      if (loading.get(id) === job) {
        loading.delete(id)
        blockingLoads.delete(id)
        lastProgressById.delete(id)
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

  const donorSlugs = (): string[] => sfDonorSkins(residentRoster, specialistRoster)
  const failedDonors = new Set<string>()
  let emotes: readonly Emote[] = []
  /** A donor's clips are move names (#1968): the player's pack also holds the emotes; the others yield to it. */
  function learnDonor(id: string, asset: CharacterAsset): void {
    if (id === SF_PLAYER_SKIN) emotes = learnEmotes(asset.clips)
    else if (donorSlugs().includes(id)) learnClips(asset.clips, true)
  }

  /** The steps the player's body is moved by (#2498). A body it cannot be fitted to, or a page that has none, plays the pack's own clips. */
  const motion = motionWear(async () => {
    const res = await fetch('/characters/player.mot')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.arrayBuffer()
  })

  /** What a frame spends on clips somebody may want later (ms). */
  const LEND_MS = 0.6
  function stepBorrow(): void {
    motion.step(playerAvatarId ? models.get(playerAvatarId) : undefined, models.get(SF_PLAYER_SKIN)?.asset)
    if (!residentRoster.length && !specialistRoster.size && models.size <= 1) {
      // A standalone prop or partial rig cannot play full-body donor clips.
      const bones = playerAvatarId && playerAvatarId !== SF_PLAYER_SKIN && models.get(playerAvatarId)?.asset.bones
      if (!bones || bones.hips < 0 || bones.leftFoot < 0 || bones.rightFoot < 0) return
    }
    if (frameTurns.full) return
    lastError = stepLoans({ models, player: playerAvatarId, donorSlugs: donorSlugs(), loading, failed: failedDonors, load, sliceMs: LEND_MS }) ?? lastError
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

  /** Whether the city's people are here with the player's default body among them (it lends them clips, so it is never let go). */
  const defaultBody = (): boolean => residentRoster.length > 0 && models.has(SF_PLAYER_SKIN)

  function hasEvictableIdleModel(): boolean {
    for (const m of models.values()) {
      if (!isPinnedModel(m.id) && frameNo - m.lastUsedFrame >= IDLE_EVICT_FRAMES) return true
    }
    return false
  }

  function skinFor(p: Person): string | undefined {
    // The body they chose, or the player's default while it is not to be had: never someone else's.
    if (p.avatar) {
      if (models.has(p.avatar) || !failedResidentLoads.has(p.avatar)) return p.avatar
      if (defaultBody()) return SF_PLAYER_SKIN
    }
    const own = sfAvatar(p)
    // Where models are capped (phones), count both resident models and in-flight loads against `maxModelsCap()`
    // so concurrent boot/claim loads never overshoot `PHONE_MAX_CHAR_MODELS` (8) before idle eviction kicks in (#544, #3286).
    const cap = maxModelsCap()
    const atCap = Number.isFinite(cap) && (models.size + loading.size) >= cap
    const full = atCap && (chosen.size > 0 || !hasEvictableIdleModel())
    if (own && usable(own) && (models.has(own) || !full)) return own
    if (!own && !p.avatar) return undefined
    // Pick deterministically among already-loaded resident skins so nearby pedestrians render immediately without exceeding cap (#3286).
    const loadedResidents: string[] = []
    for (const slug of residentRoster) if (models.has(slug)) loadedResidents.push(slug)
    if (loadedResidents.length > 0) {
      return loadedResidents[Math.floor(chance(p.seed, 1037) * loadedResidents.length)]
    }
    for (const slug of residentRoster) if (!failedResidentLoads.has(slug)) return slug
    return undefined
  }

  function canDrawNow(p: Person): boolean {
    const id = avatarFor(p)
    if (!id) return false
    const model = models.get(id)
    if (!model) return false
    if (p.ragdollPose?.limbs?.length && !ragdollRigFor(model.asset)) return false
    if (!p.own) {
      const clips = model.asset.clipAliases
      if (p.inCar && clips.drive === undefined) return false
      if (p.move?.move === NAMED.sit && clips.sit === undefined) return false
      if (((p.reading ?? 0) > 0.05 || (p.filming ?? 0) > 0.05) && clips.phoneRead === undefined && canBorrow(model.asset, 'phoneRead')) return false
      if ((p.down ?? 0) > 0.35 && p.struck?.pronePhase === undefined && clips.getUpProne === undefined && clips.fall === undefined) return false
    }
    return true
  }

  function prepareInitialClips(nearbyPeople: readonly Person[]): void {
    const donorAssets: CharacterAsset[] = []
    const seenDonors = new Set<string>()
    for (const slug of donorSlugs()) {
      const m = models.get(slug)
      if (m && !seenDonors.has(slug)) { seenDonors.add(slug); donorAssets.push(m.asset) }
    }
    if (backupAvatarId && !seenDonors.has(backupAvatarId)) {
      const bm = models.get(backupAvatarId)
      if (bm) { seenDonors.add(backupAvatarId); donorAssets.push(bm.asset) }
    }
    if (donorAssets.length === 0) return
    const neededByModel = new Map<GpuCharacterModel, Set<CanonicalClipKey>>()
    for (const p of nearbyPeople) {
      if (p.own) continue
      const id = avatarFor(p)
      if (!id) continue
      const model = models.get(id)
      if (!model) continue
      const clips = model.asset.clipAliases
      const addKey = (k: CanonicalClipKey) => {
        if (clips[k] !== undefined || !canBorrow(model.asset, k)) return
        let set = neededByModel.get(model)
        if (!set) { set = new Set(); neededByModel.set(model, set) }
        set.add(k)
      }
      if (p.inCar) addKey('drive')
      if (p.move?.move === NAMED.sit) addKey('sit')
      if ((p.reading ?? 0) > 0.05 || (p.filming ?? 0) > 0.05) addKey('phoneRead')
      if ((p.down ?? 0) > 0.35 && p.struck?.pronePhase === undefined && clips.getUpProne === undefined && clips.fall === undefined) {
        addKey('getUpProne')
        addKey('fall')
      }
      if (!p.inCar && clips.walk === undefined) addKey('walk')
    }
    for (const [model, keys] of neededByModel) {
      const ready = borrowClips(model.asset, donorAssets, [...keys])
      if (ready !== model.asset) model.asset = ready
    }
  }

  function avatarFor(p: Person): string | null {
    if (!p.avatar) {
      if (p.own) return playerAvatarId && models.has(playerAvatarId) ? playerAvatarId : null
      const assigned = npcMap.get(p.seed)
      if (assigned && models.has(assigned)) return assigned
      if (npcDefaultId && models.has(npcDefaultId)) return npcDefaultId
    }
    const skin = skinFor(p)
    if (skin && models.has(skin)) return skin
    // Their own body's file is on its way: they are seen in the default one until then, not left out.
    return p.avatar && defaultBody() ? SF_PLAYER_SKIN : null
  }

  function preferredAvatarFor(p: Person): string | null {
    if (!p.avatar) {
      if (p.own) return playerAvatarId
      const assigned = npcMap.get(p.seed)
      if (assigned) return assigned
      if (npcDefaultId) return npcDefaultId
    }
    if (p.avatar) return p.avatar
    return sfAvatar(p) ?? null
  }

  return {
    avatarFor,
    preferredAvatarFor,
    donorSlugs,
    inFlightIds: () => [...loading.keys()],
    lastProgressAt: (id) => (loading.has(id) ? (lastProgressById.get(id) ?? null) : null),
    hasActiveProgress: (ids, withinMs) => {
      if (!(withinMs > 0)) return false
      const now = performance.now()
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]
        if (!loading.has(id)) continue
        const last = lastProgressById.get(id)
        if (last !== undefined && now - last < withinMs) return true
      }
      return false
    },
    canDrawNow,
    prepareInitialClips,
    load,
    loadBuffer,
    async setPlayerAvatar(nameOrUrl, opts) {
      const request = ++playerEquip
      if (!nameOrUrl) {
        playerAvatarId = null
        lastPlayerClip = null
        lastPlayerUpperClip = null
        return null
      }
      const { id } = resolveCharacterUrl(nameOrUrl)
      const info = await load(nameOrUrl, opts)
      // A query avatar can finish after the driver has printed a new ID.
      if (request !== playerEquip) return null
      playerAvatarId = id
      const m = models.get(id)
      if (m && !m.needsActions) { m.needsActions = true; m.borrowFor = 0 }
      return info
    },
    setBackupAvatar(avatarId) {
      backupAvatarId = avatarId ? resolveCharacterUrl(avatarId).id : null
    },
    setFetchTimeoutMs(ms) {
      if (Number.isFinite(ms) && ms > 0) fetchTimeoutMs = ms
    },
    playerTreads: () => playerInst?.matched && frameNo - playerDrawn <= 1 ? playerInst.treads : NaN,
    playerTakes() {
      const model = playerAvatarId ? models.get(playerAvatarId) : undefined
      return model ? takesOf(model.asset) : NO_TAKES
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
      // One that loaded before it was known for a donor.
      for (const model of models.values()) learnDonor(model.id, model.asset)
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
      for (const [slug, seen] of chosen) if (frameNo - seen >= CHOSEN_KEPT_FRAMES) chosen.delete(slug)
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
    claim(p, distCells = 0, from) {
      if (p.own) ownSeed = p.seed
      if (!gpu && residentRoster.length === 0 && specialistRoster.size === 0 && !p.avatar) return 'hidden'
      // Everyone renders skinned or stays hidden until a rigged character claims them (#1097/#3252).
      const wears = Boolean(p.own && !p.avatar ? playerAvatarId : p.avatar || npcMap.has(p.seed) || npcDefaultId || sfAvatar(p))
      const decline = (why: string): CharacterPlacement => {
        if (!wears) return 'hidden'
        declining[why] = (declining[why] ?? 0) + 1
        return 'hidden'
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
      if (p.avatar && !p.own) chosen.set(p.avatar, frameNo)
      const id = avatarFor(p)
      // A remote player's character (presence.ts sets `avatar`) or a resident's skin loads the first time it is wanted.
      const want = p.own || (id && (!p.avatar || id === p.avatar)) ? undefined : skinFor(p)
      const cap = maxModelsCap()
      const hasRoom = !Number.isFinite(cap) || (models.size + loading.size) < cap || hasEvictableIdleModel()
      if (want && want !== id && hasRoom && blockingLoads.size === 0 && !loading.has(want) && !failedResidentLoads.has(want)) {
        // (A player's own body is tried again in a while: a line that failed once must not leave them in the default one for good.
        // If every skin in the resident roster failed transiently with none loaded, retry the roster after the same cooldown (#3252).)
        const theirs = want === p.avatar
        void load(want).catch(() => {
          failedResidentLoads.add(want)
          const allRosterFailed = !theirs && residentRoster.length > 0 && residentRoster.every(slug => !models.has(slug) && failedResidentLoads.has(slug))
          if (theirs || allRosterFailed) {
            const retrySlugs = theirs ? [want] : [...residentRoster]
            const t = setTimeout(() => { for (const s of retrySlugs) failedResidentLoads.delete(s) }, 30_000) as unknown as { unref?: () => void }
            t.unref?.()
          }
        })
      }
      if (!id) {
        return decline('loading')
      }
      if (!gpu) return decline('loading')
      const model = models.get(id)
      if (!model) return decline('loading')
      model.lastUsedFrame = frameNo
      if ((p.weaponAnim || p.carEntry?.side === 'right') && !model.needsActions) { model.needsActions = true; model.borrowFor = 0 }
      if (p.moveName) askClip(model.asks, model.asset, p.moveName)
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
        inst.letDown.since = Infinity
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
        Boolean(p.ragdollPose?.limbs?.length || p.carEntry || p.vaulting || p.climbing || p.gettingUp || p.struck || (p.down ?? 0) > 0.05) ||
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
      // (Posed first and then left out: what would be cut open is asked of this frame's own pose, near-eye.ts.)
      if (p.nearEye && from && stepNearEye(p.nearEye, inst, p, anchorScratch, from, frameSeconds)) return 'hidden'

      const slot = queued.length
      const io = slot * INSTANCE_FLOATS
      instanceData.set(inst.model, io)
      instanceData.set(inst.prevModel, io + 16)
      instanceDataU32[io + 32] = jointCursor
      instanceDataU32[io + 33] = jCount
      instanceData[io + 34] = (p.ragdollPose?.feetPos[1] ?? p.at[1]) - anchorScratch[1]
      instanceData[io + 35] = model.hasAo ? 1 : 0
      // Fully drawn inside the band, dithered out across it: the player is never faded.
      // (But with the eye at their head, and for a moment when they come back into sight.)
      instanceData[io + 36] = p.own ? p.nearEye && from ? p.nearEye.fade : 1 : Math.max(0, Math.min(1, (drawRadius - distCells) / (FADE_BAND * drawRadius)))
      // Preserve chosen player skins and recognisable work uniforms. Use
      // identity rather than draw order, including when crowd slots change.
      const vary = !p.own && !p.avatar && !p.sfSpecialist && !model.asset.name.startsWith('npc-s')
      instanceData[io + 37] = vary ? (chance(p.seed, 1565) - 0.5) * 0.88 : 0
      instanceData[io + 38] = vary ? chance(p.seed, 1566) : 0
      // Street pedestrians carry the result of their overhead awning probe.
      const sheltered = (p as Person & { sheltered?: boolean }).sheltered
      instanceData[io + 39] = p.umbrella || p.inCar || sheltered ? 0 : 1
      instanceData[io + 40] = p.ghost ?? 0
      const corner = p.nearEye && from ? pictureCorner(from) : 0
      instanceData[io + 41] = corner || CHAR_NEAR_FADE_END
      instanceData[io + 42] = corner ? corner + OWN_NEAR_FADE : CHAR_NEAR_FADE_START
      if (!p.own && distCells > farthestDrawing) farthestDrawing = distCells

      if (p.own && p.carEntry?.brace && !clipOverride) {
        brace = { player: inst, driver: p.carEntry.brace.seed, offset: jointCursor * 16, weight: p.carEntry.brace.weight }
      }
      currJointData.set(inst.currJoints, jointCursor * 16)
      prevJointData.set(inst.prevJoints, jointCursor * 16)
      if (model.followers) {
        poseFollowers(model.followers, currJointData, jointCursor * 16)
        poseFollowers(model.followers, prevJointData, jointCursor * 16)
      }
      if (p.own && p.shoeContacts && p.footGround) {
        sampleShoeContacts(p.shoeContacts, cacheSupportSkin(model.asset), currJointData, jointCursor * 16, inst.model, anchorScratch, p.footGround)
      }
      jointCursor += jCount

      queued.push({ vertexBase: 0, model, slot, seed: p.seed, own: Boolean(p.own), lod, pose, far: distCells - (p.inCar ? IN_CAR : 0), hidden: Boolean(p.inCar || p.inCabin) })
      if (!p.own) npcQueuedCount++
      lastDrawnTris += meshAt(model, lod).triangleCount
      if (p.own) {
        playerInst = inst; playerDrawn = frameNo
        lastPlayerClip = pose.activeClipName
        lastPlayerUpperClip = pose.upperClipName
        lastPlayerTime = pose.activeTime
      }
      return 'skinned'
    },
    drawnBody(seed) {
      const inst = animInstances.get(seed === 'own' ? ownSeed : seed)
      return inst && inst.seenFrame >= frameNo - 1 ? drawnBodyOf(inst) : null
    },
    drawnJoints(seed) {
      const inst = animInstances.get(seed === 'own' ? ownSeed : seed)
      return inst && inst.seenFrame >= frameNo - 1 ? drawnJointsOf(inst) : null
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
          const own = queued.find((q) => q.own)?.model.followers
          if (own) poseFollowers(own, currJointData, brace.offset)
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
      frameUniformData[FRAME_GI_ON + 3] = ghostPhase(frameNo, Boolean(temporal?.writeVelocity))
      giProbedCount = 0

      device.queue.writeBuffer(gpu.frameUniform, 0, frameUniformData)
      for (const q of queued) {
        const ghost = q.slot * INSTANCE_FLOATS + 40
        if (instanceData[ghost] > 0 && ghostReady(gpu, q, to.format, Boolean(temporal?.writeVelocity))) instanceData[ghost] *= -1
      }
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
        if (instanceData[q.slot * INSTANCE_FLOATS + 40] < 0) continue
        const m = q.model
        const mesh = meshAt(m, q.lod)
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          if (!cached) pass.setVertexBuffer(1, m.skinBuf)
          pass.setVertexBuffer(2, m.aoBuf)
          lastModel = m
        }
        if (cached) pass.setVertexBuffer(1, cache!.buffer, q.vertexBase * 48)
        if (mesh.buf !== lastIndexBuf) {
          pass.setIndexBuffer(mesh.buf, 'uint32')
          lastIndexBuf = mesh.buf
        }
        const prims = mesh.primitives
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
    ghosts(out) {
      if (!gpu || !preparedFormat || !preparedPanes) return
      const g = gpu, fmt = preparedFormat, panes = preparedPanes, kind = preparedWriteVel ? 'vel' : 'lit'
      for (const q of queued) if (instanceData[q.slot * INSTANCE_FLOATS + 40] < 0) out.push({ far: q.far, draw(pass) {
        pass.setBindGroup(0, g.group0)
        pass.setBindGroup(1, worldGroupFor(g, panes))
        for (const draw of ['under', 'ghost'] as const) drawBody(pass, g, q, `${draw}-${kind}`, fmt)
      } })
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
        const mesh = meshAt(m, q.lod)
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          if (!cached) pass.setVertexBuffer(1, m.skinBuf)
          pass.setVertexBuffer(2, m.aoBuf)
          lastModel = m
        }
        if (cached) pass.setVertexBuffer(1, cache!.buffer, q.vertexBase * 48)
        if (mesh.buf !== lastIndexBuf) {
          pass.setIndexBuffer(mesh.buf, 'uint32')
          lastIndexBuf = mesh.buf
        }
        const prims = mesh.primitives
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
        // A body more than half faded out (#1097) or in far LOD 2 (#1497) casts no dynamic sun shadow, nor does a ghost
        // (ghost-look.ts): people.ts lays a thin one of its own under it.
        const mask =
          queued[i].lod >= 2 || instanceData[io + 36] < 0.5 || Math.abs(instanceData[io + 40]) > 0.5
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
      let cut = false
      pass.setPipeline(gpu.shadowPipeline)
      pass.setBindGroup(0, gpu.group0)
      pass.setBindGroup(1, shadowGroupCache.groups[cascade])
      let lastModel: GpuCharacterModel | null = null
      for (let i = 0; i < queued.length; i++) {
        if (!(shadowCascades[i] & bit)) continue
        const q = queued[i]
        const m = q.model
        // The pack's first lighter level is plenty for a shadow, even for the player in full detail (#2498).
        const mesh = m.levels[0] ?? meshAt(m, 0)
        if (m !== lastModel) {
          pass.setVertexBuffer(0, m.staticBuf)
          pass.setVertexBuffer(1, m.skinBuf)
          pass.setIndexBuffer(mesh.buf, 'uint32')
          lastModel = m
        }
        for (let pi = 0; pi < mesh.primitives.length; pi++) {
          const prim = mesh.primitives[pi]
          const casts = shadowOf((m.asset.materials[prim.materialIndex] ?? m.asset.materials[0])?.alphaMode)
          if (casts === 'none') continue
          if (cut !== (casts === 'cut')) {
            cut = casts === 'cut'
            pass.setPipeline(cut ? gpu.shadowCutPipeline : gpu.shadowPipeline)
          }
          if (cut) pass.setBindGroup(2, (m.materials[prim.materialIndex] ?? m.materials[0]).group)
          pass.drawIndexed(prim.indexCount, 1, prim.firstIndex, 0, q.slot)
        }
      }
    },
    selfLit: (eye, out) => rodsOf(eye, out, answersForSun),
    reflected: (eye, out) => rodsOf(eye, out, showsInPicture),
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
        if (!giProbe) {
          const ready = charGiProbeResolved.get(device)
          if (ready) {
            try {
              attachGiProbe(g, ready)
            } catch (err) {
              giProbeBuilding = true
              lastError = `GI probe: ${err instanceof Error ? err.message : String(err)}`
            }
          } else if (!giProbeBuilding) {
            void buildGiProbe(g)
          }
        }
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
    get emotes() { return emotes },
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
        if (backupAvatarId === id) backupAvatarId = null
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
        backupAvatarId = null
        npcDefaultId = null
      }
    },
    destroy() {
      destroyed = true
      for (const ac of activeFetches) {
        ac.abort(new DOMException('character renderer destroyed', 'AbortError'))
      }
      activeFetches.clear()
      lastProgressById.clear()
      blockingLoads.clear()
      for (const m of models.values()) destroyModel(m)
      models.clear()
      loading.clear()
      animInstances.clear()
      npcMap.clear()
      npcClips.clear()
      evictedUntil.clear()
      playerAvatarId = null
      backupAvatarId = null
      npcDefaultId = null
      worldGroupCache = null
      shadowGroupCache = null
      giCascadeGroups = null
      if (giProbe) {
        giProbe.uniform.destroy()
        giProbe = null
      }
      giProbeBuilding = false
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
        gpu = null
      }
      gpuInitPromise = null
    },
  }
}
