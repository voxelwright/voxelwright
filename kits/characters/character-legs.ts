// The legs of a drawn body in the measures the physics body is built by (#1405): read off its joints and its shoes as it
// rests, standing straight. Every physics body had the same legs (`standing_scaled` in `engine/core/src/ragdoll/build.rs`):
// whoever was struck was drawn with their feet over the road or through it.
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import { BONE, type LegMeasures } from '../../engine/page/ragdoll-bridge.ts'
import { forwardKinematics, limbRigFor, mulMat4Into, qrot } from './character-ik.ts'
import { ragdollRigFor, segmentsOf } from './character-ragdoll.ts'

export interface LegFit extends LegMeasures {
  /** Each leg by itself. The fit is the middle of the two. */
  readonly left: LegMeasures
  readonly right: LegMeasures
  /** In what the two differ by `ALIKE` or more, so that the middle is neither's. */
  readonly uneven: readonly (keyof LegMeasures)[]
}

/** Two legs are alike when they differ by less than a millimetre (cells). */
const ALIKE = 0.01
/** The sole at either end of a shoe is what is this near to the lowest of that end (cells). Each end has a lowest of its own:
 * most of the cast rest with the heel up to a centimetre over the ball of the foot, and by the ball's height it would be missed.
 * The back of a heel is upright, so a little more takes in no more than it; the toe of a shoe curls up, and less of it is sole. */
const HEEL = 0.2, TREAD = 0.1
const HERE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** What was measured, by the pack's own nodes: it outlives the mesh, which is dropped once the GPU has it (characters.ts). */
const measured = new WeakMap<CharacterAsset['nodes'], LegFit | null>()

const hasMesh = (asset: CharacterAsset) => asset.vertexCount > 0 && asset.staticVertices.length >= asset.vertexCount * CHR_STATIC_FLOATS
  && asset.skinWeights.length >= asset.vertexCount * 4 && asset.skinJoints.length >= asset.vertexCount * 4

/** The legs of somebody drawn `size` times as tall as this body was made, or undefined for one that has none to measure. */
export function legsOf(asset: CharacterAsset, size: number): LegMeasures | undefined {
  let fit = measured.get(asset.nodes)
  // (A copy whose mesh was dropped before anybody measured it says nothing of the one that still has it.)
  if (fit === undefined && hasMesh(asset)) measured.set(asset.nodes, fit = legFitOf(asset))
  return fit ? {
    thigh: fit.thigh * size, shin: fit.shin * size, ankle: fit.ankle * size,
    hipUnder: fit.hipUnder * size, hipBehind: fit.hipBehind * size, hipOut: fit.hipOut * size,
    soleBehind: fit.soleBehind * size, soleAhead: fit.soleAhead * size,
  } : undefined
}

/** The legs of this body, or null for one without a whole leg, a pelvis or shoes to measure. It needs the mesh on the CPU. */
export function legFitOf(asset: CharacterAsset): LegFit | null {
  const { legL, legR, toeL, toeR, hips } = limbRigFor(asset), rig = ragdollRigFor(asset)
  if (!legL || !legR || toeL < 0 || toeR < 0 || !rig || hips < 0) return null
  if (!hasMesh(asset)) return null
  const n = asset.nodes.length, world = new Float32Array(n * 16), palette = new Float32Array(asset.jointNodes.length * 16)
  const rest = (of: 'translation' | 'rotation' | 'scale') => Float32Array.from(asset.nodes.flatMap((node) => [...node[of]]))
  forwardKinematics(asset, rest('translation'), rest('rotation'), rest('scale'), world)
  asset.jointNodes.forEach((node, j) => mulMat4Into(world, node * 16, asset.inverseBindMatrices, j * 16, palette, j * 16))
  const { turns } = segmentsOf(asset, rig, world, HERE, [0, 0, 0])
  const joint = (node: number) => world.subarray(node * 16 + 12, node * 16 + 15)
  const long = (a: number, b: number) => { const p = joint(a), q = joint(b); return Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) }
  /** A segment's own axes in the model: right, up, back. */
  const axesOf = (segment: number): Float64Array[] => [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(([x, y, z]) => {
    const axis = new Float64Array(3)
    qrot(turns, segment * 4, x, y, z, axis)
    return axis
  })
  const measure = ([hip, knee, ankle]: readonly number[], toe: number, foot: number): LegMeasures | null => {
    const [fx, fy, fz] = joint(ankle), [, [ux, uy, uz], [bx, by, bz]] = axesOf(foot)
    const isMine = Uint8Array.from(asset.jointNodes, (node) => node === ankle || node === toe ? 1 : 0)
    const { staticVertices: mesh, skinWeights: weights, skinJoints: joints } = asset
    // How high each place of the shoe is over the ankle, and how far behind it.
    const ups: number[] = [], backs: number[] = []
    for (let v = 0; v < asset.vertexCount; v++) {
      let all = 0, mine = 0
      for (let k = v * 4; k < v * 4 + 4; k++) {
        all += weights[k]
        if (isMine[joints[k]]) mine += weights[k]
      }
      if (mine * 2 <= all) continue
      const s = v * CHR_STATIC_FLOATS, a = mesh[s], b = mesh[s + 1], c = mesh[s + 2]
      let x = 0, y = 0, z = 0
      for (let k = v * 4; k < v * 4 + 4; k++) {
        const weight = weights[k], j = joints[k] * 16
        if (!weight) continue
        x += weight * (palette[j] * a + palette[j + 4] * b + palette[j + 8] * c + palette[j + 12])
        y += weight * (palette[j + 1] * a + palette[j + 5] * b + palette[j + 9] * c + palette[j + 13])
        z += weight * (palette[j + 2] * a + palette[j + 6] * b + palette[j + 10] * c + palette[j + 14])
      }
      x = x / all - fx; y = y / all - fy; z = z / all - fz
      ups.push(x * ux + y * uy + z * uz); backs.push(x * bx + y * by + z * bz)
    }
    /** How far the sole reaches on one side of the ankle: behind it (1) or ahead (-1). And how low it is there. */
    const reach = (side: number, near: number): [far: number, low: number] => {
      let low = Infinity, far = 0
      for (let i = 0; i < ups.length; i++) if (backs[i] * side > 0) low = Math.min(low, ups[i])
      for (let i = 0; i < ups.length; i++) if (backs[i] * side > far && ups[i] < low + near) far = backs[i] * side
      return [far, low]
    }
    const [soleBehind, heel] = reach(1, HEEL), [soleAhead, tread] = reach(-1, TREAD)
    if (heel === Infinity || tread === Infinity) return null
    const from = joint(hips), to = joint(hip)
    const [right, up, back] = axesOf(BONE.Pelvis).map((axis) => axis[0] * (to[0] - from[0]) + axis[1] * (to[1] - from[1]) + axis[2] * (to[2] - from[2]))
    return { thigh: long(hip, knee), shin: long(knee, ankle), ankle: -Math.min(heel, tread), hipUnder: -up, hipBehind: back, hipOut: Math.abs(right), soleBehind, soleAhead }
  }
  const left = measure(legL, toeL, BONE.FootL), right = measure(legR, toeR, BONE.FootR)
  if (!left || !right) return null
  const names = Object.keys(left) as (keyof LegMeasures)[]
  const middle = Object.fromEntries(names.map((name) => [name, (left[name] + right[name]) / 2])) as unknown as LegMeasures
  return { ...middle, left, right, uneven: names.filter((name) => Math.abs(left[name] - right[name]) >= ALIKE) }
}
