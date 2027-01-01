// Whether the near edge of the picture would cut somebody open (#3165): their own figure, with the eye close behind its head.
// By the pose it is about to be drawn with: a box round what goes with each joint, in the joint's own axes, against the box
// between the eye and the near plane. So a jump, a crouch, a look down or a seat need no rule of their own.
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import type { EyeView, NearEye } from '../../engine/page/character-renderer.ts'
import type { CharacterAnimInstance } from './character-anim.ts'
import type { Person } from '../../engine/page/people.ts'
import { weaponBoxes } from '../../engine/page/weapon-mesh.ts'

/** The picture's near plane (cells). */
const PLANE = 1
/** How near that edge a part may come before they are hidden, how far all of them must be to be shown again (cells), and for how long (seconds):
 *  longer for one hidden again within `SOON` of being shown, as by an eye that swings to and fro beside a wall. */
const HIDE = 0.1, SHOW = 0.9, AFTER = 0.2, LATER = 1, SOON = 2
/** The jetpack on the chest's own axes (`Person.chest`), middles and half sizes (cells): its body, and its fins as far as they come out. engine/sf/weapons/jetpack.glb. */
const PACK = Float32Array.of(0, -0.8, 0.85, 2.7, 3, 2.65, 0, -0.1, 3, 4.3, 1.8, 0.7)
/** From this share of a corner's weight a joint has the corner in its box, as has the one that pulls at it most. */
const SHARE = 0.3

/** The ways a joint's corners are measured along, in its own axes: the three of its box, then between each two of them, as the corners of a box round a sleeve are empty. */
const WAYS = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, -1, 0], [0, 1, 1], [0, 1, -1], [1, 0, 1], [1, 0, -1]] as const
const OF = WAYS.length * 2
/** By joint, `OF` numbers: by way the middle and then half the length of what goes with it; a half under 0 for a joint with nothing. By the skeleton, which outlives
 *  the corners: the renderer drops those once they are uploaded, and asks for this before it does. */
const boxes = new WeakMap<CharacterAsset['nodes'], Float32Array>()
/** The boxes of a body, or null for one whose corners are gone and that nobody asked about in time. */
export function nearBoxesOf(asset: CharacterAsset): Float32Array | null {
  const known = boxes.get(asset.nodes)
  if (known) return known
  const { staticVertices: V, skinWeights: W, skinJoints: K, inverseBindMatrices: B } = asset, joints = asset.jointNodes.length, corners = V.length / CHR_STATIC_FLOATS
  if (!corners || W.length < corners * 4) return null
  const ways = WAYS.length, low = new Float32Array(joints * ways).fill(Infinity), high = new Float32Array(joints * ways).fill(-Infinity), at = [0, 0, 0]
  for (let v = 0; v < corners; v++) {
    const o = v * CHR_STATIC_FLOATS, f = v * 4, most = Math.max(W[f], W[f + 1], W[f + 2], W[f + 3]), least = Math.min(most, SHARE * (W[f] + W[f + 1] + W[f + 2] + W[f + 3]))
    for (let k = f; k < f + 4; k++) {
      if (!W[k] || W[k] < least) continue
      const j = K[k], b = j * 16
      for (let r = 0; r < 3; r++) at[r] = B[b + r] * V[o] + B[b + 4 + r] * V[o + 1] + B[b + 8 + r] * V[o + 2] + B[b + 12 + r]
      for (let n = 0; n < ways; n++) {
        const [a, c, d] = WAYS[n], x = a * at[0] + c * at[1] + d * at[2], i = j * ways + n
        if (x < low[i]) low[i] = x
        if (x > high[i]) high[i] = x
      }
    }
  }
  const out = new Float32Array(joints * OF)
  let any = false
  for (let i = 0; i < joints * ways; i++) {
    const a = low[i], b = high[i], o = Math.floor(i / ways) * OF + i % ways
    any ||= a <= b
    out[o] = a <= b ? (a + b) / 2 : 0
    out[o + ways] = a <= b ? (b - a) / 2 : -1
  }
  if (!any) return null
  boxes.set(asset.nodes, out)
  return out
}

// All of this runs in every frame with the eye close, and allocates nothing: what passes from one step to the next is in these.
/** The eye's right, up and ahead, then half the width and height of the box before it, and half its depth, with the margin. */
const E = new Float64Array(12)
/** A box as the eye sees it: its middle, then its three half edges (right, up, ahead). */
const S = new Float64Array(12)
/** A joint's own axes as the eye sees them, a cell of its own long. */
const A = new Float64Array(9)
/** A way in the world, or the way two boxes are tried along. */
const Q = new Float64Array(3)

/** `Q` into `to` at `o`, as the eye sees it. */
function see(to: Float64Array, o: number): void {
  for (let r = 0; r < 3; r++) to[o + r] = Q[0] * E[r * 3] + Q[1] * E[r * 3 + 1] + Q[2] * E[r * 3 + 2]
}
/** Whether the box in `S` and the one before the eye are apart along `Q`. */
function apart(): boolean {
  const a = Q[0], b = Q[1], c = Q[2]
  return Math.abs(a * S[0] + b * S[1] + c * (S[2] - PLANE / 2)) > E[9] * Math.abs(a) + E[10] * Math.abs(b) + E[11] * Math.abs(c)
    + Math.abs(a * S[3] + b * S[4] + c * S[5]) + Math.abs(a * S[6] + b * S[7] + c * S[8]) + Math.abs(a * S[9] + b * S[10] + c * S[11]) + 1e-9
}
/** Whether they meet: apart along none of the 15 ways two boxes can be. */
function meets(): boolean {
  for (let r = 0; r < 3; r++) { Q[0] = Q[1] = Q[2] = 0; Q[r] = 1; if (apart()) return false }
  for (let i = 3; i < 12; i += 3) {
    const n = i === 9 ? 3 : i + 3
    Q[0] = S[i + 1] * S[n + 2] - S[i + 2] * S[n + 1]; Q[1] = S[i + 2] * S[n] - S[i] * S[n + 2]; Q[2] = S[i] * S[n + 1] - S[i + 1] * S[n]
    if (apart()) return false
    Q[0] = 0; Q[1] = S[i + 2]; Q[2] = -S[i + 1]
    if (apart()) return false
    Q[0] = -S[i + 2]; Q[1] = 0; Q[2] = S[i]
    if (apart()) return false
    Q[0] = S[i + 1]; Q[1] = -S[i]; Q[2] = 0
    if (apart()) return false
  }
  return true
}
/** Whether the joint whose numbers start at `b`, its axes in `A` and the middle of its box in `S`, is apart from the box before the eye along one of the ways between two axes. */
function slants(box: Float32Array, b: number): boolean {
  const long = A[0] * A[0] + A[1] * A[1] + A[2] * A[2], n = WAYS.length
  for (let w = 3; w < n; w++) {
    const way = WAYS[w], x = way[0], y = way[1], z = way[2], p = x * A[0] + y * A[3] + z * A[6], q = x * A[1] + y * A[4] + z * A[7], r = x * A[2] + y * A[5] + z * A[8]
    // (From the middle of the box: what the way measures there, and what it measures of the box before the eye.)
    const from = x * box[b] + y * box[b + 1] + z * box[b + 2] - box[b + w], off = (r * PLANE / 2 - p * S[0] - q * S[1] - r * S[2]) / long
    if (Math.abs(from + off) > box[b + n + w] + (E[9] * Math.abs(p) + E[10] * Math.abs(q) + E[11] * Math.abs(r)) / long) return true
  }
  return false
}
/** Whether one of `q`'s boxes on the frame `f` (right, up, back, origin) meets the one before the eye. */
function hangs(f: ArrayLike<number>, q: Float32Array, eye: ArrayLike<number>): boolean {
  for (let b = 0; b < q.length; b += 6) {
    if (q[b + 3] < 0) continue
    for (let r = 0; r < 3; r++) Q[r] = f[9 + r] + f[r] * q[b] + f[3 + r] * q[b + 1] + f[6 + r] * q[b + 2] - eye[r]
    see(S, 0)
    for (let c = 0; c < 3; c++) {
      for (let r = 0; r < 3; r++) Q[r] = f[c * 3 + r] * q[b + 3 + c]
      see(S, 3 + c * 3)
    }
    if (meets()) return true
  }
  return false
}

/** Whether anything of `p` as it stands in `inst` is near the edge of the picture from `view`: by `HIDE`, or by `SHOW` (`wide`). True of a body with no boxes. */
export function nearEdge(inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, view: EyeView, wide: boolean): boolean {
  const box = nearBoxesOf(inst.asset)
  if (!box) return true
  const w = inst.worldMats, m = inst.model, nodes = inst.asset.jointNodes, by = wide ? SHOW : HIDE, eye = view.eye
  for (let r = 0; r < 3; r++) { E[r] = view.right[r]; E[3 + r] = view.up[r]; E[6 + r] = view.forward[r] }
  E[9] = PLANE * view.tanHalf * view.aspect + by; E[10] = PLANE * view.tanHalf + by; E[11] = PLANE / 2 + by
  for (let j = 0; j < nodes.length; j++) {
    const b = j * OF, o = nodes[j] * 16
    if (box[b + WAYS.length] < 0) continue
    const x = w[o] * box[b] + w[o + 4] * box[b + 1] + w[o + 8] * box[b + 2] + w[o + 12]
    const y = w[o + 1] * box[b] + w[o + 5] * box[b + 1] + w[o + 9] * box[b + 2] + w[o + 13]
    const z = w[o + 2] * box[b] + w[o + 6] * box[b + 1] + w[o + 10] * box[b + 2] + w[o + 14]
    for (let r = 0; r < 3; r++) Q[r] = m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r] + anchor[r] - eye[r]
    see(S, 0)
    for (let c = 0; c < 3; c++) {
      const h = box[b + WAYS.length + c], i = o + c * 4, k = c * 3
      for (let r = 0; r < 3; r++) Q[r] = m[r] * w[i] + m[4 + r] * w[i + 1] + m[8 + r] * w[i + 2]
      see(A, k)
      for (let r = 0; r < 3; r++) S[3 + k + r] = A[k + r] * h
    }
    if (meets() && !slants(box, b)) return true
  }
  // (A gun whose model has not come has no boxes, and is not drawn.)
  const hand = p.handDrawn ?? p.handR, url = p.weaponMesh?.glbUrl, gun = url ? weaponBoxes.get(url) : undefined
  if (gun && hand && hangs(hand, gun, eye)) return true
  return Boolean(p.packed && p.chest && hangs(p.chest, PACK, eye))
}

/** How long they take to come in when they are shown again (seconds). */
const IN = 0.15
/** The eye's distance from the head at which they are gone as a whole, and from which they are solid (cells). With it at their head the picture has an arm or a back at 3 to 5
 *  cells for a few frames at a time, between two of the near edge's cuts: that is a flash and not somebody seen. */
const GONE = 2, SOLID = 3.5
/** What they wear and carry goes when less of them than the first is drawn, and is back when the second has been for so long in a row (seconds): longer for what went again
 *  within `SOON` of being back. A body that breathes and turns by a wall goes from under the one to over the other and back several times a second. */
const GEAR_GOES = 0.5, GEAR_BACK = 0.75, GEAR_AFTER = 0.5, GEAR_LATER = 1
/** Whether what they wear or carry is at work: a beam, a lit blade, a cable, a shot just now, a weapon being drawn or changed, or a jetpack that burns. Then it is there as soon as
 *  they are solid, as light out of an empty hand is worse. */
const atWork = (p: Person): boolean => Boolean(p.handWorks || p.weaponAnim?.transition || p.jet !== undefined)
/** How much of the player's own figure is drawn (the shader's `fade`): by how near the eye is to the head, and from a fifth to all when they have just been shown again. */
function ownFade(near: NearEye, now: number): number {
  const k = Math.max(0, Math.min(1, (near.off - GONE) / (SOLID - GONE)))
  return k * k * (3 - 2 * k) * Math.min(1, 0.2 + 0.8 * (now - near.back) / IN)
}
/** How far from the eye the corner of the near plane is, and so the farthest place at which the picture can cut anything, with a little over (cells). */
export const pictureCorner = ({ tanHalf, aspect }: EyeView): number => PLANE * Math.sqrt(1 + tanHalf * tanHalf * (1 + aspect * aspect)) + 0.05

/** Settles how much of `p` is drawn in this frame, and whether anything is: what is cut keeps its own times, and is not asked how near the head is. */
export function stepNearEye(near: NearEye, inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, view: EyeView, now: number): boolean {
  const was = near.cut, cut = settle(near, inst, p, anchor, view, now)
  if (was && !cut) near.back = now
  near.fade = cut ? 0 : ownFade(near, now)
  gearUp(near, p, now)
  return near.hidden = near.fade <= 0
}
/** Whether what `p` wears and carries is drawn. */
function gearUp(near: NearEye, p: Person, now: number): void {
  if (near.fade < GEAR_BACK) near.enough = NaN
  else if (Number.isNaN(near.enough) || now < near.enough) near.enough = now
  if (near.gear) {
    if (near.fade >= GEAR_GOES) return
    near.gear = false
    near.gearWait = now >= near.geared && now - near.geared < SOON ? GEAR_LATER : GEAR_AFTER
  // (Thirty frames of a sixtieth come to a hair less than half a second.)
  } else if (now - near.enough >= near.gearWait - 1e-6 || near.fade > 0.9999 && atWork(p)) { near.gear = true; near.geared = now }
}
/** Hidden at once when something would be cut, and shown again once all has been well clear for a moment. */
function settle(near: NearEye, inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, view: EyeView, now: number): boolean {
  if (!near.close) { near.clear = NaN; return near.cut = false }
  if (!near.cut) {
    near.clear = NaN
    if (nearEdge(inst, p, anchor, view, false)) { near.cut = true; near.wait = now >= near.shown && now - near.shown < SOON ? LATER : AFTER }
    return near.cut
  }
  if (nearEdge(inst, p, anchor, view, true)) near.clear = NaN
  else if (Number.isNaN(near.clear) || now < near.clear) near.clear = now
  else if (now - near.clear >= near.wait) { near.cut = false; near.shown = now }
  return near.cut
}
