// Model-space pose adjustments for skinned characters: forward kinematics, turning a bone about an axis of the model,
// moving the hips, and a two-bone solver for arms and legs (#1083, #1130, #1131, #1176).
//
// Clips are local turns; the fixes laid over them (a body twisted toward where it walks, elbows kept in at the sides,
// a lean into a push or up a hill, a foot set on a slope) are wanted in the model's own frame (feet at 0, facing -Z,
// cells). Each one reads the world matrices of the last forward pass and writes local turns back, so the caller runs
// `forwardKinematics` again before reading positions that an edit moved.
//
// Pure TypeScript with no GPU imports, so `engine/test/character-skin.mjs` drives it in Node on the shipped packs.
import type { CharacterAsset } from './character-format.ts'

/** The bones the adjustments turn, by node index (-1 where the rig has none). */
export interface LimbRig {
  readonly hips: number
  /** Spine, Spine1, Spine2 (whichever the rig has), pelvis to chest. */
  readonly spine: readonly number[]
  readonly neck: number
  readonly head: number
  /** [upper arm, forearm, hand] per side, or null. */
  readonly armL: readonly [number, number, number] | null
  readonly armR: readonly [number, number, number] | null
  /** [thigh, shin, foot] per side, or null. */
  readonly legL: readonly [number, number, number] | null
  readonly legR: readonly [number, number, number] | null
  /** Toe base bone index per side (-1 where absent). */
  readonly toeL: number
  readonly toeR: number
  /** Bind-pose ankle & toe Y in model space (cells above the Y=0 sole plane). */
  readonly ankleLY: number
  readonly ankleRY: number
  readonly toeLY: number
  readonly toeRY: number
  /**
   * 12-direction convex-hull sole contour offsets per foot (`[along0, side0, ..., along11, side11]`, 24 floats)
   * relative to the ankle in the bind-pose `(ankle -> toe)` XZ basis, or `null` when unavailable.
   */
  readonly soleL: Float32Array | null
  readonly soleR: Float32Array | null
}

function normName(name: string): string {
  return name.toLowerCase().replace(/^.*mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
}

const rigs = new WeakMap<CharacterAsset, LimbRig>()

/** The limb bones of a pack by their Mixamo names, cached per asset. */
export function limbRigFor(asset: CharacterAsset): LimbRig {
  const hit = rigs.get(asset)
  if (hit) return hit
  const byName = new Map<string, number>()
  asset.nodes.forEach((nd, i) => { const k = normName(nd.name); if (!byName.has(k)) byName.set(k, i) })
  const get = (k: string): number => byName.get(k) ?? -1
  const chain = (a: string, b: string, c: string): [number, number, number] | null => {
    const x = get(a), y = get(b), z = get(c)
    return x >= 0 && y >= 0 && z >= 0 && asset.nodes[y].parent === x && asset.nodes[z].parent === y ? [x, y, z] : null
  }
  const spine: number[] = []
  for (const k of ['spine', 'spine1', 'spine2', 'spine3']) { const i = get(k); if (i >= 0) spine.push(i) }
  const legL = chain('leftupleg', 'leftleg', 'leftfoot')
  const legR = chain('rightupleg', 'rightleg', 'rightfoot')
  const toeL = get('lefttoebase')
  const toeR = get('righttoebase')
  let ankleLY = 0, ankleRY = 0, toeLY = 0, toeRY = 0
  let soleL: Float32Array | null = null, soleR: Float32Array | null = null
  if ((legL || legR) && asset.evalOrder?.length && asset.rootNorm) {
    const n = asset.nodes.length
    const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
    for (let i = 0; i < n; i++) {
      const nd = asset.nodes[i]
      t[i * 3] = nd.translation[0]; t[i * 3 + 1] = nd.translation[1]; t[i * 3 + 2] = nd.translation[2]
      r[i * 4] = nd.rotation[0]; r[i * 4 + 1] = nd.rotation[1]; r[i * 4 + 2] = nd.rotation[2]; r[i * 4 + 3] = nd.rotation[3]
      s[i * 3] = nd.scale[0]; s[i * 3 + 1] = nd.scale[1]; s[i * 3 + 2] = nd.scale[2]
    }
    forwardKinematics(asset, t, r, s, wm)
    if (legL) ankleLY = wm[legL[2] * 16 + 13]
    if (legR) ankleRY = wm[legR[2] * 16 + 13]
    if (toeL >= 0) toeLY = wm[toeL * 16 + 13]
    if (toeR >= 0) toeRY = wm[toeR * 16 + 13]

    if (legL && legR && asset.staticVertices?.length && asset.skinJoints?.length && asset.skinWeights?.length && asset.inverseBindMatrices?.length && asset.jointNodes?.length) {
      const nJoints = asset.jointNodes.length
      const J = new Float32Array(nJoints * 16)
      for (let j = 0; j < nJoints; j++) mulMat4Into(wm, asset.jointNodes[j] * 16, asset.inverseBindMatrices, j * 16, J, j * 16)
      const footLJoints = new Uint8Array(nJoints), footRJoints = new Uint8Array(nJoints)
      for (let j = 0; j < nJoints; j++) {
        const k = normName(asset.nodes[asset.jointNodes[j]].name)
        if (k === 'leftfoot' || k === 'lefttoebase') footLJoints[j] = 1
        else if (k === 'rightfoot' || k === 'righttoebase') footRJoints[j] = 1
      }
      const basis = (ankle: number, toe: number): [number, number, number, number] => {
        const ax = wm[ankle * 16 + 12], az = wm[ankle * 16 + 14]
        const tx = toe >= 0 ? wm[toe * 16 + 12] : ax, tz = toe >= 0 ? wm[toe * 16 + 14] : az - 1.5
        const dx = tx - ax, dz = tz - az, l = Math.hypot(dx, dz)
        return l > 1e-4 ? [ax, az, dx / l, dz / l] : [ax, az, 0, -1]
      }
      const [axL, azL, dxL, dzL] = basis(legL[2], toeL)
      const [axR, azR, dxR, dzR] = basis(legR[2], toeR)
      const DIRS = 12
      const hullL = new Float32Array(DIRS * 2), hullR = new Float32Array(DIRS * 2)
      const bestL = new Float64Array(DIRS).fill(-Infinity), bestR = new Float64Array(DIRS).fill(-Infinity)
      const V = asset.staticVertices, sj = asset.skinJoints, sw = asset.skinWeights
      const ca = new Float64Array(DIRS), sa = new Float64Array(DIRS)
      for (let k = 0; k < DIRS; k++) { ca[k] = Math.cos((k * Math.PI * 2) / DIRS); sa[k] = Math.sin((k * Math.PI * 2) / DIRS) }
      for (let v = 0; v < asset.vertexCount; v++) {
        let wL = 0, wR = 0
        for (let i = 0; i < 4; i++) {
          const w = sw[v * 4 + i] / 65535
          if (!w) continue
          const j = sj[v * 4 + i]
          if (footLJoints[j]) wL += w
          if (footRJoints[j]) wR += w
        }
        if (wL <= 0.5 && wR <= 0.5) continue
        const o = v * 12, x = V[o], y = V[o + 1], z = V[o + 2]
        let wx = 0, wy = 0, wz = 0
        for (let i = 0; i < 4; i++) {
          const w = sw[v * 4 + i] / 65535
          if (!w) continue
          const jo = sj[v * 4 + i] * 16
          wx += w * (J[jo] * x + J[jo + 4] * y + J[jo + 8] * z + J[jo + 12])
          wy += w * (J[jo + 1] * x + J[jo + 5] * y + J[jo + 9] * z + J[jo + 13])
          wz += w * (J[jo + 2] * x + J[jo + 6] * y + J[jo + 10] * z + J[jo + 14])
        }
        if (wy > 0.7) continue
        if (wL > 0.5) {
          const px = wx - axL, pz = wz - azL, al = px * dxL + pz * dzL, sd = px * -dzL + pz * dxL
          for (let k = 0; k < DIRS; k++) {
            const p = al * ca[k] + sd * sa[k]
            if (p > bestL[k]) { bestL[k] = p; hullL[k * 2] = al; hullL[k * 2 + 1] = sd }
          }
        }
        if (wR > 0.5) {
          const px = wx - axR, pz = wz - azR, al = px * dxR + pz * dzR, sd = px * -dzR + pz * dxR
          for (let k = 0; k < DIRS; k++) {
            const p = al * ca[k] + sd * sa[k]
            if (p > bestR[k]) { bestR[k] = p; hullR[k * 2] = al; hullR[k * 2 + 1] = sd }
          }
        }
      }
      if (bestL[0] > -Infinity) {
        for (let k = 0; k < DIRS; k++) { hullL[k * 2] += ca[k] * 0.05; hullL[k * 2 + 1] += sa[k] * 0.05 }
        soleL = hullL
      }
      if (bestR[0] > -Infinity) {
        for (let k = 0; k < DIRS; k++) { hullR[k * 2] += ca[k] * 0.05; hullR[k * 2 + 1] += sa[k] * 0.05 }
        soleR = hullR
      }
    }
  }
  const rig: LimbRig = {
    hips: asset.bones.hips >= 0 ? asset.bones.hips : get('hips'),
    spine,
    neck: get('neck'),
    head: asset.bones.head >= 0 ? asset.bones.head : get('head'),
    armL: chain('leftarm', 'leftforearm', 'lefthand'),
    armR: chain('rightarm', 'rightforearm', 'righthand'),
    legL,
    legR,
    toeL,
    toeR,
    ankleLY,
    ankleRY,
    toeLY,
    toeRY,
    soleL,
    soleR,
  }
  rigs.set(asset, rig)
  return rig
}

// ── Matrices and quaternions (column-major 4x4, quaternions x, y, z, w) ──

export function writeTrsMat(t: ArrayLike<number>, tOff: number, r: ArrayLike<number>, rOff: number, s: ArrayLike<number>, sOff: number, out: Float32Array, outOff: number): void {
  const x = r[rOff], y = r[rOff + 1], z = r[rOff + 2], w = r[rOff + 3]
  const sx = s[sOff], sy = s[sOff + 1], sz = s[sOff + 2]
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2
  const yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  out[outOff + 0] = (1 - (yy + zz)) * sx
  out[outOff + 1] = (xy + wz) * sx
  out[outOff + 2] = (xz - wy) * sx
  out[outOff + 3] = 0
  out[outOff + 4] = (xy - wz) * sy
  out[outOff + 5] = (1 - (xx + zz)) * sy
  out[outOff + 6] = (yz + wx) * sy
  out[outOff + 7] = 0
  out[outOff + 8] = (xz + wy) * sz
  out[outOff + 9] = (yz - wx) * sz
  out[outOff + 10] = (1 - (xx + yy)) * sz
  out[outOff + 11] = 0
  out[outOff + 12] = t[tOff]
  out[outOff + 13] = t[tOff + 1]
  out[outOff + 14] = t[tOff + 2]
  out[outOff + 15] = 1
}

export function mulMat4Into(a: Float32Array, aOff: number, b: Float32Array, bOff: number, dst: Float32Array, dstOff: number): void {
  const a00 = a[aOff + 0], a10 = a[aOff + 1], a20 = a[aOff + 2], a30 = a[aOff + 3]
  const a01 = a[aOff + 4], a11 = a[aOff + 5], a21 = a[aOff + 6], a31 = a[aOff + 7]
  const a02 = a[aOff + 8], a12 = a[aOff + 9], a22 = a[aOff + 10], a32 = a[aOff + 11]
  const a03 = a[aOff + 12], a13 = a[aOff + 13], a23 = a[aOff + 14], a33 = a[aOff + 15]
  for (let c = 0; c < 4; c++) {
    const bo = bOff + c * 4, o = dstOff + c * 4
    const b0 = b[bo], b1 = b[bo + 1], b2 = b[bo + 2], b3 = b[bo + 3]
    dst[o + 0] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3
    dst[o + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3
    dst[o + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3
    dst[o + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3
  }
}

const LOCAL_MAT = new Float32Array(16)

/** World (model-space) matrices of every node for a local pose, pre-multiplying `rootNorm` at the roots. */
export function forwardKinematics(asset: CharacterAsset, t: Float32Array, r: Float32Array, s: Float32Array, wm: Float32Array): void {
  const nodes = asset.nodes, order = asset.evalOrder
  for (let k = 0; k < order.length; k++) {
    const i = order[k]
    const parent = nodes[i].parent
    writeTrsMat(t, i * 3, r, i * 4, s, i * 3, LOCAL_MAT, 0)
    if (parent >= 0) mulMat4Into(wm, parent * 16, LOCAL_MAT, 0, wm, i * 16)
    else mulMat4Into(asset.rootNorm, 0, LOCAL_MAT, 0, wm, i * 16)
  }
}

/** The rotation of a (similarity) matrix's upper 3x3 as a unit quaternion. */
export function quatFromMat(m: ArrayLike<number>, o: number, out: Float64Array, oo: number): void {
  const sx = Math.hypot(m[o], m[o + 1], m[o + 2]) || 1
  const sy = Math.hypot(m[o + 4], m[o + 5], m[o + 6]) || 1
  const sz = Math.hypot(m[o + 8], m[o + 9], m[o + 10]) || 1
  const m00 = m[o] / sx, m10 = m[o + 1] / sx, m20 = m[o + 2] / sx
  const m01 = m[o + 4] / sy, m11 = m[o + 5] / sy, m21 = m[o + 6] / sy
  const m02 = m[o + 8] / sz, m12 = m[o + 9] / sz, m22 = m[o + 10] / sz
  const tr = m00 + m11 + m22
  let x: number, y: number, z: number, w: number
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2
    w = 0.25 * s; x = (m21 - m12) / s; y = (m02 - m20) / s; z = (m10 - m01) / s
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s
  }
  const l = Math.hypot(x, y, z, w) || 1
  out[oo] = x / l; out[oo + 1] = y / l; out[oo + 2] = z / l; out[oo + 3] = w / l
}

/** `out = a * b`; `out` may alias either. */
export function qmul(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, out: Float64Array | Float32Array, oo: number): void {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3]
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3]
  const x = aw * bx + ax * bw + ay * bz - az * by
  const y = aw * by - ax * bz + ay * bw + az * bx
  const z = aw * bz + ax * by - ay * bx + az * bw
  const w = aw * bw - ax * bx - ay * by - az * bz
  const l = Math.hypot(x, y, z, w) || 1
  out[oo] = x / l; out[oo + 1] = y / l; out[oo + 2] = z / l; out[oo + 3] = w / l
}

/** Rotates `v` (3 floats at `vo`) by unit quaternion `q` into `out`. */
export function qrot(q: ArrayLike<number>, qo: number, vx: number, vy: number, vz: number, out: Float64Array, oo = 0): void {
  const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3]
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx)
  out[oo] = vx + w * tx + (y * tz - z * ty)
  out[oo + 1] = vy + w * ty + (z * tx - x * tz)
  out[oo + 2] = vz + w * tz + (x * ty - y * tx)
}

/** Quaternion turning by `angle` radians about the axis (ax, ay, az) (normalized here). */
export function qaxis(ax: number, ay: number, az: number, angle: number, out: Float64Array, oo = 0): void {
  const l = Math.hypot(ax, ay, az)
  if (!(l > 1e-9) || !Number.isFinite(angle)) { out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 1; return }
  const s = Math.sin(angle * 0.5) / l
  out[oo] = ax * s; out[oo + 1] = ay * s; out[oo + 2] = az * s; out[oo + 3] = Math.cos(angle * 0.5)
}

/** Shortest-arc quaternion turning direction `a` onto direction `b`. */
export function qbetween(ax: number, ay: number, az: number, bx: number, by: number, bz: number, out: Float64Array, oo = 0): void {
  const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz)
  if (!(la > 1e-9) || !(lb > 1e-9)) { out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 1; return }
  ax /= la; ay /= la; az /= la; bx /= lb; by /= lb; bz /= lb
  const d = ax * bx + ay * by + az * bz
  if (d < -0.999999) {
    // Opposite: any axis at right angles to a.
    let px = 0, py = -az, pz = ay
    if (Math.hypot(px, py, pz) < 1e-6) { px = az; py = 0; pz = -ax }
    qaxis(px, py, pz, Math.PI, out, oo)
    return
  }
  const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx
  const w = 1 + d
  const l = Math.hypot(cx, cy, cz, w)
  out[oo] = cx / l; out[oo + 1] = cy / l; out[oo + 2] = cz / l; out[oo + 3] = w / l
}

const PW = new Float64Array(4)
const PWI = new Float64Array(4)
const TMP = new Float64Array(4)

/** World rotation of `node`'s parent (or of `rootNorm` for a root) from the last forward pass. */
function parentWorldQuat(asset: CharacterAsset, wm: Float32Array, node: number, out: Float64Array): void {
  const p = asset.nodes[node].parent
  if (p >= 0) quatFromMat(wm, p * 16, out, 0)
  else quatFromMat(asset.rootNorm, 0, out, 0)
}

/**
 * Turns `node` by the model-space rotation `dq` (applied about the node's own pivot), keeping its children attached:
 * `local' = inverse(parentWorld) * dq * parentWorld * local`.
 */
export function rotateNodeModel(asset: CharacterAsset, wm: Float32Array, localR: Float32Array, node: number, dq: ArrayLike<number>): void {
  if (node < 0) return
  parentWorldQuat(asset, wm, node, PW)
  PWI[0] = -PW[0]; PWI[1] = -PW[1]; PWI[2] = -PW[2]; PWI[3] = PW[3]
  qmul(dq, 0, PW, 0, TMP, 0)
  qmul(PWI, 0, TMP, 0, TMP, 0)
  qmul(TMP, 0, localR, node * 4, localR, node * 4)
}

/** Turns `node` by `angle` about a model-space axis. */
export function rotateNodeModelAxis(asset: CharacterAsset, wm: Float32Array, localR: Float32Array, node: number, ax: number, ay: number, az: number, angle: number): void {
  if (node < 0 || Math.abs(angle) < 1e-6) return
  qaxis(ax, ay, az, angle, AX, 0)
  rotateNodeModel(asset, wm, localR, node, AX)
}
const AX = new Float64Array(4)


/** Moves `node` by a model-space offset (cells), whatever its parent's turn and scale. */
export function translateNodeModel(asset: CharacterAsset, wm: Float32Array, localT: Float32Array, node: number, dx: number, dy: number, dz: number): void {
  if (node < 0) return
  const p = asset.nodes[node].parent
  const m = p >= 0 ? wm : asset.rootNorm, o = p >= 0 ? p * 16 : 0
  // The offset through the inverse of the parent's 3x3 (columns a, b, c): its scale need not be the same on each axis.
  const ax = m[o], ay = m[o + 1], az = m[o + 2], bx = m[o + 4], by = m[o + 5], bz = m[o + 6], cx = m[o + 8], cy = m[o + 9], cz = m[o + 10]
  const ux = by * cz - bz * cy, uy = bz * cx - bx * cz, uz = bx * cy - by * cx
  const det = ax * ux + ay * uy + az * uz
  if (!(Math.abs(det) > 1e-12)) return
  localT[node * 3] += (dx * ux + dy * uy + dz * uz) / det
  localT[node * 3 + 1] += (dx * (cy * az - cz * ay) + dy * (cz * ax - cx * az) + dz * (cx * ay - cy * ax)) / det
  localT[node * 3 + 2] += (dx * (ay * bz - az * by) + dy * (az * bx - ax * bz) + dz * (ax * by - ay * bx)) / det
}

const WA = new Float64Array(4), WB = new Float64Array(4), WC = new Float64Array(4)
const D1 = new Float64Array(4), D2 = new Float64Array(4), Q = new Float64Array(4), QI = new Float64Array(4)
const BV = new Float64Array(3)

/**
 * Two-bone solve in model space for the chain `a -> b -> c` (shoulder, elbow, wrist or hip, knee, ankle): puts `c` at
 * `target` with `b` bent toward `pole` (a direction from `a`), and gives `c` the world turn `endRot` (or keeps the
 * one it had). `weight` blends from the clip's pose (0) to the solve (1). Out of reach, the limb straightens toward
 * the target. Reads `wm` (the last forward pass) and writes `localR` of `a`, `b` and `c`.
 */
export function solveTwoBone(
  asset: CharacterAsset,
  wm: Float32Array,
  localR: Float32Array,
  chain: readonly [number, number, number],
  tx: number, ty: number, tz: number,
  px: number, py: number, pz: number,
  weight: number,
  endRot: ArrayLike<number> | null = null,
): void {
  if (!(weight > 1e-4)) return
  const [a, b, c] = chain
  const ax = wm[a * 16 + 12], ay = wm[a * 16 + 13], az = wm[a * 16 + 14]
  const bx = wm[b * 16 + 12], by = wm[b * 16 + 13], bz = wm[b * 16 + 14]
  const cx = wm[c * 16 + 12], cy = wm[c * 16 + 13], cz = wm[c * 16 + 14]
  // The target, blended from where the clip put the end.
  tx = cx + (tx - cx) * weight; ty = cy + (ty - cy) * weight; tz = cz + (tz - cz) * weight
  const l1 = Math.hypot(bx - ax, by - ay, bz - az), l2 = Math.hypot(cx - bx, cy - by, cz - bz)
  let ux = tx - ax, uy = ty - ay, uz = tz - az
  const dist = Math.hypot(ux, uy, uz)
  if (!(l1 > 1e-6) || !(l2 > 1e-6) || !(dist > 1e-6)) return
  ux /= dist; uy /= dist; uz /= dist
  const d = Math.min(Math.max(dist, Math.abs(l1 - l2) + 1e-4), l1 + l2 - 1e-4)
  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
  const sinA = Math.sqrt(1 - cosA * cosA)
  // The bend plane: the pole's part at right angles to the reach (else the clip's own elbow or knee).
  let vx = px, vy = py, vz = pz
  let along = vx * ux + vy * uy + vz * uz
  vx -= ux * along; vy -= uy * along; vz -= uz * along
  let vl = Math.hypot(vx, vy, vz)
  if (vl < 1e-6) {
    vx = bx - ax; vy = by - ay; vz = bz - az
    along = vx * ux + vy * uy + vz * uz
    vx -= ux * along; vy -= uy * along; vz -= uz * along
    vl = Math.hypot(vx, vy, vz)
  }
  if (vl < 1e-6) {
    // Pole and limb both lie along the reach: any way across it will do, taken from the axis least along it.
    const least = Math.abs(ux) <= Math.abs(uy) && Math.abs(ux) <= Math.abs(uz) ? 0 : Math.abs(uy) <= Math.abs(uz) ? 1 : 2
    along = least === 0 ? ux : least === 1 ? uy : uz
    vx = (least === 0 ? 1 : 0) - ux * along; vy = (least === 1 ? 1 : 0) - uy * along; vz = (least === 2 ? 1 : 0) - uz * along
    vl = Math.hypot(vx, vy, vz)
  }
  vx /= vl; vy /= vl; vz /= vl
  const nbx = ax + l1 * (ux * cosA + vx * sinA), nby = ay + l1 * (uy * cosA + vy * sinA), nbz = az + l1 * (uz * cosA + vz * sinA)

  quatFromMat(wm, a * 16, WA, 0)
  quatFromMat(wm, b * 16, WB, 0)
  quatFromMat(wm, c * 16, WC, 0)
  // The upper bone onto the new elbow or knee.
  qbetween(bx - ax, by - ay, bz - az, nbx - ax, nby - ay, nbz - az, D1, 0)
  rotateNodeModel(asset, wm, localR, a, D1)
  // The lower bone (turned with the upper one) onto the target.
  qrot(D1, 0, cx - bx, cy - by, cz - bz, BV)
  qbetween(BV[0], BV[1], BV[2], tx - nbx, ty - nby, tz - nbz, D2, 0)
  // local_b' = inverse(WA') * D2 * D1 * WB, with WA' = D1 * WA.
  qmul(D2, 0, D1, 0, Q, 0)
  qmul(Q, 0, WB, 0, Q, 0) // new world turn of b
  qmul(D1, 0, WA, 0, QI, 0)
  QI[0] = -QI[0]; QI[1] = -QI[1]; QI[2] = -QI[2]
  qmul(QI, 0, Q, 0, localR, b * 4)
  // The end keeps its world turn (or takes the one asked for): local_c' = inverse(WB') * want.
  const want = endRot ?? WC
  QI[0] = -Q[0]; QI[1] = -Q[1]; QI[2] = -Q[2]; QI[3] = Q[3]
  qmul(QI, 0, want, 0, localR, c * 4)
}

/** Wraps an angle to (-pi, pi]. */
export function wrapAngle(a: number): number {
  if (!Number.isFinite(a)) return 0
  a = a % (Math.PI * 2)
  if (a > Math.PI) a -= Math.PI * 2
  else if (a <= -Math.PI) a += Math.PI * 2
  return a
}
