// Unified skinned animated character asset format (`CHR1`) and zero-dependency glTF 2.0 `.glb` loader.
//
// Both packed game-ready `.chr` files (`CHR1`, built by `engine/sf/character-pack.mjs`) and raw rigged `.glb`
// files (such as exports from Just Add Z / Mixamo / Blender / Tripo) decode into one `CharacterAsset` structure
// in Voxelwright's canonical character frame:
//   - Units: world cells (10 cm = 1 cell; default standing height 17.6 cells = 1.76 m, matching `person.ts`)
//   - Axes: right-handed Y-up, facing -Z (north) at yaw = 0, +X right, feet grounded at Y = 0
//   - Vertex buffer 0 (48 B/vert): pos(f32x3), normal(f32x3), tangent(f32x4), uv(f32x2)
//   - Vertex buffer 1 (16 B/vert): joints(u16x4), weights(unorm16x4)

export const CHR_MAGIC = 'CHR1'
export const CHR_VERSION = 1
/** Floats per static vertex (pos3 + normal3 + tangent4 + uv2 = 12 floats = 48 bytes). */
export const CHR_STATIC_FLOATS = 12
/** Default standing character height in world cells (1.76 m, matching `person.ts` `BODY` + `LEG`). */
export const DEFAULT_CHARACTER_HEIGHT_CELLS = 17.6
/** Maximum joints supported in one skin palette (fits comfortably in WebGPU storage/uniform limits). */
export const MAX_SKIN_JOINTS = 128

export type InterpMode = 'LINEAR' | 'STEP' | 'CUBICSPLINE'
export type AnimPath = 'translation' | 'rotation' | 'scale'

export type CanonicalClipKey =
  | 'idle'
  | 'walk'
  | 'stroll'
  | 'briskWalk'
  | 'run'
  | 'sprint'
  | 'jump'
  | 'fall'
  | 'jetHover'
  | 'jetCruise'
  | 'land'
  | 'crouch'
  | 'crouchWalk'
  | 'cower'
  | 'startle'
  | 'drive'
  | 'sit'
  | 'phoneRead'
  | 'film'
  | 'yell'
  | 'idleFidget1'
  | 'idleFidget2'
  | 'wave'
  | 'cheer'
  | 'clap'
  | 'dance'
  | 'strike'
  | 'kick'
  | 'aim'
  | 'throw'
  | 'hit'
  | 'hitArmed'
  | 'hitUnarmed'
  | 'pistolHold2h'
  | 'pistolAim2h'
  | 'pistolLower'
  | 'pistolFire67'
  | 'pistolFireDeagle'
  | 'pistolAim1h'
  | 'pistolFire1h'
  | 'rifleHold'
  | 'rifleAim'
  | 'rifleFire'
  | 'awpFire'
  | 'pistolDraw'
  | 'rifleDraw'
  | 'pistolHolster'
  | 'rifleHolster'
  | 'pistolSwap'
  | 'rifleToPistol'
  | 'pistolToRifle'
  | 'vaultLow'
  | 'vaultSpeed'
  | 'vaultKong'
  | 'vaultStep'
  | 'mantleRun'
  | 'mantleHigh'
  | 'wallClimb'
  | 'wallUp'
  | 'ledgeHang'
  | 'ledgeClimb'
  | 'ledgeHop'
  | 'shimmyL'
  | 'shimmyR'
  | 'dropRoll'
  | 'landHeavy'
  | 'leap'
  | 'slide'
  | 'hoodSlide'
  | 'coverStand'
  | 'coverSideL'
  | 'coverSideR'
  | 'coverLow'
  | 'coverLowL'
  | 'coverLowR'
  | 'getUpProne'
  | 'getUpSupine'
  | 'carOpen'
  | 'carPull'
  | 'carEnter'
  | 'carOpenRight'
  | 'carEnterRight'

export interface CharacterImage {
  readonly mimeType: string
  readonly bytes: Uint8Array<ArrayBuffer>
}

export interface CharacterMaterial {
  readonly name: string
  readonly baseColorFactor: readonly [number, number, number, number]
  readonly metallicFactor: number
  readonly roughnessFactor: number
  readonly baseColorImage: number // -1 if none
  readonly normalImage: number // -1 if none
  readonly metallicRoughnessImage: number // -1 if none
  readonly emissiveImage: number // -1 if none
  readonly emissiveFactor: readonly [number, number, number]
  readonly alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'
  readonly alphaCutoff: number
  readonly doubleSided: boolean
  /** Ambient occlusion in the red channel of this image, usually the roughness and metal one's own (#2498). Absent on older packs. */
  readonly occlusionImage?: number
}

/**
 * What a surface is made of (#2498), one byte per vertex in `materialIds`, so that one draw can hold several and a
 * shader can still tell them apart. The numbers are stored in packs: add at the end, never reorder.
 */
export const SURFACES = ['none', 'skin', 'eye', 'hair', 'nylon', 'cotton', 'rib', 'cargo', 'rubber', 'metal', 'leather', 'lace', 'cornea', 'lash'] as const
export type SurfaceName = (typeof SURFACES)[number]
/** The surface a material's name asks for: `nylon`, `nylon.001` or `jacket:nylon`. 0 when it names none. */
export function surfaceId(materialName: string): number {
  const word = materialName.toLowerCase().replace(/\.\d+$/, '').split(/[^a-z]+/).filter(Boolean).pop() ?? ''
  return Math.max(0, (SURFACES as readonly string[]).indexOf(word))
}

/** A lighter index list over the same vertices, for further away (#2498). */
export interface CharacterLevel {
  readonly indices: Uint32Array<ArrayBuffer>
  readonly primitives: readonly CharacterPrimitive[]
  readonly triangleCount: number
}

/**
 * What a part of a person is worn as (#2498), from the skin out. A part fills one slot, and everything drawn for it lies in
 * runs of its own, so another jacket replaces the one in `top` without touching the head, the hands or the shoes.
 */
export const SLOTS = ['head', 'body', 'hair', 'under', 'top', 'bottom', 'shoes'] as const
export type SlotName = (typeof SLOTS)[number]
export interface CharacterSlot {
  readonly slot: SlotName
  /** The part that fills it: `jacket`. */
  readonly part: string
  readonly materialIndex: number
  /** First index and count in the mesh's own list, then in each lighter level's. */
  readonly spans: readonly (readonly [firstIndex: number, indexCount: number])[]
}

/** A joint no clip turns: it takes the turn of another joint, about its own pivot (character-followers.ts). */
export interface CharacterFollower {
  /** Index into `jointNodes`. */
  readonly joint: number
  /** The joint whose turn away from its rest it takes, also an index into `jointNodes`. */
  readonly source: number
  /** How much of that turn: 1 is all of it. */
  readonly gain: number
}

export interface CharacterPrimitive {
  readonly firstIndex: number
  readonly indexCount: number
  readonly materialIndex: number
}

export interface CharacterNode {
  readonly name: string
  readonly parent: number // -1 for root
  readonly translation: readonly [number, number, number]
  readonly rotation: readonly [number, number, number, number]
  readonly scale: readonly [number, number, number]
}

export interface CharacterChannel {
  readonly node: number
  readonly path: AnimPath
  readonly interpolation: InterpMode
  readonly times: Float32Array<ArrayBuffer>
  readonly values: Float32Array<ArrayBuffer>
}

export interface CharacterClip {
  readonly name: string
  readonly duration: number
  readonly channels: readonly CharacterChannel[]
}

export interface SemanticBones {
  readonly hips: number // node index, -1 if not found
  readonly spine: number
  /** The uppermost joint of the back, that the arms and the neck hang from. */
  readonly chest: number
  readonly head: number
  readonly headTop: number
  readonly leftHand: number
  readonly rightHand: number
  readonly leftFoot: number
  readonly rightFoot: number
}

export interface CharacterBounds {
  readonly heightCells: number
  readonly minYCells: number
  readonly maxYCells: number
  readonly radiusCells: number
  /** Seated hip Y in character-local cells (estimated from Drive/Sit clip or bind hips). */
  readonly seatHipYCells: number
  /** Standing hip Y in character-local cells. */
  readonly standHipYCells: number
}

export interface CharacterAsset {
  readonly name: string
  readonly source: string
  /** Static vertex stream: `vertexCount * 12` floats (`pos3, nrm3, tan4, uv2`). */
  readonly staticVertices: Float32Array<ArrayBuffer>
  /** Joint indices: `vertexCount * 4` uint16s into `jointNodes`. */
  readonly skinJoints: Uint16Array<ArrayBuffer>
  /** Joint weights: `vertexCount * 4` uint16s normalized to `[0..65535]` (`unorm16x4`). */
  readonly skinWeights: Uint16Array<ArrayBuffer>
  /** Triangle list indices (`uint32`). */
  readonly indices: Uint32Array<ArrayBuffer>
  /**
   * Per-vertex ambient occlusion baked in the bind pose at pack time (`engine/sf/character-ao.mjs`, #1066): one byte per
   * vertex, 255 = sees all the sky over its surface. Absent on a raw `.glb` and on packs made before the bake.
   */
  readonly ao?: Uint8Array<ArrayBuffer>
  /** What each vertex is made of: an index into `SURFACES` (#2498). Absent on older packs. */
  readonly materialIds?: Uint8Array<ArrayBuffer>
  /** Lighter levels, nearest first; the mesh's own `indices` are the level before them (#2498). */
  readonly levels?: readonly CharacterLevel[]
  /** Joints that follow others, parents before children (#2498). */
  readonly followers?: readonly CharacterFollower[]
  /** Which part of the person each run of triangles belongs to (#2498). */
  readonly slots?: readonly CharacterSlot[]
  /** Written small: 16-bit vertices and shared clip times (#2498). Read back as the same arrays, to within 0.02 mm. */
  readonly compact?: boolean
  readonly vertexCount: number
  readonly triangleCount: number
  readonly primitives: readonly CharacterPrimitive[]
  readonly materials: readonly CharacterMaterial[]
  readonly images: readonly CharacterImage[]
  readonly nodes: readonly CharacterNode[]
  /** Node indices in topological parent-before-child evaluation order. */
  readonly evalOrder: Int32Array<ArrayBuffer>
  /** Maps skin joint index `0..jointCount-1` -> index in `nodes`. */
  readonly jointNodes: Int32Array<ArrayBuffer>
  /** Column-major 4x4 inverse bind matrices (`jointCount * 16` floats). */
  readonly inverseBindMatrices: Float32Array<ArrayBuffer>
  /** Column-major 4x4 normalization matrix mapping glTF scene root -> Voxelwright local cells (Y-up, -Z fwd, feet Y=0). */
  readonly rootNorm: Float32Array<ArrayBuffer>
  /** Bind-pose mesh node transform in glTF scene space (used for unskinned fallback if `jointNodes.length === 0`). */
  readonly bindMeshMatrix: Float32Array<ArrayBuffer>
  readonly clips: readonly CharacterClip[]
  /** Canonical clip slot -> index into `clips`. */
  readonly clipAliases: Readonly<Partial<Record<CanonicalClipKey, number>>>
  /** Precomputed lowercased clip name -> index into `clips` for zero-GC runtime lookup. */
  readonly clipNameLookup: ReadonlyMap<string, number>
  readonly bones: SemanticBones
  /** Per-node flag (`1` = Spine or descendant: torso, head, arms, hands) for upper-body layered blending. */
  readonly upperBodyMask: Uint8Array<ArrayBuffer>
  /** Rig-agnostic 3x3 right-hand local basis `[rx,ry,rz, ux,uy,uz, bx,by,bz]` mapping hand bone -> `weapon-pose.ts` `handR`. */
  readonly rightHandBasis: Float32Array<ArrayBuffer>
  /** Distance (world cells) along the right-hand finger axis from wrist joint to palm weapon grip. */
  readonly rightHandPalmOffset: number
  readonly bounds: CharacterBounds
}

// ── Minimal 4x4 column-major & quaternion helpers (float64 for normalization precision) ──

function mul4(a: ArrayLike<number>, b: ArrayLike<number>, out = new Float64Array(16)): Float64Array {
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3]
    out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function trsToMat4(
  t: readonly [number, number, number],
  q: readonly [number, number, number, number],
  s: readonly [number, number, number],
): Float64Array {
  const [x, y, z, w] = q
  const len = Math.hypot(x, y, z, w) || 1
  const nx = x / len, ny = y / len, nz = z / len, nw = w / len
  const x2 = nx + nx, y2 = ny + ny, z2 = nz + nz
  const xx = nx * x2, xy = nx * y2, xz = nx * z2
  const yy = ny * y2, yz = ny * z2, zz = nz * z2
  const wx = nw * x2, wy = nw * y2, wz = nw * z2
  return new Float64Array([
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ])
}

function decomposeMat4(m: readonly number[]): {
  t: [number, number, number]
  q: [number, number, number, number]
  s: [number, number, number]
} {
  const t: [number, number, number] = [m[12], m[13], m[14]]
  let sx = Math.hypot(m[0], m[1], m[2])
  let sy = Math.hypot(m[4], m[5], m[6])
  let sz = Math.hypot(m[8], m[9], m[10])
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5])
  if (det < 0) sx = -sx
  const invX = sx !== 0 ? 1 / sx : 0
  const invY = sy !== 0 ? 1 / sy : 0
  const invZ = sz !== 0 ? 1 / sz : 0
  const r00 = m[0] * invX, r10 = m[1] * invX, r20 = m[2] * invX
  const r01 = m[4] * invY, r11 = m[5] * invY, r21 = m[6] * invY
  const r02 = m[8] * invZ, r12 = m[9] * invZ, r22 = m[10] * invZ
  const trace = r00 + r11 + r22
  let qx: number, qy: number, qz: number, qw: number
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1)
    qw = 0.25 / s
    qx = (r21 - r12) * s
    qy = (r02 - r20) * s
    qz = (r10 - r01) * s
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r00 - r11 - r22))
    qw = (r21 - r12) / s
    qx = 0.25 * s
    qy = (r01 + r10) / s
    qz = (r02 + r20) / s
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r11 - r00 - r22))
    qw = (r02 - r20) / s
    qx = (r01 + r10) / s
    qy = 0.25 * s
    qz = (r12 + r21) / s
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r22 - r00 - r11))
    qw = (r10 - r01) / s
    qx = (r02 + r20) / s
    qy = (r12 + r21) / s
    qz = 0.25 * s
  }
  const ql = Math.hypot(qx, qy, qz, qw) || 1
  return { t, q: [qx / ql, qy / ql, qz / ql, qw / ql], s: [sx, sy, sz] }
}

/** Topological parent-before-child order for a node list. */
export function buildEvalOrder(nodes: readonly { parent: number }[]): Int32Array<ArrayBuffer> {
  const n = nodes.length
  const order = new Int32Array(n)
  const visited = new Uint8Array(n)
  let out = 0
  const visit = (i: number) => {
    if (visited[i]) return
    visited[i] = 1
    const p = nodes[i].parent
    if (p >= 0 && p < n && !visited[p]) visit(p)
    order[out++] = i
  }
  for (let i = 0; i < n; i++) visit(i)
  return order
}

// ── Semantic bone detection (Mixamo / Rigify / Humanoid / generic) ──

/** Builds a zero-GC lowercased exact-name lookup map for a character's clips. */
export function buildClipNameLookup(clips: readonly { readonly name: string }[]): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = 0; i < clips.length; i++) {
    const low = clips[i].name.trim().toLowerCase()
    if (low && !map.has(low)) map.set(low, i)
  }
  return map
}

/**
 * Derives a rig-agnostic right-hand local basis `[r(3), u(3), b(3)]` (mapping the hand bone's local axes
 * into `weapon-pose.ts`'s right-handed convention: `-u` = barrel along fingers, `-b` = gun up out of thumb,
 * `r = u x b` right-handed det = +1) from child finger/thumb bones (or forearm direction fallback).
 * Works for Mixamo (`r=-Z, u=-Y, b=-X`), Rigify, Blender, Tripo, and generic humanoid rigs.
 */
export function detectRightHandBasis(
  nodes: readonly CharacterNode[],
  bones: SemanticBones,
  bounds: CharacterBounds,
): { basis: Float32Array<ArrayBuffer>; palmOffset: number } {
  const palmOffset = Math.max(0.4, Math.min(1.2, (bounds.heightCells || DEFAULT_CHARACTER_HEIGHT_CELLS) * 0.042))
  const fallback = new Float32Array([0, 0, -1, 0, -1, 0, -1, 0, 0])
  const rh = bones.rightHand
  if (rh < 0 || rh >= nodes.length) return { basis: fallback, palmOffset }

  let fwdX = 0, fwdY = 0, fwdZ = 0, hasFwd = false, hasPreferredFwd = false
  let thumbX = 0, thumbY = 0, thumbZ = 0, hasThumb = false

  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i]
    if (nd.parent !== rh) continue
    const t = nd.translation
    const len = Math.hypot(t[0], t[1], t[2])
    if (len < 1e-5) continue
    const n = normBoneName(nd.name)
    if (n.includes('thumb')) {
      if (!hasThumb) {
        thumbX = t[0] / len; thumbY = t[1] / len; thumbZ = t[2] / len
        hasThumb = true
      }
    } else if (!hasPreferredFwd && (!hasFwd || n.includes('middle') || n.includes('index') || n.includes('finger') || n.includes('tip'))) {
      fwdX = t[0] / len; fwdY = t[1] / len; fwdZ = t[2] / len
      hasFwd = true
      if (n.includes('middle') || n.includes('index')) hasPreferredFwd = true
    }
  }

  if (!hasFwd) {
    const t = nodes[rh].translation
    const len = Math.hypot(t[0], t[1], t[2])
    if (len > 1e-5) {
      fwdX = t[0] / len; fwdY = t[1] / len; fwdZ = t[2] / len
      hasFwd = true
    } else {
      fwdX = 0; fwdY = 1; fwdZ = 0
    }
  }

  let upX = hasThumb ? thumbX : 1
  let upY = hasThumb ? thumbY : 0
  let upZ = hasThumb ? thumbZ : 0
  const dot = upX * fwdX + upY * fwdY + upZ * fwdZ
  upX -= fwdX * dot; upY -= fwdY * dot; upZ -= fwdZ * dot
  let upLen = Math.hypot(upX, upY, upZ)
  if (upLen < 1e-4) {
    upX = Math.abs(fwdX) < 0.8 ? 1 : 0
    upY = Math.abs(fwdX) < 0.8 ? 0 : 1
    upZ = 0
    const d2 = upX * fwdX + upY * fwdY + upZ * fwdZ
    upX -= fwdX * d2; upY -= fwdY * d2; upZ -= fwdZ * d2
    upLen = Math.hypot(upX, upY, upZ) || 1
  }
  upX /= upLen; upY /= upLen; upZ /= upLen

  const ux = -fwdX, uy = -fwdY, uz = -fwdZ
  const bx = -upX, by = -upY, bz = -upZ
  const rx = uy * bz - uz * by
  const ry = uz * bx - ux * bz
  const rz = ux * by - uy * bx
  const rl = Math.hypot(rx, ry, rz) || 1
  const basis = new Float32Array([rx / rl, ry / rl, rz / rl, ux, uy, uz, bx, by, bz])
  return { basis, palmOffset }
}

/** The most lighter meshes a pack may hold. */
const LEVELS_MOST = 4

function validateMeshBounds(
  vertexCount: number,
  indices: Uint32Array,
  primitives: readonly CharacterPrimitive[],
  nodesLen: number,
  jointNodes: Int32Array,
  skinJoints: Uint16Array,
  label: string,
): void {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error(`${label}: invalid vertex count (${vertexCount})`)
  }
  if (jointNodes.length > MAX_SKIN_JOINTS) {
    throw new Error(`${label}: skin has ${jointNodes.length} joints (max ${MAX_SKIN_JOINTS})`)
  }
  for (let j = 0; j < jointNodes.length; j++) {
    if (jointNodes[j] < 0 || jointNodes[j] >= nodesLen) {
      throw new Error(`${label}: jointNodes[${j}]=${jointNodes[j]} out of range [0..${nodesLen - 1}]`)
    }
  }
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= vertexCount) {
      throw new Error(`${label}: triangle index[${i}]=${indices[i]} out of range (vertexCount=${vertexCount})`)
    }
  }
  for (let p = 0; p < primitives.length; p++) {
    const pr = primitives[p]
    if (pr.firstIndex < 0 || pr.indexCount < 0 || pr.firstIndex + pr.indexCount > indices.length) {
      throw new Error(`${label}: primitive[${p}] range [${pr.firstIndex}..${pr.firstIndex + pr.indexCount}] exceeds indices (${indices.length})`)
    }
  }
  const maxJoint = Math.max(0, jointNodes.length - 1)
  if (skinJoints.length < vertexCount * 4) {
    throw new Error(`${label}: skinJoints length ${skinJoints.length} < ${vertexCount * 4}`)
  }
  if (jointNodes.length > 0) {
    for (let i = 0; i < vertexCount * 4; i++) {
      if (skinJoints[i] > maxJoint) {
        throw new Error(`${label}: skinJoints[${i}]=${skinJoints[i]} exceeds max joint ${maxJoint}`)
      }
    }
  }
}

function normBoneName(name: string): string {
  return name.toLowerCase().replace(/^mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
}

function findBone(nodes: readonly { name: string }[], exact: readonly string[], partial: readonly string[]): number {
  for (const want of exact) {
    for (let i = 0; i < nodes.length; i++) {
      if (normBoneName(nodes[i].name) === want) return i
    }
  }
  for (const want of partial) {
    for (let i = 0; i < nodes.length; i++) {
      if (normBoneName(nodes[i].name).includes(want)) return i
    }
  }
  return -1
}

export function detectSemanticBones(nodes: readonly { name: string }[]): SemanticBones {
  return {
    hips: findBone(nodes, ['hips', 'pelvis', 'root'], ['hips', 'pelvis']),
    spine: findBone(nodes, ['spine', 'spine1', 'abdomen', 'chest'], ['spine']),
    chest: findBone(nodes, ['spine2', 'spine03', 'upperchest', 'chest', 'spine1', 'spine'], ['spine2', 'chest', 'spine']),
    head: findBone(nodes, ['head'], ['head']),
    headTop: findBone(nodes, ['headtopend', 'headend'], ['headtop']),
    leftHand: findBone(nodes, ['lefthand', 'handl', 'lhand'], ['lefthand', 'handl']),
    rightHand: findBone(nodes, ['righthand', 'handr', 'rhand'], ['righthand', 'handr']),
    leftFoot: findBone(nodes, ['leftfoot', 'footl', 'lfoot'], ['leftfoot', 'footl']),
    rightFoot: findBone(nodes, ['rightfoot', 'footr', 'rfoot'], ['rightfoot', 'footr']),
  }
}

/** Marks `spine` and all of its descendant nodes (`1`) for upper-body layered combat animation blending. */
export function buildUpperBodyMask(nodes: readonly { parent: number }[], spineNode: number): Uint8Array<ArrayBuffer> {
  const mask = new Uint8Array(nodes.length)
  if (spineNode < 0 || spineNode >= nodes.length) return mask
  mask[spineNode] = 1
  for (let i = 0; i < nodes.length; i++) {
    let cur = nodes[i].parent
    let guard = 0
    while (cur >= 0 && cur < nodes.length && guard++ < nodes.length) {
      if (cur === spineNode) { mask[i] = 1; break }
      cur = nodes[cur].parent
    }
  }
  return mask
}

// ── Canonical clip alias resolver ──

const CLIP_PATTERNS: readonly (readonly [CanonicalClipKey, readonly RegExp[]])[] = [
  ['crouchWalk', [/crouch.*walk/i, /sneak.*walk/i, /crouch.*move/i]],
  ['crouch', [/^crouch$/i, /crouch.*idle/i, /sneak/i]],
  ['sprint', [/^sprint/i, /fast.*run/i, /dash/i]],
  ['run', [/^run$/i, /^running/i, /\brun\b/i, /jog/i]],
  ['stroll', [/^standard walk$/i]],
  ['walk', [/^walk$/i, /^walking/i, /\bwalk\b/i]],
  ['idle', [/^idle$/i, /standing.*idle/i, /breathing.*idle/i, /\bidle\b/i, /stand/i]],
  ['jump', [/^jump$/i, /jumping/i, /\bjump\b/i, /leap/i]],
  ['fall', [/^fall$/i, /falling/i, /airborne/i, /freefall/i, /^fall loop$/i]],
  ['jetHover', [/^jet hover$/i]],
  ['jetCruise', [/^jet cruise$/i]],
  ['land', [/^soft landing$/i, /\blanding\b/i, /^land$/i]],
  ['cower', [/^cower$/i, /cower/i, /^duck$/i]],
  ['startle', [/^startle$/i, /startle/i]],
  ['drive', [/^driving$/i, /^drive$/i, /driving/i, /steering/i]],
  ['sit', [/^sit$/i, /^sitting/i, /seated/i]],
  ['phoneRead', [/^texting while standing$/i, /^phone read$/i]],
  ['film', [/^film phone$/i, /\bfilm\b/i, /filming/i]],
  ['yell', [/^yell confront$/i, /^yell$/i, /confront/i]],
  ['idleFidget1', [/^idle look around$/i, /idle.*look/i]],
  ['idleFidget2', [/^idle stretch$/i, /idle.*stretch/i]],
  ['wave', [/^wave$/i, /waving/i, /\bwave\b/i, /greet/i]],
  ['cheer', [/cheer/i, /celebrat/i, /victory/i]],
  ['clap', [/clap/i, /applau/i]],
  ['dance', [/dance/i, /dancing/i]],
  ['strike', [/punch/i, /strike/i, /slash/i, /attack/i, /melee/i]],
  ['kick', [/kick/i]],
  ['throw', [/throw/i, /toss/i]],
  // Combat weapon hold / aim / fire
  ['pistolFire67', [/6[- ]?7.*fire/i, /five[- ]?seven.*fire/i, /pistol.*fire.*two.*hand/i, /pistol.*shot.*two.*hand/i]],
  ['pistolFireDeagle', [/deagle.*fire/i, /heavy.*pistol.*fire/i]],
  ['pistolFire1h', [/pistol.*fire.*right/i, /pistol.*fire.*1h/i, /one.*hand.*fire/i, /^shooting pistol$/i]],
  ['pistolAim1h', [/pistol.*aim.*right/i, /pistol.*aim.*1h/i, /one.*hand.*aim/i]],
  ['pistolAim2h', [/pistol.*aim.*two/i, /pistol.*aim/i]],
  ['pistolHold2h', [/pistol.*hold.*two/i, /pistol.*hold/i, /pistol.*carry/i, /^pistol idle(?: \(\d+\))?$/i]],
  ['pistolLower', [/pistol.*lower/i, /pistol.*stow/i]],
  ['awpFire', [/awp.*fire/i, /sniper.*fire/i]],
  ['rifleFire', [/^rifle.*fire/i, /\brifle.*fire\b/i, /ak.*fire/i, /^firing rifle$/i]],
  ['rifleAim', [/^rifle.*aim/i, /\brifle.*aim\b/i]],
  ['rifleHold', [/^rifle.*hold/i, /\brifle.*hold\b/i, /rifle.*carry/i, /^rifle idle$/i]],
  // Weapon draw / holster / swap transitions
  ['rifleToPistol', [/rifle.*to.*pistol/i]],
  ['pistolToRifle', [/pistol.*to.*rifle/i]],
  ['pistolSwap', [/pistol.*swap/i]],
  ['pistolDraw', [/pistol.*draw/i, /pistol.*equip/i]],
  ['rifleDraw', [/rifle.*draw/i, /rifle.*equip/i]],
  ['pistolHolster', [/pistol.*holster/i]],
  ['rifleHolster', [/rifle.*holster/i]],
  // Damage, cover vault & prone get-up
  ['hitArmed', [/hit.*reaction.*armed/i, /hit.*reaction/i]],
  ['hitUnarmed', [/^unarmed hit$/i, /hit.*unarmed/i, /unarmed.*hit/i]],
  ['hit', [/^hit$/i, /hit.*reaction/i, /impact/i, /flinch/i]],
  ['vaultLow', [/^vault low cover$/i, /vault.*low/i, /\bvault\b/i]],
  // Getting over, onto and off things (#2498): one take each, by its whole name.
  ['vaultSpeed', [/^vault speed$/i]],
  ['vaultKong', [/^vault kong$/i]],
  ['vaultStep', [/^vault step$/i]],
  ['mantleRun', [/^mantle run$/i]],
  ['mantleHigh', [/^mantle high$/i]],
  ['wallClimb', [/^wall climb$/i]],
  ['wallUp', [/^wall up$/i]],
  ['ledgeHang', [/^ledge hang$/i]],
  ['ledgeClimb', [/^ledge climb up$/i]],
  ['ledgeHop', [/^ledge hop up$/i]],
  ['shimmyL', [/^ledge shimmy left$/i]],
  ['shimmyR', [/^ledge shimmy right$/i]],
  ['dropRoll', [/^drop roll$/i]],
  ['landHeavy', [/^land heavy$/i]],
  ['leap', [/^running leap$/i]],
  ['slide', [/^slide$/i]],
  ['hoodSlide', [/^hood slide$/i]],
  // Taking cover (#2568), its back to it: still, and along it to its own left or right.
  ['coverStand', [/^cover lean$/i]],
  ['coverSideL', [/^cover side left$/i]],
  ['coverSideR', [/^cover side right$/i]],
  ['coverLow', [/^cover low$/i]],
  ['coverLowL', [/^cover low left$/i]],
  ['coverLowR', [/^cover low right$/i]],
  ['getUpSupine', [/get.*up.*supine/i]],
  ['getUpProne', [/get.*up.*prone/i, /get[- ]?up/i, /stand.*up/i]],
  // Physical car entry sequence (#1279)
  ['carOpen', [/^car[_ -]?open$/i, /open.*car.*door/i]],
  ['carPull', [/^car[_ -]?pull$/i, /pull.*driver/i, /car.*yank/i]],
  ['carEnter', [/^car[_ -]?enter$/i, /enter.*car/i]],
  ['aim', [/^aim$/i, /pistol.*aim/i, /rifle.*aim/i]],
]

export function resolveClipAliases(clips: readonly { name: string }[]): Partial<Record<CanonicalClipKey, number>> {
  const aliases: Partial<Record<CanonicalClipKey, number>> = {}
  for (const [key, patterns] of CLIP_PATTERNS) {
    let found = -1
    for (const rx of patterns) {
      for (let i = 0; i < clips.length; i++) {
        if (rx.test(clips[i].name.trim())) { found = i; break }
      }
      if (found >= 0) break
    }
    if (found >= 0) aliases[key] = found
  }
  return aliases
}

// ── Tangent frame generator (orthogonalized per-vertex vec4f tangent + handedness) ──

export function computeTangents(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array,
  indices: Uint32Array,
): Float32Array<ArrayBuffer> {
  const vCount = positions.length / 3
  const tan1 = new Float32Array(vCount * 3)
  const tan2 = new Float32Array(vCount * 3)
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i], i1 = indices[i + 1], i2 = indices[i + 2]
    const x0 = positions[i0 * 3], y0 = positions[i0 * 3 + 1], z0 = positions[i0 * 3 + 2]
    const x1 = positions[i1 * 3], y1 = positions[i1 * 3 + 1], z1 = positions[i1 * 3 + 2]
    const x2 = positions[i2 * 3], y2 = positions[i2 * 3 + 1], z2 = positions[i2 * 3 + 2]
    const u0 = uvs[i0 * 2], v0 = uvs[i0 * 2 + 1]
    const u1 = uvs[i1 * 2], v1 = uvs[i1 * 2 + 1]
    const u2 = uvs[i2 * 2], v2 = uvs[i2 * 2 + 1]
    const dx1 = x1 - x0, dy1 = y1 - y0, dz1 = z1 - z0
    const dx2 = x2 - x0, dy2 = y2 - y0, dz2 = z2 - z0
    const du1 = u1 - u0, dv1 = v1 - v0
    const du2 = u2 - u0, dv2 = v2 - v0
    const det = du1 * dv2 - du2 * dv1
    if (Math.abs(det) < 1e-12) continue
    const r = 1 / det
    const sx = (dv2 * dx1 - dv1 * dx2) * r
    const sy = (dv2 * dy1 - dv1 * dy2) * r
    const sz = (dv2 * dz1 - dv1 * dz2) * r
    const tx = (du1 * dx2 - du2 * dx1) * r
    const ty = (du1 * dy2 - du2 * dy1) * r
    const tz = (du1 * dz2 - du2 * dz1) * r
    for (const idx of [i0, i1, i2]) {
      const o = idx * 3
      tan1[o] += sx; tan1[o + 1] += sy; tan1[o + 2] += sz
      tan2[o] += tx; tan2[o + 1] += ty; tan2[o + 2] += tz
    }
  }
  const out = new Float32Array(vCount * 4)
  for (let i = 0; i < vCount; i++) {
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2]
    const t1x = tan1[i * 3], t1y = tan1[i * 3 + 1], t1z = tan1[i * 3 + 2]
    const dotNT = nx * t1x + ny * t1y + nz * t1z
    let tx = t1x - nx * dotNT
    let ty = t1y - ny * dotNT
    let tz = t1z - nz * dotNT
    const tl = Math.hypot(tx, ty, tz)
    if (tl > 1e-6) {
      tx /= tl; ty /= tl; tz /= tl
    } else {
      // Degenerate UV: pick a stable orthogonal axis
      const ax = Math.abs(ny) < 0.9 ? 0 : 1, ay = Math.abs(ny) < 0.9 ? 1 : 0, az = 0
      tx = ny * az - nz * ay; ty = nz * ax - nx * az; tz = nx * ay - ny * ax
      const al = Math.hypot(tx, ty, tz) || 1
      tx /= al; ty /= al; tz /= al
    }
    const cx = ny * tx - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx
    const w = cx * tan2[i * 3] + cy * tan2[i * 3 + 1] + cz * tan2[i * 3 + 2] < 0 ? -1 : 1
    out[i * 4] = tx; out[i * 4 + 1] = ty; out[i * 4 + 2] = tz; out[i * 4 + 3] = w
  }
  return out
}

// ── Automatic canonical coordinate normalization (height, grounding, forward = -Z) ──

export interface NormalizeOptions {
  /** Target standing height in world cells (default `17.6` = 1.76 m). */
  readonly targetHeightCells?: number
  /** Extra yaw rotation in degrees around +Y applied after auto-facing (default `0`). */
  readonly faceOffsetDeg?: number
}

export function computeCharacterNormalization(
  nodes: readonly CharacterNode[],
  evalOrder: Int32Array,
  jointNodes: Int32Array,
  inverseBindMatrices: Float32Array,
  staticVertices: Float32Array,
  vertexCount: number,
  bindMeshMatrix: Float32Array,
  bones: SemanticBones,
  opts: NormalizeOptions & { clips?: readonly CharacterClip[]; clipAliases?: Readonly<Partial<Record<CanonicalClipKey, number>>> } = {},
): { rootNorm: Float32Array<ArrayBuffer>; bounds: CharacterBounds } {
  const targetHeight = opts.targetHeightCells ?? DEFAULT_CHARACTER_HEIGHT_CELLS
  const n = nodes.length

  // Build world matrices for bind pose (for mesh bounding box / height) AND reference animated pose (for facing).
  const bindWorld: Float64Array[] = new Array(n)
  for (let k = 0; k < evalOrder.length; k++) {
    const i = evalOrder[k]
    const nd = nodes[i]
    const local = trsToMat4(nd.translation, nd.rotation, nd.scale)
    bindWorld[i] = nd.parent >= 0 ? mul4(bindWorld[nd.parent], local) : local
  }

  // Reference animated pose: `idle`, else `walk`, else first clip at t=0.
  // Exporters like Just Add Z / Mixamo often bake a facing rotation into `Hips.rotation` in every clip
  // that differs from the T-pose bind orientation; measuring facing from the reference clip guarantees
  // animated characters always walk forward along `-Z` instead of 90 deg sideways.
  let poseWorld = bindWorld
  const clips = opts.clips
  if (clips && clips.length > 0) {
    const aliases = opts.clipAliases ?? resolveClipAliases(clips)
    const refIdx = aliases.idle ?? aliases.walk ?? aliases.run ?? 0
    const refClip = clips[refIdx]
    if (refClip && refClip.channels.length > 0) {
      const refT = nodes.map((nd) => [...nd.translation] as [number, number, number])
      const refR = nodes.map((nd) => [...nd.rotation] as [number, number, number, number])
      const refS = nodes.map((nd) => [...nd.scale] as [number, number, number])
      for (const ch of refClip.channels) {
        if (ch.node < 0 || ch.node >= n || ch.values.length === 0) continue
        const off = ch.interpolation === 'CUBICSPLINE' ? (ch.path === 'rotation' ? 4 : 3) : 0
        if (ch.path === 'translation' && ch.values.length >= off + 3) {
          refT[ch.node] = [ch.values[off], ch.values[off + 1], ch.values[off + 2]]
        } else if (ch.path === 'rotation' && ch.values.length >= off + 4) {
          refR[ch.node] = [ch.values[off], ch.values[off + 1], ch.values[off + 2], ch.values[off + 3]]
        } else if (ch.path === 'scale' && ch.values.length >= off + 3) {
          refS[ch.node] = [ch.values[off], ch.values[off + 1], ch.values[off + 2]]
        }
      }
      poseWorld = new Array(n)
      for (let k = 0; k < evalOrder.length; k++) {
        const i = evalOrder[k]
        const nd = nodes[i]
        const local = trsToMat4(refT[i], refR[i], refS[i])
        poseWorld[i] = nd.parent >= 0 ? mul4(poseWorld[nd.parent], local) : local
      }
    }
  }
  const world = poseWorld

  // Measure actual mesh bounds in glTF scene space using bind-pose mesh transform.
  // For skinned meshes in glTF, bind pose positions transformed by `bindMeshMatrix` (or identity if IBM already includes it)
  // match `bindWorld[joint] * IBM[joint] * pos`. Use the first joint's `bindWorld[j] * IBM[j]` if valid, else `bindMeshMatrix`.
  let refMat: ArrayLike<number> = bindMeshMatrix
  if (jointNodes.length > 0 && inverseBindMatrices.length >= 16) {
    const j0 = jointNodes[0]
    if (j0 >= 0 && j0 < n) {
      const ibm0 = inverseBindMatrices.subarray(0, 16)
      refMat = mul4(bindWorld[j0], ibm0)
    }
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  const step = vertexCount > 40_000 ? Math.max(1, Math.floor(vertexCount / 20_000)) : 1
  for (let i = 0; i < vertexCount; i += step) {
    const o = i * CHR_STATIC_FLOATS
    const px = staticVertices[o], py = staticVertices[o + 1], pz = staticVertices[o + 2]
    const wx = refMat[0] * px + refMat[4] * py + refMat[8] * pz + refMat[12]
    const wy = refMat[1] * px + refMat[5] * py + refMat[9] * pz + refMat[13]
    const wz = refMat[2] * px + refMat[6] * py + refMat[10] * pz + refMat[14]
    if (wx < minX) minX = wx
    if (wy < minY) minY = wy
    if (wz < minZ) minZ = wz
    if (wx > maxX) maxX = wx
    if (wy > maxY) maxY = wy
    if (wz > maxZ) maxZ = wz
  }
  if (!Number.isFinite(minY) || maxY - minY < 1e-5) {
    minX = -0.3; maxX = 0.3; minY = 0; maxY = 1.76; minZ = -0.3; maxZ = 0.3
  }
  const rawHeight = maxY - minY
  const scale = targetHeight / rawHeight

  // Auto-detect forward vector in XZ plane from skeleton bilateral symmetry & feet/toes.
  // In right-handed Y-up: right vector R = normalize(Right - Left), forward F = cross(+Y, R) = (R.z, 0, -R.x).
  let fx = 0, fz = 1 // glTF default forward is +Z if no skeleton hints exist
  const leftArm = findBone(nodes, ['leftarm', 'leftshoulder', 'leftupleg', 'upperarml'], ['leftarm', 'leftupleg'])
  const rightArm = findBone(nodes, ['rightarm', 'rightshoulder', 'rightupleg', 'upperarmr'], ['rightarm', 'rightupleg'])
  const leftToe = findBone(nodes, ['lefttoebase', 'toebasel', 'lefttoe'], ['lefttoe'])
  const rightToe = findBone(nodes, ['righttoebase', 'toebaser', 'righttoe'], ['righttoe'])

  let hasBilateral = false
  if (leftArm >= 0 && rightArm >= 0) {
    const rx = world[rightArm][12] - world[leftArm][12]
    const rz = world[rightArm][14] - world[leftArm][14]
    const rl = Math.hypot(rx, rz)
    if (rl > 1e-4) {
      // F = cross((0,1,0), (rx,0,rz)) = (rz, 0, -rx)
      fx = rz / rl
      fz = -rx / rl
      hasBilateral = true
    }
  }
  if (leftToe >= 0 && bones.leftFoot >= 0) {
    let tx = world[leftToe][12] - world[bones.leftFoot][12]
    let tz = world[leftToe][14] - world[bones.leftFoot][14]
    if (rightToe >= 0 && bones.rightFoot >= 0) {
      tx += world[rightToe][12] - world[bones.rightFoot][12]
      tz += world[rightToe][14] - world[bones.rightFoot][14]
    }
    const tl = Math.hypot(tx, tz)
    if (tl > 1e-4) {
      tx /= tl; tz /= tl
      if (!hasBilateral) {
        fx = tx; fz = tz
      } else if (fx * tx + fz * tz < 0) {
        // Flip if bilateral sign disagreed with toes
        fx = -fx; fz = -fz
      }
    }
  }

  // Rotate forward (fx, 0, fz) around +Y so it lands on Voxelwright canonical forward (0, 0, -1).
  // Under Ry(theta): x' = c*x + s*z, z' = -s*x + c*z.
  // Want x' = 0, z' = -1 => c*fx + s*fz = 0, -s*fx + c*fz = -1 => c = -fz, s = fx => theta = atan2(fx, -fz).
  const autoYaw = Math.atan2(fx, -fz)
  const yaw = autoYaw + ((opts.faceOffsetDeg ?? 0) * Math.PI) / 180
  const cy = Math.cos(yaw), sy = Math.sin(yaw)

  // Center XZ on hips if available, else mesh bbox center; ground Y at minY.
  const cx = bones.hips >= 0 ? world[bones.hips][12] : (minX + maxX) * 0.5
  const cz = bones.hips >= 0 ? world[bones.hips][14] : (minZ + maxZ) * 0.5
  const gy = minY

  // rootNorm = Scale(scale) * Ry(yaw) * Translate(-cx, -gy, -cz)
  const r00 = cy * scale, r02 = sy * scale
  const r20 = -sy * scale, r22 = cy * scale
  const tx = -(r00 * cx + r02 * cz) || 0
  const ty = -gy * scale || 0
  const tz = -(r20 * cx + r22 * cz) || 0
  const rootNorm = new Float32Array([
    r00, 0, r20, 0,
    0, scale, 0, 0,
    r02, 0, r22, 0,
    tx, ty, tz, 1,
  ])

  const standHipYCells = bones.hips >= 0 ? (world[bones.hips][13] - gy) * scale : targetHeight * 0.52
  const spanX = (maxX - minX) * scale
  const spanZ = (maxZ - minZ) * scale
  const radiusCells = Math.max(3, Math.hypot(spanX * 0.5, spanZ * 0.5))

  return {
    rootNorm,
    bounds: {
      heightCells: targetHeight,
      minYCells: 0,
      maxYCells: targetHeight,
      radiusCells,
      seatHipYCells: standHipYCells * 0.62,
      standHipYCells,
    },
  }
}

// ── Container codec (`CHR1` binary pack: matches `ORC1`/`HSK1` layout) ──

interface ChrHeader {
  version: number
  name: string
  source: string
  vertexCount: number
  triangleCount: number
  primitives: CharacterPrimitive[]
  materials: CharacterMaterial[]
  images: { mimeType: string; section: string }[]
  nodes: CharacterNode[]
  jointNodes: number[]
  rootNorm: number[]
  bindMeshMatrix: number[]
  /** The chest is found by name when a pack is read: packs written before it stay as they are when one is written again. */
  bones: Omit<SemanticBones, 'chest'>
  bounds: CharacterBounds
  clips: {
    name: string
    duration: number
    channels: { node: number; path: AnimPath; interpolation: InterpMode; timesSection: string; valuesSection: string }[]
  }[]
  sections: Record<string, { offset: number; byteLength: number }>
  // Only in packs that need them (#2498), so older packs are written as they always were.
  /** The box the 16-bit positions fill: min xyz, then size xyz. */
  compact?: { box: number[]; uv: number[] }
  levels?: { primitives: CharacterPrimitive[]; triangleCount: number; section: string }[]
  followers?: CharacterFollower[]
  slots?: CharacterSlot[]
}

// ── Compact vertices (#2498): position 3 x u16 in the mesh's box, uv 2 x u16, normal and tangent as octahedral 2 x i16 ──

/** Bytes a vertex takes in the `cstatic` section. */
const COMPACT_STRIDE = 18

function octEncode(x: number, y: number, z: number, out: Int16Array, o: number): void {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1
  let u = x / l, v = y / l
  if (z < 0) { const pu = u; u = (1 - Math.abs(v)) * (pu >= 0 ? 1 : -1); v = (1 - Math.abs(pu)) * (v >= 0 ? 1 : -1) }
  out[o] = Math.round(u * 32767); out[o + 1] = Math.round(v * 32767)
}

function octDecode(a: number, b: number, out: Float32Array, o: number): void {
  let x = a / 32767, y = b / 32767
  const z = 1 - Math.abs(x) - Math.abs(y)
  if (z < 0) { const px = x; x = (1 - Math.abs(y)) * (px >= 0 ? 1 : -1); y = (1 - Math.abs(px)) * (y >= 0 ? 1 : -1) }
  const l = Math.hypot(x, y, z) || 1
  out[o] = x / l; out[o + 1] = y / l; out[o + 2] = z / l
}

/** The tangent's sign rides in the lowest bit of its second number. */
function packVertices(v: Float32Array, n: number): { bytes: Uint8Array; box: number[]; uv: number[] } {
  const F = CHR_STATIC_FLOATS
  const lo = [Infinity, Infinity, Infinity, Infinity, Infinity], hi = lo.map(() => -Infinity)
  for (let i = 0; i < n; i++) for (let k = 0; k < 5; k++) { const x = v[i * F + (k < 3 ? k : k + 7)]; if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x }
  const size = lo.map((l, k) => Math.max(hi[k] - l, 1e-9))
  const out = new Uint8Array(n * COMPACT_STRIDE)
  const u = new Uint16Array(out.buffer), s = new Int16Array(out.buffer)
  for (let i = 0; i < n; i++) {
    const a = i * F, o = i * (COMPACT_STRIDE / 2)
    for (let k = 0; k < 5; k++) u[o + k] = Math.round(((v[a + (k < 3 ? k : k + 7)] - lo[k]) / size[k]) * 65535)
    octEncode(v[a + 3], v[a + 4], v[a + 5], s, o + 5)
    octEncode(v[a + 6], v[a + 7], v[a + 8], s, o + 7)
    s[o + 8] = (s[o + 8] & ~1) | (v[a + 9] < 0 ? 1 : 0)
  }
  return { bytes: out, box: [...lo.slice(0, 3), ...size.slice(0, 3)], uv: [lo[3], lo[4], size[3], size[4]] }
}

function unpackVertices(b: Uint8Array<ArrayBuffer>, n: number, box: readonly number[], uv: readonly number[]): Float32Array<ArrayBuffer> {
  if (b.byteLength < n * COMPACT_STRIDE) throw new Error(`CHR1 compact vertices truncated (${b.byteLength} < ${n * COMPACT_STRIDE})`)
  const out = new Float32Array(n * CHR_STATIC_FLOATS)
  const u = new Uint16Array(b.buffer), s = new Int16Array(b.buffer)
  for (let i = 0; i < n; i++) {
    const a = i * CHR_STATIC_FLOATS, o = i * (COMPACT_STRIDE / 2)
    for (let k = 0; k < 3; k++) out[a + k] = box[k] + (u[o + k] / 65535) * box[k + 3]
    for (let k = 0; k < 2; k++) out[a + 10 + k] = uv[k] + (u[o + 3 + k] / 65535) * uv[k + 2]
    octDecode(s[o + 5], s[o + 6], out, a + 3)
    octDecode(s[o + 7], s[o + 8], out, a + 6)
    out[a + 9] = (s[o + 8] & 1) === 1 ? -1 : 1
  }
  return out
}

const align4 = (n: number) => (n + 3) & ~3

export function writeCharacterPack(asset: CharacterAsset): Uint8Array<ArrayBuffer> {
  const sectionBuffers: { key: string; bytes: Uint8Array }[] = []
  const addSection = (key: string, view: ArrayBufferView): string => {
    sectionBuffers.push({ key, bytes: new Uint8Array(view.buffer, view.byteOffset, view.byteLength) })
    return key
  }

  // Compact packs share a clip's equal key times instead of writing them for every joint.
  const seen = new Map<string, string>()
  const addShared = (key: string, view: ArrayBufferView): string => {
    if (!asset.compact) return addSection(key, view)
    const id = Array.from(new Uint32Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer)).join()
    const had = seen.get(id)
    if (had) return had
    seen.set(id, key)
    return addSection(key, view)
  }
  const small = asset.compact ? packVertices(asset.staticVertices, asset.vertexCount) : null
  if (small) {
    if (asset.jointNodes.length > 255) throw new Error('compact packs hold joint numbers in a byte')
    addSection('cstatic', small.bytes)
    addSection('cjoints', Uint8Array.from(asset.skinJoints))
    // Rounded so each vertex's four still sum to exactly 255.
    const w8 = new Uint8Array(asset.vertexCount * 4)
    for (let v = 0; v < asset.vertexCount * 4; v += 4) {
      const w = [0, 1, 2, 3].map((k) => asset.skinWeights[v + k])
      const sum = w[0] + w[1] + w[2] + w[3] || 1
      const top = w.indexOf(Math.max(...w))
      let left = 255
      for (let k = 0; k < 4; k++) if (k !== top) { const q = Math.round((w[k] / sum) * 255); w8[v + k] = q; left -= q }
      w8[v + top] = left
    }
    addSection('cweights', w8)
    addSection(asset.vertexCount <= 65536 ? 'indices16' : 'indices', asset.vertexCount <= 65536 ? Uint16Array.from(asset.indices) : asset.indices)
  } else {
    addSection('static', asset.staticVertices)
    addSection('joints', asset.skinJoints)
    addSection('weights', asset.skinWeights)
    addSection('indices', asset.indices)
  }
  addSection('ibm', asset.inverseBindMatrices)
  if (asset.ao) addSection('ao', asset.ao)
  if (asset.materialIds) addSection('surface', asset.materialIds)
  const levelsMeta = asset.levels?.map((l, i) => ({
    primitives: [...l.primitives],
    triangleCount: l.triangleCount,
    section: small && asset.vertexCount <= 65536 ? addSection(`level${i}.16`, Uint16Array.from(l.indices)) : addSection(`level${i}.32`, l.indices),
  }))

  const imagesMeta = asset.images.map((img, i) => ({
    mimeType: img.mimeType,
    section: addSection(`img.${i}`, img.bytes),
  }))

  const clipsMeta = asset.clips.map((clip, ci) => ({
    name: clip.name,
    duration: clip.duration,
    channels: clip.channels.map((ch, ki) => ({
      node: ch.node,
      path: ch.path,
      interpolation: ch.interpolation,
      timesSection: addShared(`c${ci}.t${ki}`, ch.times),
      valuesSection: addSection(`c${ci}.v${ki}`, ch.values),
    })),
  }))

  let payloadLen = 0
  const sectionsMeta: Record<string, { offset: number; byteLength: number }> = {}
  for (const s of sectionBuffers) {
    const offset = align4(payloadLen)
    sectionsMeta[s.key] = { offset, byteLength: s.bytes.byteLength }
    payloadLen = offset + s.bytes.byteLength
  }
  payloadLen = align4(payloadLen)

  const { chest: _chest, ...bones } = asset.bones
  const header: ChrHeader = {
    version: CHR_VERSION,
    name: asset.name,
    source: asset.source,
    vertexCount: asset.vertexCount,
    triangleCount: asset.triangleCount,
    primitives: [...asset.primitives],
    materials: [...asset.materials],
    images: imagesMeta,
    nodes: [...asset.nodes],
    jointNodes: Array.from(asset.jointNodes),
    rootNorm: Array.from(asset.rootNorm),
    bindMeshMatrix: Array.from(asset.bindMeshMatrix),
    bones,
    bounds: asset.bounds,
    clips: clipsMeta,
    sections: sectionsMeta,
    ...(small ? { compact: { box: small.box, uv: small.uv } } : {}),
    ...(levelsMeta ? { levels: levelsMeta } : {}),
    ...(asset.followers ? { followers: [...asset.followers] } : {}),
    ...(asset.slots ? { slots: [...asset.slots] } : {}),
  }

  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  const headerPadded = align4(headerBytes.byteLength)
  const totalBytes = 8 + headerPadded + payloadLen
  const out = new Uint8Array(totalBytes)
  out[0] = 0x43; out[1] = 0x48; out[2] = 0x52; out[3] = 0x31 // 'CHR1'
  new DataView(out.buffer).setUint32(4, headerBytes.byteLength, true)
  out.set(headerBytes, 8)
  const dataStart = 8 + headerPadded
  for (const s of sectionBuffers) {
    out.set(s.bytes, dataStart + sectionsMeta[s.key].offset)
  }
  return out
}

export function parseCharacterPack(buffer: ArrayBuffer): CharacterAsset {
  if (buffer.byteLength < 12) throw new Error('character pack too short')
  const bytes = new Uint8Array(buffer)
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (magic !== CHR_MAGIC) throw new Error(`expected ${CHR_MAGIC}, got "${magic}"`)
  const headerLen = new DataView(buffer).getUint32(4, true)
  if (8 + headerLen > buffer.byteLength) throw new Error('CHR1 header exceeds file size')
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLen))) as ChrHeader
  if (header.version !== CHR_VERSION) throw new Error(`unsupported CHR1 version ${header.version}`)
  const dataStart = 8 + align4(headerLen)

  const sectionBytes = (key: string): Uint8Array<ArrayBuffer> => {
    const s = header.sections[key]
    if (!s || dataStart + s.offset + s.byteLength > buffer.byteLength) throw new Error(`CHR1 missing section "${key}"`)
    return bytes.slice(dataStart + s.offset, dataStart + s.offset + s.byteLength)
  }
  const f32 = (key: string): Float32Array<ArrayBuffer> => new Float32Array(sectionBytes(key).buffer)
  const u16 = (key: string): Uint16Array<ArrayBuffer> => new Uint16Array(sectionBytes(key).buffer)
  const u32 = (key: string): Uint32Array<ArrayBuffer> => new Uint32Array(sectionBytes(key).buffer)

  /** Index lists of a small mesh are written in 16 bits, under names that say so. */
  const indexList = (key: string): Uint32Array<ArrayBuffer> => (key.includes('16') ? Uint32Array.from(u16(key)) : u32(key))
  const staticVertices = header.compact ? unpackVertices(sectionBytes('cstatic'), header.vertexCount, header.compact.box, header.compact.uv) : f32('static')
  const skinJoints = header.compact ? Uint16Array.from(sectionBytes('cjoints')) : u16('joints')
  const skinWeights = header.compact ? Uint16Array.from(sectionBytes('cweights'), (w) => w * 257) : u16('weights')
  const indices = indexList(header.sections.indices16 ? 'indices16' : 'indices')
  const materialIds = header.sections.surface ? sectionBytes('surface') : undefined
  if (materialIds && materialIds.byteLength < header.vertexCount) throw new Error(`CHR1 surface ids truncated (${materialIds.byteLength} < ${header.vertexCount})`)
  // A lighter mesh is lighter: with that, and each list of its own, what a file can ask for is bounded by what it holds.
  const lists = new Set<number>()
  if ((header.levels?.length ?? 0) > LEVELS_MOST) throw new Error(`CHR1 has ${header.levels?.length} lighter meshes (max ${LEVELS_MOST})`)
  for (const [i, l] of (header.levels ?? []).entries()) {
    const list = header.sections[l.section], held = (list?.byteLength ?? 0) / (l.section.includes('16') ? 2 : 4), again = !!list && lists.has(list.offset)
    if (again || held > indices.length) throw new Error(`CHR1 level ${i + 1} ${again ? 'is another over again' : 'is heavier than the mesh'}`)
    if (list) lists.add(list.offset)
  }
  const levels: CharacterLevel[] | undefined = header.levels?.map((l) => ({ indices: indexList(l.section), primitives: l.primitives, triangleCount: l.triangleCount }))
  const inverseBindMatrices = f32('ibm')
  // Optional: packs made before the bake (#1066) have no `ao` section and stay readable.
  const ao = header.sections.ao && header.sections.ao.byteLength >= header.vertexCount ? sectionBytes('ao') : undefined
  const images: CharacterImage[] = header.images.map((im) => ({ mimeType: im.mimeType, bytes: sectionBytes(im.section) }))
  const clips: CharacterClip[] = header.clips.map((c) => ({
    name: c.name,
    duration: c.duration,
    channels: c.channels.map((ch) => ({
      node: ch.node,
      path: ch.path,
      interpolation: ch.interpolation,
      times: f32(ch.timesSection),
      values: f32(ch.valuesSection),
    })),
  }))

  const jointNodes = Int32Array.from(header.jointNodes)
  if (staticVertices.length < header.vertexCount * CHR_STATIC_FLOATS) {
    throw new Error(`CHR1 staticVertices truncated (${staticVertices.length} < ${header.vertexCount * CHR_STATIC_FLOATS})`)
  }
  validateMeshBounds(header.vertexCount, indices, header.primitives, header.nodes.length, jointNodes, skinJoints, 'CHR1')
  for (const [i, l] of (levels ?? []).entries()) validateMeshBounds(header.vertexCount, l.indices, l.primitives, header.nodes.length, jointNodes, skinJoints, `CHR1 level ${i + 1}`)
  for (const s of header.slots ?? []) {
    if (!SLOTS.includes(s.slot)) throw new Error(`CHR1 part "${s.part}" fills "${s.slot}", which is no slot`)
    const lists = [indices.length, ...(levels ?? []).map((l) => l.indices.length)]
    if (s.spans.length !== lists.length) throw new Error(`CHR1 part "${s.part}" does not say what it is in every level`)
    s.spans.forEach(([first, count], i) => {
      if (![first, count].every((n) => Number.isInteger(n) && n >= 0 && n % 3 === 0)) throw new Error(`CHR1 part "${s.part}" begins or ends inside a triangle at level ${i}`)
      if (first + count > lists[i]!) throw new Error(`CHR1 part "${s.part}" runs past level ${i}`)
      const draws = i ? levels![i - 1]!.primitives : header.primitives
      if (count && !draws.some((d) => d.materialIndex === s.materialIndex && first >= d.firstIndex && first + count <= d.firstIndex + d.indexCount)) throw new Error(`CHR1 part "${s.part}" is not drawn with its material ${s.materialIndex} at level ${i}`)
    })
  }
  // A triangle is one part's.
  for (let i = 0; i <= (levels?.length ?? 0); i++) {
    const runs = (header.slots ?? []).map((s) => ({ part: s.part, first: s.spans[i]![0], end: s.spans[i]![0] + s.spans[i]![1] })).filter((r) => r.end > r.first).sort((a, b) => a.first - b.first)
    for (let k = 1; k < runs.length; k++) if (runs[k]!.first < runs[k - 1]!.end) throw new Error(`CHR1 parts "${runs[k - 1]!.part}" and "${runs[k]!.part}" share triangles at level ${i}`)
  }
  for (const f of header.followers ?? []) {
    if (!(f.joint >= 0 && f.joint < jointNodes.length && f.source >= 0 && f.source < jointNodes.length)) throw new Error(`CHR1 follower names a joint out of range (${f.joint} after ${f.source}, of ${jointNodes.length})`)
  }

  const bones: SemanticBones = {
    hips: header.bones.hips ?? -1,
    spine: header.bones.spine ?? detectSemanticBones(header.nodes).spine,
    chest: detectSemanticBones(header.nodes).chest,
    head: header.bones.head ?? -1,
    headTop: header.bones.headTop ?? -1,
    leftHand: header.bones.leftHand ?? -1,
    rightHand: header.bones.rightHand ?? -1,
    leftFoot: header.bones.leftFoot ?? -1,
    rightFoot: header.bones.rightFoot ?? -1,
  }
  const handFrame = detectRightHandBasis(header.nodes, bones, header.bounds)

  return {
    name: header.name,
    source: header.source,
    staticVertices,
    skinJoints,
    skinWeights,
    indices,
    ...(ao ? { ao } : {}),
    ...(materialIds ? { materialIds } : {}),
    ...(levels ? { levels } : {}),
    ...(header.followers ? { followers: header.followers } : {}),
    ...(header.slots ? { slots: header.slots } : {}),
    ...(header.compact ? { compact: true } : {}),
    vertexCount: header.vertexCount,
    triangleCount: header.triangleCount,
    primitives: header.primitives,
    materials: header.materials,
    images,
    nodes: header.nodes,
    evalOrder: buildEvalOrder(header.nodes),
    jointNodes,
    inverseBindMatrices,
    rootNorm: Float32Array.from(header.rootNorm),
    bindMeshMatrix: Float32Array.from(header.bindMeshMatrix),
    clips,
    clipAliases: resolveClipAliases(clips),
    clipNameLookup: buildClipNameLookup(clips),
    bones,
    upperBodyMask: buildUpperBodyMask(header.nodes, bones.spine),
    rightHandBasis: handFrame.basis,
    rightHandPalmOffset: handFrame.palmOffset,
    bounds: header.bounds,
  }
}

// ── Direct glTF 2.0 `.glb` parser (zero dependencies, runs in both browser and Node) ──

interface GltfJson {
  scenes?: { nodes?: number[] }[]
  scene?: number
  nodes?: {
    name?: string
    children?: number[]
    mesh?: number
    skin?: number
    matrix?: number[]
    translation?: [number, number, number]
    rotation?: [number, number, number, number]
    scale?: [number, number, number]
  }[]
  meshes?: {
    name?: string
    primitives: {
      attributes: Record<string, number>
      indices?: number
      material?: number
      mode?: number
    }[]
  }[]
  skins?: {
    name?: string
    inverseBindMatrices?: number
    skeleton?: number
    joints: number[]
  }[]
  animations?: {
    name?: string
    channels: { sampler: number; target: { node?: number; path: string } }[]
    samplers: { input: number; output: number; interpolation?: string }[]
  }[]
  materials?: {
    name?: string
    pbrMetallicRoughness?: {
      baseColorFactor?: [number, number, number, number]
      baseColorTexture?: { index: number }
      metallicFactor?: number
      roughnessFactor?: number
      metallicRoughnessTexture?: { index: number }
    }
    normalTexture?: { index: number }
    occlusionTexture?: { index: number }
    emissiveTexture?: { index: number }
    emissiveFactor?: [number, number, number]
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND'
    alphaCutoff?: number
    doubleSided?: boolean
  }[]
  textures?: { source?: number }[]
  images?: { name?: string; mimeType?: string; bufferView?: number }[]
  accessors: {
    bufferView?: number
    byteOffset?: number
    componentType: number
    normalized?: boolean
    count: number
    type: string
  }[]
  bufferViews: {
    buffer: number
    byteOffset?: number
    byteLength: number
    byteStride?: number
  }[]
}

const COMP_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }
const COMP_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }

function readAccessorFloat(gltf: GltfJson, bin: Uint8Array, accIdx: number): Float32Array<ArrayBuffer> {
  const acc = gltf.accessors[accIdx]
  const comps = COMP_COUNT[acc.type]
  if (!comps) throw new Error(`unsupported glTF accessor type ${acc.type}`)
  const out = new Float32Array(acc.count * comps)
  if (acc.bufferView === undefined) return out
  const bv = gltf.bufferViews[acc.bufferView]
  const cBytes = COMP_BYTES[acc.componentType]
  if (!cBytes) throw new Error(`unsupported glTF componentType ${acc.componentType}`)
  const elemSize = comps * cBytes
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : elemSize
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const norm = Boolean(acc.normalized)
  for (let i = 0; i < acc.count; i++) {
    const row = base + i * stride
    for (let c = 0; c < comps; c++) {
      const off = row + c * cBytes
      let v: number
      switch (acc.componentType) {
        case 5126: v = dv.getFloat32(off, true); break
        case 5121: v = dv.getUint8(off); if (norm) v /= 255; break
        case 5120: v = dv.getInt8(off); if (norm) v = Math.max(-1, v / 127); break
        case 5123: v = dv.getUint16(off, true); if (norm) v /= 65535; break
        case 5122: v = dv.getInt16(off, true); if (norm) v = Math.max(-1, v / 32767); break
        case 5125: v = dv.getUint32(off, true); break
        default: v = 0
      }
      out[i * comps + c] = v
    }
  }
  return out
}

function readAccessorUint(gltf: GltfJson, bin: Uint8Array, accIdx: number): Uint32Array<ArrayBuffer> {
  const acc = gltf.accessors[accIdx]
  const comps = COMP_COUNT[acc.type]
  const out = new Uint32Array(acc.count * comps)
  if (acc.bufferView === undefined) return out
  const bv = gltf.bufferViews[acc.bufferView]
  const cBytes = COMP_BYTES[acc.componentType]
  const elemSize = comps * cBytes
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : elemSize
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  for (let i = 0; i < acc.count; i++) {
    const row = base + i * stride
    for (let c = 0; c < comps; c++) {
      const off = row + c * cBytes
      out[i * comps + c] =
        acc.componentType === 5125 ? dv.getUint32(off, true) :
        acc.componentType === 5123 ? dv.getUint16(off, true) :
        acc.componentType === 5121 ? dv.getUint8(off) : 0
    }
  }
  return out
}

export function parseGlbCharacter(
  buffer: ArrayBuffer,
  opts: NormalizeOptions & { name?: string; source?: string } = {},
): CharacterAsset {
  if (buffer.byteLength < 20) throw new Error('GLB too short')
  const dv = new DataView(buffer)
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB file')
  const version = dv.getUint32(4, true)
  if (version !== 2) throw new Error(`unsupported glTF version ${version}`)

  let off = 12
  let gltf: GltfJson | null = null
  let bin: Uint8Array | null = null
  const bytes = new Uint8Array(buffer)
  while (off + 8 <= buffer.byteLength) {
    const len = dv.getUint32(off, true)
    const type = dv.getUint32(off + 4, true)
    if (type === 0x4e4f534a) gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(off + 8, off + 8 + len))) as GltfJson
    else if (type === 0x004e4942) bin = bytes.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!gltf || !bin) throw new Error('GLB missing JSON or BIN chunk')

  // 1. Parse node hierarchy
  const rawNodes = gltf.nodes ?? []
  const parents = new Int32Array(rawNodes.length).fill(-1)
  for (let i = 0; i < rawNodes.length; i++) {
    for (const c of rawNodes[i].children ?? []) parents[c] = i
  }
  const nodes: CharacterNode[] = rawNodes.map((nd, i) => {
    if (nd.matrix) {
      const d = decomposeMat4(nd.matrix)
      return { name: nd.name ?? `node_${i}`, parent: parents[i], translation: d.t, rotation: d.q, scale: d.s }
    }
    return {
      name: nd.name ?? `node_${i}`,
      parent: parents[i],
      translation: nd.translation ?? [0, 0, 0],
      rotation: nd.rotation ?? [0, 0, 0, 1],
      scale: nd.scale ?? [1, 1, 1],
    }
  })
  const evalOrder = buildEvalOrder(nodes)

  // Compute bind world matrices to obtain mesh node transforms
  const bindWorlds: Float64Array[] = new Array(nodes.length)
  for (let k = 0; k < evalOrder.length; k++) {
    const i = evalOrder[k]
    const nd = nodes[i]
    const local = trsToMat4(nd.translation, nd.rotation, nd.scale)
    bindWorlds[i] = nd.parent >= 0 ? mul4(bindWorlds[nd.parent], local) : local
  }

  // 2. Parse embedded images & materials
  const images: CharacterImage[] = (gltf.images ?? []).map((im) => {
    if (im.bufferView === undefined) return { mimeType: im.mimeType ?? 'image/png', bytes: new Uint8Array(0) }
    const bv = gltf!.bufferViews[im.bufferView]
    const start = bv.byteOffset ?? 0
    return {
      mimeType: im.mimeType ?? 'image/png',
      bytes: bin!.slice(start, start + bv.byteLength),
    }
  })
  const texToImg = (info?: { index: number }): number => {
    if (!info) return -1
    const src = gltf!.textures?.[info.index]?.source
    return src !== undefined && src >= 0 && src < images.length ? src : -1
  }
  const materials: CharacterMaterial[] = (gltf.materials ?? []).map((m, i) => {
    const pbr = m.pbrMetallicRoughness ?? {}
    return {
      name: m.name ?? `mat_${i}`,
      baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
      metallicFactor: pbr.metallicFactor ?? 0,
      roughnessFactor: pbr.roughnessFactor ?? 0.85,
      baseColorImage: texToImg(pbr.baseColorTexture),
      normalImage: texToImg(m.normalTexture),
      metallicRoughnessImage: texToImg(pbr.metallicRoughnessTexture),
      emissiveImage: texToImg(m.emissiveTexture),
      emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
      alphaMode: m.alphaMode ?? 'OPAQUE',
      alphaCutoff: m.alphaCutoff ?? 0.5,
      doubleSided: Boolean(m.doubleSided),
      ...(m.occlusionTexture ? { occlusionImage: texToImg(m.occlusionTexture) } : {}),
    }
  })
  if (materials.length === 0) {
    materials.push({
      name: 'default',
      baseColorFactor: [0.8, 0.8, 0.8, 1],
      metallicFactor: 0,
      roughnessFactor: 0.85,
      baseColorImage: -1,
      normalImage: -1,
      metallicRoughnessImage: -1,
      emissiveImage: -1,
      emissiveFactor: [0, 0, 0],
      alphaMode: 'OPAQUE',
      alphaCutoff: 0.5,
      doubleSided: false,
    })
  }

  // 3. Collect mesh primitives (preferring skinned mesh nodes; falls back to all mesh nodes)
  const skinnedMeshNodes = rawNodes.map((nd, i) => ({ nd, i })).filter(({ nd }) => nd.mesh !== undefined && nd.skin !== undefined)
  const meshNodes = skinnedMeshNodes.length > 0
    ? skinnedMeshNodes
    : rawNodes.map((nd, i) => ({ nd, i })).filter(({ nd }) => nd.mesh !== undefined)
  if (meshNodes.length === 0) throw new Error('GLB contains no meshes')

  // Skin selection (first skin attached to a mesh node, or gltf.skins[0])
  const skinIdx = meshNodes[0].nd.skin ?? (gltf.skins?.length ? 0 : -1)
  const skin = skinIdx >= 0 ? gltf.skins?.[skinIdx] : undefined
  const jointNodes = skin ? Int32Array.from(skin.joints) : new Int32Array(0)
  if (jointNodes.length > MAX_SKIN_JOINTS) {
    throw new Error(`character skin has ${jointNodes.length} joints (max ${MAX_SKIN_JOINTS})`)
  }
  let inverseBindMatrices: Float32Array<ArrayBuffer>
  if (skin && skin.inverseBindMatrices !== undefined) {
    inverseBindMatrices = readAccessorFloat(gltf, bin, skin.inverseBindMatrices)
  } else {
    inverseBindMatrices = new Float32Array(jointNodes.length * 16)
    for (let j = 0; j < jointNodes.length; j++) {
      inverseBindMatrices[j * 16] = 1
      inverseBindMatrices[j * 16 + 5] = 1
      inverseBindMatrices[j * 16 + 10] = 1
      inverseBindMatrices[j * 16 + 15] = 1
    }
  }

  const bindMeshMatrix = Float32Array.from(bindWorlds[meshNodes[0].i] ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])

  // Merge all primitives into unified static/skin/index arrays
  let totalVerts = 0
  let totalIndices = 0
  const parts: {
    pos: Float32Array
    nrm: Float32Array
    tan: Float32Array
    uv: Float32Array
    joints: Uint16Array
    weights: Uint16Array
    idx: Uint32Array
    materialIndex: number
  }[] = []

  for (const { nd } of meshNodes) {
    const mesh = gltf.meshes?.[nd.mesh!]
    if (!mesh) continue
    for (const prim of mesh.primitives) {
      if (prim.mode !== undefined && prim.mode !== 4) continue // TRIANGLES only
      if (prim.attributes.POSITION === undefined) continue
      const pos = readAccessorFloat(gltf, bin, prim.attributes.POSITION)
      const vCount = pos.length / 3
      const idx = prim.indices !== undefined
        ? readAccessorUint(gltf, bin, prim.indices)
        : (() => {
            const seq = new Uint32Array(vCount)
            for (let i = 0; i < vCount; i++) seq[i] = i
            return seq
          })()
      for (let ii = 0; ii < idx.length; ii++) {
        if (idx[ii] >= vCount) {
          throw new Error(`GLB primitive triangle index[${ii}]=${idx[ii]} out of range (vertexCount=${vCount})`)
        }
      }
      const nrm = prim.attributes.NORMAL !== undefined
        ? readAccessorFloat(gltf, bin, prim.attributes.NORMAL)
        : computeFlatNormals(pos, idx)
      const uv = prim.attributes.TEXCOORD_0 !== undefined
        ? readAccessorFloat(gltf, bin, prim.attributes.TEXCOORD_0)
        : new Float32Array(vCount * 2)
      const tan = prim.attributes.TANGENT !== undefined
        ? readAccessorFloat(gltf, bin, prim.attributes.TANGENT)
        : computeTangents(pos, nrm, uv, idx)

      const joints = new Uint16Array(vCount * 4)
      const weights = new Uint16Array(vCount * 4)
      if (prim.attributes.JOINTS_0 !== undefined && prim.attributes.WEIGHTS_0 !== undefined && jointNodes.length > 0) {
        const rawJ = readAccessorUint(gltf, bin, prim.attributes.JOINTS_0)
        const rawW = readAccessorFloat(gltf, bin, prim.attributes.WEIGHTS_0)
        const maxJ = Math.max(0, jointNodes.length - 1)
        for (let v = 0; v < vCount; v++) {
          const o = v * 4
          let w0 = Math.max(0, rawW[o]), w1 = Math.max(0, rawW[o + 1]), w2 = Math.max(0, rawW[o + 2]), w3 = Math.max(0, rawW[o + 3])
          const sum = w0 + w1 + w2 + w3
          if (sum > 1e-6) {
            const inv = 65535 / sum
            weights[o] = Math.min(65535, Math.round(w0 * inv))
            weights[o + 1] = Math.min(65535, Math.round(w1 * inv))
            weights[o + 2] = Math.min(65535, Math.round(w2 * inv))
            weights[o + 3] = Math.min(65535, Math.round(w3 * inv))
          } else {
            weights[o] = 65535
          }
          joints[o] = Math.min(maxJ, rawJ[o])
          joints[o + 1] = Math.min(maxJ, rawJ[o + 1])
          joints[o + 2] = Math.min(maxJ, rawJ[o + 2])
          joints[o + 3] = Math.min(maxJ, rawJ[o + 3])
        }
      } else {
        for (let v = 0; v < vCount; v++) weights[v * 4] = 65535
      }

      parts.push({ pos, nrm, tan, uv, joints, weights, idx, materialIndex: prim.material ?? 0 })
      totalVerts += vCount
      totalIndices += idx.length
    }
  }

  if (totalVerts === 0 || totalIndices === 0) throw new Error('GLB has no triangle primitives')

  const staticVertices = new Float32Array(totalVerts * CHR_STATIC_FLOATS)
  const skinJoints = new Uint16Array(totalVerts * 4)
  const skinWeights = new Uint16Array(totalVerts * 4)
  const indices = new Uint32Array(totalIndices)
  const primitives: CharacterPrimitive[] = []

  let baseVert = 0
  let baseIdx = 0
  for (const part of parts) {
    const vCount = part.pos.length / 3
    for (let v = 0; v < vCount; v++) {
      const dst = (baseVert + v) * CHR_STATIC_FLOATS
      staticVertices[dst + 0] = part.pos[v * 3]
      staticVertices[dst + 1] = part.pos[v * 3 + 1]
      staticVertices[dst + 2] = part.pos[v * 3 + 2]
      staticVertices[dst + 3] = part.nrm[v * 3]
      staticVertices[dst + 4] = part.nrm[v * 3 + 1]
      staticVertices[dst + 5] = part.nrm[v * 3 + 2]
      staticVertices[dst + 6] = part.tan[v * 4]
      staticVertices[dst + 7] = part.tan[v * 4 + 1]
      staticVertices[dst + 8] = part.tan[v * 4 + 2]
      staticVertices[dst + 9] = part.tan[v * 4 + 3]
      staticVertices[dst + 10] = part.uv[v * 2]
      staticVertices[dst + 11] = part.uv[v * 2 + 1]
    }
    skinJoints.set(part.joints, baseVert * 4)
    skinWeights.set(part.weights, baseVert * 4)
    for (let i = 0; i < part.idx.length; i++) indices[baseIdx + i] = part.idx[i] + baseVert
    primitives.push({ firstIndex: baseIdx, indexCount: part.idx.length, materialIndex: part.materialIndex })
    baseVert += vCount
    baseIdx += part.idx.length
  }

  // 4. Parse animations
  const clips: CharacterClip[] = (gltf.animations ?? []).map((anim, ai) => {
    const channels: CharacterChannel[] = []
    let duration = 0
    for (const ch of anim.channels) {
      if (ch.target.node === undefined) continue
      const path = ch.target.path
      if (path !== 'translation' && path !== 'rotation' && path !== 'scale') continue
      const sampler = anim.samplers[ch.sampler]
      if (!sampler) continue
      const times = readAccessorFloat(gltf!, bin!, sampler.input)
      const values = readAccessorFloat(gltf!, bin!, sampler.output)
      if (times.length === 0) continue
      const end = times[times.length - 1]
      if (end > duration) duration = end
      const interp: InterpMode =
        sampler.interpolation === 'STEP' ? 'STEP' :
        sampler.interpolation === 'CUBICSPLINE' ? 'CUBICSPLINE' : 'LINEAR'
      channels.push({ node: ch.target.node, path, interpolation: interp, times, values })
    }
    return { name: anim.name || `Clip_${ai}`, duration, channels }
  })

  const bones = detectSemanticBones(nodes)
  const clipAliases = resolveClipAliases(clips)
  const { rootNorm, bounds } = computeCharacterNormalization(
    nodes, evalOrder, jointNodes, inverseBindMatrices, staticVertices, totalVerts, bindMeshMatrix, bones, { ...opts, clips, clipAliases },
  )

  validateMeshBounds(totalVerts, indices, primitives, nodes.length, jointNodes, skinJoints, 'GLB')
  const handFrame = detectRightHandBasis(nodes, bones, bounds)

  return {
    name: opts.name ?? 'character',
    source: opts.source ?? 'glb',
    staticVertices,
    skinJoints,
    skinWeights,
    indices,
    vertexCount: totalVerts,
    triangleCount: Math.floor(totalIndices / 3),
    primitives,
    materials,
    images,
    nodes,
    evalOrder,
    jointNodes,
    inverseBindMatrices,
    rootNorm,
    bindMeshMatrix,
    clips,
    clipAliases,
    clipNameLookup: buildClipNameLookup(clips),
    bones,
    upperBodyMask: buildUpperBodyMask(nodes, bones.spine),
    rightHandBasis: handFrame.basis,
    rightHandPalmOffset: handFrame.palmOffset,
    bounds,
  }
}

function computeFlatNormals(pos: Float32Array, idx: Uint32Array): Float32Array<ArrayBuffer> {
  const nrm = new Float32Array(pos.length)
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const i0 = idx[i] * 3, i1 = idx[i + 1] * 3, i2 = idx[i + 2] * 3
    const ux = pos[i1] - pos[i0], uy = pos[i1 + 1] - pos[i0 + 1], uz = pos[i1 + 2] - pos[i0 + 2]
    const vx = pos[i2] - pos[i0], vy = pos[i2 + 1] - pos[i0 + 1], vz = pos[i2 + 2] - pos[i0 + 2]
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    nrm[i0] += nx; nrm[i0 + 1] += ny; nrm[i0 + 2] += nz
    nrm[i1] += nx; nrm[i1 + 1] += ny; nrm[i1 + 2] += nz
    nrm[i2] += nx; nrm[i2 + 1] += ny; nrm[i2 + 2] += nz
  }
  for (let i = 0; i < nrm.length; i += 3) {
    const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2])
    if (l > 1e-6) { nrm[i] /= l; nrm[i + 1] /= l; nrm[i + 2] /= l }
    else { nrm[i + 1] = 1 }
  }
  return nrm
}

/** Auto-detects `CHR1` or glTF 2.0 `.glb` from file bytes and parses into `CharacterAsset`. */
export function parseCharacterAuto(
  buffer: ArrayBuffer,
  opts: NormalizeOptions & { name?: string; source?: string } = {},
): CharacterAsset {
  if (buffer.byteLength < 8) throw new Error('character file is empty or truncated')
  const bytes = new Uint8Array(buffer)
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (magic === CHR_MAGIC) return parseCharacterPack(buffer)
  if (magic === 'glTF') return parseGlbCharacter(buffer, opts)
  throw new Error(`unrecognized character file magic "${magic}" (expected CHR1 or glTF GLB)`)
}
