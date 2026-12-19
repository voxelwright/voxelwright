// Drives a skinned character's skeleton from the ragdoll solver's 13 segments (#1059), so a person who is shot,
// knocked down, thrown or getting up stays the same skinned body instead of turning into the voxel figure.
//
// Only rotations and the pelvis position are taken from the ragdoll: the character's own bone lengths stay, because
// its proportions differ from the voxel figure's. The two skeletons rest differently: a Mixamo character binds in a
// T-pose with its own bone axes, while a ragdoll segment's frame is the voxel figure's `[right, up, back]` standing with
// its arms down. So each driven bone keeps a fixed offset `C` with `boneWorld = segmentWorld * C`, found from the bind:
// the bone's bind rotation, swung so the limb's bind direction (joint to child joint) lies along the segment's rest
// direction (down, for arms and legs). Unmapped bones (shoulders, hands, fingers, toes) keep the animation's local turn.
//
// Pure TypeScript with no GPU imports, so `engine/test/character-skin.mjs` runs it in Node on every shipped pack.
import type { CharacterAsset } from '../../engine/page/character-format.ts'
import { BONE, BONE_COUNT, type DrawnBody, type RagdollRenderPose } from '../../engine/page/ragdoll-bridge.ts'

/** A rig's driven bones, in the character's evaluation order (parents before children). */
export interface RagdollRig {
  /** Driven node index per entry. */
  readonly node: Int32Array<ArrayBuffer>
  /** Ragdoll segment (`BONE`) each entry follows, and a second one it turns part of the way towards (`-1`: none). */
  readonly segA: Int8Array<ArrayBuffer>
  readonly segB: Int8Array<ArrayBuffer>
  /** How far from `segA` towards `segB` (0..1). */
  readonly mix: Float32Array<ArrayBuffer>
  /** Offset `C` per entry (`x, y, z, w`), model space: `boneModelRot = modelRot^-1 * segmentWorldRot * C`. */
  readonly offset: Float32Array<ArrayBuffer>
  /** Entry index per node (`-1`: not driven). */
  readonly entryOf: Int16Array<ArrayBuffer>
  /** The hips node (its position follows the pelvis). */
  readonly hips: number
}

function normName(name: string): string {
  return name.toLowerCase().replace(/^.*mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
}

// ── Quaternion helpers (x, y, z, w) on plain arrays ──

function qmul(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, out: Float32Array | Float64Array, oo: number): void {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3]
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3]
  out[oo] = aw * bx + ax * bw + ay * bz - az * by
  out[oo + 1] = aw * by - ax * bz + ay * bw + az * bx
  out[oo + 2] = aw * bz + ax * by - ay * bx + az * bw
  out[oo + 3] = aw * bw - ax * bx - ay * by - az * bz
}

function qnorm(q: Float32Array | Float64Array, o: number): void {
  const l = Math.hypot(q[o], q[o + 1], q[o + 2], q[o + 3]) || 1
  q[o] /= l; q[o + 1] /= l; q[o + 2] /= l; q[o + 3] /= l
}

/** Rotates `v` by unit quaternion `q`. */
function qrot(q: ArrayLike<number>, qo: number, vx: number, vy: number, vz: number, out: Float64Array): void {
  const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3]
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx)
  out[0] = vx + w * tx + (y * tz - z * ty)
  out[1] = vy + w * ty + (z * tx - x * tz)
  out[2] = vz + w * tz + (x * ty - y * tx)
}

/** Unit quaternion of a 3x3 rotation (column-major, columns already unit length). */
function quatFromCols(
  m00: number, m10: number, m20: number, m01: number, m11: number, m21: number, m02: number, m12: number, m22: number,
  out: Float32Array | Float64Array, o: number,
): void {
  const tr = m00 + m11 + m22
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2
    out[o + 3] = 0.25 * s; out[o] = (m21 - m12) / s; out[o + 1] = (m02 - m20) / s; out[o + 2] = (m10 - m01) / s
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    out[o + 3] = (m21 - m12) / s; out[o] = 0.25 * s; out[o + 1] = (m01 + m10) / s; out[o + 2] = (m02 + m20) / s
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    out[o + 3] = (m02 - m20) / s; out[o] = (m01 + m10) / s; out[o + 1] = 0.25 * s; out[o + 2] = (m12 + m21) / s
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2
    out[o + 3] = (m10 - m01) / s; out[o] = (m02 + m20) / s; out[o + 1] = (m12 + m21) / s; out[o + 2] = 0.25 * s
  }
  qnorm(out, o)
}

/** Rotation quaternion and uniform scale of a column-major 4x4 similarity matrix. */
export function decomposeSimilarity(m: ArrayLike<number>, mo: number, outQ: Float32Array | Float64Array, qo: number): number {
  const sx = Math.hypot(m[mo], m[mo + 1], m[mo + 2]) || 1
  const sy = Math.hypot(m[mo + 4], m[mo + 5], m[mo + 6]) || 1
  const sz = Math.hypot(m[mo + 8], m[mo + 9], m[mo + 10]) || 1
  quatFromCols(
    m[mo] / sx, m[mo + 1] / sx, m[mo + 2] / sx,
    m[mo + 4] / sy, m[mo + 5] / sy, m[mo + 6] / sy,
    m[mo + 8] / sz, m[mo + 9] / sz, m[mo + 10] / sz,
    outQ, qo,
  )
  return (sx + sy + sz) / 3
}

/** Shortest-arc rotation taking unit `a` to unit `b`. */
function fromTo(ax: number, ay: number, az: number, bx: number, by: number, bz: number, out: Float64Array): void {
  const d = ax * bx + ay * by + az * bz
  if (d < -0.999999) {
    // Opposite: half a turn about any axis square to `a`.
    let px = 0, py = -az, pz = ay
    if (Math.hypot(px, py, pz) < 1e-6) { px = az; py = 0; pz = -ax }
    const l = Math.hypot(px, py, pz) || 1
    out[0] = px / l; out[1] = py / l; out[2] = pz / l; out[3] = 0
    return
  }
  out[0] = ay * bz - az * by; out[1] = az * bx - ax * bz; out[2] = ax * by - ay * bx; out[3] = 1 + d
  qnorm(out, 0)
}

/** Spherical blend of two unit quaternions (hemisphere-corrected). */
function slerpInto(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, t: number, out: Float64Array, oo: number): void {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3]
  let bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3]
  let d = ax * bx + ay * by + az * bz + aw * bw
  if (d < 0) { d = -d; bx = -bx; by = -by; bz = -bz; bw = -bw }
  let k0 = 1 - t, k1 = t
  if (d < 0.9995) {
    const th = Math.acos(Math.min(1, d)), s = Math.sin(th)
    k0 = Math.sin((1 - t) * th) / s
    k1 = Math.sin(t * th) / s
  }
  out[oo] = ax * k0 + bx * k1; out[oo + 1] = ay * k0 + by * k1; out[oo + 2] = az * k0 + bz * k1; out[oo + 3] = aw * k0 + bw * k1
  qnorm(out, oo)
}

// ── Building the rig ──

interface Wanted { readonly name: string; readonly seg: number; readonly segB?: number; readonly mix?: number; readonly child?: string }

/** The bones the ragdoll drives, by normalized Mixamo name, and the joint each limb's direction is measured to. */
const LIMBS: readonly Wanted[] = [
  { name: 'head', seg: BONE.Head },
  { name: 'leftarm', seg: BONE.UpperArmL, child: 'leftforearm' },
  { name: 'leftforearm', seg: BONE.ForearmL, child: 'lefthand' },
  { name: 'rightarm', seg: BONE.UpperArmR, child: 'rightforearm' },
  { name: 'rightforearm', seg: BONE.ForearmR, child: 'righthand' },
  { name: 'leftupleg', seg: BONE.ThighL, child: 'leftleg' },
  { name: 'leftleg', seg: BONE.ShinL, child: 'leftfoot' },
  { name: 'leftfoot', seg: BONE.FootL },
  { name: 'rightupleg', seg: BONE.ThighR, child: 'rightleg' },
  { name: 'rightleg', seg: BONE.ShinR, child: 'rightfoot' },
  { name: 'rightfoot', seg: BONE.FootR },
]

const rigs = new WeakMap<CharacterAsset, RagdollRig | null>()

/**
 * Turns a bind pose (world turns `q`, positions `p`, model space) about the vertical so it faces -Z with its right
 * hip at +X. A pack is normalized to face -Z by its animated reference clip, and some binds face elsewhere: Just Add
 * Z and Mixamo exports can carry a 90 degree turn in the clips' hips that the bind lacks (`style-c` binds facing +X).
 * Anything measured from the bind must be measured from this upright, forward-facing one.
 */
export function faceBindForward(asset: CharacterAsset, q: Float64Array, p: Float64Array): void {
  const find = (want: string) => asset.nodes.findIndex((nd) => normName(nd.name) === want)
  const l = find('leftupleg'), r = find('rightupleg')
  if (l < 0 || r < 0) return
  const rx = p[r * 3] - p[l * 3], rz = p[r * 3 + 2] - p[l * 3 + 2]
  if (Math.hypot(rx, rz) < 1e-6) return
  const th = Math.atan2(rz, rx)
  const fix = [0, Math.sin(th / 2), 0, Math.cos(th / 2)]
  const c = Math.cos(th), sn = Math.sin(th)
  for (let i = 0; i < asset.nodes.length; i++) {
    qmul(fix, 0, q, i * 4, q, i * 4)
    qnorm(q, i * 4)
    const x = p[i * 3], z = p[i * 3 + 2]
    p[i * 3] = x * c + z * sn
    p[i * 3 + 2] = -x * sn + z * c
  }
}

/** Bind-pose world rotation (unit quaternion, model space incl. `rootNorm`) and position of every node. */
export function bindWorld(asset: CharacterAsset): { q: Float64Array; p: Float64Array } {
  const n = asset.nodes.length
  const q = new Float64Array(n * 4), p = new Float64Array(n * 3), s = new Float64Array(n)
  const rq = new Float64Array(4)
  const rs = decomposeSimilarity(asset.rootNorm, 0, rq, 0)
  const v = new Float64Array(3)
  for (let k = 0; k < asset.evalOrder.length; k++) {
    const i = asset.evalOrder[k]
    const nd = asset.nodes[i]
    const parent = nd.parent
    const pq = parent >= 0 ? q : rq, po = parent >= 0 ? parent * 4 : 0
    const ps = parent >= 0 ? s[parent] : rs
    const ppx = parent >= 0 ? p[parent * 3] : asset.rootNorm[12]
    const ppy = parent >= 0 ? p[parent * 3 + 1] : asset.rootNorm[13]
    const ppz = parent >= 0 ? p[parent * 3 + 2] : asset.rootNorm[14]
    qrot(pq, po, nd.translation[0], nd.translation[1], nd.translation[2], v)
    p[i * 3] = ppx + ps * v[0]; p[i * 3 + 1] = ppy + ps * v[1]; p[i * 3 + 2] = ppz + ps * v[2]
    qmul(pq, po, nd.rotation, 0, q, i * 4)
    qnorm(q, i * 4)
    s[i] = ps * nd.scale[0]
  }
  return { q, p }
}

/**
 * Finds the bones a ragdoll drives on a character, or `null` when the rig lacks any of them (hips, a spine, the head,
 * both arms and both legs). Cached per asset.
 */
export function ragdollRigFor(asset: CharacterAsset): RagdollRig | null {
  const hit = rigs.get(asset)
  if (hit !== undefined) return hit
  const rig = buildRig(asset)
  rigs.set(asset, rig)
  return rig
}

function buildRig(asset: CharacterAsset): RagdollRig | null {
  const byName = new Map<string, number>()
  asset.nodes.forEach((nd, i) => { const k = normName(nd.name); if (!byName.has(k)) byName.set(k, i) })
  const hips = byName.get('hips') ?? -1
  const neck = byName.get('neck') ?? -1
  if (hips < 0) return null
  // The spine chain between the hips and the neck (Spine, Spine1, Spine2 on a Mixamo rig): the chest segment turns
  // its last bone, the ones below turn part of the way from the pelvis.
  const spine: number[] = []
  for (const key of ['spine', 'spine1', 'spine2', 'spine3']) { const i = byName.get(key); if (i !== undefined) spine.push(i) }
  const wanted: (Wanted & { node: number })[] = [{ name: 'hips', seg: BONE.Pelvis, node: hips }]
  spine.forEach((node, k) => {
    const t = (k + 1) / spine.length
    wanted.push(t >= 1 ? { name: 'spine', seg: BONE.Chest, node } : { name: 'spine', seg: BONE.Pelvis, segB: BONE.Chest, mix: t, node })
  })
  if (neck >= 0) wanted.push({ name: 'neck', seg: BONE.Chest, segB: BONE.Head, mix: 0.5, node: neck })
  for (const w of LIMBS) {
    const node = byName.get(w.name)
    if (node === undefined) return null
    wanted.push({ ...w, node })
  }
  if (!spine.length) return null
  const order = new Map<number, number>()
  for (let k = 0; k < asset.evalOrder.length; k++) order.set(asset.evalOrder[k], k)
  wanted.sort((a, b) => (order.get(a.node) ?? 0) - (order.get(b.node) ?? 0))

  const { q: bq, p: bp } = bindWorld(asset)
  faceBindForward(asset, bq, bp)
  const n = wanted.length
  const node = new Int32Array(n), segA = new Int8Array(n), segB = new Int8Array(n), mix = new Float32Array(n)
  const offset = new Float32Array(n * 4)
  const entryOf = new Int16Array(asset.nodes.length).fill(-1)
  const sw = new Float64Array(4), c = new Float64Array(4)
  for (let e = 0; e < n; e++) {
    const w = wanted[e]
    node[e] = w.node; segA[e] = w.seg; segB[e] = w.segB ?? -1; mix[e] = w.mix ?? 0
    entryOf[w.node] = e
    // C = swing(bind limb direction -> segment rest direction) * bind rotation. A segment at rest has the identity
    // turn (the voxel figure standing, facing -Z, arms and legs straight down).
    const child = w.child ? byName.get(w.child) : undefined
    if (child !== undefined) {
      let dx = bp[child * 3] - bp[w.node * 3], dy = bp[child * 3 + 1] - bp[w.node * 3 + 1], dz = bp[child * 3 + 2] - bp[w.node * 3 + 2]
      const l = Math.hypot(dx, dy, dz) || 1
      dx /= l; dy /= l; dz /= l
      fromTo(dx, dy, dz, 0, -1, 0, sw)
      qmul(sw, 0, bq, w.node * 4, c, 0)
    } else {
      c[0] = bq[w.node * 4]; c[1] = bq[w.node * 4 + 1]; c[2] = bq[w.node * 4 + 2]; c[3] = bq[w.node * 4 + 3]
    }
    qnorm(c, 0)
    offset.set(c, e * 4)
  }
  return { node, segA, segB, mix, offset, entryOf, hips }
}

// ── Applying a ragdoll pose ──

const MODEL_Q = new Float64Array(4)
const ROOT_Q = new Float64Array(4)
const SEG_Q = new Float64Array(4)
const TARGET_Q = new Float64Array(4)
const INV_Q = new Float64Array(4)
const VEC = new Float64Array(3)
let worldQ = new Float64Array(64 * 4)
let worldP = new Float64Array(64 * 3)
let worldS = new Float64Array(64)

/** Scale given to a severed segment's bone, so its part of the mesh folds into the joint. */
const SEVERED_SCALE = 0.02

/**
 * Overwrites the local turns (and the hips' position) of `asset`'s driven bones in `localT/R/S` so that, placed by the
 * column-major `model` matrix (anchor-relative, as `writeCharacterModelMatrix` builds it), the skeleton lies as the
 * ragdoll does. Bones whose segment was severed are scaled to nothing. Allocation-free after the first larger rig.
 */
export function applyRagdollPose(
  asset: CharacterAsset,
  rig: RagdollRig,
  rag: RagdollRenderPose,
  model: ArrayLike<number>,
  anchor: readonly [number, number, number],
  localT: Float32Array, localR: Float32Array, localS: Float32Array,
): void {
  const nNodes = asset.nodes.length
  if (worldS.length < nNodes) {
    worldQ = new Float64Array(nNodes * 4); worldP = new Float64Array(nNodes * 3); worldS = new Float64Array(nNodes)
  }
  const modelScale = decomposeSimilarity(model, 0, MODEL_Q, 0)
  INV_Q[0] = -MODEL_Q[0]; INV_Q[1] = -MODEL_Q[1]; INV_Q[2] = -MODEL_Q[2]; INV_Q[3] = MODEL_Q[3]
  const rootS = decomposeSimilarity(asset.rootNorm, 0, ROOT_Q, 0)
  const limbs = rag.limbs
  const vis = rag.visibility.bones
  for (let k = 0; k < asset.evalOrder.length; k++) {
    const i = asset.evalOrder[k]
    const parent = asset.nodes[i].parent
    const pq = parent >= 0 ? worldQ : ROOT_Q, po = parent >= 0 ? parent * 4 : 0
    const ps = parent >= 0 ? worldS[parent] : rootS
    const ppx = parent >= 0 ? worldP[parent * 3] : asset.rootNorm[12]
    const ppy = parent >= 0 ? worldP[parent * 3 + 1] : asset.rootNorm[13]
    const ppz = parent >= 0 ? worldP[parent * 3 + 2] : asset.rootNorm[14]
    const e = rig.entryOf[i]
    if (e >= 0) {
      // Target model-space turn: modelRot^-1 * segment (or a blend of two) * C.
      const a = rig.segA[e], b = rig.segB[e]
      const qa = limbs[a].worldRot
      if (b >= 0) slerpInto(qa, 0, limbs[b].worldRot, 0, rig.mix[e], SEG_Q, 0)
      else { SEG_Q[0] = qa[0]; SEG_Q[1] = qa[1]; SEG_Q[2] = qa[2]; SEG_Q[3] = qa[3] }
      qmul(INV_Q, 0, SEG_Q, 0, TARGET_Q, 0)
      qmul(TARGET_Q, 0, rig.offset, e * 4, TARGET_Q, 0)
      // Local = parentWorld^-1 * target.
      const ix = -pq[po], iy = -pq[po + 1], iz = -pq[po + 2], iw = pq[po + 3]
      const tx = TARGET_Q[0], ty = TARGET_Q[1], tz = TARGET_Q[2], tw = TARGET_Q[3]
      let lx = iw * tx + ix * tw + iy * tz - iz * ty
      let ly = iw * ty - ix * tz + iy * tw + iz * tx
      let lz = iw * tz + ix * ty - iy * tx + iz * tw
      let lw = iw * tw - ix * tx - iy * ty - iz * tz
      const ll = Math.hypot(lx, ly, lz, lw) || 1
      lx /= ll; ly /= ll; lz /= ll; lw /= ll
      localR[i * 4] = lx; localR[i * 4 + 1] = ly; localR[i * 4 + 2] = lz; localR[i * 4 + 3] = lw
      if (i === rig.hips) {
        // The hips' joint sits on the ragdoll's hip origin: into model space, then into the parent's frame.
        const o = limbs[BONE.Pelvis].origin
        const wx = o[0] - anchor[0] - model[12], wy = o[1] - anchor[1] - model[13], wz = o[2] - anchor[2] - model[14]
        qrot(INV_Q, 0, wx, wy, wz, VEC)
        const mx = VEC[0] / modelScale, my = VEC[1] / modelScale, mz = VEC[2] / modelScale
        const rx = mx - ppx, ry = my - ppy, rz = mz - ppz
        const cx = -pq[po], cy = -pq[po + 1], cz = -pq[po + 2], cw = pq[po + 3]
        const conj = SEG_Q
        conj[0] = cx; conj[1] = cy; conj[2] = cz; conj[3] = cw
        qrot(conj, 0, rx, ry, rz, VEC)
        localT[i * 3] = VEC[0] / ps; localT[i * 3 + 1] = VEC[1] / ps; localT[i * 3 + 2] = VEC[2] / ps
      }
      if (!vis[a]) { localS[i * 3] = SEVERED_SCALE; localS[i * 3 + 1] = SEVERED_SCALE; localS[i * 3 + 2] = SEVERED_SCALE }
    }
    // World of this node from its (possibly rewritten) local.
    qrot(pq, po, localT[i * 3], localT[i * 3 + 1], localT[i * 3 + 2], VEC)
    worldP[i * 3] = ppx + ps * VEC[0]; worldP[i * 3 + 1] = ppy + ps * VEC[1]; worldP[i * 3 + 2] = ppz + ps * VEC[2]
    qmul(pq, po, localR, i * 4, worldQ, i * 4)
    qnorm(worldQ, i * 4)
    worldS[i] = ps * localS[i * 3]
  }
}

const OFF_Q = new Float64Array(4)

/**
 * The other way round from `applyRagdollPose`: how the ragdoll's segments lie in the skeleton drawn by `world` (each
 * node's column-major matrix in model space, `rootNorm` included) and placed by `model` at `anchor`.
 */
export function segmentsOf(
  asset: CharacterAsset,
  rig: RagdollRig,
  world: ArrayLike<number>,
  model: ArrayLike<number>,
  anchor: readonly [number, number, number],
): Omit<DrawnBody, 'goes'> {
  const turns = new Float32Array(BONE_COUNT * 4)
  decomposeSimilarity(model, 0, MODEL_Q, 0)
  for (let e = 0; e < rig.node.length; e++) {
    // (The spine's lower bones and the neck lie between two segments. Each segment has one bone of its own.)
    if (rig.segB[e] >= 0) continue
    decomposeSimilarity(world, rig.node[e] * 16, SEG_Q, 0)
    OFF_Q[0] = -rig.offset[e * 4]; OFF_Q[1] = -rig.offset[e * 4 + 1]; OFF_Q[2] = -rig.offset[e * 4 + 2]; OFF_Q[3] = rig.offset[e * 4 + 3]
    qmul(MODEL_Q, 0, SEG_Q, 0, TARGET_Q, 0)
    qmul(TARGET_Q, 0, OFF_Q, 0, turns, rig.segA[e] * 4)
    qnorm(turns, rig.segA[e] * 4)
  }
  const h = rig.hips * 16 + 12, x = world[h], y = world[h + 1], z = world[h + 2], m = model
  return {
    hips: [
      anchor[0] + m[12] + m[0] * x + m[4] * y + m[8] * z,
      anchor[1] + m[13] + m[1] * x + m[5] * y + m[9] * z,
      anchor[2] + m[14] + m[2] * x + m[6] * y + m[10] * z,
    ],
    stood: [anchor[0] + m[12], anchor[1] + m[13], anchor[2] + m[14]],
    turns,
  }
}

const BLEND_QA = new Float64Array(4)
const BLEND_QB = new Float64Array(4)
const BLEND_Q = new Float64Array(4)

/**
 * Blends two column-major similarity matrices (rotation, uniform scale, translation) by `w` into `out` (which may alias
 * `b`): turns by slerp, scale and position linearly. Used to blend a body's placement out of a pose snapshot (#1059).
 */
export function blendSimilarity(a: ArrayLike<number>, b: ArrayLike<number>, w: number, out: Float32Array): void {
  const sa = decomposeSimilarity(a, 0, BLEND_QA, 0)
  const sb = decomposeSimilarity(b, 0, BLEND_QB, 0)
  slerpInto(BLEND_QA, 0, BLEND_QB, 0, w, BLEND_Q, 0)
  const s = sa + (sb - sa) * w
  const tx = a[12] + (b[12] - a[12]) * w, ty = a[13] + (b[13] - a[13]) * w, tz = a[14] + (b[14] - a[14]) * w
  const x = BLEND_Q[0], y = BLEND_Q[1], z = BLEND_Q[2], qw = BLEND_Q[3]
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = qw * x2, wy = qw * y2, wz = qw * z2
  out[0] = (1 - (yy + zz)) * s; out[1] = (xy + wz) * s; out[2] = (xz - wy) * s; out[3] = 0
  out[4] = (xy - wz) * s; out[5] = (1 - (xx + zz)) * s; out[6] = (yz + wx) * s; out[7] = 0
  out[8] = (xz + wy) * s; out[9] = (yz - wx) * s; out[10] = (1 - (xx + yy)) * s; out[11] = 0
  out[12] = tx; out[13] = ty; out[14] = tz; out[15] = 1
}
