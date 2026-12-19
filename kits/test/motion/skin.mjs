import assert from 'node:assert/strict'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'
import { forwardKinematics } from '../../characters/character-ik.ts'

// Signed model-space knee offset from the line joining hip and ankle.
// The straight stroll faces -Z. Positive means behind the line.
export function kneeBend(wm, [hip, knee, ankle]) {
  const h = hip*16 + 12, k = knee*16 + 12, a = ankle*16 + 12
  const x = wm[a] - wm[h], y = wm[a+1] - wm[h+1], z = wm[a+2] - wm[h+2]
  const along = ((wm[k]-wm[h])*x + (wm[k+1]-wm[h+1])*y + (wm[k+2]-wm[h+2])*z) / (x*x + y*y + z*z)
  return wm[k+2] - wm[h+2] - along*z
}

export function rotationDegrees(a, i, b, j) {
  const dot = a[i]*b[j] + a[i+1]*b[j+1] + a[i+2]*b[j+2] + a[i+3]*b[j+3]
  return 360 / Math.PI * Math.acos(Math.min(1, Math.abs(dot)))
}

/** The joint palette of the pack at rest: every node's own transform, no clip over it. */
export function bindJoints(asset) {
  const n = asset.nodes.length
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
  asset.nodes.forEach((node, i) => { t.set(node.translation, i * 3); r.set(node.rotation, i * 4); s.set(node.scale, i * 3) })
  forwardKinematics(asset, t, r, s, wm)
  const J = new Float32Array(asset.jointNodes.length * 16), ibm = asset.inverseBindMatrices
  asset.jointNodes.forEach((node, j) => {
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) {
      let v = 0
      for (let k = 0; k < 4; k++) v += wm[node * 16 + k * 4 + row] * ibm[j * 16 + c * 4 + k]
      J[j * 16 + c * 4 + row] = v
    }
  })
  return J
}

/** The vertices a joint mostly moves. */
export function skinOf(asset, joint) {
  const out = []
  for (let v = 0; v < asset.vertexCount; v++) {
    let w = 0
    for (let i = 0; i < 4; i++) if (asset.skinJoints[v * 4 + i] === joint) w += asset.skinWeights[v * 4 + i]
    if (w >= 0x8000) out.push(v)
  }
  return out
}

/** The middle of those vertices as drawn by a joint palette (model space, cells). */
export function skinnedMiddle(asset, J, vertices) {
  const V = asset.staticVertices, mid = [0, 0, 0]
  for (const v of vertices) {
    const o = v * CHR_STATIC_FLOATS, x = V[o], y = V[o + 1], z = V[o + 2]
    const k = v * 4, weights = asset.skinWeights
    const sum = weights[k] + weights[k+1] + weights[k+2] + weights[k+3]
    for (let i = 0; i < 4; i++) {
      const w = asset.skinWeights[v * 4 + i] / sum
      if (!w) continue
      const j = asset.skinJoints[v * 4 + i] * 16
      for (let k = 0; k < 3; k++) mid[k] += (w * (J[j + k] * x + J[j + 4 + k] * y + J[j + 8 + k] * z + J[j + 12 + k])) / vertices.length
    }
  }
  return mid
}

// Use the actual shoe mesh. A toe joint can sit above the road while
// the tip of the rotated shoe has already gone through it.
export function shoeVertices(player, rig) {
  const shoes = [[], []]
  for (let v = 0; v < player.vertexCount; v++) {
    const weights = [0, 0]
    for (let k = 4 * v; k < 4 * v + 4; k++) {
      const joint = player.jointNodes[player.skinJoints[k]]
      if (joint === rig.toeL || joint === rig.legL[2]) weights[0] += player.skinWeights[k]
      if (joint === rig.toeR || joint === rig.legR[2]) weights[1] += player.skinWeights[k]
    }
    for (let i = 0; i < 2; i++) if (weights[i] > 32767) shoes[i].push(v)
  }
  assert.ok(shoes.every(vertices => vertices.length), player.name)
  return shoes
}

/** `uneven(x, z)`: what stands out of the ground there, for a height over it as it is (all in the model's cells). */
export function lowest(player, joints, vertices, uneven) {
  const src = player.staticVertices
  let low = Infinity, vertex = -1
  for (const v of vertices) {
    let x = 0, y = 0, z = 0, sum = 0
    const s = v * CHR_STATIC_FLOATS
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const j = player.skinJoints[k] * 16, w = player.skinWeights[k]
      sum += w
      y += w * (joints[j+1]*src[s] + joints[j+5]*src[s+1] + joints[j+9]*src[s+2] + joints[j+13])
      if (!uneven) continue
      x += w * (joints[j]*src[s] + joints[j+4]*src[s+1] + joints[j+8]*src[s+2] + joints[j+12])
      z += w * (joints[j+2]*src[s] + joints[j+6]*src[s+1] + joints[j+10]*src[s+2] + joints[j+14])
    }
    const height = y / sum - (uneven ? uneven(x / sum, z / sum) : 0)
    if (height < low) { low = height; vertex = v }
  }
  return { y: low, vertex }
}
