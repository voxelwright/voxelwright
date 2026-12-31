// The Style C rig as the motion set needs it: rest pose, forward kinematics and skinning, in metres, in the pack's
// own frame (Y up, facing -Z at heading 0, soles at Y = 0). Shared by the fit, the pictures and the test.
import { readFileSync } from 'node:fs'
import { parseCharacterPack, type CharacterAsset } from '../../page/character-format.ts'
import type { Vec3 } from '../shapes.ts'

/** Three numbers: right, up and back in metres, or the root's x, z and heading. Most come out of `map`, which gives no `Vec3`. */
export type Vec = readonly number[]
/** A rotation as a row-major 3x3: nine numbers. */
export type Rot = readonly number[]
/** A rotation as x, y, z, w. */
export type Quat = readonly number[]

/** The rig in metres. Lists go by joint, in the order of the pack's `jointNodes`. */
export interface Rig {
  asset: CharacterAsset
  /** The pack's own units to one metre. */
  metre: number
  /** Without the `mixamorig` in front. */
  names: string[]
  index: Record<string, number>
  /** The joint above, -1 for the hips. */
  parent: number[]
  /** Joints, each after its parent. */
  order: number[]
  hips: number
  restLocal: Rot[]
  restQuat: Quat[]
  /** In model space, like `restPos`. */
  restRot: Rot[]
  restPos: Vec3[]
  /** From the parent, in the parent's frame. */
  offset: Vec3[]
  /** What the hips hang from: fixed scene nodes, in model space. */
  hipsParent: Rot
  /** The inverse binds as rows of 3x4, once `skin` has made them. */
  bones?: number[][]
}

/** World rotation and place of every joint. */
export interface Posed { rot: Rot[]; pos: Vec[] }

export const mul = (a: Rot, b: Rot): Rot => {
  const o = new Array<number>(9)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[c + 3] + a[r * 3 + 2] * b[c + 6]
  return o
}
export const turn = (a: Rot): Rot => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]]
export const act = (m: Rot, v: Vec): Vec3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
export const add = (a: Vec, b: Vec): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const sub = (a: Vec, b: Vec): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const scale = (a: Vec, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross = (a: Vec, b: Vec): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const len = (a: Vec) => Math.hypot(a[0], a[1], a[2])
export const unit = (a: Vec) => scale(a, 1 / (len(a) || 1))
export const aboutY = (a: number): Rot => [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)]

export function fromQuat([x, y, z, w]: Quat): Rot {
  const l = Math.hypot(x, y, z, w) || 1
  x /= l; y /= l; z /= l; w /= l
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]
}
export function toQuat(m: Rot): Quat {
  const t = m[0] + m[4] + m[8]
  let q: number[]
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(m[7] - m[5]) / s, (m[2] - m[6]) / s, (m[3] - m[1]) / s, s / 4] }
  else if (m[0] > m[4] && m[0] > m[8]) { const s = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2; q = [s / 4, (m[1] + m[3]) / s, (m[2] + m[6]) / s, (m[7] - m[5]) / s] }
  else if (m[4] > m[8]) { const s = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2; q = [(m[1] + m[3]) / s, s / 4, (m[5] + m[7]) / s, (m[2] - m[6]) / s] }
  else { const s = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2; q = [(m[2] + m[6]) / s, (m[5] + m[7]) / s, s / 4, (m[3] - m[1]) / s] }
  const l = Math.hypot(...q)
  return q.map(v => v / l)
}
export function slerp(a: Quat, b: Quat, t: number): Quat {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = 1
  if (d < 0) { d = -d; s = -1 }
  let u = 1 - t, v = t
  if (d < 0.9995) { const w = Math.acos(d), n = Math.sin(w); u = Math.sin(u * w) / n; v = Math.sin(v * w) / n }
  const q = a.map((x, i) => x * u + b[i] * v * s), l = Math.hypot(...q)
  return q.map((x) => x / l)
}
/** The smallest rotation taking direction `a` to direction `b`. */
export function between(a: Vec, b: Vec): Rot {
  a = unit(a); b = unit(b)
  const c = cross(a, b), d = dot(a, b)
  if (d < -0.99999) return fromQuat([...unit(cross(a, Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), 0])
  return fromQuat([...c, 1 + d])
}

const plain = (n: string) => n.replace(/^mixamorig/, '')

export function loadRig(file = new URL('../characters/style-c.chr', import.meta.url)): Rig {
  const b = readFileSync(file)
  const asset = parseCharacterPack(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  const nodes = asset.nodes, N = asset.rootNorm
  const cells = Math.hypot(N[0], N[1], N[2]), metre = cells / 10
  const norm = [N[0], N[4], N[8], N[1], N[5], N[9], N[2], N[6], N[10]].map(v => v / cells)
  const at0 = [N[12] / 10, N[13] / 10, N[14] / 10]
  const joints = [...asset.jointNodes], of = new Map(joints.map((n, j) => [n, j]))
  const names = joints.map(n => plain(nodes[n].name)), index = Object.fromEntries(names.map((n, j) => [n, j]))
  // Rest pose of every node.
  const R: Rot[] = [], P: Vec3[] = []
  for (const i of asset.evalOrder) {
    const n = nodes[i], p = n.parent, l = fromQuat(n.rotation)
    R[i] = mul(p < 0 ? norm : R[p], l)
    P[i] = p < 0 ? add(at0, act(norm, scale(n.translation, metre))) : add(P[p], act(R[p], scale(n.translation, metre)))
  }
  const parent = joints.map(n => of.get(nodes[n].parent) ?? -1)
  const order = [...asset.evalOrder].filter(n => of.has(n)).map(n => of.get(n)!)
  const hips = index.Hips
  return {
    asset, metre, names, index, parent, order, hips,
    restLocal: joints.map(n => fromQuat(nodes[n].rotation)),
    restQuat: joints.map(n => nodes[n].rotation),
    restRot: joints.map(n => R[n]), restPos: joints.map(n => P[n]),
    offset: joints.map(n => scale(nodes[n].translation, metre)),
    hipsParent: R[nodes[joints[hips]].parent],
  }
}

/** World rotation and place of every joint, from local rotations, the hips' place in model space and the root. */
export function pose(rig: Rig, local: readonly Rot[], hip: Vec, root: Vec = [0, 0, 0]): Posed {
  const Y = aboutY(root[2]), rot: Rot[] = [], pos: Vec3[] = []
  for (const j of rig.order) {
    const p = rig.parent[j]
    if (p < 0) { rot[j] = mul(Y, mul(rig.hipsParent, local[j])); pos[j] = add([root[0], 0, root[1]], act(Y, hip)) }
    else { rot[j] = mul(rot[p], local[j]); pos[j] = add(pos[p], act(rot[p], rig.offset[j])) }
  }
  return { rot, pos }
}

/** Vertices `which` (or all) of the character's mesh in this pose, three numbers each, in metres. */
export function skin(rig: Rig, { rot, pos }: Posed, which?: readonly number[]) {
  const { skinJoints: J, skinWeights: W, vertexCount } = rig.asset, V = rig.asset.staticVertices, IB = rig.asset.inverseBindMatrices
  rig.bones ??= rig.names.map((_, j) => { const m = IB.subarray(j * 16, j * 16 + 16); return [m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14]].map(v => v * rig.metre) })
  const M = rig.names.map((_, j) => {
    const b = rig.bones![j], r = rot[j], t = act(r, [b[3], b[7], b[11]])
    return [...mul(r, [b[0], b[1], b[2], b[4], b[5], b[6], b[8], b[9], b[10]]), ...add(pos[j], t)]
  })
  const n = which ? which.length : vertexCount, out = new Float32Array(n * 3)
  for (let k = 0; k < n; k++) {
    const v = which ? which[k] : k, x = V[v * 12], y = V[v * 12 + 1], z = V[v * 12 + 2]
    let s = 0, X = 0, Y = 0, Z = 0
    for (let i = 0; i < 4; i++) {
      const w = W[v * 4 + i]
      if (!w) continue
      const m = M[J[v * 4 + i]]
      s += w
      X += w * (m[0] * x + m[1] * y + m[2] * z + m[9]); Y += w * (m[3] * x + m[4] * y + m[5] * z + m[10]); Z += w * (m[6] * x + m[7] * y + m[8] * z + m[11])
    }
    out[k * 3] = X / s; out[k * 3 + 1] = Y / s; out[k * 3 + 2] = Z / s
  }
  return out
}

/** The tread of each shoe: the vertices of the foot and toe that stand on the ground at rest. */
export function treads(rig: Rig, within = 0.012) {
  const { skinJoints: J, skinWeights: W, vertexCount } = rig.asset
  const rest = skin(rig, pose(rig, rig.restLocal, rig.restPos[rig.hips]))
  return ['Left', 'Right'].map(side => {
    const own = new Set([rig.index[side + 'Foot'], rig.index[side + 'ToeBase']]), out: number[] = []
    let low = Infinity
    for (let v = 0; v < vertexCount; v++) {
      let w = 0
      for (let i = 0; i < 4; i++) if (own.has(J[v * 4 + i])) w += W[v * 4 + i]
      if (w > 60000) { out.push(v); low = Math.min(low, rest[v * 3 + 1]) }
    }
    return out.filter(v => rest[v * 3 + 1] < low + within)
  })
}
