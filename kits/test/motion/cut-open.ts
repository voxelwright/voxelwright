// Whether the picture's near plane cuts a drawn body open (#3165): its skin, as the page draws it, against what lies between the eye and that plane.
// By the triangles themselves, which near-eye.ts (boxes round the joints) does not read.
import { CHR_STATIC_FLOATS as F, type CharacterAsset } from '../../../engine/page/character-format.ts'
import { followerRig, poseFollowers } from '../../../engine/page/character-followers.ts'
import type { EyeView } from '../../../engine/page/character-renderer.ts'
/** What the renderer uploads of a body (motion/renderer.ts), or has of it before that. */
type Posed = { currJoints: Float32Array; outModel: ArrayLike<number> }

type Point = readonly [number, number, number]
const PLANE = 1

export function cutOpen(asset: CharacterAsset): (inst: Posed, anchor: ArrayLike<number>, view: EyeView) => boolean {
  const { staticVertices: V, skinWeights: W, skinJoints: K, indices, vertexCount } = asset, rig = followerRig(asset)
  const P = new Float32Array(vertexCount * 3), J = new Float32Array(asset.jointNodes.length * 16), corners = indices.length
  return (inst, anchor, { eye, right, up, forward, tanHalf, aspect }) => {
    J.set(inst.currJoints.subarray(0, J.length))
    if (rig) poseFollowers(rig, J, 0)
    const m = inst.outModel, tall = tanHalf, wide = tanHalf * aspect, q = [0, 0, 0], d = [0, 0, 0]
    for (let v = 0; v < vertexCount; v++) {
      const o = v * F
      let all = 0
      q.fill(0)
      for (let k = v * 4; k < v * 4 + 4; k++) {
        const w = W[k], j = K[k] * 16
        all += w
        for (let r = 0; r < 3; r++) q[r] += w * (J[j + r] * V[o] + J[j + 4 + r] * V[o + 1] + J[j + 8 + r] * V[o + 2] + J[j + 12 + r])
      }
      for (let r = 0; r < 3; r++) d[r] = (m[r] * q[0] + m[4 + r] * q[1] + m[8 + r] * q[2]) / all + m[12 + r] + anchor[r] - eye[r];
      [right, up, forward].forEach((way, r) => { P[v * 3 + r] = d[0] * way[0] + d[1] * way[1] + d[2] * way[2] })
    }
    const sides: ((p: Point) => number)[] = [(p) => PLANE - p[2], (p) => p[2], (p) => p[2] * wide - p[0], (p) => p[2] * wide + p[0], (p) => p[2] * tall - p[1], (p) => p[2] * tall + p[1]]
    for (let t = 0; t < corners; t += 3) {
      const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3]
      if (Math.min(P[a + 2], P[b + 2], P[c + 2]) > PLANE || Math.max(P[a + 2], P[b + 2], P[c + 2]) < 0) continue
      let left: Point[] = [a, b, c].map((i) => [P[i], P[i + 1], P[i + 2]])
      for (const side of sides) {
        left = left.flatMap((from, i) => {
          const to = left[(i + 1) % left.length], x = side(from), y = side(to), on: Point[] = x > 0 ? [from] : []
          if (x > 0 !== y > 0) on.push([0, 1, 2].map((k) => from[k] + (to[k] - from[k]) * x / (x - y)) as unknown as Point)
          return on
        })
      }
      if (left.length) return true
    }
    return false
  }
}
