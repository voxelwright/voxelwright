// Lends a character the clips it lacks from another character's pack (#1059), so a person whose own pack has no
// lying-down, driving or phone clip is still drawn skinned in those states instead of as the voxel figure.
//
// Both packs are Mixamo rigs that bind in a T-pose but with their own proportions and bone axes, so local turns are not
// copied. The donor's clip is sampled at 30 frames a second, each bone's change from its bind is taken in model space
// (`world * bindWorld^-1`, both characters normalized to stand facing -Z) and put on the target's bind, then turned
// back into the target's local turns; the hips' path is scaled by the ratio of standing hip heights. The result is
// an ordinary linear clip on the target, baked once per pack.
//
// Pure TypeScript with no GPU imports, so `engine/test/character-skin.mjs` runs it in Node on the shipped packs.
import type { CanonicalClipKey, CharacterAsset, CharacterChannel, CharacterClip } from './character-format.ts'
import { buildClipNameLookup } from './character-format.ts'
import { sampleClipPose } from './character-anim.ts'
import { decomposeSimilarity, faceBindForward } from './character-ragdoll.ts'

/** The clip slots a street character may borrow, in the order they are looked for among the donors. */
export const BORROWED_CLIPS: readonly CanonicalClipKey[] = [
  'getUpProne', 'hitArmed', 'hit', 'drive', 'sit', 'phoneRead', 'jump', 'walk', 'run', 'sprint',
]

const BAKE_FPS = 30

function normName(name: string): string {
  return name.toLowerCase().replace(/^.*mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
}

function qmul(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, out: Float64Array, oo: number): void {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3]
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3]
  out[oo] = aw * bx + ax * bw + ay * bz - az * by
  out[oo + 1] = aw * by - ax * bz + ay * bw + az * bx
  out[oo + 2] = aw * bz + ax * by - ay * bx + az * bw
  out[oo + 3] = aw * bw - ax * bx - ay * by - az * bz
  const l = Math.hypot(out[oo], out[oo + 1], out[oo + 2], out[oo + 3]) || 1
  out[oo] /= l; out[oo + 1] /= l; out[oo + 2] /= l; out[oo + 3] /= l
}

function qrot(q: ArrayLike<number>, qo: number, vx: number, vy: number, vz: number, out: Float64Array): void {
  const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3]
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx)
  out[0] = vx + w * tx + (y * tz - z * ty)
  out[1] = vy + w * ty + (z * tx - x * tz)
  out[2] = vz + w * tz + (x * ty - y * tx)
}

/** World (model-space) turns, positions and scales of every node for a local pose. */
function forward(
  asset: CharacterAsset, t: ArrayLike<number>, r: ArrayLike<number>, s: ArrayLike<number>,
  wq: Float64Array, wp: Float64Array, ws: Float64Array,
): void {
  const rq = new Float64Array(4)
  const rs = decomposeSimilarity(asset.rootNorm, 0, rq, 0)
  const v = new Float64Array(3)
  for (let k = 0; k < asset.evalOrder.length; k++) {
    const i = asset.evalOrder[k]
    const parent = asset.nodes[i].parent
    const pq = parent >= 0 ? wq : rq, po = parent >= 0 ? parent * 4 : 0
    const ps = parent >= 0 ? ws[parent] : rs
    const px = parent >= 0 ? wp[parent * 3] : asset.rootNorm[12]
    const py = parent >= 0 ? wp[parent * 3 + 1] : asset.rootNorm[13]
    const pz = parent >= 0 ? wp[parent * 3 + 2] : asset.rootNorm[14]
    qrot(pq, po, t[i * 3], t[i * 3 + 1], t[i * 3 + 2], v)
    wp[i * 3] = px + ps * v[0]; wp[i * 3 + 1] = py + ps * v[1]; wp[i * 3 + 2] = pz + ps * v[2]
    qmul(pq, po, r, i * 4, wq, i * 4)
    ws[i] = ps * s[i * 3]
  }
}

function bindLocals(asset: CharacterAsset): { t: Float32Array; r: Float32Array; s: Float32Array } {
  const n = asset.nodes.length
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3)
  asset.nodes.forEach((nd, i) => { t.set(nd.translation, i * 3); r.set(nd.rotation, i * 4); s.set(nd.scale, i * 3) })
  return { t, r, s }
}

/** Bakes `donor.clips[clipIdx]` onto `target`'s rig. Returns `null` when the two share no hips. */
export function retargetClip(target: CharacterAsset, donor: CharacterAsset, clipIdx: number): CharacterClip | null {
  const clip = donor.clips[clipIdx]
  const tn = target.nodes.length, dn = donor.nodes.length
  const donorByName = new Map<string, number>()
  donor.nodes.forEach((nd, i) => { const k = normName(nd.name); if (!donorByName.has(k)) donorByName.set(k, i) })
  // Each target bone's donor bone. Only bones that both skeletons name; the rest keep their bind.
  const match = new Int32Array(tn).fill(-1)
  target.nodes.forEach((nd, i) => { const d = donorByName.get(normName(nd.name)); if (d !== undefined) match[i] = d })
  const tHips = target.bones.hips, dHips = donor.bones.hips
  if (tHips < 0 || dHips < 0 || match[tHips] !== dHips) return null

  const tb = bindLocals(target), db = bindLocals(donor)
  const tbq = new Float64Array(tn * 4), tbp = new Float64Array(tn * 3), tbs = new Float64Array(tn)
  const dbq = new Float64Array(dn * 4), dbp = new Float64Array(dn * 3), dbs = new Float64Array(dn)
  forward(target, tb.t, tb.r, tb.s, tbq, tbp, tbs)
  forward(donor, db.t, db.r, db.s, dbq, dbp, dbs)
  // Each change is measured from a bind that faces forward, as the clips do (a bind may face elsewhere).
  faceBindForward(target, tbq, tbp)
  faceBindForward(donor, dbq, dbp)
  const hipScale = target.bounds.standHipYCells / Math.max(1e-3, donor.bounds.standHipYCells)

  const frames = Math.max(2, Math.round(clip.duration * BAKE_FPS) + 1)
  const times = new Float32Array(frames)
  for (let f = 0; f < frames; f++) times[f] = Math.min(clip.duration, f / BAKE_FPS)
  if (frames > 1) times[frames - 1] = clip.duration
  const driven: number[] = []
  for (let i = 0; i < tn; i++) if (match[i] >= 0) driven.push(i)
  const rotVals = driven.map(() => new Float32Array(frames * 4))
  const hipVals = new Float32Array(frames * 3)

  const dT = new Float32Array(dn * 3), dR = new Float32Array(dn * 4), dS = new Float32Array(dn * 3)
  const dwq = new Float64Array(dn * 4), dwp = new Float64Array(dn * 3), dws = new Float64Array(dn)
  const tT = new Float32Array(tn * 3), tR = new Float32Array(tn * 4), tS = new Float32Array(tn * 3)
  const twq = new Float64Array(tn * 4), twp = new Float64Array(tn * 3), tws = new Float64Array(tn)
  const rq = new Float64Array(4)
  const rs = decomposeSimilarity(target.rootNorm, 0, rq, 0)
  const delta = new Float64Array(4), want = new Float64Array(4), inv = new Float64Array(4), loc = new Float64Array(4)
  const v = new Float64Array(3)
  for (let f = 0; f < frames; f++) {
    sampleClipPose(donor, clip, times[f], dT, dR, dS)
    forward(donor, dT, dR, dS, dwq, dwp, dws)
    tT.set(tb.t); tR.set(tb.r); tS.set(tb.s)
    // Target world turns, parents first, written straight into target locals.
    for (let k = 0; k < target.evalOrder.length; k++) {
      const i = target.evalOrder[k]
      const parent = target.nodes[i].parent
      const pq = parent >= 0 ? twq : rq, po = parent >= 0 ? parent * 4 : 0
      const ps = parent >= 0 ? tws[parent] : rs
      const px = parent >= 0 ? twp[parent * 3] : target.rootNorm[12]
      const py = parent >= 0 ? twp[parent * 3 + 1] : target.rootNorm[13]
      const pz = parent >= 0 ? twp[parent * 3 + 2] : target.rootNorm[14]
      const d = match[i]
      if (d >= 0) {
        // want = donorWorld * donorBindWorld^-1 * targetBindWorld
        inv[0] = -dbq[d * 4]; inv[1] = -dbq[d * 4 + 1]; inv[2] = -dbq[d * 4 + 2]; inv[3] = dbq[d * 4 + 3]
        qmul(dwq, d * 4, inv, 0, delta, 0)
        qmul(delta, 0, tbq, i * 4, want, 0)
        inv[0] = -pq[po]; inv[1] = -pq[po + 1]; inv[2] = -pq[po + 2]; inv[3] = pq[po + 3]
        qmul(inv, 0, want, 0, loc, 0)
        tR[i * 4] = loc[0]; tR[i * 4 + 1] = loc[1]; tR[i * 4 + 2] = loc[2]; tR[i * 4 + 3] = loc[3]
        if (i === tHips) {
          // The donor's hip path in model space, scaled to the target's hip height, into the parent's frame.
          const mx = dwp[dHips * 3] * hipScale, my = dwp[dHips * 3 + 1] * hipScale, mz = dwp[dHips * 3 + 2] * hipScale
          qrot(inv, 0, mx - px, my - py, mz - pz, v)
          tT[i * 3] = v[0] / ps; tT[i * 3 + 1] = v[1] / ps; tT[i * 3 + 2] = v[2] / ps
          hipVals.set([tT[i * 3], tT[i * 3 + 1], tT[i * 3 + 2]], f * 3)
        }
      }
      qrot(pq, po, tT[i * 3], tT[i * 3 + 1], tT[i * 3 + 2], v)
      twp[i * 3] = px + ps * v[0]; twp[i * 3 + 1] = py + ps * v[1]; twp[i * 3 + 2] = pz + ps * v[2]
      qmul(pq, po, tR, i * 4, twq, i * 4)
      tws[i] = ps * tS[i * 3]
    }
    driven.forEach((i, k) => {
      const o = f * 4
      // Keep consecutive keys in one hemisphere so linear interpolation takes the short way.
      if (f > 0) {
        const p = rotVals[k], dot = p[o - 4] * tR[i * 4] + p[o - 3] * tR[i * 4 + 1] + p[o - 2] * tR[i * 4 + 2] + p[o - 1] * tR[i * 4 + 3]
        const sgn = dot < 0 ? -1 : 1
        p[o] = tR[i * 4] * sgn; p[o + 1] = tR[i * 4 + 1] * sgn; p[o + 2] = tR[i * 4 + 2] * sgn; p[o + 3] = tR[i * 4 + 3] * sgn
      } else rotVals[k].set(tR.subarray(i * 4, i * 4 + 4), 0)
    })
  }
  const channels: CharacterChannel[] = driven.map((node, k) => ({ node, path: 'rotation', interpolation: 'LINEAR', times, values: rotVals[k] }))
  channels.push({ node: tHips, path: 'translation', interpolation: 'LINEAR', times, values: hipVals })
  return { name: `${clip.name} (from ${donor.name})`, duration: clip.duration, channels }
}

/**
 * Returns `target` with every slot in `keys` it lacks baked from the first donor that has it (the same object when
 * nothing was missing or no donor had it). The new clips are appended, so existing clip indices stay valid.
 */
export function borrowClips(
  target: CharacterAsset,
  donors: readonly CharacterAsset[],
  keys: readonly CanonicalClipKey[] = BORROWED_CLIPS,
): CharacterAsset {
  const clips = [...target.clips]
  const aliases: Partial<Record<CanonicalClipKey, number>> = { ...target.clipAliases }
  const baked = new Map<string, number>()
  let lent = false
  for (const key of keys) {
    if (aliases[key] !== undefined) continue
    for (const donor of donors) {
      if (donor === target) continue
      const idx = donor.clipAliases[key]
      if (idx === undefined) continue
      const tag = `${donor.clips[idx].name} (from ${donor.name})`
      // A clip lent on an earlier call (the page lends one slot a frame) is found by its name and shared.
      let at = baked.get(tag)
      if (at === undefined) { const had = clips.findIndex((c) => c.name === tag); if (had >= 0) at = had }
      if (at === undefined) {
        const clip = retargetClip(target, donor, idx)
        if (!clip) continue
        at = clips.length
        clips.push(clip)
        baked.set(tag, at)
      }
      aliases[key] = at
      lent = true
      break
    }
  }
  if (!lent) return target
  return { ...target, clips, clipAliases: aliases, clipNameLookup: buildClipNameLookup(clips) }
}
