// Joints no clip knows about (#2498): the ring finger bends when the index finger does.
//
// Every shipped clip, every grip and every fall turns the 34 joints of the shared rig, and that rig has only a thumb
// and an index finger. A pack with whole hands adds the other fingers as joints of their own, each naming the joint it
// follows. After a body has been posed, and before its joint matrices go to the GPU, each follower takes its source's
// turn away from rest and makes it about its own knuckle, in its own axes. So nothing that poses a body has to know.
//
// A follower's rest axes are written the way its source's are (length along Y, the bend about X), which is what lets
// the turn be taken over as it is. Matrices here are column-major, as in the joint palette: scene to cells, times the
// joint's world matrix, times its inverse bind.
import type { CharacterAsset } from './character-format.ts'

export interface FollowerRig {
  /** Per follower: joint, its parent's joint, source, the source's parent's joint. */
  readonly joints: Int32Array
  readonly gains: Float32Array
  /** Per follower: inverse bind of the parent, undone (16), then the joint's rest local matrix (16), its inverse bind (16). */
  readonly own: Float64Array
  /** Per follower: inverse bind of the source's parent, undone (16), and of the source, undone (16), the source's rest turn (quaternion, 4). */
  readonly from: Float64Array
}

const mul = (a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, out: Float64Array | Float32Array, oo: number): void => {
  for (let c = 0; c < 4; c++) {
    const x = b[bo + c * 4], y = b[bo + c * 4 + 1], z = b[bo + c * 4 + 2], w = b[bo + c * 4 + 3]
    for (let r = 0; r < 4; r++) out[oo + c * 4 + r] = a[ao + r] * x + a[ao + 4 + r] * y + a[ao + 8 + r] * z + a[ao + 12 + r] * w
  }
}

/** The inverse of a matrix made of a turn, an even scale and a move. */
function invertSimilarity(m: ArrayLike<number>, o: number): Float64Array {
  const s2 = m[o] * m[o] + m[o + 1] * m[o + 1] + m[o + 2] * m[o + 2] || 1
  const out = new Float64Array(16)
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) out[c * 4 + r] = m[o + r * 4 + c] / s2
  for (let r = 0; r < 3; r++) out[12 + r] = -(out[r] * m[o + 12] + out[4 + r] * m[o + 13] + out[8 + r] * m[o + 14])
  out[15] = 1
  return out
}

/** The turn from one joint's axes to another's, from their two world matrices (even scales cancel). */
function turnBetween(p: ArrayLike<number>, po: number, j: ArrayLike<number>, jo: number, q: Float64Array): void {
  const lp = Math.hypot(p[po], p[po + 1], p[po + 2]) || 1, lj = Math.hypot(j[jo], j[jo + 1], j[jo + 2]) || 1
  const k = 1 / (lp * lj)
  const at = (r: number, c: number) => (p[po + r * 4] * j[jo + c * 4] + p[po + r * 4 + 1] * j[jo + c * 4 + 1] + p[po + r * 4 + 2] * j[jo + c * 4 + 2]) * k
  const m00 = at(0, 0), m11 = at(1, 1), m22 = at(2, 2), t = m00 + m11 + m22
  if (t > 0) {
    const s = Math.sqrt(t + 1) * 2
    q[0] = (at(2, 1) - at(1, 2)) / s; q[1] = (at(0, 2) - at(2, 0)) / s; q[2] = (at(1, 0) - at(0, 1)) / s; q[3] = s / 4
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    q[0] = s / 4; q[1] = (at(0, 1) + at(1, 0)) / s; q[2] = (at(0, 2) + at(2, 0)) / s; q[3] = (at(2, 1) - at(1, 2)) / s
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    q[0] = (at(0, 1) + at(1, 0)) / s; q[1] = s / 4; q[2] = (at(1, 2) + at(2, 1)) / s; q[3] = (at(0, 2) - at(2, 0)) / s
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2
    q[0] = (at(0, 2) + at(2, 0)) / s; q[1] = (at(1, 2) + at(2, 1)) / s; q[2] = s / 4; q[3] = (at(1, 0) - at(0, 1)) / s
  }
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1
  q[0] /= l; q[1] /= l; q[2] /= l; q[3] /= l
}

/** What `poseFollowers` needs of a pack, or null for one without followers. */
export function followerRig(asset: Pick<CharacterAsset, 'followers' | 'nodes' | 'jointNodes' | 'inverseBindMatrices'>): FollowerRig | null {
  const list = asset.followers
  if (!list?.length) return null
  const jointOf = new Map<number, number>()
  asset.jointNodes.forEach((node, j) => { jointOf.set(node, j) })
  const parentJoint = (j: number): number => {
    const p = jointOf.get(asset.nodes[asset.jointNodes[j]].parent)
    if (p === undefined) throw new Error(`"${asset.nodes[asset.jointNodes[j]].name}" follows or is followed, but its parent is not a joint`)
    return p
  }
  const n = list.length, ibm = asset.inverseBindMatrices
  const rig: FollowerRig = { joints: new Int32Array(n * 4), gains: new Float32Array(n), own: new Float64Array(n * 48), from: new Float64Array(n * 36) }
  const q = new Float64Array(4)
  for (let i = 0; i < n; i++) {
    const { joint, source, gain } = list[i]
    const parent = parentJoint(joint), sourceParent = parentJoint(source)
    rig.joints.set([joint, parent, source, sourceParent], i * 4)
    rig.gains[i] = gain
    const bindParent = invertSimilarity(ibm, parent * 16), bind = invertSimilarity(ibm, joint * 16)
    rig.own.set(bindParent, i * 48)
    mul(ibm, parent * 16, bind, 0, rig.own, i * 48 + 16)
    rig.own.set(ibm.subarray(joint * 16, joint * 16 + 16), i * 48 + 32)
    const bindSource = invertSimilarity(ibm, source * 16), bindSourceParent = invertSimilarity(ibm, sourceParent * 16)
    rig.from.set(bindSourceParent, i * 36)
    rig.from.set(bindSource, i * 36 + 16)
    turnBetween(bindSourceParent, 0, bindSource, 0, q)
    rig.from.set(q, i * 36 + 32)
  }
  return rig
}

const parentWorld = new Float64Array(16), sourceWorld = new Float64Array(16), local = new Float64Array(16), turned = new Float64Array(16), world = new Float64Array(16)
const now = new Float64Array(4)

/** Poses every follower in a joint palette whose other joints are already posed. `at` is the body's first float in it. */
export function poseFollowers(rig: FollowerRig, palette: Float32Array, at: number): void {
  const { joints, own, from, gains } = rig
  for (let i = 0; i < gains.length; i++) {
    const joint = joints[i * 4], parent = joints[i * 4 + 1], source = joints[i * 4 + 2], sourceParent = joints[i * 4 + 3]
    mul(palette, at + sourceParent * 16, from, i * 36, parentWorld, 0)
    mul(palette, at + source * 16, from, i * 36 + 16, sourceWorld, 0)
    turnBetween(parentWorld, 0, sourceWorld, 0, now)
    // rest^-1 * now: the turn in the source's own axes.
    const r = i * 36 + 32, rx = -from[r], ry = -from[r + 1], rz = -from[r + 2], rw = from[r + 3]
    let x = rw * now[0] + rx * now[3] + ry * now[2] - rz * now[1]
    let y = rw * now[1] - rx * now[2] + ry * now[3] + rz * now[0]
    let z = rw * now[2] + rx * now[1] - ry * now[0] + rz * now[3]
    let w = rw * now[3] - rx * now[0] - ry * now[1] - rz * now[2]
    if (w < 0) { x = -x; y = -y; z = -z; w = -w }
    const g = gains[i]
    if (g !== 1) {
      const l = Math.hypot(x, y, z)
      if (l > 1e-9) {
        const half = Math.atan2(l, w) * g, k = Math.sin(half) / l
        x *= k; y *= k; z *= k; w = Math.cos(half)
      }
    }
    turned.set([
      1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
      2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
      2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
      0, 0, 0, 1,
    ])
    mul(own, i * 48 + 16, turned, 0, local, 0)
    mul(palette, at + parent * 16, own, i * 48, parentWorld, 0)
    mul(parentWorld, 0, local, 0, world, 0)
    mul(world, 0, own, i * 48 + 32, palette, at + joint * 16)
  }
}
