// Whether the near edge of the picture would cut somebody open (#3165): their own figure, with the eye close behind its head.
// By the pose it is about to be drawn with: a box round what goes with each joint, in the joint's own axes, against the box
// between the eye and the near plane. So a jump, a crouch, a look down or a seat need no rule of their own.
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import type { EyeView, NearEye } from '../../engine/page/character-renderer.ts'
import type { CharacterAnimInstance } from './character-anim.ts'
import type { Person } from '../../engine/page/people.ts'

/** The picture's near plane (cells). */
const PLANE = 1
/** How near that edge a part may come before they are hidden, how far all of them must be to be shown again (cells), and for how long (seconds):
 *  longer for one hidden again within `SOON` of being shown, as by an eye that swings to and fro beside a wall. */
const HIDE = 0.25, SHOW = 0.9, AFTER = 0.2, LATER = 1, SOON = 2
/** The jetpack on the chest's own axes (`Person.chest`), middle and half sizes (cells), its fins out: engine/sf/weapons/jetpack.glb. */
const PACK = [0, -0.8, 0.85, 4.2, 3, 2.65]

/** By joint: the middle and half the size of what mostly goes with it, in the joint's own axes; a size under 0 for none. */
const boxes = new WeakMap<object, Float32Array>()
function boxesOf(asset: CharacterAsset): Float32Array {
  const known = boxes.get(asset.staticVertices)
  if (known) return known
  const { staticVertices: V, skinWeights: W, skinJoints: K, inverseBindMatrices: B } = asset, joints = asset.jointNodes.length
  const out = new Float32Array(joints * 6), low = new Float32Array(joints * 3).fill(Infinity), high = new Float32Array(joints * 3).fill(-Infinity)
  for (let v = 0; v < asset.vertexCount; v++) {
    const o = v * CHR_STATIC_FLOATS
    // (What a second joint pulls at as hard as the first is in the boxes of both.)
    for (let k = v * 4; k < v * 4 + 4; k++) {
      if (W[k] < 0.3) continue
      const j = K[k], b = j * 16
      for (let r = 0; r < 3; r++) {
        const x = B[b + r] * V[o] + B[b + 4 + r] * V[o + 1] + B[b + 8 + r] * V[o + 2] + B[b + 12 + r]
        if (x < low[j * 3 + r]) low[j * 3 + r] = x
        if (x > high[j * 3 + r]) high[j * 3 + r] = x
      }
    }
  }
  for (let j = 0; j < joints; j++) for (let r = 0; r < 3; r++) {
    const a = low[j * 3 + r], b = high[j * 3 + r]
    out[j * 6 + r] = a <= b ? (a + b) / 2 : 0
    out[j * 6 + 3 + r] = a <= b ? (b - a) / 2 : -1
  }
  boxes.set(asset.staticVertices, out)
  return out
}

// A box as the eye sees it: its middle, then its three half edges (right, up, ahead).
const S = new Float64Array(12)
/** Whether the box in `S` is within `by` of the one before the eye, `wide` by `tall` by the near plane (half sizes): apart along none of the 15 ways two boxes can be. */
function meets(wide: number, tall: number, by: number): boolean {
  const hx = wide + by, hy = tall + by, hz = PLANE / 2 + by, x = S[0], y = S[1], z = S[2] - PLANE / 2
  const apart = (a: number, b: number, c: number): boolean => Math.abs(a * x + b * y + c * z) > hx * Math.abs(a) + hy * Math.abs(b) + hz * Math.abs(c)
    + Math.abs(a * S[3] + b * S[4] + c * S[5]) + Math.abs(a * S[6] + b * S[7] + c * S[8]) + Math.abs(a * S[9] + b * S[10] + c * S[11]) + 1e-9
  if (apart(1, 0, 0) || apart(0, 1, 0) || apart(0, 0, 1)) return false
  for (let i = 3; i < 12; i += 3) {
    const a = S[i], b = S[i + 1], c = S[i + 2], n = i === 9 ? 3 : i + 3
    if (apart(0, c, -b) || apart(-c, 0, a) || apart(b, -a, 0)) return false
    if (apart(b * S[n + 2] - c * S[n + 1], c * S[n] - a * S[n + 2], a * S[n + 1] - b * S[n])) return false
  }
  return true
}

/** A gun on the hand's axes (`Person.handR`), middle and half sizes: from its muzzle to behind the grip, a shoulder gun's stock too. */
const GUN = [0, 0, 0, 0.5, 0, 1.75]
function gunBox(muzzle: readonly number[]): readonly number[] {
  const back = muzzle[1] < -4 ? 6.3 : 3
  GUN[1] = (muzzle[1] + back) / 2; GUN[4] = (back - muzzle[1]) / 2
  return GUN
}

/** Whether anything of `p` as it stands in `inst` is within `by` cells of the near edge of the picture from `view`. */
export function nearEdge(inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, view: EyeView, by: number): boolean {
  const box = boxesOf(inst.asset), { worldMats: w, model: m } = inst, { eye, right, up, forward } = view, nodes = inst.asset.jointNodes
  const tall = PLANE * view.tanHalf, wide = tall * view.aspect, from = [anchor[0] - eye[0], anchor[1] - eye[1], anchor[2] - eye[2]]
  const see = (o: number, x: number, y: number, z: number): void => {
    S[o] = x * right[0] + y * right[1] + z * right[2]
    S[o + 1] = x * up[0] + y * up[1] + z * up[2]
    S[o + 2] = x * forward[0] + y * forward[1] + z * forward[2]
  }
  for (let j = 0; j < nodes.length; j++) {
    const b = j * 6, o = nodes[j] * 16
    if (box[b + 3] < 0) continue
    for (let c = -1; c < 3; c++) {
      let x: number, y: number, z: number
      if (c < 0) {
        x = w[o] * box[b] + w[o + 4] * box[b + 1] + w[o + 8] * box[b + 2] + w[o + 12]
        y = w[o + 1] * box[b] + w[o + 5] * box[b + 1] + w[o + 9] * box[b + 2] + w[o + 13]
        z = w[o + 2] * box[b] + w[o + 6] * box[b + 1] + w[o + 10] * box[b + 2] + w[o + 14]
      } else { const h = box[b + 3 + c]; x = w[o + c * 4] * h; y = w[o + c * 4 + 1] * h; z = w[o + c * 4 + 2] * h }
      const at = c < 0 ? 1 : 0
      see((c + 1) * 3, m[0] * x + m[4] * y + m[8] * z + at * (m[12] + from[0]), m[1] * x + m[5] * y + m[9] * z + at * (m[13] + from[1]), m[2] * x + m[6] * y + m[10] * z + at * (m[14] + from[2]))
    }
    if (meets(wide, tall, by)) return true
  }
  const hung = (f: ArrayLike<number>, q: readonly number[]): boolean => {
    see(0, f[9] + f[0] * q[0] + f[3] * q[1] + f[6] * q[2] - eye[0], f[10] + f[1] * q[0] + f[4] * q[1] + f[7] * q[2] - eye[1], f[11] + f[2] * q[0] + f[5] * q[1] + f[8] * q[2] - eye[2])
    for (let c = 0; c < 3; c++) see(3 + c * 3, f[c * 3] * q[3 + c], f[c * 3 + 1] * q[3 + c], f[c * 3 + 2] * q[3 + c])
    return meets(wide, tall, by)
  }
  const hand = p.handDrawn ?? p.handR
  return Boolean(p.weaponMesh && hand && hung(hand, gunBox(p.weaponMesh.muzzle)) || p.packed && p.chest && hung(p.chest, PACK))
}

/** Settles whether `p` is hidden in this frame: at once when something would be cut, and shown again once all has been well clear for a moment. */
export function stepNearEye(near: NearEye, inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, view: EyeView, now: number): boolean {
  if (!near.close) { near.clear = NaN; return near.hidden = false }
  if (!near.hidden) {
    near.clear = NaN
    if (nearEdge(inst, p, anchor, view, HIDE)) { near.hidden = true; near.wait = now >= near.shown && now - near.shown < SOON ? LATER : AFTER }
    return near.hidden
  }
  if (nearEdge(inst, p, anchor, view, SHOW)) near.clear = NaN
  else if (Number.isNaN(near.clear) || now < near.clear) near.clear = now
  else if (now - near.clear >= near.wait) { near.hidden = false; near.shown = now }
  return near.hidden
}
