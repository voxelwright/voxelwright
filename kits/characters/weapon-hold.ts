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
import { forwardKinematics, limbRigFor, quatFromMat, qaxis, qmul, solveTwoBone } from './character-ik.ts'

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
/** Round a hilt, whose length runs through the fist. */
const HILT: Hand = { along: [0, 0, 1], palm: [-1, 0, 0], fingers: [0.95, 1.3, 0.8] }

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
  /** Which way it points when it is lowered, and where its butt is then, from the shoulder joint along the chest (right, up, ahead). */
  readonly low?: { readonly way: Vec; readonly from: Vec }
  /** It lies on the shoulder and not in it, aimed and carried. */
  readonly over?: boolean
  /** Its far ends, which are kept out of the body: the muzzle and what is behind it first, then the bottom of the grip or the magazine, and the back. */
  readonly ends: readonly Vec[]
  /** What of it is behind the grip, over the forearm: from, to, and half as thick as it is. */
  readonly stock?: Bar
}
/** A long gun lowered: down and across, clear of the knees; a longer one more across, for the other arm to get to its fore-end. One on the shoulder: ahead. */
const LOW = { way: [-0.35, -0.6, -0.72], from: [-1, -0.4, 1.35] } as const, LONG = { way: [-0.5, -0.45, -0.74], from: [-1, -0.45, 1.25] } as const, OVER = { way: [0, 0.1, -0.995], from: [-0.35, 1.17, 0.6] } as const
const AK: Hold = { grip: [0, 0.05, 0.12], thick: 0.16, right: BESIDE, fore: [[0, -2.55, -0.56], [0, -3.9, -0.6]], left: UNDER, butt: [0, 2.98, -0.45], low: LOW, ends: [[0, 2.95, -0.9], [0, 2.95, 0.05], [0, -2.3, 1.3], [0, 0.3, 0.6]], stock: [[0, 0.9, -0.45], [0, 2.9, -0.4], 0.25] }
/** By tool (`WeaponToolName`). */
const HOLDS: Readonly<Record<string, Hold>> = {
  sixSeven: { grip: [0, 0.2, 0.05], thick: 0.16, fore: [[-0.2, -0.05, 0.1], [-0.2, -0.05, 0.1]], left: ROUND, ends: [[0, -1.9, -0.7], [0, -0.9, -0.65], [0, 0.1, -0.75], [0, 0.45, 0.5], [0, -0.35, 0.45]] },
  deagle: { grip: [0, 0.1, 0.05], thick: 0.18, fore: [[-0.22, -0.1, 0.1], [-0.22, -0.1, 0.1]], left: ROUND, ends: [[0, -2.4, -0.75], [0, -1.2, -0.7], [0, 0, -0.75], [0, 0.35, 0.5], [0, -0.35, 0.45]] },
  mac10: { grip: [0, -0.15, 0.05], thick: 0.2, ends: [[0, -2.3, -0.75], [0, -1.2, -0.7], [0, 0.3, -0.8], [0, -0.3, 1.5], [0, -0.2, 0.9], [0, 2.75, -0.4], [0, 2.7, -1.3], [0, 1.6, -0.45], [0, 2.2, -0.4], [0, -1.1, -0.2]], stock: [[0, 0.9, -0.45], [0, 2.8, -0.35], 0.2] },
  ak47: AK, rifle: AK,
  awp: { grip: [0, 0.3, 0.08], thick: 0.18, right: BESIDE, fore: [[0, -1.75, -0.2], [0, -4.2, -0.42]], left: UNDER, butt: [0, 3.55, -0.3], low: LONG, ends: [[0, 3.55, -0.85], [0, 3.55, 0.45], [0, 0.4, 0.55], [0, 0.7, -1.4]], stock: [[0, 1.4, -0.2], [0, 3.4, -0.2], 0.35] },
  rocket: { grip: [0, -0.2, 0.05], thick: 0.16, right: BESIDE, fore: [[0, -1.1, -0.82], [0, -2.2, -0.82]], left: UNDER, butt: [0, 2.0, -0.74], low: OVER, over: true, ends: [[0, -0.8, -1.05], [0, -0.2, -1.05], [0, 0.4, -1.1], [0, 1, -1.05], [0, 1.7, -1.05], [0, 2.4, -1.05]], stock: [[0, 0, -1.05], [0, 4, -1.05], 0.3] },
  laser: { grip: [0, 0.12, -0.2], thick: 0.2, fore: [[0, -3.35, 0.25], [0, -3.35, 0.25]], left: FRONT, butt: [0, 2.2, -0.9], low: LOW, ends: [[0, 0.5, 0.2], [0, -0.3, 0.9], [0, 0.1, -1.9], [0, -0.8, -2]] },
  saber: { grip: [0, 0, 0], thick: 0.24, ends: [[0, -1.45, 0], [0, 1.45, 0]] },
}

/** Where a butt stands from the shoulder joint, along the chest (right, up, ahead): aimed. On the shoulder: a tube's underside. */
const POCKET = { aimed: [-1.0, 0.3, 0.95] as Vec, over: [-0.35, 1.17, 0.6] as Vec }, LIFTS = 1
/** Which way a hilt lies in a hand that hangs or swings, as near as the forearm lets it. */
const HANGS: Vec = [0.12, 0.3, -0.95]
/** How long it takes to come up (seconds), at a shot, and to go down; a long gun goes down as fast as the shoulders turn back from it. For the hands to take hold after a draw, and for the arms to be its own after a fall or a climb. */
const RAISES = 0.14, SNAPS = 0.05, LOWERS = 0.3, LONG_LOWERS = 0.13, TAKES = 0.16, FREES = 0.35
/** How far a shot throws the wrist as the pose has it (cells), before it is held back. */
const THROWN = 1.1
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
interface Shape { readonly tubes: readonly Tube[] }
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
  const shape = { tubes }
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
/** An arm is kept out of the pack too; what lies on a shoulder only out of the head. */
type Kept = 'arm' | 'held' | 'over'
/** The way out that `deepIn` found. */
let outX = 0, outY = 0, outZ = 0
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
    const x = dx * t.e1[0] + dy * t.e1[1] + dz * t.e1[2], y = dx * t.e2[0] + dy * t.e2[1] + dz * t.e2[2], out = Math.sqrt(x * x + y * y), scale = Math.sqrt(NOW[o] * NOW[o] + NOW[o + 1] * NOW[o + 1] + NOW[o + 2] * NOW[o + 2])
    if (out < 1e-6 || (t.wide - out) * scale + r <= most) continue
    const R = t.rings, rows = R.length / AROUND, row = Math.max(0, Math.min(rows - 1.001, h / t.step)), k = Math.floor(row), f = row - k, turn = (Math.atan2(y, x) / (2 * Math.PI) + 1) * AROUND % AROUND
    const a = Math.floor(turn) % AROUND, g = turn - Math.floor(turn), b = (a + 1) % AROUND, lo = k * AROUND, hi = Math.min(rows - 1, k + 1) * AROUND
    const ring = (R[lo + a] * (1 - g) + R[lo + b] * g) * (1 - f) + (R[hi + a] * (1 - g) + R[hi + b] * g) * f
    // (A part goes on half a cell past its joints and is rounded off after that, so nothing is let go of from one frame to the next.)
    const past = Math.max(0, over - t.step), deep = (ring > out ? (ring - out) * Math.max(0, 1 - over / t.step) - past : -Math.sqrt((ring - out) ** 2 + past * past)) * scale + r
    if (deep <= most) continue
    most = deep
    const ex = (t.e1[0] * x + t.e2[0] * y) / out, ey = (t.e1[1] * x + t.e2[1] * y) / out, ez = (t.e1[2] * x + t.e2[2] * y) / out
    outX = (NOW[o] * ex + NOW[o + 3] * ey + NOW[o + 6] * ez) / scale; outY = (NOW[o + 1] * ex + NOW[o + 4] * ey + NOW[o + 7] * ez) / scale; outZ = (NOW[o + 2] * ex + NOW[o + 5] * ey + NOW[o + 8] * ez) / scale
  }
  if (pack && what === 'arm') {
    // Out of the pack to the side, by as much more as the ball is further behind its front.
    const [right, up, back, from] = pack, dx = px - from[0], dy = py - from[1], dz = pz - from[2], x = dx * right[0] + dy * right[1] + dz * right[2], y = dx * up[0] + dy * up[1] + dz * up[2], z = dx * back[0] + dy * back[1] + dz * back[2]
    const share = Math.min(1, (z + r - PACK.from) / 0.6, (PACK.to + r - z) / 0.6, (y + r - PACK.low) / 0.6, (PACK.high + r - y) / 0.6), deep = share > 0 ? (PACK.wide + r - Math.abs(x)) * share : 0
    if (deep > most) { const side = Math.sign(x) || 1; most = deep; outX = right[0] * side; outY = right[1] * side; outZ = right[2] * side }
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
  // (Out of the way twice as fast as back: at the first step of a sprint the elbow was late, and in the ribs.)
  turned[k] += (best - turned[k]) * (Math.abs(best) > Math.abs(turned[k]) ? 1 - (1 - ease) ** 2 : ease)
  return at(turned[k])
}
/** How far the last arm looked at has to be in something, at best (`elbowWay`). */
let crowded = 0
/** What a hand's breadth into what is held counts, beside one into the body. */
const BARS = 0.25
const ARM_BALLS = [[0.1, 0.58], [0.4, 0.52], [0.7, 0.48]] as const
/** A forearm and its wrist as balls, the elbow lagging behind the hand. */
const forearm = (E: Vec, W: Vec): [Vec, number, number][] => [[mix(E, W, 0.05), 0.64, 0.55], [mix(E, W, 0.5), 0.52, 0.75], [W, 0.42, 1]]
/** How far a set of balls that move as one has to go to be clear of the body: `[place, radius, share]`, a share of the way for one that lags. `side`: an arm's own, 1 its right: it is never sent across the body. */
function pushed(shape: Shape, balls: readonly (readonly [Vec, number, number])[], what: Kept = 'arm', side = 0): V3 {
  let by: V3 = [0, 0, 0]
  for (let pass = 0; pass < 8; pass++) {
    let most = 0.01, next: V3 | null = null
    for (const [at, r, share] of balls) {
      const l = deepIn(shape, add(at, by, share), r, what)
      if (l > most) { most = l; next = [(side ? side * Math.abs(outX) : outX) * l, outY * l, outZ * l] }
    }
    if (!next) break
    by = add(by, next)
  }
  return by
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
}
export const createWeaponHold = (): WeaponHold => ({ taken: 0, raised: 0, freed: 0, frame: new Float64Array(12), on: false, way: [0, 0, -1], rests: [0, 0, 0], resting: false, elbows: [0, 0, 0], tip: 0 })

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

const bone = (inst: CharacterAnimInstance, node: number): V3 => [inst.worldMats[node * 16 + 12], inst.worldMats[node * 16 + 13], inst.worldMats[node * 16 + 14]]
const axis = (inst: CharacterAnimInstance, node: number, c: number, sign = 1): V3 => unit([0, 1, 2].map((k) => sign * inst.worldMats[node * 16 + c * 4 + k]) as V3)

/** The held frame in the world, for the frames between two poses and for the last word on a new one. */
export function placeHeld(inst: CharacterAnimInstance, p: Person, anchor: readonly number[]): boolean {
  const h = p.handR, { hold, model: m } = inst, f = hold.frame
  if (!hold.on || !h || h.length < 12) return false
  const s = Math.hypot(m[0], m[1], m[2]) || 1
  for (let c = 0; c < 4; c++) for (let k = 0; k < 3; k++) h[c * 3 + k] = (m[k] * f[c * 3] + m[4 + k] * f[c * 3 + 1] + m[8 + k] * f[c * 3 + 2]) / (c < 3 ? s : 1) + (c === 3 ? m[12 + k] + anchor[k] : 0)
  return true
}

const AIMED = new Float64Array(12), Q0 = new Float64Array(4), Q1 = new Float64Array(4)
/**
 * Fits the arms to what is held, after the pose is blended and before it is drawn. `p.handR` is the frame the clip would
 * give it (world); it is put where the weapon is drawn. Without a weapon the arms are only kept out of the body.
 */
export function holdWeapon(inst: CharacterAnimInstance, p: Person, anchor: readonly number[], dt: number, snap: boolean): void {
  const { asset, hold, model: m, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset), h = p.handR, wa = p.weaponAnim
  const tool = wa?.tool, spec = tool ? HOLDS[tool] : undefined, [leftHand, rightHand] = handsOf(asset)
  hold.on = false
  if (!(p.own || p.avatar) || !free(p) || !rig.armL || !rig.armR || asset.bones.chest < 0) { hold.taken = 0; hold.raised = 0; hold.freed = 0; hold.resting = false; return }
  hold.freed = snap ? 1 : Math.min(1, hold.freed + dt / FREES)
  const kept = smooth(hold.freed)
  const shape = shapeOf(asset)
  standShape(inst, shape)
  pack = p.packed ? [axis(inst, asset.bones.chest, 0, -1), axis(inst, asset.bones.chest, 1), axis(inst, asset.bones.chest, 2, -1), bone(inst, asset.bones.chest)] : null
  const holds = !!spec && !!h && !!rightHand && !!leftHand && !wa?.transition
  hold.taken = snap ? +holds : Math.max(0, Math.min(1, hold.taken + (holds ? dt : -dt) / TAKES))
  if (!spec || !h || !rightHand || !leftHand || hold.taken <= 0) { hold.raised = 0; hold.resting = false; clearArm(inst, shape, false, kept); clearArm(inst, shape, true, kept); return }
  const taken = smooth(hold.taken), fired = wa!.fireAge >= 0 && wa!.fireAge < 0.75, up = wa!.ads || !!p.move?.aim || fired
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

  const shoulder = bone(inst, rig.armR[0]), wrist = bone(inst, rig.armR[2]), elbow = bone(inst, rig.armR[1]), chest = asset.bones.chest
  const right = axis(inst, chest, 0, -1), high = axis(inst, chest, 1), ahead = axis(inst, chest, 2), fromChest = (v: Vec): V3 => add(add(add([0, 0, 0], right, v[0]), high, v[1]), ahead, v[2])
  // What a shot throws the wrist by, from where it rests: as the pose has it for the first hand's breadth, and less and less of what is over that. (Quick shots with one hand threw it over the head.)
  const from = sub(wrist, shoulder)
  if (hold.raised >= 1 && !(wa!.fireAge < 0.75)) { for (let k = 0; k < 3; k++) hold.rests[k] = hold.resting ? hold.rests[k] + (from[k] - hold.rests[k]) * Math.min(1, dt * 6) : from[k]; hold.resting = true } else if (!up) hold.resting = false
  const thrown = hold.resting && fired ? sub(from, hold.rests) : [0, 0, 0] as V3, far = len(thrown)
  const most = spec.butt ? 1.6 : 2
  if (far > THROWN) for (let k = 0; k < 3; k++) thrown[k] *= (most - (most - THROWN) * Math.exp((THROWN - far) / (most - THROWN))) / far

  let axes: V3[], at: V3, hand = spec.right ?? FIST
  const pole: V3 = sub(elbow, shoulder)
  /** Where the wrist is for the fist to be shut round the handle, from the handle's middle. */
  const wristFrom = (a: readonly Vec[], g: Hand): V3 => { const f = way(a, g.along), n = way(a, g.palm); return add(add([0, 0, 0], unit(f), -0.72 * rightHand.long), unit(n), -(spec.thick + 0.16)) }
  // The other hand goes to the fore-end, or round the first on an aimed pistol; else it is its own.
  const both = spec.fore && spec.left ? taken * (spec.left === ROUND ? raised : 1) : 0
  const SL = bone(inst, rig.armL[0]), EL = bone(inst, rig.armL[1]), HL = bone(inst, rig.armL[2]), l1 = len(sub(EL, SL)), l2 = len(sub(HL, EL)), reachL = (l1 + l2) * REACH, reachR = (len(sub(elbow, shoulder)) + len(sub(wrist, elbow))) * REACH
  /** Where the other wrist is, `t` along the fore-end of a weapon at `o`. */
  const wristL = (t: number, o: Vec): V3 => { const g = spec.left!; return add(add(place(axes, o, mix(spec.fore![0], spec.fore![1], t)), unit(way(axes, g.along)), -0.62 * leftHand.long), unit(way(axes, g.palm)), -0.2) }
  /** The weapon's place, or as near to it as the arms reach. */
  const inReach = (o: V3): V3 => {
    if (both > 0) { const d = sub(wristL(0, o), SL), over = len(d) - reachL; if (over > 0) o = add(o, unit(d), -over * both) }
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
    axes = blendAxes(pointing(unit(spec.low.way)), pointing(hold.way), raised)
    // (One that lies on the shoulder and points up has its back end down behind it: it is lifted by that.)
    const pocket = add(shoulder, fromChest(spec.over ? [POCKET.over[0], POCKET.over[1] + LIFTS * Math.max(0, -axes[1][1]), POCKET.over[2]] : mix(spec.low.from, POCKET.aimed, raised)))
    at = add(add(pocket, way(axes, spec.butt), -1), thrown, raised)
    // What of it is in the body goes out of it, and it stays as near as both hands reach.
    const thick = spec.over ? 0.36 : 0.26, inIt = (o: Vec): number => Math.max(...spec.ends.map((e) => deepIn(shape, place(axes, o, e), thick, 'over')))
    for (let k = 0; k < 3; k++) {
      if (!spec.over) at = inReach(add(at, pushed(shape, spec.ends.map((e) => [place(axes, at, e), thick, 1] as const), 'held')))
      else if (inIt(at) > 0.02) {
        // (A tube goes to the side of the head, no further than it must, and stays on the shoulder.)
        let a = 0, b = 1.6
        for (let i = 0; i < 7; i++) { const m = (a + b) / 2; if (inIt([at[0] + m, at[1], at[2]]) > 0.02) a = m; else b = m }
        at = inReach([at[0] + b, at[1], at[2]])
      }
    }
    pole[0] = 0.75; pole[1] = -0.8; pole[2] = 0.3
  } else {
    // In one fist: where the clip has the wrist, turned about the shoulders as far as the aim goes up or down.
    const held = far > THROWN ? add(add(shoulder, hold.rests), thrown) : wrist
    const aimedAxes = pointing(hold.way)
    axes = blendAxes(clip, aimedAxes, raised)
    const pitch = Math.asin(Math.max(-1, Math.min(1, hold.way[1]))) * raised, mid = mix(shoulder, bone(inst, rig.armL[0]), 0.5), d = sub(held, mid), c = Math.cos(pitch), t = Math.sin(pitch)
    const turned: V3 = add(mid, [d[0], d[1] * c - d[2] * t, d[2] * c + d[1] * t])
    // Over a bent knee the barrel comes up until it is clear of it, felt for all along the barrel and a little before it is
    // there, and goes down again over a third of a second: with the knee gone by it fell from level to straight down in a frame.
    const [tip0, tip1] = spec.ends, tips = [0, 0.25, 0.5, 0.75, 1].map((f) => mix(tip0, tip1, f))
    const inKnee = (k: number): number => { const a = tipped(k), o = sub(turned, wristFrom(a, FIST)); return Math.max(...tips.map((q) => deepIn(shape, place(a, o, q), 0.5))) }
    const level = axes, tipped = (k: number): V3[] => { const w = add([0, 0, 0], level[1], -1), low = Math.asin(Math.max(0, Math.min(1, -w[1]))), flat = Math.max(1e-6, Math.hypot(w[0], w[2])), c = Math.cos(low * (1 - k)) / flat; return low > 0 ? pointing([w[0] * c, -Math.sin(low * (1 - k)), w[2] * c]) : level }
    let tip = 0
    if (raised < 1 && inKnee(0) > 0.02) { tip = 0.1; while (tip < 1 && inKnee(tip) > 0.02) tip += 0.1; let a = tip - 0.1; for (let i = 0; i < 5; i++) { const m = (a + tip) / 2; if (inKnee(m) > 0.02) a = m; else tip = m } }
    hold.tip = snap || raised >= 1 ? tip : Math.max(Math.min(tip, hold.tip + dt * 7), hold.tip - dt * 3)
    if (hold.tip > 0) axes = blendAxes(tipped(Math.min(1, hold.tip)), aimedAxes, raised)
    at = sub(turned, wristFrom(axes, FIST))
    const e = add(elbow, sub(turned, wrist), 0.5)
    const by = pushed(shape, [...forearm(e, turned), [add(turned, way(axes, FIST.along), 0.9), 0.32, 1], ...spec.ends.map((q) => [place(axes, at, q), 0.36, 1] as const)], 'arm', 1)
    at = add(at, by)
    for (let k = 0; k < 3; k++) pole[k] = e[k] - shoulder[k] + 0.6 * by[k]
  }

  // The right arm to the grip.
  at = inReach(at)
  const w1 = add(place(axes, at, spec.grip), wristFrom(axes, hand))
  turnOnto(rightHand.along, rightHand.palm, way(axes, hand.along), way(axes, hand.palm), WANT)
  blendHand(inst, rig.armR[2], taken)
  const bar: Bar | null = spec.stock ? [place(axes, at, spec.stock[0]), place(axes, at, spec.stock[1]), spec.stock[2]] : null
  const e = elbowWay(shape, shoulder, w1, len(sub(elbow, shoulder)), len(sub(wrist, elbow)), pole, bar, hold.elbows, 1, ease)
  solveTwoBone(asset, wm, localR, rig.armR, w1[0], w1[1], w1[2], e[0], e[1], e[2], taken, WANT)
  shut(inst, rightHand, hand.fingers, taken)

  // The left as far along the fore-end as the arm gets.
  if (both > 0) {
    const g = spec.left!, f = unit(way(axes, g.along)), n = unit(way(axes, g.palm))
    let t = 0
    if (len(sub(wristL(1, at), SL)) <= reachL) t = 1
    else if (len(sub(wristL(0, at), SL)) < reachL) { let a = 0, b = 1; for (let k = 0; k < 12; k++) { t = (a + b) / 2; if (len(sub(wristL(t, at), SL)) <= reachL) a = t; else b = t } t = a }
    // (Where that puts the arm in the face or the chest, the hand comes back along it.)
    let back = 0
    for (let k = 0, least = Infinity; k <= 4; k++) { elbowWay(shape, SL, wristL(t * (1 - k / 4), at), l1, l2, LEFT_ELBOW, null, [0, 0, 0], 0, 1); if (crowded < least - 0.02) { least = crowded; back = k / 4 } if (least < 0.03) break }
    hold.elbows[2] += (back - hold.elbows[2]) * ease
    const to = wristL(t * (1 - hold.elbows[2]), at), e = elbowWay(shape, SL, to, l1, l2, LEFT_ELBOW, null, hold.elbows, 0, ease)
    turnOnto(leftHand.along, leftHand.palm, f, n, WANT)
    blendHand(inst, rig.armL[2], both)
    solveTwoBone(asset, wm, localR, rig.armL, to[0], to[1], to[2], e[0], e[1], e[2], both, WANT)
    shut(inst, leftHand, g.fingers, both)
  }
  forwardKinematics(asset, localT, localR, localS, wm)
  if (both < 1) clearArm(inst, shape, false, kept)

  // What is drawn: from the clip's frame to this one as the hands take hold.
  const f = hold.frame, all = blendAxes(clip, axes, taken), here = mix(clipAt, at, taken)
  for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) f[c * 3 + k] = all[c][k]
  f[9] = here[0]; f[10] = here[1]; f[11] = here[2]
  hold.on = true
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

/** Keeps an arm that swings with the gait out of the trunk and the thighs: the wrist goes out by as much as it is in. */
function clearArm(inst: CharacterAnimInstance, shape: Shape, right: boolean, weight: number): void {
  const { asset, worldMats: wm, localT, localR, localS } = inst, rig = limbRigFor(asset), arm = right ? rig.armR : rig.armL, hand = handsOf(asset)[right ? 1 : 0]
  if (!arm || !hand) return
  for (let pass = 0; pass < (weight < 1 ? 1 : 3); pass++) {
    const S = bone(inst, arm[0]), E = bone(inst, arm[1]), W = bone(inst, arm[2]), K = add(W, axisOf(inst, arm[2], hand.along), 0.9)
    const by = pushed(shape, [...forearm(E, W), [K, 0.36, 1], [bone(inst, hand.fingers[2]), 0.3, 1], [add(K, axisOf(inst, hand.fingers[1], [0, 1, 0]), 0.9), 0.24, 1], [bone(inst, hand.thumb[hand.thumb.length - 1]), 0.3, 1]], 'arm', right ? 1 : -1)
    if (len(by) < 0.01) return
    const to = add(W, by, weight), pole = add(sub(E, S), by, 0.6 * weight)
    solveTwoBone(asset, wm, localR, arm, to[0], to[1], to[2], pole[0], pole[1], pole[2], 1)
    forwardKinematics(asset, localT, localR, localS, wm)
  }
}
