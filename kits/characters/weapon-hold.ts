// How a figure holds what is in its hands (#2590). The recorded takes were made with empty hands and one length of gun, so
// a long stock went through the shoulder, a pistol through the thigh, and the palms stood 3 to 6 cm off the grip. Here the
// weapon is set where it belongs (a butt in the shoulder, a pistol in the fist) and the arms are fitted to it, over
// whatever clip plays: the hands by a two-bone reach, the fingers shut round it, and arms and weapon kept out of the body
// by the shape of the body itself. kits/test/weapon-clearance.mjs measures all of it on the drawn skin.
//
// Everything here is in the model's own cells: feet at 0, facing -Z, +X its right, +Y up. A weapon's own frame is
// weapon-mesh.ts's: +X right, -Y the way it points, -Z its sights' way up, from the middle of its grip.
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import { stabilizeWeaponHandFrame, weaponAnimFamilyOf, type Person } from '../../engine/page/people.ts'
import type { CharacterAnimInstance } from './character-anim.ts'
import { commitPoseInertializer, computePoseVelocity, createPoseInertializer, stepPoseInertializer, type PoseInertializer } from './character-graph.ts'
import { forwardKinematics, limbRigFor, quatFromMat, qaxis, qmul, rotateNodeModel, rotateNodeModelAxis, solveTwoBone } from './character-ik.ts'

type V3 = [number, number, number]
type Vec = readonly [number, number, number]

const add = (a: Vec, b: Vec, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]
const sub = (a: Vec, b: Vec): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec, b: Vec): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const len = (a: Vec): number => Math.hypot(a[0], a[1], a[2])
const unit = (a: Vec): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
const mix = (a: Vec, b: Vec, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const smooth = (x: number): number => { const t = Math.max(0, Math.min(1, x)); return t * t * (3 - 2 * t) }

/** A hand on a weapon, in the weapon's own frame: the way the back of the hand goes to the knuckles, and the way the palm looks. */
interface Hand { readonly along: Vec; readonly palm: Vec; readonly fingers: Vec }
/** A fist round an upright handle, the first finger to the trigger. */
const FIST: Hand = { along: [0, -0.97, 0.25], palm: [-1, 0, 0], fingers: [0.85, 1.25, 0.8] }
/** The same with the elbow out to the side, so that the forearm is beside a stock and not under it. */
const BESIDE: Hand = { along: [-0.4, -0.88, 0.25], palm: [-0.9, 0.4, 0], fingers: [0.85, 1.25, 0.8] }
/** The other hand round a front handle, from beside and below it. */
const FRONT: Hand = { along: [0.65, -0.75, 0], palm: [0.78, 0.6, 0], fingers: [0.85, 1.25, 0.8] }
/** Under a fore-end, the fingers up its far side. */
const UNDER: Hand = { along: [0.5, -0.82, -0.15], palm: [0.32, 0.1, -0.94], fingers: [0.55, 0.75, 0.5] }
/** Round the other hand on a pistol. */
const ROUND: Hand = { along: [0.3, -0.86, 0.3], palm: [0.95, 0.2, 0.1], fingers: [0.6, 0.8, 0.5] }
/** On a magazine from the left, the palm on its side and the fingers round its front. */
const BOX: Hand = { along: [0.4, -0.5, -0.76], palm: [0.88, 0.3, 0.27], fingers: [0.6, 0.9, 0.6] }
/** Round a hilt, whose length runs through the fist. */
const HILT: Hand = { along: [0, 0, 1], palm: [-1, 0, 0], fingers: [0.95, 1.3, 0.8] }

/** How a lowered gun is carried: which way it points, and where it is from the shoulder. */
interface Carry { readonly way: Vec; readonly from: Vec }
/** How a gun in one fist swings on the run: about where the wrist goes, how much of the clip's swing it keeps, how far under the forearm the barrel points (radians) and how far out. `still`: how it is carried where it does not swing (`SWINGS_ON`), and where what it fires starts. */
interface Swung { readonly from: Vec; readonly swings: number; readonly dips: number; readonly out: number; readonly still: Carry }
interface Hold {
  /** The middle of the handle in the fist, and how far the skin of the palm is from it. */
  readonly grip: Vec
  readonly thick: number
  /** How the hand is on it, `FIST` if this is left out. */
  readonly right?: Hand
  /** Where the other hand goes: the near and far ends of a fore-end (it takes the furthest it can reach), or one place twice. */
  readonly fore?: readonly [Vec, Vec]
  readonly left?: Hand
  /** The end that stands in the shoulder, or lies on it. One with none is held as far out as this says. */
  readonly butt?: Vec
  /** Which way it points when it is lowered, and where its butt is then, from the shoulder joint along the chest (right, up, ahead). Of one in a fist: where the wrist is, and with none the arm hangs and swings as the clip has it. */
  readonly low?: Carry & { readonly runs?: Carry | Swung }
  /** It lies on the shoulder and not in it, aimed and carried. */
  readonly over?: boolean
  /** Its far ends, which are kept out of the body: the muzzle and what is behind it first, then the bottom of the grip or the magazine, and the back. */
  readonly ends: readonly Vec[]
  /** What of it is behind the grip, over the forearm: from, to, and half as thick as it is. */
  readonly stock?: Bar
  /** The middle of a scope's near end: aimed, the head comes to it. */
  readonly scope?: Vec
  /** Where the butt is then, from the chest; as `POCKET` says if this is left out. */
  readonly aimed?: Vec
  /** What is changed in a reload: where the other palm goes on it, which way it comes out, how the hand is on it, and which way the gun points then if not as `RELOADS` says. */
  readonly mag?: { readonly at: Vec; readonly out: Vec; readonly hand: Hand; readonly way?: Vec }
}
/** A long gun lowered: down and across, clear of the knees; a longer one more across, for the other arm to get to its fore-end. One on the shoulder: ahead. */
const LOW = { way: [-0.35, -0.6, -0.72], from: [-1, -0.4, 1.35] } as const, LONG = { way: [-0.46, -0.52, -0.76], from: [-1.1, -0.15, 1.4] } as const, OVER = { way: [0, 0.1, -0.995], from: [-0.35, 1.28, 0.6] } as const, HIP = { way: [0.03, -0.77, -0.47], from: [1.22, -2.55, 2.45], runs: { way: [0.25, -0.5, -0.82], from: [1.2, -1.75, 3.2] } } as const, SIDE = { way: [0.04, -0.85, -0.52], from: [1.15, -2.95, 2.25], runs: { from: [1.35, -2.9, 1.1], swings: 0.7, dips: 0.1, out: 0.15, still: { way: [0.10, -0.49, -0.865], from: [1.5, -2.25, 2.85] } } } as const
const AK: Hold = { grip: [0, 0.05, 0.12], thick: 0.16, right: BESIDE, fore: [[0, -2.55, -0.56], [0, -3.9, -0.6]], left: UNDER, butt: [0, 2.98, -0.45], low: LOW, ends: [[0, 2.95, -0.9], [0, 2.95, 0.05], [0, -2.3, 1.3], [0, 0.3, 0.6]], stock: [[0, 0.9, -0.45], [0, 2.9, -0.4], 0.25], mag: { at: [-0.15, -1.95, 0.75], out: [0, -0.3, 0.95], hand: BOX } }
/** How much of the way a lowered gun goes round with the shoulders. */
const TURNS = 0.8
/** By tool (`WeaponToolName`). */
const HOLDS: Readonly<Record<string, Hold>> = {
  sixSeven: { grip: [0, 0.2, 0.05], thick: 0.16, fore: [[-0.2, -0.05, 0.1], [-0.2, -0.05, 0.1]], left: ROUND, low: SIDE, ends: [[0, -1.9, -0.7], [0, -0.9, -0.65], [0, 0.1, -0.75], [0, 0.45, 0.5], [0, -0.35, 0.45]], mag: { at: [0, 0.35, 0.72], out: [0, 0.25, 0.97], hand: UNDER } },
  deagle: { grip: [0, 0.1, 0.05], thick: 0.18, fore: [[-0.22, -0.1, 0.1], [-0.22, -0.1, 0.1]], left: ROUND, low: SIDE, ends: [[0, -2.4, -0.75], [0, -1.2, -0.7], [0, 0, -0.75], [0, 0.35, 0.5], [0, -0.35, 0.45]], mag: { at: [0, 0.4, 0.72], out: [0, 0.25, 0.97], hand: UNDER } },
  mac10: { grip: [0, -0.15, 0.05], thick: 0.2, low: HIP, ends: [[0, -2.3, -0.75], [0, -1.2, -0.7], [0, 0.3, -0.8], [0, -0.3, 1.5], [0, -0.2, 0.9], [0, 2.75, -0.4], [0, 2.7, -1.3], [0, 1.6, -0.45], [0, 2.2, -0.4], [0, -1.1, -0.2]], stock: [[0, 0.9, -0.45], [0, 2.8, -0.35], 0.2], mag: { at: [-0.12, -0.25, 1.4], out: [0, 0, 1], hand: BOX } },
  ak47: AK, rifle: AK,
  awp: { grip: [0, 0.3, 0.08], thick: 0.18, right: BESIDE, fore: [[0, -1.75, -0.2], [0, -4.2, -0.42]], left: UNDER, butt: [0, 3.55, -0.3], low: LONG, scope: [-0.07, 0.76, -1.46], aimed: [-0.72, 0.56, 1.3], ends: [[0, 3.55, -0.85], [0, 3.55, 0.45], [0, 0.4, 0.55], [0, 0.7, -1.4]], stock: [[0, 1.4, -0.2], [0, 3.4, -0.2], 0.35], mag: { at: [0, -1, 0.15], out: [0, 0, 1], hand: UNDER, way: [-0.25, 0.28, -0.93] } },
  rocket: { grip: [0, -0.2, 0.05], thick: 0.16, right: BESIDE, fore: [[0, -1.1, -0.82], [0, -2.2, -0.82]], left: UNDER, butt: [0, 2.0, -0.74], low: OVER, over: true, ends: [[0, -0.8, -1.05], [0, -0.2, -1.05], [0, 0.4, -1.1], [0, 1, -1.05], [0, 1.7, -1.05], [0, 2.4, -1.05]], stock: [[0, 0, -1.05], [0, 4, -1.05], 0.3], mag: { at: [0, -3.4, -0.72], out: [0, -1, 0.15], hand: UNDER } },
  laser: { grip: [0, 0.12, -0.2], thick: 0.2, fore: [[0, -3.35, 0.25], [0, -3.35, 0.25]], left: FRONT, butt: [0, 2.2, -0.9], low: LOW, ends: [[0, 0.5, 0.2], [0, -0.3, 0.9], [0, 0.1, -1.9], [0, -0.8, -2]] },
  saber: { grip: [0, 0, 0], thick: 0.24, ends: [[0, -1.45, 0], [0, 1.45, 0]] },
}

/** Where a butt stands from the shoulder joint, along the chest (right, up, ahead): aimed. On the shoulder: a tube's underside. */
const POCKET = { aimed: [-1.0, 0.3, 0.95] as Vec, over: [-0.35, 1.28, 0.6] as Vec }, LIFTS = 1, AHEAD = 0.5
/** Which way the elbow goes of an arm that carries a lowered gun in one fist (right, up, ahead), and how much of the clip's swing is left in it, standing and at a walk. */
const BENT: Vec = [0.35, -0.4, -1], SWINGS = 0.15
/** How steeply a gun in one fist points down at most on the run (radians), and how much of the forearm's turn across the body it takes. */
const STEEPEST = 1.25, ACROSS = 0.3
/** How fast a gun on the run follows where the clip has the arm (a second): a change of clip moves a wrist by 8 cm in a frame, and a gun in it has weight. */
const FOLLOWS = 30
/** How fast a swing goes when the feet leave the ground (seconds). */
const LANDS = 0.15
/** How much more room than it needs a hand gets that swings past the trunk (cells): a loose jacket stands out past what `shapeOf` has of it. */
const PASSES = 0.75
/** The bodies an armed arm swings on, by name: those it was measured on and is clear of. On each of the residents, and with a bag worn across, it went further into the trunk or the gun into the sleeve than held still, and no one measure of a body at rest tells them apart. weapon-clearance.mjs asks it of each of these. */
export const SWINGS_ON: ReadonlySet<string> = new Set(['player-one', 'style-c'])
/** Which way a hilt lies in a hand that hangs or swings, as near as the forearm lets it. */
const HANGS: Vec = [0.12, 0.3, -0.95]
/**
 * A reload, over whatever time it takes: the gun is tipped, the magazine turned to the other hand, which goes to it, draws
 * it, fetches the next from the hip, puts it in and goes back. Where the gun is then: which way it points, how far it is
 * rolled (radians), and where its butt is, or the wrist for one in a fist, from the shoulder along the chest. It points
 * past a shoulder, or from behind the body would hide it: a long one past the left, where that arm gets to its magazine. A
 * tube is loaded from the front: that end goes down.
 */
const RELOADS = {
  long: { way: [-0.55, 0.28, -0.79], roll: 0.5, from: [-0.9, -0.3, 1.35] },
  fist: { way: [0.42, 0.28, -0.86], roll: 0.55, from: [-0.8, -0.2, 3] },
  stocked: { way: [0.2, 0.28, -0.94], roll: 1.2, from: [-0.1, -0.9, 3.4] },
  over: { way: [-0.12, -0.36, -0.92], roll: 0, from: [-0.2, 1.45, 0.7] },
} as const
/** Of a reload: when the gun is tipped and when it is back; the hand on the magazine, drawing it, at the hip, there till, before the gun again, in, off it, and back. */
const TIPS = [0, 0.15, 0.82, 1] as const, HAND = [0.03, 0.17, 0.21, 0.29, 0.44, 0.52, 0.66, 0.73, 0.79, 0.94] as const
/** Where the next magazine is, from the hips (right, up, ahead), and how the hand is there. */
const POUCH: Vec = [-2.2, 0.5, 0.3], AT_POUCH: Hand = { along: [0.1, -0.98, -0.15], palm: [0.98, 0.1, 0.1], fingers: [0.5, 0.7, 0.5] }
/** Which way the right elbow goes with a gun in one fist held up to be loaded: out, clear of the ribs. */
const OUT: Vec = [1.5, -1.1, 0.1]
/** How long the gun and the hand take back from a reload that is broken off (seconds). */
const BREAKS = 0.2
/**
 * Where a weapon comes from and goes to: at the right hip, the barrel down, where the wrist is from the shoulder (right,
 * up, ahead). It is clear of the trunk there and so is the way from it, and one place for all of them, so that one hand can
 * change them. Then where a fist hangs with one just drawn, till the arm is the clip's again.
 */
const STOWED = { way: [0.1, -0.985, -0.14] as Vec, from: [1.35, -3.9, -0.3] as Vec }, DRAWN = { way: [0.05, -0.8, -0.6] as Vec, from: [0.95, -4.7, 0.9] as Vec }
/** Round the chest halfway, on the way to a reload and to the hip (right, up, ahead), and how long at least from the one to the other, and between a drawing arm and the clip's (seconds). */
const ROUNDS = { reload: [0, 0, 0.8] as Vec, hip: [0.9, 0, 1.1] as Vec }, STOWS = 0.22, HANGS_FOR = 0.3
/** How long it takes to come up (seconds), at a shot, and to go down; a long gun goes down as fast as the shoulders turn back from it. For the hands to take hold after a draw, and for the arms to be its own after a fall or a climb. */
const RAISES = 0.14, SNAPS = 0.05, LOWERS = 0.3, LONG_LOWERS = 0.13, TAKES = 0.16, FREES = 0.35
/** How far a shot throws the wrist as the pose has it (cells), before it is held back. */
const THROWN = 1.1
/** How far a shot may throw a gun with a scope, back and up each (cells). */
const ROOM = 0.35
/** Which way the left elbow hangs, holding a fore-end. */
const LEFT_ELBOW: Vec = [-0.55, -0.85, 0.1]
/** How much of an arm's length may be used, so an elbow never locks. */
const REACH = 0.985

// ── The hands ──

interface HandRig {
  /** In the hand's own axes: to the knuckles, and out of the palm. */
  readonly along: V3
  readonly palm: V3
  /** From the wrist to the knuckles, cells. */
  readonly long: number
  /** The first finger's three joints, the turn each is at rest at, and which way about X shuts them. */
  readonly fingers: readonly number[]
  readonly shuts: number
  /** The thumb's own joints, from its root out. */
  readonly thumb: readonly number[]
}
const handRigs = new WeakMap<CharacterAsset, readonly [HandRig | null, HandRig | null]>()
const turnBack = (q: ArrayLike<number>, o: number, v: Vec): V3 => {
  const x = -q[o], y = -q[o + 1], z = -q[o + 2], w = q[o + 3], t = cross([x, y, z], v)
  const s: V3 = [t[0] * 2, t[1] * 2, t[2] * 2]
  return add(add(v, s, w), cross([x, y, z], s))
}
function handRig(asset: CharacterAsset, hand: number, right: boolean): HandRig | null {
  const named = (name: RegExp) => asset.nodes.findIndex((n) => name.test(n.name)), side = right ? 'Right' : 'Left'
  const fingers = [1, 2, 3].map((k) => named(new RegExp(`${side}HandIndex${k}$`, 'i'))), thumb = named(new RegExp(`${side}HandThumb1$`, 'i'))
  if (hand < 0 || thumb < 0 || fingers.some((n) => n < 0) || asset.nodes[thumb].parent !== hand) return null
  const middle = named(new RegExp(`${side}HandMiddle1$`, 'i')), knuckle = asset.nodes[middle < 0 ? fingers[0] : middle].translation, to = asset.nodes[thumb].translation
  const f = unit([knuckle[0], knuckle[1], knuckle[2]]), side3 = cross(f, [to[0], to[1], to[2]]), palm = unit(right ? [-side3[0], -side3[1], -side3[2]] : side3)
  const inFinger = turnBack(asset.nodes[fingers[0]].rotation, 0, palm)
  // (A mitten's only finger starts close to the wrist: its knuckles are where a whole hand has them.)
  return { along: f, palm, long: 0.98, fingers, shuts: inFinger[2] > 0 ? 1 : -1, thumb: [thumb, ...[2, 3].map((k) => named(new RegExp(`${side}HandThumb${k}$`, 'i'))).filter((n) => n >= 0)] }
}
function handsOf(asset: CharacterAsset): readonly [HandRig | null, HandRig | null] {
  let both = handRigs.get(asset)
  if (!both) {
    const rig = limbRigFor(asset)
    both = [rig.armL ? handRig(asset, rig.armL[2], false) : null, rig.armR ? handRig(asset, rig.armR[2], true) : null]
    handRigs.set(asset, both)
  }
  return both
}

/** The turn that takes one pair of directions at right angles onto another. */
const PAIR = new Float64Array(16), WANT = new Float64Array(4)
function turnOnto(a0: Vec, b0: Vec, a1: Vec, b1: Vec, out: Float64Array): void {
  const from = [unit(a0)] as V3[], to = [unit(a1)] as V3[]
  from[1] = unit(add(b0, from[0], -dot(b0, from[0]))); to[1] = unit(add(b1, to[0], -dot(b1, to[0])))
  from[2] = cross(from[0], from[1]); to[2] = cross(to[0], to[1])
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) PAIR[c * 4 + r] = to[0][r] * from[0][c] + to[1][r] * from[1][c] + to[2][r] * from[2][c]
  quatFromMat(PAIR, 0, out, 0)
}
const CURL = new Float64Array(4)
function shut(inst: CharacterAnimInstance, hand: HandRig, fingers: Vec, weight: number): void {
  const { asset, localR } = inst
  for (let k = 0; k < 3; k++) {
    const node = hand.fingers[k], o = node * 4, rest = asset.nodes[node].rotation
    qaxis(1, 0, 0, hand.shuts * fingers[k], CURL)
    qmul(rest, 0, CURL, 0, CURL, 0)
    const same = CURL[0] * localR[o] + CURL[1] * localR[o + 1] + CURL[2] * localR[o + 2] + CURL[3] * localR[o + 3] < 0 ? -1 : 1
    let l = 0
    for (let a = 0; a < 4; a++) { const v = localR[o + a] * (1 - weight) + same * CURL[a] * weight; localR[o + a] = v; l += v * v }
    l = Math.sqrt(l) || 1
    for (let a = 0; a < 4; a++) localR[o + a] /= l
  }
}

// ── The body's own shape ──

/** A part of the body at rest as rings of its skin round an axis: how far out it goes, by height and by the way round. */
interface Tube { readonly joint: number; readonly from: V3; readonly axis: V3; readonly e1: V3; readonly e2: V3; readonly high: number; readonly step: number; readonly rings: Float32Array; readonly wide: number; readonly head: boolean }
const AROUND = 20
interface Shape { readonly tubes: readonly Tube[]; /** Whether a pistol swings with its arm (`SWINGS_ON`). */ readonly swings: boolean }
const shapes = new WeakMap<CharacterAsset, Shape>()

/** Undoes a joint's inverse bind: where the joint is in the mesh at rest. */
function restOf(m: ArrayLike<number>, o: number): V3 {
  const a: V3 = [m[o], m[o + 1], m[o + 2]], b: V3 = [m[o + 4], m[o + 5], m[o + 6]], c: V3 = [m[o + 8], m[o + 9], m[o + 10]], t: V3 = [m[o + 12], m[o + 13], m[o + 14]]
  const bc = cross(b, c), ca = cross(c, a), ab = cross(a, b), det = dot(a, bc) || 1
  return [-dot(bc, t) / det, -dot(ca, t) / det, -dot(ab, t) / det]
}
function shapeOf(asset: CharacterAsset): Shape {
  const hit = shapes.get(asset)
  if (hit) return hit
  const rig = limbRigFor(asset), V = asset.staticVertices, F = CHR_STATIC_FLOATS, W = asset.skinWeights, K = asset.skinJoints, tubes: Tube[] = []
  const jointOf = new Map(Array.from(asset.jointNodes, (n, j) => [n, j])), at = (node: number): V3 | null => { const j = jointOf.get(node); return j === undefined ? null : restOf(asset.inverseBindMatrices, j * 16) }
  // (A mesh sent to the graphics card and dropped has nothing to measure: the figure then goes without.)
  if (V.length >= asset.vertexCount * F && asset.vertexCount > 0) {
    const mostly = new Int16Array(asset.vertexCount)
    let low = Infinity, high = -Infinity
    for (let v = 0; v < asset.vertexCount; v++) {
      let best = v * 4
      for (let k = best + 1; k < v * 4 + 4; k++) if (W[k] > W[best]) best = k
      mostly[v] = K[best]
      low = Math.min(low, V[v * F + 1]); high = Math.max(high, V[v * F + 1])
    }
    const cell = (high - low) / Math.max(1, asset.bounds.heightCells), step = 0.5 * cell
    const tube = (node: number, from: V3, to: V3, whose: readonly number[]) => {
      const joint = jointOf.get(node)
      if (joint === undefined) return
      const axis = unit(sub(to, from)), e1 = unit(cross(axis, Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0])), e2 = cross(axis, e1), long = len(sub(to, from)), rows = Math.max(1, Math.ceil(long / step)) + 1
      const all: number[][] = Array.from({ length: rows * AROUND }, () => []), mine = new Set(whose.map((n) => jointOf.get(n)))
      for (let v = 0; v < asset.vertexCount; v++) {
        if (!mine.has(mostly[v])) continue
        const d = sub([V[v * F], V[v * F + 1], V[v * F + 2]], from), h = dot(d, axis) / step
        if (h < -0.5 || h > rows - 0.5) continue
        const x = dot(d, e1), y = dot(d, e2), round = Math.round((Math.atan2(y, x) / (2 * Math.PI) + 1) * AROUND) % AROUND
        all[Math.max(0, Math.min(rows - 1, Math.round(h))) * AROUND + round].push(Math.hypot(x, y))
      }
      const rings = new Float32Array(rows * AROUND)
      all.forEach((r, i) => { r.sort((a, b) => a - b); rings[i] = r.length ? r[Math.floor(0.9 * (r.length - 1))] : 0 })
      // A gap in a ring is as far out as its neighbours are.
      for (let k = 0; k < rows; k++) for (let pass = 0; pass < AROUND; pass++) for (let i = 0; i < AROUND; i++) if (!rings[k * AROUND + i]) rings[k * AROUND + i] = Math.max(rings[k * AROUND + (i + 1) % AROUND], rings[k * AROUND + (i + AROUND - 1) % AROUND])
      tubes.push({ joint, from, axis, e1, e2, high: long, step, rings, wide: rings.reduce((a, b) => Math.max(a, b), 0), head: node === rig.head })
    }
    const trunk = [rig.hips, ...rig.spine], places = trunk.map(at), top = rig.neck >= 0 ? at(rig.neck) : null
    for (let k = 0; k < trunk.length; k++) {
      const here = places[k], next = k + 1 < trunk.length ? places[k + 1] : top
      if (!here || !next) continue
      // (The pelvis goes on down to where the legs part.)
      tube(trunk[k], k ? here : [here[0], here[1] - 1.6 * cell, here[2]], [here[0], next[1], here[2]], trunk)
    }
    const brow = asset.nodes.findIndex((n) => /HeadTop/i.test(n.name)), skull = rig.head >= 0 ? at(rig.head) : null, crown = brow >= 0 ? at(brow) : null
    if (top && skull) tube(rig.neck, top, skull, [rig.neck, rig.head])
    if (skull) tube(rig.head, skull, crown ?? [skull[0], skull[1] + 2.4 * cell, skull[2]], [rig.neck, rig.head])
    for (const leg of [rig.legL, rig.legR]) if (leg) { const hip = at(leg[0]), knee = at(leg[1]); const ankle = at(leg[2]); if (hip && knee) tube(leg[0], hip, knee, [leg[0], leg[1]]); if (knee && ankle) tube(leg[1], knee, mix(knee, ankle, 0.6), [leg[0], leg[1]]) }
  }
  const shape = { tubes, swings: SWINGS_ON.has(asset.name) }
  shapes.set(asset, shape)
  return shape
}

/** The tubes as they stand now: the joint's matrix over its rest (12), and that undone (12). */
const NOW = new Float64Array(24 * 12)
function standShape(inst: CharacterAnimInstance, shape: Shape): void {
  const { worldMats: w, asset: { inverseBindMatrices: b, jointNodes } } = inst
  shape.tubes.forEach((t, i) => {
    const n = jointNodes[t.joint] * 16, j = t.joint * 16, o = i * 24
    for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) NOW[o + c * 3 + r] = w[n + r] * b[j + c * 4] + w[n + 4 + r] * b[j + c * 4 + 1] + w[n + 8 + r] * b[j + c * 4 + 2] + (c === 3 ? w[n + 12 + r] : 0)
    const s2 = NOW[o] ** 2 + NOW[o + 1] ** 2 + NOW[o + 2] ** 2 || 1
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) NOW[o + 12 + c * 3 + r] = NOW[o + r * 3 + c] / s2
    for (let r = 0; r < 3; r++) NOW[o + 21 + r] = -(NOW[o + 12 + r] * NOW[o + 9] + NOW[o + 15 + r] * NOW[o + 10] + NOW[o + 18 + r] * NOW[o + 11])
  })
}
/** What is worn on the back (the jetpack, jetpack-pack.ts), from the chest joint: half as wide as this, from so far behind to so far, so far down and up. */
const PACK = { wide: 2.55, from: 1.2, to: 3.6, low: -3.8, high: 2.2 }
/** The chest's own axes and place while a pack is on it: right, up, back. */
let pack: readonly V3[] | null = null
/** An arm is kept out of the pack too; what lies on a shoulder only out of the head. `bare`: an arm with nothing in either hand and no pack (`emptyHanded`). */
type Kept = 'arm' | 'bare' | 'held' | 'over'
/** The way out that `deepIn` found, and how far out of a part's middle that was: 0 on its axis, 1 at its skin. */
let outX = 0, outY = 0, outZ = 0, outAt = 1
/** How deep a ball of radius `r` at `p` is in the body, 0 when it is clear. (Asked some hundred times a frame: it makes nothing.) */
function deepIn(shape: Shape, p: Vec, r: number, what: Kept = 'arm'): number {
  let most = 0
  const px = p[0], py = p[1], pz = p[2], tubes = shape.tubes
  for (let i = 0; i < tubes.length; i++) {
    const t = tubes[i], o = i * 24
    if (what === 'over' && !t.head) continue
    const dx = NOW[o + 12] * px + NOW[o + 15] * py + NOW[o + 18] * pz + NOW[o + 21] - t.from[0], dy = NOW[o + 13] * px + NOW[o + 16] * py + NOW[o + 19] * pz + NOW[o + 22] - t.from[1], dz = NOW[o + 14] * px + NOW[o + 17] * py + NOW[o + 20] * pz + NOW[o + 23] - t.from[2]
    const h = dx * t.axis[0] + dy * t.axis[1] + dz * t.axis[2], over = Math.max(-h, h - t.high, 0)
    if (over > 2 * t.step) continue
    const x = dx * t.e1[0] + dy * t.e1[1] + dz * t.e1[2], y = dx * t.e2[0] + dy * t.e2[1] + dz * t.e2[2], out = Math.max(what === 'bare' ? 1e-6 : 0, Math.sqrt(x * x + y * y)), scale = Math.sqrt(NOW[o] * NOW[o] + NOW[o + 1] * NOW[o + 1] + NOW[o + 2] * NOW[o + 2])
    // (On the axis itself there is no way out: only a bare arm has its own side to go to, `pushed`.)
    if (out < 1e-6 || (t.wide - out) * scale + r <= most) continue
    const R = t.rings, rows = R.length / AROUND, row = Math.max(0, Math.min(rows - 1.001, h / t.step)), k = Math.floor(row), f = row - k, turn = (Math.atan2(y, x) / (2 * Math.PI) + 1) * AROUND % AROUND
    const a = Math.floor(turn) % AROUND, g = turn - Math.floor(turn), b = (a + 1) % AROUND, lo = k * AROUND, hi = Math.min(rows - 1, k + 1) * AROUND
    const ring = (R[lo + a] * (1 - g) + R[lo + b] * g) * (1 - f) + (R[hi + a] * (1 - g) + R[hi + b] * g) * f
    // (A part goes on half a cell past its joints and is rounded off after that, so nothing is let go of from one frame to the next.)
    const past = Math.max(0, over - t.step), deep = (ring > out ? (ring - out) * Math.max(0, 1 - over / t.step) - past : -Math.sqrt((ring - out) ** 2 + past * past)) * scale + r
    if (deep <= most) continue
    most = deep; outAt = ring > 0 ? out / ring : 1
    const ex = (t.e1[0] * x + t.e2[0] * y) / out, ey = (t.e1[1] * x + t.e2[1] * y) / out, ez = (t.e1[2] * x + t.e2[2] * y) / out
    outX = (NOW[o] * ex + NOW[o + 3] * ey + NOW[o + 6] * ez) / scale; outY = (NOW[o + 1] * ex + NOW[o + 4] * ey + NOW[o + 7] * ez) / scale; outZ = (NOW[o + 2] * ex + NOW[o + 5] * ey + NOW[o + 8] * ez) / scale
  }
  if (pack && what === 'arm') {
    // Out of the pack to the side, by as much more as the ball is further behind its front.
    const [right, up, back, from] = pack, dx = px - from[0], dy = py - from[1], dz = pz - from[2], x = dx * right[0] + dy * right[1] + dz * right[2], y = dx * up[0] + dy * up[1] + dz * up[2], z = dx * back[0] + dy * back[1] + dz * back[2]
    const share = Math.min(1, (z + r - PACK.from) / 0.6, (PACK.to + r - z) / 0.6, (y + r - PACK.low) / 0.6, (PACK.high + r - y) / 0.6), deep = share > 0 ? (PACK.wide + r - Math.abs(x)) * share : 0
    if (deep > most) { const side = Math.sign(x) || 1; most = deep; outAt = 1; outX = right[0] * side; outY = right[1] * side; outZ = right[2] * side }
  }
  return most
}
/** A held thing's own length that an arm is kept off: from, to, and how thick. */
type Bar = readonly [Vec, Vec, number]
/** How far a ball at `p` is in a bar. */
function inBar(b: Bar, p: Vec, r: number): number {
  const d = sub(b[1], b[0]), t = Math.max(0, Math.min(1, dot(sub(p, b[0]), d) / (dot(d, d) || 1)))
  return b[2] + r - len(sub(p, mix(b[0], b[1], t)))
}
/**
 * Which way an elbow goes for an arm from `S` to `W`: the way asked, turned about the line between the two to where the arm
 * is clearest of the body and of what it holds. `turned[k]` is how far it is turned now, and is eased there.
 */
function elbowWay(shape: Shape, S: Vec, W: Vec, l1: number, l2: number, pole: Vec, bar: Bar | null, turned: [number, number, number], k: 0 | 1, ease: number): V3 {
  const u = unit(sub(W, S)), d = Math.min(len(sub(W, S)), l1 + l2 - 1e-3), cos = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d))), sin = Math.sqrt(1 - cos * cos)
  const v0 = unit(add(pole, u, -dot(pole, u))), v1 = cross(u, v0)
  const at = (turn: number): V3 => add(add([0, 0, 0], v0, Math.cos(turn)), v1, Math.sin(turn))
  const cost = (turn: number): number => {
    const E = add(add(S, u, l1 * cos), at(turn), l1 * sin)
    let most = 0
    for (const [t, r] of ARM_BALLS) { const p = mix(E, W, t); most = Math.max(most, deepIn(shape, p, r), bar ? BARS * inBar(bar, p, r - 0.08) : 0) }
    if (bar) most = Math.max(most, BARS * inBar(bar, mix(E, S, 0.4), 0.45))
    return most + 0.05 * Math.abs(turn)
  }
  let best = 0, least = cost(0)
  if (least > 0.02) {
    for (let i = 1; i <= 9; i++) for (const side of [-1, 1]) { const c = cost(side * i * 0.2); if (c < least) { least = c; best = side * i * 0.2 } }
    for (let step = 0.1; step > 0.02; step /= 2) for (const side of [-1, 1]) { const c = cost(best + side * step); if (c < least) { least = c; best += side * step; break } }
  }
  crowded = least
  if (!(Math.abs(turned[k]) < Infinity)) turned[k] = best
  // (Out of the way twice as fast as back: at the first step of a sprint the elbow was late, and in the ribs.)
  turned[k] += (best - turned[k]) * (Math.abs(best) > Math.abs(turned[k]) ? 1 - (1 - ease) ** 2 : ease)
  return at(turned[k])
}
/** Where the elbow of an arm is that reaches from `S` to `W` and bends towards `pole`, turned from there by `turn` about the line between the two. */
function elbowOf(S: Vec, W: Vec, pole: Vec, l1: number, l2: number, turn: number): V3 {
  const u = unit(sub(W, S)), d = Math.min(len(sub(W, S)), l1 + l2 - 1e-3), cos = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
  const v = unit(add(pole, u, -dot(pole, u)))
  return add(add(S, u, l1 * cos), add(add([0, 0, 0], v, Math.cos(turn)), cross(u, v), Math.sin(turn)), l1 * Math.sqrt(1 - cos * cos))
}
/** How far the last arm looked at has to be in something, at best (`elbowWay`). */
let crowded = 0
/** What a hand's breadth into what is held counts, beside one into the body. */
const BARS = 0.25
const ARM_BALLS = [[0.1, 0.58], [0.4, 0.52], [0.7, 0.48]] as const
/** A forearm and its wrist as balls, the elbow lagging behind the hand. */
const forearm = (E: Vec, W: Vec): [Vec, number, number][] => [[mix(E, W, 0.05), 0.64, 0.55], [mix(E, W, 0.5), 0.52, 0.75], [W, 0.42, 1]]
/** From how near a part's axis (`outAt`) a bare arm goes to its own side instead of straight out, and where it does so altogether. */
const INNER = [0.75, 0.35] as const
/** How far a set of balls that move as one has to go to be clear of the body: `[place, radius, share]`, a share of the way for one that lags. `side`: an arm's own, 1 its right: it is never sent across the body. A bare arm needs one (`INNER`). */
function pushed(shape: Shape, balls: readonly (readonly [Vec, number, number])[], what: Kept = 'arm', side = 0): V3 {
  let by: V3 = [0, 0, 0]
  for (let pass = 0; pass < 8; pass++) {
    let most = 0.01, next: V3 | null = null
    for (const [at, r, share] of balls) {
      const l = deepIn(shape, add(at, by, share), r, what)
      if (l <= most) continue
      most = l
      let x = side ? side * Math.abs(outX) : outX, y = outY, z = outZ
      // Straight out turns right round as a hand goes past the middle of a thigh: for a frame it sent the wrist out of reach and the elbow straight (#2962).
      const aside = side && what === 'bare' ? smooth((INNER[0] - outAt) / (INNER[0] - INNER[1])) : 0
      if (aside > 0) { x += (side - x) * aside; y -= y * aside; z -= z * aside; const d = Math.sqrt(x * x + y * y + z * z); x /= d; y /= d; z /= d }
      next = [x * l, y * l, z * l]
    }
    if (!next) break
    by = add(by, next)
  }
  return by
}

// ── The eye ──

/** The right eye from the head's joint (right, up, ahead), measured on the player's own figure; how far behind a scope it is, from and to; and how far a neck turns from how the clip has it, the head on it, and how far it is laid over to the gun (radians). */
const EYE: Vec = [0.32, 0.97, 1.22], RELIEF = [0.5, 1.1] as const, NECK = 0.7, NODS = 0.8, LAID = 0.5
/** From how fast on somebody runs, and carries a fist gun with a stock so (cells a second). */
const RUNS = 26
/** How much of an aim is bent for in the back. */
const LEANS = { up: 0.5, down: 0.7 } as const
/** How fast a head turns behind a scope, apart from the gun's own turning (radians a second). */
const FACES = 3.5
/** The least of `f` between `a` and `b`, where it has one. */
function leastAt(f: (x: number) => number, a: number, b: number): number {
  for (let i = 0; i < 9; i++) { const c = a + (b - a) * 0.382, d = a + (b - a) * 0.618; if (f(c) < f(d)) b = d; else a = c }
  return (a + b) / 2
}
/** The turn from one direction to another, no more than `most`: its axis and how far. */
function turnTo(a: Vec, b: Vec, most: number): [V3, number] { const x = cross(a, b), l = len(x); return [l > 1e-6 ? unit(x) : [1, 0, 0], Math.min(most, Math.atan2(l, dot(a, b)))] }
const turnBy = (v: Vec, [k, by]: readonly [Vec, number]): V3 => add(add(add([0, 0, 0], v, Math.cos(by)), cross(k, v), Math.sin(by)), k, dot(k, v) * (1 - Math.cos(by)))
/** The turn that takes one pair of directions to another: about what, and how far. */
function turnOf(a0: Vec, b0: Vec, a1: Vec, b1: Vec): [V3, number] {
  turnOnto(a0, b0, a1, b1, WANT)
  const sign = WANT[3]! < 0 ? -1 : 1, x: V3 = [WANT[0]! * sign, WANT[1]! * sign, WANT[2]! * sign], l = len(x)
  return [l > 1e-9 ? unit(x) : [1, 0, 0], 2 * Math.atan2(l, Math.abs(WANT[3]!))]
}
/**
 * Brings the right eye behind a scope at `scope` that looks along `b`: the neck carries the head there, and the head on it
 * looks along the barrel, laid over to the stock as far as that helps. All of it goes by where the gun is and nothing sets in at an
 * angle, so a rising aim never snaps the head. `weight`: how much of it.
 */
function toScope(inst: CharacterAnimInstance, scope: Vec, b: Vec, weight: number, anew: boolean, dt: number): void {
  const { hold, asset, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset)
  if (rig.neck < 0 || rig.head < 0) return
  const N = bone(inst, rig.neck), H = bone(inst, rig.head), up0 = axis(inst, rig.head, 1), ahead0 = axis(inst, rig.head, 2), right0 = cross(ahead0, up0), arm = sub(H, N), long = len(arm), along = unit(arm)
  const upright = unit(add(up0, b, -dot(up0, b))), side = cross(b, upright)
  // The head as it lies laid over by so much, the eye so far behind the scope: how the neck turns for it, and how far it misses.
  const lies = (laid: number): V3 => add(add([0, 0, 0], upright, Math.cos(laid)), side, Math.sin(laid))
  const eyeOf = (u: Vec): V3 => add(add(add([0, 0, 0], cross(b, u), EYE[0]), u, EYE[1]), b, EYE[2])
  const wants = (laid: number, behind: number): V3 => sub(add(scope, b, -behind), eyeOf(lies(laid)))
  const misses = (laid: number, behind: number): number => {
    const to = wants(laid, behind), neck = turnTo(along, unit(sub(to, N)), NECK), u = lies(laid)
    // (Past what a head turns on a neck, the eye is off by its own arm's length of the rest.)
    const nods = Math.acos(Math.max(-1, Math.min(1, (dot(turnBy(up0, neck), u) + dot(turnBy(ahead0, neck), b) + dot(turnBy(right0, neck), cross(b, u)) - 1) / 2)))
    return len(sub(add(N, turnBy(along, neck), long), to)) + 0.1 * laid * laid + 1.4 * Math.max(0, nods - NODS)
  }
  // (On from how it lay in the last frame, and no faster than a head goes: looked for anew each time, it went from one good way to another.)
  if (anew) { hold.laid = LAID / 2; hold.behind = (RELIEF[0] + RELIEF[1]) / 2 }
  for (let k = anew ? 24 : 1; k > 0; k--) {
    hold.behind = leastAt((x) => misses(hold.laid, x), Math.max(RELIEF[0], hold.behind - 0.05), Math.min(RELIEF[1], hold.behind + 0.05))
    hold.laid = leastAt((x) => misses(x, hold.behind), Math.max(-LAID, hold.laid - 0.03), Math.min(LAID, hold.laid + 0.03))
  }
  const { laid, behind } = hold
  const neck = turnTo(along, unit(sub(wants(laid, behind), N)), NECK)
  qaxis(neck[0][0], neck[0][1], neck[0][2], neck[1] * weight, WANT)
  rotateNodeModel(asset, wm, localR, rig.neck, WANT)
  forwardKinematics(asset, localT, localR, localS, wm)
  // (From where the neck has left it.)
  turnOnto(axis(inst, rig.head, 2), axis(inst, rig.head, 1), b, lies(laid), WANT)
  if (WANT[3] < 0) for (let k = 0; k < 4; k++) WANT[k] = -WANT[k]
  const half = Math.acos(Math.min(1, WANT[3])), to = Math.min(half, NODS / 2) * weight, s = half > 1e-5 ? Math.sin(to) / Math.sin(half) : 0
  for (let k = 0; k < 3; k++) WANT[k] *= s
  WANT[3] = half > 1e-5 ? Math.cos(to) : 1
  rotateNodeModel(asset, wm, localR, rig.head, WANT)
  forwardKinematics(asset, localT, localR, localS, wm)
  // (It goes with the gun, and beyond that no faster than a head turns: the clip under it can start to run in three frames.)
  const last = hold.faced, ahead = axis(inst, rig.head, 2), up = axis(inst, rig.head, 1)
  if (!anew && last) {
    const [k, by] = turnOf(last[0], last[1], ahead, up), over = by - FACES * dt - Math.acos(Math.max(-1, Math.min(1, dot(last[2], b))))
    if (over > 0) {
      qaxis(k[0], k[1], k[2], -over, WANT)
      rotateNodeModel(asset, wm, localR, rig.head, WANT)
      forwardKinematics(asset, localT, localR, localS, wm)
    }
  }
  hold.faced = [axis(inst, rig.head, 2), axis(inst, rig.head, 1), [b[0]!, b[1]!, b[2]!]]
}

// ── The hold ──

export interface WeaponHold {
  /** How far the hands have hold of it, and how far it is raised, 0 to 1. */
  taken: number
  raised: number
  /** How far the arms are its own to keep out of the body, 0 to 1: they come to it out of a fall or a climb. */
  freed: number
  /** The weapon as drawn, in the model's own cells: right, back, down, the grip. `on` while it is this that says so. */
  readonly frame: Float64Array
  on: boolean
  /** The way it was last aimed, and where the wrist rests from the shoulder while it is: what a shot throws it from. */
  readonly way: V3
  readonly rests: V3
  resting: boolean
  /** How far each elbow is turned out of the way, left and right (radians), and how much of the fore-end the left hand has come back along. */
  readonly elbows: [number, number, number]
  /** How far a gun in one fist is tipped up to be clear of a bent knee, 0 to 1. */
  tip: number
  /** From how it is carried at a walk (0) to how at a run (1). */
  runs: number
  /** How far a pistol swings with the arm, 0 to 1: with none of it all is as it is for a gun held still. */
  swings: number
  /**
   * A swing is laid over the pose, as the last thing in a frame (`swingArm`): all else in here, `frame`, `Person.handR` and the
   * pose that the next frame blends out of are as they are for a gun held still. Whether this frame has one, and how much is left
   * of the last that did (1 to 0).
   */
  swinging: boolean
  left: number
  /** How long an arm that has stopped swinging still has its own smoothing (seconds): it may swing again before that is where the still one's is. */
  settles: number
  /** Where it is drawn (`frame`), the turns of both arms there (`armsOf`), and those from the still ones to them. */
  readonly drawnAt: Float64Array
  readonly drawnArms: Float32Array<ArrayBuffer>
  readonly apart: Float64Array
  /**
   * The same arms through a change of clip: blended out of where they were drawn, or each would pull the swing to the still gun for
   * a moment. `blend`: of their joints alone, beside `inst.inertializer`; `out`: what it blends out of; `clips`: what it gives.
   */
  blend: PoseInertializer | null
  readonly out: Float32Array<ArrayBuffer>
  readonly clips: Float32Array<ArrayBuffer>
  /** What their own smoothing goes on from, and that of the same gun held still, which the other hand goes to; `beside`: the right arm's turns there. */
  readonly swungFit: Fit
  readonly stillFit: Fit
  readonly beside: Float32Array<ArrayBuffer>
  /** The hand of the still arm in the model, which a pose between two full ones goes by. */
  readonly stillHand: Float32Array
  /** Where it is drawn in the world while that is somewhere else (`Person.handDrawn`). */
  readonly shown: Float64Array
  /** Which way a swinging one pointed when it was last found, for a pose that is drawn again. */
  readonly barrel: V3
  /** Where the clip has the wrist and the elbow from the shoulder, and how far the arm is out of the body, without their jumps from one frame to the next. */
  readonly swung: V3
  readonly crook: V3
  readonly clears: V3
  /** Aimed through a scope: how far the head is laid over to it (radians), and how far behind it the eye is. */
  laid: number
  behind: number
  /** Which way the head was last turned behind a scope: ahead, up, and the way the gun pointed. Null when it was not. */
  faced: [Vec, Vec, Vec] | null
  /**
   * The back, the neck and the head while an aim bends them: eight numbers to a joint, its turn without that and with it. The
   * pose goes on without: a change of clip blends out of the last pose, and bent there already it was bent twice (17 degrees in a frame).
   */
  readonly bent: Float32Array
  bends: boolean
  /** What is held: it is let go of before anything else is taken. */
  tool: string | null
  /** In a reload: how far it has come, how far the gun is tipped and how far the other hand is off to it, 0 to 1. */
  reload: number
  tipped: number
  handed: number
  /** How far it is put away, 0 to 1. */
  stowed: number
  /** Whether a fist hangs as one does that draws, and not as the clip has it; where the wrist was from the shoulder when that changed, and which way the barrel pointed; how much of that is left. */
  drawn: boolean
  readonly hung: V3
  readonly hungWay: V3
  leaves: number
}
/** What a gun in one fist goes on from in the next frame (`WeaponHold`). */
interface Fit { tip: number; readonly elbows: [number, number, number]; readonly hung: V3; readonly hungWay: V3 }
const fitOf = (): Fit => ({ tip: 0, elbows: [0, 0, 0], hung: [0, 0, 0], hungWay: [0, 0, -1] })
function copyFit(a: Fit, b: Fit): void { b.tip = a.tip; for (let k = 0; k < 3; k++) { b.elbows[k] = a.elbows[k]; b.hung[k] = a.hung[k]; b.hungWay[k] = a.hungWay[k] } }
/** The most joints an aim bends: a back, a neck and a head. */
const BENDS = 8
export const createWeaponHold = (): WeaponHold => ({ taken: 0, raised: 0, freed: 0, frame: new Float64Array(12), on: false, way: [0, 0, -1], rests: [0, 0, 0], resting: false, elbows: [0, 0, 0], tip: 0, runs: 0, swings: 0, swinging: false, left: 0, settles: 0, drawnAt: new Float64Array(12), drawnArms: new Float32Array(24), apart: new Float64Array(24), blend: null, out: new Float32Array(24), clips: new Float32Array(24), swungFit: fitOf(), stillFit: fitOf(), beside: new Float32Array(12), stillHand: new Float32Array(16), shown: new Float64Array(12), barrel: [0, 0, 0], swung: [0, 0, 0], crook: [0, 0, 0], clears: [0, 0, 0], laid: 0, behind: 0, faced: null, bent: new Float32Array(8 * BENDS), bends: false, tool: null, reload: 0, tipped: 0, handed: 0, stowed: 0, drawn: false, hung: [0, 0, 0], hungWay: [0, 0, -1], leaves: 0 })

/** What is in the hand, in the course of a draw or a change (`createWeaponAnimTracker`, `carryHand` in people.ts), and how far it should be put away. */
function handled(wa: Person['weaponAnim']): { tool: string | null; stowed: number } {
  const t = wa?.transition
  if (!wa || !t || t.t >= t.duration) return { tool: wa?.tool ?? null, stowed: 0 }
  const f = t.t / Math.max(0.05, t.duration), draws = t.kind === 'pistolDraw' || t.kind === 'rifleDraw'
  if (t.kind === 'pistolHolster' || t.kind === 'rifleHolster') return { tool: f < 0.62 ? t.prevTool : null, stowed: smooth(f / 0.56) }
  // (From one long gun to another there is no picture of the first, but the hand still puts it away.)
  const turns = draws ? 0.28 : 0.45, before = f < turns && t.prevTool && HOLDS[t.prevTool]
  return before ? { tool: t.prevTool, stowed: smooth(f / (turns - 0.02)) } : { tool: wa.tool, stowed: 1 - smooth((f - turns) / 0.42) }
}
/** How far a thing is that starts, is there, leaves and is gone at these shares of a reload. */
const during = (p: number, [a, b, c, d]: readonly [number, number, number, number]): number => Math.min(smooth((p - a) / (b - a)), 1 - smooth((p - c) / (d - c)))
/** `x`, as near to `to` as it gets. */
const toward = (x: number, to: number, by: number): number => x + Math.max(-by, Math.min(by, to - x))
/** A frame rolled about its barrel, its underside to the left. */
const rolled = (a: readonly V3[], by: number): V3[] => { const c = Math.cos(by), t = Math.sin(by); return [add([0, 0, 0], a[0], c), a[1], add([0, 0, 0], a[2], c)].map((v, k) => k === 0 ? add(v, a[2], t) : k === 2 ? add(v, a[0], -t) : v) as V3[] }
/** A hand's own axes: to the knuckles, and out of the palm, square to it. */
const handAxes = (f: Vec, n: Vec): V3[] => { const a = unit(f), b = unit(add(n, a, -dot(n, a))); return [a, b, cross(a, b)] }

/** A frame that points along `f` with its sights up. */
function pointing(f: Vec): V3[] {
  const r = unit(Math.hypot(f[0], f[2]) < 1e-4 ? [1, 0, 0] : [-f[2], 0, f[0]]), up = cross(r, f)
  return [r, [-f[0], -f[1], -f[2]], [-up[0], -up[1], -up[2]]]
}
const place = (axes: readonly Vec[], at: Vec, p: Vec): V3 => add(add(add(at, axes[0], p[0]), axes[1], p[1]), axes[2], p[2])
const way = (axes: readonly Vec[], p: Vec): V3 => place(axes, [0, 0, 0], p)

/** Whether a body is on its feet with its hands its own: what is held is fitted then, and otherwise is as the clip has it. */
function free(p: Person): boolean {
  return !p.inCar && !p.ragdollPose && !p.carEntry && !p.climbing && !p.carry && !p.struck && !p.gettingUp && !((p.down ?? 0) > 0.05) && !((p.canopy ?? 0) > 0)
}

/** Whether there is nothing in either hand, told of or drawn, and no pack on the back: no weapon or tool (one without a hold too), carried thing, umbrella or phone. Nor is a named move played: an emote means its hands where it has them. */
function emptyHanded(p: Person): boolean {
  return !p.moveName && !p.packed && !p.weaponMesh && !handled(p.weaponAnim).tool && !p.look?.carry && !p.carry && !p.umbrella && !p.reading && !p.filming
}

const eachBent = (asset: CharacterAsset, see: (node: number, o: number) => void): void => {
  const rig = limbRigFor(asset)
  let o = 0
  for (const node of rig.spine) if (o < 8 * (BENDS - 2)) { see(node, o); o += 8 }
  for (const node of [rig.neck, rig.head]) if (node >= 0) { see(node, o); o += 8 }
}
/** Says that the arms are no longer fitted: what the back was bent by is put into the pose that is blended out of. */
export function straighten(inst: CharacterAnimInstance, p: Person, held: boolean): void {
  const { hold, asset, outR } = inst, wa = p.weaponAnim
  // (An arm that swings comes up, or goes to another weapon, from where the still one is: blended out of the swing, the clip had it low for a quarter of a second.)
  if (hold.swinging && hold.raised <= 0 && !(hold.leaves > 0) && held && free(p) && wa && (wa.transition || wa.ads || p.move?.aim || wa.fireAge >= 0 && wa.fireAge < 0.75)) hold.out.set(hold.beside)
  if (!hold.bends || held && free(p) && p.weaponAnim) return
  hold.bends = false
  eachBent(asset, (node, o) => { for (let k = 0; k < 4; k++) outR[node * 4 + k] = hold.bent[o + 4 + k] })
}

/** Nothing is held, and nothing is left of how it was. */
export function dropHold(hold: WeaponHold): void {
  hold.on = hold.swinging = hold.resting = false; hold.tool = null
  hold.taken = hold.raised = hold.freed = hold.tipped = hold.handed = hold.stowed = hold.leaves = hold.swings = 0
  hold.swung.fill(0); hold.crook.fill(0); hold.clears.fill(0); hold.barrel.fill(0)
}

const bone = (inst: CharacterAnimInstance, node: number): V3 => [inst.worldMats[node * 16 + 12], inst.worldMats[node * 16 + 13], inst.worldMats[node * 16 + 14]]
const axis = (inst: CharacterAnimInstance, node: number, c: number, sign = 1): V3 => unit([0, 1, 2].map((k) => sign * inst.worldMats[node * 16 + c * 4 + k]) as V3)

/** A frame in the model, put into the world. */
function toWorld(inst: CharacterAnimInstance, f: Float64Array, anchor: readonly number[], to: Float64Array): void {
  const m = inst.model, s = Math.hypot(m[0], m[1], m[2]) || 1
  for (let c = 0; c < 4; c++) for (let k = 0; k < 3; k++) to[c * 3 + k] = (m[k] * f[c * 3] + m[4 + k] * f[c * 3 + 1] + m[8 + k] * f[c * 3 + 2]) / (c < 3 ? s : 1) + (c === 3 ? m[12 + k] + anchor[k] : 0)
}
/** The held frame in the world, for the frames between two poses and for the last word on a new one. */
export function placeHeld(inst: CharacterAnimInstance, p: Person, anchor: readonly number[]): boolean {
  const h = p.handR, { hold } = inst
  if (!hold.on || !h || h.length < 12) return false
  toWorld(inst, hold.frame, anchor, h)
  return true
}

const NONE = new Float32Array(18), AIMS = new Float32Array(18)
/** The joints of both arms, the right one first. */
function armsOf(asset: CharacterAsset): readonly number[] | null {
  const { armR, armL } = limbRigFor(asset)
  return armR && armL ? [...armR, ...armL] : null
}
/** The turns of the arms' joints, one after the other. */
function gather(from: Float32Array, arm: readonly number[], to: Float32Array): void { arm.forEach((node, i) => { for (let k = 0; k < 4; k++) to[i * 4 + k] = from[node * 4 + k] }) }
/** With `inst.inertializer` asked for a blend (`snapshotPose`): a swinging arm has its own, out of where it was drawn. */
export function swingLeaves(inst: CharacterAnimInstance): void {
  const { hold, inertializer: body } = inst, b = hold.blend
  if (!b || !hold.swinging || !body.pending) return
  b.srcR.set(hold.out)
  if (b.hasVelocity) b.srcVelR.set(b.lastVelR)
  else b.srcVelR.fill(0)
  b.duration = body.duration; b.elapsed = 0; b.pending = true
}
/** Blends a swinging arm as `inst.inertializer` is about to blend the body. `goes`: how fast the clip moves, where that is known. */
export function swingBlends(inst: CharacterAnimInstance, dt: number, goes: Float32Array | null): void {
  const { asset, hold, localR, inertializer: body } = inst, arm = armsOf(asset), b = hold.blend
  if (!arm || !b || !hold.swinging) return
  gather(localR, arm, hold.clips)
  if (!body.pending && !body.active) b.pending = b.active = false
  if (b.pending) {
    if (goes) arm.forEach((node, i) => { for (let k = 0; k < 3; k++) AIMS[i * 3 + k] = goes[node * 3 + k] })
    commitPoseInertializer(b, NONE, hold.clips, NONE, null, goes ? AIMS : null)
  }
  if (b.active) stepPoseInertializer(b, dt, NONE, hold.clips, NONE)
  NONE.fill(0)
}

/** How long the arm takes back from a swing that something cut short: a blow, a fall, another weapon; and how long its own smoothing goes on after one that ran out (seconds). */
const COMES_BACK = 0.2, SETTLES = 0.5
const FROM = new Float64Array(4), TURN = new Float64Array(4), WAS = new Float32Array(24)
/**
 * Lays the swing of a gun over the pose that has just been found, or what is left of one that was cut short. Only what is drawn
 * goes there, `inst.worldMats`: the turns in `inst.localR` stay those of the arm that holds the gun still.
 */
export function swingArm(inst: CharacterAnimInstance, dt: number, snap: boolean, poseDt: number): void {
  const { asset, hold, worldMats: wm, localT, localR, localS, inertializer: body } = inst, arm = armsOf(asset)
  if (arm && hold.swinging) {
    const b = hold.blend ??= createPoseInertializer(arm.length)
    if (hold.left < 1) {
      // (Till now it was the body's.)
      gather(inst.outR, arm, hold.out)
      b.pending = false; b.active = body.active; b.elapsed = body.elapsed; b.duration = body.duration
      arm.forEach((node, i) => { for (let k = 0; k < 3; k++) { b.offR[i * 3 + k] = body.offR[node * 3 + k]; b.velR[i * 3 + k] = body.velR[node * 3 + k] } })
    }
    if (inst.hasOut && !snap && poseDt > 1e-4) b.hasVelocity = computePoseVelocity(arm.length, NONE, hold.out, NONE, NONE, hold.drawnArms, NONE, poseDt, b.lastVelT, b.lastVelR, b.lastVelS)
    else if (!inst.hasOut || snap) b.hasVelocity = false
    hold.out.set(hold.drawnArms)
  }
  if (!(dt > 0 && dt < Infinity)) dt = 0
  if (hold.swinging) hold.left = 1
  else hold.left = snap || !(hold.left <= 1) || !hold.apart.every(Number.isFinite) ? 0 : Math.max(0, hold.left - dt / COMES_BACK)
  if (!arm || hold.left <= 0) return
  const part = smooth(hold.left)
  arm.forEach((node, i) => {
    const o = i * 4
    for (let k = 0; k < 4; k++) { WAS[o + k] = localR[node * 4 + k]; FROM[k] = k < 3 ? -WAS[o + k] : WAS[o + k] }
    if (hold.swinging) {
      qmul(hold.drawnArms, o, FROM, 0, TURN, 0)
      const same = TURN[3] < 0 ? -1 : 1
      for (let k = 0; k < 4; k++) { hold.apart[o + k] = same * TURN[k]; localR[node * 4 + k] = hold.drawnArms[o + k] }
    } else {
      for (let k = 0; k < 4; k++) TURN[k] = hold.apart[o + k] * part + (k === 3 ? 1 - part : 0)
      const l = Math.hypot(...TURN) || 1
      for (let k = 0; k < 4; k++) TURN[k] /= l
      qmul(TURN, 0, localR, node * 4, localR, node * 4)
    }
  })
  if (!hold.swinging) hold.stillHand.set(wm.subarray(arm[2] * 16, arm[2] * 16 + 16))
  forwardKinematics(asset, localT, localR, localS, wm, armNodes(asset, arm))
  arm.forEach((node, i) => localR.set(WAS.subarray(i * 4, i * 4 + 4), node * 4))
}
const arms = new WeakMap<CharacterAsset, number[]>()
/** The arms' joints with all that hangs on them, each after the one it hangs on. */
function armNodes(asset: CharacterAsset, arm: readonly number[]): number[] {
  let all = arms.get(asset)
  if (!all) { all = []; for (const n of asset.evalOrder) if (arm.includes(n) || all.includes(asset.nodes[n].parent)) all.push(n); arms.set(asset, all) }
  return all
}
/** Has `find` see the hand of the arm that holds the gun still, where a swing is laid over it. */
export function byStillHand(inst: CharacterAnimInstance, find: () => void): void {
  const { hold, worldMats: wm } = inst, arm = limbRigFor(inst.asset).armR
  if (!arm || hold.left <= 0) return find()
  const o = arm[2] * 16, drawn = wm.slice(o, o + 16)
  wm.set(hold.stillHand, o)
  find()
  wm.set(drawn, o)
}
/** Says where a gun is drawn that is not drawn at `p.handR`, once that is found: in the hand as `swingArm` has it. */
export function placeDrawn(inst: CharacterAnimInstance, p: Person, anchor: readonly number[]): void {
  const h = p.handR, { hold, worldMats: wm } = inst, arm = limbRigFor(inst.asset).armR
  p.handDrawn = undefined
  if (!arm || !h || h.length < 12 || hold.left <= 0) return
  if (hold.swinging) toWorld(inst, hold.drawnAt, anchor, hold.shown)
  else {
    // (It lies in the hand as the other does in the still one.)
    const m = inst.model, s = Math.hypot(m[0], m[1], m[2]) || 1, o = arm[2] * 16, was = hold.stillHand
    const unto = (v: ArrayLike<number>, a: number, c: number): number => m[c * 4] * v[a] + m[c * 4 + 1] * v[a + 1] + m[c * 4 + 2] * v[a + 2]
    for (let c = 0; c < 4; c++) {
      const v = c < 3 ? [0, 1, 2].map((k) => unto(h, c * 3, k) / s) : [0, 1, 2].map((k) => { const d = [h[9] - anchor[0] - m[12], h[10] - anchor[1] - m[13], h[11] - anchor[2] - m[14]]; return unto(d, 0, k) / (s * s) - was[12 + k] })
      for (let k = 0; k < 3; k++) TO[c * 3 + k] = c < 3 ? 0 : wm[o + 12 + k]
      for (let a = 0; a < 3; a++) {
        const wl = Math.hypot(was[a * 4], was[a * 4 + 1], was[a * 4 + 2]) || 1, by = (was[a * 4] * v[0] + was[a * 4 + 1] * v[1] + was[a * 4 + 2] * v[2]) / (wl * wl)
        for (let k = 0; k < 3; k++) TO[c * 3 + k] += wm[o + a * 4 + k] * by
      }
    }
    toWorld(inst, TO, anchor, hold.shown)
  }
  p.handDrawn = hold.shown
}
const TO = new Float64Array(12)

const AIMED = new Float64Array(12), Q0 = new Float64Array(4), Q1 = new Float64Array(4)
/**
 * Fits the arms to what is held, after the pose is blended and before it is drawn. `p.handR` is the frame the clip would
 * give it (world); it is put where the weapon is drawn. Without a weapon the arms are only kept out of the body.
 */
export function holdWeapon(inst: CharacterAnimInstance, p: Person, anchor: readonly number[], dt: number, snap: boolean): void {
  const { asset, hold, model: m, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset), h = p.handR, wa = p.weaponAnim
  const [leftHand, rightHand] = handsOf(asset)
  const goesOn = hold.swinging && !snap
  hold.on = hold.bends = hold.swinging = false
  // (What is no number would stay so from frame to frame.)
  if (!(hold.swings >= 0 && hold.swings <= 1)) hold.swings = 0
  if (snap) hold.left = 0
  // (A clock that is not a number, or goes back, moves nothing.)
  if (!(dt > 0 && dt < Infinity)) dt = 0
  if (!(p.own || p.avatar) || !free(p) || !rig.armL || !rig.armR || asset.bones.chest < 0) { dropHold(hold); return }
  hold.freed = snap ? 1 : Math.min(1, hold.freed + dt / FREES)
  const kept = smooth(hold.freed)
  const shape = shapeOf(asset)
  standShape(inst, shape)
  pack = p.packed ? [axis(inst, asset.bones.chest, 0, -1), axis(inst, asset.bones.chest, 1), axis(inst, asset.bones.chest, 2, -1), bone(inst, asset.bones.chest)] : null
  // What is in the hand is put away or let go of before the next is taken: changed in a frame, the hand was half a metre further on.
  const wants = handled(wa), changes = hold.taken > 0 && hold.tool !== wants.tool && !(wants.tool && HOLDS[wants.tool] && hold.stowed > 0.9)
  if (!changes) hold.tool = wants.tool
  const tool = hold.tool, spec = tool ? HOLDS[tool] : undefined, holds = !changes && !!spec && !!h && !!rightHand && !!leftHand, reloads = holds && !!spec.mag && !wa!.transition && wa!.reload !== undefined
  if (hold.taken <= 0) { hold.stowed = wants.stowed; hold.leaves = hold.tipped = hold.handed = 0; hold.drawn = !!wa?.transition }
  if (reloads) hold.reload = wa!.reload!
  hold.stowed = snap ? wants.stowed : toward(hold.stowed, changes ? hold.stowed : wants.stowed, dt / STOWS)
  hold.leaves = Math.max(0, hold.leaves - dt / HANGS_FOR)
  if (hold.drawn !== !!wa?.transition) { hold.drawn = !hold.drawn; hold.leaves = 1 }
  hold.tipped = toward(hold.tipped, reloads ? during(hold.reload, TIPS) : 0, dt / (reloads ? 0.1 : BREAKS))
  hold.handed = toward(hold.handed, reloads ? during(hold.reload, [HAND[0], HAND[1], HAND[8], HAND[9]]) : 0, dt / (reloads ? 0.1 : BREAKS))
  hold.taken = snap ? +holds : Math.max(0, Math.min(1, hold.taken + (holds ? dt : -dt) / TAKES))
  if (!spec || !h || !rightHand || !leftHand || hold.taken <= 0) { const { freed } = hold, bare = emptyHanded(p); dropHold(hold); hold.freed = freed; clearArm(inst, shape, false, kept, bare); clearArm(inst, shape, true, kept, bare); return }
  const taken = smooth(hold.taken), fired = holds && !reloads && wa!.fireAge >= 0 && wa!.fireAge < 0.75, up = holds && !reloads && !wa!.transition && (wa!.ads || !!p.move?.aim || fired)
  hold.raised = snap ? +up : Math.max(0, Math.min(1, hold.raised + (up ? dt / (fired && wa!.fireAge < 0.2 ? SNAPS : RAISES) : -dt / (spec.butt ? LONG_LOWERS : LOWERS))))
  const raised = smooth(hold.raised), ease = snap || taken < 1 ? 1 : 1 - Math.exp(-dt * 16)

  // The clip's own frame, in the model's cells.
  const s2 = m[0] ** 2 + m[1] ** 2 + m[2] ** 2 || 1, s = Math.sqrt(s2)
  const inward = (x: number, y: number, z: number, k: number): V3 => [(x * m[0] + y * m[1] + z * m[2]) * k, (x * m[4] + y * m[5] + z * m[6]) * k, (x * m[8] + y * m[9] + z * m[10]) * k]
  const clip = [0, 3, 6].map((o) => unit(inward(h[o], h[o + 1], h[o + 2], 1 / s))), clipAt = inward(h[9] - anchor[0] - m[12], h[10] - anchor[1] - m[13], h[11] - anchor[2] - m[14], 1 / s2)

  // Which way it is aimed: asked with the barrel turned away, the frame that is given back is the aim and none of the clip's sway.
  if (up) {
    const c = Math.cos(p.yaw), t = Math.sin(p.yaw)
    AIMED.set(h)
    AIMED[3] = t; AIMED[4] = 0; AIMED[5] = -c
    if (tool === 'saber' && p.move?.aim) {
      const S = bone(inst, rig.armR[0]), a = p.move.aim
      const w = unit(sub(inward(a[0] - anchor[0] - m[12], a[1] - anchor[1] - m[13], a[2] - anchor[2] - m[14], 1 / s2), S))
      hold.way[0] = w[0]; hold.way[1] = w[1]; hold.way[2] = w[2]
    } else if (stabilizeWeaponHandFrame(p, AIMED)) {
      const w = unit(inward(-AIMED[3], -AIMED[4], -AIMED[5], 1 / s))
      hold.way[0] = w[0]; hold.way[1] = w[1]; hold.way[2] = w[2]
    }
  }

  // Who aims steeply up or down bends for it from the hips on, and not in the arms and the neck alone.
  let leant = 0
  if (tool !== 'saber' && raised > 0) {
    hold.bends = true
    eachBent(asset, (node, o) => { for (let k = 0; k < 4; k++) hold.bent[o + k] = localR[node * 4 + k] })
    const [x, , z] = hold.way, l = Math.hypot(x, z) || 1
    leant = (hold.way[1]! < 0 ? LEANS.down : LEANS.up) * raised * taken * Math.asin(Math.max(-1, Math.min(1, hold.way[1])))
    for (const b of rig.spine) rotateNodeModelAxis(asset, wm, localR, b, -z / l, 0, x / l, leant / rig.spine.length)
    forwardKinematics(asset, localT, localR, localS, wm)
    standShape(inst, shape)
    if (pack) pack = [axis(inst, asset.bones.chest, 0, -1), axis(inst, asset.bones.chest, 1), axis(inst, asset.bones.chest, 2, -1), bone(inst, asset.bones.chest)]
  }

  const shoulder = bone(inst, rig.armR[0]), chest = asset.bones.chest
  let wrist = bone(inst, rig.armR[2]), elbow = bone(inst, rig.armR[1])
  const right = axis(inst, chest, 0, -1), high = axis(inst, chest, 1), ahead = axis(inst, chest, 2), fromBody = (v: Vec): V3 => [v[0], v[1], -v[2]], fromChest = (v: Vec): V3 => add(add(add([0, 0, 0], right, v[0]), high, v[1]), ahead, v[2])
  // (The way the chest is turned, but upright: a chest that folds over a landing took a gun held before it into the knees.)
  const facing = unit([right[2], 0, -right[0]]), fromStance = (v: Vec): V3 => [-facing[2] * v[0] + facing[0] * v[2], v[1], facing[0] * v[0] + facing[2] * v[2]]
  // What a shot throws the wrist by, from where it rests: as the pose has it for the first hand's breadth, and less and less of what is over that. (Quick shots with one hand threw it over the head.)
  const from = sub(wrist, shoulder)
  if (hold.raised >= 1 && !(wa!.fireAge < 0.75)) { for (let k = 0; k < 3; k++) hold.rests[k] = hold.resting ? hold.rests[k] + (from[k] - hold.rests[k]) * Math.min(1, dt * 6) : from[k]; hold.resting = true } else if (!up) hold.resting = false
  const thrown = hold.resting && fired ? sub(from, hold.rests) : [0, 0, 0] as V3, far = len(thrown)
  const most = spec.butt ? 1.6 : 2
  if (far > THROWN) for (let k = 0; k < 3; k++) thrown[k] *= (most - (most - THROWN) * Math.exp((THROWN - far) / (most - THROWN))) / far
  // (One with a scope has the eye behind it and the cheek on its stock: no further back or up than there is room.)
  if (spec.scope && far > 0) {
    const back = dot(thrown, hold.way), off = sub(thrown, [hold.way[0] * back, hold.way[1] * back, hold.way[2] * back]), by = Math.min(1, ROOM / Math.max(len(off), 1e-6))
    for (let k = 0; k < 3; k++) thrown[k] = off[k]! * by + hold.way[k] * Math.max(-ROOM, back)
  }

  /** Finds the arm of a gun that swings, when the still one is found. */
  let swing: (() => void) | null = null
  let axes!: V3[], at!: V3, hand = spec.right ?? FIST
  const pole: V3 = sub(elbow, shoulder)
  /** Where the wrist is for the fist to be shut round the handle, from the handle's middle. */
  const wristFrom = (a: readonly Vec[], g: Hand): V3 => { const f = way(a, g.along), n = way(a, g.palm); return add(add([0, 0, 0], unit(f), -0.72 * rightHand.long), unit(n), -(spec.thick + 0.16)) }
  // The other hand goes to the fore-end, or round the first on an aimed pistol; else it is its own.
  const { tipped, handed, stowed } = hold, reload = spec.over ? RELOADS.over : spec.butt ? RELOADS.long : spec.stock ? RELOADS.stocked : RELOADS.fist
  const both = spec.fore && spec.left ? taken * (spec.left === ROUND ? raised : 1) * (1 - smooth(stowed * 2)) : 0
  const SL = bone(inst, rig.armL[0])
  let EL = bone(inst, rig.armL[1]), HL = bone(inst, rig.armL[2]), l1 = len(sub(EL, SL)), l2 = len(sub(HL, EL)), reachL = (l1 + l2) * REACH
  let reachR = (len(sub(elbow, shoulder)) + len(sub(wrist, elbow))) * REACH
  /** Where the other wrist is, `t` along the fore-end of a weapon at `o`. */
  const wristL = (t: number, o: Vec): V3 => { const g = spec.left!; return add(add(place(axes, o, mix(spec.fore![0], spec.fore![1], t)), unit(way(axes, g.along)), -0.62 * leftHand.long), unit(way(axes, g.palm)), -0.2) }
  /** The weapon's place, or as near to it as the arms reach; `only` the one that holds it. */
  const inReach = (o: V3, only = false): V3 => {
    // (Not on the way to a reload or the hip: it was pulled through the chest after a hand that had left it.)
    const keeps = both * Math.max(0, 1 - 4 * Math.max(handed, tipped, stowed))
    if (keeps > 0 && !only) { const d = sub(wristL(0, o), SL), over = len(d) - reachL; if (over > 0) o = add(o, unit(d), -over * keeps) }
    // (In a reload the magazine comes to where the other hand gets to it with its elbow bent.)
    if (tipped > 0 && spec.mag && !only && !(spec.over && stowed > 0)) { const d = sub(add(add(place(axes, o, spec.mag.at), unit(way(axes, spec.mag.hand.along)), -0.62 * leftHand.long), unit(way(axes, spec.mag.hand.palm)), -0.2), SL), over = len(d) - reachL * (spec.over ? 1 : 0.9); if (over > 0) o = add(o, unit(d), -over * tipped) }
    const d = sub(add(place(axes, o, spec.grip), wristFrom(axes, hand)), shoulder), over = len(d) - reachR
    return over > 0 ? add(o, unit(d), -over) : o
  }
  if (tool === 'saber') {
    // The hilt runs through the fist, across the forearm: lowered it goes with the arm, raised the arm goes with it.
    hand = HILT
    const f = unit(sub(wrist, elbow)), t = unit(add(HANGS, f, -dot(HANGS, f)))
    const low: V3[] = [cross(t, [-f[0], -f[1], -f[2]]), [-t[0], -t[1], -t[2]], f], blade = hold.way, r = Math.abs(blade[1]) > 0.98 ? right : unit(cross(blade, [0, 1, 0])), b = cross(r, blade)
    axes = blendAxes(low, [r, [-blade[0], -blade[1], -blade[2]], [-b[0], -b[1], -b[2]]], raised)
    const guard = add(shoulder, [-0.7 + 1.5 * blade[0], -1.9 + 2 * blade[1], -2.5 - 0.4 * Math.max(0, -blade[2])]), lowAt = sub(wrist, wristFrom(low, HILT))
    at = mix(add(lowAt, pushed(shape, [...forearm(elbow, wrist), ...spec.ends.map((q) => [place(low, lowAt, q), 0.16, 1] as const)], 'arm', 1)), guard, raised)
    if (raised > 0) at = add(at, pushed(shape, spec.ends.map((q) => [place(axes, at, q), 0.2, 1] as const), 'held', 1))
    if (raised > 0) { pole[0] += raised; pole[1] -= raised }
  } else if (weaponAnimFamilyOf(tool) === 'rifle' && spec.butt && spec.low) {
    // (Lowered, a gun goes round with the shoulders of who looks about: left pointing ahead, its stock was turned into the sleeve.)
    const round = spec.over ? 0 : Math.atan2(facing[0], -facing[2]) * TURNS, rc = Math.cos(round), rs = Math.sin(round), [lx, ly, lz] = spec.low.way
    axes = blendAxes(blendAxes(pointing(unit([lx * rc - lz * rs, ly, lx * rs + lz * rc])), pointing(hold.way), raised), rolled(pointing(unit(spec.mag?.way ?? reload.way)), reload.roll), tipped)
    if (stowed > 0) axes = blendAxes(axes, pointing(unit(STOWED.way)), stowed)
    // (One that lies on the shoulder and points up has its back end down behind it: it is lifted by that, and goes ahead for the other arm to pass before the face.)
    const pocket = add(shoulder, fromChest(mix(spec.over ? [POCKET.over[0], POCKET.over[1] + LIFTS * Math.max(0, -axes[1][1]), POCKET.over[2] + AHEAD * Math.max(0, -axes[1][1])] : mix(spec.low.from, spec.aimed ?? POCKET.aimed, raised), reload.from, tipped)))
    at = add(add(pocket, way(axes, spec.butt), -1), thrown, raised)
    if (tipped > 0 && !spec.over) at = add(at, fromBody(ROUNDS.reload), Math.sin(Math.PI * tipped))
    if (stowed > 0) at = add(mix(at, sub(add(shoulder, fromBody(STOWED.from)), add(place(axes, [0, 0, 0], spec.grip), wristFrom(axes, hand))), stowed), fromBody(ROUNDS.hip), Math.sin(Math.PI * stowed))
    // What of it is in the body goes out of it, and it stays as near as both hands reach.
    const thick = spec.over ? 0.36 : mix([0.34, 0, 0], [0.26, 0, 0], raised)[0], inIt = (o: Vec): number => Math.max(...spec.ends.map((e) => deepIn(shape, place(axes, o, e), thick, 'over')))
    // (On its way up, down, to a reload or from the hip the middle of a stock comes by the chest as well as its ends.)
    const moves = Math.min(1, 5 * Math.max(stowed, tipped, raised * (1 - raised))), along = !spec.over || moves > 0 ? [...(spec.stock ? [0, 0.33, 0.67, 1].map((f) => mix(spec.stock![0], spec.stock![1], f)) : []), ...(spec.over ? [] : [0.25, 0.5, 0.75].map((f) => mix(spec.grip, spec.butt!, f)))] : []
    const settles = (at: V3): V3 => { for (let k = 0; k < 3; k++) {
      if (!spec.over || stowed > 0) {
        // (On its way it is first drawn to the other hand and then out of the body: that hand can be late, the chest cannot be gone through.)
        if (moves > 0) at = inReach(at)
        at = inReach(add(at, pushed(shape, [...spec.ends.map((e) => [place(axes, at, e), thick, 1] as const), ...along.map((e) => [place(axes, at, e), thick * (0.6 + 0.5 * moves), 1] as const)], 'held')), moves > 0)
      }
      else if (inIt(at) > 0.02) {
        // (A tube goes to the side of the head, no further than it must, and stays on the shoulder.)
        let a = 0, b = 1.6
        for (let i = 0; i < 7; i++) { const m = (a + b) / 2; if (inIt([at[0] + m, at[1], at[2]]) > 0.02) a = m; else b = m }
        at = inReach([at[0] + b, at[1], at[2]])
      }
    } return at }
    at = settles(at)
    // (Where the gun has come to, without the blow of a shot, the head comes to the scope; then the gun is out of the head as it is now.)
    const looks = spec.scope ? raised * taken * (1 - tipped) * (1 - stowed) : 0
    if (looks > 0) {
      toScope(inst, place(axes, add(at, thrown, -raised), spec.scope!), way(axes, [0, -1, 0]), looks, snap || hold.raised < 0.3, hold.tipped > 0 ? 1 : dt)
      standShape(inst, shape)
      at = settles(at)
    }
    else hold.faced = null
    pole[0] = 0.75 + 0.6 * Math.sin(Math.PI * tipped); pole[1] = -0.8 * (1 - stowed); pole[2] = 0.3 + 0.8 * stowed
  } else {
    // In one fist: where the clip has the wrist, turned about the shoulders as far as the aim goes up or down past what the back is bent for it.
    const thrownTo = far > THROWN ? add(add(shoulder, hold.rests), thrown) : null
    const aimedAxes = pointing(hold.way)
    const quick = +(Math.hypot(inst.velX, inst.velZ) > RUNS)
    hold.runs = snap ? quick : toward(hold.runs, quick, dt / 0.3)
    const low = spec.low, fast = low?.runs, run: Carry | undefined = fast && 'swings' in fast ? fast.still : fast, runs = run ? smooth(hold.runs) : 0
    // (A stock goes over the forearm to the upper arm: swung with the arm it was in the sleeve, or stood out sideways clear of it. That gun is held still.)
    const swung = fast && 'swings' in fast && shape.swings ? fast : null
    // It swings on the ground, at a run, once the hand has it: in the air, in a change of weapon and while it is up no swing begins, and one that there is goes.
    const swinging = !!swung && quick > 0 && !p.aloft && holds && !wa!.transition && hold.taken >= 1 && (goesOn || hold.left <= 0)
    hold.swings = snap ? +(swinging && !up) : !swinging ? Math.max(0, hold.swings - dt / (swung && p.aloft ? LANDS : 0.3)) : !up && hold.raised <= 0 ? Math.min(1, hold.swings + dt / 0.3) : hold.swings
    if (!swung) hold.swings = 0
    const swings = swung ? smooth(hold.swings) : 0
    hold.settles = swings > 0 ? SETTLES : Math.max(0, hold.settles - dt)
    const lays = swings > 0 || goesOn && hold.settles > 0
    const follows = snap || hold.taken < 1 || swings <= 0 ? 1 : up ? 0 : 1 - Math.exp(-dt * FOLLOWS), follow = (o: V3, to: Vec): V3 => { for (let k = 0; k < 3; k++) { const v = o[k] + (to[k] - o[k]) * follows; o[k] = follows < 1 && Math.abs(v) < Infinity ? v : to[k] } return [o[0], o[1], o[2]] }
    // (Both are read below before they are found anew: what is no number would go into the gun's way and from there into them again.)
    if (!hold.clears.every(Number.isFinite)) hold.clears.fill(0)
    for (const f of [hold.swungFit, hold.stillFit]) if (![f.tip, ...f.elbows, ...f.hung, ...f.hungWay].every(Number.isFinite)) copyFit(hold, f)
    if (!(hold.settles >= 0)) hold.settles = 0
    /** Where the swinging arm is in the clip, without its jumps. */
    const soft = () => [add(follow(hold.swung, sub(wrist, shoulder)), shoulder), add(follow(hold.crook, sub(elbow, shoulder)), shoulder)] as const
    if (!lays) soft()
    /** Where the gun goes that swings by so much; `still`: one that does not. */
    const fitted = (swings: number, fit: Fit, still: boolean): void => {
      const [hung, bend] = still ? [wrist, elbow] : soft(), { hung: hangs, hungWay: hangsWay } = fit
      // (One that swings has further to come up: by as much in each frame, or the middle one of a quick shot turned it by 36 degrees.)
      const comes = raised + (hold.raised - raised) * swings, bent = low ? 1 - comes : 0
      // (One with a lowered carry is held on a bent arm: hanging straight down, a stock or slide cuts into the forearm. Of the swing a little is left at a walk, and most of it at a run.)
      const carried = low ? mix(add(shoulder, fromBody(swings > 0 ? add(mix(low.from, swung!.from, swings), sub(run!.from, low.from), runs - swings) : run ? mix(low.from, run.from, runs) : low.from)), hung, SWINGS + ((swung?.swings ?? SWINGS) - SWINGS) * swings) : wrist
      // Which way the elbow goes then: back and out, or on the run where the clip has it, which has it swing too.
      const crook = (W: Vec): V3 => mix(add(elbow, sub(W, wrist), 0.5), mix(add(bend, sub(W, hung), 0.5), add(mix(shoulder, W, 0.5), fromBody(unit(BENT)), 1.5), 1 - swings), bent)
      let lowWay = low ? unit(swings > 0 ? add(low.way, sub(run!.way, low.way), runs - swings) : run ? mix(low.way, run.way, runs) : low.way) : null
      // (Drawn again at the same time it points as it did, for the way is found from the arm of the frame before; and it comes up from where it was.)
      const again = (dt === 0 || up) && !snap && len(hold.barrel) > 0
      if (lowWay && swung && swings > 0 && again) lowWay = [hold.barrel[0], hold.barrel[1], hold.barrel[2]]
      else if (lowWay && swung && swings > 0) {
        // (On the run the gun goes round with the forearm, its barrel a little under that, or it stood level in a hand that swings. The forearm as it was last pushed out of the body and turned.)
        const W = add(carried, hold.clears), f = unit(sub(W, elbowOf(shoulder, W, add(sub(add(bend, sub(carried, hung), 0.5), shoulder), hold.clears, 0.6), len(sub(elbow, shoulder)), len(sub(wrist, elbow)), fit.elbows[1])))
        const down = Math.min(STEEPEST, Math.asin(Math.max(-1, Math.min(1, -f[1]))) + swung.dips), across = ACROSS * Math.atan2(f[0], Math.max(0.35, -f[2]))
        lowWay = unit(mix(lowWay, unit([Math.sin(across) * Math.cos(down) + swung.out, -Math.sin(down), -Math.cos(across) * Math.cos(down)]), swings))
        for (let k = 0; k < 3; k++) hold.barrel[k] = lowWay[k]
      }
      axes = blendAxes(lowWay ? pointing(lowWay) : clip, aimedAxes, comes)
      const pitch = Math.asin(Math.max(-1, Math.min(1, hold.way[1]))) * raised - leant, mid = mix(shoulder, SL, 0.5), d = sub(thrownTo ?? wrist, mid), c = Math.cos(pitch), t = Math.sin(pitch)
      let turned: V3 = add(mid, [d[0], d[1] * c - d[2] * t, d[2] * c + d[1] * t])
      if (low && bent > 0) turned = mix(turned, carried, bent)
      if (hold.drawn) { turned = mix(add(shoulder, fromBody(DRAWN.from)), turned, raised); axes = blendAxes(pointing(unit(DRAWN.way)), axes, raised) }
      if (hold.leaves > 0) { const w = smooth(hold.leaves) * (1 - raised); turned = mix(turned, add(shoulder, hangs), w); axes = blendAxes(axes, pointing(hangsWay), w) }
      if (hold.leaves <= 0 || hold.leaves === 1) for (let k = 0; k < 3; k++) { hangs[k] = turned[k] - shoulder[k]; hangsWay[k] = -axes[1][k] }
      if (stowed > 0) { turned = add(mix(turned, add(shoulder, fromBody(STOWED.from)), stowed), fromBody([0.4, 0, 0]), Math.sin(Math.PI * stowed)); axes = blendAxes(axes, pointing(unit(STOWED.way)), stowed) }
      if (tipped > 0) { turned = add(mix(turned, add(shoulder, fromStance(reload.from)), tipped), fromBody([0.6, 0, 0.7]), Math.sin(Math.PI * tipped)); axes = blendAxes(axes, rolled(pointing(unit(reload.way)), reload.roll), tipped) }
      // Over a bent knee the barrel comes up until it is clear of it, felt for all along the barrel and a little before it is
      // there, and goes down again over a third of a second: with the knee gone by it fell from level to straight down in a frame.
      const [tip0, tip1] = spec.ends, tips = [0, 0.25, 0.5, 0.75, 1].map((f) => mix(tip0, tip1, f))
      const inKnee = (k: number): number => { const a = upBy(k), o = sub(turned, wristFrom(a, FIST)); return Math.max(...tips.map((q) => deepIn(shape, place(a, o, q), 0.5))) }
      const level = axes, upBy = (k: number): V3[] => { const w = add([0, 0, 0], level[1], -1), low = Math.asin(Math.max(0, Math.min(1, -w[1]))), flat = Math.max(1e-6, Math.hypot(w[0], w[2])), c = Math.cos(low * (1 - k)) / flat; return low > 0 ? pointing([w[0] * c, -Math.sin(low * (1 - k)), w[2] * c]) : level }
      let tip = 0
      if (raised < 1 && tipped < 1 && inKnee(0) > 0.02) { tip = 0.1; while (tip < 1 && inKnee(tip) > 0.02) tip += 0.1; let a = tip - 0.1; for (let i = 0; i < 5; i++) { const m = (a + tip) / 2; if (inKnee(m) > 0.02) a = m; else tip = m } }
      const had = fit.tip, tipsUp = snap || raised >= 1 ? tip : Math.max(Math.min(tip, had + dt * 7), had - dt * 3)
      fit.tip = tipsUp
      if (tipsUp > 0) axes = blendAxes(upBy(Math.min(1, tipsUp)), aimedAxes, comes)
      at = sub(turned, wristFrom(axes, FIST))
      if (tipped > 0) { at = inReach(at); turned = add(at, wristFrom(axes, FIST)) }
      // (The elbow goes along by half; off to a reload or the hip it is where the arm will bend.)
      const e = mix(crook(turned), add(mix(shoulder, turned, 0.5), unit(tipped > 0 ? OUT : stowed > 0 ? [0.45, 0, 0.9] : [0.3, 0, 1]), Math.sqrt(Math.max(0, reachR ** 2 - len(sub(turned, shoulder)) ** 2)) / 2), Math.max(stowed, tipped, hold.drawn ? 1 : hold.leaves))
      const fist = way(axes, FIST.along), passes = PASSES * swings * bent
      const out = (o: Vec): V3 => pushed(shape, [...forearm(add(e, o, 0.5), add(turned, o)), ...(passes > 0 ? [[add(turned, o), 0.42 + passes, 1] as const] : []), [add(add(turned, o), fist, 0.9), 0.32 + passes, 1], ...spec.ends.map((q) => [place(axes, add(at, o), q), 0.36, 1] as const)], 'arm', 1)
      let by = out([0, 0, 0])
      // (It goes out of the way softly, and whatever is in the body even so goes out at once.)
      if (swings > 0 && raised <= 0) { by = follow(hold.clears, by); if (dt > 0) by = add(by, out(by)) }
      if (!still || !lays) for (let k = 0; k < 3; k++) hold.clears[k] = by[k]
      at = add(at, by)
      for (let k = 0; k < 3; k++) pole[k] = mix(add(e, shoulder, -1), OUT, tipped)[k] + 0.6 * by[k]
    }
    const arms = armsOf(asset)!
    if (!goesOn) gather(localR, arms, hold.clips)
    fitted(0, hold, true)
    if (lays) swing = () => {
      // The arms anew from where the clips have them, blended out of the swing, and the other hand to where the gun would be held
      // still: they are the same once it is up, and on the way to a hand at the thigh it went through the jacket.
      const own = new Float32Array(24), arm = rig.armR!
      const put = (): void => arms.forEach((n, i) => localR.set(hold.clips.subarray(i * 4, i * 4 + 4), n * 4)), from = (): void => { for (let k = 0; k < 3; k++) pole[k] = elbow[k] - shoulder[k] }
      hold.stillHand.set(wm.subarray(arm[2] * 16, arm[2] * 16 + 16))
      gather(localR, arms, own)
      put()
      forwardKinematics(asset, localT, localR, localS, wm, armNodes(asset, arms))
      wrist = bone(inst, arm[2]); elbow = bone(inst, arm[1]); reachR = (len(sub(elbow, shoulder)) + len(sub(wrist, elbow))) * REACH
      EL = bone(inst, rig.armL![1]); HL = bone(inst, rig.armL![2]); l1 = len(sub(EL, SL)); l2 = len(sub(HL, EL)); reachL = (l1 + l2) * REACH
      from()
      fitted(0, hold.stillFit, true)
      at = inReach(at, stowed > 0 || tipped > 0)
      const besides = [axes, at] as const
      toGrip(hold.stillFit, ease)
      gather(localR, arm, hold.beside)
      put(); from()
      fitted(swings, hold.swungFit, false)
      at = inReach(at, stowed > 0 || tipped > 0)
      toGrip(hold.swungFit, quickly)
      tell(hold.drawnAt)
      if (handed <= 0) [axes, at] = besides
      otherHand(hold.swungFit.elbows, false)
      gather(localR, arms, hold.drawnArms)
      hold.swinging = hold.drawnAt.every(Number.isFinite) && hold.drawnArms.every(Number.isFinite)
      arms.forEach((n, i) => localR.set(own.subarray(i * 4, i * 4 + 4), n * 4))
    }
  }

  /** What is drawn: from the clip's frame to this one as the hands take hold. */
  const tell = (f: Float64Array): void => {
    const all = blendAxes(clip, axes, taken), here = mix(clipAt, at, taken)
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) f[c * 3 + k] = all[c][k]
    f[9] = here[0]; f[10] = here[1]; f[11] = here[2]
  }
  // The right arm to the grip.
  const quickly = stowed > 0 || tipped > 0 ? 1 - (1 - ease) ** 3 : ease
  const toGrip = (fit: Fit, ease: number): void => {
    const w = add(place(axes, at, spec.grip), wristFrom(axes, hand))
    turnOnto(rightHand.along, rightHand.palm, way(axes, hand.along), way(axes, hand.palm), WANT)
    blendHand(inst, rig.armR![2], taken)
    const bar: Bar | null = spec.stock ? [place(axes, at, spec.stock[0]), place(axes, at, spec.stock[1]), spec.stock[2]] : null
    const e = elbowWay(shape, shoulder, w, len(sub(elbow, shoulder)), len(sub(wrist, elbow)), pole, bar, fit.elbows, 1, ease)
    solveTwoBone(asset, wm, localR, rig.armR!, w[0], w[1], w[2], e[0], e[1], e[2], taken, WANT)
  }
  at = inReach(at, stowed > 0 || tipped > 0)
  toGrip(hold, quickly)
  shut(inst, rightHand, hand.fingers, taken)

  // The left as far along the fore-end as the arm gets.
  const weight = both + (1 - both) * handed * taken
  const otherHand = (elbows: [number, number, number], shuts: boolean): void => {
    let awayBy = 0
    if (weight > 0) {
      let to: V3 = [0, 0, 0], turn: V3[] = [], fingers: Vec = [0, 0, 0], pole: Vec = LEFT_ELBOW
      if (both > 0) {
        const g = spec.left!
        let t = 0
        if (len(sub(wristL(1, at), SL)) <= reachL) t = 1
        else if (len(sub(wristL(0, at), SL)) < reachL) { let a = 0, b = 1; for (let k = 0; k < 12; k++) { t = (a + b) / 2; if (len(sub(wristL(t, at), SL)) <= reachL) a = t; else b = t } t = a }
        // (Where that puts the arm in the face or the chest, the hand comes back along it.)
        let back = 0
        for (let k = 0, least = Infinity; k <= 4; k++) { elbowWay(shape, SL, wristL(t * (1 - k / 4), at), l1, l2, LEFT_ELBOW, null, [0, 0, 0], 0, 1); if (crowded < least - 0.02) { least = crowded; back = k / 4 } if (least < 0.03) break }
        elbows[2] += (back - elbows[2]) * ease
        to = wristL(t * (1 - elbows[2]), at); turn = handAxes(way(axes, g.along), way(axes, g.palm)); fingers = g.fingers
      }
      if (handed > 0) {
        const r = reachesFor(hold.reload, spec.mag!, axes, at, bone(inst, rig.hips), leftHand), own = handAxes(axisOf(inst, rig.armL![2], leftHand.along), axisOf(inst, rig.armL![2], leftHand.palm))
        // From where it is without one, in the clip or on the fore-end, round before the body and not through it.
        awayBy = r.away
        to = add(mix(mix(HL, to, both), r.to, handed), [-0.5, 0, -1.2], Math.sin(Math.PI * handed) * (1 - both))
        turn = blendAxes(both > 0 ? blendAxes(own, turn, both) : own, r.turn, handed); fingers = mix(both > 0 ? fingers : r.fingers, r.fingers, handed * taken / weight)
        pole = mix(mix(unit(sub(EL, SL)), LEFT_ELBOW, Math.max(both, handed)), [-0.9, -0.2, 0.9], r.away * handed)
        for (let k = 0; k < 2; k++) {
          const d = Math.min(len(sub(to, SL)), l1 + l2 - 1e-3), c = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
          const E = add(add(SL, unit(sub(to, SL)), l1 * c), elbowWay(shape, SL, to, l1, l2, pole, null, [0, 0, 0], 0, 1), l1 * Math.sqrt(1 - c * c))
          to = add(to, pushed(shape, [...forearm(E, to), [add(to, turn[0], 0.9), 0.4, 1], [add(to, turn[0], 1.6), 0.32, 1]], 'arm', -1))
        }
      }
      const whole = handed > 0 ? 1 : weight
      const e = elbowWay(shape, SL, to, l1, l2, pole, null, elbows, 0, handed > 0 ? 1 - (1 - ease) ** 3 : ease)
      turnOnto(leftHand.along, leftHand.palm, turn[0], turn[1], WANT)
      blendHand(inst, rig.armL![2], whole)
      solveTwoBone(asset, wm, localR, rig.armL!, to[0], to[1], to[2], e[0], e[1], e[2], whole, WANT)
      if (shuts) shut(inst, leftHand, fingers, weight)
    }
    forwardKinematics(asset, localT, localR, localS, wm)
    if (handed > 0) clearArm(inst, shape, false, kept * Math.max(1 - smooth((handed - 0.6) / 0.4), awayBy))
    else if (weight < 1) clearArm(inst, shape, false, kept)
  }
  otherHand(hold.elbows, true)

  tell(hold.frame)
  if (swing) swing()
  else { copyFit(hold, hold.swungFit); copyFit(hold, hold.stillFit) }
  hold.on = true
  // (What is drawn is posed by now: the turns go back to what the clips say.)
  if (hold.bends) eachBent(asset, (node, o) => { for (let k = 0; k < 4; k++) { hold.bent[o + 4 + k] = localR[node * 4 + k]; localR[node * 4 + k] = hold.bent[o + k] } })
}

/** Where the other wrist is in a reload that has come to `p`, how its hand is turned (`handAxes`) and shut, and how far it is at the hip. */
function reachesFor(p: number, mag: NonNullable<Hold['mag']>, axes: readonly Vec[], at: Vec, hips: Vec, hand: HandRig): { to: V3; turn: V3[]; fingers: Vec; away: number } {
  const wrist = (palm: Vec, t: readonly Vec[]): V3 => add(add(palm, t[0], -0.62 * hand.long), t[1], -0.2)
  const [, , draws, out, there, till, before, puts] = HAND, on = handAxes(way(axes, mag.hand.along), way(axes, mag.hand.palm)), off = handAxes([AT_POUCH.along[0], AT_POUCH.along[1], AT_POUCH.along[2]], AT_POUCH.palm)
  // (Out of the gun the way the magazine comes, a hand's breadth, then round to the hip.)
  const drawn = Math.min(smooth((p - draws) / (out - draws)), 1 - smooth((p - before) / (puts - before))), away = Math.min(smooth((p - out) / (there - out)), 1 - smooth((p - till) / (before - till)))
  const near = wrist(add(place(axes, at, mag.at), unit(way(axes, mag.out)), 0.9 * drawn), on), far = wrist(add(hips, [POUCH[0], POUCH[1], -POUCH[2]]), off), round = Math.sin(Math.PI * away)
  return { to: add(mix(near, far, away), [-0.7, 0, -0.5], round), turn: blendAxes(on, off, away), fingers: mix(mag.hand.fingers, AT_POUCH.fingers, away), away }
}
/** A direction of a joint's own, in the model. */
function axisOf(inst: CharacterAnimInstance, node: number, v: Vec): V3 {
  const w = inst.worldMats, o = node * 16
  return unit([0, 1, 2].map((k) => w[o + k] * v[0] + w[o + 4 + k] * v[1] + w[o + 8 + k] * v[2]) as V3)
}
/** `WANT`, as far from the turn a hand has as `weight` says. */
function blendHand(inst: CharacterAnimInstance, node: number, weight: number): void {
  if (weight >= 1) return
  quatFromMat(inst.worldMats, node * 16, Q0, 0)
  const same = Q0[0] * WANT[0] + Q0[1] * WANT[1] + Q0[2] * WANT[2] + Q0[3] * WANT[3] < 0 ? -1 : 1
  let l = 0
  for (let k = 0; k < 4; k++) { WANT[k] = Q0[k] * (1 - weight) + same * WANT[k] * weight; l += WANT[k] ** 2 }
  l = Math.sqrt(l) || 1
  for (let k = 0; k < 4; k++) WANT[k] /= l
}
const AXES = new Float64Array(16)
function blendAxes(a: readonly Vec[], b: readonly Vec[], t: number): V3[] {
  if (t <= 0) return a.map((v) => [v[0], v[1], v[2]])
  if (t >= 1) return b.map((v) => [v[0], v[1], v[2]])
  const turn = (v: readonly Vec[], out: Float64Array) => { for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) AXES[c * 4 + r] = v[c][r]; quatFromMat(AXES, 0, out, 0) }
  turn(a, Q0); turn(b, Q1)
  const same = Q0[0] * Q1[0] + Q0[1] * Q1[1] + Q0[2] * Q1[2] + Q0[3] * Q1[3] < 0 ? -1 : 1, q = [0, 1, 2, 3].map((k) => Q0[k] * (1 - t) + same * Q1[k] * t), l = Math.hypot(...q) || 1, [x, y, z, w] = q.map((v) => v / l)
  return [[1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)], [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)], [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)]]
}

/** How much of its length an arm is put out to at most to get clear, unless the clip has it straighter: past that it swings about the shoulder. */
const REACHES = 0.92
/** Keeps an arm that swings with the gait out of the trunk and the thighs: the wrist goes out by as much as it is in. `bare`: with nothing in either hand nor on the back (`INNER`, `REACHES`). */
function clearArm(inst: CharacterAnimInstance, shape: Shape, right: boolean, weight: number, bare = false): void {
  const { asset, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset), arm = right ? rig.armR : rig.armL, hand = handsOf(asset)[right ? 1 : 0]
  if (!arm || !hand) return
  let reach = Infinity
  for (let pass = 0; pass < (weight < 1 ? 1 : 3); pass++) {
    const S = bone(inst, arm[0]), E = bone(inst, arm[1]), W = bone(inst, arm[2]), K = add(W, axisOf(inst, arm[2], hand.along), 0.9)
    const by = pushed(shape, [...forearm(E, W), [K, 0.36, 1], [bone(inst, hand.fingers[2]), 0.3, 1], [add(K, axisOf(inst, hand.fingers[1], [0, 1, 0]), 0.9), 0.24, 1], [bone(inst, hand.thumb[hand.thumb.length - 1]), 0.3, 1]], bare ? 'bare' : 'arm', right ? 1 : -1)
    if (len(by) < 0.01) return
    const pole = add(sub(E, S), by, 0.6 * weight)
    if (bare && !pass) reach = Math.max(len(sub(W, S)), REACHES * (len(sub(E, S)) + len(sub(W, E))))
    let to = add(W, by, weight)
    const far = len(sub(to, S))
    if (far > reach) to = mix(S, to, reach / far)
    solveTwoBone(asset, wm, localR, arm, to[0], to[1], to[2], pole[0], pole[1], pole[2], 1)
    forwardKinematics(asset, localT, localR, localS, wm)
  }
}
