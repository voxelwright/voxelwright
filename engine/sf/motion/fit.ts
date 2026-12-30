// Fits one raw take (30-joint SOMA skeleton, metres, facing +Z) on the Style C rig: turns the bones, scales the path to
// the shorter legs, then plants the shoes so the tread that carries does not slide.
import { inflateRawSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { loadRig, treads, skin, pose, mul, turn, act, add, sub, scale, dot, cross, len, unit, aboutY, fromQuat, toQuat, slerp, between } from './rig.ts'
import type { Posed, Quat, Rig, Rot, Vec } from './rig.ts'
import type { Vec3 } from '../shapes.ts'

/** A frame of a raw take: the world rotation of the 30 joints of `SOMA`, the hips' place, and four contacts from 0 to 1 (`Contacts`). */
export interface TakeFrame { rot: Rot[]; hip: Vec; down: number[] }
/** A frame on the rig: local rotations in the pack's joint order, the hips in the root's frame, and the root (x, z, heading). */
export interface FittedFrame { root: Vec; hip: Vec; local: Quat[]; contacts: Contacts }
/** Left heel, left ball, right heel, right ball: 0 where it does not carry. */
export type Contacts = number[]
/** How many times as fast a take is played: one number, or points of the source's speed (m/s) and the rate there. */
export type Rate = number | [speed: number, rate: number][]

/** A leg's joints, and the lengths of its two bones in metres. */
interface Leg { up: number; shin: number; foot: number; toe: number; thigh: number; calf: number }
/** What every fit needs of the rig and the source's skeleton. Lists go by the rig's joints. */
interface Fitter {
  rig: Rig
  /** What takes a joint's rest pose to the source's. */
  base: Rot[]
  /** The source's joint (an index into `SOMA`), -1 for a finger, which the source does not have. */
  from: number[]
  /** Local rotations of the fingers, null for the other joints. */
  fingers: (Rot | null)[]
  /** Vertices of the left and the right tread. */
  tread: number[][]
  /** Left, then right. */
  legs: Leg[]
  /** How high the ankles stand at rest. */
  ankle: number
  /** The rig's leg to the source's. */
  k: number
}
/** A frame between the source and the rig, turned and moved in place by the steps of `fit`. `rot` is null for the fingers alone: an arm, a leg and the hips always have one. */
interface WorldFrame { rot: (Rot | null)[]; hip: Vec; down: number[] }
type Chain = (w: WorldFrame) => Posed
/** How far a foot drifts while it carries: along x and z now, and the most it was. Metres. */
interface Slide { foot: number; at: number[]; most: number }

export const FPS = 30
export const SOMA = ['Hips', 'Spine1', 'Spine2', 'Chest', 'Neck1', 'Neck2', 'Head', 'Jaw', 'LeftEye', 'RightEye', 'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftHandThumbEnd', 'LeftHandMiddleEnd', 'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightHandThumbEnd', 'RightHandMiddleEnd', 'LeftLeg', 'LeftShin', 'LeftFoot', 'LeftToeBase', 'RightLeg', 'RightShin', 'RightFoot', 'RightToeBase']
// The same joints in the generator's 77-joint output.
const IN77 = [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 18, 28, 39, 40, 41, 42, 46, 56, 67, 68, 69, 70, 72, 73, 74, 75]
const S = Object.fromEntries(SOMA.map((n, i) => [n, i]))
const FROM: Record<string, string> = { Hips: 'Hips', Spine: 'Spine1', Spine1: 'Spine2', Spine2: 'Chest', Neck: 'Neck1', Head: 'Head' }
for (const s of ['Left', 'Right']) Object.assign(FROM, { [s + 'Shoulder']: s + 'Shoulder', [s + 'Arm']: s + 'Arm', [s + 'ForeArm']: s + 'ForeArm', [s + 'Hand']: s + 'Hand', [s + 'UpLeg']: s + 'Leg', [s + 'Leg']: s + 'Shin', [s + 'Foot']: s + 'Foot', [s + 'ToeBase']: s + 'ToeBase' })
/** Rest directions of the source's bones (a T pose facing +Z), turned to face -Z. */
const REST: Partial<Record<string, Vec3>> = { LeftArm: [-1, 0, 0], LeftForeArm: [-1, 0, 0], RightArm: [1, 0, 0], RightForeArm: [1, 0, 0], LeftUpLeg: [0, -0.433, 0.008], LeftLeg: [0, -0.421, 0.035], RightUpLeg: [0, -0.433, 0.008], RightLeg: [0, -0.421, 0.035] }
const CHILD: Record<string, string> = { LeftArm: 'LeftForeArm', LeftForeArm: 'LeftHand', RightArm: 'RightForeArm', RightForeArm: 'RightHand', LeftUpLeg: 'LeftLeg', LeftLeg: 'LeftFoot', RightUpLeg: 'RightLeg', RightLeg: 'RightFoot', LeftFoot: 'LeftToeBase', RightFoot: 'RightToeBase' }
const SOURCE_LEG = 0.433 + 0.422

/** Arrays of a numpy archive as { shape, data }. The head of every array in one names its shape and its type. */
export function readNpz(file: string) {
  const b = readFileSync(file), out: Record<string, { shape: number[]; data: Float32Array<ArrayBuffer> }> = {}
  let e = b.length - 22
  while (b.readUInt32LE(e) !== 0x06054b50) e--
  let at = b.readUInt32LE(e + 16)
  for (let n = b.readUInt16LE(e + 10); n > 0; n--) {
    const method = b.readUInt16LE(at + 10), size = b.readUInt32LE(at + 20), nl = b.readUInt16LE(at + 28), start = b.readUInt32LE(at + 42)
    const name = b.toString('utf8', at + 46, at + 46 + nl).replace(/\.npy$/, '')
    const from = start + 30 + b.readUInt16LE(start + 26) + b.readUInt16LE(start + 28)
    let raw = b.subarray(from, from + size)
    if (method === 8) raw = inflateRawSync(raw)
    const h = raw.readUInt16LE(8), head = raw.toString('latin1', 10, 10 + h), body = raw.subarray(10 + h)
    const shape = /'shape': \(([^)]*)\)/.exec(head)![1].split(',').filter(s => s.trim()).map(Number), type = /'descr': '([^']+)'/.exec(head)![1]
    const count = shape.reduce((a, c) => a * c, 1), data = new Float32Array(count)
    if (type === '<f4') for (let i = 0; i < count; i++) data[i] = body.readFloatLE(i * 4)
    else if (type === '|b1') for (let i = 0; i < count; i++) data[i] = body[i]
    else throw new Error(`${file}: ${name} is ${type}`)
    out[name] = { shape, data }
    at += 46 + nl + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32)
  }
  return out
}

/** A raw take: per frame the world rotation of 30 joints, the hips' place and heel and toe contacts, left then right. */
export function readTake(file: string): TakeFrame[] {
  const z = readNpz(file), g = z.global_rot_mats, J = g.shape[1], n = g.shape[0], pick = J === 30 ? IN77.map((_, i) => i) : IN77
  const C = z.foot_contacts.shape[1], cc = C === 6 ? [0, 1, 3, 4] : [0, 1, 2, 3]
  return Array.from({ length: n }, (_, f) => ({
    rot: pick.map(j => Array.from(g.data.subarray((f * J + j) * 9, (f * J + j) * 9 + 9))),
    hip: Array.from(z.root_positions.data.subarray(f * 3, f * 3 + 3)),
    down: cc.map(c => z.foot_contacts.data[f * C + c]),
  }))
}

const SWAP = SOMA.map(n => S[n.startsWith('Left') ? n.replace('Left', 'Right') : n.replace('Right', 'Left')])
export const mirror = (take: TakeFrame[]): TakeFrame[] => take.map(f => ({
  rot: SWAP.map(j => { const m = f.rot[j]; return [m[0], -m[1], -m[2], -m[3], m[4], m[5], -m[6], m[7], m[8]] }),
  hip: [-f.hip[0], f.hip[1], f.hip[2]], down: [f.down[2], f.down[3], f.down[0], f.down[1]],
}))

/** How far into the source each fitted frame reads, in source frames. */
export function clock(take: TakeFrame[], rate: Rate, rest = 0): number[] {
  const last = take.length - 1
  // Standing still first, then easing into the take over seven frames: a start begins from rest, not at a crawl.
  if (rest) {
    const out = Array<number>(rest).fill(0), on = clock(take, rate), ease = 7
    let t = 0
    for (let i = 1; i < ease; i++) { t += i / ease * (on[1] - on[0]); out.push(t) }
    return [...out, ...on.map((v) => v + t + on[1] - on[0]).filter((v) => v <= last)]
  }
  if (typeof rate === 'number') return Array.from({ length: Math.floor(last / rate) + 1 }, (_, i) => Math.min(i * rate, last))
  // [speed, rate] points: the shorter legs step quicker the faster they go. Speeds are the source's, in m/s.
  const x = smooth(take.map((f) => f.hip[0]), 6), z = smooth(take.map((f) => f.hip[2]), 6), at = (i: number) => { const a = Math.min(Math.floor(i), last - 1); return Math.hypot(x[a + 1] - x[a], z[a + 1] - z[a]) * FPS }
  const of = (v: number) => { let i = 1; while (i < rate.length - 1 && rate[i][0] < v) i++; const [a, p] = rate[i - 1], [b, q] = rate[i]; return p + (q - p) * Math.max(0, Math.min(1, (v - a) / (b - a))) }
  const out: number[] = []
  for (let t = 0; t <= last; t += of(at(t))) out.push(t)
  return out
}

/** The take played `rate` times as fast (a number, or points of speed and rate), still at 30 frames a second. */
export function warp(take: TakeFrame[], rate: Rate, rest = 0): TakeFrame[] {
  if (rate === 1 && !rest) return take
  const q = take.map((f) => f.rot.map(toQuat)), T = clock(take, rate, rest)
  const at = (t: number) => {
    const a = Math.min(Math.floor(t), take.length - 2), u = t - a
    const p = (k: number) => take[Math.max(0, Math.min(take.length - 1, k))].hip, [p0, p1, p2, p3] = [p(a - 1), p(a), p(a + 1), p(a + 2)]
    return {
      rot: q[a].map((r, j) => slerp(r, q[a + 1][j], u)),
      hip: p1.map((v, k) => v + 0.5 * u * (p2[k] - p0[k] + u * (2 * p0[k] - 5 * v + 4 * p2[k] - p3[k] + u * (3 * (v - p2[k]) + p3[k] - p0[k])))),
      down: take[u < 0.5 ? a : a + 1].down,
    }
  }
  return T.map((t, i) => {
    // Frames left out leave their quickest moves behind as jolts, so a hurried take is averaged with the frames beside.
    const mid = at(t), over = Math.min(0.5, ((T[i + 1] ?? t) - (T[i - 1] ?? t)) / 2 - 1)
    if (over <= 0 || !i || i === T.length - 1) return { ...mid, rot: mid.rot.map(fromQuat) }
    const a = at(T[i - 1]), b = at(T[i + 1])
    return { rot: mid.rot.map((r, j) => fromQuat(slerp(r, slerp(a.rot[j], b.rot[j], 0.5), over))), hip: mid.hip.map((v, k) => v + ((a.hip[k] + b.hip[k]) / 2 - v) * over), down: mid.down }
  })
}

/** Gaussian smoothing that keeps a steady speed steady at both ends. */
export function smooth(v: readonly number[], sigma: number) {
  const n = v.length, w = Math.ceil(sigma * 3)
  const at = (i: number) => i < 0 ? 2 * v[0] - v[Math.min(n - 1, -i)] : i >= n ? 2 * v[n - 1] - v[Math.max(0, 2 * n - 2 - i)] : v[i]
  return v.map((_, i) => { let s = 0, t = 0; for (let k = -w; k <= w; k++) { const g = Math.exp(-0.5 * (k / sigma) ** 2); s += g * at(i + k); t += g } return s / t })
}
/** Angles without the jumps of a whole turn. */
export function unwrap(a: readonly number[]) { const o = [a[0]]; for (let i = 1; i < a.length; i++) o.push(o[i - 1] + Math.atan2(Math.sin(a[i] - a[i - 1]), Math.cos(a[i] - a[i - 1]))); return o }

let shared: Fitter | undefined
export function fitter(): Fitter {
  if (shared) return shared
  const rig = loadRig(), I = rig.index
  // The rig rests facing +X with its arms down; the source rests facing +Z in a T.
  const across = sub(rig.restPos[I.RightUpLeg], rig.restPos[I.LeftUpLeg]), square = aboutY(Math.atan2(across[2], across[0]))
  const flat = (v: number[]) => unit([v[0], 0, v[2]])
  const base = rig.names.map((n, j) => {
    let R = mul(square, rig.restRot[j])
    if (CHILD[n]) {
      const d = act(square, sub(rig.restPos[I[CHILD[n]]], rig.restPos[j]))
      R = mul(REST[n] ? between(d, REST[n]) : between(flat(d), [0, 0, -1]), R)
    } else if (/Hand$/.test(n)) R = mul(base0(n.replace('Hand', 'ForeArm')), R)
    else if (/ToeBase$/.test(n)) R = mul(base0(n.replace('ToeBase', 'Foot')), R)
    return R
    function base0(p: string) { const d = act(square, sub(rig.restPos[I[CHILD[p]]], rig.restPos[I[p]])); return REST[p] ? between(d, REST[p]) : between(flat(d), [0, 0, -1]) }
  })
  const from = rig.names.map(n => S[FROM[n]] ?? -1)
  // Fingers the source does not have: as the rig's own walk holds them, on average.
  const walk = rig.asset.clips.find(c => c.name === 'Standard Walk')! // the pack's own, with a turn for every finger
  const fingers = rig.names.map((n, j) => {
    if (from[j] >= 0) return null
    const c = walk.channels.find(c => c.node === rig.asset.jointNodes[j] && c.path === 'rotation')!, m = [0, 0, 0, 0]
    for (let i = 0; i < c.values.length; i += 4) { const s = c.values[i] * c.values[0] + c.values[i + 1] * c.values[1] + c.values[i + 2] * c.values[2] + c.values[i + 3] * c.values[3] < 0 ? -1 : 1; for (let k = 0; k < 4; k++) m[k] += s * c.values[i + k] }
    return fromQuat(m)
  })
  const tread = treads(rig), legs = ['Left', 'Right'].map(s => ({ up: I[s + 'UpLeg'], shin: I[s + 'Leg'], foot: I[s + 'Foot'], toe: I[s + 'ToeBase'], thigh: len(rig.offset[I[s + 'Leg']]), calf: len(rig.offset[I[s + 'Foot']]) }))
  const ankle = (rig.restPos[I.LeftFoot][1] + rig.restPos[I.RightFoot][1]) / 2
  return (shared = { rig, base, from, fingers, tread, legs, ankle, k: (legs[0].thigh + legs[0].calf) / SOURCE_LEG })
}

const HALF = [-1, 0, 0, 0, 1, 0, 0, 0, -1]
const about = (r: Rot) => { const m = mul(mul(HALF, r), HALF); return m }

/**
 * The take on the rig. Each frame: local rotations in the pack's joint order, the hips in the root's frame, the root
 * (x, z, heading) and four contacts. `rate` plays the source faster or slower first.
 */
export function fit(raw: TakeFrame[], { rate = 1, pin = true }: { rate?: Rate; pin?: boolean } = {}): FittedFrame[] {
  const F = fitter(), { rig, legs, tread, k } = F, I = rig.index
  const take = warp(raw, rate), n = take.length
  // How high the source's ankle stands with its foot flat, and how far below the hips its legs begin.
  const SOURCE_ANKLE = 0.07, SOURCE_DROP = 0.0845
  const world: WorldFrame[] = take.map((f) => {
    const rot = rig.names.map((_, j) => F.from[j] < 0 ? null : mul(about(f.rot[F.from[j]]), F.base[j]))
    // The rig's own hip joints sit elsewhere in its pelvis: line the legs up, not the pelvis.
    const mid = act(rot[I.Hips]!, scale(add(rig.offset[I.LeftUpLeg], rig.offset[I.RightUpLeg]), 0.5))
    const src = act(about(f.rot[0]), [0, -SOURCE_DROP, -0.026])
    const joint = [-f.hip[0] + src[0], f.hip[1] + src[1], -f.hip[2] + src[2]]
    const hip = sub([joint[0] * k, (joint[1] - SOURCE_ANKLE) * k + F.ankle, joint[2] * k], mid)
    return { rot, hip, down: f.down }
  })
  const chain: Chain = (w) => {
    const rot: Rot[] = [], pos: Vec[] = []
    for (const j of rig.order) {
      const p = rig.parent[j]
      rot[j] = w.rot[j] ?? mul(rot[p], F.fingers[j]!)
      pos[j] = p < 0 ? w.hip : add(pos[p], act(rot[p], rig.offset[j]))
    }
    return { rot, pos }
  }
  let posed = world.map(chain)
  widenStance(F, world, posed, chain)
  posed = world.map(chain)
  const contacts: Contacts[] = world.map((w) => [...w.down])
  if (pin) plant(F, world, posed, contacts, chain)
  posed = world.map(chain)
  clearArms(F, world, posed)
  posed = world.map(chain)
  // The root: under the hips, both smoothed over a stride.
  const face = unwrap(posed.map((p) => { const a = sub(p.pos[I.RightUpLeg], p.pos[I.LeftUpLeg]); return Math.atan2(-a[2], a[0]) }))
  const mids = posed.map((p) => scale(add(p.pos[I.RightUpLeg], p.pos[I.LeftUpLeg]), 0.5))
  const x = smooth(mids.map((p) => p[0]), 6), z = smooth(mids.map((p) => p[2]), 6), h = smooth(face, 6)
  return world.map((w, f) => {
    const back = aboutY(-h[f]), p = posed[f]
    const local = rig.names.map((_, j) => rig.parent[j] < 0 ? mul(turn(rig.hipsParent), mul(back, p.rot[j])) : mul(turn(p.rot[rig.parent[j]]), p.rot[j]))
    return { root: [x[f], z[f], h[f]], hip: act(back, sub(p.pos[I.Hips], [x[f], 0, z[f]])), local: local.map(toQuat), contacts: contacts[f] }
  })
}

const near = (y: number) => Math.exp(-Math.max(0, y) / 0.004)

function aboutAxis(u: Vec, a: number): Rot {
  const [x, y, z] = unit(u), c = Math.cos(a), s = Math.sin(a), t = 1 - c
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ]
}

// SOMA is a slender bare body whose running takes adduct knees and ankles toward the midline.
// Gently open overly narrow strides before foot planting so clothed thighs clear each other naturally.
function widenStance(F: Fitter, world: WorldFrame[], posed: Posed[], chain: Chain) {
  const { rig, legs } = F, I = rig.index, n = world.length
  const face = smooth(unwrap(posed.map((p) => { const a = sub(p.pos[I.RightUpLeg], p.pos[I.LeftUpLeg]); return Math.atan2(-a[2], a[0]) })), 6)
  const MIN_KNEE = 0.106, MIN_FOOT = 0.094, MAX_ANGLE = 0.115
  const angles = [new Array<number>(n).fill(0), new Array<number>(n).fill(0)]
  for (let f = 0; f < n; f++) {
    const p = posed[f], h = face[f], right = [Math.cos(h), 0, -Math.sin(h)]
    // Sharp banking turns need the inside leg under the body so 2-bone planting stays out of full-extension flips.
    const a = Math.max(0, f - 5), b = Math.min(n - 1, f + 5)
    const turnRate = b > a ? Math.abs(face[b] - face[a]) * FPS / (b - a) : 0
    const straight = Math.max(0, 1 - turnRate / 0.65)
    const mid = scale(add(p.pos[I.LeftUpLeg], p.pos[I.RightUpLeg]), 0.5)
    for (let s = 0; s < 2; s++) {
      const leg = legs[s], side = s ? 1 : -1
      const reach = len(sub(p.pos[leg.foot], p.pos[leg.up])) / (leg.thigh + leg.calf)
      const bent = Math.max(0, Math.min(1, (0.98 - reach) / 0.05))
      const kneeOut = side * dot(sub(p.pos[leg.shin], mid), right)
      const footOut = side * dot(sub(p.pos[leg.foot], mid), right)
      const needK = Math.max(0, MIN_KNEE - kneeOut) / leg.thigh
      const needF = Math.max(0, MIN_FOOT - footOut) / (leg.thigh + leg.calf)
      angles[s][f] = Math.min(MAX_ANGLE, Math.max(needK, needF)) * straight * bent
    }
  }
  const eased = angles.map(a => smooth(a, 6))
  for (let f = 0; f < n; f++) {
    const h = face[f], fwd = [-Math.sin(h), 0, -Math.cos(h)], w = world[f]
    for (let s = 0; s < 2; s++) {
      const a = eased[s][f]
      if (a < 1e-4) continue
      const leg = legs[s], side = s ? 1 : -1
      const R = aboutAxis(fwd, -side * a)
      w.rot[leg.up] = mul(R, w.rot[leg.up]!)
      w.rot[leg.shin] = mul(R, w.rot[leg.shin]!)
      // Keep soles level with the pavement rather than rolling onto the outer tread.
      const Rf = aboutAxis(fwd, -side * a * 0.2)
      w.rot[leg.foot] = mul(Rf, w.rot[leg.foot]!)
      w.rot[leg.toe] = mul(Rf, w.rot[leg.toe]!)
    }
  }
}

// Keep elbows, forearms and hands clear of the clothed jacket torso and backpack.
function clearArms(F: Fitter, world: WorldFrame[], posed: Posed[]) {
  const { rig } = F, I = rig.index, n = world.length
  const arms = ['Left', 'Right'].map((s, k) => ({ side: k ? 1 : -1, arm: I[s + 'Arm'], fore: I[s + 'ForeArm'], hand: I[s + 'Hand'] }))
  const RX = 0.265, RF = 0.245, RB = 0.31
  const abd = [new Array<number>(n).fill(0), new Array<number>(n).fill(0)]
  const yaw = [new Array<number>(n).fill(0), new Array<number>(n).fill(0)]
  const frames = new Array<{ up: Vec; fwd: Vec }>(n)
  for (let f = 0; f < n; f++) {
    const p = posed[f]
    const c = scale(add(p.pos[I.Spine1], p.pos[I.Spine2]), 0.5)
    const up = unit(sub(p.pos[I.Neck], p.pos[I.Spine1]))
    const rawR = sub(p.pos[I.RightArm], p.pos[I.LeftArm])
    const right = unit(sub(rawR, scale(up, dot(rawR, up))))
    const back = cross(right, up), fwd = scale(back, -1)
    frames[f] = { up, fwd }
    for (let s = 0; s < 2; s++) {
      const { side, arm, fore, hand } = arms[s]
      const sh = p.pos[arm], el = p.pos[fore], ha = p.pos[hand]
      let bestAbd = 0, bestYaw = 0
      for (const u of [0, 0.25, 0.5, 0.75, 1]) {
        const pt = [el[0] + (ha[0] - el[0]) * u, el[1] + (ha[1] - el[1]) * u, el[2] + (ha[2] - el[2]) * u]
        const d = sub(pt, c)
        const x = side * dot(d, right), y = dot(d, up), z = dot(d, back)
        if (y < -0.54 || y > 0.24) continue
        const rz = z >= 0 ? RB : RF
        if (Math.abs(z) >= rz) continue
        const xWant = RX * Math.sqrt(Math.max(0, 1 - (z / rz) ** 2))
        const dx = xWant - x
        if (dx <= 0) continue
        const r = sub(pt, sh)
        const jy = Math.max(0.12, -dot(r, up))
        const rzz = dot(r, back)
        // Prefer shoulder abduction (moves elbow, forearm and hand outward together); add forward yaw only for front chest crossings.
        if (z < -0.05 && rzz < -0.08) {
          const jz = -rzz, denom = jy * jy + jz * jz + 0.03
          bestAbd = Math.max(bestAbd, dx * jy / denom)
          bestYaw = Math.max(bestYaw, dx * jz / denom)
        } else {
          bestAbd = Math.max(bestAbd, dx / Math.max(0.16, jy))
        }
      }
      abd[s][f] = Math.min(0.45, bestAbd)
      yaw[s][f] = Math.min(0.42, bestYaw)
    }
  }
  const abdSmooth = abd.map(a => smooth(a, 2.5))
  const yawSmooth = yaw.map(a => smooth(a, 2.5))
  for (let f = 0; f < n; f++) {
    const { up, fwd } = frames[f], w = world[f]
    for (let s = 0; s < 2; s++) {
      const a = abdSmooth[s][f], y = yawSmooth[s][f]
      if (Math.abs(a) < 1e-4 && Math.abs(y) < 1e-4) continue
      const { side, arm, fore, hand } = arms[s]
      const R = mul(aboutAxis(up, -side * y), aboutAxis(fwd, -side * a))
      w.rot[arm] = mul(R, w.rot[arm]!)
      w.rot[fore] = mul(R, w.rot[fore]!)
      w.rot[hand] = mul(R, w.rot[hand]!)
    }
  }
}

function plant(F: Fitter, world: WorldFrame[], posed: Posed[], contacts: Contacts[], chain: Chain) {
  const { rig, legs, tread } = F, n = world.length
  const goal = legs.map((leg, s) => {
    const T = posed.map((p) => skin(rig, p, tread[s]))
    const low = T.map((t) => { let m = Infinity; for (let i = 1; i < t.length; i += 3) m = Math.min(m, t[i]); return m })
    // How the tread nearest the road moves over it from one frame to the next.
    const creep = T.map((t, f) => {
      if (!f) return [0, 0]
      let X = 0, Z = 0, W = 0
      for (let i = 0; i < t.length; i += 3) { const w = near(t[i + 1] - low[f]) * near(T[f - 1][i + 1] - low[f - 1]); W += w; X += w * (t[i] - T[f - 1][i]); Z += w * (t[i + 2] - T[f - 1][i + 2]) }
      return [X / W, Z / W]
    })
    // The generator marks only the still middle of a step. A shoe on the road that hardly moves against it carries too.
    const still = (f: number) => { const v = Math.hypot(...creep[Math.max(1, f)]) * FPS, b = posed[Math.min(n - 1, f + 1)].pos[rig.hips], a = posed[Math.max(0, f - 1)].pos[rig.hips]; return v < 0.25 + 0.2 * Math.hypot(b[0] - a[0], b[2] - a[2]) * FPS / 2 }
    const on = contacts.map((c, f) => c[s * 2] || c[s * 2 + 1] || low[f] < 0.02 && still(f) ? 1 : 0)
    for (let f = 1; f < n - 1; f++) if (!on[f] && on[f - 1] && on[f + 1]) on[f] = 1
    for (let f = 0; f < n; f++) if (on[f] && !on[f - 1] && !on[f + 1] && f > 0 && f < n - 1) on[f] = 0
    const runs: number[][] = []
    for (let f = 0; f < n; f++) if (on[f]) { if (f && on[f - 1]) runs.at(-1)![1] = f; else runs.push([f, f]) }
    const d = Array.from({ length: n }, () => [0, 0, 0])
    for (const [a, b] of runs) {
      // Roll without sliding: undo what the tread nearest the road does from each frame to the next.
      const o = [[0, 0]]
      for (let f = a; f < b; f++) {
        const p = o.at(-1)!; o.push([p[0] - creep[f + 1][0], p[1] - creep[f + 1][1]])
      }
      const mx = o.reduce((q, p) => q + p[0], 0) / o.length, mz = o.reduce((q, p) => q + p[1], 0) / o.length
      o.forEach((p, i) => { d[a + i] = [p[0] - mx, -low[a + i], p[1] - mz] })
    }
    // Between contacts ease from one correction to the next.
    const ease = (from: number, to: number) => {
      const A = from < 0 ? null : d[from], B = to >= n ? null : d[to]
      for (let f = from + 1; f < to; f++) {
        const span = to - from, u = A && B ? (f - from) / span : 0, w = u * u * (3 - 2 * u)
        // With only one neighbour the correction dies away over eight frames.
        d[f] = [0, 1, 2].map(c => A && B ? A[c] * (1 - w) + B[c] * w : A ? A[c] * Math.max(0, 1 - (f - from) / 8) ** 2 : B ? B[c] * Math.max(0, 1 - (to - f) / 8) ** 2 : 0)
      }
    }
    let last = -1
    for (const [a, b] of runs) { ease(last, a); last = b }
    ease(last, n)
    for (let f = 0; f < n; f++) if (!on[f]) d[f][1] = Math.max(d[f][1], -low[f] + 0.002)
    for (let f = 0; f < n; f++) if (!on[f]) contacts[f][s * 2] = contacts[f][s * 2 + 1] = 0
    else {
      // Heel and ball by what is really near the road, so the two flags agree with the drawn shoe.
      const [ax, , az] = posed[f].pos[leg.foot], [bx, , bz] = posed[f].pos[leg.toe], l = Math.hypot(bx - ax, bz - az) || 1
      let heel = Infinity, ball = Infinity
      for (let i = 0; i < T[f].length; i += 3) { const u = ((T[f][i] - ax) * (bx - ax) + (T[f][i + 2] - az) * (bz - az)) / l; if (u < 0.04) heel = Math.min(heel, T[f][i + 1]); else ball = Math.min(ball, T[f][i + 1]) }
      contacts[f][s * 2] = heel - low[f] < 0.015 ? 1 : 0; contacts[f][s * 2 + 1] = ball - low[f] < 0.015 ? 1 : 0
    }
    return posed.map((p, f) => add(p.pos[leg.foot], d[f]))
  })
  // Lower the hips where a carrying leg cannot reach, eased over the frames around it.
  const drop = world.map((w, f) => {
    let most = 0
    legs.forEach((leg, s) => {
      if (!contacts[f][s * 2] && !contacts[f][s * 2 + 1]) return
      const h = posed[f].pos[leg.up], g = goal[s][f], L = (leg.thigh + leg.calf) * 0.998, flat = Math.hypot(h[0] - g[0], h[2] - g[2])
      if (flat < L) most = Math.max(most, h[1] - g[1] - Math.sqrt(L * L - flat * flat))
    })
    return most
  })
  const wide = drop.map((_, f) => { let m = 0; for (let i = -2; i <= 2; i++) m = Math.max(m, drop[f + i] ?? 0); return m }), eased = smooth(wide, 1.5)
  world.forEach((w, f) => {
    w.hip = [w.hip[0], w.hip[1] - Math.max(eased[f], drop[f]), w.hip[2]]
    const p = chain(w)
    legs.forEach((leg, s) => {
      const h = p.pos[leg.up], L = leg.thigh + leg.calf
      let to = sub(goal[s][f], h), l = len(to)
      if (l > L * 0.999) { to = scale(to, L * 0.999 / l); l = L * 0.999 }
      const dir = unit(to), knee = sub(p.pos[leg.shin], h), bend = unit(sub(knee, scale(dir, dot(knee, dir))))
      const c = (leg.thigh ** 2 + l * l - leg.calf ** 2) / (2 * leg.thigh * l), up = add(scale(dir, leg.thigh * c), scale(bend, leg.thigh * Math.sqrt(Math.max(0, 1 - c * c))))
      const calf = sub(p.pos[leg.foot], p.pos[leg.shin])
      w.rot[leg.up] = mul(between(knee, up), w.rot[leg.up]!)
      w.rot[leg.shin] = mul(between(calf, sub(to, up)), w.rot[leg.shin]!)
    })
  })
}

/** What the take does, measured on the fitted rig: speeds, slide and jumps. */
export function measure(frames: FittedFrame[]) {
  const F = fitter(), { rig, tread } = F, n = frames.length
  const posed = frames.map((f) => pose(rig, f.local.map(fromQuat), f.hip, f.root)), slides: Slide[] = [], off: number[] = []
  tread.forEach((which, s) => {
    const T = posed.map((p) => skin(rig, p, which)), on = frames.map((f) => f.contacts[s * 2] || f.contacts[s * 2 + 1])
    let drift: Slide | null = null
    for (let f = 0; f < n; f++) {
      if (!on[f]) { drift = null; continue }
      let low = Infinity
      for (let i = 1; i < T[f].length; i += 3) low = Math.min(low, T[f][i])
      off.push(low)
      if (drift && on[f - 1]) {
        let X = 0, Z = 0, W = 0
        for (let i = 0; i < T[f].length; i += 3) { const w = near(T[f][i + 1]) * near(T[f - 1][i + 1]); W += w; X += w * (T[f][i] - T[f - 1][i]); Z += w * (T[f][i + 2] - T[f - 1][i + 2]) }
        drift.at[0] += X / W; drift.at[1] += Z / W; drift.most = Math.max(drift.most, Math.hypot(...drift.at))
      } else { drift = { foot: s, at: [0, 0], most: 0 }; slides.push(drift) }
    }
  })
  const speed = frames.slice(1).map((f, i) => Math.hypot(f.root[0] - frames[i].root[0], f.root[1] - frames[i].root[1]) * FPS)
  let jump = 0, jumpAt = ''
  for (let f = 1; f < n; f++) frames[f].local.forEach((q, j) => {
    const p = frames[f - 1].local[j], a = 2 * Math.acos(Math.min(1, Math.abs(q[0] * p[0] + q[1] * p[1] + q[2] * p[2] + q[3] * p[3]))) * 180 / Math.PI
    if (a > jump) { jump = a; jumpAt = `${rig.names[j]} f${f}` }
  })
  // The turn of a joint may be fast; what must not happen is that it changes speed in one frame.
  let jerk = 0, jerkAt = ''
  for (let f = 3; f < n; f++) for (const j of rig.order) {
    const a = (k: number) => posed[f - k].pos[j], v = [0, 1, 2].map(c => a(0)[c] - 3 * a(1)[c] + 3 * a(2)[c] - a(3)[c]), l = len(v)
    if (l > jerk) { jerk = l; jerkAt = `${rig.names[j]} f${f}` }
  }
  return { posed, speed, slide: Math.max(0, ...slides.map(s => s.most)), slides, lift: Math.max(0, ...off), sink: Math.min(0, ...off), jump, jumpAt, jerk, jerkAt }
}
