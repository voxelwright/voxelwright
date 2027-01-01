// A body as thirteen rods with round ends: where it is drawn, closely enough to say which pixels of the picture are its
// own (#2498). The joints say where each rod lies, and the body's own mesh how thick it is, so a wide coat makes wide
// rods and nothing here knows what anybody wears.
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import { SELF_LIT_FLOATS, SELF_LIT_LIMBS } from '../../engine/page/character-renderer.ts'
import { limbRigFor } from './character-ik.ts'

export interface LimbForm {
  /** The node that carries each end of each rod, two a rod. */
  readonly nodes: Int32Array
  /** Where that end is in its node's own space, x y z. */
  readonly ends: Float32Array
  /** How thick each rod is, in the mesh's units. */
  readonly radii: Float32Array
}

/** How far `p` (at `o`) lies from the rod from `a` to `b`. */
function away(p: ArrayLike<number>, o: number, ends: ArrayLike<number>, a: number): number {
  const ax = ends[a], ay = ends[a + 1], az = ends[a + 2]
  const bx = ends[a + 3] - ax, by = ends[a + 4] - ay, bz = ends[a + 5] - az
  const px = p[o] - ax, py = p[o + 1] - ay, pz = p[o + 2] - az
  const t = Math.max(0, Math.min(1, (px * bx + py * by + pz * bz) / Math.max(bx * bx + by * by + bz * bz, 1e-12)))
  return Math.hypot(px - bx * t, py - by * t, pz - bz * t)
}

/** The rods of a pack, from its rest pose; null for a skeleton with a limb missing. `most` is how many vertices it may look at. */
export function limbFormOf(asset: CharacterAsset, most = Infinity): LimbForm | null {
  const rig = limbRigFor(asset), { armL, armR, legL, legR } = rig
  if (!armL || !armR || !legL || !legR || rig.hips < 0 || rig.head < 0) return null
  const joints = [...asset.jointNodes], ibm = asset.inverseBindMatrices
  const missing = [rig.hips, rig.head, ...armL, ...armR, ...legL, ...legR].some((n) => !joints.includes(n))
  if (missing) return null
  /** Where a joint is in the mesh: its inverse bind matrix is a turn and a move, evenly scaled. */
  const rest = (node: number): [number, number, number] => {
    const b = joints.indexOf(node) * 16, s = ibm[b] ** 2 + ibm[b + 1] ** 2 + ibm[b + 2] ** 2
    return [0, 1, 2].map((r) => -(ibm[b + r * 4] * ibm[b + 12] + ibm[b + r * 4 + 1] * ibm[b + 13] + ibm[b + r * 4 + 2] * ibm[b + 14]) / s) as [number, number, number]
  }
  let top = -Infinity
  for (let v = 0; v < asset.vertexCount; v++) top = Math.max(top, asset.staticVertices[v * CHR_STATIC_FLOATS + 1])
  const past = (from: number[], to: number[], by: number) => to.map((x, k) => x + (x - from[k]) * by)
  const neck = joints.includes(rig.neck) ? rig.neck : rig.head, head = rest(rig.head)
  const rods: [number, number[], number, number[]][] = [
    [rig.hips, rest(rig.hips), neck, rest(neck)],
    [armL[0], rest(armL[0]), armR[0], rest(armR[0])],
    [rig.head, head, rig.head, [head[0], head[1] + (top - head[1]) * 0.6, head[2]]],
  ]
  for (const [upper, middle, end] of [armL, armR]) {
    rods.push([upper, rest(upper), middle, rest(middle)])
    // As far again as the fingers reach.
    rods.push([middle, rest(middle), end, past(rest(middle), rest(end), 0.5)])
  }
  for (const [[upper, middle, end], toe] of [[legL, rig.toeL], [legR, rig.toeR]] as const) {
    rods.push([upper, rest(upper), middle, rest(middle)], [middle, rest(middle), end, rest(end)])
    const tip = joints.includes(toe) ? toe : end
    rods.push([end, rest(end), tip, rest(tip)])
  }
  const flat = new Float32Array(SELF_LIT_LIMBS * 6), nodes = new Int32Array(SELF_LIT_LIMBS * 2), ends = new Float32Array(SELF_LIT_LIMBS * 6)
  rods.forEach(([a, pa, b, pb], i) => {
    flat.set([...pa, ...pb], i * 6)
    ;[[a, pa], [b, pb]].forEach(([node, p], k) => {
      const m = joints.indexOf(node as number) * 16, q = p as number[]
      nodes[i * 2 + k] = node as number
      for (let r = 0; r < 3; r++) ends[i * 6 + k * 3 + r] = ibm[m + r] * q[0] + ibm[m + 4 + r] * q[1] + ibm[m + 8 + r] * q[2] + ibm[m + 12 + r]
    })
  })
  // Each rod is first as thick as most of what lies nearest to it, so that a coat's hem does not fatten an arm. What then
  // still sticks out widens the rod that needs it least. The lightest mesh says it as well as the full one, in a tenth of the time.
  const all = [...new Set(asset.levels?.at(-1)?.indices ?? asset.indices)], step = Math.max(1, Math.ceil(all.length / most))
  const some = step === 1 ? all : all.filter((_, i) => i % step === 0)
  const near: number[][] = Array.from({ length: SELF_LIT_LIMBS }, () => []), radii = new Float32Array(SELF_LIT_LIMBS)
  const closest = (v: number): [rod: number, off: number] => {
    let off = Infinity, rod = 0
    for (let i = 0; i < SELF_LIT_LIMBS; i++) {
      const d = away(asset.staticVertices, v * CHR_STATIC_FLOATS, flat, i * 6) - radii[i]
      if (d < off) { off = d; rod = i }
    }
    return [rod, off]
  }
  for (const v of some) { const [rod, off] = closest(v); near[rod].push(off) }
  near.forEach((d, i) => { radii[i] = d.length ? d.sort((a, b) => a - b)[Math.floor(d.length * 0.8)] : 0 })
  for (const v of some) { const [rod, off] = closest(v); if (off > 0) radii[rod] += off }
  return { nodes, ends, radii }
}

/**
 * Writes one body at `at` in `out`: where it stands (x y z, 0), then each rod as its two ends and, in the first's fourth
 * float, how thick it is. `world` holds each node's matrix, `model` (from `mo`) places the body, `shift` moves it to the eye.
 */
export function writeLimbs(form: LimbForm, world: ArrayLike<number>, model: ArrayLike<number>, mo: number, shift: readonly number[], out: Float32Array, at: number): void {
  const m = model
  out[at] = m[mo + 12] + shift[0]; out[at + 1] = m[mo + 13] + shift[1]; out[at + 2] = m[mo + 14] + shift[2]; out[at + 3] = 0
  const size = Math.hypot(m[mo], m[mo + 1], m[mo + 2])
  for (let e = 0; e < SELF_LIT_LIMBS * 2; e++) {
    const w = form.nodes[e] * 16, x = form.ends[e * 3], y = form.ends[e * 3 + 1], z = form.ends[e * 3 + 2], o = at + 4 + e * 4
    const px = world[w] * x + world[w + 4] * y + world[w + 8] * z + world[w + 12]
    const py = world[w + 1] * x + world[w + 5] * y + world[w + 9] * z + world[w + 13]
    const pz = world[w + 2] * x + world[w + 6] * y + world[w + 10] * z + world[w + 14]
    for (let k = 0; k < 3; k++) out[o + k] = m[mo + k] * px + m[mo + 4 + k] * py + m[mo + 8 + k] * pz + m[mo + 12 + k] + shift[k]
    out[o + 3] = e & 1 ? 0 : form.radii[e >> 1] * size * Math.hypot(world[w], world[w + 1], world[w + 2])
  }
}

if (SELF_LIT_FLOATS !== 4 + SELF_LIT_LIMBS * 8) throw new Error('character-limbs: SELF_LIT_FLOATS does not hold SELF_LIT_LIMBS rods')
